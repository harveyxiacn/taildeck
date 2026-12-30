import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { PlatformInfo } from '@taildeck/shared';
import { sanitizeSlug } from '@taildeck/shared';

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function getAppConfigDir(): string {
  if (process.env.TAILDECK_CONFIG_DIR) {
    return path.resolve(process.env.TAILDECK_CONFIG_DIR);
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'taildeck');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'taildeck');
}

export function getAppDataDir(): string {
  if (process.env.TAILDECK_DATA_DIR) {
    return path.resolve(process.env.TAILDECK_DATA_DIR);
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'taildeck');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'taildeck');
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findBinary(name: string, extraCandidates: string[] = []): string | null {
  const isWin = process.platform === 'win32';
  const names = isWin && !name.toLowerCase().endsWith('.exe') ? [`${name}.exe`, `${name}.cmd`, name] : [name];

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  const standardDirs = isWin
    ? [
        path.join(home, '.local', 'bin'),
        path.join(home, 'scoop', 'shims'),
        'C:\\Windows\\System32\\OpenSSH',
        'C:\\Program Files\\Tailscale',
        'C:\\Program Files\\Git\\cmd',
      ]
    : [
        path.join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
      ];

  for (const exact of extraCandidates) {
    if (isExecutableFile(exact)) return exact;
  }

  for (const dir of [...standardDirs, ...pathDirs]) {
    for (const n of names) {
      const candidate = path.join(dir, n);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  return null;
}

export function discoverBinaries(): PlatformInfo['binaries'] {
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';
  const sshOverride = process.env.TAILDECK_SSH_BIN;
  return {
    git: findBinary('git'),
    ssh:
      sshOverride && isExecutableFile(sshOverride)
        ? sshOverride
        : findBinary('ssh', isWin ? ['C:\\Windows\\System32\\OpenSSH\\ssh.exe'] : ['/usr/bin/ssh']),
    mutagen: findBinary('mutagen'),
    tailscale: findBinary(
      'tailscale',
      isMac
        ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale']
        : isWin
          ? ['C:\\Program Files\\Tailscale\\tailscale.exe']
          : ['/usr/bin/tailscale']
    ),
    rex: findBinary(
      'rex',
      isMac ? ['/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex'] : []
    ),
    claude: findBinary('claude'),
  };
}

export function detectLocalClaudeModel(): string | null {
  try {
    const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
    if (!fs.existsSync(settingsPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { env?: Record<string, string> };
    return parsed.env?.ANTHROPIC_MODEL || null;
  } catch {
    return null;
  }
}

export async function pickNativeFolder(promptTitle = '选择本地项目目录'): Promise<string | null> {
  if (process.platform === 'darwin') {
    const esc = promptTitle.replace(/"/g, '\\"');
    const res = await execBin(
      'osascript',
      ['-e', `POSIX path of (choose folder with prompt "${esc}")`],
      { timeoutMs: 120000 }
    );
    if (res.code === 0 && res.stdout.trim()) {
      return res.stdout.trim().replace(/\/+$/, '') || '/';
    }
    return null;
  }

  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      `$d.Description = '${promptTitle.replace(/'/g, "''")}'`,
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
    ].join('; ');
    const res = await execBin('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { timeoutMs: 120000 });
    return res.code === 0 && res.stdout.trim() ? res.stdout.trim() : null;
  }

  const zenity = findBinary('zenity');
  if (zenity) {
    const res = await execBin(zenity, ['--file-selection', '--directory', `--title=${promptTitle}`], { timeoutMs: 120000 });
    return res.code === 0 && res.stdout.trim() ? res.stdout.trim() : null;
  }
  const kdialog = findBinary('kdialog');
  if (kdialog) {
    const res = await execBin(kdialog, ['--getexistingdirectory', os.homedir(), '--title', promptTitle], { timeoutMs: 120000 });
    return res.code === 0 && res.stdout.trim() ? res.stdout.trim() : null;
  }
  return null;
}

export function detectTailscaleIpv4(): string | null {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const parts = entry.address.split('.').map(Number);
      // Tailscale uses CGNAT 100.64.0.0/10 (100.64.x.x - 100.127.x.x)
      if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
        return entry.address;
      }
    }
  }
  return null;
}

export function checkDirectoryWritable(dirPath: string): { writable: boolean; error?: string } {
  const probe = path.join(dirPath, `.taildeck-probe-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, 'ok', { flag: 'wx' });
    fs.unlinkSync(probe);
    return { writable: true };
  } catch (err) {
    try {
      if (fs.existsSync(probe)) fs.unlinkSync(probe);
    } catch {
      // ignore cleanup failure
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { writable: false, error: msg };
  }
}

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function execBin(
  bin: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    input?: string;
  } = {}
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let killedByTimeout = false;

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            killedByTimeout = true;
            child.kill('SIGTERM');
          }, options.timeoutMs)
        : null;

    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (killedByTimeout) {
        resolve({
          code: 124,
          stdout,
          stderr: `${stderr}\nCommand timed out after ${options.timeoutMs}ms`.trim(),
        });
        return;
      }
      resolve({ code, stdout, stderr });
    });

    if (options.input !== undefined) {
      child.stdin.write(options.input);
    }
    child.stdin.end();
  });
}

export interface StreamProcessOptions {
  filePath?: string;
  input?: Buffer | Uint8Array | string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Hard limit for the entire process lifetime. */
  timeoutMs?: number;
  /** Kills the process when no I/O progress happens for this long. */
  idleTimeoutMs?: number;
  /** Maximum bytes retained from the tail of stderr (default 16 KiB). */
  maxStderrBytes?: number;
  signal?: AbortSignal;
}

export interface StreamProcessResult extends ExecResult {
  timedOut: boolean;
  idleTimedOut: boolean;
  aborted: boolean;
  bytesWritten: number;
}

const DEFAULT_MAX_STDERR_BYTES = 16 * 1024;

/**
 * Spawn a process and stream a file or Buffer into its stdin with backpressure,
 * bounded stderr tail capture, total timeout, idle-progress timeout and abort.
 * Designed for raw binary SSH pipe uploads.
 */
export function streamFileToProcess(
  bin: string,
  args: string[],
  options: StreamProcessOptions = {}
): Promise<StreamProcessResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      code: 130,
      stdout: '',
      stderr: 'Aborted',
      timedOut: false,
      idleTimedOut: false,
      aborted: true,
      bytesWritten: 0,
    });
  }

  return new Promise((resolve, reject) => {
    const maxStderrBytes = Math.max(1, options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES);
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let bytesWritten = 0;
    let settled = false;
    let timedOut = false;
    let idleTimedOut = false;
    let aborted = false;

    let totalTimer: NodeJS.Timeout | null = null;
    let idleTimer: NodeJS.Timeout | null = null;
    let source: Readable | null = null;
    let sourceError: Error | null = null;

    const appendStderr = (chunk: Buffer) => {
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
      while (stderrBytes > maxStderrBytes && stderrChunks.length > 0) {
        const first = stderrChunks[0];
        const excess = stderrBytes - maxStderrBytes;
        if (first.length <= excess) {
          stderrChunks.shift();
          stderrBytes -= first.length;
        } else {
          stderrChunks[0] = first.subarray(excess);
          stderrBytes -= excess;
        }
      }
    };

    const getStderr = () => Buffer.concat(stderrChunks).toString('utf8');

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const hardKill = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 2000);
      hardKill.unref?.();
    };

    const clearTimers = () => {
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      killChild();
    };

    const cleanup = () => {
      clearTimers();
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
      if (source && !source.destroyed) {
        source.destroy();
      }
    };

    const touchProgress = () => {
      if (!options.idleTimeoutMs || options.idleTimeoutMs <= 0 || idleTimedOut || timedOut) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled || timedOut || aborted) return;
        idleTimedOut = true;
        timedOut = true;
        killChild();
      }, options.idleTimeoutMs);
    };

    if (options.timeoutMs && options.timeoutMs > 0) {
      totalTimer = setTimeout(() => {
        if (settled || aborted) return;
        timedOut = true;
        killChild();
      }, options.timeoutMs);
    }
    touchProgress();

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
      touchProgress();
    });
    child.stderr.on('data', (d: Buffer) => {
      appendStderr(d);
      touchProgress();
    });
    // Swallow EPIPE when the remote side closes early; the exit code reports the failure.
    child.stdin.on('error', () => {
      // ignore
    });
    child.stdin.on('drain', () => {
      touchProgress();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (sourceError) {
        reject(sourceError);
        return;
      }
      const finalCode = aborted ? 130 : timedOut ? 124 : code;
      let stderr = getStderr();
      if (idleTimedOut) {
        stderr = `${stderr}\nCommand idle timed out after ${options.idleTimeoutMs}ms without progress`.trim();
      } else if (timedOut) {
        stderr = `${stderr}\nCommand timed out after ${options.timeoutMs}ms`.trim();
      }
      resolve({
        code: finalCode,
        stdout,
        stderr,
        timedOut,
        idleTimedOut,
        aborted,
        bytesWritten,
      });
    });

    if (options.filePath) {
      source = fs.createReadStream(options.filePath);
    } else if (options.input !== undefined) {
      const buf = Buffer.isBuffer(options.input)
        ? options.input
        : typeof options.input === 'string'
          ? Buffer.from(options.input)
          : Buffer.from(options.input);
      source = Readable.from([buf]);
    }

    if (source) {
      source.on('data', (chunk: Buffer | string) => {
        bytesWritten += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        touchProgress();
      });
      source.on('error', (err: Error) => {
        sourceError = err;
        killChild();
      });
      source.pipe(child.stdin);
    } else {
      child.stdin.end();
    }
  });
}

export function getDefaultWorkstationId(): string {
  const host = os.hostname().replace(/\.local$/i, '');
  return sanitizeSlug(host || process.platform);
}

export function buildPlatformInfo(configPath: string, dbPath: string, workstationId: string): PlatformInfo {
  const binaries = discoverBinaries();
  return {
    os: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    workstationId,
    tailscaleIp: detectTailscaleIpv4(),
    nodeVersion: process.version,
    configPath,
    dbPath,
    localClaudeAvailable: Boolean(binaries.claude),
    localClaudeModel: binaries.claude ? detectLocalClaudeModel() : null,
    binaries,
  };
}

export function sendOsNotification(title: string, body: string): void {
  const safeTitle = title.slice(0, 120);
  const safeBody = body.slice(0, 240);
  try {
    if (process.platform === 'darwin') {
      const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const script = `display notification "${esc(safeBody)}" with title "${esc(safeTitle)}"`;
      spawn('osascript', ['-e', script], { stdio: 'ignore', detached: true }).unref();
    } else if (process.platform === 'linux') {
      const notifySend = findBinary('notify-send');
      if (notifySend) {
        spawn(notifySend, [safeTitle, safeBody], { stdio: 'ignore', detached: true }).unref();
      }
    } else if (process.platform === 'win32') {
      const ps = `Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(4000, @'\n${safeTitle}\n'@, @'\n${safeBody}\n'@, 'Info'); Start-Sleep -Seconds 5; $n.Dispose()`;
      spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      }).unref();
    }
  } catch {
    // Notifications are strictly best-effort.
  }
}
