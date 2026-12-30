import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentEngine,
  AgentRoleConfig,
  HostConfig,
  MessageRecord,
  PendingApproval,
  PermissionPolicy,
  RiskLevel,
  SyncBackendMode,
  ThreadRecord,
  WsServerEvent,
} from '@taildeck/shared';
import { buildRemoteDevPath, parseAgentMention, sanitizeSlug } from '@taildeck/shared';
import type { TailDeckStore } from '../db/store.js';
import type { GitEngine } from '../git/gitEngine.js';
import { extractListeningPorts } from '../hosts/portForward.js';
import type { ConfigManager } from '../platform/config.js';
import { discoverBinaries, execBin, sendOsNotification, shQuote } from '../platform/env.js';
import type { GitNativeSyncManager } from '../sync/gitNative.js';
import type { MutagenManager } from '../sync/mutagen.js';
import { assessToolRisk } from './riskPolicy.js';

interface ActiveExecution {
  child: ChildProcess | null;
  threadId: string;
  hostId: string;
  engine: AgentEngine;
  aborted: boolean;
  startedAt: number;
  lastModel?: string;
  remoteLogPath?: string;
  bytesRead: number;
  detectedPorts: Set<number>;
}

interface PendingApprovalInternal {
  approval: PendingApproval;
  hostId: string;
  riskLevel: RiskLevel;
  riskReasons: string[];
  respond: (approved: boolean) => void;
}

export class AgentDispatcher {
  private readonly active = new Map<string, ActiveExecution>();
  private readonly approvals = new Map<string, PendingApprovalInternal>();
  private readonly completionWaiters = new Map<string, Array<() => void>>();

  constructor(
    private readonly configManager: ConfigManager,
    private readonly store: TailDeckStore,
    private readonly mutagen: MutagenManager,
    private readonly git: GitEngine,
    private readonly gitNative: GitNativeSyncManager,
    private readonly broadcast: (event: WsServerEvent) => void
  ) {}

  isRunning(threadId: string): boolean {
    return this.active.has(threadId);
  }

  waitForCompletion(threadId: string): Promise<void> {
    if (!this.active.has(threadId)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const list = this.completionWaiters.get(threadId) || [];
      list.push(resolve);
      this.completionWaiters.set(threadId, list);
    });
  }

  private notifyCompletionWaiters(threadId: string): void {
    const waiters = this.completionWaiters.get(threadId);
    if (!waiters) return;
    this.completionWaiters.delete(threadId);
    for (const resolve of waiters) {
      resolve();
    }
  }

  listPendingApprovals(threadId?: string): PendingApproval[] {
    return Array.from(this.approvals.values())
      .map((a) => a.approval)
      .filter((a) => !threadId || a.threadId === threadId);
  }

  resolveApproval(approvalId: string, approved: boolean): boolean {
    const entry = this.approvals.get(approvalId);
    if (!entry) return false;
    this.approvals.delete(approvalId);
    entry.respond(approved);

    this.store.addAuditLog({
      threadId: entry.approval.threadId,
      hostId: entry.hostId,
      toolName: entry.approval.toolName,
      summary: entry.approval.summary,
      riskLevel: entry.riskLevel,
      decision: approved ? 'user_approved' : 'user_denied',
      reasons: entry.riskReasons,
    });

    const msg = this.store.addMessage({
      threadId: entry.approval.threadId,
      role: 'system',
      kind: 'approval_response',
      content: approved ? `已批准工具调用：${entry.approval.toolName}` : `已拒绝工具调用：${entry.approval.toolName}`,
      meta: { approvalId, approved, toolName: entry.approval.toolName, riskLevel: entry.riskLevel },
    });
    this.broadcast({ type: 'message_added', threadId: entry.approval.threadId, message: msg });
    this.broadcast({ type: 'approval_resolved', approvalId, threadId: entry.approval.threadId, approved });
    return true;
  }

  abort(threadId: string): boolean {
    const exec = this.active.get(threadId);
    if (!exec) return false;
    exec.aborted = true;
    exec.child?.kill('SIGTERM');
    return true;
  }

  private emitMessage(
    threadId: string,
    role: 'user' | 'assistant' | 'system',
    kind: MessageRecord['kind'],
    content: string,
    meta?: Record<string, unknown>
  ): MessageRecord {
    const message = this.store.addMessage({ threadId, role, kind, content, meta });
    this.broadcast({ type: 'message_added', threadId, message });
    return message;
  }

  private emitThread(threadId: string): void {
    const t = this.store.getThread(threadId);
    if (!t) return;
    t.running = this.isRunning(threadId);
    this.broadcast({ type: 'thread_updated', thread: t });
  }

  private scanForPorts(threadId: string, text: string): void {
    const exec = this.active.get(threadId);
    if (!exec || exec.hostId === 'local') return;
    const ports = extractListeningPorts(text);
    for (const port of ports) {
      if (exec.detectedPorts.has(port)) continue;
      exec.detectedPorts.add(port);
      this.broadcast({ type: 'detected_port', threadId, hostId: exec.hostId, port });
    }
  }

  private async maybeCreateCheckpoint(thread: ThreadRecord, label: string): Promise<void> {
    try {
      if (!fs.existsSync(path.join(thread.projectPath, '.git'))) return;
      const snap = await this.git.createCheckpointSnapshot(thread.projectPath, label);
      if (!snap) return;
      const cp = this.store.addCheckpoint({
        threadId: thread.id,
        projectId: thread.projectId,
        projectPath: thread.projectPath,
        label: label.slice(0, 80),
        gitRef: snap.gitRef,
        commitSha: snap.commitSha,
        branch: snap.branch,
        dirtyCount: snap.dirtyCount,
      });
      this.broadcast({ type: 'checkpoint_created', checkpoint: cp });
    } catch {
      // Never block execution if checkpoint snapshot fails
    }
  }

  async sendPrompt(input: {
    threadId: string;
    prompt: string;
    overrideHostId?: string;
    overrideEngine?: AgentEngine;
    overridePolicy?: PermissionPolicy;
    roleId?: string;
    withGit?: boolean;
    syncMode?: SyncBackendMode;
    injectMemory?: boolean;
    attachments?: string[];
    imagePaths?: string[];
  }): Promise<{ thread: ThreadRecord }> {
    const existing = this.store.getThread(input.threadId);
    if (!existing) throw new Error('会话不存在');
    if (this.active.has(input.threadId)) {
      throw new Error('该会话正在执行任务，请等待完成或先点击中止');
    }

    const cfg = this.configManager.get();
    const roles = this.store.listRoles();
    const mention = parseAgentMention(input.prompt, cfg.hosts, roles);
    const resolvedRole: AgentRoleConfig | undefined = input.roleId
      ? roles.find((r) => r.id === input.roleId)
      : mention?.roleId
        ? roles.find((r) => r.id === mention.roleId)
        : undefined;

    const targetEngine = input.overrideEngine || resolvedRole?.engine || mention?.engine || existing.engine;
    const isLocalEngine = targetEngine === 'local-claude';
    const targetHostId = isLocalEngine
      ? 'local'
      : input.overrideHostId || resolvedRole?.hostId || mention?.hostId || existing.hostId;
    const basePrompt = mention ? mention.cleanedPrompt : input.prompt.trim();
    const policy = input.overridePolicy || resolvedRole?.permissionPolicy || existing.permissionPolicy;

    if (!basePrompt) {
      throw new Error('请输入要执行的任务内容');
    }

    let host: HostConfig | null = null;
    if (!isLocalEngine) {
      host = cfg.hosts.find((h) => h.id === targetHostId) || null;
      if (!host) throw new Error(`找不到目标 VPS 主机: ${targetHostId}`);
    }

    const sections: string[] = [];
    if (resolvedRole?.systemPrompt) {
      sections.push(`[角色设定: ${resolvedRole.name} (@${resolvedRole.slug})]\n${resolvedRole.systemPrompt}`);
    }

    if (input.injectMemory !== false) {
      const memories = this.store.listMemories(existing.projectId).slice(0, 8);
      if (memories.length > 0) {
        const memLines = memories.map((m) => `- [${m.category}] ${m.title}: ${m.content}`);
        sections.push(`[项目记忆与约定 (Project Memory)]\n${memLines.join('\n')}`);
      }
    }

    const attachments = (input.attachments || []).filter((a) => typeof a === 'string' && a.trim() && !a.includes('..'));
    if (attachments.length > 0) {
      sections.push(`[参考文件]\n${attachments.map((f) => `- ${f}`).join('\n')}`);
    }

    const validImages = (input.imagePaths || []).filter((p) => typeof p === 'string' && fs.existsSync(p));
    sections.push(basePrompt);
    const composedPrompt = sections.join('\n\n');

    // If host or engine changed mid-thread, reset remoteSessionId so we don't try to resume across incompatible targets
    const switchedTarget = targetHostId !== existing.hostId || targetEngine !== existing.engine;
    const updatedThread = this.store.updateThread(existing.id, {
      hostId: targetHostId,
      engine: targetEngine,
      permissionPolicy: policy,
      remoteSessionId: switchedTarget ? null : existing.remoteSessionId,
      title:
        existing.title === '新会话' || existing.title === 'New Session'
          ? basePrompt.slice(0, 42)
          : existing.title,
    })!;

    this.emitMessage(existing.id, 'user', 'text', input.prompt.trim(), {
      hostId: targetHostId,
      engine: targetEngine,
      roleId: resolvedRole?.id,
      roleSlug: resolvedRole?.slug,
      roleName: resolvedRole?.name,
      mention: resolvedRole
        ? `@${resolvedRole.slug}`
        : isLocalEngine
          ? '@local-claude'
          : `@${host!.alias}-${targetEngine}`,
      attachments: attachments.length > 0 ? attachments : undefined,
      images: validImages.length > 0 ? validImages.map((p) => path.basename(p)) : undefined,
    });

    // Mark active synchronously before async sync/checkpoint starts to prevent double-submit or premature idle status
    const execEntry: ActiveExecution = {
      child: null,
      threadId: existing.id,
      hostId: targetHostId,
      engine: targetEngine,
      aborted: false,
      startedAt: Date.now(),
      bytesRead: 0,
      detectedPorts: new Set<number>(),
    };
    this.active.set(existing.id, execEntry);
    this.emitThread(existing.id);

    if (isLocalEngine) {
      void this.executeLocalTurn(updatedThread, composedPrompt, validImages, basePrompt, execEntry);
    } else {
      void this.executeRemoteTurn(
        updatedThread,
        host!,
        composedPrompt,
        validImages,
        basePrompt,
        input.withGit ?? cfg.defaultWithGit,
        input.syncMode || 'mutagen',
        execEntry
      );
    }

    return { thread: { ...updatedThread, running: true } };
  }

  async reattachRemoteRun(threadId: string): Promise<{ replayedLines: number; newByteOffset: number; status: string }> {
    const run = this.store.getRemoteRun(threadId);
    if (!run) throw new Error('该会话没有可续传的远端 WAL 执行记录');
    const host = this.configManager.get().hosts.find((h) => h.id === run.hostId);
    if (!host) throw new Error(`找不到主机: ${run.hostId}`);
    const sshBin = discoverBinaries().ssh;
    if (!sshBin) throw new Error('未找到本机 ssh 可执行文件');

    const startByte = Math.max(1, run.byteOffset + 1);
    const cmd = `if [ -f ${run.remoteLogPath} ]; then tail -c +${startByte} ${run.remoteLogPath}; fi`;
    const res = await execBin(sshBin, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', host.sshHost, `bash -lc ${shQuote(cmd)}`], {
      timeoutMs: 20000,
    });
    if (res.code !== 0) {
      throw new Error(`拉取远端 WAL 日志失败: ${res.stderr || res.stdout}`);
    }

    const chunkBytes = Buffer.byteLength(res.stdout, 'utf8');
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    let replayed = 0;
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      if (run.engine === 'claude') {
        this.handleClaudeLine(threadId, line, null, true);
      } else {
        this.handleCodexLine(threadId, line, true);
      }
      replayed++;
    }

    const newOffset = run.byteOffset + chunkBytes;
    this.store.upsertRemoteRun({
      threadId,
      hostId: run.hostId,
      engine: run.engine,
      remoteLogPath: run.remoteLogPath,
      byteOffset: newOffset,
      status: 'done',
    });

    if (replayed > 0) {
      this.emitMessage(threadId, 'system', 'system', `已从远端 WAL 断线续传恢复 ${replayed} 条事件。`);
    }
    return { replayedLines: replayed, newByteOffset: newOffset, status: 'done' };
  }

  async summarizeThreadTitle(threadId: string): Promise<string> {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error('会话不存在');
    const msgs = this.store
      .listMessages(threadId, { limit: 16 })
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.kind === 'text');
    if (msgs.length === 0) return thread.title;

    const claudeBin = discoverBinaries().claude;
    if (!claudeBin) return thread.title;

    const transcript = msgs
      .map((m) => `${m.role}: ${m.content.slice(0, 400)}`)
      .join('\n')
      .slice(0, 3000);
    const res = await execBin(
      claudeBin,
      [
        '-p',
        '--output-format',
        'json',
        '--max-turns',
        '1',
        `请将以下开发对话总结为一个简洁中文标题（8~18字，不要引号或标点）：\n\n${transcript}`,
      ],
      { timeoutMs: 15000 }
    );
    if (res.code === 0) {
      const jsonLine = res.stdout
        .split(/\r?\n/)
        .reverse()
        .find((l) => l.trim().startsWith('{'));
      if (jsonLine) {
        const parsed = JSON.parse(jsonLine) as { result?: string };
        const title = (parsed.result || '').trim().split(/\r?\n/)[0]?.replace(/^["'《「]+|["'》」]+$/g, '').trim();
        if (title) {
          this.store.updateThread(threadId, { title: title.slice(0, 48) });
          this.emitThread(threadId);
          return title.slice(0, 48);
        }
      }
    }
    return thread.title;
  }

  private async transferImagesToRemote(host: HostConfig, remoteDir: string, localImages: string[]): Promise<string[]> {
    if (localImages.length === 0) return [];
    const sshBin = discoverBinaries().ssh;
    if (!sshBin) return [];
    const uploadedPaths: string[] = [];
    for (const imgPath of localImages) {
      const safeName = `${Date.now()}-${sanitizeSlug(path.basename(imgPath, path.extname(imgPath)))}${path.extname(imgPath) || '.png'}`;
      const remoteImgPath = `${remoteDir}/.taildeck-images/${safeName}`;
      const b64 = fs.readFileSync(imgPath).toString('base64');
      const cmd = `mkdir -p ${remoteDir}/.taildeck-images && base64 -d > ${remoteImgPath}`;
      const res = await execBin(sshBin, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', host.sshHost, cmd], {
        input: b64,
        timeoutMs: 20000,
      });
      if (res.code === 0) {
        uploadedPaths.push(remoteImgPath);
      }
    }
    return uploadedPaths;
  }

  private async executeLocalTurn(
    thread: ThreadRecord,
    prompt: string,
    localImages: string[],
    checkpointLabel: string,
    execEntry: ActiveExecution
  ): Promise<void> {
    try {
      await this.maybeCreateCheckpoint(thread, `执行前快照: ${checkpointLabel}`);

      const claudeBin = discoverBinaries().claude;
      if (!claudeBin) {
        this.emitMessage(thread.id, 'system', 'error', '本机未找到 claude CLI，请先在「Agent 中心」安装或切换到 VPS 主机');
        return;
      }

      const finalPrompt =
        localImages.length > 0
          ? `[附加截图路径，可使用读取工具查看]\n${localImages.map((p) => `- ${p}`).join('\n')}\n\n${prompt}`
          : prompt;

      this.emitMessage(thread.id, 'system', 'system', `正在本机直接运行 @local-claude（免同步，目录：${thread.projectPath}）...`);
      const useBidi = thread.permissionPolicy === 'host-approve';
      const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
      if (thread.remoteSessionId) {
        args.push('--resume', thread.remoteSessionId);
      }
      if (useBidi) {
        args.push('--input-format', 'stream-json', '--permission-prompts', 'host');
      } else {
        if (thread.permissionPolicy === 'acceptEdits') args.push('--permission-mode', 'acceptEdits');
        else if (thread.permissionPolicy === 'bypass') args.push('--dangerously-skip-permissions');
        args.push(finalPrompt);
      }

      const child = spawn(claudeBin, args, {
        cwd: thread.projectPath,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      execEntry.child = child;

      if (useBidi) {
        child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: finalPrompt } })}\n`);
      } else {
        child.stdin.end();
      }

      let stdoutBuf = '';
      let stderrBuf = '';

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) this.handleClaudeLine(thread.id, trimmed, child);
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });

      await new Promise<void>((resolve) => {
        child.on('error', (err) => {
          this.emitMessage(thread.id, 'system', 'error', `本机 Claude 启动失败: ${err.message}`);
          resolve();
        });
        child.on('close', (code) => {
          if (stdoutBuf.trim()) this.handleClaudeLine(thread.id, stdoutBuf.trim(), child);
          this.broadcast({ type: 'message_draft_clear', threadId: thread.id });
          for (const [id, entry] of this.approvals.entries()) {
            if (entry.approval.threadId === thread.id) {
              this.approvals.delete(id);
              this.broadcast({ type: 'approval_resolved', approvalId: id, threadId: thread.id, approved: false });
            }
          }
          if (execEntry.aborted) {
            this.emitMessage(thread.id, 'system', 'system', '本机任务已手动中止。');
          } else if (code !== 0) {
            const cleanErr = stderrBuf.trim().slice(-2000);
            this.emitMessage(thread.id, 'system', 'error', `本机 Claude 退出码 ${code}${cleanErr ? `\n${cleanErr}` : ''}`);
          }
          resolve();
        });
      });

      const latest = this.store.getThread(thread.id);
      const notifTitle = 'TailDeck · @local-claude 已完成';
      const notifBody = latest ? latest.title : '本机任务已结束';
      this.broadcast({
        type: 'notification',
        title: notifTitle,
        body: notifBody,
        threadId: thread.id,
        level: execEntry.aborted ? 'warn' : 'success',
      });
      if (this.configManager.get().notifyOnComplete && !execEntry.aborted) {
        sendOsNotification(notifTitle, notifBody);
      }
    } finally {
      this.broadcast({ type: 'message_draft_clear', threadId: thread.id });
      this.active.delete(thread.id);
      this.emitThread(thread.id);
      this.notifyCompletionWaiters(thread.id);
    }
  }

  private async executeRemoteTurn(
    thread: ThreadRecord,
    host: HostConfig,
    prompt: string,
    localImages: string[],
    checkpointLabel: string,
    withGit: boolean,
    syncMode: SyncBackendMode,
    execEntry: ActiveExecution
  ): Promise<void> {
    const cfg = this.configManager.get();
    const projectSlug = sanitizeSlug(path.basename(thread.projectPath));
    const dirSlug = thread.worktreeSlug
      ? sanitizeSlug(`${projectSlug}--${thread.worktreeSlug}`)
      : projectSlug;
    const remoteDir = buildRemoteDevPath(host.remoteDevRoot, cfg.workstationId, dirSlug);
    const remoteLogPath = `$HOME/.local/state/taildeck/runs/${thread.id}.jsonl`;
    execEntry.remoteLogPath = remoteLogPath;

    let syncName: string | undefined;
    try {
      await this.maybeCreateCheckpoint(thread, `执行前快照: ${checkpointLabel}`);

      try {
        if (syncMode === 'git-native') {
          this.emitMessage(
            thread.id,
            'system',
            'system',
            `正在通过 Git-native 模式推送快照到 ${host.sshHost}:${remoteDir}...`
          );
          const pushed = await this.gitNative.pushSnapshot({
            localPath: thread.projectPath,
            host,
            workstationId: cfg.workstationId,
            projectSlug,
            worktreeSlug: thread.worktreeSlug || undefined,
          });
          this.emitMessage(thread.id, 'system', 'system', pushed.commitSummary);
        } else {
          this.emitMessage(
            thread.id,
            'system',
            'system',
            `正在通过 Mutagen 同步到 ${host.sshHost}:${remoteDir} 并启动 @${host.alias}-${thread.engine}...`
          );
          const syncSession = await this.mutagen.startSync({
            host,
            workstationId: cfg.workstationId,
            localPath: thread.projectPath,
            projectSlug,
            worktreeSlug: thread.worktreeSlug || undefined,
            withGit,
          });
          syncName = syncSession.name;
          const allSessions = await this.mutagen.listSessions();
          this.broadcast({ type: 'sync_updated', sessions: allSessions });
        }
      } catch (err) {
        this.emitMessage(
          thread.id,
          'system',
          'error',
          `同步前置步骤失败：${err instanceof Error ? err.message : String(err)}`
        );
        return;
      }

      if (execEntry.aborted) {
        this.emitMessage(thread.id, 'system', 'system', '任务已在同步阶段中止。');
        return;
      }

      let remoteImages: string[] = [];
      if (localImages.length > 0) {
        try {
          remoteImages = await this.transferImagesToRemote(host, remoteDir, localImages);
          if (remoteImages.length > 0) {
            this.emitMessage(thread.id, 'system', 'system', `已上传 ${remoteImages.length} 张参考截图至远端工作区。`);
          }
        } catch (err) {
          this.emitMessage(
            thread.id,
            'system',
            'system',
            `截图上传警告：${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      const finalPrompt =
        thread.engine === 'claude' && remoteImages.length > 0
          ? `[已同步截图到当前工作区，可用 Read 工具直接查看分析]\n${remoteImages.map((p) => `- ${p}`).join('\n')}\n\n${prompt}`
          : prompt;

      const sshBin = discoverBinaries().ssh;
      if (!sshBin) {
        this.emitMessage(thread.id, 'system', 'error', '未找到本机 ssh 可执行文件');
        return;
      }

      this.store.upsertRemoteRun({
        threadId: thread.id,
        hostId: host.id,
        engine: thread.engine,
        remoteLogPath,
        byteOffset: 0,
        status: 'running',
      });

      const useBidirectionalClaude = thread.engine === 'claude' && thread.permissionPolicy === 'host-approve';
      const remoteCmd =
        thread.engine === 'claude'
          ? this.buildClaudeRemoteCommand(remoteDir, finalPrompt, thread.remoteSessionId || null, thread.permissionPolicy, remoteLogPath)
          : this.buildCodexRemoteCommand(remoteDir, finalPrompt, thread.remoteSessionId || null, thread.permissionPolicy, remoteLogPath, remoteImages);

      const child = spawn(
        sshBin,
        ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host.sshHost, remoteCmd],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        }
      );

      execEntry.child = child;

      if (useBidirectionalClaude) {
        const initPayload = JSON.stringify({
          type: 'user',
          message: { role: 'user', content: finalPrompt },
        });
        child.stdin.write(`${initPayload}\n`);
      } else {
        child.stdin.end();
      }

      let stdoutBuf = '';
      let stderrBuf = '';

      child.stdout.on('data', (chunk: Buffer) => {
        execEntry.bytesRead += chunk.length;
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          if (thread.engine === 'claude') {
            this.handleClaudeLine(thread.id, trimmed, child);
          } else {
            this.handleCodexLine(thread.id, trimmed);
          }
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });

      await new Promise<void>((resolve) => {
        child.on('error', (err) => {
          this.emitMessage(thread.id, 'system', 'error', `SSH 进程启动失败: ${err.message}`);
          resolve();
        });

        child.on('close', (code) => {
          if (stdoutBuf.trim()) {
            if (thread.engine === 'claude') this.handleClaudeLine(thread.id, stdoutBuf.trim(), child);
            else this.handleCodexLine(thread.id, stdoutBuf.trim());
          }

          this.store.upsertRemoteRun({
            threadId: thread.id,
            hostId: host.id,
            engine: thread.engine,
            remoteLogPath,
            byteOffset: execEntry.bytesRead,
            status: 'done',
          });

          // Clear any dangling approvals for this thread
          for (const [id, entry] of this.approvals.entries()) {
            if (entry.approval.threadId === thread.id) {
              this.approvals.delete(id);
              this.broadcast({ type: 'approval_resolved', approvalId: id, threadId: thread.id, approved: false });
            }
          }

          if (execEntry.aborted) {
            this.emitMessage(thread.id, 'system', 'system', '任务已被手动中止。');
          } else if (code !== 0) {
            const cleanErr = stderrBuf.trim().slice(-2000);
            this.emitMessage(
              thread.id,
              'system',
              'error',
              `远端进程退出码 ${code}${cleanErr ? `\n${cleanErr}` : ''}（如因断网/休眠中断，可点击工具栏「断线续传」拉回远端 WAL 日志）`
            );
          }
          resolve();
        });
      });

      // Pull changes back to local workspace
      if (syncMode === 'git-native') {
        try {
          const pulled = await this.gitNative.pullPatchBack({
            localPath: thread.projectPath,
            host,
            workstationId: cfg.workstationId,
            projectSlug,
            worktreeSlug: thread.worktreeSlug || undefined,
          });
          this.emitMessage(thread.id, 'system', 'system', pulled.summary);
        } catch (err) {
          this.emitMessage(
            thread.id,
            'system',
            'error',
            `Git-native 回传补丁失败：${err instanceof Error ? err.message : String(err)}`
          );
        }
      } else if (syncName) {
        try {
          await this.mutagen.flushSync(syncName);
          const sessions = await this.mutagen.listSessions();
          this.broadcast({ type: 'sync_updated', sessions });
        } catch (err) {
          this.emitMessage(
            thread.id,
            'system',
            'error',
            `任务结束后回传同步警告：${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      const latest = this.store.getThread(thread.id);
      const notifTitle = `TailDeck · @${host.alias}-${thread.engine} 已完成`;
      const notifBody = latest ? latest.title : '远端任务已结束并同步回本地';
      this.broadcast({
        type: 'notification',
        title: notifTitle,
        body: notifBody,
        threadId: thread.id,
        level: execEntry.aborted ? 'warn' : 'success',
      });
      if (this.configManager.get().notifyOnComplete && !execEntry.aborted) {
        sendOsNotification(notifTitle, notifBody);
      }
    } finally {
      this.broadcast({ type: 'message_draft_clear', threadId: thread.id });
      this.active.delete(thread.id);
      this.emitThread(thread.id);
      this.notifyCompletionWaiters(thread.id);
    }
  }

  private buildClaudeRemoteCommand(
    remoteDir: string,
    prompt: string,
    resumeId: string | null,
    policy: PermissionPolicy,
    remoteLogPath: string
  ): string {
    const parts: string[] = [
      'claude',
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
    ];
    if (resumeId) {
      parts.push('--resume', shQuote(resumeId));
    }
    if (policy === 'host-approve') {
      parts.push('--input-format', 'stream-json', '--permission-prompts', 'host');
      const inner = `set -o pipefail; mkdir -p "$HOME/.local/state/taildeck/runs" && cd ${remoteDir} && ${parts.join(' ')} | tee ${remoteLogPath}`;
      return `bash -lc ${shQuote(inner)}`;
    }
    if (policy === 'acceptEdits') {
      parts.push('--permission-mode', 'acceptEdits');
    } else if (policy === 'bypass') {
      parts.push('--dangerously-skip-permissions');
    }
    parts.push(shQuote(prompt));
    const inner = `set -o pipefail; mkdir -p "$HOME/.local/state/taildeck/runs" && cd ${remoteDir} && (${parts.join(' ')} < /dev/null) | tee ${remoteLogPath}`;
    return `bash -lc ${shQuote(inner)}`;
  }

  private buildCodexRemoteCommand(
    remoteDir: string,
    prompt: string,
    resumeId: string | null,
    policy: PermissionPolicy,
    remoteLogPath: string,
    remoteImages: string[] = []
  ): string {
    const flags: string[] = ['--json', '--skip-git-repo-check'];
    if (policy === 'bypass') {
      flags.push('--dangerously-bypass-approvals-and-sandbox');
    } else if (policy === 'acceptEdits') {
      flags.push('-s', 'workspace-write', '-c', shQuote('approval_policy="never"'));
    } else {
      flags.push('-s', 'workspace-write', '--approvals-reviewer', 'auto-review');
    }

    for (const img of remoteImages) {
      flags.push('-i', shQuote(img));
    }

    const cmd = resumeId
      ? `codex exec resume ${shQuote(resumeId)} ${flags.join(' ')} ${shQuote(prompt)} < /dev/null`
      : `codex exec -C ${remoteDir} ${flags.join(' ')} ${shQuote(prompt)} < /dev/null`;
    const inner = `set -o pipefail; mkdir -p "$HOME/.local/state/taildeck/runs" && cd ${remoteDir} && (${cmd}) | tee ${remoteLogPath}`;
    return `bash -lc ${shQuote(inner)}`;
  }

  private handleClaudeLine(threadId: string, line: string, child: ChildProcess | null, isReplay = false): void {
    if (!line.startsWith('{')) return;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const exec = this.active.get(threadId);
    const type = String(evt.type || '');
    const sessionId = typeof evt.session_id === 'string' ? evt.session_id : null;
    if (sessionId) {
      this.store.updateThread(threadId, { remoteSessionId: sessionId });
    }

    if (type === 'system' && evt.subtype === 'init') {
      if (exec && typeof evt.model === 'string') exec.lastModel = evt.model;
      this.emitMessage(threadId, 'system', 'system', `会话已就绪 · 模型 ${String(evt.model || 'claude')}`, {
        sessionId,
        model: evt.model,
        cwd: evt.cwd,
      });
      return;
    }

    if (type === 'control_request' && !isReplay && child) {
      const requestId = String(evt.request_id || crypto.randomUUID());
      const req = (evt.request || {}) as Record<string, unknown>;
      const toolName = String(req.tool_name || req.subtype || 'Tool');
      const input = (req.input && typeof req.input === 'object' ? req.input : req) as Record<string, unknown>;
      const summary =
        typeof input.command === 'string'
          ? input.command
          : typeof input.file_path === 'string'
            ? input.file_path
            : JSON.stringify(input).slice(0, 200);

      const thread = this.store.getThread(threadId);
      const host = thread ? this.configManager.get().hosts.find((h) => h.id === thread.hostId) : undefined;
      const risk = assessToolRisk({
        toolName,
        toolInput: input,
        hostRole: host?.role || 'dev',
        policy: thread?.permissionPolicy || 'host-approve',
      });

      const sendAllowOrDeny = (approved: boolean) => {
        const responsePayload = approved
          ? {
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: requestId,
                response: { behavior: 'allow', updatedInput: input },
              },
            }
          : {
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: requestId,
                response: { behavior: 'deny', message: 'User denied in TailDeck UI' },
              },
            };
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write(`${JSON.stringify(responsePayload)}\n`);
        }
      };

      // Zero-Trust Policy: low-risk read-only actions auto-approved and logged; medium/high/critical wait for human
      if (risk.autoApproveAllowed) {
        sendAllowOrDeny(true);
        this.store.addAuditLog({
          threadId,
          hostId: thread?.hostId || 'local',
          toolName,
          summary,
          riskLevel: risk.level,
          decision: 'auto_approved',
          reasons: risk.reasons,
        });
        return;
      }

      const approval: PendingApproval = {
        id: requestId,
        threadId,
        toolName,
        summary,
        input,
        riskLevel: risk.level,
        riskReasons: [...risk.reasons, risk.rollbackHint],
        createdAt: new Date().toISOString(),
      };

      this.approvals.set(requestId, {
        approval,
        hostId: thread?.hostId || 'local',
        riskLevel: risk.level,
        riskReasons: risk.reasons,
        respond: sendAllowOrDeny,
      });

      this.emitMessage(
        threadId,
        'system',
        'approval_request',
        `[${risk.level.toUpperCase()}] 等待审批：${toolName} — ${summary}`,
        {
          approvalId: requestId,
          toolName,
          input,
          riskLevel: risk.level,
          riskReasons: risk.reasons,
          rollbackHint: risk.rollbackHint,
        }
      );
      this.broadcast({ type: 'approval_requested', approval });
      if (this.configManager.get().notifyOnComplete) {
        sendOsNotification(`TailDeck 等待审批 (${risk.level.toUpperCase()})`, `${toolName}: ${summary}`);
      }
      return;
    }

    if (type === 'stream_event' && !isReplay && evt.event && typeof evt.event === 'object') {
      const inner = evt.event as Record<string, unknown>;
      if (inner.type === 'content_block_delta' && inner.delta && typeof inner.delta === 'object') {
        const delta = inner.delta as Record<string, unknown>;
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
          this.broadcast({ type: 'message_delta', threadId, delta: delta.text, kind: 'text' });
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
          this.broadcast({ type: 'message_delta', threadId, delta: delta.thinking, kind: 'thinking' });
        }
      }
      return;
    }

    if (type === 'assistant') {
      if (!isReplay) this.broadcast({ type: 'message_draft_clear', threadId });
      const message = (evt.message || {}) as Record<string, unknown>;
      if (exec && typeof message.model === 'string') exec.lastModel = message.model;
      const blocks = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
      for (const block of blocks) {
        const bType = String(block.type || '');
        if (bType === 'text' && typeof block.text === 'string' && block.text.trim()) {
          this.emitMessage(threadId, 'assistant', 'text', block.text, { model: message.model });
          if (!isReplay) this.scanForPorts(threadId, block.text);
        } else if (bType === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
          this.emitMessage(threadId, 'assistant', 'thinking', block.thinking);
        } else if (bType === 'tool_use') {
          const name = String(block.name || 'Tool');
          const input = block.input || {};
          this.emitMessage(threadId, 'assistant', 'tool_use', `${name}`, {
            toolId: block.id,
            toolName: name,
            input,
          });
        }
      }
      return;
    }

    if (type === 'user') {
      const message = (evt.message || {}) as Record<string, unknown>;
      const blocks = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
      for (const block of blocks) {
        if (block.type === 'tool_result') {
          const rawContent =
            typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content
                    .map((c: Record<string, unknown>) => (typeof c.text === 'string' ? c.text : JSON.stringify(c)))
                    .join('\n')
                : JSON.stringify(block.content ?? '');
          this.emitMessage(threadId, 'system', 'tool_result', rawContent.slice(0, 4000), {
            toolUseId: block.tool_use_id,
            isError: Boolean(block.is_error),
          });
          if (!isReplay) this.scanForPorts(threadId, rawContent);
        }
      }
      return;
    }

    if (type === 'result') {
      const durationMs =
        typeof evt.duration_ms === 'number' ? evt.duration_ms : exec ? Date.now() - exec.startedAt : 0;
      const costUsd = typeof evt.total_cost_usd === 'number' ? evt.total_cost_usd : 0;
      const isError = Boolean(evt.is_error);
      const usage = (evt.usage || {}) as Record<string, unknown>;
      const inputTokens = Number(usage.input_tokens) || 0;
      const cachedTokens =
        (Number(usage.cache_read_input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0);
      const outputTokens = Number(usage.output_tokens) || 0;

      const thread = this.store.getThread(threadId);
      if (thread && !isReplay) {
        this.store.addUsageRecord({
          threadId,
          projectId: thread.projectId,
          hostId: thread.hostId,
          engine: thread.engine,
          model: exec?.lastModel,
          inputTokens,
          cachedTokens,
          outputTokens,
          costUsd,
          durationMs,
          success: !isError,
        });
      }

      const summaryParts = [
        isError ? '执行出错' : '本轮完成',
        durationMs ? `${(durationMs / 1000).toFixed(1)}s` : null,
        costUsd > 0 ? `$${costUsd.toFixed(4)}` : null,
      ].filter(Boolean);

      this.emitMessage(threadId, 'system', isError ? 'error' : 'result', summaryParts.join(' · '), {
        durationMs,
        costUsd,
        usage: evt.usage,
        permissionDenials: evt.permission_denials,
      });

      // Close stdin for bidirectional stream-json once result arrives
      if (child && child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    }
  }

  private handleCodexLine(threadId: string, line: string, isReplay = false): void {
    if (!line.startsWith('{')) return;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const exec = this.active.get(threadId);
    const type = String(evt.type || '');
    if (type === 'thread.started' && typeof evt.thread_id === 'string') {
      this.store.updateThread(threadId, { remoteSessionId: evt.thread_id });
      this.emitMessage(threadId, 'system', 'system', `Codex 会话已就绪 · ${evt.thread_id.slice(0, 12)}`, {
        threadId: evt.thread_id,
      });
      return;
    }

    if (type === 'item.completed' && evt.item && typeof evt.item === 'object') {
      const item = evt.item as Record<string, unknown>;
      const itemType = String(item.type || '');
      if (itemType === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
        this.emitMessage(threadId, 'assistant', 'text', item.text, { phase: item.phase });
        if (!isReplay) this.scanForPorts(threadId, item.text);
      } else if (itemType === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
        this.emitMessage(threadId, 'assistant', 'thinking', item.text);
      } else if (itemType === 'command_execution') {
        const cmd = String(item.command || '');
        const out = String(item.aggregated_output || '');
        this.emitMessage(threadId, 'assistant', 'tool_use', `Bash: ${cmd}`, {
          toolName: 'Bash',
          input: { command: cmd },
          exitCode: item.exit_code,
        });
        if (out.trim()) {
          this.emitMessage(threadId, 'system', 'tool_result', out.slice(0, 4000), {
            exitCode: item.exit_code,
          });
          if (!isReplay) this.scanForPorts(threadId, out);
        }
      } else if (itemType === 'file_change') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        this.emitMessage(threadId, 'assistant', 'tool_use', `File Change (${changes.length} files)`, {
          toolName: 'FileChange',
          input: { changes },
        });
      } else if (itemType === 'mcp_tool_call') {
        this.emitMessage(threadId, 'assistant', 'tool_use', `MCP: ${String(item.tool || item.server || 'call')}`, {
          toolName: String(item.tool || 'mcp'),
          input: item.arguments || {},
        });
      }
      return;
    }

    if (type === 'turn.completed') {
      const usage = (evt.usage || {}) as Record<string, unknown>;
      const inputTokens = Number(usage.input_tokens) || 0;
      const cachedTokens = Number(usage.cached_input_tokens) || 0;
      const outputTokens = Number(usage.output_tokens) || 0;
      const durationMs = exec ? Date.now() - exec.startedAt : 0;

      const thread = this.store.getThread(threadId);
      if (thread && !isReplay) {
        this.store.addUsageRecord({
          threadId,
          projectId: thread.projectId,
          hostId: thread.hostId,
          engine: thread.engine,
          model: 'codex',
          inputTokens,
          cachedTokens,
          outputTokens,
          costUsd: 0,
          durationMs,
          success: true,
        });
      }

      const summary = `本轮完成 · in ${inputTokens} / cached ${cachedTokens} / out ${outputTokens}`;
      this.emitMessage(threadId, 'system', 'result', summary, { usage, durationMs });
      return;
    }

    if (type === 'turn.failed' || type === 'error') {
      const errObj = (evt.error || evt) as Record<string, unknown>;
      this.emitMessage(threadId, 'system', 'error', String(errObj.message || JSON.stringify(errObj)));
    }
  }
}
