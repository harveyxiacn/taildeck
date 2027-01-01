import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { OtaApplyStatus, OtaAssetInfo, OtaAssetPlatform, OtaCheckResult, OtaReleaseManifest } from '@taildeck/shared';
import type { ConfigManager } from '../platform/config.js';
import { execBin, getAppDataDir } from '../platform/env.js';

export const DEFAULT_OTA_GITHUB_REPO = 'harveyxiacn/taildeck';
const CACHE_MS = 5 * 60_000;

export function compareSemver(a: string, b: string): number {
  function parse(value: string) {
    const [core, pre] = value.trim().replace(/^v/i, '').split('+')[0].split(/-(.*)/);
    return { parts: core.split('.').map(Number), pre: pre?.split('.') };
  }
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (left.parts[i] || 0) - (right.parts[i] || 0);
    if (diff) return Math.sign(diff);
  }
  if (!left.pre || !right.pre) return Number(!left.pre) - Number(!right.pre);
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === y) continue;
    const numericX = /^\d+$/.test(x);
    const numericY = /^\d+$/.test(y);
    if (numericX && numericY) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (numericX !== numericY) return numericX ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(left.pre.length - right.pre.length);
}

function inferPlatform(name: string): OtaAssetPlatform | undefined {
  const lower = name.toLowerCase();
  if (/\.(json|txt|sha\d+|sig|asc|blockmap|ya?ml)$/.test(lower)) return;
  if (lower.endsWith('.apk')) return 'android-apk';
  if (lower.includes('web-bundle') && lower.endsWith('.zip')) return 'web-bundle';
  if (/\.dmg$|\.app\.tar\.gz$|macos|darwin/.test(lower)) return 'macos';
  if (/\.exe$|\.msi$|win/.test(lower)) return 'windows';
  if (/\.appimage$|\.deb$|linux/.test(lower)) return 'linux';
}

function githubAssets(release: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(release.assets) ? release.assets.filter(a => a && typeof a.name === 'string') : [];
}

export function parseGitHubReleaseToManifest(release: Record<string, unknown>): OtaReleaseManifest {
  const tag = String(release.tag_name || '').trim();
  if (!tag) throw new Error('GitHub 发布缺少版本标签');
  const notes = String(release.body || '');
  const code = notes.match(/\b(?:android)?versionCode\s*:\s*(\d+)/i);
  const versionCode = code ? Number(code[1]) : undefined;
  const assets: OtaAssetInfo[] = [];
  for (const asset of githubAssets(release)) {
    const name = String(asset.name);
    const platform = inferPlatform(name);
    if (!platform || !asset.browser_download_url) continue;
    assets.push({
      name, platform, url: String(asset.browser_download_url), size: Number(asset.size) || 0,
      sha256: String(asset.digest || '').match(/^sha256:(.+)$/i)?.[1] || '',
      versionCode: platform === 'android-apk' ? versionCode : undefined,
    });
  }
  return {
    tag, version: tag.replace(/^v/i, ''), versionCode, notes, assets,
    publishedAt: String(release.published_at || ''), source: 'github',
  };
}

function parseManifest(data: Record<string, unknown>, source: OtaReleaseManifest['source']): OtaReleaseManifest {
  const manifest = (data.manifest ?? data) as OtaReleaseManifest;
  if (typeof manifest.version !== 'string' || !manifest.version.trim() || !Array.isArray(manifest.assets)
    || manifest.assets.some(a => !a || typeof a.name !== 'string' || typeof a.url !== 'string')) {
    throw new Error('无效的更新清单');
  }
  return { ...manifest, source };
}

async function fetchJson(request: typeof fetch, url: string, headers?: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await request(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json() as Record<string, unknown>;
}

async function githubManifest(request: typeof fetch, url: string, version: string): Promise<OtaReleaseManifest> {
  const release = await fetchJson(request, url, {
    Accept: 'application/vnd.github+json', 'User-Agent': `TailDeck/${version}`,
  });
  const file = githubAssets(release).find(a => a.name === 'manifest.json');
  if (file?.browser_download_url) {
    try {
      return parseManifest(await fetchJson(request, String(file.browser_download_url)), 'github');
    } catch {
      // GitHub's release metadata can still describe the downloadable assets.
    }
  }
  return parseGitHubReleaseToManifest(release);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyFileSha256(filePath: string, expectedSha256: string): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) return false;
  const actual = await computeFileSha256(filePath);
  return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expectedSha256, 'hex'));
}

export interface WorkstationUpdaterOptions {
  configManager: ConfigManager;
  repoRoot: string;
  currentVersion: string;
  getActiveTaskCount?: () => number;
  backupFilePath?: string;
  fetchImpl?: typeof fetch;
  execCommand?: typeof execBin;
}

interface Backup {
  commit: string;
  branch?: string;
  fromVersion: string;
}

function httpError(statusCode: number, text: string) {
  return Object.assign(new Error(text), { statusCode });
}

export class WorkstationUpdater {
  private readonly options: WorkstationUpdaterOptions;
  private readonly backupFilePath: string;
  private cache?: { key: string; result: OtaCheckResult };
  private status: OtaApplyStatus;
  private busy = false;

  constructor(options: WorkstationUpdaterOptions) {
    this.options = options;
    this.backupFilePath = options.backupFilePath ?? path.join(getAppDataDir(), 'ota-backup.json');
    this.status = { state: 'idle', fromVersion: options.currentVersion, logs: [] };
  }

  private canSelfUpdate(): boolean {
    return fs.existsSync(path.join(this.options.repoRoot, '.git'));
  }

  private readBackup(): Backup | undefined {
    try {
      const backup = JSON.parse(fs.readFileSync(this.backupFilePath, 'utf8')) as Backup;
      if (typeof backup.commit === 'string' && backup.commit && !backup.commit.startsWith('-')
        && (!backup.branch || !backup.branch.startsWith('-'))) return backup;
    } catch {
      // No usable backup yet.
    }
  }

  async checkForUpdate(opts?: { force?: boolean; currentVersion?: string; currentVersionCode?: number }): Promise<OtaCheckResult> {
    const { ota, hub } = this.options.configManager.get();
    const currentVersion = opts?.currentVersion || this.options.currentVersion;
    const currentVersionCode = opts?.currentVersionCode;
    const key = JSON.stringify([ota, hub?.url, hub?.secret, currentVersion, currentVersionCode]);
    const backup = this.readBackup();
    const capabilities = {
      canSelfUpdate: this.canSelfUpdate(), rollbackAvailable: !!backup, rollbackRef: backup?.commit,
    };
    if (!opts?.force && this.cache?.key === key && Date.now() - Date.parse(this.cache.result.checkedAt) < CACHE_MS) {
      return { ...structuredClone(this.cache.result), ...capabilities };
    }

    const request = this.options.fetchImpl ?? fetch;
    const sources: { url: string; load: () => Promise<OtaReleaseManifest> }[] = [];
    const custom = ota?.customManifestUrl?.trim();
    if (custom) sources.push({ url: custom, load: async () => parseManifest(await fetchJson(request, custom), 'custom') });
    if (hub?.url && hub.secret) {
      const base = hub.url.replace(/\/+$/, '');
      const url = `${base}/hub/api/updates/latest?currentVersion=${encodeURIComponent(currentVersion)}`;
      sources.push({ url, load: async () => {
        const data = await fetchJson(request, url, { Authorization: `Bearer ${hub.secret}` });
        const manifest = parseManifest(data, 'hub');
        manifest.assets = manifest.assets.map((a) => {
          if (a.url.startsWith('/hub/api/updates/assets/')) {
            return { ...a, url: '/api/updates/assets/' + a.url.slice('/hub/api/updates/assets/'.length) };
          }
          return a.url.startsWith('/') ? { ...a, url: base + a.url } : a;
        });
        return manifest;
      } });
    }
    const repo = ota?.githubRepo || DEFAULT_OTA_GITHUB_REPO;
    const url = `https://api.github.com/repos/${repo}/releases/latest`;
    sources.push({ url, load: () => githubManifest(request, url, currentVersion) });

    const result: OtaCheckResult = {
      currentVersion, currentVersionCode, latestVersion: currentVersion, updateAvailable: false,
      checkedAt: new Date().toISOString(), sourceUrl: url, ...capabilities,
    };
    const errors: string[] = [];
    for (const source of sources) {
      try {
        const manifest = await source.load();
        result.sourceUrl = source.url;
        result.manifest = manifest;
        result.latestVersion = manifest.version;
        result.latestVersionCode = manifest.versionCode;
        result.updateAvailable = compareSemver(manifest.version, currentVersion) > 0 ||
          (typeof manifest.versionCode === 'number' && typeof currentVersionCode === 'number' && manifest.versionCode > currentVersionCode);
        break;
      } catch (err) {
        errors.push(message(err));
      }
    }
    if (!result.manifest) result.error = errors.join(' / ');
    this.cache = { key, result: structuredClone(result) };
    return result;
  }

  getStatus(): OtaApplyStatus {
    return structuredClone(this.status);
  }

  async fetchHubAsset(fileName: string): Promise<Response> {
    if (typeof fileName !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(fileName)
      || fileName.startsWith('.') || fileName.includes('..')) {
      throw httpError(400, '无效的更新文件名');
    }
    const { hub } = this.options.configManager.get();
    if (!hub?.url || !hub.secret) {
      throw httpError(404, '未配置已连接的 TailDeck Hub');
    }
    const base = hub.url.replace(/\/+$/, '');
    const request = this.options.fetchImpl ?? fetch;
    const res = await request(`${base}/hub/api/updates/assets/${encodeURIComponent(fileName)}`, {
      headers: { Authorization: `Bearer ${hub.secret}` },
      signal: AbortSignal.timeout(300_000),
    });
    if (!res.ok) {
      throw httpError(res.status === 404 ? 404 : 502, `Hub 分发节点返回 HTTP ${res.status}`);
    }
    return res;
  }

  private transition(state: OtaApplyStatus['state'], error?: string) {
    const updatedAt = new Date().toISOString();
    const finished = ['done', 'failed', 'rolled_back'].includes(state);
    Object.assign(this.status, { state, updatedAt, error, finishedAt: finished ? updatedAt : undefined });
    if (error) this.status.logs.push(error);
    if (finished) this.busy = false;
  }

  private async run(bin: string, ...args: string[]): Promise<string> {
    this.status.logs.push([bin, ...args].join(' '));
    const execute = this.options.execCommand ?? execBin;
    const result = await execute(bin, args, { cwd: this.options.repoRoot });
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    if (output) this.status.logs.push(output.slice(-4096));
    if (result.code !== 0) throw new Error(output.slice(-2048) || `${bin} 执行失败 (${result.code})`);
    return result.stdout.trim();
  }

  private begin() {
    if (this.busy) throw httpError(409, '正在升级或回滚');
    this.busy = true;
    const startedAt = new Date().toISOString();
    this.status = { state: 'checking', fromVersion: this.options.currentVersion, startedAt, updatedAt: startedAt, logs: [] };
  }

  async applyUpdate(opts?: { targetTag?: string; force?: boolean }): Promise<OtaApplyStatus> {
    this.begin();
    try {
      if (!opts?.force && (this.options.getActiveTaskCount?.() ?? 0) > 0) throw httpError(409, '仍有任务运行中');
      if (!this.canSelfUpdate()) throw httpError(400, '当前目录不是 Git 仓库');
      const dirty = await this.run('git', 'status', '--porcelain');
      if (dirty && !opts?.force) throw httpError(409, '工作区有未提交的更改');
      let tag = opts?.targetTag;
      if (tag === undefined) {
        const check = await this.checkForUpdate({ force: true });
        if (!check.manifest) throw httpError(502, check.error || '无法获取更新清单');
        tag = check.manifest.tag;
      }
      if (typeof tag !== 'string' || !/^[A-Za-z0-9._/-]{1,80}$/.test(tag) || tag.startsWith('-')) {
        throw httpError(400, '无效的版本标签');
      }
      const commit = await this.run('git', 'rev-parse', 'HEAD');
      const branch = await this.run('git', 'rev-parse', '--abbrev-ref', 'HEAD');
      const backup: Backup = { commit, branch: branch === 'HEAD' ? undefined : branch, fromVersion: this.options.currentVersion };
      fs.mkdirSync(path.dirname(this.backupFilePath), { recursive: true });
      const temp = this.backupFilePath + '.' + crypto.randomUUID() + '.tmp';
      try {
        fs.writeFileSync(temp, JSON.stringify(backup, null, 2), { mode: 0o600 });
        fs.renameSync(temp, this.backupFilePath);
      } finally {
        fs.rmSync(temp, { force: true });
      }
      this.status.backupRef = commit;
      this.status.targetVersion = tag.replace(/^v/i, '');
      this.transition('backing_up');
      setImmediate(() => void this.upgrade(tag, backup));
      return this.getStatus();
    } catch (err) {
      this.transition('failed', message(err));
      throw err;
    }
  }

  private async upgrade(tag: string, backup: Backup) {
    try {
      this.transition('updating');
      await this.run('git', 'fetch', '--tags', 'origin');
      await this.run('git', 'checkout', '--detach', tag);
      const changed = await this.run('git', 'diff', '--name-only', backup.commit, 'HEAD', '--', 'package-lock.json');
      if (changed) {
        try {
          await this.run('npm', 'ci', '--no-audit', '--no-fund');
        } catch {
          await this.run('npm', 'install', '--no-audit', '--no-fund');
        }
      }
      this.transition('building');
      await this.run('npm', 'run', 'build');
      await this.restart();
      this.transition('done');
    } catch (err) {
      await this.restore(backup, message(err));
    }
  }

  async rollbackToBackup(): Promise<OtaApplyStatus> {
    if (this.busy) throw httpError(409, '正在升级或回滚');
    const backup = this.readBackup();
    if (!backup) throw httpError(404, '没有可用的回滚备份');
    this.begin();
    this.status.backupRef = backup.commit;
    this.status.targetVersion = backup.fromVersion;
    this.transition('updating');
    setImmediate(() => void this.restore(backup));
    return this.getStatus();
  }

  private async restore(backup: Backup, failure?: string) {
    try {
      this.transition('updating');
      await this.run('git', 'checkout', backup.branch || backup.commit);
      this.transition('building');
      await this.run('npm', 'run', 'build');
      if (failure === undefined) await this.restart();
      this.transition('rolled_back', failure);
    } catch (err) {
      this.transition('failed', [failure, message(err)].filter(Boolean).join(' / '));
    }
  }

  private async restart() {
    this.transition('restarting');
    const script = process.platform === 'darwin'
      ? 'launchctl kickstart -k gui/$(id -u)/dev.taildeck.agent'
      : 'systemctl --user restart taildeck.service || systemctl restart taildeck.service';
    if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('该平台不支持自动重启');
    await new Promise<void>((resolve, reject) => {
      const child = spawn('sh', ['-c', 'sleep 1.5 && (' + script + ')'], { detached: true, stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  }
}
