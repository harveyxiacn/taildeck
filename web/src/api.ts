import type {
  ActiveTaskSummary,
  AgentCatalogItem,
  AgentEngine,
  AgentRoleConfig,
  AuditLogRecord,
  CheckpointRecord,
  ChunkedUploadInitResult,
  FileBrowserEntry,
  FileBrowserNode,
  FileListResult,
  FilePreviewResult,
  FileTransferJob,
  GitDiffFile,
  GitStatusPayload,
  HostConfig,
  HostMetrics,
  HubDeviceRecord,
  HubMachineMetrics,
  HubNodeInfo,
  HubPairingCode,
  LocalRunInfo,
  MachineToolScanResult,
  MessageRecord,
  OtaApplyStatus,
  OtaCheckResult,
  OtaConfig,
  OtaReleaseManifest,
  PendingApproval,
  PermissionPolicy,
  PipelineRunRecord,
  PipelineStepSpec,
  PlatformInfo,
  PortForwardInfo,
  ProjectFileEntry,
  ProjectInfo,
  ProjectMemoryRecord,
  PromptTemplate,
  QueuedPromptItem,
  ReasoningEffort,
  RemoteAgentProcess,
  RemoteProcessKillResult,
  SearchHit,
  SyncBackendMode,
  SyncSessionInfo,
  TailDeckConfig,
  ThreadRecord,
  UsageAnalyticsSummary,
  WorktreeInfo,
} from '@taildeck/shared';

export interface BootstrapPayload {
  version?: string;
  platform: PlatformInfo;
  config: TailDeckConfig;
  tailscaleUrl: string | null;
  localUrl: string;
  projects: ProjectInfo[];
  syncs: SyncSessionInfo[];
  threads: ThreadRecord[];
  templates: PromptTemplate[];
  roles: AgentRoleConfig[];
  pipelines: PipelineRunRecord[];
  portForwards: PortForwardInfo[];
  pendingApprovals: PendingApproval[];
  hostMetrics: HostMetrics[];
  localRuns: Array<LocalRunInfo & { output: string }>;
}

export interface ConnectionProfile {
  id?: string;
  label?: string;
  mode: 'direct' | 'hub';
  baseUrl: string;
  token: string;
  activeNodeId?: string;
}

export interface SavedServerProfile extends ConnectionProfile {
  id: string;
  label: string;
  updatedAt: string;
}

// Universal APK leaves this empty by default; optional build-time override via VITE_DEFAULT_HUB_URL
export const DEFAULT_HUB_URL = ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DEFAULT_HUB_URL || '').trim();

const TOKEN_STORAGE_KEY = 'taildeck_token';
const CONNECTION_STORAGE_KEY = 'taildeck_connection_v1';
const SAVED_PROFILES_STORAGE_KEY = 'taildeck_saved_profiles_v1';

export function parsePairingInput(raw: string): { hubUrl?: string; code?: string } {
  const text = raw.trim();
  if (!text) return {};
  if (/^taildeck:\/\/pair/i.test(text) || /^https?:\/\/.+[?&]code=/i.test(text)) {
    try {
      const normalized = text.replace(/^taildeck:\/\/pair/i, 'https://pair.local');
      const u = new URL(normalized);
      const hub = u.searchParams.get('hub') || (!/^taildeck:/i.test(text) ? u.origin : '');
      const code = u.searchParams.get('code') || '';
      return {
        hubUrl: hub ? normalizeBaseUrl(hub) : undefined,
        code: code ? code.trim().toUpperCase() : undefined,
      };
    } catch {
      return { code: text.toUpperCase() };
    }
  }
  return { code: text.toUpperCase() };
}

export function listSavedProfiles(): SavedServerProfile[] {
  try {
    const raw = localStorage.getItem(SAVED_PROFILES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedServerProfile[]) : [];
  } catch {
    return [];
  }
}

export function upsertSavedProfile(profile: ConnectionProfile): SavedServerProfile {
  const cleanBase = profile.baseUrl ? normalizeBaseUrl(profile.baseUrl) : '';
  const id = profile.id || `${profile.mode}:${cleanBase || 'same-origin'}`;
  let derivedLabel = profile.label?.trim();
  if (!derivedLabel) {
    try {
      derivedLabel = cleanBase ? new URL(cleanBase).host : 'Current Hub';
    } catch {
      derivedLabel = cleanBase || 'TailDeck Hub';
    }
  }
  const entry: SavedServerProfile = {
    id,
    label: derivedLabel,
    mode: profile.mode,
    baseUrl: cleanBase,
    token: profile.token.trim(),
    activeNodeId: profile.activeNodeId,
    updatedAt: new Date().toISOString(),
  };
  const next = [entry, ...listSavedProfiles().filter((p) => p.id !== id)].slice(0, 12);
  localStorage.setItem(SAVED_PROFILES_STORAGE_KEY, JSON.stringify(next));
  return entry;
}

export function removeSavedProfile(profileId: string): SavedServerProfile[] {
  const next = listSavedProfiles().filter((p) => p.id !== profileId);
  localStorage.setItem(SAVED_PROFILES_STORAGE_KEY, JSON.stringify(next));
  return next;
}

export function isCapacitorNative(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return Boolean(cap?.isNativePlatform?.());
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function getConnectionProfile(): ConnectionProfile | null {
  try {
    const raw = localStorage.getItem(CONNECTION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ConnectionProfile>;
    if (parsed.mode !== 'direct' && parsed.mode !== 'hub') return null;
    return {
      mode: parsed.mode,
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl.replace(/\/+$/, '') : '',
      token: typeof parsed.token === 'string' ? parsed.token : '',
      activeNodeId: typeof parsed.activeNodeId === 'string' && parsed.activeNodeId ? parsed.activeNodeId : undefined,
    };
  } catch {
    return null;
  }
}

export function saveConnectionProfile(profile: ConnectionProfile): void {
  const clean: ConnectionProfile = {
    id: profile.id,
    label: profile.label,
    mode: profile.mode,
    baseUrl: profile.baseUrl ? normalizeBaseUrl(profile.baseUrl) : '',
    token: profile.token.trim(),
    activeNodeId: profile.activeNodeId?.trim() || undefined,
  };
  localStorage.setItem(CONNECTION_STORAGE_KEY, JSON.stringify(clean));
  if (clean.token) {
    upsertSavedProfile(clean);
  }
  if (clean.mode === 'direct' && clean.token) {
    localStorage.setItem(TOKEN_STORAGE_KEY, clean.token);
  }
}

export function patchConnectionProfile(patch: Partial<ConnectionProfile>): ConnectionProfile | null {
  const current = getConnectionProfile();
  if (!current) return null;
  const next: ConnectionProfile = { ...current, ...patch };
  saveConnectionProfile(next);
  return next;
}

export function clearConnectionProfile(): void {
  localStorage.removeItem(CONNECTION_STORAGE_KEY);
}

export function getSavedToken(): string {
  const profile = getConnectionProfile();
  if (profile?.token) {
    return profile.token;
  }
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get('token');
  if (fromUrl) {
    localStorage.setItem(TOKEN_STORAGE_KEY, fromUrl);
    return fromUrl;
  }
  return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
}

export function setSavedToken(token: string): void {
  localStorage.setItem(TOKEN_STORAGE_KEY, token);
  const profile = getConnectionProfile();
  if (profile && profile.mode === 'direct') {
    saveConnectionProfile({ ...profile, token });
  }
}

export class UnauthorizedError extends Error {
  constructor(message = 'Unauthorized') {
    super(message);
  }
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export class NodeTokenRequiredError extends Error {
  readonly nodeId: string;
  constructor(nodeId: string, message?: string) {
    super(message || `节点 ${nodeId} 需要配置 TailDeck Token`);
    this.nodeId = nodeId;
  }
}

function getActiveBaseUrl(): string {
  const profile = getConnectionProfile();
  return profile?.baseUrl || '';
}

function resolveNodeApiPath(apiPath: string): string {
  const profile = getConnectionProfile();
  const base = profile?.baseUrl || '';
  if (profile?.mode === 'hub' && profile.activeNodeId) {
    return `${base}/n/${encodeURIComponent(profile.activeNodeId)}${apiPath}`;
  }
  return `${base}${apiPath}`;
}

function buildWsBase(httpBase: string): { origin: string; isCrossOrigin: boolean } {
  if (httpBase) {
    const u = new URL(httpBase);
    const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return { origin: `${proto}//${u.host}`, isCrossOrigin: true };
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return { origin: `${proto}//${window.location.host}`, isCrossOrigin: false };
}

async function rawRequest<T>(fullUrl: string, token: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const isCrossOrigin = /^https?:\/\//i.test(fullUrl);
  const res = await fetch(fullUrl, {
    ...init,
    headers,
    credentials: isCrossOrigin ? 'omit' : 'include',
  });
  const data = (await res.json().catch(() => ({}))) as {
    message?: string;
    error?: string;
    nodeId?: string;
  };
  if (res.status === 401) {
    if (data.error === 'NODE_TOKEN_REQUIRED' && data.nodeId) {
      throw new NodeTokenRequiredError(data.nodeId, data.message);
    }
    throw new UnauthorizedError(data.message || data.error || 'Unauthorized');
  }
  if (!res.ok) {
    throw new HttpError(res.status, data.message || data.error || `HTTP ${res.status}`);
  }
  return data as T;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const end = Math.min(bytes.length, i + chunkSize);
    for (let j = i; j < end; j++) {
      binary += String.fromCharCode(bytes[j]);
    }
  }
  return btoa(binary);
}

async function request<T>(apiPath: string, init: RequestInit = {}): Promise<T> {
  const token = getSavedToken();
  const fullUrl = resolveNodeApiPath(apiPath);
  return rawRequest<T>(fullUrl, token, init);
}

export function buildWsUrl(wsPath: string, query: Record<string, string | undefined> = {}): string {
  const profile = getConnectionProfile();
  const { origin } = buildWsBase(profile?.baseUrl || '');
  const prefix = profile?.mode === 'hub' && profile.activeNodeId ? `/n/${encodeURIComponent(profile.activeNodeId)}` : '';
  const params = new URLSearchParams();
  const token = getSavedToken();
  if (token) params.set('token', token);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== '') params.set(k, v);
  }
  const qs = params.toString();
  return `${origin}${prefix}${wsPath}${qs ? `?${qs}` : ''}`;
}

export const hubApi = {
  probeHealth: async (baseUrl = ''): Promise<{ ok: boolean; mode?: string; publicUrl?: string; hostname?: string } | null> => {
    try {
      const prefix = baseUrl ? normalizeBaseUrl(baseUrl) : '';
      const res = await fetch(`${prefix}/hub/api/health`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { ok?: boolean; mode?: string; publicUrl?: string; hostname?: string };
      return data.ok && data.mode === 'hub' ? { ok: true, ...data } : null;
    } catch {
      return null;
    }
  },
  login: async (baseUrl: string, secret: string, deviceName: string, platform: string) => {
    const cleanBase = baseUrl ? normalizeBaseUrl(baseUrl) : '';
    const res = await rawRequest<{ ok: boolean; token: string; device: HubDeviceRecord; publicUrl: string }>(
      `${cleanBase}/hub/api/auth/login`,
      '',
      {
        method: 'POST',
        body: JSON.stringify({ secret, deviceName, platform }),
      }
    );
    saveConnectionProfile({ mode: 'hub', baseUrl: cleanBase, token: res.token });
    return res;
  },
  pair: async (baseUrl: string, code: string, deviceName: string, platform: string) => {
    const cleanBase = baseUrl ? normalizeBaseUrl(baseUrl) : '';
    const res = await rawRequest<{ ok: boolean; token: string; device: HubDeviceRecord; publicUrl: string }>(
      `${cleanBase}/hub/api/auth/pair`,
      '',
      {
        method: 'POST',
        body: JSON.stringify({ code, deviceName, platform }),
      }
    );
    saveConnectionProfile({ mode: 'hub', baseUrl: cleanBase, token: res.token });
    return res;
  },
  createPairingCode: () => {
    const base = getActiveBaseUrl();
    return rawRequest<HubPairingCode>(`${base}/hub/api/auth/pairing-code`, getSavedToken(), {
      method: 'POST',
      body: '{}',
    });
  },
  listNodes: (refresh = false) => {
    const base = getActiveBaseUrl();
    return rawRequest<{ nodes: HubNodeInfo[]; publicUrl: string; sshPublicKey: string | null }>(
      `${base}/hub/api/nodes${refresh ? '?refresh=1' : ''}`,
      getSavedToken()
    );
  },
  updateNode: (
    nodeId: string,
    patch: {
      label?: string;
      taildeckPort?: number;
      taildeckToken?: string;
      sshUser?: string;
      sshPort?: number;
    }
  ) => {
    const base = getActiveBaseUrl();
    return rawRequest<{ ok: boolean; nodes: HubNodeInfo[] }>(
      `${base}/hub/api/nodes/${encodeURIComponent(nodeId)}`,
      getSavedToken(),
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }
    );
  },
  addNode: (body: {
    label: string;
    host: string;
    os?: string;
    taildeckPort?: number;
    taildeckToken?: string;
    sshUser?: string;
    sshPort?: number;
  }) => {
    const base = getActiveBaseUrl();
    return rawRequest<{ ok: boolean; nodeId: string; nodes: HubNodeInfo[] }>(
      `${base}/hub/api/nodes`,
      getSavedToken(),
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  },
  deleteNode: (nodeId: string) => {
    const base = getActiveBaseUrl();
    return rawRequest<{ ok: boolean; nodes: HubNodeInfo[] }>(
      `${base}/hub/api/nodes/${encodeURIComponent(nodeId)}`,
      getSavedToken(),
      {
        method: 'DELETE',
      }
    );
  },
  getMachineMetrics: (nodeId: string) => {
    const base = getActiveBaseUrl();
    return rawRequest<{ metrics: HubMachineMetrics }>(
      `${base}/hub/api/machines/${encodeURIComponent(nodeId)}/metrics`,
      getSavedToken()
    );
  },
  killMachineProcesses: (nodeId: string, body: { pids?: number[]; killOrphansOnly?: boolean }) => {
    const base = getActiveBaseUrl();
    return rawRequest<{ result: RemoteProcessKillResult; metrics?: HubMachineMetrics }>(
      `${base}/hub/api/machines/${encodeURIComponent(nodeId)}/processes/kill`,
      getSavedToken(),
      { method: 'POST', body: JSON.stringify(body) }
    );
  },
  listDevices: () => {
    const base = getActiveBaseUrl();
    return rawRequest<{ devices: HubDeviceRecord[] }>(`${base}/hub/api/devices`, getSavedToken());
  },
  revokeDevice: (deviceId: string) => {
    const base = getActiveBaseUrl();
    return rawRequest<{ ok: boolean; devices: HubDeviceRecord[] }>(
      `${base}/hub/api/devices/${encodeURIComponent(deviceId)}`,
      getSavedToken(),
      { method: 'DELETE' }
    );
  },
  buildDirectSshWsUrl: (nodeId: string, query: Record<string, string | undefined> = {}) => {
    const base = getActiveBaseUrl();
    const { origin } = buildWsBase(base);
    const params = new URLSearchParams();
    params.set('nodeId', nodeId);
    const token = getSavedToken();
    if (token) params.set('token', token);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== '') params.set(k, v);
    }
    return `${origin}/hub/ws/ssh?${params.toString()}`;
  },
};

export const api = {
  login: async (token: string) => {
    const res = await request<{ ok: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
    setSavedToken(token);
    return res;
  },
  bootstrap: (refresh = false) => request<BootstrapPayload>(`/api/bootstrap${refresh ? '?refresh=1' : ''}`),
  pickFolder: (title?: string) =>
    request<{ path: string | null }>('/api/platform/pick-folder', {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),
  updateConfig: (patch: Partial<TailDeckConfig>) =>
    request<{ config: TailDeckConfig }>('/api/config', { method: 'PATCH', body: JSON.stringify(patch) }),
  upsertHost: (host: Partial<HostConfig>) =>
    request<{ host: HostConfig; hosts: HostConfig[] }>('/api/hosts', { method: 'POST', body: JSON.stringify(host) }),
  deleteHost: (hostId: string) => request<{ hosts: HostConfig[] }>(`/api/hosts/${encodeURIComponent(hostId)}`, { method: 'DELETE' }),
  probeMetrics: () => request<{ metrics: HostMetrics[] }>('/api/hosts/metrics'),
  runOps: (hostId: string, body: { commandId?: string; customCommand?: string; timeoutMs?: number }) =>
    request<{ code: number | null; stdout: string; stderr: string }>(`/api/hosts/${encodeURIComponent(hostId)}/ops`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteRemoteWorkspace: (hostId: string, machine: string, project: string) =>
    request<{ ok: boolean; metrics: HostMetrics }>(`/api/hosts/${encodeURIComponent(hostId)}/workspaces`, {
      method: 'DELETE',
      body: JSON.stringify({ machine, project }),
    }),
  listProjects: (refresh = false) =>
    request<{ projects: ProjectInfo[]; syncs: SyncSessionInfo[] }>(`/api/projects${refresh ? '?refresh=1' : ''}`),
  listFiles: (projectId: string, q = '', limit = 80, worktreePath?: string) => {
    const p = new URLSearchParams();
    if (q) p.set('q', q);
    p.set('limit', String(limit));
    if (worktreePath) p.set('worktreePath', worktreePath);
    return request<{ files: ProjectFileEntry[] }>(`/api/projects/${encodeURIComponent(projectId)}/files?${p.toString()}`);
  },
  readFile: (projectId: string, filePath: string, worktreePath?: string) => {
    const p = new URLSearchParams({ path: filePath });
    if (worktreePath) p.set('worktreePath', worktreePath);
    return request<{ path: string; content: string; truncated: boolean; size: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/file?${p.toString()}`
    );
  },
  generateCommitMessage: (projectId: string, worktreePath?: string) =>
    request<{ message: string; source: 'ai' | 'heuristic' }>(
      `/api/projects/${encodeURIComponent(projectId)}/git/commit-message`,
      { method: 'POST', body: JSON.stringify({ worktreePath }) }
    ),
  createProject: (body: {
    mode: 'blank' | 'clone' | 'import';
    rootPath?: string;
    name?: string;
    initGit?: boolean;
    gitUrl?: string;
    existingPath?: string;
    syncHostId?: string;
    withGit?: boolean;
  }) =>
    request<{ project?: ProjectInfo; projects: ProjectInfo[]; syncs: SyncSessionInfo[] }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitStatus: (projectId: string, worktreePath?: string) => {
    const q = worktreePath ? `?worktreePath=${encodeURIComponent(worktreePath)}` : '';
    return request<GitStatusPayload>(`/api/projects/${encodeURIComponent(projectId)}/git/status${q}`);
  },
  gitDiff: (projectId: string, worktreePath?: string, file?: string) => {
    const p = new URLSearchParams();
    if (worktreePath) p.set('worktreePath', worktreePath);
    if (file) p.set('file', file);
    const q = p.toString() ? `?${p.toString()}` : '';
    return request<{ diffs: GitDiffFile[] }>(`/api/projects/${encodeURIComponent(projectId)}/git/diff${q}`);
  },
  gitStage: (projectId: string, body: { path?: string; all?: boolean; worktreePath?: string }) =>
    request<GitStatusPayload>(`/api/projects/${encodeURIComponent(projectId)}/git/stage`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitUnstage: (projectId: string, body: { path: string; worktreePath?: string }) =>
    request<GitStatusPayload>(`/api/projects/${encodeURIComponent(projectId)}/git/unstage`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitDiscard: (projectId: string, body: { path: string; untracked?: boolean; worktreePath?: string }) =>
    request<GitStatusPayload>(`/api/projects/${encodeURIComponent(projectId)}/git/discard`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitHunk: (projectId: string, body: { patch: string; action: 'stage' | 'unstage' | 'discard'; worktreePath?: string }) =>
    request<GitStatusPayload>(`/api/projects/${encodeURIComponent(projectId)}/git/hunk`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitCommit: (projectId: string, body: { message: string; stageAll?: boolean; worktreePath?: string }) =>
    request<{ output: string; status: GitStatusPayload }>(`/api/projects/${encodeURIComponent(projectId)}/git/commit`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitPush: (projectId: string, body: { remote?: string; branch?: string; worktreePath?: string } = {}) =>
    request<{ output: string; status: GitStatusPayload }>(`/api/projects/${encodeURIComponent(projectId)}/git/push`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createWorktree: (projectId: string, body: { slug: string; baseBranch?: string; hostId?: string; withGit?: boolean }) =>
    request<{ worktree: unknown }>(`/api/projects/${encodeURIComponent(projectId)}/worktrees`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  mergeWorktree: (projectId: string, body: { branch: string; worktreePath?: string; removeAfter?: boolean }) =>
    request<{ output: string }>(`/api/projects/${encodeURIComponent(projectId)}/worktrees/merge`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  removeWorktree: (projectId: string, body: { worktreePath: string; branch?: string; cleanRemote?: boolean }) =>
    request<{ ok: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/worktrees`, {
      method: 'DELETE',
      body: JSON.stringify(body),
    }),
  readRule: (projectId: string, fileName: 'CLAUDE.md' | 'AGENTS.md') =>
    request<{ exists: boolean; content: string }>(`/api/projects/${encodeURIComponent(projectId)}/rules/${fileName}`),
  writeRule: (projectId: string, fileName: 'CLAUDE.md' | 'AGENTS.md', content: string) =>
    request<{ ok: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/rules/${fileName}`, {
      method: 'PUT',
      body: JSON.stringify({ content }),
    }),
  startSync: (body: { projectId: string; hostId: string; worktreePath?: string; worktreeSlug?: string; withGit?: boolean }) =>
    request<{ session: SyncSessionInfo; sessions: SyncSessionInfo[] }>('/api/syncs/start', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  flushSync: (name: string) =>
    request<{ sessions: SyncSessionInfo[] }>(`/api/syncs/${encodeURIComponent(name)}/flush`, { method: 'POST' }),
  pauseSync: (name: string) =>
    request<{ sessions: SyncSessionInfo[] }>(`/api/syncs/${encodeURIComponent(name)}/pause`, { method: 'POST' }),
  resumeSync: (name: string) =>
    request<{ sessions: SyncSessionInfo[] }>(`/api/syncs/${encodeURIComponent(name)}/resume`, { method: 'POST' }),
  stopSync: (name: string, cleanRemote: boolean) =>
    request<{ cleanedPath?: string; sessions: SyncSessionInfo[] }>(
      `/api/syncs/${encodeURIComponent(name)}?cleanRemote=${cleanRemote ? '1' : '0'}`,
      { method: 'DELETE' }
    ),
  createThread: (body: {
    projectId: string;
    worktreePath?: string;
    worktreeSlug?: string;
    title?: string;
    hostId?: string;
    engine?: AgentEngine;
    model?: string;
    effort?: ReasoningEffort;
    permissionPolicy?: PermissionPolicy;
  }) => request<{ thread: ThreadRecord }>('/api/threads', { method: 'POST', body: JSON.stringify(body) }),
  updateThread: (id: string, body: Partial<ThreadRecord>) =>
    request<{ thread: ThreadRecord }>(`/api/threads/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteThread: (id: string) => request<{ ok: boolean }>(`/api/threads/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listMessages: (threadId: string, options: { limit?: number; before?: string } = {}) => {
    const p = new URLSearchParams();
    if (options.limit) p.set('limit', String(options.limit));
    if (options.before) p.set('before', options.before);
    const qs = p.toString() ? `?${p.toString()}` : '';
    return request<{ messages: MessageRecord[]; pendingApprovals: PendingApproval[] }>(
      `/api/threads/${encodeURIComponent(threadId)}/messages${qs}`
    );
  },
  exportThreadUrl: (threadId: string, format: 'md' | 'json' = 'md') => {
    const token = getSavedToken();
    const p = new URLSearchParams({ format });
    if (token) p.set('token', token);
    return `${resolveNodeApiPath(`/api/threads/${encodeURIComponent(threadId)}/export`)}?${p.toString()}`;
  },
  summarizeThread: (threadId: string) =>
    request<{ title: string }>(`/api/threads/${encodeURIComponent(threadId)}/summary`, { method: 'POST', body: '{}' }),
  sendPrompt: (
    threadId: string,
    body: {
      prompt: string;
      hostId?: string;
      engine?: AgentEngine;
      model?: string;
      effort?: ReasoningEffort;
      permissionPolicy?: PermissionPolicy;
      roleId?: string;
      withGit?: boolean;
      syncMode?: SyncBackendMode;
      injectMemory?: boolean;
      attachments?: string[];
      imagePaths?: string[];
    }
  ) =>
    request<{ thread: ThreadRecord }>(`/api/threads/${encodeURIComponent(threadId)}/send`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  reattachThread: (threadId: string) =>
    request<{ replayedLines: number; newByteOffset: number; status: string }>(
      `/api/threads/${encodeURIComponent(threadId)}/reattach`,
      { method: 'POST', body: '{}' }
    ),
  abortThread: (threadId: string) =>
    request<{ aborted: boolean }>(`/api/threads/${encodeURIComponent(threadId)}/abort`, { method: 'POST' }),
  resolveApproval: (approvalId: string, approved: boolean) =>
    request<{ ok: boolean }>(`/api/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'POST',
      body: JSON.stringify({ approved }),
    }),
  search: (q: string) => request<{ hits: SearchHit[] }>(`/api/search?q=${encodeURIComponent(q)}`),
  upsertTemplate: (tpl: { id?: string; name: string; category: string; agentMention?: string; body: string }) =>
    request<{ template: PromptTemplate; templates: PromptTemplate[] }>('/api/templates', {
      method: 'POST',
      body: JSON.stringify(tpl),
    }),
  deleteTemplate: (id: string) =>
    request<{ templates: PromptTemplate[] }>(`/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  startRun: (body: { projectId: string; command: string; worktreePath?: string }) =>
    request<{ run: LocalRunInfo }>('/api/runs', { method: 'POST', body: JSON.stringify(body) }),
  stopRun: (runId: string) => request<{ stopped: boolean }>(`/api/runs/${encodeURIComponent(runId)}/stop`, { method: 'POST' }),

  // v0.2 Roles
  listRoles: () => request<{ roles: AgentRoleConfig[] }>('/api/roles'),
  upsertRole: (role: Partial<AgentRoleConfig>) =>
    request<{ role: AgentRoleConfig; roles: AgentRoleConfig[] }>('/api/roles', {
      method: 'POST',
      body: JSON.stringify(role),
    }),
  deleteRole: (id: string) =>
    request<{ roles: AgentRoleConfig[] }>(`/api/roles/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // v0.2 Agent & Harness Scanner / Installer / Upgrade Center
  getToolsCatalog: () => request<{ catalog: AgentCatalogItem[] }>('/api/tools/catalog'),
  scanTools: (target: string, checkUpdates = false) =>
    request<{ result?: MachineToolScanResult; results?: MachineToolScanResult[] }>(
      `/api/tools/scan?target=${encodeURIComponent(target)}&checkUpdates=${checkUpdates ? '1' : '0'}`
    ),
  runToolAction: (body: { targetId: string; toolId: string; action: 'install' | 'upgrade' }) =>
    request<{ command: string; code: number | null; stdout: string; stderr: string }>('/api/tools/action', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // v0.2 Checkpoint Timeline
  listCheckpoints: (filter: { projectId?: string; threadId?: string }) => {
    const p = new URLSearchParams();
    if (filter.projectId) p.set('projectId', filter.projectId);
    if (filter.threadId) p.set('threadId', filter.threadId);
    return request<{ checkpoints: CheckpointRecord[] }>(`/api/checkpoints?${p.toString()}`);
  },
  createCheckpoint: (body: { projectId: string; threadId?: string; label?: string; worktreePath?: string }) =>
    request<{ checkpoint: CheckpointRecord }>('/api/checkpoints', { method: 'POST', body: JSON.stringify(body) }),
  restoreCheckpoint: (id: string) =>
    request<{ ok: boolean; checkpoint: CheckpointRecord }>(`/api/checkpoints/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      body: '{}',
    }),
  forkCheckpoint: (id: string, body: { slug?: string; hostId?: string } = {}) =>
    request<{ worktree: WorktreeInfo; thread: ThreadRecord }>(`/api/checkpoints/${encodeURIComponent(id)}/fork`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // v0.2 Analytics & Audit
  getUsageAnalytics: () => request<{ analytics: UsageAnalyticsSummary }>('/api/analytics/usage'),
  listAuditLogs: (limit = 80) => request<{ logs: AuditLogRecord[] }>(`/api/audit?limit=${limit}`),

  // v0.2 Project Memory
  listMemories: (projectId: string) =>
    request<{ memories: ProjectMemoryRecord[] }>(`/api/projects/${encodeURIComponent(projectId)}/memories`),
  upsertMemory: (projectId: string, memory: Partial<ProjectMemoryRecord>) =>
    request<{ memory: ProjectMemoryRecord; memories: ProjectMemoryRecord[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/memories`,
      { method: 'POST', body: JSON.stringify(memory) }
    ),
  deleteMemory: (memoryId: string) =>
    request<{ ok: boolean }>(`/api/memories/${encodeURIComponent(memoryId)}`, { method: 'DELETE' }),
  extractMemories: (projectId: string, threadId: string) =>
    request<{ created: ProjectMemoryRecord[]; source: 'ai' | 'heuristic'; memories: ProjectMemoryRecord[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/memories/extract`,
      { method: 'POST', body: JSON.stringify({ threadId }) }
    ),
  exportMemoriesMd: (projectId: string) =>
    request<{ filePath: string; count: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/memories/export-md`,
      { method: 'POST', body: '{}' }
    ),

  // v0.2 Pipelines (Mission Control)
  listPipelines: (projectId?: string) =>
    request<{ pipelines: PipelineRunRecord[] }>(
      `/api/pipelines${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`
    ),
  runPipeline: (body: {
    projectId: string;
    worktreePath?: string;
    name: string;
    userGoal: string;
    steps: PipelineStepSpec[];
    injectMemory?: boolean;
  }) => request<{ pipeline: PipelineRunRecord }>('/api/pipelines/run', { method: 'POST', body: JSON.stringify(body) }),
  abortPipeline: (id: string) =>
    request<{ aborted: boolean }>(`/api/pipelines/${encodeURIComponent(id)}/abort`, { method: 'POST', body: '{}' }),
  retryPipeline: (id: string) =>
    request<{ pipeline: PipelineRunRecord }>(`/api/pipelines/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body: '{}',
    }),

  // v0.3 Remote Agent Process Guardian
  listHostProcesses: (hostId: string) =>
    request<{ hostId: string; processes: RemoteAgentProcess[] }>(
      `/api/hosts/${encodeURIComponent(hostId)}/processes`
    ),
  killHostProcesses: (hostId: string, body: { pids?: number[]; killOrphansOnly?: boolean }) =>
    request<{ result: RemoteProcessKillResult; metrics?: HostMetrics }>(
      `/api/hosts/${encodeURIComponent(hostId)}/processes/kill`,
      { method: 'POST', body: JSON.stringify(body) }
    ),

  // v0.3 Prompt Queue & Global Live Activity Center
  getActivity: () =>
    request<{
      activeTasks: ActiveTaskSummary[];
      queues: Record<string, QueuedPromptItem[]>;
      pendingApprovals: PendingApproval[];
    }>('/api/activity'),
  listQueuedPrompts: (threadId?: string) =>
    request<{ queues: Record<string, QueuedPromptItem[]> }>(
      `/api/queues${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ''}`
    ),
  enqueuePrompt: (
    threadId: string,
    body: {
      prompt: string;
      attachments?: string[];
      imagePaths?: string[];
      overrideHostId?: string;
      overrideEngine?: AgentEngine;
      overrideModel?: string;
      overrideEffort?: ReasoningEffort;
      overridePolicy?: PermissionPolicy;
    }
  ) =>
    request<{ queued: QueuedPromptItem; items: QueuedPromptItem[] }>(
      `/api/threads/${encodeURIComponent(threadId)}/queue`,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  cancelQueuedPrompt: (threadId: string, queueId: string) =>
    request<{ removed: boolean; items: QueuedPromptItem[] }>(
      `/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(queueId)}`,
      { method: 'DELETE' }
    ),

  // v0.2 Port Forward Manager
  listPorts: () => request<{ forwards: PortForwardInfo[] }>('/api/ports'),
  startPortForward: (body: { hostId: string; remotePort: number; localPort?: number }) =>
    request<{ forward: PortForwardInfo; forwards: PortForwardInfo[] }>('/api/ports/start', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  stopPortForward: (id: string) =>
    request<{ forwards: PortForwardInfo[] }>(`/api/ports/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // v0.2 Screenshot Upload & Git-Native Sync
  uploadImage: (projectId: string, body: { filename: string; mimeType: string; base64: string }) =>
    request<{ path: string; fileName: string; size: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/upload-image`,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  uploadImageBlob: async (
    projectId: string,
    blob: Blob,
    filename: string
  ): Promise<{ path: string; fileName: string; size: number; mimeType?: string; sha256?: string }> => {
    const token = getSavedToken();
    const mimeType = (blob.type || 'application/octet-stream').toLowerCase();
    const url = resolveNodeApiPath(
      `/api/projects/${encodeURIComponent(projectId)}/images?filename=${encodeURIComponent(filename)}`
    );
    try {
      return await rawRequest<{ path: string; fileName: string; size: number; mimeType: string; sha256: string }>(
        url,
        token,
        {
          method: 'POST',
          headers: { 'Content-Type': mimeType },
          body: blob,
        }
      );
    } catch (err) {
      // Older workstations lack the binary route (404) or reject the MIME type (415).
      if (err instanceof HttpError && (err.status === 404 || err.status === 415)) {
        const base64 = await blobToBase64(blob);
        return api.uploadImage(projectId, { filename, mimeType, base64 });
      }
      throw err;
    }
  },
  gitNativePush: (body: { projectId: string; hostId: string; worktreePath?: string; worktreeSlug?: string }) =>
    request<{ remoteDir: string; commitSummary: string }>('/api/syncs/git-native/push', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitNativePull: (body: { projectId: string; hostId: string; worktreePath?: string; worktreeSlug?: string }) =>
    request<{ changedFiles: number; summary: string }>('/api/syncs/git-native/pull', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};

export type FileApiScope = 'workstation' | 'hub';

export interface FileUploadProgress {
  loaded: number;
  total: number;
  speedBps: number;
}

export interface FileClient {
  listNodes: () => Promise<{ nodes: FileBrowserNode[] }>;
  list: (nodeId: string, dirPath?: string) => Promise<FileListResult>;
  preview: (nodeId: string, filePath: string) => Promise<FilePreviewResult>;
  downloadUrl: (nodeId: string, filePath: string, inline?: boolean) => string;
  mkdir: (nodeId: string, parentPath: string, name: string) => Promise<{ ok: boolean; path: string }>;
  rename: (nodeId: string, filePath: string, newName: string) => Promise<{ ok: boolean; path: string }>;
  remove: (nodeId: string, paths: string[]) => Promise<{ ok: boolean; removed: string[] }>;
  uploadFileChunked: (
    nodeId: string,
    destDir: string,
    file: File,
    opts?: {
      overwrite?: boolean;
      onProgress?: (p: FileUploadProgress) => void;
      signal?: AbortSignal;
    }
  ) => Promise<{ ok: boolean; entry?: FileBrowserEntry; path: string }>;
  listTransfers: () => Promise<{ jobs: FileTransferJob[] }>;
  startTransfer: (body: {
    sourceNodeId: string;
    sourcePath: string;
    destNodeId: string;
    destPath: string;
    overwrite?: boolean;
  }) => Promise<{ job: FileTransferJob }>;
  abortTransfer: (jobId: string) => Promise<{ aborted: boolean }>;
}

/**
 * Unified File Browser & Cross-Machine Transfer API client.
 * Works identically in workstation mode (/api/files/*) and Hub/mobile mode (/hub/api/files/*).
 */
export function createFileClient(scope: FileApiScope): FileClient {
  const resolveUrl = (subPath: string): string => {
    if (scope === 'hub') {
      const base = getActiveBaseUrl();
      return `${base}/hub/api/files${subPath}`;
    }
    return resolveNodeApiPath(`/api/files${subPath}`);
  };

  const callJson = <T>(subPath: string, init: RequestInit = {}): Promise<T> =>
    rawRequest<T>(resolveUrl(subPath), getSavedToken(), init);

  return {
    listNodes: () => callJson<{ nodes: FileBrowserNode[] }>('/nodes'),
    list: (nodeId, dirPath) => {
      const qs = new URLSearchParams({ nodeId });
      if (dirPath !== undefined && dirPath !== '') qs.set('path', dirPath);
      return callJson<FileListResult>(`/list?${qs.toString()}`);
    },
    preview: (nodeId, filePath) => {
      const qs = new URLSearchParams({ nodeId, path: filePath });
      return callJson<FilePreviewResult>(`/preview?${qs.toString()}`);
    },
    downloadUrl: (nodeId, filePath, inline = false) => {
      const qs = new URLSearchParams({ nodeId, path: filePath });
      if (inline) qs.set('inline', '1');
      const token = getSavedToken();
      if (token) qs.set('token', token);
      return resolveUrl(`/download?${qs.toString()}`);
    },
    mkdir: (nodeId, parentPath, name) =>
      callJson<{ ok: boolean; path: string }>('/mkdir', {
        method: 'POST',
        body: JSON.stringify({ nodeId, parentPath, name }),
      }),
    rename: (nodeId, filePath, newName) =>
      callJson<{ ok: boolean; path: string }>('/rename', {
        method: 'POST',
        body: JSON.stringify({ nodeId, path: filePath, newName }),
      }),
    remove: (nodeId, paths) =>
      callJson<{ ok: boolean; removed: string[] }>('/delete', {
        method: 'POST',
        body: JSON.stringify({ nodeId, paths }),
      }),
    uploadFileChunked: async (nodeId, destDir, file, opts = {}) => {
      const init = await callJson<ChunkedUploadInitResult>('/upload/init', {
        method: 'POST',
        body: JSON.stringify({
          nodeId,
          destDir,
          fileName: file.name || 'upload.bin',
          totalSize: file.size,
          overwrite: Boolean(opts.overwrite),
        }),
        signal: opts.signal,
      });

      const chunkSize = Math.max(256 * 1024, Math.min(init.chunkSize || 4 * 1024 * 1024, 8 * 1024 * 1024));
      const startedAt = Date.now();
      let offset = 0;

      try {
        while (offset < file.size) {
          if (opts.signal?.aborted) {
            throw new DOMException('上传已取消', 'AbortError');
          }
          const end = Math.min(file.size, offset + chunkSize);
          const slice = file.slice(offset, end);
          const token = getSavedToken();
          const res = await fetch(resolveUrl(`/upload/${encodeURIComponent(init.uploadId)}/chunk?offset=${offset}`), {
            method: 'PUT',
            headers: {
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
              'Content-Type': 'application/octet-stream',
            },
            body: slice,
            signal: opts.signal,
          });
          if (!res.ok) {
            const errData = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
            throw new HttpError(res.status, errData.message || errData.error || `分片上传失败 (HTTP ${res.status})`);
          }
          offset = end;
          const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
          opts.onProgress?.({ loaded: offset, total: file.size, speedBps: Math.round(offset / elapsedSec) });
        }

        if (file.size === 0) {
          opts.onProgress?.({ loaded: 0, total: 0, speedBps: 0 });
        }

        return await callJson<{ ok: boolean; entry?: FileBrowserEntry; path: string }>(
          `/upload/${encodeURIComponent(init.uploadId)}/complete`,
          { method: 'POST', body: '{}', signal: opts.signal }
        );
      } catch (err) {
        // Best-effort cleanup of abandoned partial upload
        void rawRequest(resolveUrl(`/upload/${encodeURIComponent(init.uploadId)}`), getSavedToken(), {
          method: 'DELETE',
        }).catch(() => undefined);
        throw err;
      }
    },
    listTransfers: () => callJson<{ jobs: FileTransferJob[] }>('/transfers'),
    startTransfer: (body) =>
      callJson<{ job: FileTransferJob }>('/transfer', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    abortTransfer: (jobId) =>
      callJson<{ aborted: boolean }>(`/transfers/${encodeURIComponent(jobId)}/abort`, {
        method: 'POST',
        body: '{}',
      }),
  };
}

export interface OtaClient {
  check: (opts?: { force?: boolean; currentVersion?: string; currentVersionCode?: number }) => Promise<OtaCheckResult>;
  getStatus?: () => Promise<{ status: OtaApplyStatus }>;
  apply?: (opts?: { targetTag?: string; force?: boolean }) => Promise<{ status: OtaApplyStatus }>;
  rollback?: () => Promise<{ status: OtaApplyStatus }>;
  updateSettings?: (ota: OtaConfig) => Promise<{ config: TailDeckConfig }>;
  resolveAssetDownloadUrl: (assetUrl: string) => string;
  getAuthToken: () => string;
}

export function createOtaClient(scope: FileApiScope): OtaClient {
  const resolveAssetDownloadUrl = (assetUrl: string): string => {
    if (/^https?:\/\//i.test(assetUrl)) return assetUrl;
    const base = scope === 'hub' ? getActiveBaseUrl() : '';
    const full = assetUrl.startsWith('/') ? `${base}${assetUrl}` : `${base}/${assetUrl}`;
    const token = getSavedToken();
    if (!token) return full;
    const sep = full.includes('?') ? '&' : '?';
    return `${full}${sep}token=${encodeURIComponent(token)}`;
  };

  if (scope === 'hub') {
    const base = () => getActiveBaseUrl();
    return {
      check: async (opts = {}) => {
        const qs = new URLSearchParams();
        if (opts.force) qs.set('force', '1');
        if (opts.currentVersion) qs.set('currentVersion', opts.currentVersion);
        if (typeof opts.currentVersionCode === 'number') qs.set('currentVersionCode', String(opts.currentVersionCode));
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        return rawRequest<OtaCheckResult>(`${base()}/hub/api/updates/latest${suffix}`, getSavedToken());
      },
      resolveAssetDownloadUrl,
      getAuthToken: () => getSavedToken(),
    };
  }

  return {
    check: (opts = {}) => {
      const qs = new URLSearchParams();
      if (opts.force) qs.set('force', '1');
      if (opts.currentVersion) qs.set('currentVersion', opts.currentVersion);
      if (typeof opts.currentVersionCode === 'number') qs.set('currentVersionCode', String(opts.currentVersionCode));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request<OtaCheckResult>(`/api/updates/check${suffix}`);
    },
    getStatus: () => request<{ status: OtaApplyStatus }>('/api/updates/status'),
    apply: (opts = {}) =>
      request<{ status: OtaApplyStatus }>('/api/updates/apply', {
        method: 'POST',
        body: JSON.stringify(opts),
      }),
    rollback: () =>
      request<{ status: OtaApplyStatus }>('/api/updates/rollback', {
        method: 'POST',
        body: '{}',
      }),
    updateSettings: (ota) => api.updateConfig({ ota }),
    resolveAssetDownloadUrl,
    getAuthToken: () => getSavedToken(),
  };
}

export type { OtaReleaseManifest };
