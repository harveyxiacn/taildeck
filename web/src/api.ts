import type {
  AgentEngine,
  GitDiffFile,
  GitStatusPayload,
  HostConfig,
  HostMetrics,
  LocalRunInfo,
  MessageRecord,
  PendingApproval,
  PermissionPolicy,
  PlatformInfo,
  ProjectFileEntry,
  ProjectInfo,
  PromptTemplate,
  SearchHit,
  SyncSessionInfo,
  TailDeckConfig,
  ThreadRecord,
} from '@taildeck/shared';

export interface BootstrapPayload {
  platform: PlatformInfo;
  config: TailDeckConfig;
  tailscaleUrl: string | null;
  localUrl: string;
  projects: ProjectInfo[];
  syncs: SyncSessionInfo[];
  threads: ThreadRecord[];
  templates: PromptTemplate[];
  pendingApprovals: PendingApproval[];
  hostMetrics: HostMetrics[];
  localRuns: Array<LocalRunInfo & { output: string }>;
}

const TOKEN_STORAGE_KEY = 'taildeck_token';

export function getSavedToken(): string {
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
}

export class UnauthorizedError extends Error {
  constructor() {
    super('Unauthorized');
  }
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const token = getSavedToken();
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const res = await fetch(url, {
    ...init,
    headers,
    credentials: 'include',
  });
  if (res.status === 401) {
    throw new UnauthorizedError();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { message?: string; error?: string }).message || (data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}

export function buildWsUrl(wsPath: string, query: Record<string, string | undefined> = {}): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams();
  const token = getSavedToken();
  if (token) params.set('token', token);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== '') params.set(k, v);
  }
  const qs = params.toString();
  return `${proto}//${window.location.host}${wsPath}${qs ? `?${qs}` : ''}`;
}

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
  runOps: (hostId: string, body: { commandId?: string; customCommand?: string }) =>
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
    return `/api/threads/${encodeURIComponent(threadId)}/export?${p.toString()}`;
  },
  summarizeThread: (threadId: string) =>
    request<{ title: string }>(`/api/threads/${encodeURIComponent(threadId)}/summary`, { method: 'POST', body: '{}' }),
  sendPrompt: (
    threadId: string,
    body: {
      prompt: string;
      hostId?: string;
      engine?: AgentEngine;
      permissionPolicy?: PermissionPolicy;
      withGit?: boolean;
      attachments?: string[];
    }
  ) =>
    request<{ thread: ThreadRecord }>(`/api/threads/${encodeURIComponent(threadId)}/send`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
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
};
