import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import type { LocalRunInfo } from '@taildeck/shared';

interface ActiveLocalRun {
  info: LocalRunInfo;
  child: ChildProcess;
  output: string;
}

export class LocalRunner {
  private readonly runs = new Map<string, ActiveLocalRun>();

  list(projectId?: string): Array<LocalRunInfo & { output: string }> {
    return Array.from(this.runs.values())
      .filter((r) => !projectId || r.info.projectId === projectId)
      .map((r) => ({ ...r.info, output: r.output }));
  }

  start(
    projectId: string,
    cwd: string,
    command: string,
    callbacks: {
      onOutput: (runId: string, stream: 'stdout' | 'stderr', chunk: string) => void;
      onExit: (runId: string, exitCode: number | null) => void;
    }
  ): LocalRunInfo {
    const id = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const isWin = process.platform === 'win32';
    const shell = isWin ? 'powershell.exe' : process.env.SHELL || '/bin/sh';
    const shellArgs = isWin ? ['-NoProfile', '-Command', command] : ['-lc', command];

    const child = spawn(shell, shellArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const info: LocalRunInfo = {
      id,
      projectId,
      cwd,
      command,
      status: 'running',
      startedAt: new Date().toISOString(),
    };

    const record: ActiveLocalRun = { info, child, output: '' };
    this.runs.set(id, record);

    const append = (stream: 'stdout' | 'stderr', buf: Buffer) => {
      const text = buf.toString('utf8');
      record.output = (record.output + text).slice(-60_000);
      callbacks.onOutput(id, stream, text);
    };

    child.stdout?.on('data', (b: Buffer) => append('stdout', b));
    child.stderr?.on('data', (b: Buffer) => append('stderr', b));

    child.on('close', (code) => {
      record.info.status = 'exited';
      record.info.exitCode = code;
      callbacks.onExit(id, code);
    });

    child.on('error', (err) => {
      append('stderr', Buffer.from(`\nProcess error: ${err.message}\n`));
      record.info.status = 'exited';
      record.info.exitCode = 1;
      callbacks.onExit(id, 1);
    });

    return info;
  }

  stop(runId: string): boolean {
    const active = this.runs.get(runId);
    if (!active) return false;
    if (active.info.status === 'running') {
      active.child.kill('SIGTERM');
    }
    return true;
  }
}
