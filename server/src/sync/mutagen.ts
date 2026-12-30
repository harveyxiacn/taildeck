import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HostConfig, SyncSessionInfo } from '@taildeck/shared';
import { buildRemoteDevPath, sanitizeSlug } from '@taildeck/shared';
import { checkDirectoryWritable, discoverBinaries, execBin, shQuote } from '../platform/env.js';

export const DEFAULT_IGNORES = [
  '.DS_Store',
  '._*',
  'Thumbs.db',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'target',
  '.cache',
  '.cache/shots',
  'shots',
  '.turbo',
  '.parcel-cache',
  '.vite',
  'coverage',
  '.nyc_output',
  'playwright-report',
  'test-results',
  '.pnpm-store',
  '*.tsbuildinfo',
  '.taildeck-images',
  '*.log',
  '*.mp4',
  '*.mov',
  '*.zip',
  '*.tar.gz',
  '*.sqlite-wal',
  '*.sqlite-shm',
  '*.db-wal',
  '*.db-shm',
];

export function loadProjectIgnores(localPath: string, extraIgnores: string[] = []): string[] {
  const patterns: string[] = [...DEFAULT_IGNORES];
  const ignoreFile = path.join(path.resolve(localPath), '.taildeckignore');
  if (fs.existsSync(ignoreFile)) {
    try {
      const lines = fs.readFileSync(ignoreFile, 'utf8').split(/\r?\n/);
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        patterns.push(line);
      }
    } catch {
      // Ignore unreadable .taildeckignore and keep defaults
    }
  }
  for (const raw of extraIgnores) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    patterns.push(line);
  }
  return Array.from(new Set(patterns));
}

export function computeIgnoresHash(ignores: string[]): string {
  const normalized = Array.from(new Set(ignores.map((s) => s.trim()).filter(Boolean))).sort().join('\n');
  return crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 10);
}

export function makeSyncSessionName(hostAlias: string, workstationId: string, dirSlug: string): string {
  return sanitizeSlug(`td-${hostAlias}-${workstationId}-${dirSlug}`).slice(0, 60);
}

export function parseMutagenListOutput(raw: string): SyncSessionInfo[] {
  const blocks = raw
    .split(/^-{10,}\s*$/m)
    .map((b) => b.trim())
    .filter((b) => b.includes('Identifier:'));

  const sessions: SyncSessionInfo[] = [];

  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    let name = '';
    let identifier = '';
    let status = 'Unknown';
    let paused = false;
    let withGit = false;
    let section: 'root' | 'labels' | 'alpha' | 'beta' | 'problems' = 'root';
    let localPath = '';
    let remotePath = '';
    let alphaConnected = false;
    let betaConnected = false;
    let alphaFiles = 0;
    let betaFiles = 0;
    let progressPct: number | undefined;
    let stagingFilesDone: number | undefined;
    let stagingFilesTotal: number | undefined;
    let stagingBytesDone: string | undefined;
    let stagingBytesTotal: string | undefined;
    let stagingProgressRaw: string | undefined;
    let currentFile: string | undefined;
    let conflicts = 0;
    const problems: string[] = [];
    const labels: Record<string, string> = {};

    const parseProgressLine = (trimmedLine: string): boolean => {
      if (trimmedLine.startsWith('Staging progress:')) {
        const rawProgress = trimmedLine.slice('Staging progress:'.length).trim();
        stagingProgressRaw = rawProgress;
        const filesMatch = rawProgress.match(/(\d+)\s*\/\s*(\d+)/);
        if (filesMatch) {
          stagingFilesDone = Number(filesMatch[1]);
          stagingFilesTotal = Number(filesMatch[2]);
        }
        const bytesMatch = rawProgress.match(/-\s*([0-9.]+\s*[KMGTP]?i?B)\s*\/\s*([0-9.]+\s*[KMGTP]?i?B)/i);
        if (bytesMatch) {
          stagingBytesDone = bytesMatch[1].trim();
          stagingBytesTotal = bytesMatch[2].trim();
        }
        const pctMatch = rawProgress.match(/(\d+(?:\.\d+)?)%/);
        if (pctMatch) {
          progressPct = Number(pctMatch[1]);
        }
        return true;
      }
      if (trimmedLine.startsWith('Current file:')) {
        currentFile = trimmedLine.slice('Current file:'.length).trim() || undefined;
        return true;
      }
      return false;
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (!line.startsWith('\t') && !line.startsWith(' ')) {
        if (parseProgressLine(trimmed)) {
          section = 'root';
          continue;
        }
        if (trimmed.startsWith('Name:')) {
          name = trimmed.slice('Name:'.length).trim();
          section = 'root';
        } else if (trimmed.startsWith('Identifier:')) {
          identifier = trimmed.slice('Identifier:'.length).trim();
          section = 'root';
        } else if (trimmed === 'Labels:') {
          section = 'labels';
        } else if (trimmed === 'Alpha:') {
          section = 'alpha';
        } else if (trimmed === 'Beta:') {
          section = 'beta';
        } else if (trimmed.startsWith('Status:')) {
          status = trimmed.slice('Status:'.length).trim();
          section = 'root';
        } else if (trimmed.startsWith('Paused:')) {
          paused = trimmed.slice('Paused:'.length).trim().toLowerCase() === 'yes';
          section = 'root';
        } else if (trimmed.startsWith('Conflicts:')) {
          const n = Number(trimmed.slice('Conflicts:'.length).trim());
          conflicts = Number.isFinite(n) ? n : 1;
          section = 'root';
        } else {
          section = 'root';
        }
        continue;
      }

      if (trimmed.startsWith('Ignore VCS mode:')) {
        withGit = trimmed.toLowerCase().includes('propagate');
        continue;
      }

      if (section !== 'labels' && section !== 'problems' && parseProgressLine(trimmed)) {
        continue;
      }

      if (section === 'labels') {
        const idx = trimmed.indexOf(':');
        if (idx > 0) {
          labels[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
        }
        continue;
      }

      if (trimmed === 'Transition problems:' || trimmed === 'Scan problems:') {
        section = 'problems';
        continue;
      }

      if (section === 'problems') {
        if (trimmed.startsWith('Status:') || trimmed === 'Alpha:' || trimmed === 'Beta:') {
          section = 'root';
        } else {
          problems.push(trimmed);
          continue;
        }
      }

      if (section === 'alpha') {
        if (trimmed.startsWith('URL:')) localPath = trimmed.slice('URL:'.length).trim();
        else if (trimmed.startsWith('Connected:')) alphaConnected = trimmed.slice('Connected:'.length).trim() === 'Yes';
        else if (/^\d+\s+file/.test(trimmed)) alphaFiles = parseInt(trimmed, 10) || 0;
      } else if (section === 'beta') {
        if (trimmed.startsWith('URL:')) remotePath = trimmed.slice('URL:'.length).trim();
        else if (trimmed.startsWith('Connected:')) betaConnected = trimmed.slice('Connected:'.length).trim() === 'Yes';
        else if (/^\d+\s+file/.test(trimmed)) betaFiles = parseInt(trimmed, 10) || 0;
      }
    }

    const hostFromUrl = remotePath.includes(':') ? remotePath.split(':')[0] : '';
    sessions.push({
      name: name || identifier,
      identifier,
      hostId: labels.host || hostFromUrl,
      localPath,
      remotePath,
      status,
      connected: alphaConnected && betaConnected,
      paused,
      conflicts,
      problems,
      withGit,
      alphaFiles,
      betaFiles,
      progressPct,
      stagingFilesDone,
      stagingFilesTotal,
      stagingBytesDone,
      stagingBytesTotal,
      stagingProgressRaw,
      currentFile,
      ignoresHash: labels.ig || undefined,
      worktreeSlug: labels.wt || undefined,
    });
  }

  return sessions;
}

export class MutagenManager {
  private cache: { sessions: SyncSessionInfo[]; expiresAt: number } | null = null;
  private inflightList: Promise<SyncSessionInfo[]> | null = null;

  invalidateCache(): void {
    this.cache = null;
  }

  private getMutagenBin(): string {
    const bin = discoverBinaries().mutagen;
    if (!bin) {
      throw new Error('未找到 mutagen 可执行文件，请将其安装到 PATH 或 ~/.local/bin');
    }
    return bin;
  }

  private getSshBin(): string {
    const bin = discoverBinaries().ssh;
    if (!bin) {
      throw new Error('未找到 ssh 可执行文件');
    }
    return bin;
  }

  async ensureDaemon(): Promise<void> {
    const mutagen = this.getMutagenBin();
    await execBin(mutagen, ['daemon', 'start'], { timeoutMs: 10000 });
  }

  async listSessions(force = false): Promise<SyncSessionInfo[]> {
    const now = Date.now();
    if (!force && this.cache && now < this.cache.expiresAt) {
      return this.cache.sessions;
    }
    if (!force && this.inflightList) {
      return this.inflightList;
    }

    const fetchPromise = (async () => {
      const bin = discoverBinaries().mutagen;
      if (!bin) return [];
      const res = await execBin(bin, ['sync', 'list', '-l'], { timeoutMs: 10000 });
      if (res.code !== 0) {
        if (res.stderr.includes('unable to connect to daemon')) {
          await execBin(bin, ['daemon', 'start'], { timeoutMs: 10000 });
          const retry = await execBin(bin, ['sync', 'list', '-l'], { timeoutMs: 10000 });
          if (retry.code !== 0) return [];
          return parseMutagenListOutput(retry.stdout);
        }
        return [];
      }
      return parseMutagenListOutput(res.stdout);
    })();

    this.inflightList = fetchPromise;
    try {
      const sessions = await fetchPromise;
      this.cache = { sessions, expiresAt: Date.now() + 3000 };
      return sessions;
    } finally {
      this.inflightList = null;
    }
  }

  async startSync(input: {
    host: HostConfig;
    workstationId: string;
    localPath: string;
    projectSlug: string;
    worktreeSlug?: string;
    withGit?: boolean;
    extraIgnores?: string[];
    forceRecreate?: boolean;
    initialSyncTimeoutMs?: number;
    flushTimeoutMs?: number;
    onProgress?: (session: SyncSessionInfo, allSessions: SyncSessionInfo[]) => void;
    isAborted?: () => boolean;
  }): Promise<SyncSessionInfo> {
    const resolvedLocal = path.resolve(input.localPath);
    const writeCheck = checkDirectoryWritable(resolvedLocal);
    if (!writeCheck.writable) {
      throw new Error(
        `本地目录不可写（无法接收 VPS 回传修改）：${resolvedLocal}（${writeCheck.error || '只读文件系统'}）。请先将项目放到可写分区（例如 ~/Projects 或本地磁盘）。`
      );
    }

    const dirSlug = input.worktreeSlug
      ? sanitizeSlug(`${input.projectSlug}--${input.worktreeSlug}`)
      : sanitizeSlug(input.projectSlug);
    const sessionName = makeSyncSessionName(input.host.alias, input.workstationId, dirSlug);
    const remoteDir = buildRemoteDevPath(input.host.remoteDevRoot, input.workstationId, dirSlug);
    const remoteParent = path.posix.dirname(remoteDir);
    const ignores = loadProjectIgnores(resolvedLocal, input.extraIgnores);
    const ignoresHash = computeIgnoresHash(ignores);

    const existing = (await this.listSessions(true)).find(
      (s) => s.name === sessionName || (path.resolve(s.localPath) === resolvedLocal && s.hostId === input.host.id)
    );
    const stale =
      Boolean(existing) &&
      (Boolean(input.forceRecreate) ||
        existing!.ignoresHash !== ignoresHash ||
        existing!.withGit !== Boolean(input.withGit) ||
        !existing!.remotePath.endsWith(`:${remoteDir}`));
    if (existing && stale) {
      await this.stopSync(existing.name, { cleanRemote: false });
    } else if (existing) {
      if (existing.paused) {
        await this.resumeSync(existing.name);
      }
      const refreshed = (await this.listSessions(true)).find((s) => s.identifier === existing.identifier) || existing;
      if (refreshed.status === 'Watching for changes') {
        await this.flushSync(refreshed.name, { timeoutMs: input.flushTimeoutMs ?? 120_000 });
        const updated = (await this.listSessions(true)).find((s) => s.identifier === refreshed.identifier);
        return updated || refreshed;
      }
      return this.waitForInitialSync(refreshed.name, {
        timeoutMs: input.initialSyncTimeoutMs ?? 600_000,
        onProgress: input.onProgress,
        isAborted: input.isAborted,
      });
    }

    await this.ensureDaemon();

    const ssh = this.getSshBin();
    const quotedRemoteParent = remoteParent.startsWith('~/')
      ? `"$HOME/${remoteParent.slice(2).replace(/(["\\$`])/g, '\\$1')}"`
      : shQuote(remoteParent);
    const mkRes = await execBin(
      ssh,
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', input.host.sshHost, `mkdir -p ${quotedRemoteParent}`],
      { timeoutMs: 15000 }
    );
    if (mkRes.code !== 0) {
      throw new Error(`无法在 ${input.host.sshHost} 创建目录 ${remoteParent}: ${mkRes.stderr || mkRes.stdout}`);
    }

    const mutagen = this.getMutagenBin();
    const args: string[] = [
      'sync',
      'create',
      '--no-global-configuration',
      '--name',
      sessionName,
      '--mode',
      'two-way-safe',
      '--compression',
      'zstandard',
      '--permissions-mode',
      'portable',
      '--symlink-mode',
      process.platform === 'win32' ? 'ignore' : 'posix-raw',
      '--label',
      'managed=taildeck',
      '--label',
      `host=${input.host.id}`,
      '--label',
      `ws=${sanitizeSlug(input.workstationId)}`,
      '--label',
      `proj=${sanitizeSlug(input.projectSlug)}`,
      '--label',
      `ig=${ignoresHash}`,
    ];

    if (input.worktreeSlug) {
      args.push('--label', `wt=${sanitizeSlug(input.worktreeSlug)}`);
    }

    if (input.withGit) {
      args.push('--no-ignore-vcs');
    } else {
      args.push('--ignore-vcs');
    }

    for (const pattern of ignores) {
      args.push('--ignore', pattern);
    }

    args.push(resolvedLocal, `${input.host.sshHost}:${remoteDir}`);

    const createRes = await execBin(mutagen, args, { timeoutMs: 60000 });
    if (createRes.code !== 0) {
      throw new Error(`Mutagen 创建同步失败: ${createRes.stderr || createRes.stdout}`);
    }

    this.invalidateCache();
    return this.waitForInitialSync(sessionName, {
      timeoutMs: input.initialSyncTimeoutMs ?? 600_000,
      onProgress: input.onProgress,
      isAborted: input.isAborted,
    });
  }

  async waitForInitialSync(
    name: string,
    options: {
      timeoutMs?: number;
      pollIntervalMs?: number;
      onProgress?: (session: SyncSessionInfo, allSessions: SyncSessionInfo[]) => void;
      isAborted?: () => boolean;
    } = {}
  ): Promise<SyncSessionInfo> {
    const timeoutMs = options.timeoutMs ?? 600_000;
    const pollIntervalMs = options.pollIntervalMs ?? 1500;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      if (options.isAborted?.()) {
        throw new Error('同步已取消');
      }
      const sessions = await this.listSessions(true);
      const current = sessions.find((s) => s.name === name || s.identifier === name);
      if (current) {
        options.onProgress?.(current, sessions);
        if (current.status === 'Watching for changes') {
          return current;
        }
        if (/halted|error/i.test(current.status)) {
          const detail = current.problems.length > 0 ? `: ${current.problems.join('; ')}` : '';
          throw new Error(`Mutagen 同步异常 (${current.status})${detail}`);
        }
      }
      if (Date.now() >= deadline) {
        const lastInfo = current?.stagingProgressRaw || current?.status || 'unknown';
        throw new Error(
          `Mutagen 首次同步在 ${Math.round(timeoutMs / 1000)}s 内未完成（当前状态：${lastInfo}），后台仍在继续同步，请稍后重试或配置 .taildeckignore 排除大文件。`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  async flushSync(name?: string, options: { timeoutMs?: number } = {}): Promise<void> {
    const mutagen = this.getMutagenBin();
    const args = name ? ['sync', 'flush', name] : ['sync', 'flush', '--all'];
    const timeoutMs = options.timeoutMs ?? 120_000;
    const res = await execBin(mutagen, args, { timeoutMs });
    this.invalidateCache();
    if (res.code !== 0) {
      throw new Error(`Mutagen flush 失败: ${res.stderr || res.stdout}`);
    }
  }

  async pauseSync(name: string): Promise<void> {
    const mutagen = this.getMutagenBin();
    const res = await execBin(mutagen, ['sync', 'pause', name], { timeoutMs: 15000 });
    this.invalidateCache();
    if (res.code !== 0) {
      throw new Error(`Mutagen pause 失败: ${res.stderr || res.stdout}`);
    }
  }

  async resumeSync(name: string): Promise<void> {
    const mutagen = this.getMutagenBin();
    const res = await execBin(mutagen, ['sync', 'resume', name], { timeoutMs: 15000 });
    this.invalidateCache();
    if (res.code !== 0) {
      throw new Error(`Mutagen resume 失败: ${res.stderr || res.stdout}`);
    }
  }

  async stopSync(name: string, options: { cleanRemote?: boolean; hosts?: HostConfig[] } = {}): Promise<{ cleanedPath?: string }> {
    const sessions = await this.listSessions(true);
    const target = sessions.find((s) => s.name === name || s.identifier === name);
    const mutagen = this.getMutagenBin();
    const termRes = await execBin(mutagen, ['sync', 'terminate', name], { timeoutMs: 20000 });
    this.invalidateCache();
    if (termRes.code !== 0 && !termRes.stderr.includes('unable to locate')) {
      throw new Error(`Mutagen terminate 失败: ${termRes.stderr || termRes.stdout}`);
    }

    if (options.cleanRemote && target?.remotePath) {
      const colonIdx = target.remotePath.indexOf(':');
      if (colonIdx > 0) {
        const sshHost = target.remotePath.slice(0, colonIdx);
        const remotePath = target.remotePath.slice(colonIdx + 1);
        const match = remotePath.match(/^~\/dev-tmp\/([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)$/);
        if (match) {
          const ssh = this.getSshBin();
          const safeRemote = `~/dev-tmp/${match[1]}/${match[2]}`;
          const rmRes = await execBin(
            ssh,
            ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', sshHost, `rm -rf ${safeRemote}`],
            { timeoutMs: 15000 }
          );
          if (rmRes.code !== 0) {
            throw new Error(`远端清理失败 (${sshHost}:${safeRemote}): ${rmRes.stderr || rmRes.stdout}`);
          }
          return { cleanedPath: `${sshHost}:${safeRemote}` };
        }
        // Fallback: allow custom remoteDevRoot if host config matches cleanly
        const hostCfg = options.hosts?.find((h) => h.id === target.hostId || h.sshHost === sshHost);
        if (hostCfg && remotePath.startsWith(`${hostCfg.remoteDevRoot}/`)) {
          const rel = remotePath.slice(hostCfg.remoteDevRoot.length + 1);
          if (/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(rel)) {
            const ssh = this.getSshBin();
            const cmd = `rm -rf ${hostCfg.remoteDevRoot}/${shQuote(rel).slice(1, -1)}`;
            await execBin(ssh, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', sshHost, cmd], { timeoutMs: 15000 });
            return { cleanedPath: `${sshHost}:${remotePath}` };
          }
        }
      }
    }

    return {};
  }
}
