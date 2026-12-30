export type AgentEngine = 'claude' | 'codex' | 'local-claude';
export type HostRole = 'dev' | 'prod';
export type PermissionPolicy = 'default' | 'acceptEdits' | 'bypass' | 'host-approve';

export interface OpsCommand {
  id: string;
  label: string;
  command: string;
  dangerous?: boolean;
  description?: string;
}

export interface HostConfig {
  id: string;
  label: string;
  alias: string;
  sshHost: string;
  user: string;
  role: HostRole;
  remoteDevRoot: string;
  defaultEngine: AgentEngine;
  rexEnabled: boolean;
  notes?: string;
  opsCommands: OpsCommand[];
}

export interface RemoteWorkspaceEntry {
  machine: string;
  project: string;
  remotePath: string;
  sizeHuman: string;
  sizeKb: number;
}

export interface HostMetrics {
  hostId: string;
  online: boolean;
  hostname?: string;
  user?: string;
  osPretty?: string;
  arch?: string;
  diskTotal?: string;
  diskUsed?: string;
  diskAvail?: string;
  diskPct?: number;
  loadAvg?: string;
  uptime?: string;
  claudeVersion?: string;
  codexVersion?: string;
  rexReachable?: boolean;
  remoteWorkspaces: RemoteWorkspaceEntry[];
  checkedAt: string;
  error?: string;
}

export interface SyncSessionInfo {
  name: string;
  identifier: string;
  hostId: string;
  localPath: string;
  remotePath: string;
  status: string;
  connected: boolean;
  paused: boolean;
  conflicts: number;
  problems: string[];
  withGit: boolean;
  alphaFiles: number;
  betaFiles: number;
  worktreeSlug?: string;
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  head: string;
  isMain: boolean;
  slug: string;
  syncSession?: SyncSessionInfo;
}

export interface ProjectInfo {
  id: string;
  name: string;
  localPath: string;
  rootPath: string;
  isGit: boolean;
  isWritable: boolean;
  writeError?: string;
  branch?: string;
  ahead?: number;
  behind?: number;
  dirtyCount: number;
  worktrees: WorktreeInfo[];
  syncs: SyncSessionInfo[];
  hasClaudeMd: boolean;
  hasAgentsMd: boolean;
}

export interface ThreadRecord {
  id: string;
  projectId: string;
  projectPath: string;
  worktreeSlug?: string | null;
  title: string;
  hostId: string;
  engine: AgentEngine;
  remoteSessionId?: string | null;
  permissionPolicy: PermissionPolicy;
  pinned?: boolean;
  running: boolean;
  createdAt: string;
  updatedAt: string;
}

export type MessageKind =
  | 'text'
  | 'thinking'
  | 'tool_use'
  | 'tool_result'
  | 'approval_request'
  | 'approval_response'
  | 'result'
  | 'error'
  | 'system';

export interface MessageRecord {
  id: string;
  threadId: string;
  role: 'user' | 'assistant' | 'system';
  kind: MessageKind;
  content: string;
  meta?: Record<string, unknown>;
  createdAt: string;
}

export interface PendingApproval {
  id: string;
  threadId: string;
  toolName: string;
  summary: string;
  input: Record<string, unknown>;
  createdAt: string;
}

export interface GitFileStatus {
  path: string;
  indexStatus: string;
  workTreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  subject: string;
}

export interface GitStatusPayload {
  isGit: boolean;
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  remoteUrl?: string;
  files: GitFileStatus[];
  recentCommits: GitCommitSummary[];
}

export interface GitDiffHunk {
  id: string;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
  patch: string;
}

export interface GitDiffFile {
  path: string;
  staged: boolean;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: GitDiffHunk[];
  rawDiff: string;
}

export interface PromptTemplate {
  id: string;
  name: string;
  category: string;
  agentMention?: string;
  body: string;
  createdAt: string;
}

export interface LocalRunInfo {
  id: string;
  projectId: string;
  cwd: string;
  command: string;
  status: 'running' | 'exited';
  startedAt: string;
  exitCode?: number | null;
}

export interface ProjectFileEntry {
  path: string;
  name: string;
  isDir: boolean;
  size?: number;
}

export interface PlatformInfo {
  os: 'darwin' | 'win32' | 'linux' | string;
  arch: string;
  hostname: string;
  workstationId: string;
  tailscaleIp: string | null;
  nodeVersion: string;
  configPath: string;
  dbPath: string;
  localClaudeAvailable?: boolean;
  localClaudeModel?: string | null;
  binaries: {
    git: string | null;
    ssh: string | null;
    mutagen: string | null;
    tailscale: string | null;
    rex: string | null;
    claude?: string | null;
  };
}

export interface TailDeckConfig {
  port: number;
  bindTailscale: boolean;
  accessToken: string;
  workstationId: string;
  workspaceRoots: string[];
  importedProjects?: string[];
  hosts: HostConfig[];
  notifyOnComplete: boolean;
  defaultWithGit: boolean;
}

export interface SearchHit {
  threadId: string;
  threadTitle: string;
  projectId: string;
  hostId: string;
  engine: AgentEngine;
  messageId: string;
  snippet: string;
  createdAt: string;
}

export type WsServerEvent =
  | { type: 'hello'; workstationId: string; tailscaleUrl: string | null }
  | { type: 'message_added'; threadId: string; message: MessageRecord }
  | { type: 'message_delta'; threadId: string; delta: string; kind: 'text' | 'thinking' }
  | { type: 'message_draft_clear'; threadId: string }
  | { type: 'thread_updated'; thread: ThreadRecord }
  | { type: 'approval_requested'; approval: PendingApproval }
  | { type: 'approval_resolved'; approvalId: string; threadId: string; approved: boolean }
  | { type: 'sync_updated'; sessions: SyncSessionInfo[] }
  | { type: 'host_metrics'; metrics: HostMetrics }
  | { type: 'local_run_started'; run: LocalRunInfo }
  | { type: 'local_run_output'; runId: string; stream: 'stdout' | 'stderr'; chunk: string }
  | { type: 'local_run_exited'; runId: string; exitCode: number | null }
  | { type: 'notification'; title: string; body: string; threadId?: string; level: 'info' | 'success' | 'warn' | 'error' };
