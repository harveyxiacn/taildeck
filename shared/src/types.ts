export type AgentEngine = 'claude' | 'codex' | 'local-claude';
export type HostRole = 'dev' | 'prod';
export type PermissionPolicy = 'default' | 'acceptEdits' | 'bypass' | 'host-approve';
export type SyncBackendMode = 'mutagen' | 'git-native';
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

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
  remoteStateRoot?: string;
  defaultEngine: AgentEngine;
  claudeModel?: string;
  claudeEffort?: ReasoningEffort;
  codexModel?: string;
  codexEffort?: ReasoningEffort;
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

export interface RemoteAgentProcess {
  pid: number;
  ppid: number;
  engine: 'claude' | 'codex';
  elapsed: string;
  cpuPct: number;
  memPct: number;
  command: string;
  managedByTailDeck: boolean;
  orphan: boolean;
  threadId?: string;
}

export interface RemoteProcessKillResult {
  hostId: string;
  requested: number[];
  killed: number[];
  skipped: Array<{ pid: number; reason: string }>;
  remaining: RemoteAgentProcess[];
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
  agentProcesses?: RemoteAgentProcess[];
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
  progressPct?: number;
  stagingFilesDone?: number;
  stagingFilesTotal?: number;
  stagingBytesDone?: string;
  stagingBytesTotal?: string;
  stagingProgressRaw?: string;
  currentFile?: string;
  ignoresHash?: string;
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
  model?: string | null;
  effort?: ReasoningEffort | null;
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
  riskLevel?: RiskLevel;
  riskReasons?: string[];
  createdAt: string;
}

export interface RiskAssessment {
  level: RiskLevel;
  reasons: string[];
  autoApproveAllowed: boolean;
  rollbackHint: string;
}

export interface AuditLogRecord {
  id: string;
  threadId: string;
  hostId: string;
  toolName: string;
  summary: string;
  riskLevel: RiskLevel;
  decision: 'auto_approved' | 'user_approved' | 'user_denied' | 'blocked';
  reasons: string[];
  createdAt: string;
}

export interface CheckpointRecord {
  id: string;
  threadId: string;
  projectId: string;
  projectPath: string;
  label: string;
  gitRef: string;
  commitSha: string;
  branch: string;
  dirtyCount: number;
  createdAt: string;
}

export interface UsageRecord {
  id: string;
  threadId: string;
  projectId: string;
  hostId: string;
  engine: AgentEngine;
  model?: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
  success: boolean;
  createdAt: string;
}

export interface UsageAnalyticsSummary {
  totalTurns: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  todayCostUsd?: number;
  avgDurationMs: number;
  byHost: Array<{ hostId: string; turns: number; costUsd: number; tokens: number; avgDurationMs: number }>;
  byEngine: Array<{ engine: string; turns: number; costUsd: number; tokens: number }>;
  byModel?: Array<{ model: string; engine: string; turns: number; costUsd: number; tokens: number }>;
  byDay?: Array<{ date: string; turns: number; costUsd: number; tokens: number }>;
  byProject: Array<{ projectId: string; turns: number; costUsd: number; tokens: number }>;
  recent: UsageRecord[];
}

export interface QueuedPromptItem {
  id: string;
  threadId: string;
  prompt: string;
  attachments?: string[];
  imagePaths?: string[];
  overrideHostId?: string;
  overrideEngine?: AgentEngine;
  overrideModel?: string;
  overrideEffort?: ReasoningEffort;
  overridePolicy?: PermissionPolicy;
  createdAt: string;
}

export interface ActiveTaskSummary {
  threadId: string;
  projectId: string;
  title: string;
  hostId: string;
  engine: AgentEngine;
  model?: string;
  effort?: ReasoningEffort;
  startedAt: string;
  hasRemotePid: boolean;
}

export interface ProjectMemoryRecord {
  id: string;
  projectId: string;
  category: 'decision' | 'constraint' | 'pitfall' | 'command';
  title: string;
  content: string;
  sourceThreadId?: string | null;
  confidence: number;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AgentRoleConfig {
  id: string;
  slug: string;
  name: string;
  description: string;
  hostId: string; // 'local' or VPS hostId
  engine: AgentEngine;
  model?: string;
  effort?: ReasoningEffort;
  systemPrompt: string;
  permissionPolicy: PermissionPolicy;
  color: 'sky' | 'emerald' | 'amber' | 'violet' | 'rose';
  createdAt: string;
  updatedAt: string;
}

export interface PipelineStepSpec {
  id: string;
  label: string;
  roleId?: string;
  hostId: string;
  engine: AgentEngine;
  model?: string;
  effort?: ReasoningEffort;
  parallelGroup?: string;
  promptTemplate: string;
  permissionPolicy?: PermissionPolicy;
}

export interface PipelineRunStep extends PipelineStepSpec {
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  threadId?: string;
  outputSummary?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
}

export interface PipelineRunRecord {
  id: string;
  projectId: string;
  projectPath: string;
  name: string;
  userGoal: string;
  status: 'running' | 'done' | 'failed' | 'aborted';
  steps: PipelineRunStep[];
  createdAt: string;
  updatedAt: string;
}

export interface PortForwardInfo {
  id: string;
  hostId: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  status: 'running' | 'stopped' | 'error';
  url: string;
  startedAt: string;
  error?: string;
}

export interface AgentCatalogItem {
  id: string;
  name: string;
  kind: 'agent' | 'harness';
  binary: string;
  vendor: string;
  description: string;
  homepage: string;
  npmPackage?: string;
  githubRepo?: string;
  installCommands: {
    linux: string;
    darwin: string;
    win32: string;
  };
  upgradeCommands: {
    linux: string;
    darwin: string;
    win32: string;
  };
}

export interface ScannedToolStatus {
  item: AgentCatalogItem;
  installed: boolean;
  binaryPath?: string;
  installedVersion?: string;
  latestVersion?: string;
  updateAvailable: boolean;
  authConfigured?: boolean;
  note?: string;
}

export interface MachineToolScanResult {
  targetId: string; // 'local' or hostId
  label: string;
  os: string;
  arch: string;
  scannedAt: string;
  tools: ScannedToolStatus[];
  error?: string;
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

export interface ThemePreference {
  id: string;
  accentOverride?: string;
  radiusOverride?: 'theme' | 'sharp' | 'medium' | 'pill';
  terminalFontSize?: number;
}

export interface TailDeckHubClientConfig {
  url: string;
  secret: string;
  autoRegister: boolean;
  nodeId?: string;
}

export interface OtaConfig {
  autoCheck?: boolean;
  githubRepo?: string;
  customManifestUrl?: string;
}

export type OtaAssetPlatform = 'android-apk' | 'web-bundle' | 'macos' | 'windows' | 'linux';

export interface OtaAssetInfo {
  name: string;
  url: string;
  size: number;
  sha256: string;
  platform: OtaAssetPlatform;
  versionCode?: number;
}

export interface OtaReleaseManifest {
  version: string;
  versionCode?: number;
  tag: string;
  publishedAt: string;
  notes: string;
  source: 'hub' | 'github' | 'custom';
  assets: OtaAssetInfo[];
}

export interface OtaCheckResult {
  currentVersion: string;
  currentVersionCode?: number;
  latestVersion: string;
  latestVersionCode?: number;
  updateAvailable: boolean;
  manifest?: OtaReleaseManifest;
  sourceUrl: string;
  checkedAt: string;
  canSelfUpdate?: boolean;
  rollbackAvailable?: boolean;
  rollbackRef?: string;
  error?: string;
}

export type OtaApplyState =
  | 'idle'
  | 'checking'
  | 'backing_up'
  | 'updating'
  | 'building'
  | 'restarting'
  | 'done'
  | 'rolled_back'
  | 'failed';

export interface OtaApplyStatus {
  state: OtaApplyState;
  fromVersion: string;
  targetVersion?: string;
  backupRef?: string;
  startedAt?: string;
  updatedAt?: string;
  finishedAt?: string;
  logs: string[];
  error?: string;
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
  syncIgnores?: string[];
  dailyBudgetUsd?: number;
  theme?: ThemePreference;
  hub?: TailDeckHubClientConfig;
  ota?: OtaConfig;
}

export interface HubNodeInfo {
  id: string;
  name: string;
  hostname: string;
  dnsName?: string;
  os: string;
  tailscaleIp: string;
  online: boolean;
  lastSeen?: string;
  taildeckReachable: boolean;
  taildeckPort: number;
  taildeckWorkstationId?: string;
  hasToken: boolean;
  sshReachable: boolean;
  sshUser?: string;
  sshPort: number;
  isSelf?: boolean;
  isCustom?: boolean;
  latencyMs?: number;
  runningThreads?: number;
  pendingApprovals?: number;
  lastRegisteredAt?: string;
}

export interface HubDeviceRecord {
  id: string;
  name: string;
  platform: string;
  createdAt: string;
  lastUsedAt: string;
}

export interface HubPairingCode {
  code: string;
  expiresAt: string;
  hubUrl: string;
  pairUri: string;
}

export interface HubMachineMetrics {
  nodeId: string;
  online: boolean;
  hostname?: string;
  user?: string;
  osPretty?: string;
  arch?: string;
  uptime?: string;
  loadAvg?: string;
  memSummary?: string;
  diskUsed?: string;
  diskTotal?: string;
  diskAvail?: string;
  diskPct?: number;
  claudeVersion?: string;
  codexVersion?: string;
  tmuxVersion?: string;
  agentProcesses?: RemoteAgentProcess[];
  checkedAt: string;
  error?: string;
  sshPublicKey?: string;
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

export type FileEntryKind = 'file' | 'dir' | 'symlink' | 'other';

export interface FileBrowserNode {
  id: string;
  label: string;
  os: string;
  kind: 'local' | 'ssh' | 'workstation';
  online: boolean;
  defaultPath: string;
  quickPaths?: Array<{ label: string; path: string }>;
}

export interface FileBrowserEntry {
  name: string;
  path: string;
  kind: FileEntryKind;
  size: number;
  mtimeMs: number;
  mode?: string;
  isHidden: boolean;
  symlinkTarget?: string;
}

export interface FileListResult {
  nodeId: string;
  path: string;
  parentPath: string | null;
  homePath: string;
  roots?: string[];
  entries: FileBrowserEntry[];
}

export interface FilePreviewResult {
  nodeId: string;
  path: string;
  name: string;
  size: number;
  mimeType: string;
  previewKind: 'text' | 'image' | 'binary';
  content?: string;
  truncated?: boolean;
}

export type FileTransferStatus = 'queued' | 'running' | 'done' | 'failed' | 'aborted';

export interface FileTransferJob {
  id: string;
  kind: 'copy' | 'upload' | 'download';
  sourceNodeId: string;
  sourcePath: string;
  destNodeId: string;
  destPath: string;
  fileName: string;
  isDir: boolean;
  status: FileTransferStatus;
  bytesTransferred: number;
  totalBytes: number;
  speedBps: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface ChunkedUploadInitResult {
  uploadId: string;
  nodeId: string;
  destDir: string;
  fileName: string;
  finalPath: string;
  chunkSize: number;
  totalSize: number;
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
  | { type: 'pipeline_updated'; pipeline: PipelineRunRecord }
  | { type: 'port_forwards_updated'; forwards: PortForwardInfo[] }
  | { type: 'checkpoint_created'; checkpoint: CheckpointRecord }
  | { type: 'detected_port'; threadId: string; hostId: string; port: number }
  | { type: 'queue_updated'; threadId: string; items: QueuedPromptItem[] }
  | { type: 'file_transfer_updated'; job: FileTransferJob }
  | { type: 'notification'; title: string; body: string; threadId?: string; level: 'info' | 'success' | 'warn' | 'error' };
