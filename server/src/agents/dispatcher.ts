import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import type {
  AgentEngine,
  HostConfig,
  MessageRecord,
  PendingApproval,
  PermissionPolicy,
  ThreadRecord,
  WsServerEvent,
} from '@taildeck/shared';
import { buildRemoteDevPath, parseAgentMention, sanitizeSlug } from '@taildeck/shared';
import type { TailDeckStore } from '../db/store.js';
import type { ConfigManager } from '../platform/config.js';
import { discoverBinaries, execBin, sendOsNotification, shQuote } from '../platform/env.js';
import type { MutagenManager } from '../sync/mutagen.js';

interface ActiveExecution {
  child: ChildProcess | null;
  threadId: string;
  aborted: boolean;
}

interface PendingApprovalInternal {
  approval: PendingApproval;
  respond: (approved: boolean) => void;
}

export class AgentDispatcher {
  private readonly active = new Map<string, ActiveExecution>();
  private readonly approvals = new Map<string, PendingApprovalInternal>();

  constructor(
    private readonly configManager: ConfigManager,
    private readonly store: TailDeckStore,
    private readonly mutagen: MutagenManager,
    private readonly broadcast: (event: WsServerEvent) => void
  ) {}

  isRunning(threadId: string): boolean {
    return this.active.has(threadId);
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

    const msg = this.store.addMessage({
      threadId: entry.approval.threadId,
      role: 'system',
      kind: 'approval_response',
      content: approved ? `已批准工具调用：${entry.approval.toolName}` : `已拒绝工具调用：${entry.approval.toolName}`,
      meta: { approvalId, approved, toolName: entry.approval.toolName },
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

  async sendPrompt(input: {
    threadId: string;
    prompt: string;
    overrideHostId?: string;
    overrideEngine?: AgentEngine;
    overridePolicy?: PermissionPolicy;
    withGit?: boolean;
    attachments?: string[];
  }): Promise<{ thread: ThreadRecord }> {
    const existing = this.store.getThread(input.threadId);
    if (!existing) throw new Error('会话不存在');
    if (this.active.has(input.threadId)) {
      throw new Error('该会话正在执行任务，请等待完成或先点击中止');
    }

    const cfg = this.configManager.get();
    const mention = parseAgentMention(input.prompt, cfg.hosts);
    const targetEngine = input.overrideEngine || mention?.engine || existing.engine;
    const isLocalEngine = targetEngine === 'local-claude';
    const targetHostId = isLocalEngine ? 'local' : input.overrideHostId || mention?.hostId || existing.hostId;
    const basePrompt = mention ? mention.cleanedPrompt : input.prompt.trim();
    const policy = input.overridePolicy || existing.permissionPolicy;

    if (!basePrompt) {
      throw new Error('请输入要执行的任务内容');
    }

    const attachments = (input.attachments || []).filter((a) => typeof a === 'string' && a.trim() && !a.includes('..'));
    const cleanedPrompt =
      attachments.length > 0
        ? `[参考文件]\n${attachments.map((f) => `- ${f}`).join('\n')}\n\n${basePrompt}`
        : basePrompt;

    let host: HostConfig | null = null;
    if (!isLocalEngine) {
      host = cfg.hosts.find((h) => h.id === targetHostId) || null;
      if (!host) throw new Error(`找不到目标 VPS 主机: ${targetHostId}`);
    }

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
      mention: isLocalEngine ? '@local-claude' : `@${host!.alias}-${targetEngine}`,
      attachments: attachments.length > 0 ? attachments : undefined,
    });

    // Mark active synchronously before async Mutagen sync starts to prevent double-submit or premature idle status
    const execEntry: ActiveExecution = { child: null, threadId: existing.id, aborted: false };
    this.active.set(existing.id, execEntry);
    this.emitThread(existing.id);

    if (isLocalEngine) {
      void this.executeLocalTurn(updatedThread, cleanedPrompt, execEntry);
    } else {
      void this.executeRemoteTurn(updatedThread, host!, cleanedPrompt, input.withGit ?? cfg.defaultWithGit, execEntry);
    }

    return { thread: { ...updatedThread, running: true } };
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

  private async executeLocalTurn(
    thread: ThreadRecord,
    prompt: string,
    execEntry: ActiveExecution
  ): Promise<void> {
    try {
      const claudeBin = discoverBinaries().claude;
      if (!claudeBin) {
        this.emitMessage(thread.id, 'system', 'error', '本机未找到 claude CLI，请先安装或切换到 @phoenix-claude / @sj-claude');
        return;
      }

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
        args.push(prompt);
      }

      const child = spawn(claudeBin, args, {
        cwd: thread.projectPath,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      execEntry.child = child;

      if (useBidi) {
        child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`);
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
    }
  }

  private async executeRemoteTurn(
    thread: ThreadRecord,
    host: HostConfig,
    prompt: string,
    withGit: boolean,
    execEntry: ActiveExecution
  ): Promise<void> {
    const cfg = this.configManager.get();
    const projectSlug = sanitizeSlug(path.basename(thread.projectPath));
    const dirSlug = thread.worktreeSlug
      ? sanitizeSlug(`${projectSlug}--${thread.worktreeSlug}`)
      : projectSlug;
    const remoteDir = buildRemoteDevPath(host.remoteDevRoot, cfg.workstationId, dirSlug);

    let syncName: string | undefined;
    try {
      try {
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

      const sshBin = discoverBinaries().ssh;
      if (!sshBin) {
        this.emitMessage(thread.id, 'system', 'error', '未找到本机 ssh 可执行文件');
        return;
      }

      const useBidirectionalClaude = thread.engine === 'claude' && thread.permissionPolicy === 'host-approve';
      const remoteCmd =
        thread.engine === 'claude'
          ? this.buildClaudeRemoteCommand(remoteDir, prompt, thread.remoteSessionId || null, thread.permissionPolicy)
          : this.buildCodexRemoteCommand(remoteDir, prompt, thread.remoteSessionId || null, thread.permissionPolicy);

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
          message: { role: 'user', content: prompt },
        });
        child.stdin.write(`${initPayload}\n`);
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
              `远端进程退出码 ${code}${cleanErr ? `\n${cleanErr}` : ''}`
            );
          }
          resolve();
        });
      });

      // Flush Mutagen immediately so local Git Diff reflects remote edits right away
      if (syncName) {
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
    }
  }

  private buildClaudeRemoteCommand(
    remoteDir: string,
    prompt: string,
    resumeId: string | null,
    policy: PermissionPolicy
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
      const inner = `cd ${remoteDir} && ${parts.join(' ')}`;
      return `bash -lc ${shQuote(inner)}`;
    }
    if (policy === 'acceptEdits') {
      parts.push('--permission-mode', 'acceptEdits');
    } else if (policy === 'bypass') {
      parts.push('--dangerously-skip-permissions');
    }
    parts.push(shQuote(prompt));
    const inner = `cd ${remoteDir} && ${parts.join(' ')} < /dev/null`;
    return `bash -lc ${shQuote(inner)}`;
  }

  private buildCodexRemoteCommand(
    remoteDir: string,
    prompt: string,
    resumeId: string | null,
    policy: PermissionPolicy
  ): string {
    const flags: string[] = ['--json', '--skip-git-repo-check'];
    if (policy === 'bypass') {
      flags.push('--dangerously-bypass-approvals-and-sandbox');
    } else if (policy === 'acceptEdits') {
      flags.push('-s', 'workspace-write', '-c', shQuote('approval_policy="never"'));
    } else {
      flags.push('-s', 'workspace-write', '--approvals-reviewer', 'auto-review');
    }

    const cmd = resumeId
      ? `codex exec resume ${shQuote(resumeId)} ${flags.join(' ')} ${shQuote(prompt)} < /dev/null`
      : `codex exec -C ${remoteDir} ${flags.join(' ')} ${shQuote(prompt)} < /dev/null`;
    const inner = `cd ${remoteDir} && ${cmd}`;
    return `bash -lc ${shQuote(inner)}`;
  }

  private handleClaudeLine(threadId: string, line: string, child: ChildProcess): void {
    if (!line.startsWith('{')) return;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = String(evt.type || '');
    const sessionId = typeof evt.session_id === 'string' ? evt.session_id : null;
    if (sessionId) {
      this.store.updateThread(threadId, { remoteSessionId: sessionId });
    }

    if (type === 'system' && evt.subtype === 'init') {
      this.emitMessage(threadId, 'system', 'system', `会话已就绪 · 模型 ${String(evt.model || 'claude')}`, {
        sessionId,
        model: evt.model,
        cwd: evt.cwd,
      });
      return;
    }

    if (type === 'control_request') {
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

      const approval: PendingApproval = {
        id: requestId,
        threadId,
        toolName,
        summary,
        input,
        createdAt: new Date().toISOString(),
      };

      this.approvals.set(requestId, {
        approval,
        respond: (approved: boolean) => {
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
        },
      });

      this.emitMessage(threadId, 'system', 'approval_request', `等待审批：${toolName} — ${summary}`, {
        approvalId: requestId,
        toolName,
        input,
      });
      this.broadcast({ type: 'approval_requested', approval });
      if (this.configManager.get().notifyOnComplete) {
        sendOsNotification('TailDeck 等待审批', `${toolName}: ${summary}`);
      }
      return;
    }

    if (type === 'stream_event' && evt.event && typeof evt.event === 'object') {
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
      this.broadcast({ type: 'message_draft_clear', threadId });
      const message = (evt.message || {}) as Record<string, unknown>;
      const blocks = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
      for (const block of blocks) {
        const bType = String(block.type || '');
        if (bType === 'text' && typeof block.text === 'string' && block.text.trim()) {
          this.emitMessage(threadId, 'assistant', 'text', block.text, { model: message.model });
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
        }
      }
      return;
    }

    if (type === 'result') {
      const durationMs = typeof evt.duration_ms === 'number' ? evt.duration_ms : undefined;
      const costUsd = typeof evt.total_cost_usd === 'number' ? evt.total_cost_usd : undefined;
      const isError = Boolean(evt.is_error);
      const summaryParts = [
        isError ? '执行出错' : '本轮完成',
        durationMs ? `${(durationMs / 1000).toFixed(1)}s` : null,
        costUsd !== undefined ? `$${costUsd.toFixed(4)}` : null,
      ].filter(Boolean);

      this.emitMessage(threadId, 'system', isError ? 'error' : 'result', summaryParts.join(' · '), {
        durationMs,
        costUsd,
        usage: evt.usage,
        permissionDenials: evt.permission_denials,
      });

      // Close stdin for bidirectional stream-json once result arrives
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    }
  }

  private handleCodexLine(threadId: string, line: string): void {
    if (!line.startsWith('{')) return;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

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
      const summary = `本轮完成 · in ${usage.input_tokens ?? 0} / cached ${usage.cached_input_tokens ?? 0} / out ${usage.output_tokens ?? 0}`;
      this.emitMessage(threadId, 'system', 'result', summary, { usage });
      return;
    }

    if (type === 'turn.failed' || type === 'error') {
      const errObj = (evt.error || evt) as Record<string, unknown>;
      this.emitMessage(threadId, 'system', 'error', String(errObj.message || JSON.stringify(errObj)));
    }
  }
}
