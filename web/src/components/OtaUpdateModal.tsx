import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Laptop,
  Loader2,
  Package,
  RefreshCw,
  RotateCcw,
  Smartphone,
  X,
} from 'lucide-react';
import type {
  OtaApplyState,
  OtaApplyStatus,
  OtaAssetInfo,
  OtaAssetPlatform,
  OtaCheckResult,
  OtaConfig,
  OtaReleaseManifest,
} from '@taildeck/shared';
import { createOtaClient, getConnectionProfile, UnauthorizedError } from '../api';
import type { OtaClient } from '../api';
import {
  applyAndroidWebBundle,
  downloadAndInstallAndroidApk,
  getNativeAppInfo,
  hasNativeAndroidOta,
  rollbackAndroidWebBundle,
} from '../lib/ota';
import type { NativeAppInfo, NativeOtaProgressEvent } from '../lib/ota';

export interface OtaUpdateModalProps {
  open: boolean;
  onClose: () => void;
  scope: 'workstation' | 'hub';
  currentVersion: string;
  otaConfig?: OtaConfig;
  onOtaConfigUpdated?: (next: OtaConfig) => void;
  onToast?: (msg: string, level?: 'info' | 'success' | 'warn' | 'error') => void;
}

/* -------------------------------------------------------------- constants */

type ToastLevel = 'info' | 'success' | 'warn' | 'error';
type NativeOpKind = 'apk' | 'web-bundle' | 'restore';

interface NativeOp {
  kind: NativeOpKind;
  assetUrl?: string;
  progress: NativeOtaProgressEvent | null;
}

const POLL_MS = 1200;
const DEFAULT_REPO = 'harveyxiacn/taildeck';

const BUSY_STATES: ReadonlySet<OtaApplyState> = new Set<OtaApplyState>([
  'checking',
  'backing_up',
  'updating',
  'building',
  'restarting',
]);

const STATE_META: Record<OtaApplyState, { text: string; className: string }> = {
  idle: { text: '空闲', className: 'border-slate-700 bg-slate-800 text-slate-400' },
  checking: { text: '检查环境', className: 'border-sky-500/40 bg-sky-500/15 text-sky-300' },
  backing_up: { text: '备份当前版本', className: 'border-sky-500/40 bg-sky-500/15 text-sky-300' },
  updating: { text: '拉取更新', className: 'border-sky-500/40 bg-sky-500/15 text-sky-300' },
  building: { text: '安装依赖并构建', className: 'border-sky-500/40 bg-sky-500/15 text-sky-300' },
  restarting: { text: '重启服务', className: 'border-sky-500/40 bg-sky-500/15 text-sky-300' },
  done: { text: '升级完成', className: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' },
  rolled_back: { text: '已回滚', className: 'border-amber-500/40 bg-amber-500/15 text-amber-300' },
  failed: { text: '失败', className: 'border-rose-500/40 bg-rose-500/15 text-rose-300' },
};

const SOURCE_LABELS: Record<OtaReleaseManifest['source'], string> = {
  hub: 'Hub 加速节点',
  github: 'GitHub Releases',
  custom: '自定义清单',
};

const PLATFORM_LABELS: Record<OtaAssetPlatform, string> = {
  'android-apk': 'Android APK',
  'web-bundle': '前端热更新包',
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
};

const CARD = 'rounded-xl border border-slate-800 bg-[#111827] p-3.5';
const FOCUS_RING = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-500';
const PRIMARY_BUTTON = `inline-flex min-h-10 items-center justify-center gap-1.5 rounded bg-sky-600 px-3.5 text-xs font-medium text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-40 lg:min-h-8 ${FOCUS_RING}`;
const SECONDARY_BUTTON = `inline-flex min-h-10 items-center justify-center gap-1.5 rounded border border-slate-700 bg-slate-800 px-3 text-xs text-slate-200 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40 lg:min-h-8 ${FOCUS_RING}`;
const ICON_BUTTON = `inline-flex h-9 w-9 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-700/70 hover:text-slate-100 disabled:opacity-40 lg:h-7 lg:w-7 ${FOCUS_RING}`;
// 16px on touch layouts keeps iOS Safari from zooming when an input is focused.
const TEXT_INPUT =
  'h-10 w-full rounded border border-slate-700 bg-slate-950 px-2.5 font-mono text-base text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none lg:h-8 lg:text-xs';

/* ---------------------------------------------------------------- helpers */

function isBusyState(state: OtaApplyState | undefined): boolean {
  return state !== undefined && BUSY_STATES.has(state);
}

function versionLabel(version: string): string {
  return `v${version.replace(/^v/i, '')}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exp;
  return `${exp === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[exp]}`;
}

function formatDate(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('zh-CN', { hour12: false });
}

function errorText(err: unknown): string {
  if (err instanceof UnauthorizedError) return '登录凭证无效或已过期，请重新登录';
  const raw = err instanceof Error ? err.message : String(err);
  if (err instanceof TypeError && /fetch|network|load failed/i.test(raw)) {
    return '无法连接到 TailDeck 服务，请检查网络或 Tailscale 连接';
  }
  return raw || '未知错误';
}

function serverBaseUrl(): string {
  return getConnectionProfile()?.baseUrl || window.location.href;
}

/** The native downloader needs an absolute URL, so relative paths resolve against the connected server. */
function assetDownloadUrl(client: OtaClient, asset: OtaAssetInfo): string {
  const resolved = client.resolveAssetDownloadUrl(asset.url);
  try {
    return new URL(resolved, serverBaseUrl()).href;
  } catch {
    return resolved;
  }
}

/** The access token may only go to our own server, never to GitHub or a third-party manifest host. */
function assetAuthToken(client: OtaClient, asset: OtaAssetInfo): string | undefined {
  try {
    const base = new URL(serverBaseUrl());
    if (new URL(asset.url, base).origin !== base.origin) return undefined;
  } catch {
    return undefined;
  }
  return client.getAuthToken() || undefined;
}

function normalizeRepo(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
}

function isHttpUrl(raw: string): boolean {
  try {
    return /^https?:$/.test(new URL(raw).protocol);
  } catch {
    return false;
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  // navigator.clipboard is missing on plain-http Tailscale addresses.
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

/* ------------------------------------------------------- presentational UI */

function Pill({ className, children }: { className: string; children: React.ReactNode }) {
  return (
    <span
      className={`inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium ${className}`}
    >
      {children}
    </span>
  );
}

function Banner({ tone, children }: { tone: 'amber' | 'rose'; children: React.ReactNode }) {
  const color =
    tone === 'rose'
      ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
      : 'border-amber-500/40 bg-amber-500/10 text-amber-300';
  return (
    <div role="alert" className={`flex items-start gap-2 rounded-lg border p-2.5 leading-relaxed ${color}`}>
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div className="min-w-0 flex-1 break-words">{children}</div>
    </div>
  );
}

function DownloadProgress({ label, progress }: { label: string; progress: NativeOtaProgressEvent | null }) {
  const loaded = progress?.loaded ?? 0;
  const total = progress?.total ?? 0;
  const known = total > 0;
  const percent = known ? Math.min(100, Math.max(0, Math.round(progress?.percent ?? 0))) : 0;
  return (
    <div className="mt-3">
      <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-slate-300">
        <span>{known && percent >= 100 ? '下载完成，正在校验...' : label}</span>
        <span className="font-mono tabular-nums">
          {known
            ? `${percent}% · ${formatBytes(loaded)} / ${formatBytes(total)}`
            : progress
              ? formatBytes(loaded)
              : '准备中'}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={known ? percent : undefined}
        className="h-1.5 overflow-hidden rounded-full bg-slate-800"
      >
        <div
          className={`h-full rounded-full bg-sky-400 ${known ? '' : 'animate-pulse opacity-60'}`}
          style={{ width: `${known ? percent : 100}%` }}
        />
      </div>
    </div>
  );
}

interface AssetCardProps {
  asset: OtaAssetInfo;
  onCopyHash: (sha256: string) => Promise<boolean>;
  children?: React.ReactNode;
}

function AssetCard({ asset, onCopyHash, children }: AssetCardProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const Icon = asset.platform === 'android-apk' ? Smartphone : asset.platform === 'web-bundle' ? Package : Laptop;
  return (
    <div className="rounded-lg border border-slate-800 bg-[#0b101b] p-3">
      <div className="flex items-start gap-2.5">
        <Icon className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="font-medium text-slate-100">{PLATFORM_LABELS[asset.platform]}</span>
            <span className="font-mono text-[11px] tabular-nums text-slate-400">
              {formatBytes(asset.size)}
              {asset.versionCode !== undefined && ` · Build ${asset.versionCode}`}
            </span>
          </div>
          <div className="mt-0.5 break-all font-mono text-[11px] text-slate-300">{asset.name}</div>
          {asset.sha256 ? (
            <button
              type="button"
              title={asset.sha256}
              aria-label={`复制 ${asset.name} 的 SHA-256`}
              onClick={() => void onCopyHash(asset.sha256).then(setCopied)}
              className={`mt-1 inline-flex min-h-8 items-center gap-1.5 rounded font-mono text-[11px] text-slate-400 hover:text-slate-200 lg:min-h-5 ${FOCUS_RING}`}
            >
              SHA-256 {asset.sha256.slice(0, 12)}…{asset.sha256.slice(-6)}
              {copied ? <Check className="h-3 w-3 text-emerald-300" /> : <Copy className="h-3 w-3" />}
            </button>
          ) : (
            <div className="mt-1 text-[11px] text-amber-300">发布清单未提供 SHA-256</div>
          )}
        </div>
      </div>
      {children}
    </div>
  );
}

/* --------------------------------------------------------- settings panel */

interface OtaSettingsPanelProps {
  client: OtaClient;
  otaConfig?: OtaConfig;
  onSaved: (next: OtaConfig) => void;
  onError: (msg: string) => void;
}

function OtaSettingsPanel({ client, otaConfig, onSaved, onError }: OtaSettingsPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [autoCheck, setAutoCheck] = useState(otaConfig?.autoCheck !== false);
  const [repo, setRepo] = useState(otaConfig?.githubRepo ?? '');
  const [manifestUrl, setManifestUrl] = useState(otaConfig?.customManifestUrl ?? '');
  const [saving, setSaving] = useState(false);

  const cleanRepo = normalizeRepo(repo);
  const cleanUrl = manifestUrl.trim();
  const repoError = cleanRepo && !/^[\w.-]+\/[\w.-]+$/.test(cleanRepo) ? '格式应为 owner/repo' : null;
  const urlError = cleanUrl && !isHttpUrl(cleanUrl) ? '请输入完整的 http(s) 地址' : null;

  const save = async () => {
    if (!client.updateSettings) return;
    const next: OtaConfig = {
      ...otaConfig,
      autoCheck,
      githubRepo: cleanRepo || undefined,
      customManifestUrl: cleanUrl || undefined,
    };
    setSaving(true);
    try {
      await client.updateSettings(next);
      setRepo(cleanRepo);
      setManifestUrl(cleanUrl);
      onSaved(next);
    } catch (err) {
      onError(`保存升级设置失败：${errorText(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="rounded-xl border border-slate-800 bg-[#111827]">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className={`flex min-h-11 w-full items-center gap-2 rounded-xl px-3.5 text-left font-semibold text-slate-100 ${FOCUS_RING}`}
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        )}
        升级源与自托管设置
      </button>
      {expanded && (
        <form
          className="space-y-3.5 border-t border-slate-800 p-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!saving && !repoError && !urlError) void save();
          }}
        >
          <label className="flex min-h-8 cursor-pointer items-center gap-2 text-slate-300">
            <input
              type="checkbox"
              checked={autoCheck}
              onChange={(e) => setAutoCheck(e.target.checked)}
              className="h-4 w-4 accent-sky-500"
            />
            启动时自动检查更新
          </label>
          <label className="block">
            <span className="mb-1 block text-slate-300">GitHub 仓库</span>
            <input
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              placeholder={DEFAULT_REPO}
              aria-invalid={Boolean(repoError)}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className={TEXT_INPUT}
            />
            <span className={`mt-1 block text-[11px] ${repoError ? 'text-rose-300' : 'text-slate-400'}`}>
              {repoError ?? '可以指向你自己的 fork，留空则使用官方仓库。'}
            </span>
          </label>
          <label className="block">
            <span className="mb-1 block text-slate-300">自定义清单地址（可选）</span>
            <input
              value={manifestUrl}
              onChange={(e) => setManifestUrl(e.target.value)}
              placeholder="https://example.com/taildeck/manifest.json"
              inputMode="url"
              aria-invalid={Boolean(urlError)}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className={TEXT_INPUT}
            />
            <span className={`mt-1 block text-[11px] ${urlError ? 'text-rose-300' : 'text-slate-400'}`}>
              {urlError ?? '自托管发布时填写 manifest.json 的地址。请只使用你信任的来源。'}
            </span>
          </label>
          <div className="flex justify-end">
            <button type="submit" disabled={saving || Boolean(repoError) || Boolean(urlError)} className={PRIMARY_BUTTON}>
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {saving ? '保存中...' : '保存设置'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

/* ------------------------------------------------------------- main modal */

export function OtaUpdateModal(props: OtaUpdateModalProps) {
  const { open, onClose, scope, currentVersion, otaConfig, onOtaConfigUpdated, onToast } = props;
  const client = useMemo(() => (open ? createOtaClient(scope) : null), [open, scope]);
  const isNative = hasNativeAndroidOta();

  const [nativeInfo, setNativeInfo] = useState<NativeAppInfo | null>(null);
  const [checkResult, setCheckResult] = useState<OtaCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  const [applyStatus, setApplyStatus] = useState<OtaApplyStatus | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pollLost, setPollLost] = useState(false);
  const [forceApply, setForceApply] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState(false);

  const [nativeOp, setNativeOp] = useState<NativeOp | null>(null);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [needsPermission, setNeedsPermission] = useState(false);
  const [bundleChanged, setBundleChanged] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [notice, setNotice] = useState<{ msg: string; level: ToastLevel } | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLPreElement>(null);
  const logPinned = useRef(true);
  const checkSeq = useRef(0);
  const statusRef = useRef<OtaApplyStatus | null>(null);
  const currentVersionRef = useRef(currentVersion);
  currentVersionRef.current = currentVersion;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const notify = useCallback((msg: string, level: ToastLevel = 'info') => {
    if (onToastRef.current) onToastRef.current(msg, level);
    else setNotice({ msg, level });
  }, []);

  /* --------------------------------------------------------------- check */

  const runCheck = useCallback(async (target: OtaClient, force: boolean, info: NativeAppInfo | null) => {
    checkSeq.current += 1;
    const seq = checkSeq.current;
    setChecking(true);
    setCheckError(null);
    try {
      const result = await target.check({
        force,
        currentVersion: info?.versionName || currentVersionRef.current,
        currentVersionCode: info?.versionCode,
      });
      if (seq === checkSeq.current) setCheckResult(result);
    } catch (err) {
      if (seq === checkSeq.current) setCheckError(errorText(err));
    } finally {
      if (seq === checkSeq.current) setChecking(false);
    }
  }, []);

  /* -------------------------------------------------- workstation upgrade */

  const ingestStatus = useCallback(
    (next: OtaApplyStatus, justRequested = false) => {
      const wasBusy = justRequested || isBusyState(statusRef.current?.state);
      statusRef.current = next;
      setApplyStatus(next);
      if (!wasBusy || isBusyState(next.state)) return;
      if (next.state === 'done') {
        notify(`工作站已升级${next.targetVersion ? `到 ${versionLabel(next.targetVersion)}` : ''}，请刷新页面`, 'success');
      } else if (next.state === 'rolled_back') {
        notify(
          next.error ? '升级失败，已自动恢复到之前的版本，请刷新页面' : '工作站已回滚到之前的版本，请刷新页面',
          'warn'
        );
      } else if (next.state === 'failed') {
        notify(`工作站升级或回滚失败：${next.error || '请查看日志'}`, 'error');
      } else {
        notify('服务已恢复，但没有返回升级结果，请重新检查版本', 'warn');
      }
    },
    [notify]
  );

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    statusRef.current = null;
    logPinned.current = true;
    setCheckResult(null);
    setCheckError(null);
    setChecking(true);
    setApplyStatus(null);
    setActionError(null);
    setPollLost(false);
    setForceApply(false);
    setConfirmRollback(false);
    setConfirmClose(false);
    setNativeError(null);
    setNeedsPermission(false);

    void (async () => {
      const info = await getNativeAppInfo();
      if (cancelled) return;
      setNativeInfo(info);
      await runCheck(client, false, info);
    })();

    client
      .getStatus?.()
      .then(({ status }) => {
        // An upgrade started in the meantime is newer than this snapshot.
        if (!cancelled && statusRef.current === null) ingestStatus(status);
      })
      .catch(() => undefined); // the version check already reports connection problems

    return () => {
      cancelled = true;
      checkSeq.current += 1;
    };
  }, [client, runCheck, ingestStatus]);

  const upgradeBusy = isBusyState(applyStatus?.state);

  useEffect(() => {
    if (!client?.getStatus || !upgradeBusy) return;
    const getStatus = client.getStatus;
    let stopped = false;
    let timer = 0;
    const tick = async () => {
      try {
        const { status } = await getStatus();
        if (stopped) return;
        setPollLost(false);
        ingestStatus(status);
      } catch {
        // Expected while the service restarts, so keep polling.
        if (!stopped) setPollLost(true);
      }
      if (!stopped) timer = window.setTimeout(() => void tick(), POLL_MS);
    };
    timer = window.setTimeout(() => void tick(), POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      setPollLost(false);
    };
  }, [client, upgradeBusy, ingestStatus]);

  const logCount = applyStatus?.logs.length ?? 0;
  useEffect(() => {
    const el = logRef.current;
    if (el && logPinned.current) el.scrollTop = el.scrollHeight;
  }, [logCount]);

  const requestUpgrade = async (
    target: OtaClient,
    label: string,
    send: () => Promise<{ status: OtaApplyStatus }>
  ) => {
    setRequesting(true);
    setActionError(null);
    setConfirmRollback(false);
    logPinned.current = true;
    try {
      const { status } = await send();
      ingestStatus(status, true);
    } catch (err) {
      // The request may have been accepted even if the response was lost.
      const latest = await target.getStatus?.().catch(() => null);
      if (latest && isBusyState(latest.status.state)) {
        ingestStatus(latest.status);
      } else {
        const msg = `${label}失败：${errorText(err)}`;
        setActionError(msg);
        notify(msg, 'error');
      }
    } finally {
      setRequesting(false);
    }
  };

  /* ---------------------------------------------------------- native OTA */

  const trackProgress = (kind: 'apk' | 'web-bundle') => (ev: NativeOtaProgressEvent) => {
    if (ev.phase === kind) setNativeOp((prev) => (prev?.kind === kind ? { ...prev, progress: ev } : prev));
  };

  const runNative = async (kind: NativeOpKind, assetUrl: string | undefined, task: () => Promise<void>) => {
    setNativeOp({ kind, assetUrl, progress: null });
    setNativeError(null);
    setNeedsPermission(false);
    try {
      await task();
    } catch (err) {
      const msg = errorText(err);
      setNativeError(msg);
      notify(msg, 'error');
    } finally {
      setNativeOp(null);
      setConfirmClose(false);
    }
  };

  const installApk = (target: OtaClient, asset: OtaAssetInfo) =>
    runNative('apk', asset.url, async () => {
      const result = await downloadAndInstallAndroidApk({
        url: assetDownloadUrl(target, asset),
        sha256: asset.sha256,
        token: assetAuthToken(target, asset),
        onProgress: trackProgress('apk'),
      });
      if (result.needsPermission) {
        setNeedsPermission(true);
        notify('需要先授权安装未知应用', 'warn');
      } else if (result.started) {
        notify('校验通过，请在系统安装界面中确认安装', 'success');
      } else {
        throw new Error('系统安装程序没有启动，请重试');
      }
    });

  const applyBundle = (target: OtaClient, asset: OtaAssetInfo, version: string) =>
    runNative('web-bundle', asset.url, async () => {
      const result = await applyAndroidWebBundle({
        url: assetDownloadUrl(target, asset),
        sha256: asset.sha256,
        version,
        token: assetAuthToken(target, asset),
        onProgress: trackProgress('web-bundle'),
      });
      if (!result.applied) throw new Error('热更新包没有生效，请重试');
      setBundleChanged(true);
      setNativeInfo((await getNativeAppInfo()) ?? nativeInfo);
      notify(`前端已热更新到 ${versionLabel(result.version)}`, 'success');
    });

  const restoreBundle = () =>
    runNative('restore', undefined, async () => {
      await rollbackAndroidWebBundle();
      setBundleChanged(true);
      setNativeInfo((await getNativeAppInfo()) ?? nativeInfo);
      notify('已恢复 APK 内置前端包', 'success');
    });

  /* -------------------------------------------------- closing & keyboard */

  const requestClose = () => {
    if (nativeOp) setConfirmClose(true);
    else onClose();
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      if (confirmClose) setConfirmClose(false);
      else if (confirmRollback) setConfirmRollback(false);
      else requestClose();
      return;
    }
    const root = rootRef.current;
    if (e.key !== 'Tab' || !root) return;
    const focusable = Array.from(
      root.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]')
    ).filter((el) => el.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const current = document.activeElement;
    const outside = !root.contains(current) || current === root;
    if (e.shiftKey ? outside || current === first : outside || current === last) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  };
  const keyHandlerRef = useRef(handleKeyDown);
  keyHandlerRef.current = handleKeyDown;

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    rootRef.current?.focus();
    const listener = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener('keydown', listener);
    return () => {
      window.removeEventListener('keydown', listener);
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  /* -------------------------------------------------------------- render */

  if (!open || !client) return null;

  const manifest = checkResult?.manifest;
  const assets = manifest?.assets ?? [];
  const apkAssets = assets.filter((a) => a.platform === 'android-apk');
  const bundleAssets = assets.filter((a) => a.platform === 'web-bundle');
  const desktopAssets = assets.filter((a) => a.platform !== 'android-apk' && a.platform !== 'web-bundle');
  const activeBundle = nativeInfo?.activeWebBundleVersion;
  const problem = checkError ?? checkResult?.error ?? null;

  const workstationBusy = requesting || upgradeBusy;
  const canSelfUpdate = Boolean(checkResult?.canSelfUpdate);
  const upgradeHint = canSelfUpdate
    ? checkResult?.updateAvailable
      ? '升级前会备份当前版本，完成后服务会自动重启。'
      : '没有发现新版本，再次升级会重新拉取并构建。'
    : checkResult
      ? '当前安装目录不是 Git 检出，无法一键升级。请用 git clone 部署，或下载安装包手动更新。'
      : checking
        ? '正在确认是否支持一键升级...'
        : '版本检查成功后才能升级。';

  const copyHash = async (sha256: string): Promise<boolean> => {
    const ok = await copyText(sha256);
    notify(ok ? '已复制完整 SHA-256' : '复制失败，请长按或悬停查看完整值', ok ? 'success' : 'error');
    return ok;
  };

  const downloadLink = (asset: OtaAssetInfo, label: string) => (
    <a
      href={assetDownloadUrl(client, asset)}
      download={asset.name}
      rel="noopener noreferrer"
      className={`${SECONDARY_BUTTON} mt-3 w-full sm:w-auto`}
    >
      <Download className="h-3.5 w-3.5" />
      {label}
    </a>
  );

  const reloadButton = (
    <button type="button" onClick={() => window.location.reload()} className={PRIMARY_BUTTON}>
      <RefreshCw className="h-3.5 w-3.5" />
      刷新页面
    </button>
  );

  const renderStatusBadge = () => {
    if (checking) {
      return (
        <Pill className="border-slate-700 bg-slate-800 text-slate-300">
          <Loader2 className="h-3 w-3 animate-spin" />
          检查中
        </Pill>
      );
    }
    if (problem) return <Pill className="border-amber-500/40 bg-amber-500/15 text-amber-300">检查失败</Pill>;
    if (checkResult?.updateAvailable) {
      return <Pill className="border-emerald-500/40 bg-emerald-500/15 text-emerald-300">发现新版本</Pill>;
    }
    return <Pill className="border-slate-700 bg-slate-800 text-slate-400">已是最新版本</Pill>;
  };

  const runtimeLabel = nativeInfo
    ? `Android APK ${versionLabel(nativeInfo.versionName)} (Build ${nativeInfo.versionCode})`
    : `${scope === 'hub' ? 'Hub Web 端' : '本地工作站'} ${versionLabel(currentVersion)}`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm sm:p-4">
      <div
        ref={rootRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ota-modal-title"
        tabIndex={-1}
        className="safe-top flex h-[100dvh] w-full flex-col overflow-hidden border-slate-700/80 bg-[#0e1420] shadow-2xl outline-none sm:h-auto sm:max-h-[88vh] sm:max-w-2xl sm:rounded-xl sm:border"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center gap-2 border-b border-slate-800 px-3 py-2 sm:px-4">
          <ArrowUpCircle className="h-4 w-4 shrink-0 text-sky-400" />
          <h2 id="ota-modal-title" className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-100">
            版本与升级
          </h2>
          <button type="button" onClick={requestClose} aria-label="关闭" className={ICON_BUTTON}>
            <X className="h-4 w-4" />
          </button>
        </div>

        {confirmClose && (
          <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-300"
          >
            <span className="min-w-48 flex-1">更新仍在进行。关闭窗口不会取消，它会在后台继续。</span>
            <button type="button" autoFocus onClick={() => setConfirmClose(false)} className={SECONDARY_BUTTON}>
              继续等待
            </button>
            <button type="button" onClick={onClose} className={SECONDARY_BUTTON}>
              仍然关闭
            </button>
          </div>
        )}

        {notice && (
          <div
            role="status"
            className={`shrink-0 border-b border-slate-800 px-4 py-1.5 text-xs ${
              notice.level === 'error'
                ? 'text-rose-300'
                : notice.level === 'warn'
                  ? 'text-amber-300'
                  : notice.level === 'success'
                    ? 'text-emerald-300'
                    : 'text-slate-300'
            }`}
          >
            {notice.msg}
          </div>
        )}

        {/* Body */}
        <div className="safe-bottom min-h-0 flex-1 overflow-y-auto overscroll-contain text-xs">
          <div className="space-y-3 p-3 sm:p-4">
            {/* Version overview */}
            <section aria-label="版本概览" className={CARD}>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="min-w-0">
                  <div className="text-[11px] text-slate-400">当前运行</div>
                  <div className="mt-1 break-words text-sm font-semibold text-slate-100">{runtimeLabel}</div>
                  {activeBundle && (
                    <div className="mt-1.5">
                      <Pill className="border-violet-500/40 bg-violet-500/15 text-violet-300">
                        热更新前端 {versionLabel(activeBundle)}
                      </Pill>
                    </div>
                  )}
                </div>
                <div className="min-w-0">
                  <div className="text-[11px] text-slate-400">最新版本</div>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-slate-100">
                      {checkResult?.latestVersion ? versionLabel(checkResult.latestVersion) : '—'}
                      {checkResult?.latestVersionCode !== undefined && (
                        <span className="ml-1.5 font-mono text-[11px] font-normal text-slate-400">
                          Build {checkResult.latestVersionCode}
                        </span>
                      )}
                    </span>
                    <span role="status">{renderStatusBadge()}</span>
                  </div>
                </div>
              </div>
              {problem && !checking && (
                <div className="mt-3">
                  <Banner tone="amber">{problem}</Banner>
                </div>
              )}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
                <div className="min-w-0 text-[11px] leading-relaxed text-slate-400">
                  <div title={checkResult?.sourceUrl}>来源：{manifest ? SOURCE_LABELS[manifest.source] : '—'}</div>
                  <div className="tabular-nums">检查时间：{formatDate(checkResult?.checkedAt)}</div>
                </div>
                <button
                  type="button"
                  disabled={checking}
                  onClick={() => void runCheck(client, true, nativeInfo)}
                  className={SECONDARY_BUTTON}
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} />
                  重新检查
                </button>
              </div>
            </section>

            {/* Release notes */}
            {manifest && (
              <section aria-label="更新说明" className={CARD}>
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <h3 className="font-semibold text-slate-100">更新说明</h3>
                  <span className="break-all font-mono text-[11px] text-slate-400">
                    {manifest.tag} · {formatDate(manifest.publishedAt)}
                  </span>
                </div>
                <div
                  tabIndex={0}
                  role="region"
                  aria-label="更新说明正文"
                  className={`max-h-56 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-slate-800 bg-[#0b101b] p-3 leading-relaxed text-slate-300 ${FOCUS_RING}`}
                >
                  {/* custom manifests are not validated for this field */}
                  {(manifest.notes ?? '').trim() ||'此版本没有填写更新说明。'}
                </div>
              </section>
            )}

            {/* Workstation self-update */}
            {scope === 'workstation' && (
              <section aria-label="本地工作站升级" className={CARD}>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="font-semibold text-slate-100">本地工作站升级</h3>
                  <span className="font-mono text-[11px] text-slate-400">{versionLabel(currentVersion)}</span>
                </div>
                <p id="ota-upgrade-hint" className="mt-1 leading-relaxed text-slate-400">
                  {upgradeHint}
                </p>

                <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                  <button
                    type="button"
                    disabled={workstationBusy || checking || !canSelfUpdate}
                    aria-describedby="ota-upgrade-hint"
                    onClick={() => {
                      const { apply } = client;
                      if (apply) {
                        void requestUpgrade(client, '升级', () => apply({ targetTag: manifest?.tag, force: forceApply }));
                      }
                    }}
                    className={PRIMARY_BUTTON}
                  >
                    {workstationBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ArrowUpCircle className="h-3.5 w-3.5" />
                    )}
                    {workstationBusy ? '正在处理...' : '一键升级本地工作站'}
                  </button>
                  {checkResult?.rollbackAvailable && !confirmRollback && (
                    <button
                      type="button"
                      disabled={workstationBusy}
                      onClick={() => setConfirmRollback(true)}
                      className={SECONDARY_BUTTON}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      回滚到上一版本
                      {checkResult.rollbackRef && (
                        <code className="text-[11px] text-slate-400">{checkResult.rollbackRef.slice(0, 8)}</code>
                      )}
                    </button>
                  )}
                </div>

                {confirmRollback && (
                  <div className="mt-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
                    <div className="leading-relaxed text-amber-300">
                      确认回滚到
                      {checkResult?.rollbackRef ? (
                        <code className="mx-1">{checkResult.rollbackRef.slice(0, 8)}</code>
                      ) : (
                        '上一版本'
                      )}
                      ？服务会重启，期间连接会短暂中断。
                    </div>
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      <button type="button" autoFocus onClick={() => setConfirmRollback(false)} className={SECONDARY_BUTTON}>
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={workstationBusy}
                        onClick={() => {
                          const { rollback } = client;
                          if (rollback) void requestUpgrade(client, '回滚', () => rollback());
                        }}
                        className={`inline-flex min-h-10 items-center justify-center rounded bg-amber-600 px-3.5 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-40 lg:min-h-8 ${FOCUS_RING}`}
                      >
                        确认回滚
                      </button>
                    </div>
                  </div>
                )}

                <label className="mt-2 flex min-h-9 cursor-pointer items-center gap-2 text-[11px] text-slate-400 lg:min-h-7">
                  <input
                    type="checkbox"
                    checked={forceApply}
                    disabled={workstationBusy}
                    onChange={(e) => setForceApply(e.target.checked)}
                    className="h-4 w-4 shrink-0 accent-sky-500"
                  />
                  忽略未提交改动/运行中任务（强制）
                </label>

                {actionError && (
                  <div className="mt-2">
                    <Banner tone="rose">{actionError}</Banner>
                  </div>
                )}

                {applyStatus && applyStatus.state !== 'idle' && (
                  <div className="mt-3 border-t border-slate-800 pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2" role="status">
                        <Pill className={STATE_META[applyStatus.state].className}>
                          {upgradeBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                          {STATE_META[applyStatus.state].text}
                        </Pill>
                        <span className="font-mono text-[11px] text-slate-400">
                          {versionLabel(applyStatus.fromVersion)}
                          {applyStatus.targetVersion && ` → ${versionLabel(applyStatus.targetVersion)}`}
                        </span>
                      </div>
                      <span className="text-[11px] tabular-nums text-slate-400">
                        {formatDate(applyStatus.finishedAt ?? applyStatus.updatedAt ?? applyStatus.startedAt)}
                      </span>
                    </div>
                    {pollLost && upgradeBusy && (
                      <div role="status" className="mt-2 text-[11px] text-amber-300">
                        暂时连不上服务，可能正在重启，会自动重连。
                      </div>
                    )}
                    {applyStatus.error && (
                      <div className="mt-2">
                        <Banner tone="rose">{applyStatus.error}</Banner>
                      </div>
                    )}
                    <pre
                      ref={logRef}
                      tabIndex={0}
                      aria-label="升级日志"
                      onScroll={(e) => {
                        const el = e.currentTarget;
                        logPinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                      }}
                      className={`mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-slate-800 bg-[#080c14] p-3 font-mono text-[11px] leading-5 text-slate-300 ${FOCUS_RING}`}
                    >
                      {applyStatus.logs.length > 0 ? applyStatus.logs.join('\n') : '等待日志输出...'}
                    </pre>
                    {(applyStatus.state === 'done' || applyStatus.state === 'rolled_back') && (
                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-slate-300">刷新后载入当前版本的界面。</span>
                        {reloadButton}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* Downloads and native OTA */}
            {(assets.length > 0 || activeBundle) && (
              <section aria-label="客户端更新" className={CARD}>
                <h3 className="mb-2.5 font-semibold text-slate-100">客户端更新</h3>
                <div className="space-y-2.5">
                  {nativeError && <Banner tone="rose">{nativeError}</Banner>}

                  {apkAssets.map((asset) => (
                    <AssetCard key={asset.url} asset={asset} onCopyHash={copyHash}>
                      {isNative ? (
                        <>
                          <button
                            type="button"
                            disabled={nativeOp !== null || !asset.sha256}
                            onClick={() => void installApk(client, asset)}
                            className={`${PRIMARY_BUTTON} mt-3 w-full sm:w-auto`}
                          >
                            <Download className="h-3.5 w-3.5" />
                            下载并安装新版 APK（SHA-256 校验）
                          </button>
                          {nativeOp?.kind === 'apk' && nativeOp.assetUrl === asset.url && (
                            <DownloadProgress label="正在下载 APK" progress={nativeOp.progress} />
                          )}
                          {(needsPermission || nativeInfo?.canInstallPackages === false) && (
                            <div className="mt-3">
                              <Banner tone="amber">
                                {needsPermission
                                  ? 'Android 系统需要开启「允许安装未知应用」权限；请在弹出的系统设置中授权后再次点击安装'
                                  : '尚未开启「允许安装未知应用」权限，安装时系统会要求授权。'}
                              </Banner>
                            </div>
                          )}
                        </>
                      ) : (
                        downloadLink(asset, '下载 Android APK')
                      )}
                    </AssetCard>
                  ))}

                  {bundleAssets.map((asset) => (
                    <AssetCard key={asset.url} asset={asset} onCopyHash={copyHash}>
                      {isNative && manifest ? (
                        <>
                          <button
                            type="button"
                            disabled={nativeOp !== null || !asset.sha256}
                            onClick={() => void applyBundle(client, asset, manifest.version)}
                            className={`${SECONDARY_BUTTON} mt-3 w-full sm:w-auto`}
                          >
                            <Package className="h-3.5 w-3.5" />
                            热更新前端包 (Web Bundle)
                          </button>
                          {nativeOp?.kind === 'web-bundle' && nativeOp.assetUrl === asset.url && (
                            <DownloadProgress label="正在下载前端包" progress={nativeOp.progress} />
                          )}
                          <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
                            只更新界面，无需重装 APK。新界面若启动失败，Watchdog 会自动回滚。
                          </p>
                        </>
                      ) : (
                        <p className="mt-2 text-[11px] text-slate-400">供 Android APK 内热更新使用，无需手动下载。</p>
                      )}
                    </AssetCard>
                  ))}

                  {activeBundle && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0b101b] p-3">
                      <span className="text-slate-300">正在使用热更新前端 {versionLabel(activeBundle)}</span>
                      <button
                        type="button"
                        disabled={nativeOp !== null}
                        onClick={() => void restoreBundle()}
                        className={SECONDARY_BUTTON}
                      >
                        {nativeOp?.kind === 'restore' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="h-3.5 w-3.5" />
                        )}
                        恢复 APK 内置前端包
                      </button>
                    </div>
                  )}

                  {bundleChanged && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-slate-300">前端包已切换。如果界面没有自动刷新，请手动刷新。</span>
                      {reloadButton}
                    </div>
                  )}

                  {desktopAssets.length > 0 && (
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      {desktopAssets.map((asset) => (
                        <AssetCard key={asset.url} asset={asset} onCopyHash={copyHash}>
                          {downloadLink(asset, `下载 ${PLATFORM_LABELS[asset.platform]} 版`)}
                        </AssetCard>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            )}

            {scope === 'workstation' && (
              <OtaSettingsPanel
                client={client}
                otaConfig={otaConfig}
                onSaved={(next) => {
                  onOtaConfigUpdated?.(next);
                  notify('已保存升级设置', 'success');
                  void runCheck(client, true, nativeInfo);
                }}
                onError={(msg) => notify(msg, 'error')}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
