import React, { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowUpCircle,
  BookMarked,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Cloud,
  Command,
  Copy,
  Cpu,
  Download,
  FileCode2,
  FolderGit2,
  FolderOpen,
  GitBranch,
  HardDrive,
  Image as ImageIcon,
  Laptop,
  Layers,
  ListOrdered,
  Lock,
  MessageSquare,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal as TerminalIcon,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AgentEngine,
  AgentRoleConfig,
  FileTransferJob,
  HostMetrics,
  HubNodeInfo,
  LocalRunInfo,
  MessageRecord,
  PendingApproval,
  PermissionPolicy,
  PipelineRunRecord,
  PortForwardInfo,
  ProjectFileEntry,
  ProjectInfo,
  PromptTemplate,
  QueuedPromptItem,
  ReasoningEffort,
  SearchHit,
  SyncBackendMode,
  SyncSessionInfo,
  ThemePreference,
  ThreadRecord,
  WsServerEvent,
} from '@taildeck/shared';
import { buildRemoteDevPath, sanitizeSlug } from '@taildeck/shared';
import { api, buildWsUrl, createOtaClient, type BootstrapPayload, NodeTokenRequiredError, UnauthorizedError } from './api';
import type { CommandAction } from './components/CommandPalette';
import { GitPanel } from './components/GitPanel';
import { MarkdownRenderer } from './components/MarkdownRenderer';
import { formatFriendlyError } from './lib/errorHints';
import { encodeImageForUpload } from './lib/encodeImage';
import { notifyNativeOtaReady } from './lib/ota';
import {
  applyThemeToDocument,
  getThemeById,
  loadSavedThemePref,
  TAILDECK_THEMES,
} from './lib/themes';

// Code-split heavy panes & modals for crisp initial load (<250KB)
const TerminalPane = lazy(() => import('./components/TerminalPane').then((m) => ({ default: m.TerminalPane })));
const OpsModal = lazy(() => import('./components/OpsModal').then((m) => ({ default: m.OpsModal })));
const NewProjectModal = lazy(() =>
  import('./components/NewProjectModal').then((m) => ({ default: m.NewProjectModal }))
);
const CommandPalette = lazy(() => import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette })));
const AgentHubModal = lazy(() => import('./components/AgentHubModal').then((m) => ({ default: m.AgentHubModal })));
const MissionControlModal = lazy(() =>
  import('./components/MissionControlModal').then((m) => ({ default: m.MissionControlModal }))
);
const ThemeStudioModal = lazy(() =>
  import('./components/ThemeStudioModal').then((m) => ({ default: m.ThemeStudioModal }))
);
const FileTransferModal = lazy(() =>
  import('./components/FileTransferModal').then((m) => ({ default: m.FileTransferModal }))
);
const OtaUpdateModal = lazy(() =>
  import('./components/OtaUpdateModal').then((m) => ({ default: m.OtaUpdateModal }))
);

interface Toast {
  id: number;
  message: string;
  hint?: string;
  level: 'info' | 'success' | 'warn' | 'error';
}

interface MentionOption {
  kind: 'role' | 'agent' | 'file';
  label: string;
  insertText: string;
  detail: string;
  roleId?: string;
  hostId?: string;
  engine?: AgentEngine;
  permissionPolicy?: PermissionPolicy;
}

const ROLE_CHIP_STYLES: Record<AgentRoleConfig['color'], { active: string; idle: string }> = {
  sky: {
    active: 'bg-sky-500/25 text-sky-200 ring-1 ring-sky-400/70',
    idle: 'bg-slate-900 text-sky-300/80 hover:bg-slate-800',
  },
  emerald: {
    active: 'bg-emerald-500/25 text-emerald-200 ring-1 ring-emerald-400/70',
    idle: 'bg-slate-900 text-emerald-300/80 hover:bg-slate-800',
  },
  amber: {
    active: 'bg-amber-500/25 text-amber-200 ring-1 ring-amber-400/70',
    idle: 'bg-slate-900 text-amber-300/80 hover:bg-slate-800',
  },
  violet: {
    active: 'bg-violet-500/25 text-violet-200 ring-1 ring-violet-400/70',
    idle: 'bg-slate-900 text-violet-300/80 hover:bg-slate-800',
  },
  rose: {
    active: 'bg-rose-500/25 text-rose-200 ring-1 ring-rose-400/70',
    idle: 'bg-slate-900 text-rose-300/80 hover:bg-slate-800',
  },
};

function upsertThread(list: ThreadRecord[], thread: ThreadRecord): ThreadRecord[] {
  const exists = list.some((t) => t.id === thread.id);
  const next = exists ? list.map((t) => (t.id === thread.id ? thread : t)) : [thread, ...list];
  return next.sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

function upsertPipeline(list: PipelineRunRecord[], pipeline: PipelineRunRecord): PipelineRunRecord[] {
  const exists = list.some((p) => p.id === pipeline.id);
  return exists ? list.map((p) => (p.id === pipeline.id ? pipeline : p)) : [pipeline, ...list];
}

function formatImageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

// Memoized message card so live streaming tokens never re-render historical messages
const MessageItem = memo(function MessageItem({
  m,
  expanded,
  onToggleExpand,
  onFileClick,
  onSwitchPolicy,
}: {
  m: MessageRecord;
  expanded: boolean;
  onToggleExpand: (id: string) => void;
  onFileClick: (filePath: string) => void;
  onSwitchPolicy?: (policy: PermissionPolicy) => void;
}) {
  if (m.role === 'user') {
    const attachments = Array.isArray(m.meta?.attachments) ? (m.meta?.attachments as string[]) : [];
    const images = Array.isArray(m.meta?.images) ? (m.meta?.images as string[]) : [];
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-br-sm border border-sky-500/30 bg-sky-600/20 px-3.5 py-2.5 text-sm text-slate-100">
          {Boolean(m.meta?.mention) && (
            <div className="mb-1 flex items-center gap-1.5 font-mono text-[10px] text-sky-300">
              <span>{String(m.meta?.mention)}</span>
              {Boolean(m.meta?.roleName) && (
                <span className="rounded bg-violet-500/25 px-1.5 py-0.2 text-violet-200">
                  {String(m.meta?.roleName)}
                </span>
              )}
            </div>
          )}
          {(attachments.length > 0 || images.length > 0) && (
            <div className="mb-1.5 flex flex-wrap gap-1">
              {attachments.map((f) => (
                <button
                  key={f}
                  onClick={() => onFileClick(f)}
                  className="inline-flex items-center gap-1 rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px] text-sky-200 hover:bg-sky-500/35"
                >
                  <FileCode2 className="h-2.5 w-2.5" />
                  {f}
                </button>
              ))}
              {images.map((img) => (
                <span
                  key={img}
                  className="inline-flex items-center gap-1 rounded bg-indigo-500/25 px-1.5 py-0.5 font-mono text-[10px] text-indigo-200"
                >
                  <ImageIcon className="h-2.5 w-2.5" />
                  {img}
                </span>
              ))}
            </div>
          )}
          <div className="whitespace-pre-wrap">{m.content}</div>
        </div>
      </div>
    );
  }

  if (m.kind === 'thinking') {
    return (
      <div className="rounded-lg border border-slate-800/70 bg-slate-900/40 px-3 py-1.5 text-xs">
        <button
          onClick={() => onToggleExpand(m.id)}
          className="flex items-center gap-1 text-slate-400 hover:text-slate-200"
        >
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          思考过程 ({m.content.length} 字)
        </button>
        {expanded && <pre className="mt-1.5 whitespace-pre-wrap font-mono text-[11px] text-slate-400">{m.content}</pre>}
      </div>
    );
  }

  if (m.kind === 'tool_use' || m.kind === 'tool_result') {
    return (
      <div className="rounded-lg border border-slate-800/80 bg-[#0e1524] px-3 py-1.5 text-xs">
        <button
          onClick={() => onToggleExpand(m.id)}
          className="flex w-full items-center justify-between gap-2 text-left"
        >
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-sky-300">
            <Wrench className="h-3 w-3" />
            {m.kind === 'tool_use' ? `调用工具: ${m.content}` : `工具输出 (${m.content.length} 字符)`}
          </span>
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-slate-500" />
          )}
        </button>
        {expanded && (
          <pre className="mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-slate-950/90 p-2 font-mono text-[11px] text-slate-300">
            {m.kind === 'tool_use' && m.meta?.input ? JSON.stringify(m.meta.input, null, 2) : m.content}
          </pre>
        )}
      </div>
    );
  }

  if (m.kind === 'result' && Boolean(m.meta?.hasPermissionDenials)) {
    return (
      <div className="rounded-lg border border-amber-500/40 bg-amber-950/35 px-3 py-2 text-xs text-amber-100">
        <div className="flex items-start gap-2">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <pre className="whitespace-pre-wrap font-mono text-[11px] leading-relaxed">{m.content}</pre>
            {onSwitchPolicy && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <button
                  onClick={() => onSwitchPolicy('host-approve')}
                  className="rounded bg-amber-600/80 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-amber-500"
                >
                  切换为 host-approve（交互审批）
                </button>
                <button
                  onClick={() => onSwitchPolicy('bypass')}
                  className="rounded border border-amber-500/40 bg-slate-900/70 px-2 py-0.5 text-[10px] text-amber-200 hover:bg-slate-800"
                >
                  切换为 bypass（仅限隔离 dev VPS）
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (m.kind === 'result' || m.kind === 'system' || m.kind === 'approval_request' || m.kind === 'approval_response') {
    return (
      <div className="flex items-center justify-center">
        <span className="rounded-full border border-slate-800 bg-slate-900/90 px-3 py-1 font-mono text-[11px] text-slate-400">
          {m.content}
        </span>
      </div>
    );
  }

  if (m.kind === 'error') {
    const friendly = formatFriendlyError(m.content);
    return (
      <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
        <div className="min-w-0 flex-1 space-y-1">
          <pre className="whitespace-pre-wrap font-mono">{friendly.message}</pre>
          {friendly.hint && <div className="text-[11px] text-amber-300/90">建议：{friendly.hint}</div>}
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-2xl rounded-bl-sm border border-slate-800/90 bg-[#111827] px-4 py-3 text-sm leading-6 text-slate-100">
      <MarkdownRenderer content={m.content} onFileClick={onFileClick} />
    </div>
  );
});

interface AppProps {
  hubNode?: HubNodeInfo | null;
  onOpenHub?: () => void;
  onConfigureHubNodeToken?: () => void;
}

export default function App({ hubNode, onOpenHub, onConfigureHubNodeToken }: AppProps = {}) {
  const [authRequired, setAuthRequired] = useState(false);
  const [nodeTokenMissing, setNodeTokenMissing] = useState<string | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [boot, setBoot] = useState<BootstrapPayload | null>(null);
  const [loading, setLoading] = useState(true);

  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [, setSyncs] = useState<SyncSessionInfo[]>([]);
  const [threads, setThreads] = useState<ThreadRecord[]>([]);
  const [metrics, setMetrics] = useState<HostMetrics[]>([]);
  const [templates, setTemplates] = useState<PromptTemplate[]>([]);
  const [roles, setRoles] = useState<AgentRoleConfig[]>([]);
  const [pipelines, setPipelines] = useState<PipelineRunRecord[]>([]);
  const [portForwards, setPortForwards] = useState<PortForwardInfo[]>([]);
  const [detectedPorts, setDetectedPorts] = useState<Array<{ hostId: string; port: number }>>([]);
  const [localRuns, setLocalRuns] = useState<Array<LocalRunInfo & { output: string }>>([]);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [activeWorktreePath, setActiveWorktreePath] = useState<string | undefined>(undefined);
  const [activeWorktreeSlug, setActiveWorktreeSlug] = useState<string | undefined>(undefined);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [streamingDraft, setStreamingDraft] = useState<{ text: string; thinking: string }>({ text: '', thinking: '' });
  const [elapsedSec, setElapsedSec] = useState(0);

  const [centerMode, setCenterMode] = useState<'chat' | 'terminal'>('chat');
  const [mobileTab, setMobileTab] = useState<'projects' | 'chat' | 'terminal' | 'git'>('chat');
  const [opsOpen, setOpsOpen] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [agentHubOpen, setAgentHubOpen] = useState(false);
  const [agentHubTab, setAgentHubTab] = useState<'tools' | 'roles' | 'analytics'>('tools');
  const [missionOpen, setMissionOpen] = useState(false);
  const [missionTab, setMissionTab] = useState<'pipelines' | 'memory'>('pipelines');
  const [themeOpen, setThemeOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [otaOpen, setOtaOpen] = useState(false);
  const [otaUpdateVersion, setOtaUpdateVersion] = useState<string | null>(null);
  const [liveTransferJob, setLiveTransferJob] = useState<FileTransferJob | null>(null);
  const [activityOpen, setActivityOpen] = useState(false);
  const [queuesByThread, setQueuesByThread] = useState<Record<string, QueuedPromptItem[]>>({});
  const [themePref, setThemePref] = useState<ThemePreference>(() => loadSavedThemePref());
  const [creatingThread, setCreatingThread] = useState(false);

  // Resizable & collapsible desktop panes
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [leftWidth, setLeftWidth] = useState(() => Number(localStorage.getItem('td_left_w')) || 280);
  const [rightWidth, setRightWidth] = useState(() => Number(localStorage.getItem('td_right_w')) || 420);

  // Thread inline rename
  const [editingThreadId, setEditingThreadId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');

  // Composer state + @ autocomplete + file & image attachments + roles + sync mode
  const [prompt, setPrompt] = useState('');
  const [attachments, setAttachments] = useState<string[]>([]);
  const [attachedImages, setAttachedImages] = useState<Array<{ path: string; fileName: string; previewUrl: string }>>([]);
  const [keepOriginalImage, setKeepOriginalImage] = useState(false);
  const [selectedHostId, setSelectedHostId] = useState('');
  const [selectedEngine, setSelectedEngine] = useState<AgentEngine>('claude');
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedEffort, setSelectedEffort] = useState<ReasoningEffort | ''>('');
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [permissionPolicy, setPermissionPolicy] = useState<PermissionPolicy>('acceptEdits');
  const [syncMode, setSyncMode] = useState<SyncBackendMode>('mutagen');
  const [injectMemory, setInjectMemory] = useState(true);
  const [withGitSync, setWithGitSync] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [newTplName, setNewTplName] = useState('');
  const [projectFilesCache, setProjectFilesCache] = useState<ProjectFileEntry[]>([]);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  // Right panel file focus
  const [focusFile, setFocusFile] = useState<string | null>(null);

  // Search state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);

  // UI feedback & smart scroll
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [gitRefreshTrigger, setGitRefreshTrigger] = useState(0);
  const [expandedBlocks, setExpandedBlocks] = useState<Record<string, boolean>>({});
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const selectedThreadRef = useRef<string | null>(null);
  selectedThreadRef.current = selectedThreadId;
  const nearBottomRef = useRef(true);
  const attachedImagesRef = useRef(attachedImages);
  attachedImagesRef.current = attachedImages;
  const skipNextThreadImageClearRef = useRef(false);

  useEffect(() => {
    return () => {
      for (const img of attachedImagesRef.current) {
        URL.revokeObjectURL(img.previewUrl);
      }
    };
  }, []);

  useEffect(() => {
    setAttachedImages((prev) => {
      if (prev.length === 0) return prev;
      for (const img of prev) {
        URL.revokeObjectURL(img.previewUrl);
      }
      return [];
    });
  }, [selectedProjectId]);

  useEffect(() => {
    if (skipNextThreadImageClearRef.current) {
      skipNextThreadImageClearRef.current = false;
      return;
    }
    setAttachedImages((prev) => {
      if (prev.length === 0) return prev;
      for (const img of prev) {
        URL.revokeObjectURL(img.previewUrl);
      }
      return [];
    });
  }, [selectedThreadId]);

  const toast = useCallback((message: string, level: 'info' | 'success' | 'warn' | 'error' = 'info') => {
    const parsed = level === 'error' ? formatFriendlyError(message) : { message };
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-3), { id, message: parsed.message, hint: parsed.hint, level }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, level === 'error' ? 6000 : 3800);
  }, []);

  // Confirm healthy WebView boot for Android OTA Watchdog
  useEffect(() => {
    void notifyNativeOtaReady();
  }, []);

  // Silent background OTA check on workstation boot (when autoCheck is not disabled)
  useEffect(() => {
    if (!boot || boot.config.ota?.autoCheck === false) return;
    let cancelled = false;
    void createOtaClient('workstation')
      .check({ force: false, currentVersion: boot.version || __TAILDECK_VERSION__ })
      .then((res) => {
        if (!cancelled) {
          setOtaUpdateVersion(res.updateAvailable ? res.latestVersion : null);
        }
      })
      .catch(() => {
        // Non-fatal silent background check
      });
    return () => {
      cancelled = true;
    };
  }, [boot?.version, boot?.config.ota?.autoCheck, boot?.config.ota?.githubRepo, boot?.config.ota?.customManifestUrl]);

  const loadBootstrap = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.bootstrap();
      setAuthRequired(false);
      setBoot(data);
      setProjects(data.projects);
      setSyncs(data.syncs);
      setThreads(data.threads);
      setTemplates(data.templates);
      setRoles(data.roles || []);
      setPipelines(data.pipelines || []);
      setPortForwards(data.portForwards || []);
      setMetrics(data.hostMetrics);
      setPendingApprovals(data.pendingApprovals);
      setLocalRuns(data.localRuns);
      setWithGitSync(data.config.defaultWithGit);
      if (data.config.theme?.id) {
        setThemePref(data.config.theme);
        applyThemeToDocument(data.config.theme);
      }

      if (data.config.hosts.length > 0) {
        setSelectedHostId((prev) =>
          data.config.hosts.some((h) => h.id === prev) ? prev : data.config.hosts[0].id
        );
      }

      if (data.projects.length > 0) {
        const firstProj = data.projects[0];
        setSelectedProjectId((prev) => (prev && data.projects.some((p) => p.id === prev) ? prev : firstProj.id));
      }

      if (window.location.search.includes('token=')) {
        const url = new URL(window.location.href);
        url.searchParams.delete('token');
        window.history.replaceState({}, '', url.toString());
      }

      api
        .probeMetrics()
        .then((m) => setMetrics(m.metrics))
        .catch(() => undefined);
      api
        .listQueuedPrompts()
        .then((qRes) => setQueuesByThread(qRes.queues || {}))
        .catch(() => undefined);
    } catch (err) {
      if (err instanceof NodeTokenRequiredError) {
        setNodeTokenMissing(err.message);
      } else if (err instanceof UnauthorizedError) {
        setAuthRequired(true);
      } else {
        const msg = err instanceof Error ? err.message : '初始化失败';
        setBootError(msg);
        toast(msg, 'error');
      }
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  // WebSocket live subscription
  useEffect(() => {
    if (!boot || authRequired) return;
    let ws: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let alive = true;

    const connect = () => {
      if (!alive) return;
      ws = new WebSocket(buildWsUrl('/ws'));
      ws.onmessage = (ev) => {
        try {
          const event = JSON.parse(String(ev.data)) as WsServerEvent;
          if (event.type === 'message_delta') {
            if (event.threadId === selectedThreadRef.current) {
              setStreamingDraft((prev) =>
                event.kind === 'thinking'
                  ? { ...prev, thinking: prev.thinking + event.delta }
                  : { ...prev, text: prev.text + event.delta }
              );
            }
          } else if (event.type === 'message_draft_clear') {
            if (event.threadId === selectedThreadRef.current) {
              setStreamingDraft({ text: '', thinking: '' });
            }
          } else if (event.type === 'message_added') {
            if (event.threadId === selectedThreadRef.current) {
              setMessages((prev) => (prev.some((m) => m.id === event.message.id) ? prev : [...prev, event.message]));
            }
          } else if (event.type === 'thread_updated') {
            setThreads((prev) => upsertThread(prev, event.thread));
            if (!event.thread.running) {
              if (event.thread.id === selectedThreadRef.current) {
                setStreamingDraft({ text: '', thinking: '' });
              }
              setGitRefreshTrigger((n) => n + 1);
            }
          } else if (event.type === 'approval_requested') {
            setPendingApprovals((prev) => [...prev, event.approval]);
            toast(`待审批: ${event.approval.toolName}`, 'info');
          } else if (event.type === 'approval_resolved') {
            setPendingApprovals((prev) => prev.filter((a) => a.id !== event.approvalId));
          } else if (event.type === 'sync_updated') {
            setSyncs(event.sessions);
            setProjects((prev) =>
              prev.map((p) => {
                const matchedPaths = new Set([p.localPath, ...p.worktrees.map((w) => w.path)]);
                const nextSyncs = event.sessions.filter((s) => matchedPaths.has(s.localPath));
                return nextSyncs.length > 0 || p.syncs.length > 0 ? { ...p, syncs: nextSyncs } : p;
              })
            );
          } else if (event.type === 'host_metrics') {
            setMetrics((prev) => {
              const idx = prev.findIndex((m) => m.hostId === event.metrics.hostId);
              if (idx >= 0) {
                const copy = [...prev];
                copy[idx] = event.metrics;
                return copy;
              }
              return [...prev, event.metrics];
            });
          } else if (event.type === 'local_run_started') {
            setLocalRuns((prev) => [...prev, { ...event.run, output: '' }]);
          } else if (event.type === 'local_run_output') {
            setLocalRuns((prev) =>
              prev.map((r) => (r.id === event.runId ? { ...r, output: (r.output + event.chunk).slice(-60_000) } : r))
            );
          } else if (event.type === 'local_run_exited') {
            setLocalRuns((prev) =>
              prev.map((r) => (r.id === event.runId ? { ...r, status: 'exited', exitCode: event.exitCode } : r))
            );
          } else if (event.type === 'pipeline_updated') {
            setPipelines((prev) => upsertPipeline(prev, event.pipeline));
          } else if (event.type === 'port_forwards_updated') {
            setPortForwards(event.forwards);
          } else if (event.type === 'checkpoint_created') {
            setGitRefreshTrigger((n) => n + 1);
          } else if (event.type === 'detected_port') {
            setDetectedPorts((prev) =>
              prev.some((d) => d.hostId === event.hostId && d.port === event.port)
                ? prev
                : [...prev, { hostId: event.hostId, port: event.port }]
            );
            toast(`检测到 ${event.hostId} 监听端口 ${event.port}，可在右侧「端口」面板一键预览`, 'info');
          } else if (event.type === 'queue_updated') {
            setQueuesByThread((prev) => {
              const next = { ...prev };
              if (event.items.length === 0) {
                delete next[event.threadId];
              } else {
                next[event.threadId] = event.items;
              }
              return next;
            });
          } else if (event.type === 'file_transfer_updated') {
            setLiveTransferJob(event.job);
          } else if (event.type === 'notification') {
            toast(`${event.title}: ${event.body}`, event.level === 'error' ? 'error' : 'success');
            if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
              new Notification(event.title, { body: event.body });
            }
          }
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        if (alive) timer = setTimeout(connect, 2500);
      };
    };

    connect();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }, [boot, authRequired, toast]);

  // Load messages on thread switch
  useEffect(() => {
    setStreamingDraft({ text: '', thinking: '' });
    if (!selectedThreadId) {
      setMessages([]);
      return;
    }
    api
      .listMessages(selectedThreadId, { limit: 150 })
      .then((res) => {
        setMessages(res.messages);
        if (res.pendingApprovals.length > 0) {
          setPendingApprovals((prev) => {
            const ids = new Set(prev.map((p) => p.id));
            return [...prev, ...res.pendingApprovals.filter((p) => !ids.has(p.id))];
          });
        }
      })
      .catch(() => setMessages([]));
  }, [selectedThreadId]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) || null,
    [projects, selectedProjectId]
  );

  const projectThreads = useMemo(
    () => threads.filter((t) => t.projectId === selectedProjectId),
    [threads, selectedProjectId]
  );

  const selectedThread = useMemo(
    () => threads.find((t) => t.id === selectedThreadId) || null,
    [threads, selectedThreadId]
  );

  const orphanAgentCount = useMemo(
    () =>
      metrics.reduce(
        (sum, m) => sum + (m.agentProcesses?.filter((p) => p.orphan).length ?? 0),
        0
      ),
    [metrics]
  );

  const runningThreads = useMemo(() => threads.filter((t) => t.running), [threads]);
  const activeThreadQueue = useMemo(
    () => (selectedThreadId ? queuesByThread[selectedThreadId] || [] : []),
    [queuesByThread, selectedThreadId]
  );
  const totalQueuedCount = useMemo(
    () => Object.values(queuesByThread).reduce((sum, list) => sum + list.length, 0),
    [queuesByThread]
  );

  // Live elapsed timer when active thread is running
  useEffect(() => {
    if (!selectedThread?.running) {
      setElapsedSec(0);
      return;
    }
    const start = Date.now();
    const id = setInterval(() => setElapsedSec(Math.floor((Date.now() - start) / 1000)), 500);
    return () => clearInterval(id);
  }, [selectedThread?.running, selectedThread?.id]);

  // Preload project file list for @ autocomplete
  useEffect(() => {
    if (!selectedProjectId) {
      setProjectFilesCache([]);
      return;
    }
    api
      .listFiles(selectedProjectId, '', 200, activeWorktreePath)
      .then((res) => setProjectFilesCache(res.files))
      .catch(() => setProjectFilesCache([]));
  }, [selectedProjectId, activeWorktreePath, gitRefreshTrigger]);

  // Smart auto-scroll: only scroll when user is already near bottom
  const scrollToBottom = useCallback((smooth = false) => {
    const el = chatScrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    nearBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  useEffect(() => {
    if (nearBottomRef.current) {
      scrollToBottom(false);
    } else if (messages.length > 0 || streamingDraft.text) {
      setShowScrollBottom(true);
    }
  }, [messages.length, streamingDraft.text, streamingDraft.thinking, scrollToBottom]);

  // Sync host/engine selector when switching thread
  useEffect(() => {
    if (selectedThread) {
      if (selectedThread.engine === 'local-claude') {
        setSelectedEngine('local-claude');
      } else {
        setSelectedHostId(selectedThread.hostId);
        setSelectedEngine(selectedThread.engine);
      }
      setPermissionPolicy(selectedThread.permissionPolicy);
    }
  }, [selectedThread]);

  // Pick first thread of project automatically if current thread belongs to another project
  useEffect(() => {
    if (!selectedProjectId) return;
    const belongs = threads.find((t) => t.id === selectedThreadId && t.projectId === selectedProjectId);
    if (!belongs) {
      const first = threads.find((t) => t.projectId === selectedProjectId);
      setSelectedThreadId(first ? first.id : null);
    }
  }, [selectedProjectId, threads, selectedThreadId]);

  const refreshProjects = useCallback(async (force = true) => {
    const res = await api.listProjects(force);
    setProjects(res.projects);
    setSyncs(res.syncs);
  }, []);

  const refreshMetrics = useCallback(async () => {
    const res = await api.probeMetrics();
    setMetrics(res.metrics);
  }, []);

  const handleNewThread = useCallback(async () => {
    if (!selectedProject || creatingThread) return;
    setCreatingThread(true);
    try {
      const res = await api.createThread({
        projectId: selectedProject.id,
        worktreePath: activeWorktreePath,
        worktreeSlug: activeWorktreeSlug,
        hostId: selectedEngine === 'local-claude' ? 'local' : selectedHostId,
        engine: selectedEngine,
        model: selectedModel.trim() || undefined,
        effort: selectedEffort || undefined,
        permissionPolicy,
      });
      setThreads((prev) => upsertThread(prev, res.thread));
      setSelectedThreadId(res.thread.id);
      setCenterMode('chat');
      setTimeout(() => textareaRef.current?.focus(), 50);
    } catch (err) {
      toast(err instanceof Error ? err.message : '新建会话失败', 'error');
    } finally {
      setCreatingThread(false);
    }
  }, [selectedProject, creatingThread, activeWorktreePath, activeWorktreeSlug, selectedHostId, selectedEngine, permissionPolicy, toast]);

  // Global keyboard shortcuts (Cmd+K, Cmd+N, Cmd+B, Cmd+J)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (key === 'b') {
        e.preventDefault();
        setLeftCollapsed((v) => !v);
      } else if (key === 'j') {
        e.preventDefault();
        setCenterMode((m) => (m === 'chat' ? 'terminal' : 'chat'));
      } else if (key === 'n' && !e.shiftKey) {
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
          e.preventDefault();
          void handleNewThread();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNewThread]);

  // Resizable splitter drag handler
  const startResize = (side: 'left' | 'right', e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = side === 'left' ? leftWidth : rightWidth;
    const onMove = (ev: PointerEvent) => {
      const delta = ev.clientX - startX;
      if (side === 'left') {
        const next = Math.max(210, Math.min(440, startW + delta));
        setLeftWidth(next);
        localStorage.setItem('td_left_w', String(next));
      } else {
        const next = Math.max(320, Math.min(680, startW - delta));
        setRightWidth(next);
        localStorage.setItem('td_right_w', String(next));
      }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // @ Autocomplete candidates (User-Defined Roles -> remote hosts × engines -> @local-claude -> project files)
  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (mentionQuery === null || !boot) return [];
    const q = mentionQuery.toLowerCase();
    const list: MentionOption[] = [];

    for (const r of roles) {
      const tag = `@${r.slug}`;
      if (!q || tag.toLowerCase().includes(q) || r.name.toLowerCase().includes(q) || r.description.toLowerCase().includes(q)) {
        list.push({
          kind: 'role',
          label: `${tag} · ${r.name}`,
          insertText: `${tag} `,
          detail: `${r.hostId === 'local' ? '本机' : r.hostId}/${r.engine} · 自定义角色`,
          roleId: r.id,
          hostId: r.hostId,
          engine: r.engine,
          permissionPolicy: r.permissionPolicy,
        });
      }
    }

    for (const h of boot.config.hosts) {
      for (const eng of ['claude', 'codex'] as const) {
        const tag = `@${h.alias}-${eng}`;
        if (!q || tag.toLowerCase().includes(q) || h.label.toLowerCase().includes(q)) {
          list.push({
            kind: 'agent',
            label: tag,
            insertText: `${tag} `,
            detail: `${h.label} (${h.user})`,
            hostId: h.id,
            engine: eng,
          });
        }
      }
    }

    if (boot.platform.localClaudeAvailable) {
      const tag = '@local-claude';
      if (!q || tag.includes(q) || 'local'.includes(q) || 'deepseek'.includes(q)) {
        list.push({
          kind: 'agent',
          label: tag,
          insertText: `${tag} `,
          detail: `本机直跑 (${boot.platform.localClaudeModel || 'Claude CLI'}) · 免同步`,
          hostId: 'local',
          engine: 'local-claude',
        });
      }
    }

    const fileHits = projectFilesCache
      .filter((f) => !q || f.path.toLowerCase().includes(q))
      .slice(0, 12);
    for (const f of fileHits) {
      list.push({
        kind: 'file',
        label: f.path,
        insertText: '',
        detail: '引用文件到上下文',
      });
    }
    return list.slice(0, 16);
  }, [mentionQuery, boot, roles, projectFilesCache]);

  const handlePromptChange = (val: string) => {
    setPrompt(val);
    const el = textareaRef.current;
    const caret = el ? el.selectionStart : val.length;
    const before = val.slice(0, caret);
    const m = before.match(/(?:^|\s)@([^\s@]*)$/);
    if (m) {
      setMentionQuery(m[1]);
      setMentionIndex(0);
    } else {
      setMentionQuery(null);
    }
  };

  const applyMentionOption = (opt: MentionOption) => {
    const el = textareaRef.current;
    const caret = el ? el.selectionStart : prompt.length;
    const before = prompt.slice(0, caret);
    const after = prompt.slice(caret);
    const replacedBefore = before.replace(/(?:^|\s)@([^\s@]*)$/, (full) => {
      const prefix = full.startsWith(' ') || full.startsWith('\n') ? full[0] : '';
      return opt.kind === 'file' ? prefix : `${prefix}${opt.insertText}`;
    });

    if (opt.kind === 'role' && opt.roleId && opt.engine) {
      setSelectedRoleId(opt.roleId);
      setSelectedEngine(opt.engine);
      if (opt.engine !== 'local-claude' && opt.hostId) setSelectedHostId(opt.hostId);
      if (opt.permissionPolicy) setPermissionPolicy(opt.permissionPolicy);
    } else if (opt.kind === 'agent' && opt.engine) {
      setSelectedRoleId(null);
      if (opt.engine === 'local-claude') {
        setSelectedEngine('local-claude');
      } else if (opt.hostId) {
        setSelectedHostId(opt.hostId);
        setSelectedEngine(opt.engine);
      }
    } else if (opt.kind === 'file') {
      setAttachments((prev) => (prev.includes(opt.label) ? prev : [...prev, opt.label]));
    }

    setPrompt(`${replacedBefore}${after}`);
    setMentionQuery(null);
    setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const handleImageFiles = useCallback(
    async (files: FileList | File[]) => {
      if (!selectedProject) return;
      const list = Array.from(files).filter((f) => f.type.startsWith('image/'));
      for (const file of list.slice(0, 4)) {
        try {
          const encoded = await encodeImageForUpload(file, { keepOriginal: keepOriginalImage });
          const uploaded = await api.uploadImageBlob(selectedProject.id, encoded.blob, encoded.fileName);
          const previewUrl = URL.createObjectURL(encoded.blob);
          setAttachedImages((prev) => [
            ...prev,
            { path: uploaded.path, fileName: encoded.fileName, previewUrl },
          ]);
          const sizeText = encoded.compressed
            ? `${formatImageSize(encoded.originalSize)} → ${formatImageSize(encoded.finalSize)}`
            : formatImageSize(encoded.finalSize);
          toast(`已附加截图 ${encoded.fileName} (${sizeText})`, 'success');
        } catch (err) {
          toast(err instanceof Error ? err.message : '上传截图失败', 'error');
        }
      }
    },
    [selectedProject, keepOriginalImage, toast]
  );

  const handleSend = async () => {
    if (!selectedProject || !prompt.trim()) return;
    if ('Notification' in window && Notification.permission === 'default') {
      void Notification.requestPermission();
    }

    let targetThreadId = selectedThreadId;
    if (!targetThreadId) {
      const created = await api.createThread({
        projectId: selectedProject.id,
        worktreePath: activeWorktreePath,
        worktreeSlug: activeWorktreeSlug,
        hostId: selectedEngine === 'local-claude' ? 'local' : selectedHostId,
        engine: selectedEngine,
        model: selectedModel.trim() || undefined,
        effort: selectedEffort || undefined,
        permissionPolicy,
      });
      setThreads((prev) => upsertThread(prev, created.thread));
      skipNextThreadImageClearRef.current = true;
      setSelectedThreadId(created.thread.id);
      targetThreadId = created.thread.id;
    }

    const text = prompt.trim();
    const curAttachments = [...attachments];
    const curImages = [...attachedImages];
    setPrompt('');
    setAttachments([]);
    setAttachedImages([]);
    setMentionQuery(null);
    nearBottomRef.current = true;

    try {
      const targetThread = threads.find((t) => t.id === targetThreadId);
      if (targetThread?.running) {
        const res = await api.enqueuePrompt(targetThreadId, {
          prompt: text,
          attachments: curAttachments,
          imagePaths: curImages.map((img) => img.path),
          overrideHostId: selectedEngine === 'local-claude' ? 'local' : selectedHostId,
          overrideEngine: selectedEngine,
          overrideModel: selectedModel.trim() || undefined,
          overrideEffort: selectedEffort || undefined,
          overridePolicy: permissionPolicy,
        });
        setQueuesByThread((prev) => ({ ...prev, [targetThreadId]: res.items }));
        for (const img of curImages) {
          URL.revokeObjectURL(img.previewUrl);
        }
        toast(`当前任务执行中，已加入排队（第 ${res.items.length} 位）`, 'info');
        return;
      }

      await api.sendPrompt(targetThreadId, {
        prompt: text,
        hostId: selectedEngine === 'local-claude' ? 'local' : selectedHostId,
        engine: selectedEngine,
        model: selectedModel.trim() || undefined,
        effort: selectedEffort || undefined,
        permissionPolicy,
        roleId: selectedRoleId || undefined,
        withGit: withGitSync,
        syncMode,
        injectMemory,
        attachments: curAttachments,
        imagePaths: curImages.map((img) => img.path),
      });
      for (const img of curImages) {
        URL.revokeObjectURL(img.previewUrl);
      }
    } catch (err) {
      setPrompt(text);
      setAttachments(curAttachments);
      setAttachedImages(curImages);
      toast(err instanceof Error ? err.message : '发送失败', 'error');
    }
  };

  const handleToggleExpand = useCallback((id: string) => {
    setExpandedBlocks((p) => ({ ...p, [id]: !p[id] }));
  }, []);

  const handleFileClick = useCallback((filePath: string) => {
    setFocusFile(filePath);
    setRightCollapsed(false);
    setMobileTab('git');
  }, []);

  const handleAttachFile = useCallback((filePath: string) => {
    setAttachments((prev) => (prev.includes(filePath) ? prev : [...prev, filePath]));
    setMobileTab('chat');
    setCenterMode('chat');
    setTimeout(() => textareaRef.current?.focus(), 40);
    toast(`已引用文件 ${filePath}`, 'info');
  }, [toast]);

  const handleReviewFile = useCallback(
    (filePath: string) => {
      setAttachments((prev) => (prev.includes(filePath) ? prev : [...prev, filePath]));
      const wtHint = activeWorktreeSlug ? `（worktree: ${activeWorktreeSlug}）` : '';
      setPrompt(
        `请严格审查文件 ${filePath}${wtHint} 的当前 Git Diff，重点排查潜在 Bug、边界漏洞、类型与并发风险，并给出最小修复建议。`
      );
      setMobileTab('chat');
      setCenterMode('chat');
      setTimeout(() => textareaRef.current?.focus(), 40);
      toast(`已准备 Diff 审查提示词：${filePath}`, 'info');
    },
    [activeWorktreeSlug, toast]
  );

  const activeRemoteCwd = useMemo(() => {
    if (!boot || !selectedProject) return undefined;
    const host = boot.config.hosts.find((h) => h.id === selectedHostId) || boot.config.hosts[0];
    if (!host) return undefined;
    const slug = activeWorktreeSlug
      ? sanitizeSlug(`${selectedProject.name}--${activeWorktreeSlug}`)
      : sanitizeSlug(selectedProject.name);
    return buildRemoteDevPath(host.remoteDevRoot, boot.config.workstationId, slug);
  }, [boot, selectedProject, selectedHostId, activeWorktreeSlug]);

  const handleThemeChange = useCallback(
    (next: ThemePreference) => {
      setThemePref(next);
      const applied = applyThemeToDocument(next);
      void api.updateConfig({ theme: next }).catch(() => undefined);
      setBoot((prev) => (prev ? { ...prev, config: { ...prev.config, theme: next } } : prev));
      toast(`已切换主题：${applied.name} (${applied.categoryLabel})`, 'info');
    },
    [toast]
  );

  const activeTheme = useMemo(() => getThemeById(themePref.id), [themePref.id]);

  const paletteActions = useMemo<CommandAction[]>(() => {
    const acts: CommandAction[] = [
      {
        id: 'open-theme-studio',
        label: `外观与主题中心（当前：${activeTheme.name}，共 ${TAILDECK_THEMES.length} 套风格）`,
        category: '外观',
        run: () => setThemeOpen(true),
      },
      ...['skeuo-aluminum', 'skeuo-leather', 'flat-swiss', 'ios-liquid-light', 'ios-midnight-glass', 'android-terracotta', 'pro-linear', 'pro-github-light'].map(
        (tid) => {
          const t = getThemeById(tid);
          return {
            id: `theme-${t.id}`,
            label: `切换主题：${t.name} · ${t.categoryLabel}`,
            category: '外观',
            run: () => handleThemeChange({ ...themePref, id: t.id }),
          };
        }
      ),
      {
        id: 'new-project',
        label: '新建 / 克隆 / 导入本地项目',
        category: '项目',
        run: () => setNewProjectOpen(true),
      },
      {
        id: 'new-thread',
        label: '在当前项目新建 Agent 会话',
        category: '会话',
        shortcut: '⌘N',
        run: () => void handleNewThread(),
      },
      {
        id: 'toggle-term',
        label: centerMode === 'chat' ? '切换到原生终端 / Rex' : '切换回 @Agent 对话流',
        category: '视图',
        shortcut: '⌘J',
        run: () => setCenterMode((m) => (m === 'chat' ? 'terminal' : 'chat')),
      },
      {
        id: 'toggle-left',
        label: leftCollapsed ? '展开左侧项目栏' : '折叠左侧项目栏',
        category: '视图',
        shortcut: '⌘B',
        run: () => setLeftCollapsed((v) => !v),
      },
      {
        id: 'toggle-right',
        label: rightCollapsed ? '展开右侧 Git/文件栏' : '折叠右侧 Git/文件栏',
        category: '视图',
        run: () => setRightCollapsed((v) => !v),
      },
      {
        id: 'open-files',
        label: 'Tailscale 局域网文件浏览与跨机器传输中心',
        category: '文件传输',
        run: () => setFilesOpen(true),
      },
      {
        id: 'open-agent-hub',
        label: '扫描与安装主流 Agent / Harness 与升级检查',
        category: 'Agent 中心',
        run: () => {
          setAgentHubTab('tools');
          setAgentHubOpen(true);
        },
      },
      {
        id: 'open-roles',
        label: '管理自定义 Agent 角色 (@architect / @coder / @reviewer)',
        category: 'Agent 中心',
        run: () => {
          setAgentHubTab('roles');
          setAgentHubOpen(true);
        },
      },
      {
        id: 'open-analytics',
        label: '查看用量费用统计与安全审计日志',
        category: '观测',
        run: () => {
          setAgentHubTab('analytics');
          setAgentHubOpen(true);
        },
      },
      {
        id: 'open-pipelines',
        label: '打开多 Agent 流水线 (Mission Control)',
        category: '协作',
        run: () => {
          setMissionTab('pipelines');
          setMissionOpen(true);
        },
      },
      {
        id: 'open-memory',
        label: '打开项目决策记忆账本 (Project Memory)',
        category: '协作',
        run: () => {
          setMissionTab('memory');
          setMissionOpen(true);
        },
      },
      {
        id: 'open-ops',
        label: '打开 VPS 空间巡检与系统设置',
        category: '运维',
        run: () => setOpsOpen(true),
      },
      {
        id: 'open-ota',
        label: '检查更新与 OTA 升级中心',
        category: '运维',
        run: () => setOtaOpen(true),
      },
      {
        id: 'flush-all',
        label: '强制双向 Flush 所有 Mutagen 同步',
        category: '同步',
        run: () =>
          void api
            .flushSync('_all')
            .then(() => toast('已 Flush 全部同步会话', 'success'))
            .catch((e) => toast(e instanceof Error ? e.message : 'Flush 失败', 'error')),
      },
      {
        id: 'refresh-projects',
        label: '重新扫描本地项目主仓',
        category: '项目',
        run: () => void refreshProjects(true).then(() => toast('项目列表已刷新', 'info')),
      },
    ];
    if (selectedThread) {
      acts.push({
        id: 'export-md',
        label: '导出当前会话为 Markdown',
        category: '会话',
        run: () => window.open(api.exportThreadUrl(selectedThread.id, 'md'), '_blank'),
      });
      if (boot?.platform.localClaudeAvailable) {
        acts.push({
          id: 'ai-title',
          label: 'AI 自动总结当前会话标题',
          category: '智能化',
          run: () =>
            void api
              .summarizeThread(selectedThread.id)
              .then((r) => toast(`标题已更新为：${r.title}`, 'success'))
              .catch((e) => toast(e instanceof Error ? e.message : '生成失败', 'error')),
        });
      }
    }
    return acts;
  }, [centerMode, leftCollapsed, rightCollapsed, selectedThread, boot, activeTheme, themePref, handleThemeChange, handleNewThread, refreshProjects, toast]);

  const activeThreadApprovals = pendingApprovals.filter((a) => a.threadId === selectedThreadId);

  if (nodeTokenMissing) {
    return (
      <div className="h-dvh-screen safe-top safe-bottom flex items-center justify-center bg-[#0b0f17] p-4">
        <div className="w-full max-w-md rounded-2xl border border-amber-500/40 bg-[#111827] p-6 shadow-2xl">
          <div className="mb-3 flex items-center gap-2 text-base font-semibold text-amber-200">
            <Lock className="h-5 w-5 text-amber-400" />
            需要配置该机器的 TailDeck Token
          </div>
          <p className="mb-4 text-xs leading-5 text-slate-300">{nodeTokenMissing}</p>
          <div className="flex gap-2">
            {onConfigureHubNodeToken && (
              <button
                onClick={onConfigureHubNodeToken}
                className="flex-1 rounded-lg bg-sky-600 py-2 text-xs font-semibold text-white hover:bg-sky-500"
              >
                去填写节点 Token
              </button>
            )}
            {onOpenHub && (
              <button
                onClick={onOpenHub}
                className="rounded-lg border border-slate-700 px-3 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                返回机器列表
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (authRequired) {
    return (
      <div className="h-dvh-screen safe-top safe-bottom flex items-center justify-center bg-[#0b0f17] p-4">
        <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-[#111827] p-6 shadow-2xl">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2 text-lg font-semibold text-white">
              <Lock className="h-5 w-5 text-sky-400" />
              TailDeck 访问验证
            </div>
            {onOpenHub && (
              <button
                onClick={onOpenHub}
                className="rounded-lg border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
              >
                切换连接
              </button>
            )}
          </div>
          <p className="mb-4 text-xs leading-5 text-slate-400">
            请输入启动终端打印的访问令牌（Token），或直接通过带 <code className="text-sky-300">?token=...</code> 的 Tailscale 链接访问。
          </p>
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            onKeyDown={async (e) => {
              if (e.key === 'Enter' && tokenInput.trim()) {
                try {
                  await api.login(tokenInput.trim());
                  await loadBootstrap();
                } catch {
                  toast('令牌无效', 'error');
                }
              }
            }}
            placeholder="粘贴 Access Token"
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none"
          />
          <button
            onClick={async () => {
              try {
                await api.login(tokenInput.trim());
                await loadBootstrap();
              } catch {
                toast('令牌无效', 'error');
              }
            }}
            className="mt-3 w-full rounded-lg bg-sky-600 py-2 text-sm font-medium text-white hover:bg-sky-500"
          >
            登录工作台
          </button>
        </div>
      </div>
    );
  }

  if (loading || !boot) {
    return (
      <div className="h-dvh-screen safe-top safe-bottom flex flex-col items-center justify-center gap-3 bg-[#0b0f17] p-4 text-center text-sm text-slate-400">
        <div>{bootError ? `连接失败：${bootError}` : `正在连接 ${hubNode ? `${hubNode.name} 的 TailDeck` : 'TailDeck 跨平台控制面'}...`}</div>
        {(bootError || onOpenHub) && (
          <div className="flex gap-2">
            {bootError && (
              <button
                onClick={() => {
                  setBootError(null);
                  setLoading(true);
                  void loadBootstrap();
                }}
                className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500"
              >
                重试
              </button>
            )}
            {onOpenHub && (
              <button
                onClick={onOpenHub}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
              >
                返回在线机器列表
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="h-dvh-screen flex flex-col overflow-hidden bg-[#0b0f17] text-slate-100">
      {/* Top Bar */}
      <header className="safe-top flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-slate-800/90 bg-[#0e1420] px-3 py-1.5">
        <div className="flex items-center gap-2">
          {onOpenHub && (
            <button
              onClick={onOpenHub}
              className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2 py-1 text-xs font-medium text-sky-200 hover:bg-sky-500/25"
              title="切换其他在线机器或返回 Hub"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span className="max-w-[84px] truncate">{hubNode ? hubNode.name : 'Hub'}</span>
            </button>
          )}
          <button
            onClick={() => setLeftCollapsed((v) => !v)}
            className="hidden rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white lg:inline-flex"
            title="折叠/展开左侧项目栏 (⌘B)"
          >
            {leftCollapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
          </button>
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-sky-500 to-indigo-600 shadow">
            <Sparkles className="h-4 w-4 text-white" />
          </div>
          <div className="leading-tight">
            <div className="text-sm font-bold tracking-tight text-white">TailDeck</div>
            <div className="hidden font-mono text-[10px] text-slate-400 sm:block">
              {boot.platform.workstationId} · {boot.platform.os}/{boot.platform.arch}
            </div>
          </div>

          {/* Live VPS status pills */}
          <div className="ml-1.5 hidden items-center gap-1.5 md:flex">
            {boot.config.hosts.map((h) => {
              const m = metrics.find((x) => x.hostId === h.id);
              return (
                <button
                  key={h.id}
                  onClick={() => setOpsOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-slate-800 bg-slate-900/90 px-2.5 py-1 text-[11px] text-slate-300 hover:border-slate-700"
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      m ? (m.online ? 'bg-emerald-400' : 'bg-rose-400') : 'bg-slate-500'
                    }`}
                  />
                  <span className="font-mono">{h.alias}</span>
                  {m?.diskAvail && <span className="text-slate-400">{m.diskAvail} 剩</span>}
                </button>
              );
            })}
          </div>
        </div>

        {/* Right Actions: Cmd+K + Search + Tailscale + Ops + Right toggle */}
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setPaletteOpen(true)}
            className="hidden items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950/90 px-2.5 py-1 text-xs text-slate-400 hover:border-slate-700 hover:text-slate-200 md:inline-flex"
            title="打开快捷命令面板 (⌘K)"
          >
            <Command className="h-3.5 w-3.5 text-sky-400" />
            <span>命令面板</span>
            <kbd className="rounded bg-slate-800 px-1 py-0.5 font-mono text-[10px] text-slate-300">⌘K</kbd>
          </button>

          <div className="relative">
            <div className="flex items-center rounded-lg border border-slate-800 bg-slate-950/90 px-2 py-1 text-xs">
              <Search className="mr-1.5 h-3.5 w-3.5 text-slate-500" />
              <input
                value={searchQuery}
                onFocus={() => setSearchOpen(true)}
                onChange={async (e) => {
                  const val = e.target.value;
                  setSearchQuery(val);
                  if (val.trim().length >= 2) {
                    const res = await api.search(val);
                    setSearchHits(res.hits);
                    setSearchOpen(true);
                  } else {
                    setSearchHits([]);
                  }
                }}
                placeholder="检索历史..."
                className="w-24 bg-transparent text-slate-200 placeholder:text-slate-500 focus:outline-none sm:w-36"
              />
              {searchQuery && (
                <button
                  onClick={() => {
                    setSearchQuery('');
                    setSearchHits([]);
                    setSearchOpen(false);
                  }}
                >
                  <X className="h-3 w-3 text-slate-500" />
                </button>
              )}
            </div>
            {searchOpen && searchHits.length > 0 && (
              <div className="absolute right-0 z-40 mt-1.5 max-h-80 w-80 overflow-y-auto rounded-xl border border-slate-700 bg-[#111827] p-1.5 shadow-2xl">
                {searchHits.map((hit) => (
                  <button
                    key={hit.messageId}
                    onClick={() => {
                      setSelectedProjectId(hit.projectId);
                      setSelectedThreadId(hit.threadId);
                      setSearchOpen(false);
                      setCenterMode('chat');
                    }}
                    className="block w-full rounded-lg p-2 text-left hover:bg-slate-800/80"
                  >
                    <div className="flex items-center justify-between text-[11px] font-medium text-sky-300">
                      <span className="truncate">{hit.threadTitle}</span>
                      <span className="font-mono text-[10px] text-slate-400">{hit.engine}</span>
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">{hit.snippet}</div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {boot.tailscaleUrl && (
            <button
              onClick={() => {
                void navigator.clipboard.writeText(boot.tailscaleUrl!);
                toast('已复制 Tailscale 手机直连链接', 'success');
              }}
              className="hidden items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2 py-1.5 text-xs text-slate-300 hover:bg-slate-800 xl:inline-flex"
              title="复制同 Tailscale 内网访问链接"
            >
              <Copy className="h-3.5 w-3.5 text-sky-400" />
              手机链接
            </button>
          )}

          <button
            onClick={() => setThemeOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/90 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
            title={`切换外观与配色主题（当前：${activeTheme.name}）`}
          >
            <Palette className="h-3.5 w-3.5 text-sky-400" />
            <span
              className="h-2 w-2 rounded-full ring-1 ring-white/30"
              style={{ background: activeTheme.preview.accent }}
            />
            <span className="hidden xl:inline">主题</span>
          </button>

          {(runningThreads.length > 0 || totalQueuedCount > 0) && (
            <div className="relative">
              <button
                onClick={() => setActivityOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/45 bg-sky-500/15 px-2.5 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/25"
                title="查看全部跨项目运行中任务与排队指令"
              >
                <Activity className="h-3.5 w-3.5 animate-pulse text-sky-400" />
                <span>运行 {runningThreads.length}</span>
                {totalQueuedCount > 0 && (
                  <span className="rounded bg-violet-500/30 px-1 font-mono text-[10px] text-violet-200">
                    排队 {totalQueuedCount}
                  </span>
                )}
              </button>
              {activityOpen && (
                <div className="absolute right-0 top-10 z-50 w-80 max-w-[90vw] rounded-xl border border-slate-700/90 bg-[#0f1624] p-3 shadow-2xl">
                  <div className="mb-2 flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-100">全局实时任务中心</span>
                    <button
                      onClick={() => setActivityOpen(false)}
                      className="rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-white"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  {runningThreads.length === 0 ? (
                    <div className="py-2 text-[11px] text-slate-400">当前无运行中任务，共 {totalQueuedCount} 条排队待发</div>
                  ) : (
                    <div className="max-h-64 space-y-1.5 overflow-y-auto">
                      {runningThreads.map((t) => {
                        const proj = projects.find((p) => p.id === t.projectId);
                        const qLen = (queuesByThread[t.id] || []).length;
                        return (
                          <div
                            key={t.id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-2 text-[11px]"
                          >
                            <button
                              onClick={() => {
                                setSelectedProjectId(t.projectId);
                                setSelectedThreadId(t.id);
                                setCenterMode('chat');
                                setMobileTab('chat');
                                setActivityOpen(false);
                              }}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="truncate font-medium text-slate-100 hover:text-sky-300">{t.title}</div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-slate-400">
                                <span>{proj?.name || t.projectId}</span>
                                <span>·</span>
                                <span className="text-sky-300">{t.hostId}/{t.engine}</span>
                                {t.model && <span className="text-violet-300">{t.model}</span>}
                                {qLen > 0 && <span className="text-amber-300">排队 {qLen}</span>}
                              </div>
                            </button>
                            <button
                              onClick={() => void api.abortThread(t.id)}
                              title="中止任务并清理远端进程"
                              className="shrink-0 rounded bg-rose-600/20 px-2 py-1 text-[10px] font-medium text-rose-300 hover:bg-rose-600 hover:text-white"
                            >
                              中止
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <button
            onClick={() => setFilesOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/12 px-2.5 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/20"
            title="浏览并跨机器传输 Tailscale 局域网上的文件与目录"
          >
            <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
            <span className="hidden lg:inline">文件中心</span>
          </button>

          <button
            onClick={() => setOtaOpen(true)}
            className="relative inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/20"
            title={otaUpdateVersion ? `发现新版本 v${otaUpdateVersion}，点击打开 OTA 升级中心` : '检查更新与 OTA 升级中心'}
          >
            <ArrowUpCircle className="h-3.5 w-3.5 text-emerald-400" />
            <span className="hidden xl:inline">OTA 升级</span>
            {otaUpdateVersion && (
              <span className="absolute -right-1 -top-1 flex h-2.5 w-2.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400 ring-2 ring-[#0e1420]" />
              </span>
            )}
          </button>

          <button
            onClick={() => {
              setAgentHubTab('tools');
              setAgentHubOpen(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/35 bg-sky-500/12 px-2.5 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/20"
            title="扫描安装主流 Agent/Harness、自定义 Agent 角色、查看用量与安全审计"
          >
            <Cpu className="h-3.5 w-3.5 text-sky-400" />
            <span className="hidden md:inline">Agent & 角色</span>
          </button>

          <button
            disabled={!selectedProject}
            onClick={() => {
              setMissionTab('pipelines');
              setMissionOpen(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/35 bg-violet-500/12 px-2.5 py-1.5 text-xs font-medium text-violet-200 hover:bg-violet-500/20 disabled:opacity-40"
            title="多 Agent 流水线编排与 Project Memory 记忆账本"
          >
            <Layers className="h-3.5 w-3.5 text-violet-400" />
            <span className="hidden lg:inline">流水线 & 记忆</span>
          </button>

          <button
            onClick={() => setOpsOpen(true)}
            className="relative inline-flex items-center gap-1.5 rounded-lg border border-slate-700/90 bg-slate-800/80 px-2.5 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
            title={
              orphanAgentCount > 0
                ? `检测到 ${orphanAgentCount} 个远端孤儿 Agent 进程，点击查看清理`
                : 'VPS 空间、运维命令与系统设置'
            }
          >
            <HardDrive className="h-3.5 w-3.5 text-emerald-400" />
            <span className="hidden sm:inline">VPS 与设置</span>
            {orphanAgentCount > 0 && (
              <span className="absolute -right-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-600 px-1 font-mono text-[10px] font-bold leading-none text-white shadow ring-2 ring-[#0e1420]">
                {orphanAgentCount > 99 ? '99+' : orphanAgentCount}
              </span>
            )}
          </button>

          <button
            onClick={() => setRightCollapsed((v) => !v)}
            className="hidden rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white lg:inline-flex"
            title="折叠/展开右侧 Git 与文件栏"
          >
            {rightCollapsed ? <PanelRightOpen className="h-4 w-4" /> : <PanelRightClose className="h-4 w-4" />}
          </button>
        </div>
      </header>

      {/* Main 3-Pane Body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* LEFT PANE */}
        {!leftCollapsed && (
          <aside
            style={{ width: undefined }}
            className={`${
              mobileTab === 'projects' ? 'flex w-full' : 'hidden'
            } shrink-0 flex-col border-r border-slate-800/80 bg-[#0d121c] lg:flex`}
          >
            <div style={{ width: window.innerWidth >= 1024 ? leftWidth : undefined }} className="flex h-full w-full flex-col">
              {/* Projects header */}
              <div className="flex items-center justify-between border-b border-slate-800/70 px-3 py-2 text-xs">
                <span className="font-semibold uppercase tracking-wider text-slate-400">本地项目主仓</span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setNewProjectOpen(true)}
                    className="inline-flex items-center gap-1 rounded bg-sky-600/90 px-2 py-0.5 text-[11px] text-white hover:bg-sky-500"
                    title="新建空白项目、从 GitHub 克隆或导入已有本地目录"
                  >
                    <Plus className="h-3 w-3" />
                    新建
                  </button>
                  <button
                    onClick={() => void refreshProjects(true)}
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                    title="重新扫描本地目录"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="max-h-[44%] space-y-1.5 overflow-y-auto border-b border-slate-800/70 p-2">
                {projects.length === 0 ? (
                  <div className="p-2 text-xs text-slate-500">点击上方「+ 新建」创建或导入第一个本地项目。</div>
                ) : (
                  projects.map((p) => {
                    const isSel = p.id === selectedProjectId;
                    const activeSync = p.syncs[0];
                    return (
                      <div
                        key={p.id}
                        onClick={() => {
                          setSelectedProjectId(p.id);
                          setActiveWorktreePath(undefined);
                          setActiveWorktreeSlug(undefined);
                          setMobileTab('chat');
                        }}
                        className={`cursor-pointer rounded-lg border p-2 text-xs transition ${
                          isSel
                            ? 'border-sky-500/60 bg-sky-500/12'
                            : 'border-transparent bg-[#111827]/70 hover:border-slate-700/80 hover:bg-[#111827]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <FolderGit2 className={`h-3.5 w-3.5 shrink-0 ${p.isGit ? 'text-sky-400' : 'text-slate-500'}`} />
                            <span className="truncate font-medium text-slate-100">{p.name}</span>
                          </div>
                          {p.dirtyCount > 0 && (
                            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                              {p.dirtyCount}
                            </span>
                          )}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-slate-400">
                          {p.branch && (
                            <span className="inline-flex items-center gap-0.5">
                              <GitBranch className="h-2.5 w-2.5" />
                              {p.branch}
                            </span>
                          )}
                          {!p.isWritable && <span className="rounded bg-rose-500/20 px-1 text-rose-300">只读卷</span>}
                          {activeSync ? (
                            <span
                              className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 text-emerald-300"
                              title={
                                activeSync.stagingProgressRaw ||
                                activeSync.currentFile ||
                                activeSync.status
                              }
                            >
                              <Cloud className="h-2.5 w-2.5" />
                              {activeSync.hostId.replace('oracle-', '')}
                              {activeSync.status !== 'Watching for changes' &&
                                (activeSync.progressPct !== undefined
                                  ? ` · ${Math.round(activeSync.progressPct)}%`
                                  : ` · ${activeSync.status}`)}
                            </span>
                          ) : (
                            <span className="text-slate-500">未同步</span>
                          )}
                        </div>
                        {activeSync && activeSync.status !== 'Watching for changes' && (
                          <div className="mt-1 space-y-0.5">
                            <div className="h-1 w-full overflow-hidden rounded-full bg-slate-800">
                              <div
                                className="h-full bg-emerald-400 transition-all"
                                style={{ width: `${Math.min(100, Math.max(4, activeSync.progressPct ?? 10))}%` }}
                              />
                            </div>
                            <div className="truncate font-mono text-[9px] text-slate-400">
                              {activeSync.stagingBytesDone && activeSync.stagingBytesTotal
                                ? `${activeSync.stagingBytesDone}/${activeSync.stagingBytesTotal}`
                                : activeSync.status}
                              {activeSync.currentFile ? ` · ${activeSync.currentFile}` : ''}
                            </div>
                          </div>
                        )}

                        {isSel && p.isWritable && (
                          <div
                            className="mt-2 flex flex-wrap items-center gap-1 border-t border-slate-800/80 pt-1.5"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {!activeSync ? (
                              <button
                                onClick={async () => {
                                  try {
                                    await api.startSync({
                                      projectId: p.id,
                                      hostId: selectedHostId,
                                      withGit: withGitSync,
                                    });
                                    toast(`已开启 Mutagen 同步 → ${selectedHostId}`, 'success');
                                    await refreshProjects(true);
                                  } catch (err) {
                                    toast(err instanceof Error ? err.message : '启动同步失败', 'error');
                                  }
                                }}
                                className="inline-flex items-center gap-1 rounded bg-emerald-600/85 px-2 py-0.5 text-[10px] text-white hover:bg-emerald-500"
                              >
                                <Cloud className="h-3 w-3" />
                                开启同步
                              </button>
                            ) : (
                              <>
                                <button
                                  onClick={async () => {
                                    await api.flushSync(activeSync.name);
                                    toast('已强制双向 Flush', 'success');
                                    setGitRefreshTrigger((n) => n + 1);
                                  }}
                                  className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-sky-300 hover:bg-slate-700"
                                >
                                  Flush
                                </button>
                                <button
                                  onClick={async () => {
                                    if (!window.confirm(`停止同步并删除 VPS 临时目录 ${activeSync.remotePath}？`)) return;
                                    try {
                                      await api.stopSync(activeSync.name, true);
                                      toast('已停止同步并清理 VPS 空间', 'success');
                                      await refreshProjects(true);
                                      void refreshMetrics();
                                    } catch (err) {
                                      toast(err instanceof Error ? err.message : '清理失败', 'error');
                                    }
                                  }}
                                  className="inline-flex items-center gap-0.5 rounded bg-rose-950/90 px-1.5 py-0.5 text-[10px] text-rose-300 hover:bg-rose-800"
                                >
                                  <Trash2 className="h-2.5 w-2.5" />
                                  停同步并清 VPS
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {/* Threads list */}
              <div className="flex items-center justify-between border-b border-slate-800/70 px-3 py-2 text-xs">
                <span className="font-semibold uppercase tracking-wider text-slate-400">Agent 会话</span>
                <button
                  disabled={!selectedProject || creatingThread}
                  onClick={() => void handleNewThread()}
                  className="inline-flex items-center gap-1 rounded bg-sky-600/90 px-2 py-0.5 text-[11px] text-white hover:bg-sky-500 disabled:opacity-40"
                >
                  <Plus className="h-3 w-3" />
                  新会话
                </button>
              </div>
              <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
                {projectThreads.length === 0 ? (
                  <div className="p-2 text-xs text-slate-500">点击「+ 新会话」或直接在下方输入消息自动创建。</div>
                ) : (
                  projectThreads.map((t) => {
                    const host = boot.config.hosts.find((h) => h.id === t.hostId);
                    const isEditing = editingThreadId === t.id;
                    return (
                      <div
                        key={t.id}
                        onClick={() => {
                          if (!isEditing) {
                            setSelectedThreadId(t.id);
                            setCenterMode('chat');
                            setMobileTab('chat');
                          }
                        }}
                        className={`group flex cursor-pointer items-center justify-between gap-1.5 rounded-lg px-2.5 py-2 text-xs transition ${
                          t.id === selectedThreadId ? 'bg-slate-800 text-white' : 'text-slate-300 hover:bg-slate-800/50'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          {isEditing ? (
                            <input
                              autoFocus
                              value={editingTitle}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setEditingTitle(e.target.value)}
                              onKeyDown={async (e) => {
                                if (e.key === 'Enter' && editingTitle.trim()) {
                                  await api.updateThread(t.id, { title: editingTitle.trim() });
                                  setEditingThreadId(null);
                                } else if (e.key === 'Escape') {
                                  setEditingThreadId(null);
                                }
                              }}
                              onBlur={() => setEditingThreadId(null)}
                              className="w-full rounded border border-sky-500 bg-slate-950 px-1.5 py-0.5 text-xs text-white focus:outline-none"
                            />
                          ) : (
                            <div
                              className="flex items-center gap-1.5"
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                setEditingThreadId(t.id);
                                setEditingTitle(t.title);
                              }}
                            >
                              {t.pinned && <Pin className="h-3 w-3 shrink-0 text-amber-400" />}
                              {t.running && <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-sky-400" />}
                              <span className="truncate font-medium">{t.title}</span>
                            </div>
                          )}
                          <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10px] text-slate-400">
                            <span
                              className={
                                t.engine === 'local-claude'
                                  ? 'text-sky-300'
                                  : t.engine === 'claude'
                                    ? 'text-amber-300'
                                    : 'text-emerald-300'
                              }
                            >
                              {t.engine === 'local-claude' ? '@local-claude' : `@${host?.alias || t.hostId}-${t.engine}`}
                            </span>
                            {t.worktreeSlug && (
                              <span className="rounded bg-slate-900 px-1 text-sky-300">{t.worktreeSlug}</span>
                            )}
                          </div>
                        </div>

                        {!isEditing && (
                          <div
                            className="hidden shrink-0 items-center gap-0.5 group-hover:flex"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              onClick={() => void api.updateThread(t.id, { pinned: !t.pinned })}
                              className={`rounded p-1 hover:bg-slate-700 ${t.pinned ? 'text-amber-400' : 'text-slate-500'}`}
                              title={t.pinned ? '取消置顶' : '置顶会话'}
                            >
                              <Pin className="h-3 w-3" />
                            </button>
                            <button
                              onClick={() => {
                                setEditingThreadId(t.id);
                                setEditingTitle(t.title);
                              }}
                              className="rounded p-1 text-slate-500 hover:bg-slate-700 hover:text-slate-200"
                              title="重命名会话"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            <button
                              onClick={() => {
                                void api.deleteThread(t.id).then(() => {
                                  setThreads((prev) => prev.filter((x) => x.id !== t.id));
                                  if (selectedThreadId === t.id) setSelectedThreadId(null);
                                });
                              }}
                              className="rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
                              title="删除会话"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </aside>
        )}

        {/* Left Drag Splitter */}
        {!leftCollapsed && (
          <div
            onPointerDown={(e) => startResize('left', e)}
            onDoubleClick={() => {
              setLeftWidth(280);
              localStorage.setItem('td_left_w', '280');
            }}
            className="hidden w-1 cursor-col-resize bg-transparent transition hover:bg-sky-500/50 lg:block"
            title="拖拽调整宽度（双击复位）"
          />
        )}

        {/* CENTER PANE */}
        <main
          className={`${
            mobileTab === 'chat' || mobileTab === 'terminal' ? 'flex' : 'hidden'
          } min-w-0 flex-1 flex-col bg-[#0b0f17] lg:flex`}
        >
          {/* Center Top Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 bg-[#0e1420] px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              <div className="flex rounded-lg border border-slate-800 bg-slate-950 p-0.5">
                <button
                  onClick={() => {
                    setCenterMode('chat');
                    setMobileTab('chat');
                  }}
                  className={`inline-flex items-center gap-1 rounded px-2.5 py-1 transition ${
                    centerMode === 'chat' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  @Agent 对话
                </button>
                <button
                  onClick={() => {
                    setCenterMode('terminal');
                    setMobileTab('terminal');
                  }}
                  className={`inline-flex items-center gap-1 rounded px-2.5 py-1 transition ${
                    centerMode === 'terminal' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <TerminalIcon className="h-3.5 w-3.5" />
                  原生终端 / Rex
                </button>
              </div>
              {selectedProject && (
                <span className="hidden truncate font-mono text-[11px] text-slate-400 xl:inline">
                  {selectedProject.name}
                  {activeWorktreeSlug ? ` [${activeWorktreeSlug}]` : ''}
                  {selectedEngine === 'local-claude' ? (
                    <span className="ml-1.5 text-sky-300">· 本机直跑</span>
                  ) : (
                    <>
                      {' '}
                      → <span className="text-sky-300">{activeRemoteCwd || ''}</span>
                    </>
                  )}
                </span>
              )}
            </div>

            {selectedThread && centerMode === 'chat' && (
              <div className="flex items-center gap-1.5">
                {selectedThread.running && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] text-sky-300">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
                    执行中 {elapsedSec}s
                  </span>
                )}
                {selectedThread.hostId !== 'local' && !selectedThread.running && (
                  <button
                    onClick={() =>
                      void api
                        .reattachThread(selectedThread.id)
                        .then((r) =>
                          toast(
                            r.replayedLines > 0
                              ? `已从远端 WAL 恢复 ${r.replayedLines} 条事件`
                              : '远端 WAL 日志已是最新，无遗漏事件',
                            'info'
                          )
                        )
                        .catch((e) => toast(e instanceof Error ? e.message : '断线续传失败', 'error'))
                    }
                    className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
                    title="若电脑休眠或断网导致 SSH 中断，点击拉回远端持久化的 WAL 日志"
                  >
                    <RotateCcw className="h-3 w-3 text-emerald-400" />
                    断线续传
                  </button>
                )}
                {boot.platform.localClaudeAvailable && messages.length > 0 && (
                  <button
                    onClick={() =>
                      void api
                        .summarizeThread(selectedThread.id)
                        .then((r) => toast(`标题已更新：${r.title}`, 'success'))
                        .catch((e) => toast(e instanceof Error ? e.message : '总结失败', 'error'))
                    }
                    className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
                    title="用本机 DeepSeek Flash 总结会话标题"
                  >
                    <Sparkles className="h-3 w-3 text-indigo-400" />
                    总结标题
                  </button>
                )}
                <a
                  href={api.exportThreadUrl(selectedThread.id, 'md')}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
                  title="导出会话为 Markdown"
                >
                  <Download className="h-3 w-3 text-slate-400" />
                  导出 MD
                </a>
              </div>
            )}
          </div>

          {/* Center Body */}
          {centerMode === 'terminal' ? (
            <div className="min-h-0 flex-1">
              <Suspense fallback={<div className="p-6 text-xs text-slate-400">正在加载 xterm.js 终端...</div>}>
                <TerminalPane
                  hosts={boot.config.hosts}
                  initialHostId={selectedHostId}
                  remoteCwd={activeRemoteCwd}
                  sessionLabel={selectedProject ? sanitizeSlug(selectedProject.name) : 'taildeck'}
                />
              </Suspense>
            </div>
          ) : (
            <div className="relative flex min-h-0 flex-1 flex-col">
              {/* Pending Approval Banner with Zero-Trust Risk Breakdown */}
              {activeThreadApprovals.length > 0 && (
                <div className="border-b border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs">
                  {activeThreadApprovals.map((app) => {
                    const risk = app.riskLevel || 'medium';
                    const riskCls =
                      risk === 'critical'
                        ? 'bg-rose-600 text-white'
                        : risk === 'high'
                          ? 'bg-orange-500/30 text-orange-200 border border-orange-500/50'
                          : risk === 'medium'
                            ? 'bg-amber-500/25 text-amber-200 border border-amber-500/40'
                            : 'bg-slate-700 text-slate-200';
                    return (
                      <div key={app.id} className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-start gap-2">
                          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${riskCls}`}>
                                {risk}
                              </span>
                              <span className="font-semibold text-amber-200">等待权限审批 · {app.toolName}</span>
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[11px] text-amber-100/90">{app.summary}</div>
                            {app.riskReasons && app.riskReasons.length > 0 && (
                              <div className="mt-0.5 text-[11px] text-amber-300/85">
                                {app.riskReasons.join(' · ')}
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="flex shrink-0 gap-2">
                          <button
                            onClick={() => void api.resolveApproval(app.id, true)}
                            className="inline-flex items-center gap-1 rounded bg-emerald-600 px-3 py-1 font-medium text-white hover:bg-emerald-500"
                          >
                            <Check className="h-3.5 w-3.5" />
                            批准执行
                          </button>
                          <button
                            onClick={() => void api.resolveApproval(app.id, false)}
                            className="inline-flex items-center gap-1 rounded bg-rose-600 px-3 py-1 font-medium text-white hover:bg-rose-500"
                          >
                            <X className="h-3.5 w-3.5" />
                            拒绝
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Messages Stream */}
              <div
                ref={chatScrollRef}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
                  nearBottomRef.current = dist < 90;
                  if (dist < 90) setShowScrollBottom(false);
                }}
                className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4"
              >
                {!selectedProject ? (
                  <div className="mx-auto mt-16 max-w-md text-center text-sm text-slate-400">
                    在左侧点击「+ 新建」创建或导入本地项目即可开始。
                  </div>
                ) : messages.length === 0 && !streamingDraft.text && !streamingDraft.thinking ? (
                  <div className="mx-auto mt-10 max-w-xl rounded-2xl border border-slate-800/80 bg-[#0f1624] p-5 text-xs text-slate-300">
                    <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-white">
                      <Bot className="h-4 w-4 text-sky-400" />
                      向远端 VPS 或本机派发编码任务
                    </div>
                    <p className="leading-5 text-slate-400">
                      输入框中键入 <code className="text-sky-300">@</code> 可即时补全远端 Agent（如{' '}
                      <code className="text-amber-300">@dev-claude</code>、
                      <code className="text-emerald-300">@dev-codex</code>）或项目文件；按{' '}
                      <kbd className="rounded bg-slate-800 px-1 py-0.5 font-mono text-[10px]">⌘K</kbd>{' '}
                      随时打开全局命令面板。远端执行时会自动通过 Mutagen 同步源码并实时回传到本地 Git Diff。
                    </p>
                  </div>
                ) : (
                  <>
                    {messages.map((m) => (
                      <MessageItem
                        key={m.id}
                        m={m}
                        expanded={Boolean(expandedBlocks[m.id])}
                        onToggleExpand={handleToggleExpand}
                        onFileClick={handleFileClick}
                        onSwitchPolicy={(nextPolicy) => {
                          setPermissionPolicy(nextPolicy);
                          if (selectedThreadId) {
                            void api.updateThread(selectedThreadId, { permissionPolicy: nextPolicy }).catch(() => {});
                          }
                          toast(`已切换权限策略为 ${nextPolicy}，可直接重发任务`, 'info');
                        }}
                      />
                    ))}

                    {/* Isolated live streaming bubble (zero re-renders of history above!) */}
                    {streamingDraft.thinking && (
                      <div className="rounded-lg border border-sky-500/20 bg-slate-900/60 px-3 py-2 text-xs text-slate-400">
                        <div className="mb-1 flex items-center gap-1.5 text-[11px] text-sky-300">
                          <span className="h-1.5 w-1.5 animate-ping rounded-full bg-sky-400" />
                          思考中...
                        </div>
                        <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap font-mono text-[11px]">
                          {streamingDraft.thinking}
                        </pre>
                      </div>
                    )}
                    {streamingDraft.text && (
                      <div className="rounded-2xl rounded-bl-sm border border-sky-500/30 bg-[#111827] px-4 py-3 text-sm leading-6 text-slate-100">
                        <MarkdownRenderer content={streamingDraft.text} onFileClick={handleFileClick} />
                        <span className="ml-1 inline-block h-4 w-1.5 animate-pulse bg-sky-400 align-middle" />
                      </div>
                    )}
                  </>
                )}
              </div>

              {showScrollBottom && (
                <button
                  onClick={() => scrollToBottom(true)}
                  className="absolute bottom-36 right-5 z-20 inline-flex items-center gap-1 rounded-full border border-sky-500/40 bg-[#0e1420]/95 px-3 py-1 text-xs text-sky-300 shadow-lg hover:bg-sky-600 hover:text-white"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                  回到底部
                </button>
              )}

              {/* Composer */}
              <div
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes('Files')) e.preventDefault();
                }}
                onDrop={(e) => {
                  if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                    e.preventDefault();
                    void handleImageFiles(e.dataTransfer.files);
                  }
                }}
                className="relative border-t border-slate-800/90 bg-[#0e1420] p-3"
              >
                {/* @ Autocomplete Popover */}
                {mentionQuery !== null && mentionOptions.length > 0 && (
                  <div className="absolute bottom-full left-3 right-3 z-40 mb-1.5 max-h-64 overflow-y-auto rounded-xl border border-slate-700 bg-[#111827] p-1.5 shadow-2xl">
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      选择 @角色 / @主机Agent / @项目文件（↑↓ 切换，Enter/Tab 确认）
                    </div>
                    {mentionOptions.map((opt, idx) => (
                      <button
                        key={`${opt.kind}-${opt.label}`}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyMentionOption(opt);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs ${
                          idx === mentionIndex ? 'bg-sky-600/25 text-white' : 'text-slate-300 hover:bg-slate-800/80'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-1.5 font-mono">
                          {opt.kind === 'role' ? (
                            <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                          ) : opt.kind === 'agent' ? (
                            <Bot className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                          ) : (
                            <FileCode2 className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                          )}
                          <span className="truncate">{opt.label}</span>
                        </span>
                        <span className="shrink-0 text-[10px] text-slate-400">{opt.detail}</span>
                      </button>
                    ))}
                  </div>
                )}

                {/* User-Defined Role Chips Row */}
                {roles.length > 0 && (
                  <div className="mb-1.5 flex flex-wrap items-center gap-1 text-xs">
                    <span className="mr-0.5 text-[10px] text-slate-500">角色:</span>
                    {roles.map((r) => {
                      const active = selectedRoleId === r.id;
                      const style = ROLE_CHIP_STYLES[r.color] || ROLE_CHIP_STYLES.sky;
                      return (
                        <button
                          key={r.id}
                          onClick={() => {
                            if (active) {
                              setSelectedRoleId(null);
                              return;
                            }
                            setSelectedRoleId(r.id);
                            setSelectedEngine(r.engine);
                            if (r.engine !== 'local-claude') setSelectedHostId(r.hostId);
                            setPermissionPolicy(r.permissionPolicy);
                          }}
                          title={`${r.name} — ${r.description || r.systemPrompt}`}
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition ${
                            active ? style.active : style.idle
                          }`}
                        >
                          <span className="font-mono">@{r.slug}</span>
                          <span className="opacity-80">{r.name}</span>
                        </button>
                      );
                    })}
                    <button
                      onClick={() => {
                        setAgentHubTab('roles');
                        setAgentHubOpen(true);
                      }}
                      className="rounded-full border border-dashed border-slate-700 px-2 py-0.5 text-[10px] text-slate-400 hover:border-sky-500 hover:text-sky-300"
                      title="自定义或编辑 Agent 角色"
                    >
                      + 自定义角色
                    </button>
                  </div>
                )}

                {/* Target chips + policy + sync mode + memory toggle */}
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1">
                    {boot.config.hosts.flatMap((h) =>
                      (['claude', 'codex'] as const).map((eng) => {
                        const active = !selectedRoleId && selectedHostId === h.id && selectedEngine === eng;
                        return (
                          <button
                            key={`${h.id}-${eng}`}
                            onClick={() => {
                              setSelectedRoleId(null);
                              setSelectedHostId(h.id);
                              setSelectedEngine(eng);
                              if (h.role === 'prod') setPermissionPolicy('host-approve');
                            }}
                            className={`rounded-full px-2.5 py-0.5 font-mono text-[11px] transition ${
                              active
                                ? eng === 'claude'
                                  ? 'bg-amber-500/25 text-amber-200 ring-1 ring-amber-400/60'
                                  : 'bg-emerald-500/25 text-emerald-200 ring-1 ring-emerald-400/60'
                                : 'bg-slate-900 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                            }`}
                          >
                            @{h.alias}-{eng}
                          </button>
                        );
                      })
                    )}
                    {boot.platform.localClaudeAvailable && (
                      <button
                        onClick={() => {
                          setSelectedRoleId(null);
                          setSelectedEngine('local-claude');
                        }}
                        title={`在本机直接运行 ${boot.platform.localClaudeModel || 'Claude Code CLI'}（免同步，极速响应）`}
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono text-[11px] transition ${
                          !selectedRoleId && selectedEngine === 'local-claude'
                            ? 'bg-sky-500/25 text-sky-200 ring-1 ring-sky-400/60'
                            : 'bg-slate-900 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                        }`}
                      >
                        <Laptop className="h-3 w-3" />
                        @local-claude
                      </button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <input
                      value={selectedModel}
                      onChange={(e) => setSelectedModel(e.target.value)}
                      placeholder="默认模型"
                      title="可选覆盖模型 ID（如 claude-opus-5-6 / gpt-6.3-astra，留空使用主机/角色默认）"
                      className="w-28 rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-200 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                    />
                    <select
                      value={selectedEffort}
                      onChange={(e) => setSelectedEffort(e.target.value as ReasoningEffort | '')}
                      title="推理强度 (--effort)"
                      className="rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
                    >
                      <option value="">effort:默认</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="xhigh">xhigh</option>
                      <option value="max">max</option>
                    </select>
                    <select
                      value={permissionPolicy}
                      onChange={(e) => setPermissionPolicy(e.target.value as PermissionPolicy)}
                      title="acceptEdits 在非交互 -p 模式下仅自动放行文件编辑，会拒绝未预授权的 Bash 与 WebSearch；如需审批后运行命令请选择 host-approve。"
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-[11px] text-slate-300"
                    >
                      <option value="acceptEdits">自动编辑工作区（拒绝未授权 Bash/Web）</option>
                      <option value="host-approve">零信任分级审批 host-approve (Claude)</option>
                      <option value="default">保守自动审核 (default)</option>
                      <option value="bypass">完全放行 bypass (仅限隔离 dev VPS)</option>
                    </select>

                    {selectedEngine !== 'local-claude' && (
                      <>
                        <select
                          value={syncMode}
                          onChange={(e) => setSyncMode(e.target.value as SyncBackendMode)}
                          title="Mutagen 实时增量同步；Git-native 轻量补丁同步（独立 -git 目录，不含 .gitignore 忽略文件与未跟踪大文件）"
                          className="rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
                        >
                          <option value="mutagen">Mutagen</option>
                          <option value="git-native">Git-native</option>
                        </select>
                        {syncMode === 'git-native' && (
                          <span
                            className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300"
                            title="Git-native 使用隔离远端目录，不会同步 .gitignore 忽略文件与未跟踪大文件"
                          >
                            不含 .gitignore/大文件
                          </span>
                        )}
                        {syncMode === 'mutagen' && (
                          <label className="flex items-center gap-1 text-[11px] text-slate-400">
                            <input
                              type="checkbox"
                              checked={withGitSync}
                              onChange={(e) => setWithGitSync(e.target.checked)}
                            />
                            .git
                          </label>
                        )}
                      </>
                    )}

                    <label
                      className="flex items-center gap-1 text-[11px] text-slate-400"
                      title="自动向 Agent 注入当前项目的 Project Memory 决策账本"
                    >
                      <input
                        type="checkbox"
                        checked={injectMemory}
                        onChange={(e) => setInjectMemory(e.target.checked)}
                      />
                      <Brain className="h-3 w-3 text-violet-400" />
                      记忆
                    </label>

                    <div className="relative">
                      <button
                        onClick={() => setShowTemplates((s) => !s)}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
                      >
                        <BookMarked className="h-3 w-3 text-sky-400" />
                        模板
                      </button>
                      {showTemplates && (
                        <div className="absolute bottom-8 right-0 z-40 w-80 rounded-xl border border-slate-700 bg-[#111827] p-2 shadow-2xl">
                          <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-slate-300">
                            <span>常用 Prompt 模板</span>
                            <button onClick={() => setShowTemplates(false)}>
                              <X className="h-3.5 w-3.5 text-slate-500" />
                            </button>
                          </div>
                          <div className="max-h-48 space-y-1 overflow-y-auto">
                            {templates.map((tpl) => (
                              <div
                                key={tpl.id}
                                className="flex items-center justify-between gap-1 rounded p-1.5 hover:bg-slate-800"
                              >
                                <button
                                  onClick={() => {
                                    setPrompt(tpl.agentMention ? `${tpl.agentMention} ${tpl.body}` : tpl.body);
                                    setShowTemplates(false);
                                  }}
                                  className="min-w-0 flex-1 text-left"
                                >
                                  <div className="truncate font-medium text-slate-200">{tpl.name}</div>
                                  <div className="truncate text-[10px] text-slate-400">{tpl.body}</div>
                                </button>
                                <button
                                  onClick={async () => {
                                    const res = await api.deleteTemplate(tpl.id);
                                    setTemplates(res.templates);
                                  }}
                                  className="p-1 text-slate-500 hover:text-rose-400"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </div>
                            ))}
                          </div>
                          {prompt.trim() && (
                            <div className="mt-2 flex gap-1 border-t border-slate-800 pt-2">
                              <input
                                value={newTplName}
                                onChange={(e) => setNewTplName(e.target.value)}
                                placeholder="把当前输入框存为模板名..."
                                className="flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px]"
                              />
                              <button
                                disabled={!newTplName.trim()}
                                onClick={async () => {
                                  const res = await api.upsertTemplate({
                                    name: newTplName,
                                    category: '自定义',
                                    body: prompt,
                                  });
                                  setTemplates(res.templates);
                                  setNewTplName('');
                                  toast('已保存模板', 'success');
                                }}
                                className="rounded bg-sky-600 px-2 py-1 text-[11px] text-white disabled:opacity-40"
                              >
                                存
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* File & screenshot attachment chips */}
                {(attachments.length > 0 || attachedImages.length > 0) && (
                  <div className="mb-2 flex flex-wrap items-center gap-1.5">
                    {attachments.map((f) => (
                      <span
                        key={f}
                        className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/15 px-2 py-0.5 font-mono text-[11px] text-sky-200"
                      >
                        <FileCode2 className="h-3 w-3" />
                        {f}
                        <button
                          onClick={() => setAttachments((prev) => prev.filter((x) => x !== f))}
                          className="ml-0.5 text-sky-300 hover:text-white"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                    {attachedImages.map((img) => (
                      <span
                        key={img.path}
                        className="inline-flex items-center gap-1.5 rounded-md border border-indigo-500/35 bg-indigo-500/15 px-1.5 py-0.5 text-[11px] text-indigo-200"
                      >
                        <img src={img.previewUrl} alt={img.fileName} className="h-5 w-5 rounded object-cover" />
                        <span className="max-w-[120px] truncate font-mono">{img.fileName}</span>
                        <button
                          onClick={() => {
                            URL.revokeObjectURL(img.previewUrl);
                            setAttachedImages((prev) => prev.filter((x) => x.path !== img.path));
                          }}
                          className="text-indigo-300 hover:text-white"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {activeThreadQueue.length > 0 && selectedThread && (
                  <div className="mb-2 rounded-lg border border-violet-500/35 bg-violet-500/10 px-2.5 py-2 text-[11px]">
                    <div className="mb-1 flex items-center gap-1.5 font-medium text-violet-200">
                      <ListOrdered className="h-3.5 w-3.5 text-violet-400" />
                      <span>排队待发（{activeThreadQueue.length} 条，当前轮完成后自动顺序执行）</span>
                    </div>
                    <div className="space-y-1">
                      {activeThreadQueue.map((item, idx) => (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-2 rounded bg-slate-950/70 px-2 py-1 text-slate-200"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="font-mono text-[10px] text-violet-300">#{idx + 1}</span>
                            <span className="truncate">{item.prompt}</span>
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                const res = await api.cancelQueuedPrompt(selectedThread.id, item.id);
                                setQueuesByThread((prev) => {
                                  const next = { ...prev };
                                  if (res.items.length === 0) delete next[selectedThread.id];
                                  else next[selectedThread.id] = res.items;
                                  return next;
                                });
                              } catch (err) {
                                toast(err instanceof Error ? err.message : '取消排队失败', 'error');
                              }
                            }}
                            title="移出队列"
                            className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-rose-500/20 hover:text-rose-300"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files) void handleImageFiles(e.target.files);
                    e.target.value = '';
                  }}
                />

                <div className="flex items-end gap-2">
                  <button
                    type="button"
                    disabled={!selectedProject}
                    onClick={() => imageInputRef.current?.click()}
                    title="上传或直接 ⌘V 粘贴截图（自动压缩并传至远端 VPS 供 Claude/Codex 分析）"
                    className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-700/90 bg-slate-900 text-slate-300 hover:border-sky-500 hover:text-sky-300 disabled:opacity-40"
                  >
                    <ImageIcon className="h-4 w-4" />
                  </button>
                  <label
                    title="勾选后跳过压缩，直接上传原始图片"
                    className="inline-flex h-10 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border border-slate-700/90 bg-slate-900 px-2.5 text-[11px] text-slate-300 hover:border-sky-500/70"
                  >
                    <input
                      type="checkbox"
                      checked={keepOriginalImage}
                      onChange={(e) => setKeepOriginalImage(e.target.checked)}
                      className="h-3.5 w-3.5 accent-sky-500"
                    />
                    原图
                  </label>
                  <textarea
                    ref={textareaRef}
                    rows={3}
                    value={prompt}
                    onChange={(e) => handlePromptChange(e.target.value)}
                    onPaste={(e) => {
                      const files: File[] = [];
                      for (const item of Array.from(e.clipboardData.items)) {
                        if (item.type.startsWith('image/')) {
                          const f = item.getAsFile();
                          if (f) files.push(f);
                        }
                      }
                      if (files.length > 0) {
                        e.preventDefault();
                        void handleImageFiles(files);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (mentionQuery !== null && mentionOptions.length > 0) {
                        if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          setMentionIndex((i) => (i + 1) % mentionOptions.length);
                          return;
                        }
                        if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          setMentionIndex((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
                          return;
                        }
                        if (e.key === 'Enter' || e.key === 'Tab') {
                          e.preventDefault();
                          applyMentionOption(mentionOptions[mentionIndex] || mentionOptions[0]);
                          return;
                        }
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          setMentionQuery(null);
                          return;
                        }
                      }
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                    placeholder="输入任务，键入 @ 补全角色/Agent/文件，直接 ⌘V 粘贴截图（⌘/Ctrl + Enter 发送）..."
                    className="min-h-[68px] flex-1 resize-none rounded-xl border border-slate-700/90 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                  />
                  {selectedThread?.running ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      {prompt.trim() && (
                        <button
                          disabled={!selectedProject || !selectedProject.isWritable}
                          onClick={() => void handleSend()}
                          title="加入当前会话排队，本轮完成后自动执行"
                          className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-violet-600 px-3 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
                        >
                          <Clock className="h-3.5 w-3.5" />
                          排队
                        </button>
                      )}
                      <button
                        onClick={() => void api.abortThread(selectedThread.id)}
                        className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-rose-600 px-3.5 text-xs font-semibold text-white hover:bg-rose-500"
                      >
                        <Square className="h-3.5 w-3.5" />
                        中止
                      </button>
                    </div>
                  ) : (
                    <button
                      disabled={!selectedProject || !prompt.trim() || !selectedProject.isWritable}
                      onClick={() => void handleSend()}
                      className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-sky-600 px-4 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
                    >
                      <Send className="h-3.5 w-3.5" />
                      发送
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </main>

        {/* Right Drag Splitter */}
        {!rightCollapsed && (
          <div
            onPointerDown={(e) => startResize('right', e)}
            onDoubleClick={() => {
              setRightWidth(420);
              localStorage.setItem('td_right_w', '420');
            }}
            className="hidden w-1 cursor-col-resize bg-transparent transition hover:bg-sky-500/50 lg:block"
            title="拖拽调整宽度（双击复位）"
          />
        )}

        {/* RIGHT PANE */}
        {!rightCollapsed && (
          <section
            className={`${
              mobileTab === 'git' ? 'flex w-full' : 'hidden'
            } shrink-0 flex-col border-l border-slate-800/80 lg:flex`}
          >
            <div style={{ width: window.innerWidth >= 1024 ? rightWidth : undefined }} className="flex h-full w-full flex-col">
              {selectedProject ? (
                <GitPanel
                  project={selectedProject}
                  activeWorktreePath={activeWorktreePath}
                  activeThreadId={selectedThreadId}
                  hosts={boot.config.hosts}
                  localRuns={localRuns}
                  portForwards={portForwards}
                  detectedPorts={detectedPorts}
                  focusFile={focusFile}
                  onAttachFile={handleAttachFile}
                  onReviewFile={handleReviewFile}
                  onPortForwardsChanged={setPortForwards}
                  onForkedThread={(thread, wtPath, wtSlug) => {
                    setThreads((prev) => upsertThread(prev, thread));
                    setActiveWorktreePath(wtPath);
                    setActiveWorktreeSlug(wtSlug);
                    setSelectedThreadId(thread.id);
                    setCenterMode('chat');
                  }}
                  onSelectWorktree={(wtPath, wtSlug) => {
                    setActiveWorktreePath(wtPath);
                    setActiveWorktreeSlug(wtSlug);
                  }}
                  onRefreshProjects={() => refreshProjects(true)}
                  onToast={toast}
                  refreshTrigger={gitRefreshTrigger}
                />
              ) : (
                <div className="p-4 text-xs text-slate-500">选择项目后在此查看本地 Git Diff、文件树与 Worktree。</div>
              )}
            </div>
          </section>
        )}
      </div>

      {/* Mobile Bottom Nav */}
      <nav className="safe-bottom flex min-h-12 shrink-0 items-center justify-around border-t border-slate-800 bg-[#0e1420] text-[11px] lg:hidden">
        {[
          { id: 'projects', label: '项目', icon: FolderGit2 },
          { id: 'chat', label: '对话', icon: MessageSquare },
          { id: 'terminal', label: '终端', icon: TerminalIcon },
          { id: 'git', label: 'Git/文件', icon: GitBranch },
        ].map((item) => {
          const Icon = item.icon;
          const active = mobileTab === item.id;
          return (
            <button
              key={item.id}
              onClick={() => {
                setMobileTab(item.id as typeof mobileTab);
                if (item.id === 'chat') setCenterMode('chat');
                if (item.id === 'terminal') setCenterMode('terminal');
              }}
              className={`flex flex-col items-center gap-0.5 px-4 py-1 ${active ? 'text-sky-400' : 'text-slate-400'}`}
            >
              <Icon className="h-4 w-4" />
              {item.label}
            </button>
          );
        })}
      </nav>

      {/* Lazy-loaded Modals */}
      <Suspense fallback={null}>
        {paletteOpen && (
          <CommandPalette
            open={paletteOpen}
            onClose={() => setPaletteOpen(false)}
            projects={projects.map((p) => ({ id: p.id, name: p.name, branch: p.branch, dirtyCount: p.dirtyCount }))}
            threads={threads.map((t) => ({
              id: t.id,
              title: t.title,
              projectId: t.projectId,
              hostId: t.hostId,
              engine: t.engine,
            }))}
            actions={paletteActions}
            onSelectProject={(projectId) => {
              setSelectedProjectId(projectId);
              setActiveWorktreePath(undefined);
              setActiveWorktreeSlug(undefined);
              setMobileTab('chat');
            }}
            onSelectThread={(projectId, threadId) => {
              setSelectedProjectId(projectId);
              setSelectedThreadId(threadId);
              setCenterMode('chat');
              setMobileTab('chat');
            }}
          />
        )}

        {newProjectOpen && (
          <NewProjectModal
            open={newProjectOpen}
            onClose={() => setNewProjectOpen(false)}
            workspaceRoots={boot.config.workspaceRoots}
            hosts={boot.config.hosts}
            onCreated={(proj, nextProjects, nextSyncs) => {
              setProjects(nextProjects);
              setSyncs(nextSyncs);
              if (proj) {
                setSelectedProjectId(proj.id);
                setActiveWorktreePath(undefined);
                setActiveWorktreeSlug(undefined);
                setSelectedThreadId(null);
                setMobileTab('chat');
              }
            }}
            onToast={toast}
          />
        )}

        {opsOpen && (
          <OpsModal
            open={opsOpen}
            onClose={() => setOpsOpen(false)}
            platform={boot.platform}
            config={boot.config}
            tailscaleUrl={boot.tailscaleUrl}
            metrics={metrics}
            onRefreshMetrics={refreshMetrics}
            onConfigUpdated={(cfg) => setBoot((prev) => (prev ? { ...prev, config: cfg } : prev))}
            onRefreshProjects={() => refreshProjects(true)}
            onToast={toast}
          />
        )}

        {agentHubOpen && (
          <AgentHubModal
            open={agentHubOpen}
            initialTab={agentHubTab}
            onClose={() => setAgentHubOpen(false)}
            hosts={boot.config.hosts}
            roles={roles}
            localClaudeAvailable={boot.platform.localClaudeAvailable}
            dailyBudgetUsd={boot.config.dailyBudgetUsd}
            onUpdateDailyBudget={async (usd) => {
              const res = await api.updateConfig({ dailyBudgetUsd: usd ?? 0 });
              setBoot((prev) => (prev ? { ...prev, config: res.config } : prev));
            }}
            onRolesChanged={setRoles}
            onToast={toast}
          />
        )}

        {missionOpen && selectedProject && (
          <MissionControlModal
            open={missionOpen}
            initialTab={missionTab}
            onClose={() => setMissionOpen(false)}
            project={selectedProject}
            activeWorktreePath={activeWorktreePath}
            activeThreadId={selectedThreadId}
            hosts={boot.config.hosts}
            roles={roles}
            pipelines={pipelines}
            onPipelineCreated={(pipeline) => setPipelines((prev) => upsertPipeline(prev, pipeline))}
            onOpenThread={(threadId) => {
              setSelectedThreadId(threadId);
              setCenterMode('chat');
              setMobileTab('chat');
            }}
            onToast={toast}
          />
        )}

        {themeOpen && (
          <ThemeStudioModal
            open={themeOpen}
            onClose={() => setThemeOpen(false)}
            pref={themePref}
            onChange={handleThemeChange}
          />
        )}

        {filesOpen && (
          <FileTransferModal
            open={filesOpen}
            onClose={() => setFilesOpen(false)}
            scope="workstation"
            initialLeftNodeId="local"
            initialRightNodeId={selectedHostId || boot.config.hosts[0]?.id}
            liveTransferJob={liveTransferJob}
            onToast={toast}
          />
        )}

        {otaOpen && (
          <OtaUpdateModal
            open={otaOpen}
            onClose={() => setOtaOpen(false)}
            scope="workstation"
            currentVersion={boot.version || __TAILDECK_VERSION__}
            otaConfig={boot.config.ota}
            onOtaConfigUpdated={(nextOta) =>
              setBoot((prev) => (prev ? { ...prev, config: { ...prev.config, ota: nextOta } } : prev))
            }
            onToast={toast}
          />
        )}
      </Suspense>

      {/* Toasts with actionable hints */}
      <div className="pointer-events-none fixed bottom-16 right-4 z-50 max-w-sm space-y-2 lg:bottom-4">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`pointer-events-auto rounded-lg border px-3 py-2 text-xs shadow-xl ${
              t.level === 'error'
                ? 'border-rose-500/50 bg-rose-950/95 text-rose-200'
                : t.level === 'warn'
                  ? 'border-amber-500/50 bg-amber-950/95 text-amber-200'
                  : t.level === 'success'
                    ? 'border-emerald-500/50 bg-emerald-950/95 text-emerald-200'
                    : 'border-slate-700 bg-slate-900/95 text-slate-200'
            }`}
          >
            <div>{t.message}</div>
            {t.hint && <div className="mt-1 text-[11px] text-amber-300">{t.hint}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}
