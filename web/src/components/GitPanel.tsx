import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AtSign,
  Bot,
  Check,
  Columns2,
  ExternalLink,
  FileCode2,
  FileText,
  FolderTree,
  GitBranch,
  GitCommit,
  GitFork,
  GitMerge,
  GitPullRequestDraft,
  History,
  Network,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Rows3,
  Save,
  Search,
  Sparkles,
  Square,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import type {
  CheckpointRecord,
  GitDiffFile,
  GitDiffHunk,
  GitStatusPayload,
  HostConfig,
  LocalRunInfo,
  PortForwardInfo,
  ProjectFileEntry,
  ProjectInfo,
  ThreadRecord,
} from '@taildeck/shared';
import { api } from '../api';

interface GitPanelProps {
  project: ProjectInfo;
  activeWorktreePath?: string;
  activeThreadId?: string | null;
  hosts: HostConfig[];
  localRuns: Array<LocalRunInfo & { output: string }>;
  portForwards: PortForwardInfo[];
  detectedPorts: Array<{ hostId: string; port: number }>;
  focusFile?: string | null;
  onAttachFile?: (filePath: string) => void;
  onReviewFile?: (filePath: string) => void;
  onPortForwardsChanged: (forwards: PortForwardInfo[]) => void;
  onForkedThread?: (thread: ThreadRecord, wtPath: string, wtSlug: string) => void;
  onSelectWorktree: (wtPath: string | undefined, wtSlug: string | undefined) => void;
  onRefreshProjects: () => Promise<void>;
  onToast: (msg: string, level?: 'info' | 'success' | 'error') => void;
  refreshTrigger: number;
}

type DiffViewMode = 'unified' | 'split';
type DiffLineKind = 'add' | 'del' | 'context' | 'note';

interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldNum?: number;
  newNum?: number;
}

interface SplitRow {
  left?: DiffLine;
  right?: DiffLine;
}

interface DiffFileStats {
  additions: number;
  deletions: number;
  binary: boolean;
}

const DIFF_VIEW_STORAGE_KEY = 'td_diff_view';
const WIDE_SCREEN_QUERY = '(min-width: 768px)';

const DIFF_LINE_CLASS: Record<DiffLineKind, string> = {
  add: 'bg-emerald-500/12 text-emerald-300',
  del: 'bg-rose-500/12 text-rose-300',
  context: 'text-slate-400',
  note: 'italic text-slate-500',
};

function numberHunkLines(hunk: GitDiffHunk): DiffLine[] {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  return hunk.lines.map((text): DiffLine => {
    if (text.startsWith('+')) return { kind: 'add', text, newNum: newLine++ };
    if (text.startsWith('-')) return { kind: 'del', text, oldNum: oldLine++ };
    // The "No newline at end of file" marker is not a source line, so it must not advance numbering.
    if (text.startsWith('\\')) return { kind: 'note', text };
    return { kind: 'context', text, oldNum: oldLine++, newNum: newLine++ };
  });
}

/** Pairs each run of deletions with the additions that follow it, row by row. */
function buildSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  let prevKind: DiffLineKind = 'context';

  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
      rows.push({ left: dels[i], right: adds[i] });
    }
    dels = [];
    adds = [];
  };

  for (const line of lines) {
    if (line.kind === 'note') {
      if (prevKind === 'del') dels.push(line);
      else if (prevKind === 'add') adds.push(line);
      else rows.push({ left: line, right: line });
      continue;
    }
    if (line.kind === 'del') {
      if (adds.length > 0) flush();
      dels.push(line);
    } else if (line.kind === 'add') {
      adds.push(line);
    } else {
      flush();
      rows.push({ left: line, right: line });
    }
    prevKind = line.kind;
  }
  flush();
  return rows;
}

const SplitCell: React.FC<{ line?: DiffLine; num?: number; divider?: boolean }> = ({ line, num, divider }) => (
  <div
    className={`flex min-w-0 ${divider ? 'border-r border-slate-700/80' : ''} ${
      line ? DIFF_LINE_CLASS[line.kind] : 'bg-slate-900/50'
    }`}
  >
    <span className="w-8 shrink-0 select-none border-r border-slate-800/80 pr-1.5 text-right text-[10px] text-slate-600">
      {num ?? ''}
    </span>
    <span className="min-w-0 flex-1 whitespace-pre-wrap break-all px-2">{line?.text || ' '}</span>
  </div>
);

const HunkBody: React.FC<{ hunk: GitDiffHunk; split: boolean }> = ({ hunk, split }) => {
  const lines = useMemo(() => numberHunkLines(hunk), [hunk]);
  const rows = useMemo(() => (split ? buildSplitRows(lines) : []), [lines, split]);

  return (
    <div className="overflow-x-auto py-1">
      {split ? (
        <div className="min-w-[560px]">
          {rows.map((row, idx) => (
            <div key={idx} className="grid grid-cols-2 leading-5">
              <SplitCell line={row.left} num={row.left?.oldNum} divider />
              <SplitCell line={row.right} num={row.right?.newNum} />
            </div>
          ))}
        </div>
      ) : (
        <div className="w-max min-w-full">
          {lines.map((line, idx) => (
            <div key={idx} className={`flex leading-5 ${DIFF_LINE_CLASS[line.kind]}`}>
              <span className="w-8 shrink-0 select-none pr-1.5 text-right text-[10px] text-slate-600">
                {line.oldNum ?? ''}
              </span>
              <span className="w-8 shrink-0 select-none border-r border-slate-800/80 pr-1.5 text-right text-[10px] text-slate-600">
                {line.newNum ?? ''}
              </span>
              <span className="whitespace-pre pl-2">{line.text || ' '}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

function useWideScreen(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE_SCREEN_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia(WIDE_SCREEN_QUERY);
    const onChange = () => setWide(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return wide;
}

export const GitPanel: React.FC<GitPanelProps> = ({
  project,
  activeWorktreePath,
  activeThreadId,
  hosts,
  localRuns,
  portForwards,
  detectedPorts,
  focusFile,
  onAttachFile,
  onReviewFile,
  onPortForwardsChanged,
  onForkedThread,
  onSelectWorktree,
  onRefreshProjects,
  onToast,
  refreshTrigger,
}) => {
  const [tab, setTab] = useState<'diff' | 'files' | 'checkpoints' | 'worktrees' | 'ports' | 'runner' | 'rules'>('diff');
  const [status, setStatus] = useState<GitStatusPayload | null>(null);
  const [diffs, setDiffs] = useState<GitDiffFile[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [diffFilter, setDiffFilter] = useState('');
  const [diffStats, setDiffStats] = useState<Record<string, DiffFileStats>>({});
  const [diffView, setDiffView] = useState<DiffViewMode>(() =>
    localStorage.getItem(DIFF_VIEW_STORAGE_KEY) === 'split' ? 'split' : 'unified'
  );
  const wideScreen = useWideScreen();
  const [commitMsg, setCommitMsg] = useState('');
  const [generatingCommit, setGeneratingCommit] = useState(false);
  const [stageAllOnCommit, setStageAllOnCommit] = useState(true);
  const [busy, setBusy] = useState(false);

  // Checkpoints timeline state
  const [checkpoints, setCheckpoints] = useState<CheckpointRecord[]>([]);
  const [cpLabel, setCpLabel] = useState('');

  // Port forward state
  const [pfHostId, setPfHostId] = useState(hosts[0]?.id || '');
  const [pfRemotePort, setPfRemotePort] = useState('3000');
  const [pfLocalPort, setPfLocalPort] = useState('');

  // Files browser state
  const [fileQuery, setFileQuery] = useState('');
  const [projectFiles, setProjectFiles] = useState<ProjectFileEntry[]>([]);
  const [previewFile, setPreviewFile] = useState<{ path: string; content: string; truncated: boolean; size: number } | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);

  // Worktree state
  const [newWtSlug, setNewWtSlug] = useState('');
  const [newWtHostId, setNewWtHostId] = useState(hosts[0]?.id || '');

  // Local runner state
  const [runCmd, setRunCmd] = useState('npm test');

  // Rules editor state
  const [ruleFile, setRuleFile] = useState<'CLAUDE.md' | 'AGENTS.md'>('CLAUDE.md');
  const [ruleContent, setRuleContent] = useState('');
  const [ruleDirty, setRuleDirty] = useState(false);

  // Request sequence guards to discard stale responses on rapid switches
  const statusSeqRef = useRef(0);
  const diffSeqRef = useRef(0);

  const loadStatus = useCallback(async () => {
    if (!project.isGit) {
      setStatus(null);
      setDiffs([]);
      return;
    }
    const seq = ++statusSeqRef.current;
    try {
      const st = await api.gitStatus(project.id, activeWorktreePath);
      if (seq !== statusSeqRef.current) return;
      setStatus(st);
      // Cached line counts may be outdated after any status change; the selected file reloads right away.
      setDiffStats({});
      setSelectedFile((prev) => {
        if (prev && st.files.some((f) => f.path === prev)) return prev;
        return st.files[0]?.path || null;
      });
    } catch (err) {
      if (seq === statusSeqRef.current) {
        onToast(`读取 Git 状态失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    }
  }, [project.id, project.isGit, activeWorktreePath, onToast]);

  const loadSelectedDiff = useCallback(async (fileToLoad: string | null) => {
    if (!project.isGit || !fileToLoad) {
      setDiffs([]);
      return;
    }
    const seq = ++diffSeqRef.current;
    try {
      const df = await api.gitDiff(project.id, activeWorktreePath, fileToLoad);
      if (seq !== diffSeqRef.current) return;
      setDiffs(df.diffs);
      if (df.diffs.length > 0) {
        const stats: DiffFileStats = {
          additions: df.diffs.reduce((sum, d) => sum + d.additions, 0),
          deletions: df.diffs.reduce((sum, d) => sum + d.deletions, 0),
          binary: df.diffs.some((d) => d.binary),
        };
        setDiffStats((prev) => ({ ...prev, [fileToLoad]: stats }));
      }
    } catch {
      if (seq === diffSeqRef.current) setDiffs([]);
    }
  }, [project.id, project.isGit, activeWorktreePath]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus, refreshTrigger]);

  useEffect(() => {
    void loadSelectedDiff(selectedFile);
  }, [loadSelectedDiff, selectedFile, status]);

  useEffect(() => {
    setDiffFilter('');
  }, [project.id, activeWorktreePath]);

  const changeDiffView = (mode: DiffViewMode) => {
    setDiffView(mode);
    localStorage.setItem(DIFF_VIEW_STORAGE_KEY, mode);
  };

  // Open file preview automatically when user clicks a file path chip inside Markdown
  const openFilePreview = useCallback(
    async (relPath: string) => {
      setTab('files');
      setLoadingFile(true);
      try {
        const res = await api.readFile(project.id, relPath, activeWorktreePath);
        setPreviewFile(res);
      } catch (err) {
        onToast(err instanceof Error ? err.message : `无法读取文件 ${relPath}`, 'error');
      } finally {
        setLoadingFile(false);
      }
    },
    [project.id, activeWorktreePath, onToast]
  );

  useEffect(() => {
    if (focusFile) {
      void openFilePreview(focusFile);
    }
  }, [focusFile, openFilePreview]);

  useEffect(() => {
    if (tab !== 'files') return;
    api
      .listFiles(project.id, fileQuery, 120, activeWorktreePath)
      .then((res) => setProjectFiles(res.files))
      .catch(() => setProjectFiles([]));
  }, [tab, project.id, fileQuery, activeWorktreePath, refreshTrigger]);

  const loadCheckpoints = useCallback(async () => {
    try {
      const res = await api.listCheckpoints({ projectId: project.id });
      setCheckpoints(res.checkpoints);
    } catch {
      setCheckpoints([]);
    }
  }, [project.id]);

  useEffect(() => {
    if (tab === 'checkpoints') {
      void loadCheckpoints();
    }
  }, [tab, loadCheckpoints, refreshTrigger]);

  useEffect(() => {
    if (!pfHostId && hosts[0]?.id) {
      setPfHostId(hosts[0].id);
    }
  }, [hosts, pfHostId]);

  useEffect(() => {
    if (tab !== 'rules') return;
    api
      .readRule(project.id, ruleFile)
      .then((res) => {
        setRuleContent(res.content);
        setRuleDirty(false);
      })
      .catch(() => {
        setRuleContent('');
        setRuleDirty(false);
      });
  }, [project.id, ruleFile, tab]);

  const runGitAction = async (fn: () => Promise<unknown>, successMsg?: string) => {
    setBusy(true);
    try {
      await fn();
      if (successMsg) onToast(successMsg, 'success');
      await loadStatus();
      await onRefreshProjects();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateCommit = async () => {
    setGeneratingCommit(true);
    try {
      const res = await api.generateCommitMessage(project.id, activeWorktreePath);
      setCommitMsg(res.message);
      onToast(res.source === 'ai' ? '已由本机 DeepSeek Flash 生成提交信息' : '已按变更文件生成提交信息', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '生成 Commit 信息失败', 'error');
    } finally {
      setGeneratingCommit(false);
    }
  };

  const projectRuns = localRuns.filter((r) => r.projectId === project.id);
  const diffQuery = diffFilter.trim().toLowerCase();
  const changedFiles = status?.files ?? [];
  const visibleFiles = diffQuery
    ? changedFiles.filter((f) => f.path.toLowerCase().includes(diffQuery))
    : changedFiles;
  const splitActive = diffView === 'split' && wideScreen;

  return (
    <div className="flex h-full flex-col bg-[#0d121c] text-slate-200">
      {/* Sub-tabs */}
      <div className="flex items-center justify-between border-b border-slate-800/80 px-2 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-0.5">
          {[
            { id: 'diff', label: 'Diff', icon: GitCommit },
            { id: 'files', label: '文件', icon: FolderTree },
            { id: 'checkpoints', label: '时间轴', icon: History },
            { id: 'worktrees', label: 'Worktree', icon: GitBranch },
            { id: 'ports', label: '端口', icon: Network },
            { id: 'runner', label: '运行', icon: Play },
            { id: 'rules', label: '规则', icon: FileCode2 },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id as typeof tab)}
                className={`inline-flex items-center gap-1 rounded px-2 py-1 transition ${
                  tab === item.id
                    ? 'bg-sky-500/20 text-sky-300'
                    : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {item.label}
              </button>
            );
          })}
        </div>
        {tab === 'diff' && (
          <button
            onClick={() => void loadStatus()}
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            title="刷新本地 Git 状态"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
          </button>
        )}
      </div>

      {/* TAB 1: GIT DIFF & COMMIT */}
      {tab === 'diff' && (
        <div className="flex min-h-0 flex-1 flex-col">
          {!project.isGit ? (
            <div className="p-4 text-xs text-slate-400">该目录不是 Git 仓库，可在「文件」标签页浏览源码。</div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2 border-b border-slate-800/70 bg-[#101725] px-3 py-2 text-xs">
                <div className="flex items-center gap-2 truncate">
                  <GitBranch className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  <span className="font-mono font-medium text-slate-100">{status?.branch || project.branch || 'HEAD'}</span>
                  {status && (status.ahead > 0 || status.behind > 0) && (
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] text-sky-300">
                      ↑{status.ahead} ↓{status.behind}
                    </span>
                  )}
                </div>
                <button
                  disabled={busy}
                  onClick={() =>
                    void runGitAction(
                      () => api.gitPush(project.id, { worktreePath: activeWorktreePath }),
                      '已从本地推送至 GitHub'
                    )
                  }
                  className="inline-flex items-center gap-1 rounded bg-emerald-600/90 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <UploadCloud className="h-3.5 w-3.5" />
                  Push
                </button>
              </div>

              {/* Changed files filter */}
              {changedFiles.length > 0 && (
                <div className="flex items-center gap-1.5 border-b border-slate-800/70 px-3 py-1.5 text-xs">
                  <Search className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                  <input
                    value={diffFilter}
                    onChange={(e) => setDiffFilter(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') setDiffFilter('');
                    }}
                    placeholder="按路径过滤变更文件..."
                    aria-label="按路径过滤变更文件"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    className="min-w-0 flex-1 bg-transparent font-mono text-slate-200 placeholder:text-slate-500 focus:outline-none"
                  />
                  {diffFilter && (
                    <button
                      type="button"
                      onClick={() => setDiffFilter('')}
                      className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                      title="清除过滤"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                  <span className="shrink-0 font-mono text-[10px] text-slate-500">
                    {diffQuery ? `${visibleFiles.length}/${changedFiles.length}` : changedFiles.length}
                  </span>
                </div>
              )}

              {/* Changed files list */}
              <div className="max-h-40 overflow-y-auto border-b border-slate-800/70">
                {changedFiles.length === 0 ? (
                  <div className="px-3 py-3 text-xs text-slate-500">工作区干净，暂无未提交修改。</div>
                ) : visibleFiles.length === 0 ? (
                  <div className="px-3 py-3 text-xs text-slate-500">没有路径匹配「{diffFilter.trim()}」的变更文件。</div>
                ) : (
                  <div className="divide-y divide-slate-800/50">
                    {visibleFiles.map((f) => (
                      <div
                        key={f.path}
                        onClick={() => setSelectedFile(f.path)}
                        className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-xs ${
                          selectedFile === f.path ? 'bg-sky-500/15 text-sky-200' : 'hover:bg-slate-800/50'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={`w-4 shrink-0 text-center font-mono text-[10px] font-bold ${
                              f.untracked
                                ? 'text-emerald-400'
                                : f.staged
                                  ? 'text-sky-400'
                                  : 'text-amber-400'
                            }`}
                          >
                            {f.untracked ? 'U' : `${f.indexStatus}${f.workTreeStatus}`.trim()}
                          </span>
                          <span className="truncate font-mono" title={f.path}>
                            {f.path}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
                          {diffStats[f.path] &&
                            (diffStats[f.path].binary ? (
                              <span className="mr-0.5 rounded bg-slate-800 px-1 font-mono text-[10px] text-slate-400">BIN</span>
                            ) : (
                              <span className="mr-0.5 font-mono text-[10px]">
                                <span className="text-emerald-400">+{diffStats[f.path].additions}</span>
                                <span className="text-slate-600"> / </span>
                                <span className="text-rose-400">-{diffStats[f.path].deletions}</span>
                              </span>
                            ))}
                          {onAttachFile && (
                            <button
                              onClick={() => onAttachFile(f.path)}
                              className="rounded p-0.5 text-sky-400 hover:bg-sky-500/20"
                              title="引用此文件到对话"
                            >
                              <AtSign className="h-3 w-3" />
                            </button>
                          )}
                          {f.staged ? (
                            <button
                              onClick={() =>
                                void runGitAction(() =>
                                  api.gitUnstage(project.id, { path: f.path, worktreePath: activeWorktreePath })
                                )
                              }
                              className="rounded px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-700"
                              title="取消暂存"
                            >
                              -
                            </button>
                          ) : (
                            <button
                              onClick={() =>
                                void runGitAction(() =>
                                  api.gitStage(project.id, { path: f.path, worktreePath: activeWorktreePath })
                                )
                              }
                              className="rounded px-1.5 py-0.5 text-[10px] text-emerald-300 hover:bg-slate-700"
                              title="暂存文件"
                            >
                              +
                            </button>
                          )}
                          <button
                            onClick={() => {
                              if (window.confirm(`确认丢弃本地修改：${f.path}？`)) {
                                void runGitAction(() =>
                                  api.gitDiscard(project.id, {
                                    path: f.path,
                                    untracked: f.untracked,
                                    worktreePath: activeWorktreePath,
                                  })
                                );
                              }
                            }}
                            className="rounded p-0.5 text-rose-400 hover:bg-rose-500/20"
                            title="丢弃修改"
                          >
                            <RotateCcw className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Diff toolbar: selected file, view mode, agent review */}
              {selectedFile && (
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-slate-800/70 bg-[#101725] px-3 py-1.5 text-[11px]">
                  <span className="min-w-0 flex-1 basis-32 truncate font-mono text-slate-200" title={selectedFile}>
                    {selectedFile}
                  </span>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <div className="flex rounded border border-slate-700/80 bg-slate-950 p-0.5" role="group" aria-label="Diff 视图">
                      {(
                        [
                          { mode: 'unified', label: '行内', title: '行内视图 (Unified)', icon: Rows3 },
                          { mode: 'split', label: '双栏', title: '双栏视图 (Split)，窄屏自动显示为行内', icon: Columns2 },
                        ] as const
                      ).map((opt) => {
                        const Icon = opt.icon;
                        return (
                          <button
                            key={opt.mode}
                            type="button"
                            aria-pressed={diffView === opt.mode}
                            onClick={() => changeDiffView(opt.mode)}
                            title={opt.title}
                            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition ${
                              diffView === opt.mode
                                ? 'bg-sky-500/20 text-sky-300'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            <Icon className="h-3 w-3" />
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                    {onReviewFile && (
                      <button
                        type="button"
                        onClick={() => onReviewFile(selectedFile)}
                        className="inline-flex items-center gap-1 rounded bg-indigo-600/80 px-2 py-1 font-medium text-white hover:bg-indigo-500"
                      >
                        <Bot className="h-3 w-3" />
                        让 Agent 审查此 Diff
                      </button>
                    )}
                  </div>
                  {diffView === 'split' && !wideScreen && (
                    <div className="w-full text-[10px] text-slate-500">屏幕较窄，已自动以行内视图显示。</div>
                  )}
                </div>
              )}

              {/* Hunk-level Diff Viewer with line numbers */}
              <div className="min-h-0 flex-1 overflow-y-auto bg-[#090d15] p-2 font-mono text-[11px]">
                {diffs.length === 0 ? (
                  <div className="p-3 text-slate-500">选择上方变更文件查看带行号的逐块 Diff（按需加载，极速不卡顿）。</div>
                ) : (
                  diffs.map((df) => (
                    <div key={`${df.path}-${df.staged}`} className="mb-3 rounded border border-slate-800 bg-[#0d121d]">
                      <div className="sticky top-0 z-10 flex items-center justify-between border-b border-slate-800 bg-[#0f1624] px-2.5 py-1.5 text-[11px]">
                        <span className="truncate font-semibold text-slate-200">
                          {df.path}{' '}
                          <span className="ml-1 rounded bg-slate-800 px-1 py-0.5 text-[10px] text-slate-400">
                            {df.staged ? 'Staged' : 'Unstaged'}
                          </span>
                        </span>
                        <span className="shrink-0">
                          <span className="text-emerald-400">+{df.additions}</span>{' '}
                          <span className="text-rose-400">-{df.deletions}</span>
                        </span>
                      </div>
                      {df.binary ? (
                        <div className="p-2 text-slate-500">{df.rawDiff}</div>
                      ) : (
                        df.hunks.map((hunk) => {
                          return (
                            <div key={hunk.id} className="border-b border-slate-800/70 last:border-b-0">
                              <div className="flex items-center justify-between bg-slate-900/90 px-2 py-1 text-[10px] text-sky-300">
                                <span className="truncate">{hunk.header}</span>
                                {!status?.files.find((f) => f.path === df.path)?.untracked && (
                                  <div className="flex shrink-0 gap-1">
                                    <button
                                      onClick={() =>
                                        void runGitAction(() =>
                                          api.gitHunk(project.id, {
                                            patch: hunk.patch,
                                            action: df.staged ? 'unstage' : 'stage',
                                            worktreePath: activeWorktreePath,
                                          })
                                        )
                                      }
                                      className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-200 hover:bg-sky-600"
                                    >
                                      {df.staged ? 'Unstage' : 'Stage Hunk'}
                                    </button>
                                    {!df.staged && (
                                      <button
                                        onClick={() =>
                                          void runGitAction(() =>
                                            api.gitHunk(project.id, {
                                              patch: hunk.patch,
                                              action: 'discard',
                                              worktreePath: activeWorktreePath,
                                            })
                                          )
                                        }
                                        className="rounded bg-rose-950/80 px-1.5 py-0.5 text-rose-300 hover:bg-rose-700"
                                      >
                                        Discard
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                              <HunkBody hunk={hunk} split={splitActive} />
                            </div>
                          );
                        })
                      )}
                    </div>
                  ))
                )}
              </div>

              {/* Commit box with AI DeepSeek Flash Generator */}
              <div className="border-t border-slate-800/80 bg-[#101725] p-2.5">
                <div className="mb-1.5 flex items-center justify-between text-[11px]">
                  <span className="text-slate-400">本地 Commit 提交</span>
                  <button
                    disabled={generatingCommit || !status || status.files.length === 0}
                    onClick={() => void handleGenerateCommit()}
                    className="inline-flex items-center gap-1 rounded bg-indigo-600/80 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                    title="调用本机 DeepSeek Flash 快速分析本地 Diff 生成提交信息"
                  >
                    <Sparkles className={`h-3 w-3 ${generatingCommit ? 'animate-spin' : ''}`} />
                    {generatingCommit ? '生成中...' : 'AI 生成 Commit'}
                  </button>
                </div>
                <textarea
                  rows={2}
                  value={commitMsg}
                  onChange={(e) => setCommitMsg(e.target.value)}
                  placeholder="输入本地 Git Commit 信息，或点击右上角「AI 生成 Commit」..."
                  className="w-full resize-none rounded border border-slate-700/80 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                />
                <div className="mt-2 flex items-center justify-between gap-2 text-xs">
                  <label className="flex items-center gap-1.5 text-slate-400">
                    <input
                      type="checkbox"
                      checked={stageAllOnCommit}
                      onChange={(e) => setStageAllOnCommit(e.target.checked)}
                      className="rounded border-slate-600 bg-slate-900"
                    />
                    暂存全部变更
                  </label>
                  <button
                    disabled={busy || !commitMsg.trim()}
                    onClick={() =>
                      void runGitAction(async () => {
                        await api.gitCommit(project.id, {
                          message: commitMsg,
                          stageAll: stageAllOnCommit,
                          worktreePath: activeWorktreePath,
                        });
                        setCommitMsg('');
                      }, '本地 Commit 已完成')
                    }
                    className="inline-flex items-center gap-1 rounded bg-sky-600 px-3 py-1 font-medium text-white hover:bg-sky-500 disabled:opacity-40"
                  >
                    <Check className="h-3.5 w-3.5" />
                    本地提交
                  </button>
                </div>
                {status && status.recentCommits.length > 0 && (
                  <div className="mt-2 max-h-20 overflow-y-auto border-t border-slate-800/80 pt-1.5 text-[11px] text-slate-400">
                    {status.recentCommits.slice(0, 4).map((c) => (
                      <div key={c.hash} className="flex items-center gap-2 truncate py-0.5">
                        <span className="font-mono text-sky-400">{c.shortHash}</span>
                        <span className="truncate text-slate-300">{c.subject}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 2: FILE BROWSER & PREVIEW */}
      {tab === 'files' && (
        <div className="flex min-h-0 flex-1 flex-col text-xs">
          <div className="flex items-center gap-1.5 border-b border-slate-800/70 bg-[#101725] p-2">
            <Search className="h-3.5 w-3.5 text-slate-500" />
            <input
              value={fileQuery}
              onChange={(e) => setFileQuery(e.target.value)}
              placeholder="过滤项目文件（支持点击预览或 @引用）..."
              className="flex-1 bg-transparent font-mono text-slate-200 placeholder:text-slate-500 focus:outline-none"
            />
          </div>
          <div className="max-h-48 overflow-y-auto border-b border-slate-800/70 divide-y divide-slate-800/40">
            {projectFiles.length === 0 ? (
              <div className="p-3 text-slate-500">未找到匹配文件</div>
            ) : (
              projectFiles.map((f) => (
                <div
                  key={f.path}
                  onClick={() => void openFilePreview(f.path)}
                  className={`flex cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 ${
                    previewFile?.path === f.path ? 'bg-sky-500/15 text-sky-200' : 'hover:bg-slate-800/50'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5 truncate font-mono text-[11px]">
                    <FileText className="h-3 w-3 shrink-0 text-slate-500" />
                    <span className="truncate">{f.path}</span>
                  </span>
                  {onAttachFile && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onAttachFile(f.path);
                      }}
                      className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-sky-300 hover:bg-sky-600 hover:text-white"
                      title="引用此文件到输入框"
                    >
                      @引用
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-auto bg-[#090d15]">
            {loadingFile ? (
              <div className="p-3 text-slate-500">加载文件中...</div>
            ) : previewFile ? (
              <div className="flex h-full flex-col">
                <div className="flex items-center justify-between border-b border-slate-800 bg-[#0f1624] px-2.5 py-1.5 font-mono text-[11px]">
                  <span className="truncate text-sky-300">{previewFile.path}</span>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-slate-500">{(previewFile.size / 1024).toFixed(1)} KB</span>
                    {onAttachFile && (
                      <button
                        onClick={() => onAttachFile(previewFile.path)}
                        className="rounded bg-sky-600/80 px-1.5 py-0.5 text-[10px] text-white hover:bg-sky-500"
                      >
                        @引用到对话
                      </button>
                    )}
                  </div>
                </div>
                <pre className="min-h-0 flex-1 overflow-auto p-2.5 font-mono text-[11px] leading-5 text-slate-300">
                  {previewFile.content}
                  {previewFile.truncated ? '\n\n... (文件大于 200KB，已截断预览)' : ''}
                </pre>
              </div>
            ) : (
              <div className="p-4 text-slate-500">点击上方文件或在对话中点击文件路径徽章，在此直接查看源码。</div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2.5: CHECKPOINT TIMELINE */}
      {tab === 'checkpoints' && (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 text-xs">
          <div className="rounded-lg border border-slate-800 bg-[#101725] p-3">
            <div className="mb-1.5 flex items-center gap-1.5 font-medium text-slate-100">
              <History className="h-4 w-4 text-sky-400" />
              零污染时间轴快照（每轮 Agent 执行前自动备份）
            </div>
            <p className="mb-2 text-[11px] text-slate-400">
              快照存储在本地隐藏 ref（<code className="text-sky-300">refs/taildeck/checkpoints/*</code>），不污染 Git 历史，随时一键无损回滚或 Fork 新实验分支。
            </p>
            <div className="flex gap-2">
              <input
                value={cpLabel}
                onChange={(e) => setCpLabel(e.target.value)}
                placeholder="手动快照备注（如：重构前基线）"
                className="flex-1 rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100 focus:border-sky-500 focus:outline-none"
              />
              <button
                disabled={busy || !project.isGit}
                onClick={() =>
                  void runGitAction(async () => {
                    await api.createCheckpoint({
                      projectId: project.id,
                      threadId: activeThreadId || undefined,
                      label: cpLabel.trim() || '手动快照',
                      worktreePath: activeWorktreePath,
                    });
                    setCpLabel('');
                    await loadCheckpoints();
                  }, '已创建 Checkpoint 快照')
                }
                className="inline-flex items-center gap-1 rounded bg-sky-600 px-3 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                打快照
              </button>
            </div>
          </div>

          <div className="space-y-2">
            {checkpoints.length === 0 ? (
              <div className="rounded border border-dashed border-slate-800 p-4 text-slate-500">
                暂无快照。发送任意 Agent 任务或点击「打快照」后将在此出现时间轴记录。
              </div>
            ) : (
              checkpoints.map((cp) => (
                <div key={cp.id} className="rounded-lg border border-slate-800 bg-[#101725] p-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-slate-100">{cp.label}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-slate-400">
                        <span className="text-sky-400">{cp.commitSha.slice(0, 8)}</span>
                        <span>· {cp.branch}</span>
                        <span>· {cp.dirtyCount} 改动</span>
                        <span>· {new Date(cp.createdAt).toLocaleString()}</span>
                      </div>
                    </div>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <button
                      disabled={busy}
                      onClick={() => {
                        if (!window.confirm(`确认将工作区回滚到快照「${cp.label}」(${cp.commitSha.slice(0, 8)})？当前未保存修改将被覆盖。`)) {
                          return;
                        }
                        void runGitAction(
                          () => api.restoreCheckpoint(cp.id),
                          `已一键回滚工作区至 ${cp.commitSha.slice(0, 8)}`
                        );
                      }}
                      className="inline-flex items-center gap-1 rounded bg-amber-600/85 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-500"
                    >
                      <RotateCcw className="h-3 w-3" />
                      一键回滚
                    </button>
                    <button
                      disabled={busy}
                      onClick={() =>
                        void runGitAction(async () => {
                          const res = await api.forkCheckpoint(cp.id, { hostId: hosts[0]?.id });
                          onForkedThread?.(res.thread, res.worktree.path, res.worktree.slug);
                        }, '已从该快照 Fork 新 Worktree 与并行会话')
                      }
                      className="inline-flex items-center gap-1 rounded bg-indigo-600/85 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500"
                    >
                      <GitFork className="h-3 w-3" />
                      Fork 新分支
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* TAB 3: PARALLEL WORKTREES */}
      {tab === 'worktrees' && (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 text-xs">
          <div className="rounded-lg border border-slate-800 bg-[#101725] p-3">
            <div className="mb-2 flex items-center gap-1.5 font-medium text-slate-100">
              <GitPullRequestDraft className="h-4 w-4 text-sky-400" />
              新建并行隔离 Worktree（Claude / Codex 同仓不打架）
            </div>
            <div className="flex flex-col gap-2">
              <input
                value={newWtSlug}
                onChange={(e) => setNewWtSlug(e.target.value)}
                placeholder="任务名称，如 feat-auth 或 codex-review"
                className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100 focus:border-sky-500 focus:outline-none"
              />
              <div className="flex items-center gap-2">
                <select
                  value={newWtHostId}
                  onChange={(e) => setNewWtHostId(e.target.value)}
                  className="flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-200"
                >
                  <option value="">暂不自动同步到 VPS</option>
                  {hosts.map((h) => (
                    <option key={h.id} value={h.id}>
                      同步到 {h.label}
                    </option>
                  ))}
                </select>
                <button
                  disabled={busy || !newWtSlug.trim() || !project.isGit}
                  onClick={() =>
                    void runGitAction(async () => {
                      await api.createWorktree(project.id, {
                        slug: newWtSlug,
                        hostId: newWtHostId || undefined,
                      });
                      setNewWtSlug('');
                    }, '已创建并行 Worktree')
                  }
                  className="inline-flex items-center gap-1 rounded bg-sky-600 px-3 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-40"
                >
                  <Plus className="h-3.5 w-3.5" />
                  创建
                </button>
              </div>
            </div>
          </div>

          <div className="space-y-2">
            {project.worktrees.map((wt) => {
              const isSelected = (wt.isMain && !activeWorktreePath) || activeWorktreePath === wt.path;
              return (
                <div
                  key={wt.path}
                  className={`rounded-lg border p-2.5 ${
                    isSelected ? 'border-sky-500/70 bg-sky-500/10' : 'border-slate-800 bg-[#101725]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      onClick={() => onSelectWorktree(wt.isMain ? undefined : wt.path, wt.isMain ? undefined : wt.slug)}
                      className="text-left"
                    >
                      <div className="font-mono font-medium text-slate-100">
                        {wt.branch}{' '}
                        {wt.isMain && (
                          <span className="ml-1 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">主目录</span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400">{wt.path}</div>
                    </button>
                    {!wt.isMain && (
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          disabled={busy}
                          onClick={() => {
                            if (window.confirm(`将分支 ${wt.branch} 合并回主目录并清理该 Worktree 和远端缓存？`)) {
                              void runGitAction(async () => {
                                await api.mergeWorktree(project.id, {
                                  branch: wt.branch,
                                  worktreePath: wt.path,
                                  removeAfter: true,
                                });
                                onSelectWorktree(undefined, undefined);
                              }, `已合并 ${wt.branch} 并清理双端临时目录`);
                            }
                          }}
                          className="inline-flex items-center gap-1 rounded bg-emerald-600/80 px-2 py-1 text-[11px] text-white hover:bg-emerald-500"
                        >
                          <GitMerge className="h-3 w-3" />
                          合并清理
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => {
                            if (window.confirm(`删除 Worktree ${wt.branch} 及远端同步缓存？`)) {
                              void runGitAction(async () => {
                                await api.removeWorktree(project.id, {
                                  worktreePath: wt.path,
                                  branch: wt.branch,
                                  cleanRemote: true,
                                });
                                onSelectWorktree(undefined, undefined);
                              }, '已移除 Worktree 与远端目录');
                            }
                          }}
                          className="rounded bg-rose-950/80 p-1 text-rose-300 hover:bg-rose-700"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                  {wt.syncSession && (
                    <div className="mt-1.5 font-mono text-[10px] text-emerald-300">
                      同步中 → {wt.syncSession.remotePath} ({wt.syncSession.status})
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* TAB 3.5: PORT FORWARD MANAGER */}
      {tab === 'ports' && (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 text-xs">
          {detectedPorts.length > 0 && (
            <div className="rounded-lg border border-emerald-500/35 bg-emerald-950/25 p-2.5">
              <div className="mb-1.5 font-medium text-emerald-300">自动发现的远端监听端口</div>
              <div className="flex flex-wrap gap-1.5">
                {detectedPorts.map((dp) => (
                  <button
                    key={`${dp.hostId}-${dp.port}`}
                    onClick={async () => {
                      try {
                        const res = await api.startPortForward({ hostId: dp.hostId, remotePort: dp.port });
                        onPortForwardsChanged(res.forwards);
                        onToast(`已转发 ${dp.hostId}:${dp.port} → ${res.forward.url}`, 'success');
                      } catch (err) {
                        onToast(err instanceof Error ? err.message : '转发失败', 'error');
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded bg-emerald-600/80 px-2 py-1 font-mono text-[11px] text-white hover:bg-emerald-500"
                  >
                    <Network className="h-3 w-3" />
                    映射 {dp.hostId.replace('oracle-', '')}:{dp.port}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="rounded-lg border border-slate-800 bg-[#101725] p-3">
            <div className="mb-2 flex items-center gap-1.5 font-medium text-slate-100">
              <Network className="h-4 w-4 text-sky-400" />
              新建 VPS SSH 本地端口转发（直连 Tailscale 内网）
            </div>
            <div className="grid grid-cols-2 gap-2">
              <select
                value={pfHostId}
                onChange={(e) => setPfHostId(e.target.value)}
                className="col-span-2 rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-200"
              >
                {hosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.label} ({h.sshHost})
                  </option>
                ))}
              </select>
              <input
                value={pfRemotePort}
                onChange={(e) => setPfRemotePort(e.target.value)}
                placeholder="远端端口 (如 3000)"
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 font-mono text-slate-100"
              />
              <input
                value={pfLocalPort}
                onChange={(e) => setPfLocalPort(e.target.value)}
                placeholder="本地端口 (默认同远端)"
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 font-mono text-slate-100"
              />
            </div>
            <button
              disabled={!pfHostId || !pfRemotePort.trim()}
              onClick={async () => {
                try {
                  const res = await api.startPortForward({
                    hostId: pfHostId,
                    remotePort: Number(pfRemotePort),
                    localPort: pfLocalPort.trim() ? Number(pfLocalPort) : undefined,
                  });
                  onPortForwardsChanged(res.forwards);
                  onToast(`端口已转发至 ${res.forward.url}`, 'success');
                } catch (err) {
                  onToast(err instanceof Error ? err.message : '启动端口转发失败', 'error');
                }
              }}
              className="mt-2 inline-flex w-full items-center justify-center gap-1 rounded bg-sky-600 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
              建立本地预览隧道
            </button>
          </div>

          <div className="space-y-2">
            {portForwards.length === 0 ? (
              <div className="rounded border border-dashed border-slate-800 p-4 text-slate-500">
                暂无活跃端口转发。在 VPS 启动 dev server 后，可在此一键映射到本地浏览器预览。
              </div>
            ) : (
              portForwards.map((pf) => (
                <div key={pf.id} className="rounded-lg border border-slate-800 bg-[#101725] p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 font-mono text-slate-100">
                        <span
                          className={`h-2 w-2 rounded-full ${
                            pf.status === 'running' ? 'bg-emerald-400' : 'bg-rose-400'
                          }`}
                        />
                        <span>127.0.0.1:{pf.localPort}</span>
                        <span className="text-slate-500">→</span>
                        <span className="text-sky-300">
                          {pf.hostId}:{pf.remotePort}
                        </span>
                      </div>
                      {pf.error && <div className="mt-1 text-[10px] text-rose-300">{pf.error}</div>}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <a
                        href={pf.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 rounded bg-emerald-600/80 px-2 py-1 text-[11px] text-white hover:bg-emerald-500"
                      >
                        <ExternalLink className="h-3 w-3" />
                        预览
                      </a>
                      <button
                        onClick={async () => {
                          const res = await api.stopPortForward(pf.id);
                          onPortForwardsChanged(res.forwards);
                        }}
                        className="rounded bg-rose-950/80 p-1 text-rose-300 hover:bg-rose-700"
                        title="停止端口转发"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* TAB 4: LOCAL RUNNER */}
      {tab === 'runner' && (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-3 text-xs">
          <div className="flex gap-2">
            <input
              value={runCmd}
              onChange={(e) => setRunCmd(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && runCmd.trim()) {
                  void api.startRun({ projectId: project.id, command: runCmd, worktreePath: activeWorktreePath });
                }
              }}
              placeholder="在本机运行开发服务或测试，如 npm run dev / pytest"
              className="flex-1 rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100 focus:border-sky-500 focus:outline-none"
            />
            <button
              onClick={() =>
                void api
                  .startRun({ projectId: project.id, command: runCmd, worktreePath: activeWorktreePath })
                  .catch((err) => onToast(err instanceof Error ? err.message : String(err), 'error'))
              }
              className="inline-flex items-center gap-1 rounded bg-sky-600 px-3 py-1.5 font-medium text-white hover:bg-sky-500"
            >
              <Play className="h-3.5 w-3.5" />
              运行
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
            {projectRuns.length === 0 ? (
              <div className="rounded border border-dashed border-slate-800 p-4 text-slate-500">
                在当前本机系统上直接运行本地构建、预览服务或测试，完全保留本机工具链。
              </div>
            ) : (
              projectRuns
                .slice()
                .reverse()
                .map((r) => (
                  <div key={r.id} className="rounded border border-slate-800 bg-[#090d15]">
                    <div className="flex items-center justify-between border-b border-slate-800 bg-[#101725] px-2.5 py-1.5">
                      <span className="truncate font-mono text-slate-200">$ {r.command}</span>
                      <div className="flex items-center gap-2">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] ${
                            r.status === 'running'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : r.exitCode === 0
                                ? 'bg-slate-800 text-slate-300'
                                : 'bg-rose-500/20 text-rose-300'
                          }`}
                        >
                          {r.status === 'running' ? '运行中' : `退出 ${r.exitCode ?? ''}`}
                        </span>
                        {r.status === 'running' && (
                          <button
                            onClick={() => void api.stopRun(r.id)}
                            className="inline-flex items-center gap-1 rounded bg-rose-600/80 px-2 py-0.5 text-[10px] text-white hover:bg-rose-500"
                          >
                            <Square className="h-2.5 w-2.5" />
                            停止
                          </button>
                        )}
                      </div>
                    </div>
                    <pre className="max-h-56 overflow-auto whitespace-pre-wrap p-2 font-mono text-[11px] text-slate-300">
                      {r.output || '(等待输出...)'}
                    </pre>
                  </div>
                ))
            )}
          </div>
        </div>
      )}

      {/* TAB 5: CLAUDE.md / AGENTS.md RULES */}
      {tab === 'rules' && (
        <div className="flex min-h-0 flex-1 flex-col gap-2 p-3 text-xs">
          <div className="flex items-center justify-between">
            <div className="flex gap-1">
              {(['CLAUDE.md', 'AGENTS.md'] as const).map((f) => (
                <button
                  key={f}
                  onClick={() => setRuleFile(f)}
                  className={`rounded px-2.5 py-1 font-mono ${
                    ruleFile === f ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
            <button
              disabled={!ruleDirty}
              onClick={async () => {
                try {
                  await api.writeRule(project.id, ruleFile, ruleContent);
                  setRuleDirty(false);
                  onToast(`已保存 ${ruleFile}（若已开启同步将自动推往 VPS）`, 'success');
                } catch (err) {
                  onToast(err instanceof Error ? err.message : String(err), 'error');
                }
              }}
              className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 text-white hover:bg-emerald-500 disabled:opacity-40"
            >
              <Save className="h-3.5 w-3.5" />
              保存
            </button>
          </div>
          <textarea
            value={ruleContent}
            onChange={(e) => {
              setRuleContent(e.target.value);
              setRuleDirty(true);
            }}
            placeholder={`编辑项目级 ${ruleFile} 规则，让远端 Claude / Codex 遵循你的代码规范与禁区...`}
            className="min-h-0 flex-1 resize-none rounded border border-slate-800 bg-[#090d15] p-3 font-mono text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
          />
        </div>
      )}
    </div>
  );
};
