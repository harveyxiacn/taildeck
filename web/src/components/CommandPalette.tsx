import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CornerDownLeft,
  Folder,
  GitBranch,
  MessageSquare,
  Search,
  SearchX,
  Zap,
} from 'lucide-react';

export interface CommandAction {
  id: string;
  label: string;
  hint?: string;
  category: string;
  shortcut?: string;
  run: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  projects: Array<{ id: string; name: string; branch?: string; dirtyCount: number }>;
  threads: Array<{ id: string; title: string; projectId: string; hostId: string; engine: string }>;
  actions: Array<{
    id: string;
    label: string;
    hint?: string;
    category: string;
    shortcut?: string;
    run: () => void;
  }>;
  onSelectProject: (projectId: string) => void;
  onSelectThread: (projectId: string, threadId: string) => void;
}

type ProjectItem = CommandPaletteProps['projects'][number];
type ThreadItem = CommandPaletteProps['threads'][number];

type PaletteEntry =
  | { kind: 'project'; key: string; project: ProjectItem }
  | { kind: 'thread'; key: string; thread: ThreadItem; projectName: string }
  | { kind: 'action'; key: string; action: CommandAction };

/* -------------------------------------------------------------------------- */
/*  Fuzzy matching                                                            */
/* -------------------------------------------------------------------------- */

function fuzzyTokenScore(token: string, text: string): number | null {
  const direct = text.indexOf(token);
  if (direct !== -1) {
    return 1000 - direct * 4 - (text.length - token.length) * 0.5;
  }

  let cursor = 0;
  let score = 0;
  let streak = 0;

  for (let qi = 0; qi < token.length; qi++) {
    const ch = token[qi];
    let found = -1;
    for (let i = cursor; i < text.length; i++) {
      if (text[i] === ch) {
        found = i;
        break;
      }
    }
    if (found === -1) return null;

    if (found === cursor) {
      streak += 1;
      score += 6 + streak * 2;
    } else {
      streak = 0;
      score += 1;
    }
    const prev = found > 0 ? text[found - 1] : '';
    if (found === 0 || /[\s/\-_.:·]/.test(prev)) score += 4;
    cursor = found + 1;
  }

  return score - text.length * 0.1;
}

function fuzzyScore(query: string, text: string): number | null {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 0;
  const haystack = text.toLowerCase();
  let total = 0;
  for (const token of tokens) {
    const s = fuzzyTokenScore(token, haystack);
    if (s === null) return null;
    total += s;
  }
  return total;
}

function filterAndSort<T>(items: T[], query: string, getText: (item: T) => string): T[] {
  if (!query.trim()) return items;
  const scored: Array<{ item: T; score: number; index: number }> = [];
  items.forEach((item, index) => {
    const score = fuzzyScore(query, getText(item));
    if (score !== null) scored.push({ item, score, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}

/* -------------------------------------------------------------------------- */
/*  Small UI atoms                                                            */
/* -------------------------------------------------------------------------- */

const Kbd: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded border border-white/10 bg-white/[0.05] px-1 font-mono text-[10px] leading-none text-slate-400">
    {children}
  </kbd>
);

/* -------------------------------------------------------------------------- */
/*  CommandPalette                                                            */
/* -------------------------------------------------------------------------- */

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  projects,
  threads,
  actions,
  onSelectProject,
  onSelectThread,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Reset state, lock page scroll, and focus input whenever opened
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => {
      window.cancelAnimationFrame(raf);
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  // Global Escape close
  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, onClose]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) map.set(project.id, project.name);
    return map;
  }, [projects]);

  const projectEntries = useMemo<PaletteEntry[]>(() => {
    return filterAndSort(projects, query, (p) => `${p.name} ${p.branch ?? ''}`).map((p) => ({
      kind: 'project' as const,
      key: `project:${p.id}`,
      project: p,
    }));
  }, [projects, query]);

  const threadEntries = useMemo<PaletteEntry[]>(() => {
    return filterAndSort(
      threads,
      query,
      (t) => `${t.title} ${projectNameById.get(t.projectId) ?? ''} ${t.engine} ${t.hostId}`,
    ).map((t) => ({
      kind: 'thread' as const,
      key: `thread:${t.id}`,
      thread: t,
      projectName: projectNameById.get(t.projectId) ?? '未知项目',
    }));
  }, [threads, projectNameById, query]);

  const actionEntries = useMemo<PaletteEntry[]>(() => {
    return filterAndSort(
      actions,
      query,
      (a) => `${a.label} ${a.hint ?? ''} ${a.category} ${a.shortcut ?? ''}`,
    ).map((a) => ({
      kind: 'action' as const,
      key: `action:${a.id}`,
      action: a,
    }));
  }, [actions, query]);

  const flatEntries = useMemo<PaletteEntry[]>(
    () => [...projectEntries, ...threadEntries, ...actionEntries],
    [projectEntries, threadEntries, actionEntries],
  );

  // Keep selection in range when results change
  useEffect(() => {
    setActiveIndex((prev) => {
      if (flatEntries.length === 0) return 0;
      return Math.min(prev, flatEntries.length - 1);
    });
  }, [flatEntries.length]);

  // Keep active row visible
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open, flatEntries.length]);

  const execute = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    if (entry.kind === 'project') {
      onSelectProject(entry.project.id);
    } else if (entry.kind === 'thread') {
      onSelectThread(entry.thread.projectId, entry.thread.id);
    } else {
      entry.action.run();
    }
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (flatEntries.length === 0) return;
      setActiveIndex((prev) => (prev + 1) % flatEntries.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (flatEntries.length === 0) return;
      setActiveIndex((prev) => (prev - 1 + flatEntries.length) % flatEntries.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      execute(flatEntries[activeIndex]);
    }
  };

  if (!open) return null;

  const threadBase = projectEntries.length;
  const actionBase = projectEntries.length + threadEntries.length;

  const renderGroup = (
    title: string,
    icon: React.ReactNode,
    entries: PaletteEntry[],
    baseIndex: number,
  ) => {
    if (entries.length === 0) return null;
    return (
      <section key={title} className="mb-1 last:mb-0">
        <header className="sticky top-0 z-10 flex items-center gap-1.5 bg-[#0e1420]/95 px-2.5 pb-1 pt-2 text-[11px] font-medium tracking-wide text-slate-500 backdrop-blur">
          {icon}
          <span>{title}</span>
          <span className="rounded-full bg-white/[0.05] px-1.5 text-[10px] leading-4 text-slate-500">
            {entries.length}
          </span>
        </header>
        <div role="group" aria-label={title} className="space-y-0.5">
          {entries.map((entry, i) => {
            const idx = baseIndex + i;
            const active = idx === activeIndex;
            const itemClass = `group flex w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors ${
              active
                ? 'bg-sky-500/15 text-slate-100 ring-1 ring-inset ring-sky-400/25'
                : 'text-slate-300 hover:bg-white/[0.04]'
            }`;
            const iconWrapClass = `flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition-colors ${
              active
                ? 'border-sky-400/30 bg-sky-400/10 text-sky-300'
                : 'border-white/10 bg-white/[0.04] text-slate-400 group-hover:text-slate-300'
            }`;

            let content: React.ReactNode = null;
            if (entry.kind === 'project') {
              content = (
                <>
                  <span className={iconWrapClass}>
                    <Folder className="h-3.5 w-3.5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{entry.project.name}</span>
                    {entry.project.branch && (
                      <span className="mt-0.5 flex items-center gap-1 text-[11.5px] text-slate-500">
                        <GitBranch className="h-3 w-3 shrink-0" />
                        <span className="truncate font-mono">{entry.project.branch}</span>
                      </span>
                    )}
                  </span>
                  {entry.project.dirtyCount > 0 ? (
                    <span
                      className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] ${
                        active
                          ? 'border-amber-400/30 bg-amber-400/10 text-amber-300'
                          : 'border-amber-400/15 bg-amber-400/[0.06] text-amber-300/80'
                      }`}
                    >
                      {entry.project.dirtyCount} 项更改
                    </span>
                  ) : (
                    <span className="shrink-0 text-[11px] text-slate-600">干净</span>
                  )}
                </>
              );
            } else if (entry.kind === 'thread') {
              content = (
                <>
                  <span className={iconWrapClass}>
                    <MessageSquare className="h-3.5 w-3.5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">
                      {entry.thread.title || '未命名会话'}
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-slate-500">
                      <span className="truncate">{entry.projectName}</span>
                      <span className="text-slate-700">·</span>
                      <span className="truncate font-mono">{entry.thread.engine}</span>
                    </span>
                  </span>
                  <CornerDownLeft
                    className={`h-3.5 w-3.5 shrink-0 text-sky-400/80 transition-opacity ${
                      active ? 'opacity-100' : 'opacity-0'
                    }`}
                  />
                </>
              );
            } else {
              content = (
                <>
                  <span className={iconWrapClass}>
                    <Zap className="h-3.5 w-3.5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate font-medium">{entry.action.label}</span>
                      {entry.action.category && (
                        <span className="shrink-0 rounded bg-white/[0.05] px-1.5 py-0.5 text-[10px] text-slate-500">
                          {entry.action.category}
                        </span>
                      )}
                    </span>
                    {entry.action.hint && (
                      <span className="mt-0.5 block truncate text-[11.5px] text-slate-500">
                        {entry.action.hint}
                      </span>
                    )}
                  </span>
                  {entry.action.shortcut && (
                    <kbd className="shrink-0 rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10.5px] text-slate-400">
                      {entry.action.shortcut}
                    </kbd>
                  )}
                </>
              );
            }

            return (
              <div
                key={entry.key}
                id={`command-palette-item-${idx}`}
                data-index={idx}
                role="option"
                aria-selected={active}
                onMouseDown={(e) => {
                  // Keep focus inside the search input
                  e.preventDefault();
                }}
                onMouseMove={() => {
                  if (!active) setActiveIndex(idx);
                }}
                onClick={() => execute(entry)}
                className={itemClass}
              >
                {content}
              </div>
            );
          })}
        </div>
      </section>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-slate-950/60 px-4 pt-[12vh] backdrop-blur-sm"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onKeyDown={handleKeyDown}
        className="flex max-h-[min(72vh,560px)] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0e1420]/90 shadow-2xl shadow-black/70 ring-1 ring-black/50 backdrop-blur-xl"
      >
        {/* Search input */}
        <div className="flex items-center gap-2.5 border-b border-white/10 px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-slate-500" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            type="text"
            spellCheck={false}
            autoComplete="off"
            placeholder="搜索项目、会话或命令…"
            aria-label="搜索项目、会话或命令"
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-list"
            aria-activedescendant={
              flatEntries[activeIndex] ? `command-palette-item-${activeIndex}` : undefined
            }
            className="min-w-0 flex-1 bg-transparent text-[14px] text-slate-100 outline-none placeholder:text-slate-500"
          />
          <Kbd>Esc</Kbd>
        </div>

        {/* Results */}
        <div
          id="command-palette-list"
          ref={listRef}
          role="listbox"
          aria-label="命令面板结果"
          className="min-h-0 flex-1 overflow-y-auto p-2"
        >
          {flatEntries.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
              <SearchX className="h-6 w-6 text-slate-600" />
              <div className="text-[13px] text-slate-400">没有找到匹配的结果</div>
              <div className="text-[11.5px] text-slate-600">
                试试更短的关键词，或检查项目与命令名称
              </div>
            </div>
          ) : (
            <>
              {renderGroup('项目', <Folder className="h-3 w-3" />, projectEntries, 0)}
              {renderGroup('会话', <MessageSquare className="h-3 w-3" />, threadEntries, threadBase)}
              {renderGroup('快捷命令', <Zap className="h-3 w-3" />, actionEntries, actionBase)}
            </>
          )}
        </div>

        {/* Footer hints */}
        <div className="flex items-center justify-between border-t border-white/5 bg-white/[0.02] px-3.5 py-2 text-[11px] text-slate-500">
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-1">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd>
              <span className="ml-0.5">选择</span>
            </span>
            <span className="flex items-center gap-1">
              <Kbd>↵</Kbd>
              <span className="ml-0.5">打开</span>
            </span>
            <span className="flex items-center gap-1">
              <Kbd>Esc</Kbd>
              <span className="ml-0.5">关闭</span>
            </span>
          </div>
          <span className="hidden text-slate-600 sm:inline">TailDeck 命令面板</span>
        </div>
      </div>
    </div>
  );
};

export default CommandPalette;
