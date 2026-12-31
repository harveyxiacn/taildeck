#!/usr/bin/env node
import { createTailDeckServer } from './server.js';
import { detectTailscaleIpv4 } from './platform/env.js';
import {
  getAutoStartServiceStatus,
  installAutoStartService,
  uninstallAutoStartService,
} from './service/installer.js';

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'start';

  if (cmd === 'service') {
    const sub = args[1] || 'status';
    if (sub === 'install') {
      const res = await installAutoStartService();
      console.log(`[${res.platform}] ${res.message}`);
      console.log(`Config: ${res.targetPath}`);
      return;
    }
    if (sub === 'uninstall') {
      const res = await uninstallAutoStartService();
      console.log(`[${res.platform}] ${res.message}`);
      return;
    }
    if (sub === 'status') {
      const st = await getAutoStartServiceStatus();
      console.log(`Installed: ${st.installed} (${st.detail})`);
      return;
    }
    console.error('Usage: taildeck service <install|uninstall|status>');
    process.exit(1);
  }

  if (cmd !== 'start') {
    console.log('Usage:\n  taildeck start\n  taildeck service <install|uninstall|status>');
    return;
  }

  const ctx = await createTailDeckServer();
  const cfg = ctx.configManager.get();
  const tsIp = detectTailscaleIpv4();
  const port = Number(process.env.TAILDECK_PORT || cfg.port);

  // Always bind loopback; if bindTailscale is enabled and Tailscale IP exists, bind 0.0.0.0?
  // Safer: bind to Tailscale IP specifically via dual listener OR bind 127.0.0.1 when Tailscale absent.
  // Fastify binds one address per server; to stay strictly off public LAN while serving both localhost and Tailscale,
  // bind 127.0.0.1 if bindTailscale=false, or bind Tailscale IP + fallback localhost proxy.
  // Actually Node's http.Server allows binding 0.0.0.0 only if explicitly desired; even cleaner: bind 127.0.0.1 AND
  // if tsIp && cfg.bindTailscale, attach a lightweight net/http listener on tsIp pointing to the exact same Fastify server!
  await ctx.app.listen({ host: '127.0.0.1', port });

  let tailscaleBound = false;
  if (cfg.bindTailscale && tsIp) {
    try {
      const http = await import('node:http');
      const tsServer = http.createServer((req, res) => {
        ctx.app.server.emit('request', req, res);
      });
      tsServer.on('upgrade', (req, socket, head) => {
        ctx.app.server.emit('upgrade', req, socket, head);
      });
      await new Promise<void>((resolve, reject) => {
        tsServer.once('error', reject);
        tsServer.listen(port, tsIp, () => resolve());
      });
      tailscaleBound = true;
      process.on('SIGINT', () => tsServer.close());
      process.on('SIGTERM', () => tsServer.close());
    } catch (err) {
      console.warn(`Warning: unable to bind Tailscale IP ${tsIp}:${port}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log('');
  console.log(`TailDeck ready on workstation '${cfg.workstationId}' (${process.platform}/${process.arch})`);
  console.log(`  Local     : http://127.0.0.1:${port}/?token=${cfg.accessToken}`);
  if (tailscaleBound && tsIp) {
    console.log(`  Tailscale : http://${tsIp}:${port}/?token=${cfg.accessToken}`);
  }
  console.log(`  Config    : ${ctx.configManager.getPath()}`);
  console.log(`  Database  : ${ctx.store.getPath()}`);
  console.log('');

  // Optional Hub auto-registration heartbeat (for remote access via your self-hosted TailDeck Hub)
  let hubTimer: NodeJS.Timeout | null = null;
  const registerWithHub = async () => {
    const current = ctx.configManager.get();
    const hub = current.hub;
    if (!hub || !hub.autoRegister || !hub.url || !hub.secret) return;
    const currentTsIp = detectTailscaleIpv4();
    if (!currentTsIp) return;
    try {
      const threads = ctx.store.listThreads();
      const runningThreads = threads.filter((t) => ctx.dispatcher.isRunning(t.id)).length;
      const pendingApprovals = ctx.dispatcher.listPendingApprovals().length;
      const targetUrl = `${hub.url.replace(/\/+$/, '')}/hub/api/nodes/register`;
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${hub.secret}`,
        },
        body: JSON.stringify({
          nodeId: hub.nodeId || current.workstationId,
          workstationId: current.workstationId,
          tailscaleIp: currentTsIp,
          port,
          accessToken: current.accessToken,
          os: process.platform,
          hostname: (await import('node:os')).hostname(),
          runningThreads,
          pendingApprovals,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        console.warn(`[Hub] register failed: HTTP ${res.status}`);
      }
    } catch (err) {
      console.warn(`[Hub] register error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (cfg.hub?.autoRegister && cfg.hub.url && cfg.hub.secret) {
    console.log(`  Hub       : ${cfg.hub.url} (auto-register enabled)`);
    void registerWithHub();
  }
  hubTimer = setInterval(() => {
    void registerWithHub();
  }, 30000);
  hubTimer.unref();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (hubTimer) clearInterval(hubTimer);
    try {
      // Abort active remote claude/codex runs (kills remote process trees) before exiting
      // so closing TailDeck never leaves billable agents running on VPS hosts.
      await ctx.dispatcher.abortAll();
    } catch (err) {
      console.warn('Aborting remote runs during shutdown failed:', err instanceof Error ? err.message : String(err));
    }
    await ctx.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
