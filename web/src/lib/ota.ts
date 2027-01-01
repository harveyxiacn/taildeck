import { isCapacitorNative } from '../api';

export interface NativeAppInfo {
  versionName: string;
  versionCode: number;
  packageName: string;
  activeWebBundleVersion?: string | null;
  canInstallPackages?: boolean;
}

export interface NativeOtaProgressEvent {
  phase: 'apk' | 'web-bundle';
  loaded: number;
  total: number;
  percent: number;
}

interface TailDeckOtaNativePlugin {
  getAppInfo: () => Promise<NativeAppInfo>;
  downloadAndInstallApk: (opts: { url: string; sha256: string; token?: string }) => Promise<{ started: boolean; needsPermission?: boolean }>;
  applyWebBundle: (opts: { url: string; sha256: string; version: string; token?: string }) => Promise<{ applied: boolean; version: string }>;
  notifyAppReady: () => Promise<{ ok: boolean }>;
  rollbackWebBundle: () => Promise<{ ok: boolean }>;
  addListener?: (
    eventName: 'otaDownloadProgress',
    cb: (ev: NativeOtaProgressEvent) => void
  ) => Promise<{ remove: () => void }> | { remove: () => void };
}

function getNativeOtaPlugin(): TailDeckOtaNativePlugin | null {
  if (!isCapacitorNative()) return null;
  const cap = (window as unknown as { Capacitor?: { Plugins?: Record<string, unknown> } }).Capacitor;
  const plugin = cap?.Plugins?.TailDeckOta as TailDeckOtaNativePlugin | undefined;
  return plugin || null;
}

export function hasNativeAndroidOta(): boolean {
  return Boolean(getNativeOtaPlugin());
}

export async function getNativeAppInfo(): Promise<NativeAppInfo | null> {
  const plugin = getNativeOtaPlugin();
  if (!plugin) return null;
  try {
    return await plugin.getAppInfo();
  } catch {
    return null;
  }
}

export async function notifyNativeOtaReady(): Promise<void> {
  const plugin = getNativeOtaPlugin();
  if (!plugin) return;
  try {
    await plugin.notifyAppReady();
  } catch {
    // ignore if running bundled web without pending OTA
  }
}

export async function downloadAndInstallAndroidApk(opts: {
  url: string;
  sha256: string;
  token?: string;
  onProgress?: (ev: NativeOtaProgressEvent) => void;
}): Promise<{ started: boolean; needsPermission?: boolean }> {
  const plugin = getNativeOtaPlugin();
  if (!plugin) {
    throw new Error('当前环境不是原生 Android APK，请直接下载 APK 安装');
  }
  let handle: { remove: () => void } | null = null;
  if (opts.onProgress && plugin.addListener) {
    const res = plugin.addListener('otaDownloadProgress', opts.onProgress);
    handle = res instanceof Promise ? await res : res;
  }
  try {
    return await plugin.downloadAndInstallApk({
      url: opts.url,
      sha256: opts.sha256,
      token: opts.token,
    });
  } finally {
    handle?.remove();
  }
}

export async function applyAndroidWebBundle(opts: {
  url: string;
  sha256: string;
  version: string;
  token?: string;
  onProgress?: (ev: NativeOtaProgressEvent) => void;
}): Promise<{ applied: boolean; version: string }> {
  const plugin = getNativeOtaPlugin();
  if (!plugin) {
    throw new Error('当前环境不支持原生 Web Bundle 热更新');
  }
  let handle: { remove: () => void } | null = null;
  if (opts.onProgress && plugin.addListener) {
    const res = plugin.addListener('otaDownloadProgress', opts.onProgress);
    handle = res instanceof Promise ? await res : res;
  }
  try {
    return await plugin.applyWebBundle({
      url: opts.url,
      sha256: opts.sha256,
      version: opts.version,
      token: opts.token,
    });
  } finally {
    handle?.remove();
  }
}

export async function rollbackAndroidWebBundle(): Promise<void> {
  const plugin = getNativeOtaPlugin();
  if (!plugin) return;
  await plugin.rollbackWebBundle();
}

export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split(/[-+]/)[0].split('.').map((n) => Number(n) || 0);
  const pb = b.replace(/^v/i, '').split(/[-+]/)[0].split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}
