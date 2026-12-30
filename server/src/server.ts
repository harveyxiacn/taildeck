import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import type { WsSocket } from './platform/wsTypes.js';
import type {
  AgentEngine,
  HostConfig,
  HostMetrics,
  PermissionPolicy,
  TailDeckConfig,
  WsServerEvent,
} from '@taildeck/shared';
import { sanitizeSlug } from '@taildeck/shared';
import { AgentDispatcher } from './agents/dispatcher.js';
import { TailDeckStore } from './db/store.js';
import { GitEngine } from './git/gitEngine.js';
import { LocalRunner } from './hosts/localRunner.js';
import { HostOpsManager } from './hosts/ops.js';
import { attachSshTerminal } from './hosts/ptyTerminal.js';
import { ConfigManager } from './platform/config.js';
import {
  buildPlatformInfo,
  checkDirectoryWritable,
  detectTailscaleIpv4,
  expandHome,
  pickNativeFolder,
} from './platform/env.js';
import { MutagenManager } from './sync/mutagen.js';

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
  close: () => Promise<void>;
}

export async function createTailDeckServer(options: {
  configPath?: string;
  dbPath?: string;
  webDistDir?: string;
} = {}): Promise<TailDeckAppContext> {
  const configManager = new ConfigManager(options.configPath);
  const store = new TailDeckStore(options.dbPath);
  const mutagen = new MutagenManager();
  const git = new GitEngine();
  const ops = new HostOpsManager();
  const runner = new LocalRunner();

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

  const dispatcher = new AgentDispatcher(configManager, store, mutagen, broadcast);

  const app = Fastify({ logger: false });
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
      platform: buildPlatformInfo(configManager.getPath(), store.getPath(), cfg.workstationId),
      config: cfg,
      tailscaleUrl: tsIp ? `http://${tsIp}:${cfg.port}/?token=${cfg.accessToken}` : null,
      localUrl: `http://127.0.0.1:${cfg.port}/?token=${cfg.accessToken}`,
      projects,
      syncs,
      threads,
      templates: store.listTemplates(),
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
    const host: HostConfig = {
      id: body.id ? sanitizeSlug(body.id) : sanitizeSlug(body.sshHost),
      label: body.label.trim(),
      alias: sanitizeSlug(body.alias || body.sshHost),
      sshHost: body.sshHost.trim(),
      user: (body.user || 'ubuntu').trim(),
      role: body.role === 'prod' ? 'prod' : 'dev',
      remoteDevRoot: (body.remoteDevRoot || '~/dev-tmp').trim(),
      defaultEngine: body.defaultEngine === 'codex' ? 'codex' : 'claude',
      rexEnabled: body.rexEnabled !== false,
      notes: body.notes?.trim() || '',
      opsCommands: Array.isArray(body.opsCommands) ? body.opsCommands : [],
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
    const results = await Promise.all(hosts.map((h) => ops.probeMetrics(h)));
    for (const m of results) {
      metricsCache.set(m.hostId, m);
      broadcast({ type: 'host_metrics', metrics: m });
    }
    return { metrics: results };
  });

  app.post('/api/hosts/:id/ops', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { commandId?: string; customCommand?: string };
    const host = configManager.get().hosts.find((h) => h.id === id);
    if (!host) return reply.code(404).send({ error: '主机不存在' });

    let command = body.customCommand?.trim() || '';
    if (body.commandId) {
      const found = host.opsCommands.find((c) => c.id === body.commandId);
      if (!found) return reply.code(404).send({ error: '运维命令不存在' });
      command = found.command;
    }
    if (!command) return reply.code(400).send({ error: '命令不能为空' });

    const res = await ops.runOpsCommand(host, command);
    return res;
  });

  app.delete('/api/hosts/:id/workspaces', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { machine?: string; project?: string };
    const host = configManager.get().hosts.find((h) => h.id === id);
    if (!host) return reply.code(404).send({ error: '主机不存在' });
    if (!body.machine || !body.project) return reply.code(400).send({ error: '缺少 machine 或 project 参数' });

    await ops.deleteRemoteWorkspace(host, body.machine, body.project);
    const updated = await ops.probeMetrics(host);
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
      permissionPolicy?: PermissionPolicy;
      withGit?: boolean;
      attachments?: string[];
    };
    return dispatcher.sendPrompt({
      threadId: id,
      prompt: body.prompt,
      overrideHostId: body.hostId,
      overrideEngine: body.engine,
      overridePolicy: body.permissionPolicy,
      withGit: body.withGit,
      attachments: body.attachments,
    });
  });

  app.post('/api/threads/:id/abort', { preHandler: requireAuth }, async (req) => {
    const { id } = req.params as { id: string };
    return { aborted: dispatcher.abort(id) };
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
    ws.on('close', () => wsClients.delete(ws));
    ws.on('error', () => wsClients.delete(ws));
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
  const webDist = options.webDistDir || path.resolve(new URL('../../web/dist', import.meta.url).pathname);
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
    close: async () => {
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
