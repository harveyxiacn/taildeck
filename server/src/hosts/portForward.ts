import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import type { HostConfig, PortForwardInfo } from '@taildeck/shared';
import { discoverBinaries } from '../platform/env.js';

interface ActiveForward {
  info: PortForwardInfo;
  child: ChildProcess;
}

export function extractListeningPorts(text: string): number[] {
  const found = new Set<number>();
  const regex = /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d{2,5})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const port = Number(m[1]);
    if (port >= 80 && port <= 65535 && port !== 4390 && port !== 22) {
      found.add(port);
    }
  }
  return Array.from(found);
}

export class PortForwardManager {
  private readonly forwards = new Map<string, ActiveForward>();

  list(): PortForwardInfo[] {
    return Array.from(this.forwards.values()).map((f) => f.info);
  }

  start(
    host: HostConfig,
    remotePort: number,
    localPort?: number,
    onChange?: (list: PortForwardInfo[]) => void
  ): PortForwardInfo {
    const ssh = discoverBinaries().ssh;
    if (!ssh) throw new Error('未找到本机 ssh 可执行文件');
    const rPort = Math.trunc(remotePort);
    const lPort = Math.trunc(localPort || remotePort);
    if (rPort < 1 || rPort > 65535 || lPort < 1 || lPort > 65535) {
      throw new Error('端口号必须在 1-65535 之间');
    }

    // Reuse existing identical forward if already active
    for (const existing of this.forwards.values()) {
      if (
        existing.info.hostId === host.id &&
        existing.info.remotePort === rPort &&
        existing.info.localPort === lPort &&
        existing.info.status === 'running'
      ) {
        return existing.info;
      }
    }

    const id = `pf_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const child = spawn(
      ssh,
      [
        '-N',
        '-o',
        'BatchMode=yes',
        '-o',
        'ExitOnForwardFailure=yes',
        '-o',
        'ServerAliveInterval=15',
        '-L',
        `127.0.0.1:${lPort}:127.0.0.1:${rPort}`,
        host.sshHost,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
    );

    const info: PortForwardInfo = {
      id,
      hostId: host.id,
      localPort: lPort,
      remoteHost: '127.0.0.1',
      remotePort: rPort,
      status: 'running',
      url: `http://127.0.0.1:${lPort}`,
      startedAt: new Date().toISOString(),
    };

    const entry: ActiveForward = { info, child };
    this.forwards.set(id, entry);

    let errText = '';
    child.stderr?.on('data', (b: Buffer) => {
      errText += b.toString('utf8');
    });

    child.on('close', (code) => {
      entry.info.status = code === 0 ? 'stopped' : 'error';
      if (errText.trim()) entry.info.error = errText.trim().slice(0, 300);
      onChange?.(this.list());
    });

    onChange?.(this.list());
    return info;
  }

  stop(id: string, onChange?: (list: PortForwardInfo[]) => void): boolean {
    const entry = this.forwards.get(id);
    if (!entry) return false;
    entry.child.kill('SIGTERM');
    this.forwards.delete(id);
    onChange?.(this.list());
    return true;
  }

  stopAll(): void {
    for (const entry of this.forwards.values()) {
      try {
        entry.child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.forwards.clear();
  }
}
