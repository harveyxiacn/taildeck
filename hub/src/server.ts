import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import type WebSocket from 'ws';
import { sanitizeSlug, type OtaAssetPlatform } from '@taildeck/shared';
import { HubConfigManager } from './config.js';
import { HubNodeDiscovery, readPublicKeyText } from './discovery.js';
import { HubFileService } from './files.js';
import { proxyHttpToNode, proxyWsToNode } from './proxy.js';
import { attachLocalHubPty, attachRemoteHubSshPty, type HubTerminalMode } from './terminal.js';
import { HubUpdateManager } from './updates.js';

function readHubVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return parsed.version || '0.5.0';
  } catch {
    return '0.5.0';
  }
}

export interface TailDeckHubContext {
  app: FastifyInstance;
  configManager: HubConfigManager;
  discovery: HubNodeDiscovery;
  files: HubFileService;
  updates: HubUpdateManager;
  close: () => Promise<void>;
}

function hubContentDisposition(fileName: string, inline = false): string {
  const safe = fileName.replace(/[\r\n"\\]/g, '_') || 'download';
  const ascii = safe.replace(/[^\x20-\x7E]/g, '_') || 'download';
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

function sendHubFileError(reply: FastifyReply, err: unknown) {
  const e = err as { statusCode?: number; code?: string; message?: string; bytesReceived?: number };
  let status = typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 400;
  if (e?.code === 'ENOENT') status = 404;
  else if (e?.code === 'EACCES' || e?.code === 'EPERM') status = 403;
  else if (e?.code === 'EEXIST') status = 409;
  const payload: Record<string, unknown> = { error: e?.message || String(err) };
  if (typeof e?.bytesReceived === 'number') payload.bytesReceived = e.bytesReceived;
  return reply.code(status).send(payload);
}

function getClientIp(req: FastifyRequest): string {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.ip || 'unknown';
}

function extractBearerOrQueryToken(req: FastifyRequest): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const q = req.query as Record<string, string | undefined> | undefined;
  if (q?.token) return q.token.trim();
  return undefined;
}

export async function createTailDeckHubServer(options: {
  configPath?: string;
  webDistDir?: string;
  releasesDir?: string;
  githubRepo?: string;
  fetchImpl?: typeof fetch;
} = {}): Promise<TailDeckHubContext> {
  const hubVersion = readHubVersion();
  const configManager = new HubConfigManager(options.configPath);
  const discovery = new HubNodeDiscovery(configManager);
  const files = new HubFileService(configManager, discovery);
  const updates = new HubUpdateManager({
    configManager,
    releasesDir: options.releasesDir,
    githubRepo: options.githubRepo,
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

  app.addContentTypeParser(
    ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    { parseAs: 'buffer', bodyLimit: 10 * 1024 * 1024 },
    (_req, body, done) => {
      done(null, Buffer.isBuffer(body) ? body : Buffer.from(body));
    }
  );

  app.addContentTypeParser(
    ['application/octet-stream', 'application/vnd.android.package-archive', 'application/zip'],
    { parseAs: 'buffer', bodyLimit: 80 * 1024 * 1024 },
    (_req, body, done) => {
      done(null, Buffer.isBuffer(body) ? body : Buffer.from(body));
    }
  );

  await app.register(cors, {
    origin: true,
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'X-TailDeck-Node-Token'],
  });
  await app.register(websocket);

  const requireHubAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const token = extractBearerOrQueryToken(req);
    const verified = configManager.verifyAuthToken(token);
    if (!verified.ok) {
      return reply.code(401).send({ error: 'Unauthorized', message: '需要登录 TailDeck Hub（配对码或管理员密钥）' });
    }
  };

  // Public health endpoint (lets web/APK auto-detect Hub mode)
  app.get('/hub/api/health', async () => {
    const cfg = configManager.get();
    return {
      ok: true,
      mode: 'hub',
      version: hubVersion,
      hostname: os.hostname(),
      publicUrl: cfg.publicUrl,
    };
  });

  // Rate-limited login with adminSecret -> issues persistent device token
  app.post('/hub/api/auth/login', async (req, reply) => {
    const clientKey = getClientIp(req);
    const rl = configManager.checkRateLimit(clientKey);
    if (!rl.allowed) {
      return reply.code(429).send({
        error: 'Too Many Requests',
        message: `尝试次数过多，请 ${rl.retryAfterSec || 60} 秒后重试`,
      });
    }

    const body = (req.body || {}) as { secret?: string; deviceName?: string; platform?: string };
    if (!body.secret || !configManager.isAdminSecret(body.secret)) {
      configManager.recordAuthFailure(clientKey);
      return reply.code(401).send({ error: 'Invalid secret', message: 'Hub 密钥不正确' });
    }

    configManager.clearAuthFailures(clientKey);
    const issued = configManager.issueDeviceToken(body.deviceName || 'Mobile Client', body.platform || 'android');
    return {
      ok: true,
      token: issued.token,
      device: issued.device,
      publicUrl: configManager.get().publicUrl,
    };
  });

  // Rate-limited one-time pairing code exchange -> issues persistent device token
  app.post('/hub/api/auth/pair', async (req, reply) => {
    const clientKey = getClientIp(req);
    const rl = configManager.checkRateLimit(clientKey);
    if (!rl.allowed) {
      return reply.code(429).send({
        error: 'Too Many Requests',
        message: `尝试次数过多，请 ${rl.retryAfterSec || 60} 秒后重试`,
      });
    }

    const body = (req.body || {}) as { code?: string; deviceName?: string; platform?: string };
    if (!body.code || !configManager.consumePairingCode(body.code)) {
      configManager.recordAuthFailure(clientKey);
      return reply.code(401).send({ error: 'Invalid pairing code', message: '配对码无效或已过期' });
    }

    configManager.clearAuthFailures(clientKey);
    const issued = configManager.issueDeviceToken(body.deviceName || 'Android Phone', body.platform || 'android');
    return {
      ok: true,
      token: issued.token,
      device: issued.device,
      publicUrl: configManager.get().publicUrl,
    };
  });

  // Generate one-time pairing code (authenticated user or local admin CLI)
  app.post('/hub/api/auth/pairing-code', { preHandler: requireHubAuth }, async (req) => {
    const cfg = configManager.get();
    const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() || req.protocol || 'https';
    const hostHeader = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() || req.headers.host;
    const derivedUrl = cfg.publicUrl || (hostHeader ? `${proto}://${hostHeader}` : undefined);
    return configManager.createPairingCode(10 * 60 * 1000, derivedUrl);
  });

  // Device management
  app.get('/hub/api/devices', { preHandler: requireHubAuth }, async () => ({
    devices: configManager.listDevices(),
  }));

  app.delete('/hub/api/devices/:id', { preHandler: requireHubAuth }, async (req) => {
    const { id } = req.params as { id: string };
    return { ok: configManager.revokeDevice(id), devices: configManager.listDevices() };
  });

  // Hub info (safe non-secret info + SSH pubkey for authorizing remote machines)
  app.get('/hub/api/info', { preHandler: requireHubAuth }, async () => {
    const cfg = configManager.get();
    return {
      publicUrl: cfg.publicUrl,
      hostname: os.hostname(),
      sshPublicKey: readPublicKeyText(cfg.defaultSshKeyPath) || null,
    };
  });

  // Online machines & TailDeck nodes list
  app.get('/hub/api/nodes', { preHandler: requireHubAuth }, async (req) => {
    const force = (req.query as { refresh?: string })?.refresh === '1';
    const nodes = await discovery.listNodes(force);
    const cfg = configManager.get();
    return {
      nodes,
      publicUrl: cfg.publicUrl,
      sshPublicKey: readPublicKeyText(cfg.defaultSshKeyPath) || null,
    };
  });

  // Update node configuration (TailDeck token, port, SSH user, custom label)
  app.patch('/hub/api/nodes/:nodeId', { preHandler: requireHubAuth }, async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const cleanId = sanitizeSlug(nodeId);
    if (!cleanId) return reply.code(400).send({ error: '无效的节点 ID' });

    const body = (req.body || {}) as {
      label?: string;
      taildeckPort?: number;
      taildeckToken?: string;
      sshUser?: string;
      sshPort?: number;
      tailscaleIp?: string;
    };

    const existingNode = await discovery.findNode(cleanId);
    const matched = configManager.findNodeOverride(cleanId, existingNode?.tailscaleIp);
    const targetKey = matched?.key || cleanId;

    const patch: Record<string, unknown> = {};
    if (typeof body.label === 'string') patch.label = body.label.trim();
    if (typeof body.taildeckPort === 'number' && body.taildeckPort > 0 && body.taildeckPort < 65536) {
      patch.taildeckPort = Math.round(body.taildeckPort);
    }
    if (typeof body.taildeckToken === 'string') {
      patch.taildeckToken = body.taildeckToken.trim();
    }
    if (typeof body.sshUser === 'string' && body.sshUser.trim()) {
      patch.sshUser = body.sshUser.trim();
    }
    if (typeof body.sshPort === 'number' && body.sshPort > 0 && body.sshPort < 65536) {
      patch.sshPort = Math.round(body.sshPort);
    }
    if (typeof body.tailscaleIp === 'string' && body.tailscaleIp.trim()) {
      patch.tailscaleIp = body.tailscaleIp.trim();
    } else if (existingNode?.tailscaleIp) {
      patch.tailscaleIp = existingNode.tailscaleIp;
    }

    configManager.upsertNode(targetKey, patch);
    discovery.invalidate();
    const nodes = await discovery.listNodes(true);
    return { ok: true, nodes };
  });

  // Add a custom non-Tailscale (or manually addressed) machine to this Hub
  app.post('/hub/api/nodes', { preHandler: requireHubAuth }, async (req, reply) => {
    const body = (req.body || {}) as {
      id?: string;
      label?: string;
      host?: string;
      tailscaleIp?: string;
      os?: string;
      taildeckPort?: number;
      taildeckToken?: string;
      sshUser?: string;
      sshPort?: number;
    };
    const address = (body.host || body.tailscaleIp || '').trim();
    if (!address) {
      return reply.code(400).send({ error: '请输入机器 IP 或主机名' });
    }
    const cleanId = sanitizeSlug(body.id || body.label || address);
    configManager.upsertNode(cleanId, {
      label: (body.label || cleanId).trim(),
      tailscaleIp: address,
      hostname: address,
      os: (body.os || 'linux').trim(),
      taildeckPort: body.taildeckPort ? Math.round(body.taildeckPort) : 4390,
      taildeckToken: body.taildeckToken?.trim() || undefined,
      sshUser: (body.sshUser || 'ubuntu').trim(),
      sshPort: body.sshPort ? Math.round(body.sshPort) : 22,
    });
    discovery.invalidate();
    const nodes = await discovery.listNodes(true);
    return { ok: true, nodeId: cleanId, nodes };
  });

  app.delete('/hub/api/nodes/:nodeId', { preHandler: requireHubAuth }, async (req) => {
    const { nodeId } = req.params as { nodeId: string };
    const cleanId = sanitizeSlug(nodeId);
    const removed = configManager.deleteNode(cleanId);
    discovery.invalidate();
    const nodes = await discovery.listNodes(true);
    return { ok: removed, nodes };
  });

  // Auto-registration endpoint called by local TailDeck workstations (requires adminSecret)
  app.post('/hub/api/nodes/register', async (req, reply) => {
    const token = extractBearerOrQueryToken(req);
    if (!token || !configManager.isAdminSecret(token)) {
      return reply.code(401).send({ error: 'Unauthorized', message: '节点注册需要 Hub adminSecret' });
    }
    const body = (req.body || {}) as {
      nodeId?: string;
      workstationId?: string;
      tailscaleIp?: string;
      port?: number;
      accessToken?: string;
      os?: string;
      hostname?: string;
      runningThreads?: number;
      pendingApprovals?: number;
    };
    if (!body.tailscaleIp) {
      return reply.code(400).send({ error: '缺少 tailscaleIp' });
    }

    // Match existing discovered Tailscale peer by IP so canonical nodeId stays unified
    const discovered = await discovery.listNodes(false);
    const peerByIp =
      body.tailscaleIp !== '127.0.0.1'
        ? discovered.find((n) => !n.isSelf && n.tailscaleIp === body.tailscaleIp)
        : undefined;
    const targetId = peerByIp?.id || sanitizeSlug(body.nodeId || body.workstationId || body.tailscaleIp);

    configManager.upsertNode(targetId, {
      tailscaleIp: body.tailscaleIp,
      taildeckPort: body.port || 4390,
      taildeckToken: body.accessToken || undefined,
      taildeckWorkstationId: body.workstationId,
      os: body.os,
      hostname: body.hostname,
      runningThreads: typeof body.runningThreads === 'number' ? body.runningThreads : 0,
      pendingApprovals: typeof body.pendingApprovals === 'number' ? body.pendingApprovals : 0,
      lastRegisteredAt: new Date().toISOString(),
    });
    discovery.invalidate();
    return { ok: true, nodeId: targetId };
  });

  // Direct machine metrics (Self or any SSH-accessible Tailscale peer)
  app.get('/hub/api/machines/:nodeId/metrics', { preHandler: requireHubAuth }, async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const node = await discovery.findNode(nodeId);
    if (!node) return reply.code(404).send({ error: `找不到在线机器: ${nodeId}` });
    const metrics = await discovery.probeMachineMetrics(node);
    return { metrics };
  });

  // Direct remote Agent Process Guardian kill (works from mobile even if workstation is asleep)
  app.post('/hub/api/machines/:nodeId/processes/kill', { preHandler: requireHubAuth }, async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    const node = await discovery.findNode(nodeId);
    if (!node) return reply.code(404).send({ error: `找不到在线机器: ${nodeId}` });
    const body = (req.body || {}) as { pids?: number[]; killOrphansOnly?: boolean };
    if (body.pids !== undefined && !Array.isArray(body.pids)) {
      return reply.code(400).send({ error: 'pids 必须为数组' });
    }
    try {
      return await discovery.killMachineProcesses(node, {
        pids: body.pids,
        killOrphansOnly: body.killOrphansOnly,
      });
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : '终止远端进程失败' });
    }
  });

  // --- v0.4 LAN File Browser & Cross-Machine Transfer Center ---
  app.get('/hub/api/files/nodes', { preHandler: requireHubAuth }, async () => ({
    nodes: await files.listNodes(),
  }));

  app.get('/hub/api/files/list', { preHandler: requireHubAuth }, async (req, reply) => {
    const { nodeId, path: dirPath } = (req.query || {}) as { nodeId?: string; path?: string };
    if (!nodeId) return reply.code(400).send({ error: '缺少 nodeId 参数' });
    try {
      return await files.listDir(nodeId, dirPath);
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.get('/hub/api/files/preview', { preHandler: requireHubAuth }, async (req, reply) => {
    const { nodeId, path: filePath } = (req.query || {}) as { nodeId?: string; path?: string };
    if (!nodeId || !filePath) return reply.code(400).send({ error: '缺少 nodeId 或 path 参数' });
    try {
      return await files.previewFile(nodeId, filePath);
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.get('/hub/api/files/download', { preHandler: requireHubAuth }, async (req, reply) => {
    const { nodeId, path: filePath, inline } = (req.query || {}) as {
      nodeId?: string;
      path?: string;
      inline?: string;
    };
    if (!nodeId || !filePath) return reply.code(400).send({ error: '缺少 nodeId 或 path 参数' });
    try {
      const dl = await files.openDownload(nodeId, filePath);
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
      reply.header('Content-Disposition', hubContentDisposition(dl.fileName, inline === '1' || inline === 'true'));
      reply.header('Cache-Control', 'no-store');
      if (typeof dl.size === 'number' && !dl.isDir) {
        reply.header('Content-Length', String(dl.size));
      }
      return reply.send(dl.stream);
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.post('/hub/api/files/mkdir', { preHandler: requireHubAuth }, async (req, reply) => {
    const body = (req.body || {}) as { nodeId?: string; parentPath?: string; name?: string };
    if (!body.nodeId || !body.parentPath || !body.name) {
      return reply.code(400).send({ error: '缺少 nodeId、parentPath 或 name 参数' });
    }
    try {
      return await files.mkdir(body.nodeId, body.parentPath, body.name);
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.post('/hub/api/files/rename', { preHandler: requireHubAuth }, async (req, reply) => {
    const body = (req.body || {}) as { nodeId?: string; path?: string; newName?: string };
    if (!body.nodeId || !body.path || !body.newName) {
      return reply.code(400).send({ error: '缺少 nodeId、path 或 newName 参数' });
    }
    try {
      return await files.rename(body.nodeId, body.path, body.newName);
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.post('/hub/api/files/delete', { preHandler: requireHubAuth }, async (req, reply) => {
    const body = (req.body || {}) as { nodeId?: string; paths?: string[] };
    if (!body.nodeId || !Array.isArray(body.paths) || body.paths.length === 0) {
      return reply.code(400).send({ error: '缺少 nodeId 或 paths 参数' });
    }
    try {
      return await files.remove(body.nodeId, body.paths);
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.post('/hub/api/files/upload/init', { preHandler: requireHubAuth }, async (req, reply) => {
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
      return await files.initUpload({
        nodeId: body.nodeId,
        destDir: body.destDir,
        fileName: body.fileName,
        totalSize: body.totalSize,
        overwrite: Boolean(body.overwrite),
      });
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.put('/hub/api/files/upload/:uploadId/chunk', { preHandler: requireHubAuth }, async (req, reply) => {
    const { uploadId } = req.params as { uploadId: string };
    const { offset } = (req.query || {}) as { offset?: string };
    const parsedOffset = Number(offset);
    if (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0) {
      return reply.code(400).send({ error: '非法的分片 offset 参数' });
    }
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    try {
      return await files.writeUploadChunk(uploadId, parsedOffset, buf);
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.post('/hub/api/files/upload/:uploadId/complete', { preHandler: requireHubAuth }, async (req, reply) => {
    const { uploadId } = req.params as { uploadId: string };
    try {
      return await files.completeUpload(uploadId);
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.delete('/hub/api/files/upload/:uploadId', { preHandler: requireHubAuth }, async (req, reply) => {
    const { uploadId } = req.params as { uploadId: string };
    try {
      return await files.abortUpload(uploadId);
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.get('/hub/api/files/transfers', { preHandler: requireHubAuth }, async () => ({
    jobs: files.listTransfers(),
  }));

  app.post('/hub/api/files/transfer', { preHandler: requireHubAuth }, async (req, reply) => {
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
      const job = await files.startTransfer({
        sourceNodeId: body.sourceNodeId,
        sourcePath: body.sourcePath,
        destNodeId: body.destNodeId,
        destPath: body.destPath,
        overwrite: Boolean(body.overwrite),
      });
      return { job };
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.post('/hub/api/files/transfers/:jobId/abort', { preHandler: requireHubAuth }, async (req) => {
    const { jobId } = req.params as { jobId: string };
    return { aborted: files.abortTransfer(jobId) };
  });

  // OTA Update Distribution & GitHub Releases Acceleration Cache
  app.get('/hub/api/updates/latest', { preHandler: requireHubAuth }, async (req) => {
    const q = (req.query || {}) as { force?: string; currentVersion?: string; currentVersionCode?: string };
    const code = q.currentVersionCode ? Number(q.currentVersionCode) : undefined;
    return updates.getLatestCheck({
      force: q.force === '1' || q.force === 'true',
      currentVersion: q.currentVersion || undefined,
      currentVersionCode: Number.isFinite(code) ? code : undefined,
      defaultVersion: hubVersion,
    });
  });

  app.get('/hub/api/updates/assets/:fileName', { preHandler: requireHubAuth }, async (req, reply) => {
    const { fileName } = req.params as { fileName: string };
    try {
      const asset = await updates.openAssetStream(fileName);
      reply.header('Content-Type', asset.contentType);
      reply.header('Content-Length', String(asset.size));
      reply.header('Content-Disposition', hubContentDisposition(asset.fileName, false));
      reply.header('X-Content-SHA256', asset.sha256);
      reply.header('Cache-Control', 'private, max-age=300');
      return reply.send(asset.stream);
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  app.post('/hub/api/updates/publish', async (req, reply) => {
    const token = extractBearerOrQueryToken(req);
    const verified = configManager.verifyAuthToken(token);
    if (!verified.ok) {
      return reply.code(401).send({ error: 'Unauthorized', message: '需要管理员密钥' });
    }
    if (!verified.isAdmin) {
      return reply.code(403).send({ error: 'Forbidden', message: '仅 Hub 管理员可发布 OTA 资产' });
    }

    const q = (req.query || {}) as {
      fileName?: string;
      version?: string;
      platform?: string;
      versionCode?: string;
      tag?: string;
      notes?: string;
    };
    const allowedPlatforms: ReadonlySet<string> = new Set(['android-apk', 'web-bundle', 'macos', 'windows', 'linux']);
    if (!q.fileName || !q.version || !q.platform || !allowedPlatforms.has(q.platform)) {
      return reply.code(400).send({ error: '缺少或非法的 fileName / version / platform 参数' });
    }
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (buf.length === 0) {
      return reply.code(400).send({ error: '上传文件体不能为空' });
    }

    let notes = q.notes;
    const b64Notes = req.headers['x-ota-notes-base64'];
    if (typeof b64Notes === 'string' && b64Notes.trim()) {
      try {
        notes = Buffer.from(b64Notes.trim(), 'base64').toString('utf8');
      } catch {
        // ignore invalid base64 header, fall back to query notes
      }
    }
    const parsedCode = q.versionCode ? Number(q.versionCode) : undefined;

    try {
      const published = await updates.publishLocalAsset({
        fileName: q.fileName,
        buffer: buf,
        version: q.version,
        platform: q.platform as OtaAssetPlatform,
        versionCode: Number.isFinite(parsedCode) ? parsedCode : undefined,
        tag: q.tag || undefined,
        notes,
      });
      return { ok: true, ...published };
    } catch (err) {
      return sendHubFileError(reply, err);
    }
  });

  // Direct interactive SSH / local shell PTY WebSocket for ANY online machine
  app.get('/hub/ws/ssh', { websocket: true }, async (socket, req) => {
    const ws = socket as unknown as WebSocket;
    const token = extractBearerOrQueryToken(req);
    const verified = configManager.verifyAuthToken(token);
    if (!verified.ok) {
      ws.close(4401, 'Unauthorized');
      return;
    }

    const q = (req.query || {}) as {
      nodeId?: string;
      mode?: HubTerminalMode;
      cwd?: string;
      cols?: string;
      rows?: string;
    };
    if (!q.nodeId) {
      ws.send(JSON.stringify({ type: 'error', message: '缺少 nodeId 参数' }));
      ws.close();
      return;
    }

    const node = await discovery.findNode(q.nodeId);
    if (!node) {
      ws.send(JSON.stringify({ type: 'error', message: `找不到机器节点: ${q.nodeId}` }));
      ws.close();
      return;
    }

    const cols = q.cols ? Number(q.cols) : 96;
    const rows = q.rows ? Number(q.rows) : 28;
    const ov = configManager.findNodeOverride(node.id, node.tailscaleIp)?.data;
    const sshKeyPath = ov?.sshKeyPath || configManager.get().defaultSshKeyPath;

    if (node.isSelf) {
      attachLocalHubPty(ws, node, { mode: q.mode, cwd: q.cwd, cols, rows });
    } else {
      attachRemoteHubSshPty(ws, node, { mode: q.mode, cwd: q.cwd, cols, rows, sshKeyPath });
    }
  });

  // Transparent HTTP proxy to an online TailDeck workstation: /n/:nodeId/api/*
  app.all('/n/:nodeId/api/*', { preHandler: requireHubAuth }, async (req, reply) => {
    const params = req.params as { nodeId: string; '*': string };
    const node = await discovery.findNode(params.nodeId);
    if (!node) {
      return reply.code(404).send({ error: `节点不存在: ${params.nodeId}` });
    }
    const ov = configManager.findNodeOverride(node.id, node.tailscaleIp)?.data;
    return proxyHttpToNode(req, reply, node, ov?.taildeckToken, params['*'] || '');
  });

  // Transparent WebSocket proxy to an online TailDeck workstation event bus: /n/:nodeId/ws
  app.get('/n/:nodeId/ws', { websocket: true }, async (socket, req) => {
    const ws = socket as unknown as WebSocket;
    const token = extractBearerOrQueryToken(req);
    if (!configManager.verifyAuthToken(token).ok) {
      ws.close(4401, 'Unauthorized');
      return;
    }
    const { nodeId } = req.params as { nodeId: string };
    const node = await discovery.findNode(nodeId);
    if (!node) {
      ws.close(4404, 'Node not found');
      return;
    }
    const ov = configManager.findNodeOverride(node.id, node.tailscaleIp)?.data;
    proxyWsToNode(ws, req, node, ov?.taildeckToken, '/ws');
  });

  // Transparent WebSocket proxy to an online TailDeck workstation PTY terminal: /n/:nodeId/ws/terminal
  app.get('/n/:nodeId/ws/terminal', { websocket: true }, async (socket, req) => {
    const ws = socket as unknown as WebSocket;
    const token = extractBearerOrQueryToken(req);
    if (!configManager.verifyAuthToken(token).ok) {
      ws.close(4401, 'Unauthorized');
      return;
    }
    const { nodeId } = req.params as { nodeId: string };
    const node = await discovery.findNode(nodeId);
    if (!node) {
      ws.close(4404, 'Node not found');
      return;
    }
    const ov = configManager.findNodeOverride(node.id, node.tailscaleIp)?.data;
    proxyWsToNode(ws, req, node, ov?.taildeckToken, '/ws/terminal');
  });

  // Serve compiled Web UI so browsers can also visit the Hub's public domain directly
  const webDist = options.webDistDir || path.resolve(fileURLToPath(new URL('../../web/dist', import.meta.url)));
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
      wildcard: false,
    });

    app.get('/*', async (req, reply) => {
      if (req.url.startsWith('/hub/') || req.url.startsWith('/n/') || req.url.startsWith('/api/') || req.url.startsWith('/ws')) {
        return reply.code(404).send({ error: 'Not Found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return {
    app,
    configManager,
    discovery,
    files,
    updates,
    close: async () => {
      await files.close().catch(() => {});
      await app.close();
    },
  };
}
