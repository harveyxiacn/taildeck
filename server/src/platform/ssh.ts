import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execBin, type ExecResult } from './env.js';

export type SshMode = 'control' | 'bulk' | 'stream';

export interface BuildSshArgsOptions {
  mode?: SshMode;
  connectTimeoutSec?: number;
  extraArgs?: string[];
}

export interface ExecSshControlOptions {
  connectTimeoutSec?: number;
  extraArgs?: string[];
  timeoutMs?: number;
  input?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

const CONTROL_PERSIST = '10m';
const SERVER_ALIVE_INTERVAL_SEC = 30;
const MAX_CONTROL_PATH_LENGTH = 100;

/**
 * Returns the short directory used for SSH ControlPath sockets.
 * Returns null on Windows, when muxing is explicitly disabled, or when the
 * resulting ControlPath would exceed OpenSSH's 100-byte Unix socket limit.
 */
export function getSshControlDir(): string | null {
  if (process.platform === 'win32') return null;
  if (process.env.TAILDECK_DISABLE_SSH_MUX === '1') return null;

  const home = os.homedir();
  const dir =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Caches', 'TailDeck', 'ssh')
      : path.join(home, '.cache', 'taildeck', 'ssh');

  // %C expands to a 40-char connection hash; validate before creating anything.
  if (path.join(dir, 'a'.repeat(40)).length > MAX_CONTROL_PATH_LENGTH) {
    return null;
  }

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best-effort permission tightening on filesystems without POSIX modes.
    }
    return dir;
  } catch {
    return null;
  }
}

export function resolveSshControlPath(): string | null {
  const dir = getSshControlDir();
  return dir ? path.join(dir, '%C') : null;
}

export function buildSshArgs(
  host: string,
  remoteCmd: string,
  options: BuildSshArgsOptions = {}
): string[] {
  const mode = options.mode || 'control';
  const timeout = Math.max(1, Math.round(options.connectTimeoutSec ?? 12));
  const args: string[] = ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${timeout}`];

  if (mode === 'control') {
    args.push('-o', `ServerAliveInterval=${SERVER_ALIVE_INTERVAL_SEC}`);
    const controlPath = resolveSshControlPath();
    if (controlPath) {
      args.push(
        '-o',
        'ControlMaster=auto',
        '-o',
        `ControlPersist=${CONTROL_PERSIST}`,
        '-o',
        `ControlPath=${controlPath}`
      );
    }
  } else if (mode === 'bulk') {
    args.push('-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'Compression=no');
  } else {
    args.push('-o', 'ControlMaster=no', '-o', 'ControlPath=none');
  }

  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  args.push(host, remoteCmd);
  return args;
}

/** Ask a running ControlMaster to exit and remove its socket. Best-effort. */
export async function closeSshControlMaster(
  sshBin: string,
  host: string,
  extraArgs: string[] = []
): Promise<void> {
  const controlPath = resolveSshControlPath();
  if (!controlPath) return;
  try {
    await execBin(
      sshBin,
      ['-O', 'exit', ...extraArgs, '-o', `ControlPath=${controlPath}`, host],
      { timeoutMs: 5000 }
    );
  } catch {
    // Socket may already be gone; ignore.
  }
}

/**
 * Execute a short control-plane SSH command using the shared ControlMaster.
 * If the attempt fails with exit 255 or a timeout (suggesting a wedged control
 * connection), tear down the control socket and retry once over a fresh
 * non-multiplexed stream connection.
 */
export async function execSshControl(
  sshBin: string,
  host: string,
  remoteCmd: string,
  opts: ExecSshControlOptions = {}
): Promise<ExecResult> {
  const common = {
    connectTimeoutSec: opts.connectTimeoutSec,
    extraArgs: opts.extraArgs,
  };
  const execOpts = {
    timeoutMs: opts.timeoutMs,
    input: opts.input,
    cwd: opts.cwd,
    env: opts.env,
  };

  const first = await execBin(
    sshBin,
    buildSshArgs(host, remoteCmd, { ...common, mode: 'control' }),
    execOpts
  );
  if (first.code !== 255 && first.code !== 124) {
    return first;
  }

  await closeSshControlMaster(sshBin, host, opts.extraArgs || []);
  return execBin(sshBin, buildSshArgs(host, remoteCmd, { ...common, mode: 'stream' }), execOpts);
}
