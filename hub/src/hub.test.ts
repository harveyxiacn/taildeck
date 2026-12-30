import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTailDeckHubServer } from './server.js';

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
  } finally {
    await ctx.close();
    mockServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.TAILDECK_HUB_DISABLE_TAILSCALE;
  }
});
