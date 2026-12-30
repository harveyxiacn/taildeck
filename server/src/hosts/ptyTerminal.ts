import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WsSocket } from '../platform/wsTypes.js';
import { Client as SshClient, type ClientChannel } from 'ssh2';
import type { HostConfig } from '@taildeck/shared';
import { resolveSshConfig } from '../platform/sshConfig.js';
import { shQuote } from '../platform/env.js';

function loadKnownHostKeys(targetHost: string, targetAlias: string): Set<string> {
  const knownPath = path.join(os.homedir(), '.ssh', 'known_hosts');
  const keys = new Set<string>();
  if (!fs.existsSync(knownPath)) return keys;
  const targets = new Set([targetHost.toLowerCase(), targetAlias.toLowerCase()]);
  for (const raw of fs.readFileSync(knownPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('@')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const hosts = parts[0].split(',').map((h) => h.toLowerCase());
    if (hosts.some((h) => targets.has(h))) {
      keys.add(parts[2]);
    }
  }
  return keys;
}

export function attachSshTerminal(
  ws: WsSocket,
  host: HostConfig,
  options: {
    cwd?: string;
    mode?: 'shell' | 'rex' | 'claude' | 'codex';
    sessionLabel?: string;
    cols?: number;
    rows?: number;
  } = {}
): void {
  const resolved = resolveSshConfig(host.sshHost, host.user);
  const keyFile = resolved.identityFiles.find((f) => fs.existsSync(f));
  if (!keyFile) {
    ws.send(JSON.stringify({ type: 'error', message: `未在 ~/.ssh/config 中找到 ${host.sshHost} 对应的私钥文件` }));
    ws.close();
    return;
  }

  let privateKey: Buffer;
  try {
    privateKey = fs.readFileSync(keyFile);
  } catch (err) {
    ws.send(JSON.stringify({ type: 'error', message: `读取私钥失败: ${err instanceof Error ? err.message : String(err)}` }));
    ws.close();
    return;
  }

  const pinnedKeys = loadKnownHostKeys(resolved.host, host.sshHost);
  const conn = new SshClient();
  let stream: ClientChannel | null = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      stream?.end();
    } catch {
      // ignore
    }
    try {
      conn.end();
    } catch {
      // ignore
    }
  };

  conn.on('ready', () => {
    conn.shell(
      {
        term: 'xterm-256color',
        cols: options.cols || 110,
        rows: options.rows || 32,
      },
      (err, ch) => {
        if (err) {
          ws.send(JSON.stringify({ type: 'error', message: `打开 PTY 失败: ${err.message}` }));
          cleanup();
          ws.close();
          return;
        }
        stream = ch;
        ws.send(JSON.stringify({ type: 'ready', host: host.id, user: resolved.username }));

        // Optionally cd into synced workspace and launch requested mode
        const initCommands: string[] = [];
        if (options.cwd) {
          initCommands.push(`mkdir -p ${options.cwd} && cd ${options.cwd}`);
        }
        if (options.mode === 'claude') {
          initCommands.push('claude');
        } else if (options.mode === 'codex') {
          initCommands.push('codex');
        } else if (options.mode === 'rex' && host.rexEnabled) {
          const label = options.sessionLabel || 'taildeck';
          initCommands.push(`XDG_RUNTIME_DIR=/run/user/$(id -u) rex new ${shQuote(label)} 2>/dev/null || XDG_RUNTIME_DIR=/run/user/$(id -u) rex ls`);
        }
        if (initCommands.length > 0) {
          ch.write(`${initCommands.join(' && ')}\n`);
        }

        ch.on('data', (data: Buffer) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'data', data: data.toString('utf8') }));
          }
        });

        ch.stderr?.on('data', (data: Buffer) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'data', data: data.toString('utf8') }));
          }
        });

        ch.on('close', () => {
          cleanup();
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'exit' }));
            ws.close();
          }
        });
      }
    );
  });

  conn.on('error', (err) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'error', message: `SSH 连接错误: ${err.message}` }));
      ws.close();
    }
    cleanup();
  });

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString('utf8')) as { type: string; data?: string; cols?: number; rows?: number };
      if (msg.type === 'data' && typeof msg.data === 'string' && stream) {
        stream.write(msg.data);
      } else if (msg.type === 'resize' && stream && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
        stream.setWindow(Math.max(4, msg.rows), Math.max(20, msg.cols), 0, 0);
      }
    } catch {
      // ignore malformed client frame
    }
  });

  ws.on('close', cleanup);
  ws.on('error', cleanup);

  conn.connect({
    host: resolved.host,
    port: resolved.port,
    username: resolved.username,
    privateKey,
    readyTimeout: 15000,
    keepaliveInterval: 15000,
    hostVerifier: (key: Buffer) => {
      if (pinnedKeys.size === 0) return true;
      const b64 = key.toString('base64');
      return pinnedKeys.has(b64);
    },
  });
}
