import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActiveTaskSummary,
  AgentEngine,
  QueuedPromptItem,
  AgentRoleConfig,
  CheckpointRecord,
  HostConfig,
  MessageRecord,
  PendingApproval,
  PermissionPolicy,
  ReasoningEffort,
  RiskLevel,
  SyncBackendMode,
  ThreadRecord,
  WsServerEvent,
} from '@taildeck/shared';
import { buildRemoteDevPath, buildRemoteGitNativePath, parseAgentMention, sanitizeSlug } from '@taildeck/shared';
import type { TailDeckStore } from '../db/store.js';
import type { GitEngine } from '../git/gitEngine.js';
import { extractListeningPorts } from '../hosts/portForward.js';
import type { ConfigManager } from '../platform/config.js';
import { discoverBinaries, execBin, sendOsNotification, shQuote, streamFileToProcess } from '../platform/env.js';
import { buildSshArgs, execSshControl } from '../platform/ssh.js';
import type { GitNativeSyncManager } from '../sync/gitNative.js';
import type { MutagenManager } from '../sync/mutagen.js';
import { assessToolRisk } from './riskPolicy.js';

const VALID_EFFORTS = new Set<ReasoningEffort>(['low', 'medium', 'high', 'xhigh', 'max']);

export function normalizeModel(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!/^[a-zA-Z0-9._:/\[\]-]{1,120}$/.test(trimmed)) {
    throw new Error(`非法的模型名称: ${trimmed}`);
  }
  return trimmed;
}

export function normalizeEffort(raw?: string | null): ReasoningEffort | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase() as ReasoningEffort;
  if (!lower) return undefined;
  if (!VALID_EFFORTS.has(lower)) {
    throw new Error(`非法的推理强度: ${raw}（仅支持 low / medium / high / xhigh / max）`);
  }
  return lower;
}

export function quoteRemotePath(remotePath: string): string {
  if (remotePath === '~') return '"$HOME"';
  if (remotePath.startsWith('~/')) {
    const rest = remotePath.slice(2).replace(/(["\\$`])/g, '\\$1');
    return `"$HOME/${rest}"`;
  }
  if (remotePath.startsWith('$HOME/')) {
    const rest = remotePath.slice('$HOME/'.length).replace(/(["\\$`])/g, '\\$1');
    return `"$HOME/${rest}"`;
  }
  return shQuote(remotePath);
}

export function wrapRemoteCommandWithPidFile(remoteCmd: string, pidFile: string): string {
  // Keep a foreground supervisor even for an explicit exec/exit in remoteCmd.
  const script = [
    `td_file=${shQuote(pidFile)}`,
    `(umask 077; set -C; printf '%s\\n' "$$" > "$td_file") || exit 1`,
    `trap 'rm -f -- "$td_file"' EXIT`,
    '(',
    remoteCmd,
    ')',
  ].join('\n');
  return `sh -c ${shQuote(script)}`;
}

function remoteCleanupCommand(pidFile: string): string {
  // A stale PID or a replaced file must never authorize killing an unrelated tree.
  // Snapshot descendants before TERM since bash | tee may exit and orphan the CLI.
  return [
    'export LC_ALL=C',
    `file=${shQuote(pidFile)}`,
    'for n in 1 2 3 4 5; do [ -s "$file" ] && break; sleep 0.1; done',
    '[ -f "$file" ] && [ ! -L "$file" ] || exit 0',
    'IFS= read -r pid < "$file" || exit 1',
    'case "$pid" in ""|0*|*[!0-9]*) exit 1;; esac',
    '[ "$pid" -gt 1 ] && [ "$pid" -le 2147483647 ] || exit 1',
    `marker=${shQuote("sh -c td_file=" + shQuote(pidFile))}`,
    'is_wrapper() { case "$(ps -ww -p "$pid" -o args=)" in "$marker"*|/bin/"$marker"*|/usr/bin/"$marker"*) return 0;; *) return 1;; esac; }',
    'is_wrapper || exit 1',
    `children=$(ps -A -o pid=,ppid=,lstart= | awk -v root="$pid" '
      { parent[$1]=$2; birth[$1]=$3 $4 $5 $6 $7 }
      END {
        for (p in parent) {
          for (a=parent[p]; a>1 && a in parent; a=parent[a]) {
            if (a==root) { print p ":" birth[p]; break }
            if (parent[a]==a) break
          }
        }
      }')`,
    'signal_children() {',
    '  for entry in $children; do',
    '    child=${entry%%:*}',
    '    born=$(ps -p "$child" -o lstart= 2>/dev/null | tr -d "[:space:]")',
    '    [ -n "$born" ] && [ "$born" = "${entry#*:}" ] && kill "-$1" "$child" 2>/dev/null',
    '  done',
    '}',
    'is_wrapper || exit 1',
    'signal_children TERM',
    'if is_wrapper; then pkill -TERM -P "$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null; fi',
    'sleep 1',
    'signal_children KILL',
    'if is_wrapper; then pkill -KILL -P "$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null; fi',
    'rm -f -- "$file"',
  ].join('\n');
}

export function buildRemoteWalBootstrap(threadId: string, remoteStateRoot?: string): string {
  const safeId = threadId.replace(/[^a-zA-Z0-9._-]+/g, '-') || 'run';
  const fileName = `${safeId}.jsonl`;
  const candidates: string[] = [];
  if (remoteStateRoot && remoteStateRoot.trim()) {
    const trimmed = remoteStateRoot.trim().replace(/\/+$/, '');
    if (trimmed === '~') {
      candidates.push('"$HOME/runs"');
    } else if (trimmed.startsWith('~/')) {
      const rest = trimmed.slice(2).replace(/(["\\$`])/g, '\\$1');
      candidates.push(`"$HOME/${rest}/runs"`);
    } else {
      candidates.push(shQuote(`${trimmed}/runs`));
    }
  }
  candidates.push(
    '"${XDG_STATE_HOME:-$HOME/.local/state}/taildeck/runs"',
    '"$HOME/.taildeck/runs"',
    '"$HOME/dev-tmp/.taildeck-runs"',
    '"/tmp/taildeck-runs-$(id -u)"'
  );
  return [
    'WAL_DIR=""',
    'WAL_ERRS=""',
    `for d in ${candidates.join(' ')}; do if mkdir -p "$d" 2>/dev/null && [ -w "$d" ] && { [ ! -e "$d/${fileName}" ] || [ -w "$d/${fileName}" ]; }; then WAL_DIR="$d"; break; else _err=$(mkdir -p "$d" 2>&1 || true); [ -z "$_err" ] && _err="not writable"; WAL_ERRS="$WAL_ERRS [$d: $_err]"; fi; done`,
    'if [ -z "$WAL_DIR" ]; then echo "TailDeck WAL error: no writable directory (tried:$WAL_ERRS)" >&2; exit 1; fi',
    `WAL_FILE="$WAL_DIR/${fileName}"`,
    'printf "__TAILDECK_WAL__:%s\\n" "$WAL_FILE" >&2',
  ].join('; ');
}

export function buildClaudeRemoteCommand(options: {
  remoteDir: string;
  prompt: string;
  resumeId: string | null;
  policy: PermissionPolicy;
  threadId: string;
  remoteStateRoot?: string;
  model?: string | null;
  effort?: ReasoningEffort | null;
}): string {
  const { remoteDir, prompt, resumeId, policy, threadId, remoteStateRoot } = options;
  const safeModel = normalizeModel(options.model);
  const safeEffort = normalizeEffort(options.effort);
  const safeRemoteDir = quoteRemotePath(remoteDir);
  const walBootstrap = buildRemoteWalBootstrap(threadId, remoteStateRoot);
  const parts: string[] = [
    'claude',
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
  ];
  if (safeModel) {
    parts.push('--model', shQuote(safeModel));
  }
  if (safeEffort) {
    parts.push('--effort', shQuote(safeEffort));
  }
  if (resumeId) {
    parts.push('--resume', shQuote(resumeId));
  }
  if (policy === 'host-approve') {
    parts.push('--input-format', 'stream-json', '--permission-prompt-tool', 'stdio');
    const inner = `set -o pipefail; ${walBootstrap}; cd ${safeRemoteDir} && printf "__TAILDECK_CWD__:%s\\n" "$PWD" >&2 && ${parts.join(' ')} | tee "$WAL_FILE"`;
    return `bash -lc ${shQuote(inner)}`;
  }
  if (policy === 'acceptEdits') {
    parts.push('--permission-mode', 'acceptEdits');
  } else if (policy === 'bypass') {
    parts.push('--dangerously-skip-permissions');
  }
  parts.push(shQuote(prompt));
  const inner = `set -o pipefail; ${walBootstrap}; cd ${safeRemoteDir} && printf "__TAILDECK_CWD__:%s\\n" "$PWD" >&2 && (${parts.join(' ')} < /dev/null) | tee "$WAL_FILE"`;
  return `bash -lc ${shQuote(inner)}`;
}

export function buildCodexRemoteCommand(options: {
  remoteDir: string;
  prompt: string;
  resumeId: string | null;
  policy: PermissionPolicy;
  threadId: string;
  remoteStateRoot?: string;
  remoteImages?: string[];
  model?: string | null;
  effort?: ReasoningEffort | null;
}): string {
  const { remoteDir, prompt, resumeId, policy, threadId, remoteStateRoot, remoteImages = [] } = options;
  const safeModel = normalizeModel(options.model);
  const safeEffort = normalizeEffort(options.effort);
  const safeRemoteDir = quoteRemotePath(remoteDir);
  const walBootstrap = buildRemoteWalBootstrap(threadId, remoteStateRoot);
  const flags: string[] = ['--json', '--skip-git-repo-check'];
  if (safeModel) {
    flags.push('-m', shQuote(safeModel));
  }
  if (safeEffort) {
    flags.push('--effort', shQuote(safeEffort));
  }
  if (policy === 'bypass') {
    flags.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (policy === 'acceptEdits') {
    if (!resumeId) {
      flags.push('-s', 'workspace-write');
    }
    flags.push('-c', shQuote('approval_policy="never"'));
  } else {
    if (!resumeId) {
      flags.push('-s', 'workspace-write');
    }
    flags.push('--approvals-reviewer', 'auto-review');
  }

  for (const img of remoteImages) {
    flags.push('-i', shQuote(img));
  }

  const cmd = resumeId
    ? `codex exec resume ${flags.join(' ')} ${shQuote(resumeId)} ${shQuote(prompt)} < /dev/null`
    : `codex exec -C ${safeRemoteDir} ${flags.join(' ')} ${shQuote(prompt)} < /dev/null`;
  const inner = `set -o pipefail; ${walBootstrap}; cd ${safeRemoteDir} && printf "__TAILDECK_CWD__:%s\\n" "$PWD" >&2 && (${cmd}) | tee "$WAL_FILE"`;
  return `bash -lc ${shQuote(inner)}`;
}

export function formatPermissionDenialsSummary(denials: unknown[], policy: PermissionPolicy): string {
  if (!Array.isArray(denials) || denials.length === 0) return '';
  const counts = new Map<string, number>();
  const samples: string[] = [];
  for (const raw of denials) {
    const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const tool = String(d.tool_name || d.tool || 'Tool');
    counts.set(tool, (counts.get(tool) || 0) + 1);
    if (samples.length < 4) {
      const inp = (d.tool_input && typeof d.tool_input === 'object' ? d.tool_input : d.input && typeof d.input === 'object' ? d.input : {}) as Record<string, unknown>;
      const detail =
        typeof inp.command === 'string'
          ? inp.command.slice(0, 60)
          : typeof inp.query === 'string'
            ? inp.query.slice(0, 60)
            : typeof inp.file_path === 'string'
              ? inp.file_path.slice(0, 60)
              : typeof inp.url === 'string'
                ? inp.url.slice(0, 60)
                : '';
      samples.push(detail ? `${tool}(${detail})` : tool);
    }
  }
  const countText = Array.from(counts.entries())
    .map(([tool, n]) => `${tool}×${n}`)
    .join(', ');
  const sampleText = samples.length > 0 ? `；示例：${samples.join(' / ')}` : '';
  if (policy === 'host-approve') {
    return `⚠️ 有 ${denials.length} 次工具调用在交互审批中未被批准（${countText}${sampleText}）。可在审批弹窗点击批准，或隔离开发机切换至 bypass。`;
  }
  return `⚠️ 有 ${denials.length} 次工具调用被拒绝（${countText}${sampleText}）。当前非交互策略 ${policy} 会拒绝未预授权的 Bash/WebSearch；如需审批执行请切换至 host-approve，隔离开发机可切换至 bypass。`;
}

interface ActiveExecution {
  child: ChildProcess | null;
  threadId: string;
  hostId: string;
  engine: AgentEngine;
  aborted: boolean;
  abortController: AbortController;
  startedAt: number;
  lastModel?: string;
  remoteLogPath?: string;
  remotePidFile?: string;
  remoteHost?: HostConfig;
  workspaceRoot?: string;
  agentStarted: boolean;
  bytesRead: number;
  detectedPorts: Set<number>;
}

const IMAGE_UPLOAD_IDLE_TIMEOUT_MS = 30_000;
const IMAGE_UPLOAD_TOTAL_TIMEOUT_MS = 180_000;
const IMAGE_UPLOAD_CONCURRENCY = 3;

interface HostUploadGate {
  active: number;
  waiters: Array<() => void>;
}

interface RemoteImageEntry {
  localPath: string;
  remoteName: string;
  remotePath: string;
}

const hostUploadGates = new Map<string, HostUploadGate>();

/** Process-wide per-host upload slot limiter (max 3 concurrent bulk SSH streams). */
async function acquireHostImageSlot(key: string): Promise<() => void> {
  let gate = hostUploadGates.get(key);
  if (!gate) {
    gate = { active: 0, waiters: [] };
    hostUploadGates.set(key, gate);
  }
  const state = gate;
  while (state.active >= IMAGE_UPLOAD_CONCURRENCY) {
    await new Promise<void>((resolve) => state.waiters.push(resolve));
  }
  state.active++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.active--;
    const next = state.waiters.shift();
    if (next) {
      next();
    } else if (state.active === 0 && state.waiters.length === 0) {
      if (hostUploadGates.get(key) === state) hostUploadGates.delete(key);
    }
  };
}

interface PendingApprovalInternal {
  approval: PendingApproval;
  hostId: string;
  riskLevel: RiskLevel;
  riskReasons: string[];
  respond: (approved: boolean) => void;
}

export class AgentDispatcher {
  private readonly queues = new Map<string, QueuedPromptItem[]>();
  private readonly active = new Map<string, ActiveExecution>();
  private readonly remoteCleanups = new Set<Promise<void>>();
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

  getActiveTasks(): ActiveTaskSummary[] {
    const tasks: ActiveTaskSummary[] = [];
    for (const [threadId, exec] of this.active) {
      const thread = this.store.getThread(threadId);
      if (!thread) continue;
      tasks.push({
        threadId, projectId: thread.projectId, title: thread.title,
        hostId: exec.hostId, engine: exec.engine,
        model: exec.lastModel ?? thread.model ?? undefined,
        effort: thread.effort ?? undefined,
        startedAt: new Date(exec.startedAt).toISOString(),
        hasRemotePid: Boolean(exec.remotePidFile),
      });
    }
    return tasks;
  }

  listQueuedPrompts(threadId?: string): Record<string, QueuedPromptItem[]> {
    if (threadId !== undefined) return { [threadId]: [...(this.queues.get(threadId) ?? [])] };
    return Object.fromEntries(Array.from(this.queues, ([id, items]) => [id, [...items]]));
  }

  private publishQueue(threadId: string, queue: QueuedPromptItem[]): QueuedPromptItem[] {
    if (!queue.length) this.queues.delete(threadId);
    const items = [...queue];
    this.broadcast({ type: 'queue_updated', threadId, items });
    return items;
  }

  enqueuePrompt(
    threadId: string, input: Omit<QueuedPromptItem, 'id' | 'threadId' | 'createdAt'>
  ): { queued: QueuedPromptItem; items: QueuedPromptItem[] } {
    if (!this.store.getThread(threadId)) throw new Error('会话不存在');
    if (typeof input.prompt !== 'string' || !input.prompt.trim()) throw new Error('请输入要执行的任务内容');
    const queue = this.queues.get(threadId) ?? [];
    if (queue.length >= 20) throw new Error('每个会话最多排队 20 条任务');
    const queued: QueuedPromptItem = {
      threadId, prompt: input.prompt.trim(),
      attachments: input.attachments?.slice(), imagePaths: input.imagePaths?.slice(),
      overrideHostId: input.overrideHostId, overrideEngine: input.overrideEngine,
      overrideModel: input.overrideModel, overrideEffort: input.overrideEffort,
      overridePolicy: input.overridePolicy,
      id: `q_${crypto.randomBytes(6).toString('hex')}`, createdAt: new Date().toISOString(),
    };
    queue.push(queued);
    this.queues.set(threadId, queue);
    const items = this.publishQueue(threadId, queue);
    if (!this.active.has(threadId)) this.drainQueue(threadId);
    return { queued, items };
  }

  cancelQueuedPrompt(threadId: string, queueId: string): { removed: boolean; items: QueuedPromptItem[] } {
    const queue = this.queues.get(threadId) ?? [];
    const index = queue.findIndex((item) => item.id === queueId);
    if (index < 0) return { removed: false, items: [...queue] };
    queue.splice(index, 1);
    return { removed: true, items: this.publishQueue(threadId, queue) };
  }

  private drainQueue(threadId: string): void {
    if (!this.queues.has(threadId)) return;
    queueMicrotask(() => {
      // Recheck after cancellation or a competing submit. sendPrompt claims active synchronously.
      const queue = this.queues.get(threadId);
      if (!queue?.length || this.active.has(threadId)) return;
      const item = queue.shift()!;
      this.publishQueue(threadId, queue);
      void this.sendPrompt(item).catch((err: unknown) => {
        this.broadcast({
          type: 'notification', threadId, level: 'error', title: '排队任务启动失败',
          body: err instanceof Error ? err.message : String(err),
        });
        if (!this.active.has(threadId)) this.drainQueue(threadId);
      });
    });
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
    if (exec.aborted) return true;
    exec.aborted = true;
    if (exec.remoteHost && exec.remotePidFile) {
      const cleanup = this.cleanupRemoteRun(exec.remoteHost, exec.remotePidFile)
        .catch((err) => console.warn('远端 Agent 中止失败', threadId, err));
      this.remoteCleanups.add(cleanup);
      void cleanup.finally(() => this.remoteCleanups.delete(cleanup));
    }
    exec.abortController.abort();
    exec.child?.kill('SIGTERM');
    return true;
  }

  private async cleanupRemoteRun(host: HostConfig, pidFile: string): Promise<void> {
    const ssh = discoverBinaries().ssh;
    if (!ssh) throw new Error('未找到 ssh 可执行文件');
    const result = await execSshControl(ssh, host.sshHost, remoteCleanupCommand(pidFile), {
      connectTimeoutSec: 2,
      timeoutMs: 3800,
    });
    if (result.code !== 0) throw new Error(result.stderr || '无法确认远端进程身份或退出状态');
  }

  async abortAll(): Promise<void> {
    for (const id of this.active.keys()) this.abort(id);
    if (!this.remoteCleanups.size) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(this.remoteCleanups),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 4000); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  getActiveRemoteRuns(hostId?: string): Array<{
    threadId: string; hostId: string; engine: AgentEngine; remotePidFile?: string;
  }> {
    return [...this.active.values()]
      .filter((run) => run.remoteHost && (hostId === undefined || run.hostId === hostId))
      .map(({ threadId, hostId, engine, remotePidFile }) => ({ threadId, hostId, engine, remotePidFile }));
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

  private async maybeCreateCheckpoint(thread: ThreadRecord, label: string): Promise<CheckpointRecord | null> {
    try {
      if (!fs.existsSync(path.join(thread.projectPath, '.git'))) return null;
      const snap = await this.git.createCheckpointSnapshot(thread.projectPath, label);
      if (!snap) return null;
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
      return cp;
    } catch {
      // Never block execution if checkpoint snapshot fails
      return null;
    }
  }

  private async cleanupOrphanCheckpoint(cp: CheckpointRecord | null): Promise<void> {
    if (!cp) return;
    try {
      await this.git.deleteCheckpointRef(cp.projectPath, cp.gitRef);
    } catch {
      // ignore cleanup error
    }
    try {
      this.store.deleteCheckpoint(cp.id);
    } catch {
      // ignore cleanup error
    }
  }

  async sendPrompt(input: {
    threadId: string;
    prompt: string;
    overrideHostId?: string;
    overrideEngine?: AgentEngine;
    overridePolicy?: PermissionPolicy;
    overrideModel?: string;
    overrideEffort?: ReasoningEffort;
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

    // Resolve model & effort: explicit override > role > existing thread (if same target) > host defaults
    const switchedTarget = targetHostId !== existing.hostId || targetEngine !== existing.engine;
    const hostDefaults =
      host && targetEngine === 'claude'
        ? { model: host.claudeModel, effort: host.claudeEffort }
        : host && targetEngine === 'codex'
          ? { model: host.codexModel, effort: host.codexEffort }
          : {};
    const resolvedModel = normalizeModel(
      input.overrideModel !== undefined
        ? input.overrideModel
        : resolvedRole?.model !== undefined
          ? resolvedRole.model
          : switchedTarget
            ? hostDefaults.model
            : existing.model ?? hostDefaults.model
    );
    const resolvedEffort = normalizeEffort(
      input.overrideEffort !== undefined
        ? input.overrideEffort
        : resolvedRole?.effort !== undefined
          ? resolvedRole.effort
          : switchedTarget
            ? hostDefaults.effort
            : existing.effort ?? hostDefaults.effort
    );

    const resetSession =
      switchedTarget || (targetEngine === 'codex' && resolvedModel !== (existing.model || undefined));
    const updatedThread = this.store.updateThread(existing.id, {
      hostId: targetHostId,
      engine: targetEngine,
      model: resolvedModel ?? null,
      effort: resolvedEffort ?? null,
      permissionPolicy: policy,
      remoteSessionId: resetSession ? null : existing.remoteSessionId,
      title:
        existing.title === '新会话' || existing.title === 'New Session'
          ? basePrompt.slice(0, 42)
          : existing.title,
    })!;

    this.emitMessage(existing.id, 'user', 'text', input.prompt.trim(), {
      hostId: targetHostId,
      engine: targetEngine,
      model: resolvedModel,
      effort: resolvedEffort,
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
      remoteHost: host ?? undefined,
      engine: targetEngine,
      aborted: false,
      abortController: new AbortController(),
      startedAt: Date.now(),
      lastModel: resolvedModel,
      workspaceRoot: isLocalEngine ? path.resolve(updatedThread.projectPath) : undefined,
      agentStarted: false,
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

    if (!run.remoteLogPath || run.remoteLogPath.startsWith('pending:')) {
      throw new Error('远端 WAL 日志路径尚未建立（任务可能在前置阶段即失败）');
    }
    const startByte = Math.max(1, run.byteOffset + 1);
    const quotedPath = quoteRemotePath(run.remoteLogPath);
    const cmd = `if [ -f ${quotedPath} ]; then tail -c +${startByte} ${quotedPath}; fi`;
    const res = await execSshControl(sshBin, host.sshHost, `bash -lc ${shQuote(cmd)}`, {
      connectTimeoutSec: 12,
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

  private async transferImagesToRemote(
    host: HostConfig,
    remoteDir: string,
    localImages: string[],
    options: { signal?: AbortSignal } = {}
  ): Promise<string[]> {
    if (localImages.length === 0) return [];
    const sshBin = discoverBinaries().ssh;
    if (!sshBin) return [];

    if (process.env.TAILDECK_LEGACY_IMAGE_UPLOAD === '1') {
      return this.transferImagesToRemoteLegacy(sshBin, host, remoteDir, localImages);
    }

    const imagesDir = `${remoteDir}/.taildeck-images`;
    const entries: RemoteImageEntry[] = [];
    for (const imgPath of localImages) {
      try {
        const data = fs.readFileSync(imgPath);
        const hash12 = crypto.createHash('sha256').update(data).digest('hex').slice(0, 12);
        const rawExt = path.extname(imgPath).toLowerCase();
        const ext = /^\.[a-z0-9]+$/.test(rawExt) ? rawExt : '.png';
        const rawStem = path.basename(imgPath, path.extname(imgPath));
        const slug =
          rawStem
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'image';
        const remoteName = `${hash12}-${slug}${ext}`;
        entries.push({
          localPath: imgPath,
          remoteName,
          remotePath: `${imagesDir}/${remoteName}`,
        });
      } catch {
        // Missing or unreadable local image: skip it.
      }
    }
    if (entries.length === 0) return [];

    const uniqueEntries = Array.from(new Map(entries.map((e) => [e.remoteName, e])).values());
    const dirQ = quoteRemotePath(imagesDir);
    const existsChecks = uniqueEntries
      .map((e) => {
        const remoteQ = quoteRemotePath(e.remotePath);
        return `if [ -f ${remoteQ} ] && [ -s ${remoteQ} ]; then printf 'EXISTS\\t%s\\n' ${shQuote(e.remoteName)}; fi`;
      })
      .join('; ');
    const checkCmd = `mkdir -p ${dirQ} && { ${existsChecks}; }`;
    const checkRes = await execSshControl(sshBin, host.sshHost, checkCmd, {
      connectTimeoutSec: 12,
      timeoutMs: 20_000,
    });
    if (checkRes.code !== 0) return [];

    const succeeded = new Set<string>();
    for (const line of checkRes.stdout.split(/\r?\n/)) {
      if (line.startsWith('EXISTS\t')) {
        const name = line.slice('EXISTS\t'.length).trim();
        if (name) succeeded.add(name);
      }
    }

    const uploadOne = async (entry: RemoteImageEntry): Promise<void> => {
      if (options.signal?.aborted) return;
      const release = await acquireHostImageSlot(host.sshHost);
      let tmpPath: string | null = null;
      try {
        if (options.signal?.aborted) return;
        const nonce = crypto.randomBytes(4).toString('hex');
        tmpPath = `${imagesDir}/.${entry.remoteName}.${process.pid}.${nonce}.part`;
        const tmpQ = quoteRemotePath(tmpPath);
        const dstQ = quoteRemotePath(entry.remotePath);
        const cmd = `umask 077; tmp=${tmpQ}; dst=${dstQ}; trap 'rm -f "$tmp"' 0 1 2 15; cat > "$tmp" && mv -f "$tmp" "$dst"`;
        const uploadRes = await streamFileToProcess(
          sshBin,
          buildSshArgs(host.sshHost, cmd, { mode: 'bulk', connectTimeoutSec: 12 }),
          {
            filePath: entry.localPath,
            timeoutMs: IMAGE_UPLOAD_TOTAL_TIMEOUT_MS,
            idleTimeoutMs: IMAGE_UPLOAD_IDLE_TIMEOUT_MS,
            signal: options.signal,
          }
        );
        if (uploadRes.code === 0) {
          succeeded.add(entry.remoteName);
          tmpPath = null;
        } else if (tmpPath) {
          await this.cleanupRemoteTempImage(sshBin, host, tmpPath);
        }
      } catch {
        if (tmpPath) {
          await this.cleanupRemoteTempImage(sshBin, host, tmpPath);
        }
      } finally {
        release();
      }
    };

    const pending = uniqueEntries.filter((e) => !succeeded.has(e.remoteName));
    await Promise.all(pending.map((entry) => uploadOne(entry)));

    return entries.filter((e) => succeeded.has(e.remoteName)).map((e) => e.remotePath);
  }

  private async cleanupRemoteTempImage(sshBin: string, host: HostConfig, tmpPath: string): Promise<void> {
    try {
      await execSshControl(sshBin, host.sshHost, `rm -f ${quoteRemotePath(tmpPath)}`, {
        connectTimeoutSec: 8,
        timeoutMs: 5000,
      });
    } catch {
      // Best-effort cleanup of a partial remote upload.
    }
  }

  private async transferImagesToRemoteLegacy(
    sshBin: string,
    host: HostConfig,
    remoteDir: string,
    localImages: string[]
  ): Promise<string[]> {
    const uploadedPaths: string[] = [];
    for (const imgPath of localImages) {
      const safeName = `${Date.now()}-${sanitizeSlug(path.basename(imgPath, path.extname(imgPath)))}${path.extname(imgPath) || '.png'}`;
      const remoteImgPath = `${remoteDir}/.taildeck-images/${safeName}`;
      const b64 = fs.readFileSync(imgPath).toString('base64');
      const cmd = `mkdir -p ${quoteRemotePath(`${remoteDir}/.taildeck-images`)} && base64 -d > ${quoteRemotePath(remoteImgPath)}`;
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
    let checkpoint: CheckpointRecord | null = null;
    try {
      const claudeBin = discoverBinaries().claude;
      if (!claudeBin) {
        this.emitMessage(thread.id, 'system', 'error', '本机未找到 claude CLI，请先在「Agent 中心」安装或切换到 VPS 主机');
        return;
      }

      checkpoint = await this.maybeCreateCheckpoint(thread, `执行前快照: ${checkpointLabel}`);

      if (execEntry.aborted) {
        await this.cleanupOrphanCheckpoint(checkpoint);
        return;
      }
      const finalPrompt =
        localImages.length > 0
          ? `[附加截图路径，可使用读取工具查看]\n${localImages.map((p) => `- ${p}`).join('\n')}\n\n${prompt}`
          : prompt;

      this.emitMessage(thread.id, 'system', 'system', `正在本机直接运行 @local-claude（免同步，目录：${thread.projectPath}）...`);
      const useBidi = thread.permissionPolicy === 'host-approve';
      const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
      if (thread.model) {
        args.push('--model', thread.model);
      }
      if (thread.effort) {
        args.push('--effort', thread.effort);
      }
      if (thread.remoteSessionId) {
        args.push('--resume', thread.remoteSessionId);
      }
      if (useBidi) {
        args.push('--input-format', 'stream-json', '--permission-prompt-tool', 'stdio');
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

      if (!execEntry.agentStarted && (execEntry.aborted || !execEntry.child)) {
        await this.cleanupOrphanCheckpoint(checkpoint);
      }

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
      if (!execEntry.aborted) this.drainQueue(thread.id);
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
    const remoteDir =
      syncMode === 'git-native'
        ? buildRemoteGitNativePath(host.remoteDevRoot, cfg.workstationId, dirSlug)
        : buildRemoteDevPath(host.remoteDevRoot, cfg.workstationId, dirSlug);
    if (remoteDir.startsWith('/')) {
      execEntry.workspaceRoot = remoteDir;
    }

    let syncName: string | undefined;
    let checkpoint: CheckpointRecord | null = null;
    try {
      try {
        if (syncMode === 'git-native') {
          this.emitMessage(
            thread.id,
            'system',
            'system',
            `正在通过 Git-native 模式推送快照到 ${host.sshHost}:${remoteDir}（不包含 .gitignore 与未跟踪大文件）...`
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
            extraIgnores: cfg.syncIgnores,
            isAborted: () => execEntry.aborted,
            onProgress: (_session, allSessions) => {
              this.broadcast({ type: 'sync_updated', sessions: allSessions });
            },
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
          remoteImages = await this.transferImagesToRemote(host, remoteDir, localImages, {
            signal: execEntry.abortController.signal,
          });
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

      if (execEntry.aborted) {
        this.emitMessage(thread.id, 'system', 'system', '任务已在截图上传阶段中止。');
        return;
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

      // Create checkpoint only after sync and preflight checks succeed to avoid orphan refs on early failures
      checkpoint = await this.maybeCreateCheckpoint(thread, `执行前快照: ${checkpointLabel}`);

      if (execEntry.aborted) {
        await this.cleanupOrphanCheckpoint(checkpoint);
        return;
      }
      const useBidirectionalClaude = thread.engine === 'claude' && thread.permissionPolicy === 'host-approve';
      const remoteCmd =
        thread.engine === 'claude'
          ? buildClaudeRemoteCommand({
              remoteDir,
              prompt: finalPrompt,
              resumeId: thread.remoteSessionId || null,
              policy: thread.permissionPolicy,
              threadId: thread.id,
              remoteStateRoot: host.remoteStateRoot,
              model: thread.model,
              effort: thread.effort,
            })
          : buildCodexRemoteCommand({
              remoteDir,
              prompt: finalPrompt,
              resumeId: thread.remoteSessionId || null,
              policy: thread.permissionPolicy,
              threadId: thread.id,
              remoteStateRoot: host.remoteStateRoot,
              remoteImages,
              model: thread.model,
              effort: thread.effort,
            });

      execEntry.remotePidFile = `/tmp/taildeck-agent-${crypto.randomBytes(16).toString('hex')}.pid`;
      const wrapped = wrapRemoteCommandWithPidFile(remoteCmd, execEntry.remotePidFile);
      const child = spawn(
        sshBin,
        buildSshArgs(host.sshHost, wrapped, { mode: 'stream', connectTimeoutSec: 15 }),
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
      let stderrLineBuf = '';

      const consumeStderrLine = (rawLine: string) => {
        if (rawLine.startsWith('__TAILDECK_WAL__:')) {
          const resolvedWal = rawLine.slice('__TAILDECK_WAL__:'.length).trim();
          if (resolvedWal) {
            execEntry.remoteLogPath = resolvedWal;
            this.store.upsertRemoteRun({
              threadId: thread.id,
              hostId: host.id,
              engine: thread.engine,
              remoteLogPath: resolvedWal,
              byteOffset: execEntry.bytesRead,
              status: 'running',
            });
          }
          return;
        }
        if (rawLine.startsWith('__TAILDECK_CWD__:')) {
          const resolvedCwd = rawLine.slice('__TAILDECK_CWD__:'.length).trim();
          if (resolvedCwd.startsWith('/')) {
            execEntry.workspaceRoot = resolvedCwd;
          }
          return;
        }
        stderrBuf += `${rawLine}\n`;
      };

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
        stderrLineBuf += chunk.toString('utf8');
        const lines = stderrLineBuf.split(/\r?\n/);
        stderrLineBuf = lines.pop() ?? '';
        for (const line of lines) {
          consumeStderrLine(line);
        }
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
          if (stderrLineBuf) {
            consumeStderrLine(stderrLineBuf);
            stderrLineBuf = '';
          }

          if (execEntry.remoteLogPath) {
            this.store.upsertRemoteRun({
              threadId: thread.id,
              hostId: host.id,
              engine: thread.engine,
              remoteLogPath: execEntry.remoteLogPath,
              byteOffset: execEntry.bytesRead,
              status: 'done',
            });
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
              `远端进程退出码 ${code}${cleanErr ? `\n${cleanErr}` : ''}（如因断网/休眠中断，可点击工具栏「断线续传」拉回远端 WAL 日志）`
            );
          }
          resolve();
        });
      });

      if (!execEntry.agentStarted && checkpoint) {
        await this.cleanupOrphanCheckpoint(checkpoint);
        checkpoint = null;
      }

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
      if (!execEntry.aborted) this.drainQueue(thread.id);
    }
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
      if (exec) {
        exec.agentStarted = true;
        if (typeof evt.model === 'string') exec.lastModel = evt.model;
        if (typeof evt.cwd === 'string' && evt.cwd.startsWith('/')) exec.workspaceRoot = evt.cwd;
      }
      this.emitMessage(threadId, 'system', 'system', `会话已就绪 · 模型 ${String(evt.model || 'claude')}`, {
        sessionId,
        model: evt.model,
        cwd: evt.cwd,
      });
      return;
    }

    if (type === 'control_request' && !isReplay && child) {
      if (exec) exec.agentStarted = true;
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
        workspaceRoot: exec?.workspaceRoot,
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
      if (exec) exec.agentStarted = true;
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
      if (exec) exec.agentStarted = true;
      const durationMs =
        typeof evt.duration_ms === 'number' ? evt.duration_ms : exec ? Date.now() - exec.startedAt : 0;
      const costUsd = typeof evt.total_cost_usd === 'number' ? evt.total_cost_usd : 0;
      const isError = Boolean(evt.is_error);
      const usage = (evt.usage || {}) as Record<string, unknown>;
      const inputTokens = Number(usage.input_tokens) || 0;
      const cachedTokens =
        (Number(usage.cache_read_input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0);
      const outputTokens = Number(usage.output_tokens) || 0;
      const denials = Array.isArray(evt.permission_denials) ? evt.permission_denials : [];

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

      const policy = thread?.permissionPolicy || 'acceptEdits';
      const summaryParts = [
        isError ? '执行出错' : '本轮完成',
        durationMs ? `${(durationMs / 1000).toFixed(1)}s` : null,
        costUsd > 0 ? `$${costUsd.toFixed(4)}` : null,
      ].filter(Boolean);
      const denialSummary = denials.length > 0 ? `\n${formatPermissionDenialsSummary(denials, policy)}` : '';

      this.emitMessage(threadId, 'system', isError ? 'error' : 'result', `${summaryParts.join(' · ')}${denialSummary}`, {
        durationMs,
        costUsd,
        usage: evt.usage,
        permissionDenials: denials.length > 0 ? denials : evt.permission_denials,
        hasPermissionDenials: denials.length > 0,
        policy,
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
      if (exec) exec.agentStarted = true;
      this.store.updateThread(threadId, { remoteSessionId: evt.thread_id });
      this.emitMessage(threadId, 'system', 'system', `Codex 会话已就绪 · ${evt.thread_id.slice(0, 12)}`, {
        threadId: evt.thread_id,
      });
      return;
    }

    if (type === 'item.completed' && evt.item && typeof evt.item === 'object') {
      if (exec) exec.agentStarted = true;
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
      if (exec) exec.agentStarted = true;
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
          model: exec?.lastModel || thread.model || 'codex',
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
