import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpCircle,
  Check,
  ChevronRight,
  Cloud,
  Copy,
  FolderOpen,
  KeyRound,
  Laptop,
  LogOut,
  Monitor,
  Palette,
  Plus,
  RefreshCw,
  Server,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Square,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from 'lucide-react';
import type {
  HubDeviceRecord,
  HubMachineMetrics,
  HubNodeInfo,
  HubPairingCode,
  RemoteAgentProcess,
  RemoteProcessKillResult,
  ThemePreference,
} from '@taildeck/shared';
import App from '../App';
import {
  clearConnectionProfile,
  createOtaClient,
  DEFAULT_HUB_URL,
  getConnectionProfile,
  hubApi,
  isCapacitorNative,
  listSavedProfiles,
  normalizeBaseUrl,
  parsePairingInput,
  patchConnectionProfile,
  removeSavedProfile,
  saveConnectionProfile,
  type SavedServerProfile,
  UnauthorizedError,
} from '../api';
import { getNativeAppInfo, notifyNativeOtaReady } from '../lib/ota';
import { applyThemeToDocument, loadSavedThemePref, saveThemePref } from '../lib/themes';

const HubDirectTerminal = lazy(() =>
  import('./HubDirectTerminal').then((m) => ({ default: m.HubDirectTerminal }))
);
const ThemeStudioModal = lazy(() =>
  import('./ThemeStudioModal').then((m) => ({ default: m.ThemeStudioModal }))
);
const FileTransferModal = lazy(() =>
  import('./FileTransferModal').then((m) => ({ default: m.FileTransferModal }))
);
const OtaUpdateModal = lazy(() =>
  import('./OtaUpdateModal').then((m) => ({ default: m.OtaUpdateModal }))
);

type ShellBootState = 'probing' | 'direct-app' | 'hub-login' | 'hub-dashboard' | 'hub-node-app';

function detectDeviceName(): string {
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) {
    const match = ua.match(/Android\s[\d.]+;\s([^;)]+)/i);
    return match ? match[1].trim() : 'Android Phone';
  }
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Macintosh/i.test(ua)) return 'Mac Browser';
  if (/Windows/i.test(ua)) return 'Windows Browser';
  return 'Web Client';
}

function detectPlatformLabel(): string {
  if (isCapacitorNative()) return 'android-apk';
  if (/Android/i.test(navigator.userAgent)) return 'android-web';
  if (/iPhone|iPad/i.test(navigator.userAgent)) return 'ios-web';
  return 'web';
}

const AUTO_REFRESH_MS = 15_000;

interface KillNotice {
  tone: 'success' | 'warn' | 'error';
  text: string;
}

const KILL_NOTICE_CLASS: Record<KillNotice['tone'], string> = {
  success: 'text-emerald-300',
  warn: 'text-amber-300',
  error: 'text-rose-300',
};

function describeKillResult(result: RemoteProcessKillResult): KillNotice {
  const parts = [`已结束 ${result.killed.length} 个进程`];
  if (result.skipped.length > 0) {
    parts.push(
      `跳过 ${result.skipped.length} 个（${result.skipped.map((s) => `PID ${s.pid}: ${s.reason}`).join('；')}）`
    );
  }
  return { tone: result.skipped.length > 0 ? 'warn' : 'success', text: parts.join('，') };
}

const NodeActivityBadges: React.FC<{ node: HubNodeInfo }> = ({ node }) => {
  const running = node.runningThreads ?? 0;
  const pending = node.pendingApprovals ?? 0;
  if (running <= 0 && pending <= 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5 text-xs font-semibold">
      {running > 0 && (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/50 bg-sky-500/20 px-2.5 py-0.5 text-sky-200">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-sky-400 opacity-75 motion-reduce:animate-none" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-sky-400" />
          </span>
          运行中 {running}
        </span>
      )}
      {pending > 0 && (
        <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/60 bg-amber-500/25 px-2.5 py-0.5 text-amber-200">
          <ShieldAlert className="h-3.5 w-3.5" />
          待审批 {pending}
        </span>
      )}
    </div>
  );
};

interface NodeProcessGuardProps {
  nodeId: string;
  sshUser?: string;
  processes: RemoteAgentProcess[];
  killingKey: string | null;
  disabled: boolean;
  onKill: (proc: RemoteAgentProcess) => void;
  onKillOrphans: (count: number) => void;
}

const NodeProcessGuard: React.FC<NodeProcessGuardProps> = ({
  nodeId,
  sshUser,
  processes,
  killingKey,
  disabled,
  onKill,
  onKillOrphans,
}) => {
  const list = [...processes].sort((a, b) => Number(b.orphan) - Number(a.orphan) || b.cpuPct - a.cpuPct);
  const orphanCount = list.filter((p) => p.orphan).length;

  return (
    <div
      className={`mt-2 rounded-lg border bg-[#0b101b] p-2.5 text-[11px] ${
        orphanCount > 0 ? 'border-rose-500/50' : 'border-slate-800/90'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
          <ShieldCheck className={`h-3.5 w-3.5 ${orphanCount > 0 ? 'text-rose-400' : 'text-sky-400'}`} />
          远端 Agent 进程守卫
          {sshUser && <span className="font-mono text-[10px] font-normal text-slate-500">用户 {sshUser}</span>}
        </span>
        {orphanCount > 0 && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onKillOrphans(orphanCount)}
            className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            {killingKey === `${nodeId}:orphans` ? '清理中...' : `一键清理孤儿 (${orphanCount})`}
          </button>
        )}
      </div>

      {list.length === 0 ? (
        <div className="mt-1.5 text-emerald-300/90">当前没有 claude / codex 进程在运行。</div>
      ) : (
        <div className="mt-2 max-h-72 space-y-1.5 overflow-y-auto">
          {list.map((proc) => (
            <div
              key={proc.pid}
              className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1.5 ${
                proc.orphan ? 'border-rose-500/40 bg-rose-500/10' : 'border-slate-800/80 bg-slate-900/70'
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono ${
                      proc.engine === 'claude' ? 'bg-amber-500/15 text-amber-200' : 'bg-violet-500/15 text-violet-300'
                    }`}
                  >
                    {proc.engine}
                  </span>
                  {proc.orphan ? (
                    <span className="inline-flex items-center gap-1 rounded border border-rose-500/60 bg-rose-500/25 px-1.5 py-0.5 font-semibold text-rose-200">
                      <AlertTriangle className="h-3 w-3" />
                      疑似孤儿
                    </span>
                  ) : proc.managedByTailDeck ? (
                    <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300">
                      TailDeck 托管
                    </span>
                  ) : (
                    <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 text-slate-300">
                      交互终端
                    </span>
                  )}
                  <span className="font-mono text-slate-300">PID {proc.pid}</span>
                </div>
                <div className="mt-1 flex flex-wrap gap-x-3 font-mono text-[10px] text-slate-400">
                  <span>已运行 {proc.elapsed}</span>
                  <span>CPU {proc.cpuPct.toFixed(1)}%</span>
                </div>
                <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500" title={proc.command}>
                  {proc.command}
                </div>
              </div>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onKill(proc)}
                aria-label={`结束进程 ${proc.pid}`}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-rose-500/40 px-2.5 py-2 text-xs text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
              >
                <Square className="h-3 w-3" />
                {killingKey === `${nodeId}:${proc.pid}` ? '结束中...' : '结束'}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const HubShell: React.FC = () => {
  const isNative = isCapacitorNative();
  const [state, setState] = useState<ShellBootState>('probing');
  const [hubBaseUrl, setHubBaseUrl] = useState<string>(isNative ? DEFAULT_HUB_URL : '');
  const [savedProfiles, setSavedProfiles] = useState<SavedServerProfile[]>(() => listSavedProfiles());

  // Login form state
  const [loginTab, setLoginTab] = useState<'pair' | 'secret' | 'direct'>('pair');
  const [urlInput, setUrlInput] = useState<string>(isNative ? DEFAULT_HUB_URL : '');
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [secretInput, setSecretInput] = useState('');
  const [directUrlInput, setDirectUrlInput] = useState('');
  const [directTokenInput, setDirectTokenInput] = useState('');
  const [deviceNameInput, setDeviceNameInput] = useState(() => detectDeviceName());
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  // Dashboard state
  const [nodes, setNodes] = useState<HubNodeInfo[]>([]);
  const [sshPublicKey, setSshPublicKey] = useState<string | null>(null);
  const [loadingNodes, setLoadingNodes] = useState(false);
  const [dashError, setDashError] = useState<string | null>(null);
  const [activeNode, setActiveNode] = useState<HubNodeInfo | null>(null);
  const [terminalTarget, setTerminalTarget] = useState<{
    node: HubNodeInfo;
    mode: 'shell' | 'tmux' | 'rex' | 'claude' | 'codex';
  } | null>(null);
  const [metricsByNode, setMetricsByNode] = useState<Record<string, HubMachineMetrics>>({});
  const [probingNodeId, setProbingNodeId] = useState<string | null>(null);
  const [killingKey, setKillingKey] = useState<string | null>(null);
  const [killNotices, setKillNotices] = useState<Record<string, KillNotice>>({});
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [autoRefreshFailed, setAutoRefreshFailed] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date | null>(null);
  // Discards node lists that were requested before a newer load or a node edit.
  const nodesSeqRef = useRef(0);
  const nodesInFlightRef = useRef(0);

  // Node settings modal
  const [editingNode, setEditingNode] = useState<HubNodeInfo | null>(null);
  const [nodeLabelInput, setNodeLabelInput] = useState('');
  const [nodePortInput, setNodePortInput] = useState('4390');
  const [nodeTokenInput, setNodeTokenInput] = useState('');
  const [nodeSshUserInput, setNodeSshUserInput] = useState('');
  const [nodeSshPortInput, setNodeSshPortInput] = useState('22');
  const [savingNode, setSavingNode] = useState(false);

  // Add custom machine modal (for non-Tailscale WireGuard / LAN / public VPS hosts)
  const [addNodeOpen, setAddNodeOpen] = useState(false);
  const [addLabel, setAddLabel] = useState('');
  const [addHost, setAddHost] = useState('');
  const [addOs, setAddOs] = useState('linux');
  const [addSshUser, setAddSshUser] = useState('ubuntu');
  const [addSshPort, setAddSshPort] = useState('22');
  const [addTdPort, setAddTdPort] = useState('4390');
  const [addTdToken, setAddTdToken] = useState('');
  const [addingNode, setAddingNode] = useState(false);

  // Devices & Pairing modal
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [devices, setDevices] = useState<HubDeviceRecord[]>([]);
  const [generatedPair, setGeneratedPair] = useState<HubPairingCode | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Theme studio, File Center & OTA Update Center
  const [themeOpen, setThemeOpen] = useState(false);
  const [fileBrowserTarget, setFileBrowserTarget] = useState<{ leftNodeId?: string } | null>(null);
  const [otaOpen, setOtaOpen] = useState(false);
  const [otaUpdateVersion, setOtaUpdateVersion] = useState<string | null>(null);
  const [themePref, setThemePref] = useState<ThemePreference>(() => loadSavedThemePref());

  const copyText = (id: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
  };

  const applyNodes = useCallback((next: HubNodeInfo[]) => {
    nodesSeqRef.current++;
    setNodes(next);
  }, []);

  // Silent loads (auto refresh) skip the spinner and leave any visible error message alone.
  const loadNodes = useCallback(async (force = false, silent = false) => {
    if (silent && nodesInFlightRef.current > 0) return [];
    const seq = ++nodesSeqRef.current;
    nodesInFlightRef.current++;
    if (!silent) {
      setLoadingNodes(true);
      setDashError(null);
    }
    try {
      const res = await hubApi.listNodes(force);
      if (seq !== nodesSeqRef.current) return [];
      setNodes(res.nodes);
      setSshPublicKey(res.sshPublicKey);
      setLastRefreshedAt(new Date());
      setAutoRefreshFailed(false);
      return res.nodes;
    } catch (err) {
      if (seq !== nodesSeqRef.current) return [];
      if (silent && !(err instanceof UnauthorizedError)) {
        setAutoRefreshFailed(true);
        return [];
      }
      if (err instanceof UnauthorizedError) {
        clearConnectionProfile();
        setState('hub-login');
        setLoginError('登录已失效或设备已被吊销，请重新配对或登录');
        return [];
      }
      setDashError(err instanceof Error ? err.message : '加载在线机器失败');
      return [];
    } finally {
      nodesInFlightRef.current--;
      if (!silent) setLoadingNodes(false);
    }
  }, []);

  // Boot detection: Capacitor native vs Hub web origin vs direct local TailDeck
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const saved = getConnectionProfile();

      if (isNative) {
        if (saved?.mode === 'direct' && saved.baseUrl && saved.token) {
          if (!cancelled) setState('direct-app');
          return;
        }
        if (saved?.mode === 'hub' && saved.token && saved.baseUrl) {
          if (!cancelled) {
            setHubBaseUrl(saved.baseUrl);
            setUrlInput(saved.baseUrl);
            setState('hub-dashboard');
          }
          return;
        }
        if (!cancelled) {
          const lastHub = listSavedProfiles().find((p) => p.mode === 'hub')?.baseUrl || DEFAULT_HUB_URL;
          setHubBaseUrl(lastHub);
          setUrlInput(lastHub);
          setState('hub-login');
        }
        return;
      }

      // Browser / Tauri Desktop: check if current origin is a TailDeck Hub server
      const health = await hubApi.probeHealth('');
      if (cancelled) return;
      if (health?.ok) {
        setHubBaseUrl('');
        setUrlInput(window.location.origin);
        if (saved?.mode === 'hub' && saved.token) {
          setState('hub-dashboard');
        } else {
          setState('hub-login');
        }
      } else {
        if (saved?.mode === 'hub') {
          clearConnectionProfile();
        }
        setState('direct-app');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isNative]);

  // Confirm healthy WebView boot for Android OTA Watchdog
  useEffect(() => {
    void notifyNativeOtaReady();
  }, []);

  useEffect(() => {
    if (state === 'hub-dashboard') {
      void loadNodes(false);
      let cancelled = false;
      void (async () => {
        try {
          const nativeInfo = await getNativeAppInfo();
          const res = await createOtaClient('hub').check({
            force: false,
            currentVersion: nativeInfo?.versionName || __TAILDECK_VERSION__,
            currentVersionCode: nativeInfo?.versionCode,
          });
          if (!cancelled) {
            setOtaUpdateVersion(res.updateAvailable ? res.latestVersion : null);
          }
        } catch {
          // Silent non-blocking update check
        }
      })();
      return () => {
        cancelled = true;
      };
    }
  }, [state, loadNodes]);

  const autoRefreshActive =
    autoRefresh &&
    state === 'hub-dashboard' &&
    !terminalTarget &&
    !fileBrowserTarget &&
    !otaOpen &&
    !editingNode &&
    !addNodeOpen &&
    !devicesOpen &&
    !themeOpen;

  useEffect(() => {
    if (!autoRefreshActive) return;
    const tick = () => {
      if (document.visibilityState === 'visible') void loadNodes(true, true);
    };
    const timer = window.setInterval(tick, AUTO_REFRESH_MS);
    // Catch up right away when the phone is unlocked or the app returns to the foreground.
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [autoRefreshActive, loadNodes]);

  // Handle Android hardware Back button in Capacitor
  useEffect(() => {
    if (!isNative) return;
    const capApp = (
      window as unknown as {
        Capacitor?: {
          Plugins?: {
            App?: {
              addListener?: (
                event: string,
                cb: () => void
              ) => Promise<{ remove: () => void }> | { remove: () => void };
            };
          };
        };
      }
    ).Capacitor?.Plugins?.App;

    if (!capApp?.addListener) return;
    let handle: { remove: () => void } | null = null;
    const maybePromise = capApp.addListener('backButton', () => {
      if (terminalTarget) {
        setTerminalTarget(null);
      } else if (fileBrowserTarget) {
        setFileBrowserTarget(null);
      } else if (otaOpen) {
        setOtaOpen(false);
      } else if (editingNode) {
        setEditingNode(null);
      } else if (addNodeOpen) {
        setAddNodeOpen(false);
      } else if (devicesOpen) {
        setDevicesOpen(false);
      } else if (themeOpen) {
        setThemeOpen(false);
      } else if (state === 'hub-node-app') {
        patchConnectionProfile({ activeNodeId: undefined });
        setActiveNode(null);
        setState('hub-dashboard');
      }
    });
    if (maybePromise && typeof (maybePromise as Promise<{ remove: () => void }>).then === 'function') {
      void (maybePromise as Promise<{ remove: () => void }>).then((h) => {
        handle = h;
      });
    } else {
      handle = maybePromise as { remove: () => void };
    }
    return () => {
      handle?.remove();
    };
  }, [isNative, terminalTarget, fileBrowserTarget, otaOpen, editingNode, addNodeOpen, devicesOpen, themeOpen, state]);

  const handlePairCodeChange = (raw: string) => {
    if (/^(taildeck:\/\/pair|https?:\/\/)/i.test(raw.trim())) {
      const parsed = parsePairingInput(raw);
      if (parsed.hubUrl) setUrlInput(parsed.hubUrl);
      if (parsed.code) setPairCodeInput(parsed.code);
      return;
    }
    setPairCodeInput(raw.toUpperCase());
  };

  const handleHubLogin = async () => {
    setLoginError(null);
    setLoginBusy(true);
    try {
      let targetBase = isNative ? normalizeBaseUrl(urlInput) : '';
      if (loginTab === 'pair') {
        const parsed = parsePairingInput(pairCodeInput);
        if (parsed.hubUrl && isNative) {
          targetBase = parsed.hubUrl;
          setUrlInput(parsed.hubUrl);
        }
        const finalCode = parsed.code || pairCodeInput.trim();
        if (isNative && !targetBase) throw new Error('请填写你自己的 TailDeck Hub 域名（或粘贴完整配对串）');
        if (!finalCode) throw new Error('请输入配对码或粘贴 taildeck://pair?... 配对串');
        await hubApi.pair(targetBase, finalCode, deviceNameInput.trim() || detectDeviceName(), detectPlatformLabel());
      } else if (loginTab === 'secret') {
        if (isNative && !targetBase) throw new Error('请填写你自己的 TailDeck Hub 域名');
        if (!secretInput.trim()) throw new Error('请输入 Hub 管理员密钥');
        await hubApi.login(targetBase, secretInput.trim(), deviceNameInput.trim() || detectDeviceName(), detectPlatformLabel());
      } else {
        const cleanUrl = normalizeBaseUrl(directUrlInput);
        if (!cleanUrl || !directTokenInput.trim()) throw new Error('请输入单机地址和访问令牌');
        saveConnectionProfile({ mode: 'direct', baseUrl: cleanUrl, token: directTokenInput.trim() });
        setSavedProfiles(listSavedProfiles());
        setState('direct-app');
        return;
      }
      setHubBaseUrl(targetBase);
      setSavedProfiles(listSavedProfiles());
      setPairCodeInput('');
      setSecretInput('');
      setState('hub-dashboard');
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : '连接失败，请检查地址与凭证');
    } finally {
      setLoginBusy(false);
    }
  };

  const handleActivateSavedProfile = (profile: SavedServerProfile) => {
    saveConnectionProfile(profile);
    if (profile.mode === 'direct') {
      setState('direct-app');
    } else {
      setHubBaseUrl(profile.baseUrl);
      setUrlInput(profile.baseUrl);
      setState('hub-dashboard');
    }
  };

  const openTailDeckNode = (node: HubNodeInfo) => {
    patchConnectionProfile({ activeNodeId: node.id });
    setActiveNode(node);
    setState('hub-node-app');
  };

  const openNodeEditor = (node: HubNodeInfo) => {
    setEditingNode(node);
    setNodeLabelInput(node.name || node.id);
    setNodePortInput(String(node.taildeckPort || 4390));
    setNodeTokenInput('');
    setNodeSshUserInput(node.sshUser || 'ubuntu');
    setNodeSshPortInput(String(node.sshPort || 22));
  };

  const handleSaveNode = async () => {
    if (!editingNode) return;
    setSavingNode(true);
    try {
      const patch: {
        label?: string;
        taildeckPort?: number;
        taildeckToken?: string;
        sshUser?: string;
        sshPort?: number;
      } = {
        label: nodeLabelInput.trim() || editingNode.id,
        taildeckPort: Number(nodePortInput) || 4390,
        sshUser: nodeSshUserInput.trim() || 'ubuntu',
        sshPort: Number(nodeSshPortInput) || 22,
      };
      if (nodeTokenInput.trim()) {
        patch.taildeckToken = nodeTokenInput.trim();
      }
      const res = await hubApi.updateNode(editingNode.id, patch);
      applyNodes(res.nodes);
      setEditingNode(null);
    } catch (err) {
      setDashError(err instanceof Error ? err.message : '保存节点配置失败');
    } finally {
      setSavingNode(false);
    }
  };

  const handleAddCustomNode = async () => {
    if (!addHost.trim()) return;
    setAddingNode(true);
    try {
      const res = await hubApi.addNode({
        label: addLabel.trim() || addHost.trim(),
        host: addHost.trim(),
        os: addOs,
        sshUser: addSshUser.trim() || 'ubuntu',
        sshPort: Number(addSshPort) || 22,
        taildeckPort: Number(addTdPort) || 4390,
        taildeckToken: addTdToken.trim() || undefined,
      });
      applyNodes(res.nodes);
      setAddNodeOpen(false);
      setAddLabel('');
      setAddHost('');
      setAddTdToken('');
    } catch (err) {
      setDashError(err instanceof Error ? err.message : '添加机器失败');
    } finally {
      setAddingNode(false);
    }
  };

  const handleDeleteCustomNode = async (node: HubNodeInfo) => {
    if (!window.confirm(`确定从 Hub 列表移除自定义机器「${node.name}」？`)) return;
    try {
      const res = await hubApi.deleteNode(node.id);
      applyNodes(res.nodes);
    } catch (err) {
      setDashError(err instanceof Error ? err.message : '移除机器失败');
    }
  };

  const handleProbeMetrics = async (node: HubNodeInfo) => {
    setProbingNodeId(node.id);
    try {
      const res = await hubApi.getMachineMetrics(node.id);
      setMetricsByNode((prev) => ({ ...prev, [node.id]: res.metrics }));
    } catch (err) {
      setMetricsByNode((prev) => ({
        ...prev,
        [node.id]: {
          nodeId: node.id,
          online: node.online,
          checkedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : '巡检失败',
        },
      }));
    } finally {
      setProbingNodeId(null);
    }
  };

  const runKill = async (node: HubNodeInfo, key: string, body: { pids?: number[]; killOrphansOnly?: boolean }) => {
    setKillingKey(`${node.id}:${key}`);
    setKillNotices((prev) => {
      const next = { ...prev };
      delete next[node.id];
      return next;
    });
    try {
      const { result, metrics } = await hubApi.killMachineProcesses(node.id, body);
      setKillNotices((prev) => ({ ...prev, [node.id]: describeKillResult(result) }));
      if (metrics) {
        setMetricsByNode((prev) => ({ ...prev, [node.id]: metrics }));
      } else {
        await handleProbeMetrics(node);
      }
    } catch (err) {
      const text = `结束进程失败：${err instanceof Error ? err.message : String(err)}`;
      setKillNotices((prev) => ({ ...prev, [node.id]: { tone: 'error', text } }));
    } finally {
      setKillingKey(null);
    }
  };

  const handleKillProcess = (node: HubNodeInfo, proc: RemoteAgentProcess) => {
    const warning = proc.orphan
      ? '该进程没有关联的交互终端，疑似孤儿进程；也可能是 TailDeck 派发、仍在执行的任务。'
      : proc.managedByTailDeck
        ? '注意：该进程由 TailDeck 托管，结束后对应任务会中断。'
        : '注意：该进程正在交互终端中使用，结束后该会话会中断。';
    if (
      !window.confirm(
        `确认结束「${node.name}」上的 ${proc.engine} 进程 PID ${proc.pid}（已运行 ${proc.elapsed}）？\n\n${warning}`
      )
    ) {
      return;
    }
    void runKill(node, String(proc.pid), { pids: [proc.pid] });
  };

  const handleKillOrphans = (node: HubNodeInfo, count: number) => {
    // The Hub cannot tell a workstation's live headless task from a real orphan, and the running
    // count is unknown while that workstation sleeps, so this warning is always shown.
    const running = nodes.reduce((sum, n) => sum + (n.runningThreads ?? 0), 0);
    const runningWarning = `\n\n注意：TailDeck 派发到这台机器、仍在执行的任务也是 headless 进程，会被一并结束。${
      running > 0 ? `当前已知有 ${running} 个任务在运行。` : ''
    }`;
    if (
      !window.confirm(
        `确认清理「${node.name}」上的 ${count} 个疑似孤儿进程？\n\n仅清理 headless / detached 的 claude、codex 进程，交互终端中的会话会保留。${runningWarning}`
      )
    ) {
      return;
    }
    void runKill(node, 'orphans', { killOrphansOnly: true });
  };

  const openDevicesModal = async () => {
    setDevicesOpen(true);
    setGeneratedPair(null);
    try {
      const res = await hubApi.listDevices();
      setDevices(res.devices);
    } catch {
      // ignore
    }
  };

  const handleLogout = () => {
    clearConnectionProfile();
    setActiveNode(null);
    applyNodes([]);
    setMetricsByNode({});
    setKillNotices({});
    setSavedProfiles(listSavedProfiles());
    setState('hub-login');
  };

  if (state === 'probing') {
    return (
      <div className="h-dvh-screen flex flex-col items-center justify-center gap-3 bg-[#0b0f17] text-sm text-slate-400">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-sky-500 to-indigo-600 shadow-lg">
          <Sparkles className="h-5 w-5 text-white" />
        </div>
        <div>正在连接 TailDeck...</div>
      </div>
    );
  }

  if (state === 'direct-app') {
    return (
      <App
        onOpenHub={
          isNative
            ? () => {
                clearConnectionProfile();
                setSavedProfiles(listSavedProfiles());
                setState('hub-login');
              }
            : undefined
        }
      />
    );
  }

  if (state === 'hub-node-app' && activeNode) {
    return (
      <App
        key={activeNode.id}
        hubNode={activeNode}
        onOpenHub={() => {
          patchConnectionProfile({ activeNodeId: undefined });
          setActiveNode(null);
          setState('hub-dashboard');
        }}
        onConfigureHubNodeToken={() => {
          patchConnectionProfile({ activeNodeId: undefined });
          const target = activeNode;
          setActiveNode(null);
          setState('hub-dashboard');
          openNodeEditor(target);
        }}
      />
    );
  }

  if (state === 'hub-login') {
    return (
      <div className="h-dvh-screen safe-top safe-bottom flex flex-col items-center justify-center overflow-y-auto bg-[#0b0f17] p-4 text-slate-100">
        <div className="w-full max-w-md rounded-2xl border border-slate-800/90 bg-[#111827] p-5 shadow-2xl">
          <div className="mb-4 flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 to-indigo-600 shadow-md">
              <Sparkles className="h-5 w-5 text-white" />
            </div>
            <div>
              <h1 className="text-base font-bold text-white">TailDeck Mobile</h1>
              <p className="text-[11px] text-slate-400">连接你自建的 TailDeck Hub 网关或任意 Tailscale 节点</p>
            </div>
          </div>

          {/* Saved server profiles for instant switching */}
          {isNative && savedProfiles.length > 0 && (
            <div className="mb-4 space-y-1.5 rounded-xl border border-slate-800 bg-slate-950/70 p-2.5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">已保存的服务器</div>
              {savedProfiles.map((p) => (
                <div key={p.id} className="flex items-center justify-between gap-2 rounded-lg bg-slate-900/90 px-2.5 py-1.5">
                  <button
                    onClick={() => handleActivateSavedProfile(p)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex items-center gap-1.5 text-xs font-medium text-slate-100">
                      <span className="truncate">{p.label}</span>
                      <span className="rounded bg-slate-800 px-1.5 py-0.2 font-mono text-[9px] text-sky-300">
                        {p.mode === 'hub' ? 'Hub' : '直连'}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[10px] text-slate-400">{p.baseUrl}</div>
                  </button>
                  <button
                    onClick={() => setSavedProfiles(removeSavedProfile(p.id))}
                    className="rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
                    title="移除记录"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="mb-4 grid grid-cols-3 rounded-xl border border-slate-800 bg-slate-950 p-1 text-xs">
            {[
              { id: 'pair', label: '配对码登录' },
              { id: 'secret', label: 'Hub 密钥' },
              { id: 'direct', label: '单机直连' },
            ].map((t) => (
              <button
                key={t.id}
                onClick={() => {
                  setLoginTab(t.id as typeof loginTab);
                  setLoginError(null);
                }}
                className={`rounded-lg py-1.5 font-medium transition ${
                  loginTab === t.id ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {loginTab !== 'direct' ? (
            <div className="space-y-3">
              {isNative && (
                <div>
                  <label className="mb-1 block text-[11px] text-slate-400">你的 TailDeck Hub 域名</label>
                  <input
                    value={urlInput}
                    onChange={(e) => setUrlInput(e.target.value)}
                    placeholder="https://taildeck.example.com"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
              )}

              {loginTab === 'pair' ? (
                <div>
                  <label className="mb-1 block text-[11px] text-slate-400">一次性配对码（或粘贴完整配对串）</label>
                  <input
                    value={pairCodeInput}
                    onChange={(e) => handlePairCodeChange(e.target.value)}
                    placeholder="TD-XXXX-XXXX 或 taildeck://pair?..."
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-center font-mono text-sm tracking-wider text-white focus:border-sky-500 focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">
                    在你的 VPS 运行 <code className="text-sky-300">taildeck-hub pair</code>，直接粘贴输出的配对串可自动填好域名和配对码。
                  </p>
                </div>
              ) : (
                <div>
                  <label className="mb-1 block text-[11px] text-slate-400">Hub Admin Secret</label>
                  <input
                    type="password"
                    value={secretInput}
                    onChange={(e) => setSecretInput(e.target.value)}
                    placeholder="粘贴你 VPS 上 taildeck-hub 的管理员密钥"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label className="mb-1 block text-[11px] text-slate-400">本机设备名称（便于后续管理与吊销）</label>
                <input
                  value={deviceNameInput}
                  onChange={(e) => setDeviceNameInput(e.target.value)}
                  placeholder="我的手机"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white focus:border-sky-500 focus:outline-none"
                />
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">TailDeck 单机地址（局域网或 Tailscale IP）</label>
                <input
                  value={directUrlInput}
                  onChange={(e) => setDirectUrlInput(e.target.value)}
                  placeholder="http://100.x.x.x:4390"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Access Token</label>
                <input
                  type="password"
                  value={directTokenInput}
                  onChange={(e) => setDirectTokenInput(e.target.value)}
                  placeholder="粘贴该机器的 TailDeck Access Token"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                />
              </div>
            </div>
          )}

          {loginError && (
            <div className="mt-3 rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
              {loginError}
            </div>
          )}

          <button
            disabled={loginBusy}
            onClick={() => void handleHubLogin()}
            className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-sky-600 py-2.5 text-sm font-semibold text-white shadow hover:bg-sky-500 disabled:opacity-50"
          >
            <KeyRound className="h-4 w-4" />
            {loginBusy ? '正在验证并签发设备令牌...' : loginTab === 'direct' ? '直连工作台' : '连接 TailDeck Hub'}
          </button>

          <div className="mt-4 flex items-center justify-center gap-1.5 text-[11px] text-slate-500">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
            <span>完全自托管 · 手机免开 Tailscale · 支持任意个人 VPS 与域名</span>
          </div>
        </div>
      </div>
    );
  }

  // Hub Dashboard: online TailDeck workstations + all online machines
  const onlineCount = nodes.filter((n) => n.online).length;
  const taildeckNodes = nodes.filter(
    (n) => n.taildeckReachable || ['macos', 'darwin', 'windows', 'win32'].includes(n.os.toLowerCase())
  );

  return (
    <div className="h-dvh-screen flex flex-col overflow-hidden bg-[#0b0f17] text-slate-100">
      {/* Header */}
      <header className="safe-top shrink-0 border-b border-slate-800/90 bg-[#0e1420] px-3 py-2.5">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 to-indigo-600 shadow">
              <Sparkles className="h-4 w-4 text-white" />
            </div>
            <div className="leading-tight">
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold text-white">TailDeck Hub</span>
                <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] text-emerald-300">
                  {onlineCount}/{nodes.length} 在线
                </span>
              </div>
              <div className="max-w-[200px] truncate font-mono text-[10px] text-slate-400 sm:max-w-xs">
                {hubBaseUrl || window.location.origin}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              onClick={() => setFileBrowserTarget({})}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25"
              title="浏览与跨机器传输 Tailscale 局域网文件"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">文件中心</span>
            </button>
            <button
              onClick={() => setOtaOpen(true)}
              className="relative inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/25"
              title={otaUpdateVersion ? `发现新版本 v${otaUpdateVersion}，点击更新` : '检查更新与 OTA 升级'}
            >
              <ArrowUpCircle className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">升级</span>
              {otaUpdateVersion && (
                <span className="absolute -right-1 -top-1 flex h-2.5 w-2.5">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400 ring-2 ring-[#0c111b]" />
                </span>
              )}
            </button>
            <button
              onClick={() => setAddNodeOpen(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/25"
              title="手动添加自定义机器（支持非 Tailscale / WireGuard / 公网 VPS）"
            >
              <Plus className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">添加机器</span>
            </button>
            <button
              onClick={() => void loadNodes(true)}
              disabled={loadingNodes}
              className="rounded-lg border border-slate-700/80 bg-slate-900 p-2 text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-50"
              title="重新扫描在线机器"
            >
              <RefreshCw className={`h-4 w-4 ${loadingNodes ? 'animate-spin' : ''}`} />
            </button>
            <button
              onClick={() => setThemeOpen(true)}
              className="rounded-lg border border-slate-700/80 bg-slate-900 p-2 text-slate-300 hover:bg-slate-800 hover:text-white"
              title="外观主题"
            >
              <Palette className="h-4 w-4 text-sky-400" />
            </button>
            <button
              onClick={() => void openDevicesModal()}
              className="rounded-lg border border-slate-700/80 bg-slate-900 p-2 text-slate-300 hover:bg-slate-800 hover:text-white"
              title="设备配对与管理"
            >
              <Smartphone className="h-4 w-4 text-emerald-400" />
            </button>
            <button
              onClick={handleLogout}
              className="rounded-lg border border-slate-700/80 bg-slate-900 p-2 text-slate-400 hover:bg-rose-950/60 hover:text-rose-300"
              title="切换服务器 / 退出登录"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="mx-auto mt-2 flex max-w-4xl items-center justify-between gap-2 text-[11px]">
          <button
            type="button"
            role="switch"
            aria-checked={autoRefresh}
            onClick={() => {
              setAutoRefreshFailed(false);
              setAutoRefresh((prev) => !prev);
            }}
            className={`inline-flex items-center gap-2 rounded-lg py-1 pr-1 ${
              autoRefresh ? 'text-sky-200' : 'text-slate-400 hover:text-slate-200'
            }`}
            title="每 15 秒静默刷新机器状态；页面隐藏、打开终端或弹窗时自动暂停"
          >
            <span
              className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${
                autoRefresh ? 'bg-sky-500' : 'bg-slate-700'
              }`}
            >
              <span
                className={`absolute left-0.5 top-0.5 h-3 w-3 rounded-full bg-white transition-transform ${
                  autoRefresh ? 'translate-x-3' : ''
                }`}
              />
            </span>
            15s 自动刷新
          </button>
          {autoRefresh && autoRefreshFailed ? (
            <span className="text-amber-300">自动刷新失败，稍后重试</span>
          ) : (
            lastRefreshedAt && (
              <span className="font-mono text-[10px] text-slate-500">
                更新于 {lastRefreshedAt.toLocaleTimeString('zh-CN', { hour12: false })}
              </span>
            )
          )}
        </div>
      </header>

      {/* Scrollable Body */}
      <main className="safe-bottom min-h-0 flex-1 overflow-y-auto px-3 py-4">
        <div className="mx-auto max-w-4xl space-y-5">
          {dashError && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3.5 py-2.5 text-xs text-rose-200">
              {dashError}
            </div>
          )}

          {/* Section 1: TailDeck Workstations */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
                <Laptop className="h-3.5 w-3.5 text-sky-400" />
                TailDeck 开发工作站
              </div>
              <span className="text-[11px] text-slate-500">完整项目 · 对话 · 审批 · Diff</span>
            </div>

            {taildeckNodes.length === 0 ? (
              <div className="rounded-xl border border-slate-800/80 bg-[#111827]/70 p-4 text-xs text-slate-400">
                暂未发现运行中的 TailDeck 工作站。启动本地电脑的 <code className="text-sky-300">taildeck start</code> 后点击右上角刷新即可自动出现。
              </div>
            ) : (
              <div className="grid gap-2.5 sm:grid-cols-2">
                {taildeckNodes.map((node) => (
                  <div
                    key={`td-${node.id}`}
                    className={`rounded-xl border p-3.5 transition ${
                      node.taildeckReachable
                        ? 'border-sky-500/40 bg-gradient-to-br from-[#121c2e] to-[#0f1726]'
                        : 'border-slate-800/80 bg-[#101624]/70 opacity-75'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              node.taildeckReachable
                                ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]'
                                : node.online
                                  ? 'bg-amber-400'
                                  : 'bg-slate-600'
                            }`}
                          />
                          <span className="truncate text-sm font-semibold text-white">{node.name}</span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                            {node.os}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-400">
                          <span>{node.tailscaleIp}:{node.taildeckPort}</span>
                          {node.latencyMs !== undefined && <span className="text-emerald-400">{node.latencyMs}ms</span>}
                          {!node.hasToken && node.taildeckReachable && (
                            <span className="rounded bg-amber-500/15 px-1.5 text-[10px] text-amber-300">需配 Token</span>
                          )}
                        </div>
                      </div>
                      <button
                        onClick={() => openNodeEditor(node)}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
                        title="配置节点 Token / 端口 / SSH"
                      >
                        <Settings2 className="h-4 w-4" />
                      </button>
                    </div>

                    <NodeActivityBadges node={node} />

                    <div className="mt-3 flex items-center gap-2">
                      <button
                        disabled={!node.taildeckReachable}
                        onClick={() => openTailDeckNode(node)}
                        className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500"
                      >
                        <Cloud className="h-3.5 w-3.5" />
                        {node.taildeckReachable
                          ? '进入 TailDeck 工作台'
                          : node.online
                            ? '机器在线（未启动 TailDeck）'
                            : '当前离线'}
                        {node.taildeckReachable && <ChevronRight className="h-3.5 w-3.5" />}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Section 2: All Tailscale & Custom Online Machines (Direct Terminal & Telemetry) */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
                <Server className="h-3.5 w-3.5 text-emerald-400" />
                全部在线机器 & 直连终端
              </div>
              <span className="text-[11px] text-slate-500">本地关机也能直连在线服务器</span>
            </div>

            <div className="space-y-2.5">
              {nodes.map((node) => {
                const m = metricsByNode[node.id];
                const isProbing = probingNodeId === node.id;
                return (
                  <div
                    key={node.id}
                    className={`rounded-xl border p-3.5 ${
                      node.online
                        ? 'border-slate-800 bg-[#111827]'
                        : 'border-slate-800/60 bg-[#0d121d] opacity-65'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              node.online ? 'bg-emerald-400' : 'bg-slate-600'
                            }`}
                          />
                          <span className="font-semibold text-slate-100">{node.name}</span>
                          {node.isSelf && (
                            <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] text-indigo-300">
                              Hub 网关机
                            </span>
                          )}
                          {node.isCustom && (
                            <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] text-sky-300">
                              自定义
                            </span>
                          )}
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                            {node.os}
                          </span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[11px] text-slate-400">
                          <span>{node.sshUser}@{node.tailscaleIp}</span>
                          {node.hostname && node.hostname !== node.name && <span>({node.hostname})</span>}
                          {node.latencyMs !== undefined && <span className="text-emerald-400">{node.latencyMs}ms</span>}
                          {!node.online && node.lastSeen && (
                            <span>上次在线: {new Date(node.lastSeen).toLocaleString()}</span>
                          )}
                        </div>
                        <NodeActivityBadges node={node} />
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {node.taildeckReachable && (
                          <button
                            onClick={() => openTailDeckNode(node)}
                            className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/25"
                          >
                            <Monitor className="h-3.5 w-3.5" />
                            工作台
                          </button>
                        )}
                        <button
                          disabled={!node.online || (!node.isSelf && !node.sshReachable && !(node.taildeckReachable && node.hasToken))}
                          onClick={() => setFileBrowserTarget({ leftNodeId: node.id })}
                          className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                          title="浏览并传输该机器上的文件"
                        >
                          <FolderOpen className="h-3.5 w-3.5" />
                          文件
                        </button>
                        <button
                          disabled={!node.online || (!node.isSelf && !node.sshReachable)}
                          onClick={() => setTerminalTarget({ node, mode: 'shell' })}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/90 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500"
                        >
                          <TerminalIcon className="h-3.5 w-3.5" />
                          终端
                        </button>
                        <button
                          disabled={!node.online || (!node.isSelf && !node.sshReachable)}
                          onClick={() => setTerminalTarget({ node, mode: 'claude' })}
                          className="inline-flex items-center gap-1 rounded-lg border border-violet-500/40 bg-violet-500/15 px-2.5 py-1.5 text-xs font-medium text-violet-200 hover:bg-violet-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          Claude
                        </button>
                        <button
                          disabled={!node.online || isProbing || Boolean(killingKey?.startsWith(`${node.id}:`))}
                          onClick={() => void handleProbeMetrics(node)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-40"
                        >
                          <Activity className={`h-3.5 w-3.5 ${isProbing ? 'animate-spin' : ''}`} />
                          巡检
                        </button>
                        <button
                          onClick={() => openNodeEditor(node)}
                          className="rounded-lg border border-slate-700/80 bg-slate-900 p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
                          title="节点设置"
                        >
                          <Settings2 className="h-3.5 w-3.5" />
                        </button>
                        {node.isCustom && (
                          <button
                            onClick={() => void handleDeleteCustomNode(node)}
                            className="rounded-lg border border-slate-700/80 bg-slate-900 p-1.5 text-rose-400 hover:bg-rose-500/20"
                            title="移除自定义机器"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    {m && (
                      <div className="mt-2.5 rounded-lg border border-slate-800/90 bg-[#0b101b] p-2.5 text-[11px]">
                        {m.error ? (
                          <div className="space-y-2 text-rose-300">
                            <div>{m.error}</div>
                            {(m.sshPublicKey || sshPublicKey) && (
                              <button
                                onClick={() =>
                                  copyText(
                                    `ssh-${node.id}`,
                                    `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${m.sshPublicKey || sshPublicKey}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`
                                  )
                                }
                                className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-1 font-mono text-[10px] text-sky-300 hover:bg-slate-700"
                              >
                                {copiedId === `ssh-${node.id}` ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                                复制一条命令授权 Hub 免密 SSH
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-slate-300">
                            {m.osPretty && <span>{m.osPretty} ({m.arch})</span>}
                            {m.loadAvg && <span>Load: {m.loadAvg}</span>}
                            {m.memSummary && <span>Mem: {m.memSummary}</span>}
                            {m.diskAvail && (
                              <span>
                                磁盘剩 <strong className="text-emerald-300">{m.diskAvail}</strong> ({m.diskPct ?? 0}%)
                              </span>
                            )}
                            {m.claudeVersion && <span className="text-sky-300">Claude: {m.claudeVersion}</span>}
                            {m.codexVersion && <span className="text-violet-300">Codex: {m.codexVersion}</span>}
                            {m.tmuxVersion && <span className="text-slate-400">{m.tmuxVersion}</span>}
                          </div>
                        )}
                      </div>
                    )}

                    {m?.agentProcesses && (
                      <NodeProcessGuard
                        nodeId={node.id}
                        sshUser={m.user || node.sshUser}
                        processes={m.agentProcesses}
                        killingKey={killingKey}
                        disabled={killingKey !== null || isProbing}
                        onKill={(proc) => handleKillProcess(node, proc)}
                        onKillOrphans={(count) => handleKillOrphans(node, count)}
                      />
                    )}

                    {killNotices[node.id] && (
                      <div
                        role="status"
                        className={`mt-1.5 break-words text-[11px] ${KILL_NOTICE_CLASS[killNotices[node.id].tone]}`}
                      >
                        {killNotices[node.id].text}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      </main>

      {/* Add Custom Machine Modal */}
      {addNodeOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl border border-slate-700/80 bg-[#0e1420] p-4 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <div className="font-semibold text-white">添加自定义机器</div>
              <button onClick={() => setAddNodeOpen(false)} className="rounded p-1 text-slate-400 hover:bg-slate-800">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block text-slate-400">显示名称</label>
                <input
                  value={addLabel}
                  onChange={(e) => setAddLabel(e.target.value)}
                  placeholder="例如：My Dev VPS / Office Linux"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white focus:border-sky-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-400">IP 地址或主机名（支持内网 / WireGuard / Tailscale / 公网 IP）</label>
                <input
                  value={addHost}
                  onChange={(e) => setAddHost(e.target.value)}
                  placeholder="例如：10.0.0.15 或 100.x.x.x"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-white focus:border-sky-500 focus:outline-none"
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="mb-1 block text-slate-400">系统</label>
                  <select
                    value={addOs}
                    onChange={(e) => setAddOs(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2 py-2 text-white"
                  >
                    <option value="linux">Linux</option>
                    <option value="macOS">macOS</option>
                    <option value="windows">Windows</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">SSH 用户</label>
                  <input
                    value={addSshUser}
                    onChange={(e) => setAddSshUser(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 font-mono text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">SSH 端口</label>
                  <input
                    value={addSshPort}
                    onChange={(e) => setAddSshPort(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 font-mono text-white"
                  />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="mb-1 block text-slate-400">TailDeck 端口</label>
                  <input
                    value={addTdPort}
                    onChange={(e) => setAddTdPort(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 font-mono text-white"
                  />
                </div>
                <div className="col-span-2">
                  <label className="mb-1 block text-slate-400">TailDeck Token（可选）</label>
                  <input
                    type="password"
                    value={addTdToken}
                    onChange={(e) => setAddTdToken(e.target.value)}
                    placeholder="运行 TailDeck 时填写"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 font-mono text-white"
                  />
                </div>
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setAddNodeOpen(false)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                取消
              </button>
              <button
                disabled={addingNode || !addHost.trim()}
                onClick={() => void handleAddCustomNode()}
                className="rounded-lg bg-sky-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
              >
                {addingNode ? '添加中...' : '添加机器'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Node Configuration Modal */}
      {editingNode && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl border border-slate-700/80 bg-[#0e1420] p-4 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <div className="font-semibold text-white">节点设置 · {editingNode.id}</div>
              <button onClick={() => setEditingNode(null)} className="rounded p-1 text-slate-400 hover:bg-slate-800">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block text-slate-400">显示名称</label>
                <input
                  value={nodeLabelInput}
                  onChange={(e) => setNodeLabelInput(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white focus:border-sky-500 focus:outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-slate-400">TailDeck 端口</label>
                  <input
                    value={nodePortInput}
                    onChange={(e) => setNodePortInput(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">SSH 用户名</label>
                  <input
                    value={nodeSshUserInput}
                    onChange={(e) => setNodeSshUserInput(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-slate-400">SSH 端口</label>
                  <input
                    value={nodeSshPortInput}
                    onChange={(e) => setNodeSshPortInput(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
                <div className="flex items-end pb-2 text-[11px] text-slate-400">
                  IP: <span className="ml-1 font-mono text-slate-200">{editingNode.tailscaleIp}</span>
                </div>
              </div>
              <div>
                <label className="mb-1 block text-slate-400">
                  该节点的 TailDeck Access Token {editingNode.hasToken ? '（已保存，留空不修改）' : '（首次连接必填）'}
                </label>
                <input
                  type="password"
                  value={nodeTokenInput}
                  onChange={(e) => setNodeTokenInput(e.target.value)}
                  placeholder={editingNode.hasToken ? '••••••••（留空保持不变）' : '粘贴该机器 config.json 中的 accessToken'}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-white focus:border-sky-500 focus:outline-none"
                />
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setEditingNode(null)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                取消
              </button>
              <button
                disabled={savingNode}
                onClick={() => void handleSaveNode()}
                className="rounded-lg bg-sky-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
              >
                {savingNode ? '保存中...' : '保存配置'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Devices & Pairing Modal */}
      {devicesOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-slate-700/80 bg-[#0e1420] shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
              <div className="flex items-center gap-2 font-semibold text-white">
                <Smartphone className="h-4 w-4 text-emerald-400" />
                移动设备配对与令牌管理
              </div>
              <button onClick={() => setDevicesOpen(false)} className="rounded p-1 text-slate-400 hover:bg-slate-800">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
              <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-medium text-sky-200">新设备一次性配对码</span>
                  <button
                    onClick={async () => {
                      const pair = await hubApi.createPairingCode();
                      setGeneratedPair(pair);
                    }}
                    className="rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-500"
                  >
                    生成配对码
                  </button>
                </div>
                {generatedPair ? (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between rounded-lg bg-slate-950/90 px-3 py-2">
                      <span className="font-mono text-base font-bold tracking-wider text-white">
                        {generatedPair.code}
                      </span>
                      <button
                        onClick={() => copyText('pair-code', generatedPair.code)}
                        className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-1 text-[11px] text-sky-300"
                      >
                        {copiedId === 'pair-code' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        复制配对码
                      </button>
                    </div>
                    {generatedPair.pairUri && (
                      <button
                        onClick={() => copyText('pair-uri', generatedPair.pairUri)}
                        className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-sky-500/40 bg-slate-950/80 px-3 py-1.5 font-mono text-[11px] text-sky-200 hover:bg-slate-900"
                      >
                        {copiedId === 'pair-uri' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                        复制一键配对串（含域名 + 配对码）
                      </button>
                    )}
                    <div className="text-[10px] text-slate-400">
                      有效期 10 分钟，单次使用后即失效。在新手机 APK 粘贴配对串可自动填好域名并完成授权。
                    </div>
                  </div>
                ) : (
                  <div className="text-[11px] text-slate-400">
                    点击右上角生成一次性配对码，用于授权其他手机或平板，无需暴露主密钥。
                  </div>
                )}
              </div>

              {sshPublicKey && (
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="font-medium text-slate-200">TailDeck Hub SSH 公钥</span>
                    <button
                      onClick={() => copyText('hub-pubkey', sshPublicKey)}
                      className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-0.5 text-[10px] text-sky-300"
                    >
                      {copiedId === 'hub-pubkey' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      复制公钥
                    </button>
                  </div>
                  <div className="break-all font-mono text-[10px] text-slate-400">{sshPublicKey}</div>
                </div>
              )}

              <div className="space-y-1.5">
                <div className="font-medium text-slate-300">已授权设备 ({devices.length})</div>
                {devices.length === 0 ? (
                  <div className="text-slate-500">暂无已授权设备记录。</div>
                ) : (
                  devices.map((d) => (
                    <div
                      key={d.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-slate-100">{d.name}</div>
                        <div className="font-mono text-[10px] text-slate-400">
                          {d.platform} · 最近活跃 {new Date(d.lastUsedAt).toLocaleString()}
                        </div>
                      </div>
                      <button
                        onClick={async () => {
                          const res = await hubApi.revokeDevice(d.id);
                          setDevices(res.devices);
                        }}
                        className="rounded p-1.5 text-rose-400 hover:bg-rose-500/20"
                        title="吊销此设备访问权限"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Direct SSH Terminal Overlay */}
      <Suspense fallback={null}>
        {terminalTarget && (
          <HubDirectTerminal
            node={terminalTarget.node}
            initialMode={terminalTarget.mode}
            onClose={() => setTerminalTarget(null)}
          />
        )}
        {themeOpen && (
          <ThemeStudioModal
            open={themeOpen}
            onClose={() => setThemeOpen(false)}
            pref={themePref}
            onChange={(next) => {
              setThemePref(next);
              saveThemePref(next);
              applyThemeToDocument(next);
            }}
          />
        )}
        {fileBrowserTarget && (
          <FileTransferModal
            open={Boolean(fileBrowserTarget)}
            onClose={() => setFileBrowserTarget(null)}
            scope="hub"
            initialLeftNodeId={fileBrowserTarget.leftNodeId}
          />
        )}
        {otaOpen && (
          <OtaUpdateModal
            open={otaOpen}
            onClose={() => setOtaOpen(false)}
            scope="hub"
            currentVersion={__TAILDECK_VERSION__}
          />
        )}
      </Suspense>
    </div>
  );
};
