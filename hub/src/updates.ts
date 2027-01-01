import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { OtaAssetInfo, OtaAssetPlatform, OtaCheckResult, OtaReleaseManifest } from '@taildeck/shared';
import type { HubConfigManager } from './config.js';

export const DEFAULT_HUB_OTA_GITHUB_REPO = 'harveyxiacn/taildeck';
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

function parseGitHubReleaseToManifest(release: Record<string, unknown>): OtaReleaseManifest {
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

function httpError(statusCode: number, text: string) {
  return Object.assign(new Error(text), { statusCode });
}

export function validateOtaAssetName(fileName: string): string {
  if (typeof fileName !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(fileName)
    || fileName.startsWith('.') || fileName.includes('..')) {
    throw httpError(400, '无效的更新文件名');
  }
  return fileName;
}

function assetUrl(name: string): string {
  return '/hub/api/updates/assets/' + encodeURIComponent(name);
}

function writeAtomic(file: string, data: Buffer | string) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export interface HubUpdateManagerOptions {
  configManager: HubConfigManager;
  releasesDir?: string;
  githubRepo?: string;
  fetchImpl?: typeof fetch;
}

export class HubUpdateManager {
  private readonly releasesDir: string;
  private readonly manifestPath: string;
  private readonly githubUrl: string;
  private readonly request: typeof fetch;
  private readonly upstreamAssets = new Map<string, OtaAssetInfo>();
  private cache?: { time: number; manifest?: OtaReleaseManifest; error?: string };

  constructor(options: HubUpdateManagerOptions) {
    this.releasesDir = path.resolve(options.releasesDir || process.env.TAILDECK_HUB_RELEASES_DIR ||
      path.join(os.homedir(), '.local', 'share', 'taildeck-hub', 'releases'));
    this.manifestPath = path.join(this.releasesDir, 'manifest.json');
    const repo = options.githubRepo || process.env.TAILDECK_OTA_GITHUB_REPO || DEFAULT_HUB_OTA_GITHUB_REPO;
    this.githubUrl = `https://api.github.com/repos/${repo}/releases/latest`;
    this.request = options.fetchImpl ?? fetch;
  }

  private localManifest(): OtaReleaseManifest | undefined {
    if (!fs.existsSync(this.manifestPath)) return;
    return parseManifest(JSON.parse(fs.readFileSync(this.manifestPath, 'utf8')), 'hub');
  }

  async getLatestCheck(opts?: {
    force?: boolean; currentVersion?: string; currentVersionCode?: number; defaultVersion?: string;
  }): Promise<OtaCheckResult> {
    const currentVersion = opts?.currentVersion || opts?.defaultVersion || '0.0.0';
    const currentVersionCode = opts?.currentVersionCode;
    if (opts?.force || !this.cache || Date.now() - this.cache.time >= CACHE_MS) {
      try {
        const manifest = await githubManifest(this.request, this.githubUrl, currentVersion);
        for (const asset of manifest.assets) validateOtaAssetName(asset.name);
        this.cache = { time: Date.now(), manifest };
      } catch (err) {
        this.cache = { time: Date.now(), error: message(err) };
      }
    }
    let manifest: OtaReleaseManifest | undefined;
    let error = this.cache.error;
    try {
      manifest = this.localManifest();
    } catch (err) {
      error = message(err);
    }
    const github = this.cache.manifest;
    this.upstreamAssets.clear();
    if (github && (!manifest || compareSemver(github.version, manifest.version) > 0)) {
      const assets = github.assets.map(asset => {
        this.upstreamAssets.set(asset.name, asset);
        return { ...asset, url: assetUrl(asset.name) };
      });
      manifest = { ...github, assets };
    }
    const latestVersion = manifest?.version ?? currentVersion;
    const latestVersionCode = manifest?.versionCode;
    return {
      currentVersion, currentVersionCode, latestVersion, latestVersionCode, manifest,
      checkedAt: new Date().toISOString(),
      sourceUrl: manifest?.source === 'hub' ? '/hub/api/updates/latest' : this.githubUrl,
      updateAvailable: compareSemver(latestVersion, currentVersion) > 0 ||
        (typeof latestVersionCode === 'number' && typeof currentVersionCode === 'number' && latestVersionCode > currentVersionCode),
      error: manifest ? undefined : error || '没有可用的更新清单',
    };
  }

  async publishLocalAsset(params: {
    fileName: string; buffer: Buffer; version: string; platform: OtaAssetPlatform;
    versionCode?: number; tag?: string; notes?: string;
  }): Promise<{ manifest: OtaReleaseManifest; asset: OtaAssetInfo }> {
    const name = validateOtaAssetName(params.fileName);
    if (name.toLowerCase() === 'manifest.json') throw httpError(400, '不能覆盖更新清单');
    const version = params.version?.trim();
    if (!version) throw httpError(400, '版本号不能为空');
    fs.mkdirSync(this.releasesDir, { recursive: true });
    const existing = this.localManifest();
    const previous = existing?.version === version ? existing : undefined;
    const asset: OtaAssetInfo = {
      name, url: assetUrl(name), size: params.buffer.length, platform: params.platform,
      sha256: crypto.createHash('sha256').update(params.buffer).digest('hex'), versionCode: params.versionCode,
    };
    const assets = (previous?.assets ?? []).filter(a => a.name !== name && a.platform !== asset.platform);
    assets.push(asset);
    const manifest: OtaReleaseManifest = {
      version, versionCode: params.versionCode ?? previous?.versionCode,
      tag: params.tag || previous?.tag || (version.startsWith('v') ? version : 'v' + version),
      notes: params.notes ?? previous?.notes ?? '', publishedAt: new Date().toISOString(), source: 'hub', assets,
    };
    writeAtomic(path.join(this.releasesDir, name), params.buffer);
    writeAtomic(this.manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    this.upstreamAssets.delete(name);
    return { manifest, asset };
  }

  private async download(asset: OtaAssetInfo, file: string): Promise<string> {
    fs.mkdirSync(this.releasesDir, { recursive: true });
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      const response = await this.request(asset.url, { signal: AbortSignal.timeout(600_000) });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const hash = crypto.createHash('sha256');
      const meter = new Transform({
        transform(chunk: Buffer, _, next) {
          hash.update(chunk);
          next(null, chunk);
        },
      });
      await pipeline(response.body, meter, fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
      const digest = hash.digest('hex');
      if (asset.sha256 && digest !== asset.sha256.toLowerCase()) throw new Error('更新文件 SHA-256 校验失败');
      if (this.upstreamAssets.get(asset.name) !== asset) throw new Error('更新清单已改变');
      fs.renameSync(temp, file);
      return digest;
    } catch (err) {
      throw httpError(502, message(err));
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  async openAssetStream(fileName: string): Promise<{
    stream: fs.ReadStream; size: number; sha256: string; contentType: string; fileName: string;
  }> {
    const name = validateOtaAssetName(fileName);
    const file = path.resolve(this.releasesDir, name);
    if (!file.startsWith(this.releasesDir + path.sep)) throw httpError(400, '无效的更新文件路径');
    const upstream = this.upstreamAssets.get(name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw httpError(404, '更新文件不存在');
    let sha256 = '';
    if (stat && !upstream) {
      const local = this.localManifest()?.assets.find(a => a.name === name);
      if (local?.size === stat.size && local.sha256) sha256 = local.sha256;
    }
    if (stat && !sha256) {
      const hash = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
      sha256 = hash.digest('hex');
    }
    if (upstream && (!stat || (upstream.sha256 && upstream.sha256.toLowerCase() !== sha256))) {
      sha256 = await this.download(upstream, file);
    }
    if (!fs.existsSync(file)) throw httpError(404, '更新文件不存在');
    const types: Record<string, string> = {
      '.apk': 'application/vnd.android.package-archive',
      '.zip': 'application/zip',
      '.dmg': 'application/x-apple-diskimage',
    };
    return {
      fileName: name, sha256, size: fs.statSync(file).size,
      contentType: types[path.extname(name).toLowerCase()] || 'application/octet-stream',
      stream: fs.createReadStream(file),
    };
  }
}
