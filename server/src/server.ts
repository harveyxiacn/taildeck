import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import type { WsSocket } from './platform/wsTypes.js';
import type {
  AgentEngine,
  AgentRoleConfig,
  HostConfig,
  HostMetrics,
  PermissionPolicy,
  PipelineStepSpec,
  ProjectMemoryRecord,
  ReasoningEffort,
  SyncBackendMode,
  TailDeckConfig,
  WsServerEvent,
} from '@taildeck/shared';
import { sanitizeSlug } from '@taildeck/shared';
import { AgentHarnessManager } from './agents/catalog.js';
import { AgentDispatcher } from './agents/dispatcher.js';
import { extractMemoriesFromThread } from './agents/memory.js';
import { PipelineRunner } from './agents/pipeline.js';
import { TailDeckStore } from './db/store.js';
import { buildContentDisposition, WorkstationFileService } from './files/fileService.js';
import { GitEngine } from './git/gitEngine.js';
import { LocalRunner } from './hosts/localRunner.js';
import { HostOpsManager } from './hosts/ops.js';
import { PortForwardManager } from './hosts/portForward.js';
import { attachSshTerminal } from './hosts/ptyTerminal.js';
import { ConfigManager } from './platform/config.js';
import {
  buildPlatformInfo,
  checkDirectoryWritable,
  detectTailscaleIpv4,
  expandHome,
  getAppDataDir,
  pickNativeFolder,
} from './platform/env.js';
import { GitNativeSyncManager } from './sync/gitNative.js';
import { MutagenManager } from './sync/mutagen.js';
import { WorkstationUpdater } from './updates/updater.js';

function readServerVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return parsed.version || '0.5.0';
  } catch {
    return '0.5.0';
  }
}

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

export interface TailDeckAppContext {
  app: FastifyInstance;
  configManager: ConfigManager;
  store: TailDeckStore;
  mutagen: MutagenManager;
  git: GitEngine;
  ops: HostOpsManager;
  runner: LocalRunner;
  dispatcher: AgentDispatcher;
  fileService: WorkstationFileService;
  updater: WorkstationUpdater;
  close: () => Promise<void>;
}

function sendFileServiceError(reply: FastifyReply, err: unknown) {
  const e = err as { statusCode?: number; code?: string; message?: string; bytesReceived?: number };
  let status = typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 400;
  if (e?.code === 'ENOENT') status = 404;
  else if (e?.code === 'EACCES' || e?.code === 'EPERM') status = 403;
  else if (e?.code === 'EEXIST') status = 409;
  const payload: Record<string, unknown> = { error: e?.message || String(err) };
  if (typeof e?.bytesReceived === 'number') payload.bytesReceived = e.bytesReceived;
  return reply.code(status).send(payload);
}

export async function createTailDeckServer(options: {
  configPath?: string;
  dbPath?: string;
  webDistDir?: string;
  repoRoot?: string;
  backupFilePath?: string;
  fetchImpl?: typeof fetch;
} = {}): Promise<TailDeckAppContext> {
  const serverVersion = readServerVersion();
  const repoRoot = options.repoRoot || path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const configManager = new ConfigManager(options.configPath);
  const store = new TailDeckStore(options.dbPath);
  store.seedDefaultRoles(configManager.get().hosts[0]?.id || 'dev-vps');
  const mutagen = new MutagenManager();
  const gitNative = new GitNativeSyncManager(async (localPath, hostId, remoteDir) => {
    const sessions = await mutagen.listSessions();
    const resolved = path.resolve(localPath);
    return sessions.find(
      (s) =>
        s.remotePath.endsWith(`:${remoteDir}`) ||
        (!s.paused && path.resolve(s.localPath) === resolved && s.hostId === hostId)
    );
  });
  const git = new GitEngine();
  const ops = new HostOpsManager();
  const runner = new LocalRunner();
  const toolCatalog = new AgentHarnessManager();
  const portForwards = new PortForwardManager();

  const wsClients = new Set<WsSocket>();
  const metricsCache = new Map<string, HostMetrics>();
  let projectCache: { projects: import('@taildeck/shared').ProjectInfo[]; expiresAt: number } | null = null;
  let inflightScan: Promise<import('@taildeck/shared').ProjectInfo[]> | null = null;

  const invalidateProjectCache = () => {
    projectCache = null;
  };

  const getCachedProjects = async (force = false) => {
    const now = Date.now();
    if (!force && projectCache && now < projectCache.expiresAt) {
      return projectCache.projects;
    }
    if (!force && inflightScan) {
      return inflightScan;
    }
    const p = (async () => {
      const cfg = configManager.get();
      const syncs = await mutagen.listSessions(force);
      return git.scanProjects(cfg.workspaceRoots, syncs, cfg.importedProjects || []);
    })();
    inflightScan = p;
    try {
      const projects = await p;
      projectCache = { projects, expiresAt: Date.now() + 5000 };
      return projects;
    } finally {
      inflightScan = null;
    }
  };

  const broadcast = (event: WsServerEvent) => {
    const payload = JSON.stringify(event);
    for (const client of wsClients) {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    }
  };

  const dispatcher = new AgentDispatcher(configManager, store, mutagen, git, gitNative, broadcast);
  const pipelineRunner = new PipelineRunner(configManager, store, dispatcher, broadcast);
  const fileService = new WorkstationFileService(configManager, broadcast);
  const updater = new WorkstationUpdater({
    configManager,
    repoRoot,
    currentVersion: serverVersion,
    getActiveTaskCount: () => dispatcher.getActiveTasks().length,
    backupFilePath: options.backupFilePath,
    fetchImpl: options.fetchImpl,
  });

  const app = Fastify({ logger: false, bodyLimit: 15 * 1024 * 1024 });
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body.trim() : '';
    if (!text) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(text));
    } catch (err) {
      done(err as Error);
    }
  });

  const IMAGE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
  const IMAGE_UPLOAD_CONTENT_TYPES = [
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'application/octet-stream',
  ];
  app.addContentTypeParser(
    IMAGE_UPLOAD_CONTENT_TYPES,
    { parseAs: 'buffer', bodyLimit: IMAGE_UPLOAD_MAX_BYTES },
    (_req, body, done) => {
      done(null, body);
    }
  );

  const detectImageMimeFromMagic = (buf: Buffer): { mimeType: string; ext: string } | null => {
    if (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return { mimeType: 'image/png', ext: '.png' };
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return { mimeType: 'image/jpeg', ext: '.jpg' };
    }
    if (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return { mimeType: 'image/webp', ext: '.webp' };
    }
    if (buf.length >= 6) {
      const sig = buf.subarray(0, 6).toString('ascii');
      if (sig === 'GIF87a' || sig === 'GIF89a') {
        return { mimeType: 'image/gif', ext: '.gif' };
      }
    }
    return null;
  };
  await app.register(cors, { origin: true, credentials: true });
  await app.register(websocket);

  const isAuthorized = (req: FastifyRequest): boolean => {
    const token = configManager.get().accessToken;
    const queryToken = (req.query as Record<string, string | undefined>)?.token;
    if (queryToken && queryToken === token) return true;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader === `Bearer ${token}`) return true;
    const cookies = parseCookieHeader(req.headers.cookie);
    if (cookies.taildeck_token === token) return true;
    return false;
  };

  const requireAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const queryToken = (req.query as Record<string, string | undefined>)?.token;
    const token = configManager.get().accessToken;
    if (queryToken && queryToken === token) {
      reply.header('Set-Cookie', `taildeck_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
      return;
    }
    if (!isAuthorized(req)) {
      return reply.code(401).send({ error: 'Unauthorized', message: '需要访问令牌（Token）' });
    }
  };

  // Auth login endpoint for mobile/browser token form
  app.post('/api/auth/login', async (req, reply) => {
    const body = (req.body || {}) as { token?: string };
    const token = configManager.get().accessToken;
    if (!body.token || body.token.trim() !== token) {
      return reply.code(401).send({ error: 'Invalid token' });
    }
    reply.header('Set-Cookie', `taildeck_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
    return { ok: true };
  });

  app.get('/api/health', async () => ({
    ok: true,
    version: serverVersion,
    workstationId: configManager.get().workstationId,
    platform: process.platform,
  }));

  // Helper to resolve project by id safely (uses 5s cached index instead of rescanning git status on every call)
  const findProjectById = async (projectId: string) => {
    let projects = await getCachedProjects(false);
    let project = projects.find((p) => p.id === projectId);
    if (!project) {
      projects = await getCachedProjects(true);
      project = projects.find((p) => p.id === projectId);
    }
    if (!project) throw Object.assign(new Error('项目不存在'), { statusCode: 404 });
    return project;
  };

  const resolveProjectCwd = async (projectId: string, worktreePath?: string) => {
    const project = await findProjectById(projectId);
    if (!worktreePath) return { project, cwd: project.localPath };
    const resolved = path.resolve(worktreePath);
    const allowed = [project.localPath, ...project.worktrees.map((w) => w.path)].map((p) => path.resolve(p));
    if (!allowed.includes(resolved)) {
      throw Object.assign(new Error('非法的 worktree 路径'), { statusCode: 400 });
    }
    return { project, cwd: resolved };
  };

  // Bootstrap endpoint
  app.get('/api/bootstrap', { preHandler: requireAuth }, async (req) => {
    const force = (req.query as { refresh?: string })?.refresh === '1';
    const cfg = configManager.get();
    const projects = await getCachedProjects(force);
    const syncs = await mutagen.listSessions(false);
    const threads = store.listThreads().map((t) => ({ ...t, running: dispatcher.isRunning(t.id) }));
    const tsIp = detectTailscaleIpv4();
    return {
      version: serverVersion,
      platform: buildPlatformInfo(configManager.getPath(), store.getPath(), cfg.workstationId),
      config: cfg,
      tailscaleUrl: tsIp ? `http://${tsIp}:${cfg.port}/?token=${cfg.accessToken}` : null,
      localUrl: `http://127.0.0.1:${cfg.port}/?token=${cfg.accessToken}`,
      projects,
      syncs,
      threads,
      templates: store.listTemplates(),
      roles: store.listRoles(),
      pipelines: store.listPipelines(),
      portForwards: portForwards.list(),
      pendingApprovals: dispatcher.listPendingApprovals(),
      hostMetrics: Array.from(metricsCache.values()),
      localRuns: runner.list(),
    };
  });

  // Config & Hosts & Workspace Roots
  app.patch('/api/config', { preHandler: requireAuth }, async (req) => {
    const patch = (req.body || {}) as Partial<TailDeckConfig>;
    // Prevent accidentally wiping token to empty string
    if (patch.accessToken !== undefined && patch.accessToken.length < 16) {
      delete patch.accessToken;
    }
    const updated = configManager.update(patch);
    invalidateProjectCache();
    return { config: updated };
  });

  // Native OS folder picker (macOS Finder / Windows Explorer / Linux zenity/kdialog)
  app.post('/api/platform/pick-folder', { preHandler: requireAuth }, async (req) => {
    const body = (req.body || {}) as { title?: string };
    const picked = await pickNativeFolder(body.title || '选择本地目录');
    return { path: picked };
  });

  app.post('/api/hosts', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as Partial<HostConfig>;
    if (!body.sshHost || !body.label) {
      return reply.code(400).send({ error: 'sshHost 和 label 不能为空' });
    }
    const id = body.id ? sanitizeSlug(body.id) : sanitizeSlug(body.sshHost);
    const existing = body.id ? configManager.get().hosts.find((h) => h.id === id) : undefined;
    const host: HostConfig = {
      id,
      label: body.label.trim(),
      alias: sanitizeSlug(body.alias || body.sshHost),
      sshHost: body.sshHost.trim(),
      user: (body.user || 'ubuntu').trim(),
      role: body.role === 'prod' ? 'prod' : 'dev',
      remoteDevRoot:
        typeof body.remoteDevRoot === 'string' && body.remoteDevRoot.trim()
          ? body.remoteDevRoot.trim()
          : existing?.remoteDevRoot ?? '~/dev-tmp',
      remoteStateRoot:
        body.remoteStateRoot !== undefined
          ? body.remoteStateRoot?.trim() || undefined
          : existing?.remoteStateRoot,
      defaultEngine: body.defaultEngine === 'codex' ? 'codex' : 'claude',
      claudeModel: body.claudeModel?.trim() || undefined,
      claudeEffort: body.claudeEffort || undefined,
      codexModel: body.codexModel?.trim() || undefined,
      codexEffort: body.codexEffort || undefined,
      rexEnabled: typeof body.rexEnabled === 'boolean' ? body.rexEnabled : existing?.rexEnabled ?? true,
      notes: typeof body.notes === 'string' ? body.notes.trim() : existing?.notes ?? '',
      opsCommands: Array.isArray(body.opsCommands) ? body.opsCommands : existing?.opsCommands ?? [],
    };
    const cfg = configManager.upsertHost(host);
    return { host, hosts: cfg.hosts };
  });

  app.delete('/api/hosts/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const cfg = configManager.deleteHost(id);
    metricsCache.delete(id);
    return { hosts: cfg.hosts };
  });

  // Host metrics & Ops
  app.get('/api/hosts/metrics', { preHandler: requireAuth }, async () => {
    const hosts = configManager.get().hosts;
    const results = await Promise.all(
      hosts.map((h) => ops.probeMetrics(h, dispatcher.getActiveRemoteRuns(h.id)))
    );
    for (const m of results) {
      metricsCache.set(m.hostId, m);
      broadcast({ type: 'host_metrics', metrics: m });
    }
    return { metrics: results };
  });

  app.get('/api/hosts/:id/processes', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const host = configManager.get().hosts.find((h) => h.id === id);
    if (!host) return reply.code(404).send({ error: '主机不存在' });
    const processes = await ops.listAgentProcesses(host, dispatcher.getActiveRemoteRuns(host.id));
    return { hostId: host.id, processes };
  });

  app.post('/api/hosts/:id/processes/kill', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { pids?: number[]; killOrphansOnly?: boolean };
    const host = configManager.get().hosts.find((h) => h.id === id);
    if (!host) return reply.code(404).send({ error: '主机不存在' });
    const result = await ops.killAgentProcesses(host, {
      pids: body.pids,
      killOrphansOnly: body.killOrphansOnly,
      activeRuns: dispatcher.getActiveRemoteRuns(host.id),
    });
    const cached = metricsCache.get(host.id);
    let metrics: HostMetrics | undefined;
    if (cached) {
      metrics = { ...cached, agentProcesses: result.remaining };
      metricsCache.set(host.id, metrics);
      broadcast({ type: 'host_metrics', metrics });
    }
    return { result, metrics };
  });

  app.post('/api/hosts/:id/ops', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { commandId?: string; customCommand?: string; timeoutMs?: number };
    const host = configManager.get().hosts.find((h) => h.id === id);
    if (!host) return reply.code(404).send({ error: '主机不存在' });

    let command = body.customCommand?.trim() || '';
    if (body.commandId) {
      const found = host.opsCommands.find((c) => c.id === body.commandId);
      if (!found) return reply.code(404).send({ error: '运维命令不存在' });
      command = found.command;
    }
    if (!command) return reply.code(400).send({ error: '命令不能为空' });

    const rawTimeout = typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? body.timeoutMs : 30000;
    const timeoutMs = Math.min(Math.max(Math.round(rawTimeout), 1000), 180000);
    const res = await ops.runOpsCommand(host, command, timeoutMs);
    return res;
  });

  app.delete('/api/hosts/:id/workspaces', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { machine?: string; project?: string };
    const host = configManager.get().hosts.find((h) => h.id === id);
    if (!host) return reply.code(404).send({ error: '主机不存在' });
    if (!body.machine || !body.project) return reply.code(400).send({ error: '缺少 machine 或 project 参数' });

    await ops.deleteRemoteWorkspace(host, body.machine, body.project);
    const updated = await ops.probeMetrics(host, dispatcher.getActiveRemoteRuns(host.id));
    metricsCache.set(host.id, updated);
    broadcast({ type: 'host_metrics', metrics: updated });
    return { ok: true, metrics: updated };
  });

  // Projects & Git & Worktrees & Rules
  app.get('/api/projects', { preHandler: requireAuth }, async (req) => {
    const force = (req.query as { refresh?: string })?.refresh === '1';
    const projects = await getCachedProjects(force);
    const syncs = await mutagen.listSessions(false);
    return { projects, syncs };
  });

  app.get('/api/projects/:id/files', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const { q, limit, worktreePath } = req.query as { q?: string; limit?: string; worktreePath?: string };
    const { cwd } = await resolveProjectCwd(id, worktreePath);
    const files = await git.listFiles(cwd, q || '', limit ? Number(limit) : 80);
    return { files };
  });

  app.get('/api/projects/:id/file', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: relPath, worktreePath } = req.query as { path?: string; worktreePath?: string };
    if (!relPath) return reply.code(400).send({ error: '缺少 path 参数' });
    const { cwd } = await resolveProjectCwd(id, worktreePath);
    return git.readProjectFile(cwd, relPath);
  });

  app.post('/api/projects/:id/git/commit-message', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { worktreePath?: string };
    const { cwd } = await resolveProjectCwd(id, body.worktreePath);
    return git.generateCommitMessage(cwd);
  });

  app.post('/api/projects', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as {
      mode: 'blank' | 'clone' | 'import';
      rootPath?: string;
      name?: string;
      initGit?: boolean;
      gitUrl?: string;
      existingPath?: string;
      syncHostId?: string;
      withGit?: boolean;
    };
    const cfg = configManager.get();
    const rootPath = path.resolve(expandHome(body.rootPath || cfg.workspaceRoots[0]));
    let createdPath = '';

    if (body.mode === 'blank') {
      if (!body.name?.trim()) return reply.code(400).send({ error: '请输入项目名称' });
      createdPath = await git.createBlankProject({
        rootPath,
        name: body.name,
        initGit: body.initGit !== false,
      });
      if (!cfg.workspaceRoots.some((r) => path.resolve(r) === rootPath)) {
        configManager.update({ workspaceRoots: [...cfg.workspaceRoots, rootPath] });
      }
    } else if (body.mode === 'clone') {
      if (!body.gitUrl?.trim()) return reply.code(400).send({ error: '请输入 Git 仓库地址' });
      createdPath = await git.cloneProject({
        rootPath,
        gitUrl: body.gitUrl,
        name: body.name,
      });
      if (!cfg.workspaceRoots.some((r) => path.resolve(r) === rootPath)) {
        configManager.update({ workspaceRoots: [...cfg.workspaceRoots, rootPath] });
      }
    } else if (body.mode === 'import') {
      if (!body.existingPath?.trim()) return reply.code(400).send({ error: '请输入本地项目目录路径' });
      const resolved = path.resolve(expandHome(body.existingPath.trim()));
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        return reply.code(400).send({ error: `目录不存在: ${resolved}` });
      }
      const wCheck = checkDirectoryWritable(resolved);
      if (!wCheck.writable) {
        return reply.code(400).send({
          error: `该目录为只读状态（例如 NTFS 只读卷），无法接收 VPS 同步修改：${resolved}。请先复制到可写盘（如 ~/Projects）再导入。`,
        });
      }
      configManager.update({
        importedProjects: [...(cfg.importedProjects || []), resolved],
      });
      createdPath = resolved;
    } else {
      return reply.code(400).send({ error: '不支持的创建模式' });
    }

    if (body.syncHostId) {
      const host = configManager.get().hosts.find((h) => h.id === body.syncHostId);
      if (host) {
        await mutagen.startSync({
          host,
          workstationId: configManager.get().workstationId,
          localPath: createdPath,
          projectSlug: path.basename(createdPath),
          withGit: body.withGit ?? configManager.get().defaultWithGit,
          extraIgnores: configManager.get().syncIgnores,
          onProgress: (_session, allSessions) => {
            broadcast({ type: 'sync_updated', sessions: allSessions });
          },
        });
      }
    }

    invalidateProjectCache();
    const projects = await getCachedProjects(true);
    const syncs = await mutagen.listSessions(false);
    const project = projects.find((p) => path.resolve(p.localPath) === path.resolve(createdPath));
    broadcast({ type: 'sync_updated', sessions: syncs });
    return { project, projects, syncs };
  });

  app.get('/api/projects/:id/git/status', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const { worktreePath } = req.query as { worktreePath?: string };
    const { cwd } = await resolveProjectCwd(id, worktreePath);
    return git.getStatus(cwd);
  });

  app.get('/api/projects/:id/git/diff', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const { worktreePath, file } = req.query as { worktreePath?: string; file?: string };
    const { cwd } = await resolveProjectCwd(id, worktreePath);
    const diffs = await git.getDiffs(cwd, file);
    return { diffs };
  });

  app.post('/api/projects/:id/git/stage', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { path?: string; all?: boolean; worktreePath?: string };
    const { cwd } = await resolveProjectCwd(id, body.worktreePath);
    if (body.all) await git.stageAll(cwd);
    else if (body.path) await git.stageFile(cwd, body.path);
    return git.getStatus(cwd);
  });

  app.post('/api/projects/:id/git/unstage', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { path: string; worktreePath?: string };
    const { cwd } = await resolveProjectCwd(id, body.worktreePath);
    await git.unstageFile(cwd, body.path);
    return git.getStatus(cwd);
  });

  app.post('/api/projects/:id/git/discard', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { path: string; untracked?: boolean; worktreePath?: string };
    const { cwd } = await resolveProjectCwd(id, body.worktreePath);
    await git.discardFile(cwd, body.path, Boolean(body.untracked));
    return git.getStatus(cwd);
  });

  app.post('/api/projects/:id/git/hunk', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { patch: string; action: 'stage' | 'unstage' | 'discard'; worktreePath?: string };
    const { cwd } = await resolveProjectCwd(id, body.worktreePath);
    await git.applyHunk(cwd, body.patch, body.action);
    return git.getStatus(cwd);
  });

  app.post('/api/projects/:id/git/commit', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { message: string; stageAll?: boolean; worktreePath?: string };
    const { cwd } = await resolveProjectCwd(id, body.worktreePath);
    if (body.stageAll) await git.stageAll(cwd);
    const output = await git.commit(cwd, body.message);
    invalidateProjectCache();
    const status = await git.getStatus(cwd);
    return { output, status };
  });

  app.post('/api/projects/:id/git/push', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { remote?: string; branch?: string; worktreePath?: string };
    const { cwd } = await resolveProjectCwd(id, body.worktreePath);
    const output = await git.push(cwd, body.remote || 'origin', body.branch);
    const status = await git.getStatus(cwd);
    return { output, status };
  });

  // Worktrees
  app.post('/api/projects/:id/worktrees', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { slug: string; baseBranch?: string; hostId?: string; withGit?: boolean };
    if (!body.slug?.trim()) return reply.code(400).send({ error: '请输入 worktree 名称' });
    const project = await findProjectById(id);
    const wt = await git.createWorktree(project.localPath, body.slug, body.baseBranch);

    let sync = undefined;
    if (body.hostId) {
      const host = configManager.get().hosts.find((h) => h.id === body.hostId);
      if (host) {
        sync = await mutagen.startSync({
          host,
          workstationId: configManager.get().workstationId,
          localPath: wt.path,
          projectSlug: project.name,
          worktreeSlug: wt.slug,
          withGit: body.withGit ?? false,
          extraIgnores: configManager.get().syncIgnores,
          onProgress: (_session, allSessions) => {
            broadcast({ type: 'sync_updated', sessions: allSessions });
          },
        });
        broadcast({ type: 'sync_updated', sessions: await mutagen.listSessions() });
      }
    }
    invalidateProjectCache();
    return { worktree: { ...wt, syncSession: sync } };
  });

  app.post('/api/projects/:id/worktrees/merge', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { branch: string; worktreePath?: string; removeAfter?: boolean };
    const project = await findProjectById(id);
    const output = await git.mergeWorktree(project.localPath, body.branch);

    if (body.removeAfter && body.worktreePath) {
      const sessions = await mutagen.listSessions();
      const matched = sessions.find((s) => path.resolve(s.localPath) === path.resolve(body.worktreePath!));
      if (matched) {
        await mutagen.stopSync(matched.name, { cleanRemote: true, hosts: configManager.get().hosts });
        broadcast({ type: 'sync_updated', sessions: await mutagen.listSessions() });
      }
      await git.removeWorktree(project.localPath, body.worktreePath, body.branch);
    }
    return { output };
  });

  app.delete('/api/projects/:id/worktrees', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { worktreePath: string; branch?: string; cleanRemote?: boolean };
    const project = await findProjectById(id);
    const sessions = await mutagen.listSessions();
    const matched = sessions.find((s) => path.resolve(s.localPath) === path.resolve(body.worktreePath));
    if (matched) {
      await mutagen.stopSync(matched.name, {
        cleanRemote: body.cleanRemote !== false,
        hosts: configManager.get().hosts,
      });
      broadcast({ type: 'sync_updated', sessions: await mutagen.listSessions() });
    }
    await git.removeWorktree(project.localPath, body.worktreePath, body.branch);
    return { ok: true };
  });

  // CLAUDE.md / AGENTS.md rule editor
  app.get('/api/projects/:id/rules/:fileName', { preHandler: requireAuth }, async (req, reply) => {
    const { id, fileName } = req.params as { id: string; fileName: string };
    if (fileName !== 'CLAUDE.md' && fileName !== 'AGENTS.md') {
      return reply.code(400).send({ error: '仅支持 CLAUDE.md 或 AGENTS.md' });
    }
    const project = await findProjectById(id);
    return git.readRuleFile(project.localPath, fileName);
  });

  app.put('/api/projects/:id/rules/:fileName', { preHandler: requireAuth }, async (req, reply) => {
    const { id, fileName } = req.params as { id: string; fileName: string };
    if (fileName !== 'CLAUDE.md' && fileName !== 'AGENTS.md') {
      return reply.code(400).send({ error: '仅支持 CLAUDE.md 或 AGENTS.md' });
    }
    const body = (req.body || {}) as { content: string };
    const project = await findProjectById(id);
    git.writeRuleFile(project.localPath, fileName, body.content ?? '');
    return { ok: true };
  });

  // Mutagen Sync routes
  app.get('/api/syncs', { preHandler: requireAuth }, async () => ({
    sessions: await mutagen.listSessions(),
  }));

  app.post('/api/syncs/start', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as {
      projectId: string;
      hostId: string;
      worktreePath?: string;
      worktreeSlug?: string;
      withGit?: boolean;
      forceRecreate?: boolean;
    };
    const host = configManager.get().hosts.find((h) => h.id === body.hostId);
    if (!host) return reply.code(404).send({ error: '主机不存在' });
    const { project, cwd } = await resolveProjectCwd(body.projectId, body.worktreePath);
    const session = await mutagen.startSync({
      host,
      workstationId: configManager.get().workstationId,
      localPath: cwd,
      projectSlug: project.name,
      worktreeSlug: body.worktreeSlug,
      withGit: body.withGit ?? configManager.get().defaultWithGit,
      extraIgnores: configManager.get().syncIgnores,
      forceRecreate: Boolean(body.forceRecreate),
      onProgress: (_session, allSessions) => {
        broadcast({ type: 'sync_updated', sessions: allSessions });
      },
    });
    invalidateProjectCache();
    const sessions = await mutagen.listSessions();
    broadcast({ type: 'sync_updated', sessions });
    return { session, sessions };
  });

  app.post('/api/syncs/:name/flush', { preHandler: requireAuth }, async (req) => {
    const { name } = req.params as { name: string };
    await mutagen.flushSync(name === '_all' ? undefined : name);
    const sessions = await mutagen.listSessions();
    broadcast({ type: 'sync_updated', sessions });
    return { sessions };
  });

  app.post('/api/syncs/:name/pause', { preHandler: requireAuth }, async (req) => {
    const { name } = req.params as { name: string };
    await mutagen.pauseSync(name);
    const sessions = await mutagen.listSessions();
    broadcast({ type: 'sync_updated', sessions });
    return { sessions };
  });

  app.post('/api/syncs/:name/resume', { preHandler: requireAuth }, async (req) => {
    const { name } = req.params as { name: string };
    await mutagen.resumeSync(name);
    const sessions = await mutagen.listSessions();
    broadcast({ type: 'sync_updated', sessions });
    return { sessions };
  });

  app.delete('/api/syncs/:name', { preHandler: requireAuth }, async (req) => {
    const { name } = req.params as { name: string };
    const { cleanRemote } = req.query as { cleanRemote?: string };
    const res = await mutagen.stopSync(name, {
      cleanRemote: cleanRemote === '1' || cleanRemote === 'true',
      hosts: configManager.get().hosts,
    });
    invalidateProjectCache();
    const sessions = await mutagen.listSessions();
    broadcast({ type: 'sync_updated', sessions });
    return { ...res, sessions };
  });

  // Threads & Agent execution & Approvals
  app.get('/api/threads', { preHandler: requireAuth }, async (req) => {
    const { projectId } = req.query as { projectId?: string };
    const threads = store.listThreads(projectId).map((t) => ({ ...t, running: dispatcher.isRunning(t.id) }));
    return { threads };
  });

  app.post('/api/threads', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as {
      projectId: string;
      worktreePath?: string;
      worktreeSlug?: string;
      title?: string;
      hostId?: string;
      engine?: AgentEngine;
      model?: string;
      effort?: ReasoningEffort;
      permissionPolicy?: PermissionPolicy;
    };
    const { project, cwd } = await resolveProjectCwd(body.projectId, body.worktreePath);
    const defaultHost = configManager.get().hosts[0];
    if (!defaultHost) return reply.code(400).send({ error: '尚未配置任何 VPS 主机' });
    const hostId = body.hostId || defaultHost.id;
    const host = configManager.get().hosts.find((h) => h.id === hostId) || defaultHost;
    const thread = store.createThread({
      projectId: project.id,
      projectPath: cwd,
      worktreeSlug: body.worktreeSlug || null,
      title: body.title?.trim() || '新会话',
      hostId: host.id,
      engine: body.engine || host.defaultEngine,
      model: body.model?.trim() || null,
      effort: body.effort || null,
      permissionPolicy: body.permissionPolicy || (host.role === 'prod' ? 'host-approve' : 'acceptEdits'),
    });
    broadcast({ type: 'thread_updated', thread });
    return { thread };
  });

  app.patch('/api/threads/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as Partial<{
      title: string;
      hostId: string;
      engine: AgentEngine;
      model: string | null;
      effort: ReasoningEffort | null;
      permissionPolicy: PermissionPolicy;
      pinned: boolean;
      remoteSessionId: string | null;
    }>;
    const updated = store.updateThread(id, body);
    if (!updated) return reply.code(404).send({ error: '会话不存在' });
    updated.running = dispatcher.isRunning(id);
    broadcast({ type: 'thread_updated', thread: updated });
    return { thread: updated };
  });

  app.get('/api/threads/:id/export', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { format } = req.query as { format?: string };
    const thread = store.getThread(id);
    if (!thread) return reply.code(404).send({ error: '会话不存在' });
    if (format === 'json') {
      return { thread, messages: store.listMessages(id, { limit: 500 }) };
    }
    const md = store.exportThreadMarkdown(id) || '';
    reply.header('Content-Type', 'text/markdown; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${sanitizeSlug(thread.title)}.md"`);
    return reply.send(md);
  });

  app.post('/api/threads/:id/summary', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const title = await dispatcher.summarizeThreadTitle(id);
    return { title };
  });

  app.delete('/api/threads/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    dispatcher.abort(id);
    store.deleteThread(id);
    return { ok: true };
  });

  app.get('/api/threads/:id/messages', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const { limit, before } = req.query as { limit?: string; before?: string };
    return {
      messages: store.listMessages(id, {
        limit: limit ? Number(limit) : undefined,
        before,
      }),
      pendingApprovals: dispatcher.listPendingApprovals(id),
    };
  });

  app.post('/api/threads/:id/send', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as {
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
    };
    return dispatcher.sendPrompt({
      threadId: id,
      prompt: body.prompt,
      overrideHostId: body.hostId,
      overrideEngine: body.engine,
      overrideModel: body.model,
      overrideEffort: body.effort,
      overridePolicy: body.permissionPolicy,
      roleId: body.roleId,
      withGit: body.withGit,
      syncMode: body.syncMode,
      injectMemory: body.injectMemory,
      attachments: body.attachments,
      imagePaths: body.imagePaths,
    });
  });

  app.post('/api/threads/:id/reattach', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    return dispatcher.reattachRemoteRun(id);
  });

  app.post('/api/threads/:id/abort', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    return { aborted: dispatcher.abort(id) };
  });

  // v0.3 Global Activity & Per-Thread Prompt Queue
  app.get('/api/activity', { preHandler: requireAuth }, async () => ({
    activeTasks: dispatcher.getActiveTasks(),
    queues: dispatcher.listQueuedPrompts(),
    pendingApprovals: dispatcher.listPendingApprovals(),
  }));

  app.get('/api/queues', { preHandler: requireAuth }, async (req) => {
    const { threadId } = req.query as { threadId?: string };
    return { queues: dispatcher.listQueuedPrompts(threadId) };
  });

  app.post('/api/threads/:id/queue', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.getThread(id)) {
      return reply.code(404).send({ error: '会话不存在' });
    }
    const body = (req.body || {}) as {
      prompt?: string;
      attachments?: string[];
      imagePaths?: string[];
      overrideHostId?: string;
      overrideEngine?: AgentEngine;
      overrideModel?: string;
      overrideEffort?: ReasoningEffort;
      overridePolicy?: PermissionPolicy;
    };
    if (!body.prompt?.trim()) {
      return reply.code(400).send({ error: '排队指令内容不能为空' });
    }
    try {
      return dispatcher.enqueuePrompt(id, {
        prompt: body.prompt.trim(),
        attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
        imagePaths: Array.isArray(body.imagePaths) ? body.imagePaths : undefined,
        overrideHostId: body.overrideHostId,
        overrideEngine: body.overrideEngine,
        overrideModel: body.overrideModel?.trim() || undefined,
        overrideEffort: body.overrideEffort || undefined,
        overridePolicy: body.overridePolicy,
      });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : '加入队列失败' });
    }
  });

  app.delete('/api/threads/:id/queue/:queueId', { preHandler: requireAuth }, async (req) => {
    const { id, queueId } = req.params as { id: string; queueId: string };
    return dispatcher.cancelQueuedPrompt(id, queueId);
  });

  app.post('/api/approvals/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { approved: boolean };
    const ok = dispatcher.resolveApproval(id, Boolean(body.approved));
    if (!ok) return reply.code(404).send({ error: '审批请求已过期或不存在' });
    return { ok: true };
  });

  // Search & Templates
  app.get('/api/search', { preHandler: requireAuth }, async (req) => {
    const { q } = req.query as { q?: string };
    return { hits: store.searchMessages(q || '') };
  });

  app.get('/api/templates', { preHandler: requireAuth }, async () => ({
    templates: store.listTemplates(),
  }));

  app.post('/api/templates', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { id?: string; name: string; category: string; agentMention?: string; body: string };
    if (!body.name?.trim() || !body.body?.trim()) {
      return reply.code(400).send({ error: '模板名称和内容不能为空' });
    }
    const template = store.upsertTemplate({
      id: body.id,
      name: body.name.trim(),
      category: body.category?.trim() || '通用',
      agentMention: body.agentMention?.trim() || undefined,
      body: body.body.trim(),
    });
    return { template, templates: store.listTemplates() };
  });

  app.delete('/api/templates/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    store.deleteTemplate(id);
    return { templates: store.listTemplates() };
  });

  // Local Dev Runner
  app.get('/api/runs', { preHandler: requireAuth }, async (req) => {
    const { projectId } = req.query as { projectId?: string };
    return { runs: runner.list(projectId) };
  });

  app.post('/api/runs', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { projectId: string; command: string; worktreePath?: string };
    if (!body.command?.trim()) return reply.code(400).send({ error: '命令不能为空' });
    const { project, cwd } = await resolveProjectCwd(body.projectId, body.worktreePath);
    const run = runner.start(project.id, cwd, body.command.trim(), {
      onOutput: (runId, stream, chunk) => broadcast({ type: 'local_run_output', runId, stream, chunk }),
      onExit: (runId, exitCode) => broadcast({ type: 'local_run_exited', runId, exitCode }),
    });
    broadcast({ type: 'local_run_started', run });
    return { run };
  });

  app.post('/api/runs/:id/stop', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    return { stopped: runner.stop(id) };
  });

  // --- v0.2 User-Defined Agent Roles ---
  app.get('/api/roles', { preHandler: requireAuth }, async () => ({
    roles: store.listRoles(),
  }));

  app.post('/api/roles', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as Partial<AgentRoleConfig>;
    if (!body.slug?.trim() || !body.name?.trim() || !body.engine || !body.systemPrompt?.trim()) {
      return reply.code(400).send({ error: '角色代号、名称、引擎与系统提示词不能为空' });
    }
    const role = store.upsertRole({
      id: body.id,
      slug: body.slug,
      name: body.name,
      description: body.description,
      hostId: body.engine === 'local-claude' ? 'local' : body.hostId || configManager.get().hosts[0]?.id || 'local',
      engine: body.engine,
      model: body.model?.trim() || undefined,
      effort: body.effort || undefined,
      systemPrompt: body.systemPrompt,
      permissionPolicy: body.permissionPolicy || 'acceptEdits',
      color: body.color || 'sky',
    });
    return { role, roles: store.listRoles() };
  });

  app.delete('/api/roles/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    store.deleteRole(id);
    return { roles: store.listRoles() };
  });

  // --- v0.2 Agent & Harness Scanner / Installer / Upgrade Center ---
  app.get('/api/tools/catalog', { preHandler: requireAuth }, async () => ({
    catalog: toolCatalog.getCatalog(),
  }));

  app.get('/api/tools/scan', { preHandler: requireAuth }, async (req, reply) => {
    const { target, checkUpdates } = req.query as { target?: string; checkUpdates?: string };
    const wantUpdates = checkUpdates === '1' || checkUpdates === 'true';
    const t = (target || 'local').trim();
    if (t === 'local') {
      return { result: await toolCatalog.scanLocal(wantUpdates) };
    }
    if (t === 'all') {
      const hosts = configManager.get().hosts;
      const results = await Promise.all([
        toolCatalog.scanLocal(wantUpdates),
        ...hosts.map((h) => toolCatalog.scanRemoteHost(h, wantUpdates)),
      ]);
      return { results };
    }
    const host = configManager.get().hosts.find((h) => h.id === t);
    if (!host) return reply.code(404).send({ error: `找不到目标主机: ${t}` });
    return { result: await toolCatalog.scanRemoteHost(host, wantUpdates) };
  });

  app.post('/api/tools/action', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { targetId?: string; toolId?: string; action?: 'install' | 'upgrade' };
    if (!body.toolId || (body.action !== 'install' && body.action !== 'upgrade')) {
      return reply.code(400).send({ error: '缺少 toolId 或非法 action（仅支持 install / upgrade）' });
    }
    const targetId = body.targetId || 'local';
    if (targetId === 'local') {
      return toolCatalog.installOrUpgrade('local', body.toolId, body.action);
    }
    const host = configManager.get().hosts.find((h) => h.id === targetId);
    if (!host) return reply.code(404).send({ error: `找不到主机: ${targetId}` });
    return toolCatalog.installOrUpgrade(host, body.toolId, body.action);
  });

  // --- v0.2 Checkpoint Timeline ---
  app.get('/api/checkpoints', { preHandler: requireAuth }, async (req) => {
    const { projectId, threadId } = req.query as { projectId?: string; threadId?: string };
    return { checkpoints: store.listCheckpoints({ projectId, threadId }) };
  });

  app.post('/api/checkpoints', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { projectId?: string; threadId?: string; label?: string; worktreePath?: string };
    if (!body.projectId) return reply.code(400).send({ error: '缺少 projectId' });
    const { project, cwd } = await resolveProjectCwd(body.projectId, body.worktreePath);
    const label = body.label?.trim() || '手动快照';
    const snap = await git.createCheckpointSnapshot(cwd, label);
    if (!snap) return reply.code(400).send({ error: '该目录不是 Git 仓库，无法创建快照' });
    const checkpoint = store.addCheckpoint({
      threadId: body.threadId || 'manual',
      projectId: project.id,
      projectPath: cwd,
      label,
      gitRef: snap.gitRef,
      commitSha: snap.commitSha,
      branch: snap.branch,
      dirtyCount: snap.dirtyCount,
    });
    broadcast({ type: 'checkpoint_created', checkpoint });
    return { checkpoint };
  });

  app.post('/api/checkpoints/:id/restore', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const cp = store.getCheckpoint(id);
    if (!cp) return reply.code(404).send({ error: 'Checkpoint 不存在' });
    await git.restoreCheckpoint(cp.projectPath, cp.commitSha);
    invalidateProjectCache();
    return { ok: true, checkpoint: cp };
  });

  app.post('/api/checkpoints/:id/fork', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { slug?: string; hostId?: string };
    const cp = store.getCheckpoint(id);
    if (!cp) return reply.code(404).send({ error: 'Checkpoint 不存在' });
    const project = await findProjectById(cp.projectId);
    const slug = body.slug?.trim() || `fork-${cp.commitSha.slice(0, 6)}`;
    const wt = await git.forkCheckpointToWorktree(project.localPath, cp.commitSha, slug);
    const hostId = body.hostId || configManager.get().hosts[0]?.id || 'local';
    const host = configManager.get().hosts.find((h) => h.id === hostId);
    const thread = store.createThread({
      projectId: project.id,
      projectPath: wt.path,
      worktreeSlug: wt.slug,
      title: `Fork · ${cp.label}`.slice(0, 48),
      hostId: host ? host.id : 'local',
      engine: host ? host.defaultEngine : 'local-claude',
      permissionPolicy: host?.role === 'prod' ? 'host-approve' : 'acceptEdits',
    });
    invalidateProjectCache();
    broadcast({ type: 'thread_updated', thread });
    return { worktree: wt, thread };
  });

  // --- v0.2 Usage Analytics & Audit Logs ---
  app.get('/api/analytics/usage', { preHandler: requireAuth }, async () => ({
    analytics: store.getUsageAnalytics(),
  }));

  app.get('/api/audit', { preHandler: requireAuth }, async (req) => {
    const { limit } = req.query as { limit?: string };
    return { logs: store.listAuditLogs(limit ? Number(limit) : 80) };
  });

  // --- v0.2 Project Memory ---
  app.get('/api/projects/:id/memories', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    return { memories: store.listMemories(id) };
  });

  app.post('/api/projects/:id/memories', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as Partial<ProjectMemoryRecord>;
    if (!body.title?.trim() || !body.content?.trim()) {
      return reply.code(400).send({ error: '记忆标题和内容不能为空' });
    }
    const memory = store.upsertMemory({
      id: body.id,
      projectId: id,
      category: body.category || 'decision',
      title: body.title.trim(),
      content: body.content.trim(),
      sourceThreadId: body.sourceThreadId || null,
      confidence: body.confidence ?? 0.95,
      pinned: Boolean(body.pinned),
    });
    return { memory, memories: store.listMemories(id) };
  });

  app.delete('/api/memories/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    store.deleteMemory(id);
    return { ok: true };
  });

  app.post('/api/projects/:id/memories/extract', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { threadId?: string };
    if (!body.threadId) return reply.code(400).send({ error: '缺少 threadId' });
    const res = await extractMemoriesFromThread(store, body.threadId);
    return { ...res, memories: store.listMemories(id) };
  });

  app.post('/api/projects/:id/memories/export-md', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    const project = await findProjectById(id);
    const memories = store.listMemories(id);
    const filePath = git.writeMemoriesMarkdown(project.localPath, memories);
    return { filePath, count: memories.length };
  });

  // --- v0.2 Mission Control Pipelines ---
  app.get('/api/pipelines', { preHandler: requireAuth }, async (req) => {
    const { projectId } = req.query as { projectId?: string };
    return { pipelines: store.listPipelines(projectId) };
  });

  app.post('/api/pipelines/run', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as {
      projectId?: string;
      worktreePath?: string;
      name?: string;
      userGoal?: string;
      steps?: PipelineStepSpec[];
      injectMemory?: boolean;
    };
    if (!body.projectId || !body.userGoal?.trim() || !Array.isArray(body.steps) || body.steps.length === 0) {
      return reply.code(400).send({ error: '需要提供 projectId、任务目标 userGoal 和至少 1 个执行步骤' });
    }
    const { project, cwd } = await resolveProjectCwd(body.projectId, body.worktreePath);
    const pipeline = pipelineRunner.start({
      projectId: project.id,
      projectPath: cwd,
      name: body.name || '多 Agent 协作流水线',
      userGoal: body.userGoal,
      steps: body.steps,
      injectMemory: body.injectMemory,
    });
    return { pipeline };
  });

  app.post('/api/pipelines/:id/abort', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    return { aborted: pipelineRunner.abort(id) };
  });

  app.post('/api/pipelines/:id/retry', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const pipeline = pipelineRunner.retry(id);
      return { pipeline };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const statusCode = /不存在/.test(message) ? 404 : 400;
      return reply.code(statusCode).send({ error: message });
    }
  });

  // --- v0.2 Port Forward Manager ---
  app.get('/api/ports', { preHandler: requireAuth }, async () => ({
    forwards: portForwards.list(),
  }));

  app.post('/api/ports/start', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { hostId?: string; remotePort?: number; localPort?: number };
    const host = configManager.get().hosts.find((h) => h.id === body.hostId);
    if (!host) return reply.code(404).send({ error: '主机不存在' });
    if (!body.remotePort) return reply.code(400).send({ error: '缺少 remotePort' });
    const forward = portForwards.start(host, Number(body.remotePort), body.localPort ? Number(body.localPort) : undefined, (forwards) => {
      broadcast({ type: 'port_forwards_updated', forwards });
    });
    return { forward, forwards: portForwards.list() };
  });

  app.delete('/api/ports/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    portForwards.stop(id, (forwards) => {
      broadcast({ type: 'port_forwards_updated', forwards });
    });
    return { forwards: portForwards.list() };
  });

  // --- v0.2 Image Upload (Screenshot Paste-to-VPS) ---
  app.post('/api/projects/:id/upload-image', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { filename?: string; mimeType?: string; base64?: string };
    if (!body.base64) return reply.code(400).send({ error: '缺少图片内容' });
    const rawB64 = body.base64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
    const buf = Buffer.from(rawB64, 'base64');
    if (buf.length === 0 || buf.length > 10 * 1024 * 1024) {
      return reply.code(400).send({ error: '图片大小须在 1B ~ 10MB 之间' });
    }
    const ext =
      body.mimeType === 'image/jpeg'
        ? '.jpg'
        : body.mimeType === 'image/webp'
          ? '.webp'
          : body.mimeType === 'image/gif'
            ? '.gif'
            : '.png';
    const uploadsDir = path.join(getAppDataDir(), 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });
    const baseName = sanitizeSlug(path.basename(body.filename || 'screenshot', path.extname(body.filename || '')));
    const fileName = `${Date.now()}-${crypto.randomUUID().slice(0, 6)}-${baseName}${ext}`;
    const fullPath = path.join(uploadsDir, fileName);
    fs.writeFileSync(fullPath, buf);
    return { path: fullPath, fileName, size: buf.length };
  });

  // Raw binary image upload (PNG/JPEG/WebP/GIF) with magic-byte validation and atomic write.
  app.post(
    '/api/projects/:id/images',
    { preHandler: requireAuth, bodyLimit: IMAGE_UPLOAD_MAX_BYTES },
    async (req, reply) => {
      const rawBody = req.body;
      if (!Buffer.isBuffer(rawBody)) {
        return reply.code(400).send({ error: '缺少图片内容' });
      }
      const buf: Buffer = rawBody;
      if (buf.length === 0) {
        return reply.code(400).send({ error: '缺少图片内容' });
      }
      if (buf.length > IMAGE_UPLOAD_MAX_BYTES) {
        return reply.code(413).send({ error: '图片大小不能超过 10MB' });
      }
      const detected = detectImageMimeFromMagic(buf);
      if (!detected) {
        return reply.code(400).send({ error: '不支持的图片格式（仅支持 PNG/JPEG/WebP/GIF）' });
      }
      const q = (req.query || {}) as { filename?: string };
      const rawName = typeof q.filename === 'string' && q.filename.trim() ? q.filename.trim() : 'screenshot';
      const rawBase = path.basename(rawName, path.extname(rawName));
      const baseName =
        rawBase
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'screenshot';
      const uploadsDir = path.join(getAppDataDir(), 'uploads');
      fs.mkdirSync(uploadsDir, { recursive: true });
      const fileName = `${Date.now()}-${crypto.randomUUID().slice(0, 6)}-${baseName}${detected.ext}`;
      const fullPath = path.join(uploadsDir, fileName);
      const partPath = `${fullPath}.part`;
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      try {
        fs.writeFileSync(partPath, buf, { flag: 'wx', mode: 0o600 });
        fs.renameSync(partPath, fullPath);
      } catch (err) {
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
      return { path: fullPath, fileName, size: buf.length, mimeType: detected.mimeType, sha256 };
    }
  );

  // --- v0.2 Git-Native Sync Manual Triggers ---
  app.post('/api/syncs/git-native/push', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { projectId?: string; hostId?: string; worktreePath?: string; worktreeSlug?: string };
    if (!body.projectId || !body.hostId) return reply.code(400).send({ error: '缺少 projectId 或 hostId' });
    const host = configManager.get().hosts.find((h) => h.id === body.hostId);
    if (!host) return reply.code(404).send({ error: '主机不存在' });
    const { project, cwd } = await resolveProjectCwd(body.projectId, body.worktreePath);
    return gitNative.pushSnapshot({
      localPath: cwd,
      host,
      workstationId: configManager.get().workstationId,
      projectSlug: project.name,
      worktreeSlug: body.worktreeSlug,
    });
  });

  app.post('/api/syncs/git-native/pull', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { projectId?: string; hostId?: string; worktreePath?: string; worktreeSlug?: string };
    if (!body.projectId || !body.hostId) return reply.code(400).send({ error: '缺少 projectId 或 hostId' });
    const host = configManager.get().hosts.find((h) => h.id === body.hostId);
    if (!host) return reply.code(404).send({ error: '主机不存在' });
    const { project, cwd } = await resolveProjectCwd(body.projectId, body.worktreePath);
    const res = await gitNative.pullPatchBack({
      localPath: cwd,
      host,
      workstationId: configManager.get().workstationId,
      projectSlug: project.name,
      worktreeSlug: body.worktreeSlug,
    });
    invalidateProjectCache();
    return res;
  });

  // --- v0.4 LAN File Browser & Cross-Machine Transfer Center ---
  app.get('/api/files/nodes', { preHandler: requireAuth }, async () => ({
    nodes: fileService.listNodes(),
  }));

  app.get('/api/files/list', { preHandler: requireAuth }, async (req, reply) => {
    const { nodeId, path: dirPath } = (req.query || {}) as { nodeId?: string; path?: string };
    if (!nodeId) return reply.code(400).send({ error: '缺少 nodeId 参数' });
    try {
      return await fileService.listDir(nodeId, dirPath);
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.get('/api/files/preview', { preHandler: requireAuth }, async (req, reply) => {
    const { nodeId, path: filePath } = (req.query || {}) as { nodeId?: string; path?: string };
    if (!nodeId || !filePath) return reply.code(400).send({ error: '缺少 nodeId 或 path 参数' });
    try {
      return await fileService.previewFile(nodeId, filePath);
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.get('/api/files/download', { preHandler: requireAuth }, async (req, reply) => {
    const { nodeId, path: filePath, inline } = (req.query || {}) as {
      nodeId?: string;
      path?: string;
      inline?: string;
    };
    if (!nodeId || !filePath) return reply.code(400).send({ error: '缺少 nodeId 或 path 参数' });
    try {
      const dl = await fileService.openDownload(nodeId, filePath);
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        dl.cleanup();
      };
      req.raw.once('close', cleanup);
      dl.stream.once('close', cleanup);
      dl.stream.once('error', cleanup);
      reply.header('Content-Type', dl.mimeType);
      reply.header('Content-Disposition', buildContentDisposition(dl.fileName, inline === '1' || inline === 'true'));
      reply.header('Cache-Control', 'no-store');
      if (typeof dl.size === 'number' && !dl.isDir) {
        reply.header('Content-Length', String(dl.size));
      }
      return reply.send(dl.stream);
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.post('/api/files/mkdir', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { nodeId?: string; parentPath?: string; name?: string };
    if (!body.nodeId || !body.parentPath || !body.name) {
      return reply.code(400).send({ error: '缺少 nodeId、parentPath 或 name 参数' });
    }
    try {
      return await fileService.mkdir(body.nodeId, body.parentPath, body.name);
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.post('/api/files/rename', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { nodeId?: string; path?: string; newName?: string };
    if (!body.nodeId || !body.path || !body.newName) {
      return reply.code(400).send({ error: '缺少 nodeId、path 或 newName 参数' });
    }
    try {
      return await fileService.rename(body.nodeId, body.path, body.newName);
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.post('/api/files/delete', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { nodeId?: string; paths?: string[] };
    if (!body.nodeId || !Array.isArray(body.paths) || body.paths.length === 0) {
      return reply.code(400).send({ error: '缺少 nodeId 或 paths 参数' });
    }
    try {
      return await fileService.remove(body.nodeId, body.paths);
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.post('/api/files/upload/init', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as {
      nodeId?: string;
      destDir?: string;
      fileName?: string;
      totalSize?: number;
      overwrite?: boolean;
    };
    if (!body.nodeId || !body.destDir || !body.fileName || typeof body.totalSize !== 'number') {
      return reply.code(400).send({ error: '缺少上传初始化必要参数' });
    }
    try {
      return await fileService.initUpload({
        nodeId: body.nodeId,
        destDir: body.destDir,
        fileName: body.fileName,
        totalSize: body.totalSize,
        overwrite: Boolean(body.overwrite),
      });
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.put('/api/files/upload/:uploadId/chunk', { preHandler: requireAuth }, async (req, reply) => {
    const { uploadId } = req.params as { uploadId: string };
    const { offset } = (req.query || {}) as { offset?: string };
    const parsedOffset = Number(offset);
    if (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0) {
      return reply.code(400).send({ error: '非法的分片 offset 参数' });
    }
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    try {
      return await fileService.writeUploadChunk(uploadId, parsedOffset, buf);
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.post('/api/files/upload/:uploadId/complete', { preHandler: requireAuth }, async (req, reply) => {
    const { uploadId } = req.params as { uploadId: string };
    try {
      return await fileService.completeUpload(uploadId);
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.delete('/api/files/upload/:uploadId', { preHandler: requireAuth }, async (req, reply) => {
    const { uploadId } = req.params as { uploadId: string };
    try {
      return await fileService.abortUpload(uploadId);
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.get('/api/files/transfers', { preHandler: requireAuth }, async () => ({
    jobs: fileService.listTransfers(),
  }));

  app.post('/api/files/transfer', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as {
      sourceNodeId?: string;
      sourcePath?: string;
      destNodeId?: string;
      destPath?: string;
      overwrite?: boolean;
    };
    if (!body.sourceNodeId || !body.sourcePath || !body.destNodeId || !body.destPath) {
      return reply.code(400).send({ error: '缺少源或目标路径参数' });
    }
    try {
      const job = await fileService.startTransfer({
        sourceNodeId: body.sourceNodeId,
        sourcePath: body.sourcePath,
        destNodeId: body.destNodeId,
        destPath: body.destPath,
        overwrite: Boolean(body.overwrite),
      });
      return { job };
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.post('/api/files/transfers/:jobId/abort', { preHandler: requireAuth }, async (req) => {
    const { jobId } = req.params as { jobId: string };
    return { aborted: fileService.abortTransfer(jobId) };
  });

  // OTA Update Center routes (Desktop / Workstation self-update + Hub asset proxy)
  app.get('/api/updates/check', { preHandler: requireAuth }, async (req) => {
    const q = (req.query || {}) as { force?: string; currentVersion?: string; currentVersionCode?: string };
    const code = q.currentVersionCode ? Number(q.currentVersionCode) : undefined;
    return updater.checkForUpdate({
      force: q.force === '1' || q.force === 'true',
      currentVersion: q.currentVersion || undefined,
      currentVersionCode: Number.isFinite(code) ? code : undefined,
    });
  });

  app.get('/api/updates/status', { preHandler: requireAuth }, async () => ({
    status: updater.getStatus(),
  }));

  app.post('/api/updates/apply', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { targetTag?: string; force?: boolean };
    try {
      const status = await updater.applyUpdate({
        targetTag: typeof body.targetTag === 'string' && body.targetTag.trim() ? body.targetTag.trim() : undefined,
        force: Boolean(body.force),
      });
      return { status };
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.post('/api/updates/rollback', { preHandler: requireAuth }, async (_req, reply) => {
    try {
      const status = await updater.rollbackToBackup();
      return { status };
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  app.get('/api/updates/assets/:fileName', { preHandler: requireAuth }, async (req, reply) => {
    const { fileName } = req.params as { fileName: string };
    try {
      const upstream = await updater.fetchHubAsset(fileName);
      const ct = upstream.headers.get('content-type') || 'application/octet-stream';
      const cl = upstream.headers.get('content-length');
      const sha = upstream.headers.get('x-content-sha256');
      reply.header('Content-Type', ct);
      reply.header('Content-Disposition', buildContentDisposition(fileName, false));
      if (cl) reply.header('Content-Length', cl);
      if (sha) reply.header('X-Content-SHA256', sha);
      const buf = Buffer.from(await upstream.arrayBuffer());
      return reply.send(buf);
    } catch (err) {
      return sendFileServiceError(reply, err);
    }
  });

  // Main live WebSocket event bus
  app.get('/ws', { websocket: true }, (socket, req) => {
    const ws = socket as unknown as WsSocket;
    if (!isAuthorized(req)) {
      ws.close(4401, 'Unauthorized');
      return;
    }
    wsClients.add(ws);
    const cfg = configManager.get();
    const tsIp = detectTailscaleIpv4();
    const hello: WsServerEvent = {
      type: 'hello',
      workstationId: cfg.workstationId,
      tailscaleUrl: tsIp ? `http://${tsIp}:${cfg.port}/?token=${cfg.accessToken}` : null,
    };
    ws.send(JSON.stringify(hello));
    const pingTimer = setInterval(() => {
      try {
        if (ws.readyState === ws.OPEN && typeof (ws as unknown as { ping?: () => void }).ping === 'function') {
          (ws as unknown as { ping: () => void }).ping();
        }
      } catch {
        // ignore
      }
    }, 25000);
    pingTimer.unref();
    const onClose = () => {
      clearInterval(pingTimer);
      wsClients.delete(ws);
    };
    ws.on('close', onClose);
    ws.on('error', onClose);
  });

  // Interactive pure-JS ssh2 PTY WebSocket bridge
  app.get('/ws/terminal', { websocket: true }, (socket, req) => {
    const ws = socket as unknown as WsSocket;
    if (!isAuthorized(req)) {
      ws.close(4401, 'Unauthorized');
      return;
    }
    const q = (req.query || {}) as {
      hostId?: string;
      cwd?: string;
      mode?: 'shell' | 'rex' | 'claude' | 'codex';
      sessionLabel?: string;
      cols?: string;
      rows?: string;
    };
    const host = configManager.get().hosts.find((h) => h.id === q.hostId);
    if (!host) {
      ws.send(JSON.stringify({ type: 'error', message: `主机不存在: ${q.hostId || ''}` }));
      ws.close();
      return;
    }
    attachSshTerminal(ws, host, {
      cwd: q.cwd,
      mode: q.mode,
      sessionLabel: q.sessionLabel,
      cols: q.cols ? Number(q.cols) : 110,
      rows: q.rows ? Number(q.rows) : 32,
    });
  });

  // Serve compiled Web UI if present
  const webDist = options.webDistDir || path.resolve(fileURLToPath(new URL('../../web/dist', import.meta.url)));
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
      wildcard: false,
    });

    app.get('/*', async (req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/ws')) {
        return reply.code(404).send({ error: 'Not Found' });
      }
      const queryToken = (req.query as Record<string, string | undefined>)?.token;
      const token = configManager.get().accessToken;
      if (queryToken && queryToken === token) {
        reply.header('Set-Cookie', `taildeck_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
      }
      return reply.sendFile('index.html');
    });
  }

  return {
    app,
    configManager,
    store,
    mutagen,
    git,
    ops,
    runner,
    dispatcher,
    fileService,
    updater,
    close: async () => {
      portForwards.stopAll();
      await fileService.close().catch(() => {});
      for (const c of wsClients) {
        try {
          c.close();
        } catch {
          // ignore
        }
      }
      await app.close();
      store.close();
    },
  };
}
