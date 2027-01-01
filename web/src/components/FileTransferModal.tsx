import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Columns2,
  Download,
  Eye,
  EyeOff,
  File as FileIcon,
  FileArchive,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Image as ImageIcon,
  Link2,
  Loader2,
  Pencil,
  RefreshCw,
  RotateCw,
  Search,
  Square,
  Trash2,
  Upload,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  FileBrowserEntry,
  FileBrowserNode,
  FileListResult,
  FilePreviewResult,
  FileTransferJob,
} from '@taildeck/shared';
import { createFileClient, HttpError, NodeTokenRequiredError, UnauthorizedError } from '../api';
import type { FileClient } from '../api';
import { formatFriendlyError } from '../lib/errorHints';

export interface FileTransferModalProps {
  open: boolean;
  onClose: () => void;
  scope: 'workstation' | 'hub';
  /** 可选：打开时左栏（或手机当前栏）默认定位的节点 ID，例如 'oracle-phoenix' 或 'local' */
  initialLeftNodeId?: string;
  /** 可选：打开时右栏默认定位的节点 ID */
  initialRightNodeId?: string;
  /** 可选：由外部 WebSocket 实时推送的传输任务更新 */
  liveTransferJob?: FileTransferJob | null;
  onToast?: (msg: string, level?: 'info' | 'success' | 'error') => void;
}

/* ------------------------------------------------------------------ types */

type PaneId = 'left' | 'right';
type SortKey = 'name' | 'size' | 'mtime';
type ToastLevel = 'info' | 'success' | 'error';
/** navigate: new directory; refresh: same directory, user-triggered; background: same directory, silent. */
type LoadMode = 'navigate' | 'refresh' | 'background';
type RowAction = 'open' | 'preview' | 'download' | 'rename' | 'delete' | 'transfer';

interface FriendlyError {
  message: string;
  hint?: string;
}

interface PaneState {
  nodeId: string;
  listing: FileListResult | null;
  requestedPath?: string;
  loading: boolean;
  error: FriendlyError | null;
  filter: string;
  showHidden: boolean;
  sortKey: SortKey;
  sortAsc: boolean;
  selected: ReadonlySet<string>;
}

interface PaneHandlers {
  selectNode: (id: PaneId, nodeId: string) => void;
  navigate: (id: PaneId, path: string | undefined) => void;
  refresh: (id: PaneId) => void;
  restore: (id: PaneId) => void;
  patch: (id: PaneId, patch: Partial<PaneState>) => void;
  upload: (id: PaneId, files: File[], skippedDirs: number) => void;
  action: (id: PaneId, action: RowAction, entry: FileBrowserEntry) => void;
  transfer: (id: PaneId, entries: FileBrowserEntry[]) => void;
  mkdir: (id: PaneId) => void;
  removeMany: (id: PaneId, entries: FileBrowserEntry[]) => void;
}

type UploadStatus = 'queued' | 'running' | 'conflict' | 'done' | 'failed' | 'aborted';

interface UploadTask {
  id: string;
  batchId: string;
  batchSize: number;
  client: FileClient;
  file: File;
  nodeId: string;
  nodeLabel: string;
  destDir: string;
  overwrite: boolean;
  status: UploadStatus;
  loaded: number;
  total: number;
  speedBps: number;
  createdAt: number;
  error?: string;
}

interface Conflict {
  key: string;
  batchId: string;
  batchSize: number;
  name: string;
  isDir: boolean;
  destLabel: string;
  destPath: string;
  overwrite: () => void;
  skip: () => void;
}

type DialogState =
  | { type: 'mkdir'; pane: PaneId; nodeId: string; dir: string }
  | { type: 'rename'; pane: PaneId; nodeId: string; entry: FileBrowserEntry }
  | { type: 'delete'; pane: PaneId; nodeId: string; entries: FileBrowserEntry[] };

interface PreviewState {
  nodeId: string;
  entry: FileBrowserEntry;
  loading: boolean;
  result: FilePreviewResult | null;
  error: FriendlyError | null;
}

interface QueueItem {
  key: string;
  kind: 'upload' | 'transfer';
  name: string;
  isDir: boolean;
  route: string;
  routeTitle: string;
  status: UploadStatus;
  loaded: number;
  total: number;
  speedBps: number;
  startedAt: number;
  error?: string;
  onAbort?: () => void;
  onRetry?: () => void;
  onDismiss?: () => void;
}

/* -------------------------------------------------------------- constants */

const PANE_IDS: PaneId[] = ['left', 'right'];
const EMPTY_SELECTION: ReadonlySet<string> = new Set<string>();
const RENDER_STEP = 400;
const MAX_PARALLEL_UPLOADS = 2;
const POLL_MS = 1500;
const POLL_BACKOFF_MS = 5000;
const HIGHLIGHT_LIMIT = 200_000;
const INLINE_IMAGE_LIMIT = 40 * 1024 * 1024;

const NODE_BADGES: Record<FileBrowserNode['kind'], { text: string; className: string }> = {
  local: { text: '本机', className: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' },
  ssh: { text: 'SFTP', className: 'border-sky-500/40 bg-sky-500/15 text-sky-300' },
  workstation: { text: '工作站', className: 'border-violet-500/40 bg-violet-500/15 text-violet-300' },
};

const STATUS_TEXT: Record<UploadStatus, string> = {
  queued: '排队中',
  running: '传输中',
  conflict: '等待确认',
  done: '已完成',
  failed: '失败',
  aborted: '已中止',
};

const ICON_BUTTON =
  'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-700/70 hover:text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-500 disabled:opacity-40 lg:h-7 lg:w-7';

// 16px on touch layouts keeps iOS Safari from zooming when an input is focused.
const TEXT_INPUT =
  'rounded border border-slate-700 bg-slate-950 text-base text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none lg:text-xs';

function createPane(): PaneState {
  return {
    nodeId: '',
    listing: null,
    loading: false,
    error: null,
    filter: '',
    showHidden: false,
    sortKey: 'name',
    sortAsc: true,
    selected: EMPTY_SELECTION,
  };
}

/* ---------------------------------------------------------------- helpers */

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

function otherPane(id: PaneId): PaneId {
  return id === 'left' ? 'right' : 'left';
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exp;
  return `${exp === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[exp]}`;
}

function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '—';
  return bps >= 1024 * 1024 ? `${(bps / 1024 / 1024).toFixed(1)} MB/s` : `${Math.max(1, Math.round(bps / 1024))} KB/s`;
}

function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `剩余 ${Math.ceil(seconds)} 秒`;
  if (seconds < 3600) return `剩余 ${Math.ceil(seconds / 60)} 分钟`;
  return `剩余 ${(seconds / 3600).toFixed(1)} 小时`;
}

function formatTime(ms: number): string {
  if (!ms) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return d.getFullYear() === new Date().getFullYear()
    ? `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${d.getFullYear()}-${day}`;
}

function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:([\\/]|$)/.test(p) || p.startsWith('\\\\');
}

function pathSeparator(p: string): string {
  return isWindowsPath(p) && (p.includes('\\') || !p.includes('/')) ? '\\' : '/';
}

function joinPath(dir: string, name: string): string {
  const sep = pathSeparator(dir);
  return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;
}

function comparablePath(p: string): string {
  if (!isWindowsPath(p)) return p.length > 1 ? p.replace(/\/+$/, '') : p;
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isSameOrInside(parent: string, child: string): boolean {
  const a = comparablePath(parent);
  const b = comparablePath(child);
  return a === b || b.startsWith(a.endsWith('/') ? a : `${a}/`);
}

function buildBreadcrumbs(p: string): Array<{ label: string; path: string }> {
  if (isWindowsPath(p)) {
    const sep = pathSeparator(p);
    const parts = p.split(/[\\/]+/).filter(Boolean);
    const isUnc = p.startsWith('\\\\');
    const head = isUnc ? `\\\\${parts.slice(0, 2).join('\\')}` : `${parts[0]}${sep}`;
    const crumbs = [{ label: isUnc ? head : parts[0], path: head }];
    let acc = head;
    for (const part of parts.slice(isUnc ? 2 : 1)) {
      acc = joinPath(acc, part);
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }
  const crumbs: Array<{ label: string; path: string }> = [];
  let acc = '';
  if (p.startsWith('/')) {
    crumbs.push({ label: '/', path: '/' });
    acc = '/';
  }
  for (const part of p.split('/').filter(Boolean)) {
    acc = acc ? joinPath(acc, part) : part;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

function describeError(err: unknown): FriendlyError {
  const raw = err instanceof Error ? err.message : String(err);
  if (err instanceof NodeTokenRequiredError) {
    return { message: raw, hint: '请先在 Hub 节点列表中为该工作站配置 TailDeck Token，再回来重试。' };
  }
  if (err instanceof UnauthorizedError) {
    return { message: '登录凭证无效或已过期', hint: '请重新登录后再打开文件传输中心。' };
  }
  if (err instanceof TypeError && /fetch|network|load failed/i.test(raw)) {
    return { message: '无法连接到 TailDeck 服务', hint: '请确认服务正在运行，且本设备的网络或 Tailscale 已连接。' };
  }
  const lower = raw.toLowerCase();
  if (lower.includes('publickey') || lower.includes('all configured authentication methods failed')) {
    return {
      message: raw,
      hint: '目标机器拒绝了 SSH 公钥。请把运行 TailDeck 的机器的公钥加入目标机器的 ~/.ssh/authorized_keys，并检查私钥权限是否为 0600。',
    };
  }
  if (/eacces|eperm|permission denied|operation not permitted/.test(lower) || (err instanceof HttpError && err.status === 403)) {
    return { message: raw, hint: '当前登录用户没有权限访问这个路径，请换一个目录，或在目标机器上调整权限。' };
  }
  if (/enoent|no such file/.test(lower) || (err instanceof HttpError && err.status === 404)) {
    return { message: raw, hint: '路径不存在，可能已被移动或删除。' };
  }
  if (/etimedout|timed out|timeout|ehostunreach|econnrefused|enotfound|could not resolve/.test(lower)) {
    return { message: raw, hint: '请确认目标机器已开机、Tailscale 在线，且 SSH 服务可用。' };
  }
  return formatFriendlyError(raw);
}

function errorLine(err: unknown): string {
  const { message, hint } = describeError(err);
  return hint ? `${message}（${hint}）` : message;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function isActiveJob(job: FileTransferJob): boolean {
  return job.status === 'queued' || job.status === 'running';
}

function shouldReplaceJob(prev: FileTransferJob, next: FileTransferJob): boolean {
  if (isActiveJob(prev) && !isActiveJob(next)) return true;
  const before = Date.parse(prev.updatedAt) || 0;
  const after = Date.parse(next.updatedAt) || 0;
  // A slow poll response must not bring a finished job back to life.
  if (!isActiveJob(prev) && isActiveJob(next)) return after > before;
  return after >= before;
}

function validateName(name: string, dir: string): string | null {
  if (!name) return '名称不能为空';
  if (name === '.' || name === '..') return '不能使用 . 或 .. 作为名称';
  if (name.includes('/')) return '名称不能包含 /';
  if (isWindowsPath(dir) && /[\\:*?"<>|]/.test(name)) return 'Windows 名称不能包含 \\ : * ? " < > |';
  return null;
}

function extensionOf(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

const SLASH_COMMENT_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'css', 'scss', 'less', 'java', 'kt', 'go', 'rs', 'c', 'h', 'cc',
  'cpp', 'hpp', 'cs', 'swift', 'php', 'dart', 'gradle', 'vue', 'svelte',
]);
const HASH_COMMENT_EXTS = new Set([
  'py', 'sh', 'bash', 'zsh', 'yml', 'yaml', 'toml', 'rb', 'conf', 'ini', 'env', 'gd', 'ps1', 'dockerfile', 'service', 'mk',
]);
const ARCHIVE_EXTS = new Set(['zip', 'gz', 'tgz', 'tar', 'bz2', 'xz', '7z', 'rar', 'zst', 'apk', 'dmg', 'iso']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']);
const TEXT_EXTS = new Set(['md', 'txt', 'log', 'csv', 'html', 'xml', 'sql']);

const KEYWORDS =
  'abstract|as|async|await|break|case|catch|class|const|continue|def|default|del|do|done|elif|else|enum|except|export|extends|extern|false|fi|final|finally|fn|for|from|func|function|go|if|impl|implements|import|in|interface|is|lambda|let|match|mod|namespace|new|nil|None|null|not|or|and|package|pass|private|protected|public|raise|return|self|static|struct|super|switch|then|this|throw|True|False|true|try|type|typeof|undefined|use|var|void|while|with|yield';
const STRINGS = '"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`';

/** Lightweight single-pass highlighter; returns null when plain text is the better choice. */
function highlightCode(name: string, content: string): React.ReactNode[] | null {
  const ext = extensionOf(name) || name.toLowerCase();
  const slash = SLASH_COMMENT_EXTS.has(ext);
  const hash = HASH_COMMENT_EXTS.has(ext);
  if ((!slash && !hash) || content.length > HIGHLIGHT_LIMIT) return null;
  const comments = slash ? '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/' : '#[^\\n]*';
  const re = new RegExp(`(${comments})|(${STRINGS})|\\b(\\d[\\w.]*)\\b|\\b(${KEYWORDS})\\b`, 'g');
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const m of content.matchAll(re)) {
    const start = m.index ?? 0;
    if (start > last) out.push(content.slice(last, start));
    const color = m[1] ? 'text-slate-500' : m[2] ? 'text-emerald-300' : m[3] ? 'text-amber-300' : 'text-sky-300';
    out.push(
      <span key={start} className={color}>
        {m[0]}
      </span>
    );
    last = start + m[0].length;
  }
  if (last < content.length) out.push(content.slice(last));
  return out;
}

function triggerDownload(url: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  // A failed download returns JSON; a separate tab stops that from replacing the app.
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* ------------------------------------------------------------------ hooks */

/** Stable function identity that always runs the latest closure. */
function useStable<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const update = () => setMatches(mql.matches);
    update();
    mql.addEventListener('change', update);
    return () => mql.removeEventListener('change', update);
  }, [query]);
  return matches;
}

/* ------------------------------------------------------- presentational UI */

const NodeBadge: React.FC<{ node: FileBrowserNode }> = ({ node }) => {
  const badge = NODE_BADGES[node.kind];
  return (
    <span
      className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${
        node.online ? badge.className : 'border-slate-700 bg-slate-800 text-slate-400'
      }`}
    >
      {badge.text}
      {!node.online && ' · 离线'}
    </span>
  );
};

const EntryIcon: React.FC<{ entry: FileBrowserEntry }> = ({ entry }) => {
  const cls = 'h-4 w-4 shrink-0';
  if (entry.kind === 'dir') return <Folder className={`${cls} text-sky-400`} />;
  if (entry.kind === 'symlink') return <Link2 className={`${cls} text-violet-300`} />;
  const ext = extensionOf(entry.name);
  if (IMAGE_EXTS.has(ext)) return <ImageIcon className={`${cls} text-emerald-300`} />;
  if (ARCHIVE_EXTS.has(ext)) return <FileArchive className={`${cls} text-amber-300`} />;
  if (SLASH_COMMENT_EXTS.has(ext) || HASH_COMMENT_EXTS.has(ext)) return <FileCode className={`${cls} text-slate-300`} />;
  if (TEXT_EXTS.has(ext)) return <FileText className={`${cls} text-slate-300`} />;
  return <FileIcon className={`${cls} text-slate-400`} />;
};

const ErrorPanel: React.FC<{ title: string; error: FriendlyError; children?: React.ReactNode }> = ({
  title,
  error,
  children,
}) => (
  <div role="alert" className="m-3 rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs">
    <div className="flex items-center gap-1.5 font-medium text-rose-300">
      <AlertTriangle className="h-4 w-4 shrink-0" />
      {title}
    </div>
    <div className="mt-1.5 break-words font-mono text-[11px] text-slate-300">{error.message}</div>
    {error.hint && <div className="mt-1.5 leading-relaxed text-slate-300">{error.hint}</div>}
    {children && <div className="mt-3 flex flex-wrap gap-2">{children}</div>}
  </div>
);

const SecondaryButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>> = ({ className = '', ...rest }) => (
  <button
    type="button"
    {...rest}
    className={`inline-flex min-h-9 items-center justify-center gap-1.5 rounded border border-slate-700 bg-slate-800 px-3 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-40 lg:min-h-7 ${className}`}
  />
);

interface FileRowProps {
  entry: FileBrowserEntry;
  selected: boolean;
  hoverRows: boolean;
  transferLabel: string;
  transferIcon: 'left' | 'right';
  onToggle: (entry: FileBrowserEntry) => void;
  onAction: (action: RowAction, entry: FileBrowserEntry) => void;
}

const FileRow = React.memo<FileRowProps>(function FileRow({
  entry,
  selected,
  hoverRows,
  transferLabel,
  transferIcon,
  onToggle,
  onAction,
}) {
  const readable = entry.kind !== 'other';
  const isDir = entry.kind === 'dir';
  const size = isDir ? '—' : formatBytes(entry.size);
  const TransferIcon = transferIcon === 'right' ? ArrowRight : ArrowLeft;

  const buttons = (
    <>
      {readable && (
        <button
          type="button"
          onClick={() => onAction('transfer', entry)}
          title={transferLabel}
          aria-label={`${transferLabel}：${entry.name}`}
          className={`${ICON_BUTTON} text-sky-300 hover:text-sky-200`}
        >
          <TransferIcon className="h-4 w-4" />
        </button>
      )}
      {readable && !isDir && (
        <button
          type="button"
          onClick={() => onAction('preview', entry)}
          title="预览"
          aria-label={`预览 ${entry.name}`}
          className={ICON_BUTTON}
        >
          <Eye className="h-3.5 w-3.5" />
        </button>
      )}
      {readable && (
        <button
          type="button"
          onClick={() => onAction('download', entry)}
          title={isDir ? '打包下载 .tar.gz' : '下载'}
          aria-label={`下载 ${entry.name}${isDir ? '（打包为 tar.gz）' : ''}`}
          className={ICON_BUTTON}
        >
          <Download className="h-3.5 w-3.5" />
        </button>
      )}
      <button
        type="button"
        onClick={() => onAction('rename', entry)}
        title="重命名"
        aria-label={`重命名 ${entry.name}`}
        className={ICON_BUTTON}
      >
        <Pencil className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onClick={() => onAction('delete', entry)}
        title="删除"
        aria-label={`删除 ${entry.name}`}
        className={`${ICON_BUTTON} hover:text-rose-300`}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </>
  );

  return (
    <li
      className={`group relative flex items-center border-b border-slate-800/60 ${
        selected ? 'bg-sky-500/10' : 'hover:bg-slate-800/50'
      }`}
    >
      <label className="flex shrink-0 cursor-pointer items-center self-stretch pl-3 pr-2">
        <input
          type="checkbox"
          checked={selected}
          onChange={() => onToggle(entry)}
          aria-label={`选择 ${entry.name}`}
          className="h-4 w-4 accent-sky-500 lg:h-3.5 lg:w-3.5"
        />
      </label>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          disabled={!readable}
          onClick={() => onAction('open', entry)}
          title={entry.symlinkTarget ? `${entry.path} → ${entry.symlinkTarget}` : entry.path}
          className={`flex w-full min-w-0 items-center gap-2 py-2 pr-2 text-left text-xs focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-500 lg:py-1.5 ${
            entry.isHidden ? 'text-slate-400' : 'text-slate-200'
          }`}
        >
          <EntryIcon entry={entry} />
          <span className="truncate">{entry.name}</span>
          {entry.symlinkTarget && (
            <span className="min-w-0 truncate font-mono text-[10px] text-slate-500">→ {entry.symlinkTarget}</span>
          )}
        </button>
        {!hoverRows && (
          <div className="-mt-1 flex items-center justify-between gap-2 pb-1 pr-1">
            <span className="truncate font-mono text-[10px] text-slate-400">
              {isDir ? '' : `${size} · `}
              {formatTime(entry.mtimeMs)}
            </span>
            <div className="flex shrink-0">{buttons}</div>
          </div>
        )}
      </div>
      {hoverRows && (
        <>
          <span className="w-20 shrink-0 pr-3 text-right font-mono text-[11px] tabular-nums text-slate-400">{size}</span>
          <span className="hidden w-28 shrink-0 pr-3 text-right font-mono text-[11px] tabular-nums text-slate-400 @lg:block">
            {formatTime(entry.mtimeMs)}
          </span>
          <div className="absolute inset-y-0 right-0 flex items-center bg-slate-800 px-1.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
            {buttons}
          </div>
        </>
      )}
    </li>
  );
});

interface PathBarProps {
  path: string;
  onNavigate: (path: string) => void;
}

const PathBar: React.FC<PathBarProps> = ({ path, onNavigate }) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(path);
  const trailRef = useRef<HTMLDivElement>(null);
  const crumbs = useMemo(() => buildBreadcrumbs(path), [path]);

  useEffect(() => {
    setEditing(false);
    setDraft(path);
  }, [path]);

  useEffect(() => {
    const el = trailRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [path, editing]);

  if (editing) {
    return (
      <form
        className="flex min-w-0 flex-1 gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          const next = draft.trim();
          setEditing(false);
          if (next) onNavigate(next);
        }}
      >
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
              e.stopPropagation();
              setDraft(path);
              setEditing(false);
            }
          }}
          aria-label="输入绝对路径"
          placeholder="输入绝对路径后回车"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className={`${TEXT_INPUT} h-9 min-w-0 flex-1 px-2 font-mono lg:h-7`}
        />
        <button type="submit" className="shrink-0 rounded bg-sky-600 px-3 text-xs font-medium text-white hover:bg-sky-500">
          前往
        </button>
      </form>
    );
  }

  return (
    <div className="flex min-w-0 flex-1 items-center rounded border border-slate-800 bg-slate-950">
      <div ref={trailRef} className="flex h-9 min-w-0 flex-1 items-center overflow-x-auto px-1 lg:h-7">
        {crumbs.map((crumb, i) => (
          <React.Fragment key={crumb.path}>
            {i > 0 && <ChevronRight className="h-3 w-3 shrink-0 text-slate-600" />}
            <button
              type="button"
              onClick={() => onNavigate(crumb.path)}
              aria-current={i === crumbs.length - 1 ? 'location' : undefined}
              className={`shrink-0 whitespace-nowrap rounded px-1.5 py-1 font-mono text-[11px] hover:bg-slate-800 ${
                i === crumbs.length - 1 ? 'text-slate-100' : 'text-slate-400'
              }`}
            >
              {crumb.label}
            </button>
          </React.Fragment>
        ))}
      </div>
      <button
        type="button"
        onClick={() => {
          setDraft(path);
          setEditing(true);
        }}
        title="编辑路径"
        aria-label="编辑路径"
        className={ICON_BUTTON}
      >
        <Pencil className="h-3 w-3" />
      </button>
    </div>
  );
};

/* ------------------------------------------------------------------- pane */

interface FilePaneProps {
  id: PaneId;
  state: PaneState;
  nodes: FileBrowserNode[];
  visible: boolean;
  hoverRows: boolean;
  transferLabel: string;
  /** Null when the opposite pane is ready; otherwise why a transfer cannot start. */
  transferBlocked: string | null;
  handlers: PaneHandlers;
}

const FilePane = React.memo<FilePaneProps>(function FilePane({
  id,
  state,
  nodes,
  visible,
  hoverRows,
  transferLabel,
  transferBlocked,
  handlers,
}) {
  const { listing, loading, error, filter, showHidden, sortKey, sortAsc, selected } = state;
  const [dragging, setDragging] = useState(false);
  const [limit, setLimit] = useState(RENDER_STEP);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const node = nodes.find((n) => n.id === state.nodeId);
  const listingPath = listing?.path;
  const ready = Boolean(listing) && !error;

  useEffect(() => {
    setLimit(RENDER_STEP);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [listingPath, state.nodeId]);

  const visibleEntries = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const list = (listing?.entries ?? []).filter(
      (e) => (showHidden || !e.isHidden) && (!needle || e.name.toLowerCase().includes(needle))
    );
    const dir = sortAsc ? 1 : -1;
    return list.sort((a, b) => {
      const byKind = Number(b.kind === 'dir') - Number(a.kind === 'dir');
      if (byKind !== 0) return byKind;
      const byName = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      if (sortKey === 'size') return (a.size - b.size) * dir || byName;
      if (sortKey === 'mtime') return (a.mtimeMs - b.mtimeMs) * dir || byName;
      return byName * dir;
    });
  }, [listing, filter, showHidden, sortKey, sortAsc]);

  // Only rows the user can currently see count, so a filter never hides part of a bulk action.
  const selectedEntries = useMemo(() => visibleEntries.filter((e) => selected.has(e.path)), [visibleEntries, selected]);
  const selectedBytes = selectedEntries.reduce((sum, e) => sum + (e.kind === 'dir' ? 0 : e.size), 0);
  const allSelected = visibleEntries.length > 0 && selectedEntries.length === visibleEntries.length;
  const hiddenCount = showHidden ? 0 : (listing?.entries ?? []).filter((e) => e.isHidden).length;

  const handleToggle = useStable((entry: FileBrowserEntry) => {
    const next = new Set(selected);
    if (next.has(entry.path)) next.delete(entry.path);
    else next.add(entry.path);
    handlers.patch(id, { selected: next });
  });
  const handleAction = useStable((action: RowAction, entry: FileBrowserEntry) => handlers.action(id, action, entry));

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files');

  const handleDrop = (e: React.DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    setDragging(false);
    const files: File[] = [];
    let skippedDirs = 0;
    for (const item of Array.from(e.dataTransfer.items)) {
      if (item.kind !== 'file') continue;
      if (item.webkitGetAsEntry()?.isDirectory) {
        skippedDirs += 1;
        continue;
      }
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    handlers.upload(id, files, skippedDirs);
  };

  const shortcuts = [
    ...(node?.quickPaths ?? []).map((q) => ({ ...q, drive: false })),
    ...(listing?.roots ?? []).filter((r) => r !== '/').map((r) => ({ label: r, path: r, drive: true })),
  ];

  const renderBody = () => {
    if (!state.nodeId) {
      return <div className="p-8 text-center text-xs text-slate-400">没有可用节点</div>;
    }
    if (error) {
      return (
        <ErrorPanel title={`无法打开 ${state.requestedPath || '默认目录'}`} error={error}>
          <SecondaryButton onClick={() => handlers.navigate(id, state.requestedPath)}>
            <RefreshCw className="h-3.5 w-3.5" />
            重试
          </SecondaryButton>
          {listing && <SecondaryButton onClick={() => handlers.restore(id)}>返回上次目录</SecondaryButton>}
          {state.requestedPath && state.requestedPath !== node?.defaultPath && (
            <SecondaryButton onClick={() => handlers.navigate(id, node?.defaultPath || undefined)}>打开默认目录</SecondaryButton>
          )}
        </ErrorPanel>
      );
    }
    if (!listing) {
      if (loading) {
        return (
          <div role="status" className="flex items-center justify-center gap-2 p-10 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
            正在读取目录...
          </div>
        );
      }
      return (
        <div className="flex flex-col items-center gap-3 p-10 text-center text-xs text-slate-400">
          <WifiOff className="h-6 w-6 text-slate-500" />
          <div>{node?.label ?? state.nodeId} 当前离线，开机并连接 Tailscale 后即可浏览。</div>
          <SecondaryButton onClick={() => handlers.navigate(id, node?.defaultPath || undefined)}>仍然尝试连接</SecondaryButton>
        </div>
      );
    }
    if (visibleEntries.length === 0) {
      return (
        <div className="flex flex-col items-center gap-3 p-10 text-center text-xs text-slate-400">
          <FolderOpen className="h-6 w-6 text-slate-500" />
          {filter.trim() ? (
            <>
              <div>没有名称包含「{filter.trim()}」的项目</div>
              <SecondaryButton onClick={() => handlers.patch(id, { filter: '' })}>清除过滤</SecondaryButton>
            </>
          ) : hiddenCount > 0 ? (
            <>
              <div>这里只有 {hiddenCount} 个隐藏项目</div>
              <SecondaryButton onClick={() => handlers.patch(id, { showHidden: true })}>显示隐藏文件</SecondaryButton>
            </>
          ) : (
            <div>空目录。{hoverRows ? '把文件拖到这里即可上传。' : '点击上方上传按钮添加文件。'}</div>
          )}
        </div>
      );
    }
    return (
      <>
        <ul className={loading ? 'opacity-60' : ''}>
          {visibleEntries.slice(0, limit).map((entry) => (
            <FileRow
              key={entry.path}
              entry={entry}
              selected={selected.has(entry.path)}
              hoverRows={hoverRows}
              transferLabel={transferLabel}
              transferIcon={id === 'left' ? 'right' : 'left'}
              onToggle={handleToggle}
              onAction={handleAction}
            />
          ))}
        </ul>
        {visibleEntries.length > limit && (
          <div className="p-3 text-center">
            <SecondaryButton onClick={() => setLimit((n) => n + RENDER_STEP)}>
              显示更多（剩余 {visibleEntries.length - limit} 项）
            </SecondaryButton>
          </div>
        )}
      </>
    );
  };

  return (
    <section
      aria-label={id === 'left' ? 'A 栏' : 'B 栏'}
      className={`relative min-h-0 min-w-0 flex-1 flex-col bg-[#0b101b] ${visible ? 'flex' : 'hidden'}`}
      onDragEnter={(e) => {
        if (ready && hasFiles(e)) setDragging(true);
      }}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = ready ? 'copy' : 'none';
      }}
      onDragLeave={(e) => {
        const to = e.relatedTarget;
        if (!(to instanceof Node) || !e.currentTarget.contains(to)) setDragging(false);
      }}
      onDrop={handleDrop}
    >
      {/* Node + path */}
      <div className="space-y-1.5 border-b border-slate-800 p-2">
        <div className="flex items-center gap-2">
          <select
            value={state.nodeId}
            onChange={(e) => handlers.selectNode(id, e.target.value)}
            aria-label={`${id === 'left' ? 'A' : 'B'} 栏机器节点`}
            className={`${TEXT_INPUT} h-9 min-w-0 flex-1 px-2 font-medium lg:h-7`}
          >
            {!node && <option value={state.nodeId}>{state.nodeId || '选择节点'}</option>}
            {nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.label}
                {n.os ? ` · ${n.os}` : ''}
                {n.online ? '' : '（离线）'}
              </option>
            ))}
          </select>
          {node && <NodeBadge node={node} />}
        </div>

        {shortcuts.length > 0 && (
          <div className="flex gap-1 overflow-x-auto pb-0.5">
            {shortcuts.map((s) => (
              <button
                key={`${s.drive ? 'drive' : 'quick'}:${s.path}`}
                type="button"
                title={s.path}
                onClick={() => handlers.navigate(id, s.path)}
                className={`inline-flex min-h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 text-[11px] lg:min-h-6 ${
                  listingPath && comparablePath(listingPath) === comparablePath(s.path)
                    ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                    : 'border-slate-800 bg-slate-900 text-slate-300 hover:bg-slate-800'
                }`}
              >
                {s.drive && <HardDrive className="h-3 w-3" />}
                {s.label}
              </button>
            ))}
          </div>
        )}

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!ready || !listing?.parentPath}
            onClick={() => {
              if (listing?.parentPath) handlers.navigate(id, listing.parentPath);
            }}
            title="返回上级"
            aria-label="返回上级目录"
            className={ICON_BUTTON}
          >
            <ArrowUp className="h-4 w-4" />
          </button>
          <PathBar
            path={listingPath ?? state.requestedPath ?? node?.defaultPath ?? ''}
            onNavigate={(p) => handlers.navigate(id, p)}
          />
          <button
            type="button"
            disabled={!state.nodeId || loading}
            onClick={() => handlers.refresh(id)}
            title="刷新"
            aria-label="刷新目录"
            className={ICON_BUTTON}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-sky-400' : ''}`} />
          </button>
        </div>

        {/* Toolbar */}
        <div className="flex flex-wrap items-center gap-1">
          <div className="relative min-w-28 flex-1">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              value={filter}
              onChange={(e) => handlers.patch(id, { filter: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && filter && !e.nativeEvent.isComposing) {
                  e.stopPropagation();
                  handlers.patch(id, { filter: '' });
                }
              }}
              aria-label="按文件名过滤"
              placeholder="过滤文件名"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className={`${TEXT_INPUT} h-9 w-full pl-7 pr-2 lg:h-7`}
            />
          </div>
          <select
            value={sortKey}
            onChange={(e) => handlers.patch(id, { sortKey: e.target.value as SortKey })}
            aria-label="排序字段"
            className={`${TEXT_INPUT} h-9 px-1.5 lg:h-7`}
          >
            <option value="name">名称</option>
            <option value="size">大小</option>
            <option value="mtime">修改时间</option>
          </select>
          <button
            type="button"
            onClick={() => handlers.patch(id, { sortAsc: !sortAsc })}
            title={sortAsc ? '升序，点击切换为降序' : '降序，点击切换为升序'}
            aria-label={sortAsc ? '当前升序，切换为降序' : '当前降序，切换为升序'}
            className={ICON_BUTTON}
          >
            {sortAsc ? <ArrowUp className="h-3.5 w-3.5" /> : <ArrowDown className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            aria-pressed={showHidden}
            onClick={() => handlers.patch(id, { showHidden: !showHidden })}
            title={showHidden ? '隐藏 dotfiles' : `显示隐藏文件${hiddenCount ? `（${hiddenCount}）` : ''}`}
            aria-label="显示隐藏文件"
            className={`${ICON_BUTTON} ${showHidden ? 'bg-sky-500/15 text-sky-300' : ''}`}
          >
            {showHidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            disabled={!ready}
            onClick={() => handlers.mkdir(id)}
            title="新建文件夹"
            aria-label="新建文件夹"
            className={ICON_BUTTON}
          >
            <FolderPlus className="h-4 w-4" />
          </button>
          <SecondaryButton disabled={!ready} onClick={() => fileInputRef.current?.click()}>
            <Upload className="h-3.5 w-3.5" />
            上传
          </SecondaryButton>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              handlers.upload(id, files, 0);
            }}
          />
        </div>
      </div>

      {/* Select-all strip */}
      {ready && visibleEntries.length > 0 && (
        <div className="flex items-center justify-between border-b border-slate-800 text-[11px] text-slate-400">
          <label className="flex min-h-9 cursor-pointer items-center gap-2 pl-3 lg:min-h-7">
            <input
              type="checkbox"
              checked={allSelected}
              ref={(el) => {
                if (el) el.indeterminate = selectedEntries.length > 0 && !allSelected;
              }}
              onChange={() =>
                handlers.patch(id, {
                  selected: allSelected ? EMPTY_SELECTION : new Set(visibleEntries.map((e) => e.path)),
                })
              }
              className="h-4 w-4 accent-sky-500 lg:h-3.5 lg:w-3.5"
            />
            全选
          </label>
          <span className="pr-3 tabular-nums">
            {visibleEntries.length} 项{hiddenCount > 0 && ` · ${hiddenCount} 项已隐藏`}
          </span>
        </div>
      )}

      <div ref={scrollRef} className="@container min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {renderBody()}
      </div>

      {/* Selection actions */}
      {ready && selectedEntries.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t border-sky-500/40 bg-[#111827] p-2 text-xs">
          <span className="mr-auto text-slate-300">
            已选 <strong className="text-slate-100">{selectedEntries.length}</strong> 项
            {selectedBytes > 0 && ` · ${formatBytes(selectedBytes)}`}
          </span>
          <SecondaryButton onClick={() => handlers.patch(id, { selected: EMPTY_SELECTION })}>取消</SecondaryButton>
          <SecondaryButton
            onClick={() => handlers.removeMany(id, selectedEntries)}
            className="text-rose-300 hover:text-rose-200"
          >
            <Trash2 className="h-3.5 w-3.5" />
            删除
          </SecondaryButton>
          <button
            type="button"
            disabled={transferBlocked !== null}
            title={transferBlocked ?? undefined}
            onClick={() => handlers.transfer(id, selectedEntries)}
            className="inline-flex min-h-9 max-w-full items-center justify-center gap-1.5 rounded bg-sky-600 px-3 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40 lg:min-h-7"
          >
            {id === 'right' && <ArrowLeft className="h-3.5 w-3.5 shrink-0" />}
            <span className="truncate">{transferLabel}</span>
            {id === 'left' && <ArrowRight className="h-3.5 w-3.5 shrink-0" />}
          </button>
          {transferBlocked && <div className="w-full text-[11px] text-amber-300">{transferBlocked}</div>}
        </div>
      )}

      {dragging && (
        <div className="pointer-events-none absolute inset-1.5 z-10 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-sky-400 bg-slate-950/85 text-sky-300">
          <Upload className="h-7 w-7" />
          <div className="text-sm font-medium">松手上传到 {node?.label}</div>
          <div className="max-w-full truncate px-4 font-mono text-[11px] text-slate-300">{listingPath}</div>
        </div>
      )}
    </section>
  );
});

/* ---------------------------------------------------------------- preview */

interface PreviewDrawerProps {
  preview: PreviewState;
  nodeLabel: string;
  inlineUrl: string;
  onDownload: () => void;
  onRetry: () => void;
  onClose: () => void;
}

const PreviewDrawer: React.FC<PreviewDrawerProps> = ({ preview, nodeLabel, inlineUrl, onDownload, onRetry, onClose }) => {
  const { entry, result, loading, error } = preview;
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => setImageFailed(false), [inlineUrl]);

  // The preview API reports images over 4 MB as binary; those still display through the download URL.
  const isImage =
    result !== null &&
    (result.previewKind === 'image' ||
      (result.previewKind === 'binary' && result.mimeType.startsWith('image/') && result.size <= INLINE_IMAGE_LIMIT));
  const content = result?.previewKind === 'text' ? (result.content ?? '') : '';
  const highlighted = useMemo(() => highlightCode(entry.name, content), [entry.name, content]);
  const lineNumbers = useMemo(
    () =>
      content
        .split('\n')
        .map((_, i) => i + 1)
        .join('\n'),
    [content]
  );

  return (
    <aside
      aria-label={`预览 ${entry.name}`}
      className="safe-bottom absolute inset-y-0 right-0 z-20 flex w-full flex-col border-l border-slate-700 bg-[#0e1420] shadow-2xl lg:w-[min(48rem,65%)]"
    >
      <div className="flex items-center gap-2 border-b border-slate-800 px-3 py-2">
        <EntryIcon entry={entry} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-slate-100">{entry.name}</div>
          <div className="truncate font-mono text-[10px] text-slate-400" title={entry.path}>
            {nodeLabel} · {formatBytes(result?.size ?? entry.size)} · {entry.path}
          </div>
        </div>
        <SecondaryButton onClick={onDownload}>
          <Download className="h-3.5 w-3.5" />
          下载
        </SecondaryButton>
        <button type="button" autoFocus onClick={onClose} aria-label="关闭预览" className={ICON_BUTTON}>
          <X className="h-4 w-4" />
        </button>
      </div>

      {result?.truncated && (
        <div className="flex items-center gap-1.5 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          已截断：文件较大，这里只显示开头部分，完整内容请下载查看。
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto overscroll-contain bg-[#080c14]">
        {loading && (
          <div role="status" className="flex items-center justify-center gap-2 p-10 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
            正在加载预览...
          </div>
        )}
        {error && (
          <ErrorPanel title="预览失败" error={error}>
            <SecondaryButton onClick={onRetry}>重试</SecondaryButton>
          </ErrorPanel>
        )}
        {result?.previewKind === 'text' &&
          (content ? (
            <div className="flex min-w-max font-mono text-[11px] leading-5">
              <pre
                aria-hidden
                className="sticky left-0 shrink-0 select-none border-r border-slate-800 bg-[#080c14] px-2 py-2 text-right text-slate-600"
              >
                {lineNumbers}
              </pre>
              <pre className="px-3 py-2 text-slate-200">{highlighted ?? content}</pre>
            </div>
          ) : (
            <div className="p-10 text-center text-xs text-slate-400">空文件</div>
          ))}
        {isImage &&
          (imageFailed ? (
            <div className="p-10 text-center text-xs text-slate-400">图片加载失败，请下载后查看。</div>
          ) : (
            <div className="flex min-h-full items-center justify-center p-4">
              <img
                src={result?.content?.startsWith('data:') ? result.content : inlineUrl}
                alt={entry.name}
                onError={() => setImageFailed(true)}
                className="max-h-full max-w-full object-contain"
              />
            </div>
          ))}
        {result?.previewKind === 'binary' && !isImage && (
          <dl className="m-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-lg border border-slate-800 bg-[#111827] p-4 text-xs">
            <dt className="text-slate-400">类型</dt>
            <dd className="break-all font-mono text-slate-200">{result.mimeType || '未知二进制'}</dd>
            <dt className="text-slate-400">大小</dt>
            <dd className="font-mono text-slate-200">
              {formatBytes(result.size)}（{result.size.toLocaleString()} 字节）
            </dd>
            <dt className="text-slate-400">修改时间</dt>
            <dd className="font-mono text-slate-200">{entry.mtimeMs ? new Date(entry.mtimeMs).toLocaleString() : '—'}</dd>
            {entry.mode && (
              <>
                <dt className="text-slate-400">权限</dt>
                <dd className="font-mono text-slate-200">{entry.mode}</dd>
              </>
            )}
            <dt className="text-slate-400">路径</dt>
            <dd className="break-all font-mono text-slate-200">{result.path}</dd>
          </dl>
        )}
      </div>
    </aside>
  );
};

/* ---------------------------------------------------------------- dialogs */

const DialogShell: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/70 p-4">
    <div
      role="alertdialog"
      aria-modal="true"
      aria-label={title}
      className="flex max-h-full w-full max-w-md flex-col rounded-xl border border-slate-700 bg-[#0e1420] p-4 text-xs shadow-2xl"
    >
      <h3 className="mb-3 text-sm font-semibold text-slate-100">{title}</h3>
      {children}
    </div>
  </div>
);

interface NameDialogProps {
  title: string;
  initialName: string;
  dir: string;
  submitLabel: string;
  busy: boolean;
  error: string | null;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}

const NameDialog: React.FC<NameDialogProps> = ({ title, initialName, dir, submitLabel, busy, error, onSubmit, onCancel }) => {
  const [name, setName] = useState(initialName);
  const problem = validateName(name.trim(), dir);
  const shownError = error ?? (name.trim() ? problem : null);
  return (
    <DialogShell title={title}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem && !busy) onSubmit(name.trim());
        }}
      >
        <div className="mb-2 break-all font-mono text-[11px] text-slate-400">{dir}</div>
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          onFocus={(e) => {
            const dot = initialName.lastIndexOf('.');
            e.target.setSelectionRange(0, dot > 0 ? dot : initialName.length);
          }}
          aria-label="名称"
          aria-invalid={Boolean(shownError)}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className={`${TEXT_INPUT} h-9 w-full px-2 font-mono`}
        />
        {shownError && (
          <div role="alert" className="mt-2 break-words text-rose-300">
            {shownError}
          </div>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <SecondaryButton disabled={busy} onClick={onCancel}>
            取消
          </SecondaryButton>
          <button
            type="submit"
            disabled={busy || Boolean(problem) || name.trim() === initialName}
            className="min-h-9 rounded bg-sky-600 px-4 font-medium text-white hover:bg-sky-500 disabled:opacity-40 lg:min-h-7"
          >
            {busy ? '处理中...' : submitLabel}
          </button>
        </div>
      </form>
    </DialogShell>
  );
};

interface DeleteDialogProps {
  entries: FileBrowserEntry[];
  nodeLabel: string;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

const DeleteDialog: React.FC<DeleteDialogProps> = ({ entries, nodeLabel, busy, error, onConfirm, onCancel }) => {
  const dirs = entries.filter((e) => e.kind === 'dir').length;
  return (
    <DialogShell title={`从 ${nodeLabel} 删除 ${entries.length} 项？`}>
      <ul className="max-h-48 min-h-0 overflow-y-auto rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px] text-slate-300">
        {entries.slice(0, 100).map((e) => (
          <li key={e.path} className="break-all py-0.5">
            {e.path}
            {e.kind === 'dir' && '（目录）'}
          </li>
        ))}
        {entries.length > 100 && <li className="py-0.5 text-slate-400">以及另外 {entries.length - 100} 项</li>}
      </ul>
      <div className="mt-3 text-rose-300">
        {dirs > 0 ? `其中 ${dirs} 个目录会连同全部内容一起删除。` : ''}此操作无法撤销。
      </div>
      {error && (
        <div role="alert" className="mt-2 break-words text-rose-300">
          {error}
        </div>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <SecondaryButton autoFocus disabled={busy} onClick={onCancel}>
          取消
        </SecondaryButton>
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          className="min-h-9 rounded bg-rose-600 px-4 font-medium text-white hover:bg-rose-500 disabled:opacity-40 lg:min-h-7"
        >
          {busy ? '删除中...' : '确认删除'}
        </button>
      </div>
    </DialogShell>
  );
};

const ConflictDialog: React.FC<{
  conflict: Conflict;
  onResolve: (overwrite: boolean, applyToBatch: boolean) => void;
}> = ({ conflict, onResolve }) => {
  const [applyToBatch, setApplyToBatch] = useState(false);
  return (
    <DialogShell title={`目标已存在「${conflict.name}」`}>
      <div className="text-slate-300">
        {conflict.isDir
          ? `${conflict.destLabel} 上已有同名目录。覆盖会替换整个目录（不是合并），原有内容无法恢复。`
          : `${conflict.destLabel} 上已有同名文件，覆盖后原有内容无法恢复。`}
      </div>
      <div className="mt-2 break-all rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px] text-slate-300">
        {conflict.destPath}
      </div>
      {conflict.batchSize > 1 && (
        <label className="mt-3 flex cursor-pointer items-center gap-2 text-slate-300">
          <input
            type="checkbox"
            checked={applyToBatch}
            onChange={(e) => setApplyToBatch(e.target.checked)}
            className="h-4 w-4 accent-sky-500"
          />
          对这一批的其他同名项目也这样处理
        </label>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <SecondaryButton autoFocus onClick={() => onResolve(false, applyToBatch)}>
          跳过
        </SecondaryButton>
        <button
          type="button"
          onClick={() => onResolve(true, applyToBatch)}
          className="min-h-9 rounded bg-amber-600 px-4 font-medium text-white hover:bg-amber-500 lg:min-h-7"
        >
          覆盖传输
        </button>
      </div>
    </DialogShell>
  );
};

/* ------------------------------------------------------------------ queue */

const QueueRow: React.FC<{ item: QueueItem }> = ({ item }) => {
  const active = item.status === 'queued' || item.status === 'running';
  const known = item.total > 0;
  const pct = item.status === 'done' ? 100 : known ? Math.min(100, (item.loaded / item.total) * 100) : 0;
  const indeterminate = item.status === 'running' && !known;
  const tone =
    item.status === 'done'
      ? 'bg-emerald-400'
      : item.status === 'failed'
        ? 'bg-rose-500'
        : item.status === 'aborted' || item.status === 'conflict'
          ? 'bg-amber-400'
          : 'bg-sky-400';
  const eta =
    item.status === 'running' && known && item.speedBps > 0 ? formatEta((item.total - item.loaded) / item.speedBps) : '';

  return (
    <li className="flex items-center gap-2 border-b border-slate-800/60 px-3 py-2">
      {item.kind === 'upload' ? (
        <Upload className="h-3.5 w-3.5 shrink-0 text-sky-400" aria-label="上传" />
      ) : (
        <ArrowLeftRight className="h-3.5 w-3.5 shrink-0 text-violet-300" aria-label="跨机器传输" />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-xs text-slate-200">
            {item.name}
            {item.isDir && '/'}
          </span>
          <span className="min-w-0 flex-1 truncate text-[10px] text-slate-400" title={item.routeTitle}>
            {item.route}
          </span>
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-300">
            {item.status === 'running' && known ? `${Math.floor(pct)}%` : STATUS_TEXT[item.status]}
          </span>
        </div>
        <div
          role="progressbar"
          aria-label={`${item.name} 进度`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={indeterminate ? undefined : Math.floor(pct)}
          className="mt-1 h-1 overflow-hidden rounded-full bg-slate-800"
        >
          <div
            className={`h-full rounded-full ${tone} ${indeterminate ? 'animate-pulse opacity-60' : ''}`}
            style={{ width: `${indeterminate ? 100 : pct}%` }}
          />
        </div>
        <div className="mt-1 flex flex-wrap gap-x-3 font-mono text-[10px] tabular-nums text-slate-400">
          <span>
            {formatBytes(item.loaded)}
            {known && ` / ${formatBytes(item.total)}`}
          </span>
          {item.status === 'running' && <span>{formatSpeed(item.speedBps)}</span>}
          {eta && <span>{eta}</span>}
        </div>
        {item.error && <div className="mt-0.5 break-words text-[11px] text-rose-300">{item.error}</div>}
      </div>
      {active && item.onAbort && (
        <button
          type="button"
          onClick={item.onAbort}
          aria-label={`中止 ${item.name}`}
          className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded border border-rose-500/40 px-2 text-[11px] text-rose-300 hover:bg-rose-500/20 lg:min-h-7"
        >
          <Square className="h-2.5 w-2.5" />
          中止
        </button>
      )}
      {!active && item.onRetry && (
        <button type="button" onClick={item.onRetry} title="重试" aria-label={`重试 ${item.name}`} className={ICON_BUTTON}>
          <RotateCw className="h-3.5 w-3.5" />
        </button>
      )}
      {!active && item.onDismiss && (
        <button
          type="button"
          onClick={item.onDismiss}
          title="移除记录"
          aria-label={`移除记录 ${item.name}`}
          className={ICON_BUTTON}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </li>
  );
};

/* ------------------------------------------------------------- main modal */

export const FileTransferModal: React.FC<FileTransferModalProps> = ({
  open,
  onClose,
  scope,
  initialLeftNodeId,
  initialRightNodeId,
  liveTransferJob,
  onToast,
}) => {
  const client = useMemo(() => createFileClient(scope), [scope]);
  const isDesktop = useMediaQuery('(min-width: 1024px)');
  const canHover = useMediaQuery('(hover: hover)');

  const [nodes, setNodes] = useState<FileBrowserNode[]>([]);
  const [nodesLoading, setNodesLoading] = useState(false);
  const [nodesError, setNodesError] = useState<FriendlyError | null>(null);
  const [panes, setPanes] = useState<Record<PaneId, PaneState>>(() => ({ left: createPane(), right: createPane() }));
  const [layout, setLayout] = useState<'dual' | 'single'>('dual');
  const [activePane, setActivePane] = useState<PaneId>('left');
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [uploads, setUploads] = useState<UploadTask[]>([]);
  const [jobs, setJobs] = useState<FileTransferJob[]>([]);
  const [jobsStale, setJobsStale] = useState(false);
  const [dismissedJobs, setDismissedJobs] = useState<ReadonlySet<string>>(EMPTY_SELECTION);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [queueOpen, setQueueOpen] = useState(false);
  const [notice, setNotice] = useState<{ msg: string; level: ToastLevel } | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const clientRef = useRef(client);
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const loadSeq = useRef<Record<PaneId, number>>({ left: 0, right: 0 });
  const inflight = useRef<Record<PaneId, boolean>>({ left: false, right: false });
  const nodesSeq = useRef(0);
  const previewSeq = useRef(0);
  const uploadsRef = useRef(new Map<string, UploadTask>());
  const controllers = useRef(new Map<string, AbortController>());
  const jobsRef = useRef(new Map<string, FileTransferJob>());
  const ownJobs = useRef(new Set<string>());
  const batchPolicy = useRef(new Map<string, boolean>());
  const refreshTimers = useRef(new Map<string, number>());
  const initialLiveJob = useRef(liveTransferJob);

  const dual = isDesktop && layout === 'dual';

  const notify = useStable((msg: string, level: ToastLevel = 'info') => {
    if (onToast) onToast(msg, level);
    else setNotice({ msg, level });
  });

  const nodeLabel = (nodeId: string): string => nodes.find((n) => n.id === nodeId)?.label ?? nodeId;

  /* ---------------------------------------------------- directory loading */

  const patchPane = useCallback((id: PaneId, update: (p: PaneState) => PaneState) => {
    setPanes((prev) => ({ ...prev, [id]: update(prev[id]) }));
  }, []);

  const load = useStable(async (id: PaneId, nodeId: string, path: string | undefined, mode: LoadMode) => {
    // A silent refresh must never cancel a navigation the user is waiting for.
    if (mode === 'background' && inflight.current[id]) return;
    loadSeq.current[id] += 1;
    const seq = loadSeq.current[id];
    inflight.current[id] = true;
    if (mode !== 'background') {
      patchPane(id, (p) => ({
        ...p,
        nodeId,
        requestedPath: path,
        loading: true,
        error: null,
        listing: p.nodeId === nodeId ? p.listing : null,
        filter: mode === 'navigate' ? '' : p.filter,
        selected: mode === 'navigate' ? EMPTY_SELECTION : p.selected,
      }));
    }
    try {
      const listing = await client.list(nodeId, path);
      if (seq !== loadSeq.current[id]) return;
      const alive = new Set(listing.entries.map((e) => e.path));
      patchPane(id, (p) => ({
        ...p,
        listing,
        requestedPath: listing.path,
        loading: false,
        error: null,
        selected: new Set([...p.selected].filter((x) => alive.has(x))),
      }));
    } catch (err) {
      if (seq !== loadSeq.current[id]) return;
      if (mode !== 'background') patchPane(id, (p) => ({ ...p, loading: false, error: describeError(err) }));
    } finally {
      if (seq === loadSeq.current[id]) inflight.current[id] = false;
    }
  });

  const openNode = (id: PaneId, node: FileBrowserNode) => {
    const pane = panesRef.current[id];
    if (pane.nodeId === node.id && pane.listing) {
      void load(id, node.id, pane.listing.path, 'refresh');
      return;
    }
    if (node.online) {
      void load(id, node.id, node.defaultPath || undefined, 'navigate');
      return;
    }
    loadSeq.current[id] += 1;
    inflight.current[id] = false;
    patchPane(id, (p) => ({
      ...p,
      nodeId: node.id,
      listing: null,
      requestedPath: undefined,
      loading: false,
      error: null,
      filter: '',
      selected: EMPTY_SELECTION,
    }));
  };

  const initialise = useStable(async () => {
    nodesSeq.current += 1;
    const seq = nodesSeq.current;
    const scopeChanged = clientRef.current !== client;
    if (scopeChanged) {
      clientRef.current = client;
      for (const id of PANE_IDS) {
        loadSeq.current[id] += 1;
        inflight.current[id] = false;
      }
      const fresh = { left: createPane(), right: createPane() };
      panesRef.current = fresh;
      setPanes(fresh);
      setNodes([]);
      jobsRef.current.clear();
      setJobs([]);
      setPreview(null);
      setDialog(null);
    }
    setNodesLoading(true);
    setNodesError(null);
    try {
      const { nodes: list } = await client.listNodes();
      if (seq !== nodesSeq.current) return;
      setNodes(list);
      const find = (nodeId: string | undefined) => (nodeId ? list.find((n) => n.id === nodeId) : undefined);
      const current = panesRef.current;
      const left =
        find(initialLeftNodeId) ??
        find(current.left.nodeId) ??
        list.find((n) => n.kind === 'local') ??
        list.find((n) => n.online) ??
        list[0];
      if (!left) return;
      const keptRight = find(current.right.nodeId);
      const right =
        find(initialRightNodeId) ??
        (keptRight && keptRight.id !== left.id ? keptRight : undefined) ??
        list.find((n) => n.online && n.id !== left.id) ??
        list.find((n) => n.id !== left.id) ??
        left;
      openNode('left', left);
      openNode('right', right);
    } catch (err) {
      if (seq === nodesSeq.current) setNodesError(describeError(err));
    } finally {
      if (seq === nodesSeq.current) setNodesLoading(false);
    }
  });

  /** Coalesces bursts of completions (e.g. 50 small uploads) into one listing request per node. */
  const scheduleNodeRefresh = useStable((nodeId: string) => {
    const timers = refreshTimers.current;
    window.clearTimeout(timers.get(nodeId));
    timers.set(
      nodeId,
      window.setTimeout(() => {
        timers.delete(nodeId);
        for (const id of PANE_IDS) {
          const pane = panesRef.current[id];
          if (pane.nodeId === nodeId && pane.listing && !pane.error) {
            void load(id, nodeId, pane.listing.path, 'background');
          }
        }
      }, 350)
    );
  });

  /* ------------------------------------------------------------ conflicts */

  const raiseConflict = (conflict: Conflict) => {
    const policy = batchPolicy.current.get(conflict.batchId);
    if (policy === undefined) setConflicts((prev) => [...prev, conflict]);
    else if (policy) conflict.overwrite();
    else conflict.skip();
  };

  const resolveConflict = (conflict: Conflict, overwrite: boolean, applyToBatch: boolean) => {
    if (applyToBatch) batchPolicy.current.set(conflict.batchId, overwrite);
    const affected = conflicts.filter((c) => c.key === conflict.key || (applyToBatch && c.batchId === conflict.batchId));
    const keys = new Set(affected.map((c) => c.key));
    setConflicts((prev) => prev.filter((c) => !keys.has(c.key)));
    for (const c of affected) {
      if (overwrite) c.overwrite();
      else c.skip();
    }
  };

  /* -------------------------------------------------------------- uploads */

  const publishUploads = () => setUploads([...uploadsRef.current.values()]);

  const updateUpload = (id: string, patch: Partial<UploadTask>) => {
    const task = uploadsRef.current.get(id);
    if (!task) return;
    uploadsRef.current.set(id, { ...task, ...patch });
    publishUploads();
  };

  const announceBatch = (batchId: string) => {
    const batch = [...uploadsRef.current.values()].filter((t) => t.batchId === batchId);
    if (batch.some((t) => t.status === 'queued' || t.status === 'running' || t.status === 'conflict')) return;
    const done = batch.filter((t) => t.status === 'done');
    const failed = batch.filter((t) => t.status === 'failed').length;
    if (done.length === 0 && failed === 0) return;
    const label = batch[0].nodeLabel;
    const what = done.length === 1 ? `「${done[0].file.name}」` : ` ${done.length} 个文件`;
    if (failed > 0) notify(`上传到 ${label}：成功 ${done.length} 个，失败 ${failed} 个`, 'error');
    else notify(`已上传${what}到 ${label}`, 'success');
  };

  const pumpUploads = useStable((): void => {
    const all = [...uploadsRef.current.values()];
    let slots = MAX_PARALLEL_UPLOADS - all.filter((t) => t.status === 'running').length;
    for (const task of all) {
      if (slots <= 0) break;
      if (task.status !== 'queued') continue;
      slots -= 1;
      void runUpload(task.id);
    }
  });

  const runUpload = useStable(async (id: string): Promise<void> => {
    const task = uploadsRef.current.get(id);
    if (!task) return;
    const controller = new AbortController();
    controllers.current.set(id, controller);
    let conflict: Conflict | null = null;
    updateUpload(id, { status: 'running', loaded: 0, speedBps: 0, error: undefined });
    try {
      await task.client.uploadFileChunked(task.nodeId, task.destDir, task.file, {
        overwrite: task.overwrite,
        signal: controller.signal,
        onProgress: (p) => updateUpload(id, { loaded: p.loaded, total: p.total, speedBps: p.speedBps }),
      });
      updateUpload(id, { status: 'done', loaded: task.total });
      scheduleNodeRefresh(task.nodeId);
    } catch (err) {
      const loaded = uploadsRef.current.get(id)?.loaded ?? 0;
      // A 409 halfway through is a chunk offset problem, not an existing target.
      const targetExists =
        err instanceof HttpError && err.status === 409 && !task.overwrite && (loaded === 0 || loaded >= task.total);
      if (controller.signal.aborted || isAbortError(err)) {
        updateUpload(id, { status: 'aborted', speedBps: 0 });
      } else if (targetExists) {
        updateUpload(id, { status: 'conflict', loaded: 0, speedBps: 0 });
        conflict = {
          key: id,
          batchId: task.batchId,
          batchSize: task.batchSize,
          name: task.file.name,
          isDir: false,
          destLabel: task.nodeLabel,
          destPath: joinPath(task.destDir, task.file.name),
          overwrite: () => {
            updateUpload(id, { status: 'queued', overwrite: true });
            pumpUploads();
          },
          skip: () => {
            updateUpload(id, { status: 'aborted', error: '目标已存在，已跳过' });
            announceBatch(task.batchId);
          },
        };
      } else {
        updateUpload(id, { status: 'failed', speedBps: 0, error: errorLine(err) });
      }
    }
    // Release this attempt first: a batch policy may restart the same task synchronously.
    controllers.current.delete(id);
    if (conflict) raiseConflict(conflict);
    else announceBatch(task.batchId);
    pumpUploads();
  });

  const abortUpload = (id: string) => {
    const controller = controllers.current.get(id);
    if (controller) {
      controller.abort();
      return;
    }
    const task = uploadsRef.current.get(id);
    if (task?.status === 'queued') {
      updateUpload(id, { status: 'aborted' });
      announceBatch(task.batchId);
    }
  };

  const retryUpload = (id: string) => {
    updateUpload(id, { status: 'queued', batchId: nextId('batch'), batchSize: 1, loaded: 0, error: undefined });
    pumpUploads();
  };

  const dismissUpload = (id: string) => {
    uploadsRef.current.delete(id);
    publishUploads();
  };

  /* ------------------------------------------------------- transfer jobs */

  const ingestJobs = useStable((incoming: FileTransferJob[], live = false) => {
    const store = jobsRef.current;
    const settled: FileTransferJob[] = [];
    for (const job of incoming) {
      const prev = store.get(job.id);
      if (prev && !shouldReplaceJob(prev, job)) continue;
      store.set(job.id, job);
      const wasPending = prev ? isActiveJob(prev) : live || ownJobs.current.has(job.id);
      if (wasPending && !isActiveJob(job)) settled.push(job);
    }
    setJobs([...store.values()]);
    for (const job of settled) {
      scheduleNodeRefresh(job.destNodeId);
      if (!open && !ownJobs.current.has(job.id)) continue;
      const target = nodeLabel(job.destNodeId);
      if (job.status === 'done') notify(`「${job.fileName}」已传输到 ${target}`, 'success');
      else if (job.status === 'failed') notify(`「${job.fileName}」传输到 ${target} 失败：${job.error || '未知错误'}`, 'error');
      else notify(`「${job.fileName}」的传输已中止`, 'info');
    }
  });

  const refreshJobs = useStable(async (): Promise<boolean> => {
    const pendingBefore = [...jobsRef.current.values()].filter(isActiveJob).map((j) => j.id);
    try {
      const { jobs: list } = await client.listTransfers();
      if (clientRef.current !== client) return true;
      const ids = new Set(list.map((j) => j.id));
      // Jobs live in server memory, so a restart would otherwise leave them "running" forever.
      const lost: FileTransferJob[] = [];
      for (const id of pendingBefore) {
        const job = jobsRef.current.get(id);
        if (job && !ids.has(id) && isActiveJob(job)) {
          lost.push({ ...job, status: 'failed', speedBps: 0, error: '服务端已没有这个任务，服务可能重启过，请检查目标目录' });
        }
      }
      ingestJobs([...list, ...lost]);
      setJobsStale(false);
      return true;
    } catch {
      setJobsStale(true);
      return false;
    }
  });

  const abortJob = async (job: FileTransferJob) => {
    try {
      const { aborted } = await client.abortTransfer(job.id);
      if (!aborted) notify('任务已经结束，无需中止', 'info');
      await refreshJobs();
    } catch (err) {
      notify(`中止失败：${errorLine(err)}`, 'error');
    }
  };

  const transferBlockedFor = (from: PaneId): string | null => {
    const target = panes[otherPane(from)];
    const name = from === 'left' ? 'B 栏' : 'A 栏';
    if (!target.nodeId) return `请先在 ${name} 选择目标机器`;
    if (target.loading || target.error || !target.listing) {
      return target.loading ? `${name} 正在读取目标目录` : `请先在 ${name} 打开一个可访问的目标目录`;
    }
    return null;
  };

  const handleTransfer = async (from: PaneId, entries: FileBrowserEntry[]) => {
    const blocked = transferBlockedFor(from);
    const source = panes[from];
    const target = panes[otherPane(from)];
    if (blocked || !target.listing) {
      notify(blocked ?? '目标目录不可用', 'error');
      return;
    }
    const destNodeId = target.nodeId;
    const destDir = target.listing.path;
    const sourceNodeId = source.nodeId;
    const items = entries.filter((e) => e.kind !== 'other');
    if (items.length === 0) {
      notify('所选项目是特殊文件，无法传输', 'error');
      return;
    }
    if (sourceNodeId === destNodeId) {
      const clash = items.find(
        (e) =>
          comparablePath(e.path) === comparablePath(joinPath(destDir, e.name)) ||
          (e.kind === 'dir' && isSameOrInside(e.path, destDir))
      );
      if (clash) {
        notify(`「${clash.name}」不能传输到自身所在位置，请在另一栏选择其他目录或机器`, 'error');
        return;
      }
    }

    const batchId = nextId('batch');
    const destLabel = nodeLabel(destNodeId);
    const start = async (entry: FileBrowserEntry, overwrite: boolean): Promise<boolean> => {
      // The API has `cp` semantics: an existing directory as destPath means "copy into it". Sending
      // the full target path would nest a same-named directory (foo/foo) instead of returning 409.
      // Links are followed, and the copy is named after the link's target.
      const finalPath =
        entry.kind === 'symlink' ? `${destDir}（与链接指向的项目同名）` : joinPath(destDir, entry.name);
      try {
        const { job } = await client.startTransfer({
          sourceNodeId,
          sourcePath: entry.path,
          destNodeId,
          destPath: destDir,
          ...(overwrite ? { overwrite: true } : {}),
        });
        ownJobs.current.add(job.id);
        ingestJobs([job]);
        return true;
      } catch (err) {
        if (err instanceof HttpError && err.status === 409 && !overwrite) {
          raiseConflict({
            key: nextId('conflict'),
            batchId,
            batchSize: items.length,
            name: entry.name,
            isDir: entry.kind === 'dir',
            destLabel,
            destPath: finalPath,
            overwrite: () => void start(entry, true),
            skip: () => undefined,
          });
        } else {
          notify(`「${entry.name}」无法传输：${errorLine(err)}`, 'error');
        }
        return false;
      }
    };

    patchPane(from, (p) => ({ ...p, selected: EMPTY_SELECTION }));
    setQueueOpen(true);
    let started = 0;
    for (const entry of items) {
      if (await start(entry, false)) started += 1;
    }
    if (started > 0) notify(`已开始传输 ${started} 项到 ${destLabel}`, 'info');
  };

  /* -------------------------------------------------------------- preview */

  const openPreview = async (nodeId: string, entry: FileBrowserEntry) => {
    previewSeq.current += 1;
    const seq = previewSeq.current;
    setPreview({ nodeId, entry, loading: true, result: null, error: null });
    try {
      const result = await client.preview(nodeId, entry.path);
      if (seq === previewSeq.current) setPreview({ nodeId, entry, loading: false, result, error: null });
    } catch (err) {
      if (seq === previewSeq.current) {
        setPreview({ nodeId, entry, loading: false, result: null, error: describeError(err) });
      }
    }
  };

  const closePreview = () => {
    previewSeq.current += 1;
    setPreview(null);
  };

  const openSymlink = async (id: PaneId, nodeId: string, entry: FileBrowserEntry) => {
    // The listing does not say whether a link points at a directory, so ask the server.
    const seq = loadSeq.current[id];
    let isDirectory = true;
    try {
      await client.list(nodeId, entry.path);
    } catch {
      isDirectory = false;
    }
    if (seq !== loadSeq.current[id]) return;
    if (isDirectory) void load(id, nodeId, entry.path, 'navigate');
    else void openPreview(nodeId, entry);
  };

  /* -------------------------------------------------------------- dialogs */

  const showDialog = (next: DialogState | null) => {
    setDialog(next);
    setDialogBusy(false);
    setDialogError(null);
  };

  const runDialog = async (task: () => Promise<void>, nodeId: string) => {
    setDialogBusy(true);
    setDialogError(null);
    try {
      await task();
      showDialog(null);
    } catch (err) {
      setDialogBusy(false);
      setDialogError(errorLine(err));
    } finally {
      // Also after a failure: a bulk delete may have removed some of the items.
      scheduleNodeRefresh(nodeId);
    }
  };

  /* -------------------------------------------------------- pane handlers */

  const selectNode = useStable((id: PaneId, nodeId: string) => {
    const node = nodes.find((n) => n.id === nodeId);
    if (node) openNode(id, node);
  });
  const navigate = useStable((id: PaneId, path: string | undefined) => {
    const { nodeId } = panesRef.current[id];
    if (nodeId) void load(id, nodeId, path, 'navigate');
  });
  const refresh = useStable((id: PaneId) => {
    const pane = panesRef.current[id];
    if (pane.nodeId) void load(id, pane.nodeId, pane.error ? pane.requestedPath : pane.listing?.path, 'refresh');
  });
  const restore = useStable((id: PaneId) => {
    patchPane(id, (p) => ({ ...p, error: null, requestedPath: p.listing?.path }));
  });
  const patch = useStable((id: PaneId, next: Partial<PaneState>) => patchPane(id, (p) => ({ ...p, ...next })));
  const upload = useStable((id: PaneId, files: File[], skippedDirs: number) => {
    if (skippedDirs > 0) notify(`已跳过 ${skippedDirs} 个文件夹：浏览器上传只支持文件，请先打包`, 'info');
    if (files.length === 0) return;
    const pane = panesRef.current[id];
    if (!pane.listing || pane.error) {
      notify('请先打开一个可访问的目录再上传', 'error');
      return;
    }
    const batchId = nextId('batch');
    for (const file of files) {
      const taskId = nextId('upload');
      uploadsRef.current.set(taskId, {
        id: taskId,
        batchId,
        batchSize: files.length,
        client,
        file,
        nodeId: pane.nodeId,
        nodeLabel: nodeLabel(pane.nodeId),
        destDir: pane.listing.path,
        overwrite: false,
        status: 'queued',
        loaded: 0,
        total: file.size,
        speedBps: 0,
        createdAt: Date.now(),
      });
    }
    publishUploads();
    setQueueOpen(true);
    pumpUploads();
  });
  const mkdir = useStable((id: PaneId) => {
    const pane = panesRef.current[id];
    if (pane.listing) showDialog({ type: 'mkdir', pane: id, nodeId: pane.nodeId, dir: pane.listing.path });
  });
  const removeMany = useStable((id: PaneId, entries: FileBrowserEntry[]) => {
    if (entries.length > 0) showDialog({ type: 'delete', pane: id, nodeId: panesRef.current[id].nodeId, entries });
  });
  const transfer = useStable((id: PaneId, entries: FileBrowserEntry[]) => {
    void handleTransfer(id, entries);
  });
  const action = useStable((id: PaneId, kind: RowAction, entry: FileBrowserEntry) => {
    const { nodeId } = panesRef.current[id];
    switch (kind) {
      case 'open':
        if (entry.kind === 'dir') void load(id, nodeId, entry.path, 'navigate');
        else if (entry.kind === 'symlink') void openSymlink(id, nodeId, entry);
        else void openPreview(nodeId, entry);
        break;
      case 'preview':
        void openPreview(nodeId, entry);
        break;
      case 'download':
        triggerDownload(client.downloadUrl(nodeId, entry.path));
        break;
      case 'rename':
        showDialog({ type: 'rename', pane: id, nodeId, entry });
        break;
      case 'delete':
        showDialog({ type: 'delete', pane: id, nodeId, entries: [entry] });
        break;
      case 'transfer':
        void handleTransfer(id, [entry]);
        break;
    }
  });

  const handlers = useMemo<PaneHandlers>(
    () => ({ selectNode, navigate, refresh, restore, patch, upload, action, transfer, mkdir, removeMany }),
    [selectNode, navigate, refresh, restore, patch, upload, action, transfer, mkdir, removeMany]
  );

  /* -------------------------------------------------------------- effects */

  useEffect(() => {
    if (!open) return;
    void initialise();
    void refreshJobs();
  }, [open, client, initialise, refreshJobs]);

  useEffect(() => {
    if (liveTransferJob) ingestJobs([liveTransferJob], liveTransferJob !== initialLiveJob.current);
  }, [liveTransferJob, ingestJobs]);

  const hasActiveJobs = jobs.some(isActiveJob);
  useEffect(() => {
    if (!hasActiveJobs) return;
    let stopped = false;
    let timer = 0;
    const tick = async () => {
      const ok = await refreshJobs();
      if (!stopped) timer = window.setTimeout(() => void tick(), ok ? POLL_MS : POLL_BACKOFF_MS);
    };
    timer = window.setTimeout(() => void tick(), POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [hasActiveJobs, client, refreshJobs]);

  const hasActiveUploads = uploads.some((t) => t.status === 'queued' || t.status === 'running');
  useEffect(() => {
    if (!hasActiveUploads) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasActiveUploads]);

  useEffect(() => {
    const activeControllers = controllers.current;
    const timers = refreshTimers.current;
    return () => {
      activeControllers.forEach((c) => c.abort());
      timers.forEach((t) => window.clearTimeout(t));
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const activeConflict = dialog ? undefined : conflicts[0];

  const handleKeyDown = useStable((e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      if (dialog) {
        if (!dialogBusy) showDialog(null);
      } else if (activeConflict) resolveConflict(activeConflict, false, false);
      else if (preview) closePreview();
      else onClose();
      return;
    }
    if (e.key !== 'Tab' || !rootRef.current) return;
    const scopeEl = rootRef.current.querySelector<HTMLElement>('[role="alertdialog"]') ?? rootRef.current;
    const focusable = Array.from(
      scopeEl.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)')
    ).filter((el) => el.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const current = document.activeElement;
    const outside = !scopeEl.contains(current) || current === scopeEl;
    if (e.shiftKey ? outside || current === first : outside || current === last) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  });

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    rootRef.current?.focus();
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [open, handleKeyDown]);

  /* --------------------------------------------------------------- render */

  if (!open) return null;

  const queueItems: QueueItem[] = [
    ...uploads.map<QueueItem>((t) => ({
      key: t.id,
      kind: 'upload',
      name: t.file.name,
      isDir: false,
      route: `本设备 → ${t.nodeLabel}`,
      routeTitle: joinPath(t.destDir, t.file.name),
      status: t.status,
      loaded: t.loaded,
      total: t.total,
      speedBps: t.speedBps,
      startedAt: t.createdAt,
      error: t.error,
      onAbort: () => abortUpload(t.id),
      onRetry: t.status === 'failed' || t.status === 'aborted' ? () => retryUpload(t.id) : undefined,
      onDismiss: t.status === 'conflict' ? undefined : () => dismissUpload(t.id),
    })),
    ...jobs
      .filter((j) => !dismissedJobs.has(j.id))
      // The backend may also report this tab's own chunked uploads as jobs.
      .filter((j) => j.kind !== 'upload' || !uploads.some((t) => t.nodeId === j.destNodeId && t.file.name === j.fileName))
      .map<QueueItem>((j) => ({
        key: j.id,
        kind: j.kind === 'upload' ? 'upload' : 'transfer',
        name: j.fileName,
        isDir: j.isDir,
        route: `${nodeLabel(j.sourceNodeId)} → ${nodeLabel(j.destNodeId)}`,
        routeTitle: `${j.sourcePath} → ${j.destPath}`,
        status: j.status,
        loaded: j.bytesTransferred,
        total: j.totalBytes,
        speedBps: j.speedBps,
        startedAt: Date.parse(j.startedAt) || 0,
        error: j.status === 'failed' ? j.error || '未知错误' : undefined,
        onAbort: () => void abortJob(j),
        onDismiss: () => setDismissedJobs((prev) => new Set(prev).add(j.id)),
      })),
  ];
  const isLive = (item: QueueItem) => item.status === 'queued' || item.status === 'running' || item.status === 'conflict';
  queueItems.sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.startedAt - a.startedAt);
  const liveItems = queueItems.filter(isLive);
  const finishedCount = queueItems.length - liveItems.length;
  const totalSpeed = liveItems.reduce((sum, i) => sum + (i.status === 'running' ? i.speedBps : 0), 0);

  const clearFinished = () => {
    for (const [id, t] of uploadsRef.current) {
      if (t.status === 'done' || t.status === 'failed' || t.status === 'aborted') uploadsRef.current.delete(id);
    }
    publishUploads();
    setDismissedJobs((prev) => new Set([...prev, ...jobs.filter((j) => !isActiveJob(j)).map((j) => j.id)]));
  };

  const transferLabel = (from: PaneId): string => {
    if (dual) return from === 'left' ? '传到右侧' : '传到左侧';
    const target = panes[otherPane(from)];
    const name = from === 'left' ? 'B 栏' : 'A 栏';
    return target.nodeId ? `传到 ${name}（${nodeLabel(target.nodeId)}）` : `传到 ${name}`;
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm lg:p-4"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => e.preventDefault()}
    >
      <div
        ref={rootRef}
        role="dialog"
        aria-modal="true"
        aria-label="文件浏览与跨机器传输中心"
        tabIndex={-1}
        className="safe-top relative flex h-[100dvh] w-full flex-col overflow-hidden border-slate-700/80 bg-[#0e1420] shadow-2xl outline-none lg:h-[90vh] lg:max-w-[100rem] lg:rounded-xl lg:border"
      >
        {/* Header */}
        <div className="flex items-center gap-2 border-b border-slate-800 px-3 py-2 lg:px-4">
          <ArrowLeftRight className="h-4 w-4 shrink-0 text-sky-400" />
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-100">文件浏览与跨机器传输</h2>
          {isDesktop && (
            <div className="flex rounded-lg border border-slate-700/80 bg-slate-950 p-0.5 text-xs">
              {(['dual', 'single'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={layout === mode}
                  onClick={() => setLayout(mode)}
                  className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 ${
                    layout === mode ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {mode === 'dual' ? <Columns2 className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5" />}
                  {mode === 'dual' ? '双栏互传' : '单栏宽屏'}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            disabled={nodesLoading}
            onClick={() => void initialise()}
            title="刷新节点"
            aria-label="刷新节点列表"
            className={ICON_BUTTON}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${nodesLoading ? 'animate-spin text-sky-400' : ''}`} />
          </button>
          <button type="button" onClick={onClose} aria-label="关闭" className={ICON_BUTTON}>
            <X className="h-4 w-4" />
          </button>
        </div>

        {notice && (
          <div
            role="status"
            className={`border-b border-slate-800 px-4 py-1.5 text-xs ${
              notice.level === 'error' ? 'text-rose-300' : notice.level === 'success' ? 'text-emerald-300' : 'text-slate-300'
            }`}
          >
            {notice.msg}
          </div>
        )}

        {/* A/B switcher for single-pane layouts */}
        {!dual && nodes.length > 0 && (
          <div className="flex gap-1 border-b border-slate-800 bg-slate-950 p-1">
            {PANE_IDS.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={activePane === id}
                onClick={() => setActivePane(id)}
                className={`min-h-10 min-w-0 flex-1 rounded px-2 text-xs lg:min-h-8 ${
                  activePane === id ? 'bg-sky-600 font-medium text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span className="block truncate">
                  {id === 'left' ? 'A 栏' : 'B 栏'}（{panes[id].nodeId ? nodeLabel(panes[id].nodeId) : '未选择'}）
                </span>
              </button>
            ))}
          </div>
        )}

        {/* Panes */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          {nodesError && (
            <ErrorPanel title="无法获取机器列表" error={nodesError}>
              <SecondaryButton onClick={() => void initialise()}>
                <RefreshCw className="h-3.5 w-3.5" />
                重试
              </SecondaryButton>
            </ErrorPanel>
          )}
          {nodes.length === 0 ? (
            !nodesError && (
              <div role="status" className="flex flex-1 items-center justify-center gap-2 p-10 text-xs text-slate-400">
                {nodesLoading ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
                    正在发现 Tailscale 机器...
                  </>
                ) : (
                  '还没有可浏览的机器。请先添加 SSH 主机，或让工作站注册到 Hub。'
                )}
              </div>
            )
          ) : (
            <div className="flex min-h-0 flex-1 divide-x divide-slate-800">
              {PANE_IDS.map((id) => (
                <FilePane
                  key={id}
                  id={id}
                  state={panes[id]}
                  nodes={nodes}
                  visible={dual || activePane === id}
                  hoverRows={isDesktop && canHover}
                  transferLabel={transferLabel(id)}
                  transferBlocked={transferBlockedFor(id)}
                  handlers={handlers}
                />
              ))}
            </div>
          )}
        </div>

        {/* Queue */}
        <div className="safe-bottom shrink-0 border-t border-slate-800 bg-[#0e1420]">
          <div className="flex items-center gap-2 pr-2">
            <button
              type="button"
              aria-expanded={queueOpen}
              onClick={() => setQueueOpen((v) => !v)}
              className="flex min-h-10 min-w-0 flex-1 items-center gap-2 px-3 text-left text-xs text-slate-300 hover:text-slate-100 lg:min-h-8"
            >
              {queueOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronUp className="h-3.5 w-3.5 shrink-0" />}
              <span className="font-medium">传输任务</span>
              <span className="truncate tabular-nums text-slate-400">
                {liveItems.length > 0
                  ? `${liveItems.length} 个进行中${totalSpeed > 0 ? ` · ${formatSpeed(totalSpeed)}` : ''}`
                  : finishedCount > 0
                    ? `${finishedCount} 个已结束`
                    : '暂无任务'}
              </span>
              {jobsStale && <span className="shrink-0 text-amber-300">进度暂时无法更新</span>}
            </button>
            {finishedCount > 0 && (
              <button
                type="button"
                onClick={clearFinished}
                className="min-h-9 shrink-0 rounded px-2 text-[11px] text-slate-400 hover:bg-slate-800 hover:text-slate-200 lg:min-h-7"
              >
                清除已结束
              </button>
            )}
          </div>
          {queueOpen &&
            (queueItems.length > 0 ? (
              <ul className="max-h-[32vh] overflow-y-auto overscroll-contain border-t border-slate-800 lg:max-h-52">
                {queueItems.map((item) => (
                  <QueueRow key={item.key} item={item} />
                ))}
              </ul>
            ) : (
              <div className="border-t border-slate-800 p-4 text-center text-xs text-slate-400">
                上传文件，或勾选项目传到另一台机器，进度会显示在这里。
              </div>
            ))}
        </div>

        {preview && (
          <PreviewDrawer
            preview={preview}
            nodeLabel={nodeLabel(preview.nodeId)}
            inlineUrl={client.downloadUrl(preview.nodeId, preview.entry.path, true)}
            onDownload={() => triggerDownload(client.downloadUrl(preview.nodeId, preview.entry.path))}
            onRetry={() => void openPreview(preview.nodeId, preview.entry)}
            onClose={closePreview}
          />
        )}

        {dialog?.type === 'mkdir' && (
          <NameDialog
            title={`在 ${nodeLabel(dialog.nodeId)} 新建文件夹`}
            initialName=""
            dir={dialog.dir}
            submitLabel="创建"
            busy={dialogBusy}
            error={dialogError}
            onCancel={() => showDialog(null)}
            onSubmit={(name) =>
              void runDialog(async () => {
                await client.mkdir(dialog.nodeId, dialog.dir, name);
                notify(`已创建文件夹「${name}」`, 'success');
              }, dialog.nodeId)
            }
          />
        )}
        {dialog?.type === 'rename' && (
          <NameDialog
            title={`重命名「${dialog.entry.name}」`}
            initialName={dialog.entry.name}
            dir={dialog.entry.path}
            submitLabel="重命名"
            busy={dialogBusy}
            error={dialogError}
            onCancel={() => showDialog(null)}
            onSubmit={(name) =>
              void runDialog(async () => {
                await client.rename(dialog.nodeId, dialog.entry.path, name);
                notify(`已重命名为「${name}」`, 'success');
              }, dialog.nodeId)
            }
          />
        )}
        {dialog?.type === 'delete' && (
          <DeleteDialog
            entries={dialog.entries}
            nodeLabel={nodeLabel(dialog.nodeId)}
            busy={dialogBusy}
            error={dialogError}
            onCancel={() => showDialog(null)}
            onConfirm={() =>
              void runDialog(async () => {
                const { removed } = await client.remove(
                  dialog.nodeId,
                  dialog.entries.map((e) => e.path)
                );
                const missed = dialog.entries.length - removed.length;
                if (missed > 0) notify(`已删除 ${removed.length} 项，另有 ${missed} 项未删除`, 'error');
                else notify(`已删除 ${removed.length} 项`, 'success');
              }, dialog.nodeId)
            }
          />
        )}
        {activeConflict && (
          <ConflictDialog
            key={activeConflict.key}
            conflict={activeConflict}
            onResolve={(overwrite, applyToBatch) => resolveConflict(activeConflict, overwrite, applyToBatch)}
          />
        )}
      </div>
    </div>
  );
};
