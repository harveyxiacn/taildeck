#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HubConfigManager } from './config.js';
import { readPublicKeyText } from './discovery.js';
import { createTailDeckHubServer } from './server.js';

function ensureHubSshKey(configManager: HubConfigManager): string | undefined {
  const existing = configManager.get().defaultSshKeyPath;
  if (existing && fs.existsSync(existing)) return existing;
  const sshDir = path.join(os.homedir(), '.ssh');
  const keyPath = path.join(sshDir, 'taildeck_hub_ed25519');
  if (!fs.existsSync(keyPath)) {
    try {
      fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
      execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'taildeck-hub', '-f', keyPath], {
        stdio: 'ignore',
      });
    } catch {
      return undefined;
    }
  }
  configManager.setDefaultSshKeyPath(keyPath);
  return keyPath;
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'start';

  if (cmd === 'info') {
    const cm = new HubConfigManager();
    const keyPath = ensureHubSshKey(cm);
    const cfg = cm.get();
    console.log('');
    console.log('TailDeck Hub Info');
    console.log(`  Public URL   : ${cfg.publicUrl}`);
    console.log(`  Listen       : http://${cfg.host}:${cfg.port}`);
    console.log(`  Admin Secret : ${cfg.adminSecret}`);
    console.log(`  Config File  : ${cm.getPath()}`);
    const pub = readPublicKeyText(keyPath);
    if (pub) {
      console.log(`  SSH PubKey   : ${pub}`);
    }
    console.log('');
    return;
  }

  if (cmd === 'pair') {
    const cm = new HubConfigManager();
    const cfg = cm.get();
    const res = await fetch(`http://${cfg.host}:${cfg.port}/hub/api/auth/pairing-code`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.adminSecret}`,
      },
    });
    if (!res.ok) {
      console.error(`Failed to generate pairing code (HTTP ${res.status}). Is taildeck-hub running?`);
      process.exit(1);
    }
    const data = (await res.json()) as { code: string; expiresAt: string; hubUrl: string; pairUri: string };
    console.log('');
    console.log('TailDeck Mobile Pairing Code (valid 10 min, single-use):');
    console.log(`  Hub URL  : ${data.hubUrl}`);
    console.log(`  Code     : ${data.code}`);
    console.log(`  Pair URI : ${data.pairUri}`);
    console.log(`  Expires  : ${data.expiresAt}`);
    console.log('');
    return;
  }

  if (cmd !== 'start') {
    console.log('Usage:\n  taildeck-hub start\n  taildeck-hub info\n  taildeck-hub pair');
    return;
  }

  const ctx = await createTailDeckHubServer();
  const keyPath = ensureHubSshKey(ctx.configManager);
  const cfg = ctx.configManager.get();
  const host = process.env.TAILDECK_HUB_HOST || cfg.host || '127.0.0.1';
  const port = Number(process.env.TAILDECK_HUB_PORT || cfg.port || 4395);

  await ctx.app.listen({ host, port });

  console.log('');
  console.log(`TailDeck Hub listening on http://${host}:${port}`);
  console.log(`  Public URL   : ${cfg.publicUrl}`);
  console.log(`  Admin Secret : ${cfg.adminSecret}`);
  console.log(`  Config File  : ${ctx.configManager.getPath()}`);
  const pub = readPublicKeyText(keyPath);
  if (pub) {
    console.log(`  SSH PubKey   : ${pub}`);
  }
  console.log('');

  const shutdown = async () => {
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
