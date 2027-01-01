import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseHubAgentProcesses, parseMetricsOutput } from './discovery.js';
import { isHubProtectedPath, validateHubSegmentName } from './files.js';
import { createTailDeckHubServer } from './server.js';
import { validateOtaAssetName } from './updates.js';

test('TailDeck Hub: auth, pairing, device revocation, node registration & HTTP proxy', async () => {
  process.env.TAILDECK_HUB_DISABLE_TAILSCALE = '1';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taildeck-hub-test-'));
  const configPath = path.join(tmpDir, 'hub.json');

  // Spin up a mock TailDeck workstation backend
  const mockToken = 'mock-workstation-secret-token-123456';
  const mockServer = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, workstationId: 'test-mac', platform: 'darwin' }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${mockToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: [{ id: 'p1', name: 'taildeck' }], syncs: [] }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const mockPort = (mockServer.address() as { port: number }).port;

  const ctx = await createTailDeckHubServer({ configPath });
  const adminSecret = ctx.configManager.get().adminSecret;

  try {
    // 1. Public health
    const hRes = await ctx.app.inject({ method: 'GET', url: '/hub/api/health' });
    assert.equal(hRes.statusCode, 200);
    assert.equal(hRes.json().mode, 'hub');

    // 2. Unauthorized nodes blocked
    const unauth = await ctx.app.inject({ method: 'GET', url: '/hub/api/nodes' });
    assert.equal(unauth.statusCode, 401);

    // 3. Generate pairing code using admin secret and pair a phone
    const pairCodeRes = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/auth/pairing-code',
      headers: { authorization: `Bearer ${adminSecret}` },
    });
    assert.equal(pairCodeRes.statusCode, 200);
    const { code, pairUri } = pairCodeRes.json() as { code: string; pairUri: string };
    assert.match(code, /^TD-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.ok(pairUri.startsWith('taildeck://pair?hub=') && pairUri.includes(code));

    const pairRes = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/auth/pair',
      payload: { code, deviceName: 'Pixel 9', platform: 'android' },
    });
    assert.equal(pairRes.statusCode, 200);
    const { token: deviceToken, device } = pairRes.json() as { token: string; device: { id: string } };
    assert.ok(deviceToken.startsWith('tdh_'));

    // Pairing code is single-use
    const reuseRes = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/auth/pair',
      payload: { code, deviceName: 'Other', platform: 'android' },
    });
    assert.equal(reuseRes.statusCode, 401);

    // 4. Register mock workstation via heartbeat API
    const regRes = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/nodes/register',
      headers: { authorization: `Bearer ${adminSecret}` },
      payload: {
        nodeId: 'test-mac',
        workstationId: 'test-mac',
        tailscaleIp: '127.0.0.1',
        port: mockPort,
        accessToken: mockToken,
        os: 'darwin',
        runningThreads: 2,
        pendingApprovals: 1,
      },
    });
    assert.equal(regRes.statusCode, 200);

    // 5. List nodes with mobile device token
    const nodesRes = await ctx.app.inject({
      method: 'GET',
      url: '/hub/api/nodes?refresh=1',
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(nodesRes.statusCode, 200);
    const nodes = nodesRes.json().nodes as Array<{ id: string; taildeckReachable: boolean; hasToken: boolean }>;
    const testNode = nodes.find((n) => n.id === 'test-mac');
    assert.ok(testNode, 'registered node should appear');
    assert.equal(testNode.taildeckReachable, true);
    assert.equal(testNode.hasToken, true);

    // 6. Proxy HTTP API to registered workstation (Hub automatically injects node token!)
    const proxyRes = await ctx.app.inject({
      method: 'GET',
      url: '/n/test-mac/api/projects',
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(proxyRes.statusCode, 200);
    assert.equal(proxyRes.json().projects[0].name, 'taildeck');

    // 6b. Add and delete a custom (non-Tailscale) machine
    const addRes = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/nodes',
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { label: 'My Lab Box', host: '10.0.0.42', sshUser: 'dev', sshPort: 22 },
    });
    assert.equal(addRes.statusCode, 200);
    assert.ok((addRes.json().nodes as Array<{ id: string }>).some((n) => n.id === 'my-lab-box'));

    const rmNodeRes = await ctx.app.inject({
      method: 'DELETE',
      url: '/hub/api/nodes/my-lab-box',
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(rmNodeRes.statusCode, 200);
    assert.ok(!(rmNodeRes.json().nodes as Array<{ id: string }>).some((n) => n.id === 'my-lab-box'));

    // 7. Revoke device token -> immediately blocked
    const delRes = await ctx.app.inject({
      method: 'DELETE',
      url: `/hub/api/devices/${device.id}`,
      headers: { authorization: `Bearer ${adminSecret}` },
    });
    assert.equal(delRes.statusCode, 200);

    const revokedRes = await ctx.app.inject({
      method: 'GET',
      url: '/hub/api/nodes',
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(revokedRes.statusCode, 401);

    // 8. Process Guardian kill route enforces auth & 404 on unknown machine
    const killUnauth = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/machines/no-such-node/processes/kill',
      payload: { killOrphansOnly: true },
    });
    assert.equal(killUnauth.statusCode, 401);

    const killMissing = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/machines/no-such-node/processes/kill',
      headers: { authorization: `Bearer ${adminSecret}` },
      payload: { killOrphansOnly: true },
    });
    assert.equal(killMissing.statusCode, 404);
  } finally {
    await ctx.close();
    mockServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.TAILDECK_HUB_DISABLE_TAILSCALE;
  }
});

test('TailDeck Hub: parseHubAgentProcesses & parseMetricsOutput distinguish TD_PID managed, interactive tty, and detached orphans', () => {
  const sample = [
    'HOST=phoenix',
    'USER=harvey',
    'DISK=130G|193G|63G|68%',
    'AGENTS_BEGIN',
    'TD_PID 500',
    '500 1 ? 00:05 0.0 0.0 sh -c td_pid=/tmp/taildeck-agent-x.pid',
    '501 500 ? 00:05 2.5 1.1 /home/harvey/.local/bin/claude -p --model claude-opus-5-6',
    '600 1 pts/0 00:10 1.0 0.5 /home/harvey/.local/bin/codex',
    '700 1 ? 01:20 0.8 0.9 node /opt/codex/bin/codex.js exec "orphan"',
    '800 1 ? 10-00:00 0.0 0.1 node /home/harvey/.local/tmp/claude-1002/serve.cjs 4190',
    '801 1 pts/0 00:00 0.0 0.0 grep claude',
    'AGENTS_END',
  ].join('\n');

  const metrics = parseMetricsOutput('oracle-phoenix', sample);
  assert.equal(metrics.hostname, 'phoenix');
  assert.equal(metrics.diskPct, 68);
  assert.ok(Array.isArray(metrics.agentProcesses));
  const byPid = new Map(metrics.agentProcesses.map((p) => [p.pid, p]));
  assert.equal(byPid.size, 3, 'serve.cjs, grep, and sh wrapper must be excluded');
  assert.equal(byPid.get(501)?.managedByTailDeck, true);
  assert.equal(byPid.get(501)?.orphan, false);
  assert.equal(byPid.get(600)?.managedByTailDeck, false);
  assert.equal(byPid.get(600)?.orphan, false, 'interactive pts/0 must not be flagged orphan');
  assert.equal(byPid.get(700)?.managedByTailDeck, false);
  assert.equal(byPid.get(700)?.orphan, true, 'detached non-managed codex is orphan');

  // Direct parseHubAgentProcesses check
  const direct = parseHubAgentProcesses('900 1 - 00:01 0.1 0.1 /usr/local/bin/claude -p');
  assert.equal(direct.length, 1);
  assert.equal(direct[0].orphan, true);
});

test('TailDeck Hub: v0.4 File Center routes (auth, self browse, chunked upload, download & protected paths)', async () => {
  process.env.TAILDECK_HUB_DISABLE_TAILSCALE = '1';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taildeck-hub-files-'));
  const configPath = path.join(tmpDir, 'hub.json');
  const workDir = path.join(tmpDir, 'self-work');
  fs.mkdirSync(workDir, { recursive: true });

  assert.throws(() => validateHubSegmentName('../escape'));
  assert.equal(isHubProtectedPath('/', '/home/ubuntu'), true);
  assert.equal(isHubProtectedPath('/home/ubuntu/ok.txt', '/home/ubuntu'), false);

  const ctx = await createTailDeckHubServer({ configPath });
  const adminSecret = ctx.configManager.get().adminSecret;
  const auth = { authorization: `Bearer ${adminSecret}` };

  try {
    // 1. Unauthorized blocked
    const unauth = await ctx.app.inject({ method: 'GET', url: '/hub/api/files/nodes' });
    assert.equal(unauth.statusCode, 401);

    // 2. Discover self node
    const nodesRes = await ctx.app.inject({ method: 'GET', url: '/hub/api/files/nodes', headers: auth });
    assert.equal(nodesRes.statusCode, 200);
    const selfNode = (nodesRes.json() as { nodes: Array<{ id: string; kind: string }> }).nodes.find(
      (n) => n.kind === 'local'
    );
    assert.ok(selfNode, 'Hub should expose local self node for file browsing');

    // 3. Chunked upload -> preview -> streaming download -> delete on Hub self node
    const data = Buffer.from('Hub file transfer payload 2027!\n', 'utf8');
    const initRes = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/files/upload/init',
      headers: auth,
      payload: { nodeId: selfNode.id, destDir: workDir, fileName: 'hub-hello.txt', totalSize: data.length },
    });
    assert.equal(initRes.statusCode, 200);
    const { uploadId, finalPath } = initRes.json() as { uploadId: string; finalPath: string };

    const chunkRes = await ctx.app.inject({
      method: 'PUT',
      url: `/hub/api/files/upload/${uploadId}/chunk?offset=0`,
      headers: { ...auth, 'content-type': 'application/octet-stream' },
      payload: data,
    });
    assert.equal(chunkRes.statusCode, 200);

    const completeRes = await ctx.app.inject({
      method: 'POST',
      url: `/hub/api/files/upload/${uploadId}/complete`,
      headers: auth,
      payload: {},
    });
    assert.equal(completeRes.statusCode, 200);

    const dlRes = await ctx.app.inject({
      method: 'GET',
      url: `/hub/api/files/download?nodeId=${encodeURIComponent(selfNode.id)}&path=${encodeURIComponent(finalPath)}`,
      headers: auth,
    });
    assert.equal(dlRes.statusCode, 200);
    assert.ok(dlRes.rawPayload.equals(data));

    const delRes = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/files/delete',
      headers: auth,
      payload: { nodeId: selfNode.id, paths: [finalPath] },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(fs.existsSync(finalPath), false);
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.TAILDECK_HUB_DISABLE_TAILSCALE;
  }
});

test('TailDeck Hub: v0.5 OTA publish (admin-only), latest manifest check, and SHA-256 asset streaming', async () => {
  process.env.TAILDECK_HUB_DISABLE_TAILSCALE = '1';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taildeck-hub-ota-'));
  const configPath = path.join(tmpDir, 'hub.json');
  const releasesDir = path.join(tmpDir, 'releases');

  assert.throws(() => validateOtaAssetName('../evil.apk'));
  assert.throws(() => validateOtaAssetName('.hidden'));
  assert.equal(validateOtaAssetName('TailDeck-v0.5.0-release.apk'), 'TailDeck-v0.5.0-release.apk');

  const offlineFetch: typeof fetch = async () => {
    throw new Error('offline');
  };

  const ctx = await createTailDeckHubServer({ configPath, releasesDir, fetchImpl: offlineFetch });
  const adminSecret = ctx.configManager.get().adminSecret;
  const adminAuth = { authorization: `Bearer ${adminSecret}` };
  const deviceToken = ctx.configManager.issueDeviceToken('Pixel Phone', 'android-apk').token;
  const deviceAuth = { authorization: `Bearer ${deviceToken}` };

  try {
    const apkBytes = Buffer.from('PK\x03\x04mock-universal-apk-v0.5.0-content');
    const apkSha = crypto.createHash('sha256').update(apkBytes).digest('hex');
    const bundleBytes = Buffer.from('PK\x03\x04mock-web-bundle-v0.5.0');
    const bundleSha = crypto.createHash('sha256').update(bundleBytes).digest('hex');

    // 1. Device token is forbidden from publishing (403)
    const forbidRes = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/updates/publish?fileName=TailDeck-v0.5.0-release.apk&version=0.5.0&platform=android-apk&versionCode=4',
      headers: { ...deviceAuth, 'content-type': 'application/octet-stream' },
      payload: apkBytes,
    });
    assert.equal(forbidRes.statusCode, 403);

    // 2. Admin publishes APK + Web Bundle
    const notesB64 = Buffer.from('TailDeck v0.5.0\n- Desktop & Mobile OTA\n- Watchdog Rollback', 'utf8').toString('base64');
    const pubApk = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/updates/publish?fileName=TailDeck-v0.5.0-release.apk&version=0.5.0&platform=android-apk&versionCode=4',
      headers: { ...adminAuth, 'content-type': 'application/octet-stream', 'x-ota-notes-base64': notesB64 },
      payload: apkBytes,
    });
    assert.equal(pubApk.statusCode, 200);
    assert.equal((pubApk.json() as { asset: { sha256: string } }).asset.sha256, apkSha);

    const pubBundle = await ctx.app.inject({
      method: 'POST',
      url: '/hub/api/updates/publish?fileName=web-bundle-v0.5.0.zip&version=0.5.0&platform=web-bundle',
      headers: { ...adminAuth, 'content-type': 'application/octet-stream' },
      payload: bundleBytes,
    });
    assert.equal(pubBundle.statusCode, 200);
    assert.equal((pubBundle.json() as { asset: { sha256: string } }).asset.sha256, bundleSha);

    // 3. Regular paired device checks latest update -> sees both assets and updateAvailable=true for 0.4.0/3
    const latestRes = await ctx.app.inject({
      method: 'GET',
      url: '/hub/api/updates/latest?currentVersion=0.4.0&currentVersionCode=3',
      headers: deviceAuth,
    });
    assert.equal(latestRes.statusCode, 200);
    const latest = latestRes.json() as {
      updateAvailable: boolean;
      latestVersion: string;
      latestVersionCode: number;
      manifest: { notes: string; assets: Array<{ name: string; platform: string; sha256: string; url: string }> };
    };
    assert.equal(latest.updateAvailable, true);
    assert.equal(latest.latestVersion, '0.5.0');
    assert.equal(latest.latestVersionCode, 4);
    assert.ok(latest.manifest.notes.includes('Watchdog Rollback'));
    assert.equal(latest.manifest.assets.length, 2);

    // 4. Same version + versionCode reports up-to-date
    const sameRes = await ctx.app.inject({
      method: 'GET',
      url: '/hub/api/updates/latest?currentVersion=0.5.0&currentVersionCode=4',
      headers: deviceAuth,
    });
    assert.equal((sameRes.json() as { updateAvailable: boolean }).updateAvailable, false);

    // 5. Device downloads APK via query token (like Android DownloadManager/HttpURLConnection) and verifies SHA-256 header
    const dlApk = await ctx.app.inject({
      method: 'GET',
      url: `/hub/api/updates/assets/TailDeck-v0.5.0-release.apk?token=${encodeURIComponent(deviceToken)}`,
    });
    assert.equal(dlApk.statusCode, 200);
    assert.equal(dlApk.headers['content-type'], 'application/vnd.android.package-archive');
    assert.equal(dlApk.headers['x-content-sha256'], apkSha);
    assert.ok(dlApk.rawPayload.equals(apkBytes));

    // 6. Path traversal rejected
    const badPath = await ctx.app.inject({
      method: 'GET',
      url: '/hub/api/updates/assets/..%2Fhub.json',
      headers: deviceAuth,
    });
    assert.equal(badPath.statusCode, 400);
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.TAILDECK_HUB_DISABLE_TAILSCALE;
  }
});
