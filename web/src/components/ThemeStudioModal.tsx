import React, { useEffect, useState } from 'react';
import {
  Check,
  Moon,
  Palette,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import type { ThemePreference } from '@taildeck/shared';
import {
  ACCENT_PRESETS,
  DEFAULT_THEME_PREF,
  TAILDECK_THEMES,
  type ThemeCategory,
  type TailDeckTheme,
} from '../lib/themes';

export interface ThemeStudioModalProps {
  open: boolean;
  onClose: () => void;
  pref: ThemePreference;
  onChange: (next: ThemePreference) => void;
}

type CategoryFilter = 'all' | ThemeCategory;
type ModeFilter = 'all' | 'light' | 'dark';
type RadiusOption = NonNullable<ThemePreference['radiusOverride']>;

const CATEGORY_TABS: Array<{ id: CategoryFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'skeuo', label: '拟物化' },
  { id: 'flat', label: '扁平化' },
  { id: 'ios', label: 'iOS / macOS' },
  { id: 'android', label: 'Android M3' },
  { id: 'pro', label: '大厂软件' },
  { id: 'default', label: '默认' },
];

const MODE_TABS: Array<{ id: ModeFilter; label: string }> = [
  { id: 'all', label: '明暗全部' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
];

const RADIUS_OPTIONS: Array<{ value: RadiusOption; label: string }> = [
  { value: 'theme', label: '跟随主题' },
  { value: 'sharp', label: '极锐直角' },
  { value: 'medium', label: '适中圆角' },
  { value: 'pill', label: '圆润胶囊' },
];

const TERMINAL_FONT_SIZES = [12, 13, 14, 15] as const;

const FONT_MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/** Pick readable ink for text sitting on a solid hex accent color. */
function readableOn(hex: string): string {
  const clean = hex.replace('#', '');
  if (clean.length < 6) return '#ffffff';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return '#ffffff';
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.62 ? '#0b1220' : '#ffffff';
}

interface MockMetrics {
  outerRadius: number;
  innerRadius: number;
  controlRadius: number;
  sharp: boolean;
  skeuo: boolean;
  ios: boolean;
  frameShadow: string;
  frameBackground: string;
}

/** Derive material-specific corner radii, bevels / gloss hints from a theme's style engine. */
function getMockMetrics(theme: TailDeckTheme): MockMetrics {
  const p = theme.preview;
  const style = theme.style;
  const flat = style === 'flat' || style === 'cyber';
  const cyber = style === 'cyber';
  const skeuo = style === 'skeuo-light' || style === 'skeuo-dark';
  const ios = style === 'ios-light' || style === 'ios-dark';
  const android = style === 'android';
  const pro = style === 'linear' || style === 'github' || style === 'notion';

  const outerRadius = flat ? 0 : android ? 14 : ios ? 12 : pro ? 6 : 8;
  const innerRadius = flat ? 0 : android ? 9999 : ios ? 10 : pro ? 4 : 6;
  const controlRadius = flat ? 0 : android ? 9999 : ios ? 8 : pro ? 4 : 5;

  let frameShadow = 'none';
  if (skeuo) {
    frameShadow =
      theme.mode === 'light'
        ? 'inset 0 1px 0 rgba(255,255,255,0.85), inset 0 -1px 0 rgba(0,0,0,0.16), 0 6px 14px rgba(15,23,42,0.16)'
        : 'inset 0 1px 0 rgba(227,183,122,0.28), inset 0 -1px 0 rgba(0,0,0,0.6), 0 6px 14px rgba(0,0,0,0.45)';
  } else if (ios) {
    frameShadow =
      theme.mode === 'light'
        ? 'inset 0 1px 0 rgba(255,255,255,0.9), inset 0 0 0 1px rgba(255,255,255,0.35), 0 6px 14px rgba(15,23,42,0.12)'
        : 'inset 0 1px 0 rgba(255,255,255,0.22), inset 0 0 0 1px rgba(255,255,255,0.08), 0 6px 14px rgba(0,0,0,0.4)';
  } else if (cyber) {
    frameShadow = `2px 2px 0 0 ${p.accent}`;
  } else if (pro) {
    frameShadow = '0 1px 3px rgba(15,23,42,0.12)';
  }

  let frameBackground = p.bg;
  if (skeuo) {
    const brushed =
      theme.mode === 'light'
        ? `repeating-linear-gradient(90deg, transparent 0 3px, rgba(255,255,255,0.22) 3px 4px), `
        : `repeating-linear-gradient(90deg, transparent 0 3px, rgba(227,183,122,0.05) 3px 4px), `;
    frameBackground = `${brushed}linear-gradient(180deg, ${p.header} 0%, ${p.bg} 100%)`;
  } else if (ios) {
    frameBackground = `radial-gradient(120% 120% at 0% 0%, ${p.accentSoft}26 0%, transparent 55%), ${p.bg}`;
  }

  return {
    outerRadius,
    innerRadius,
    controlRadius,
    sharp: flat,
    skeuo,
    ios,
    frameShadow,
    frameBackground,
  };
}

const ThemePreviewMockup: React.FC<{ theme: TailDeckTheme }> = ({ theme }) => {
  const p = theme.preview;
  const m = getMockMetrics(theme);
  const bubbleInk = readableOn(p.accent);

  return (
    <div
      className="relative w-full select-none overflow-hidden"
      style={{
        height: 148,
        borderRadius: m.outerRadius,
        background: m.frameBackground,
        border: `1px solid ${p.border}`,
        boxShadow: m.frameShadow,
        color: p.text,
      }}
    >
      {/* iOS / macOS frosted glass gloss sweep */}
      {m.ios && (
        <div
          className="pointer-events-none absolute inset-x-0 top-0 z-10"
          style={{
            height: '42%',
            background: `linear-gradient(180deg, rgba(255,255,255,${theme.mode === 'light' ? 0.5 : 0.12}) 0%, rgba(255,255,255,0) 100%)`,
          }}
        />
      )}
      {/* Skeuomorphic specular bevel sheen */}
      {m.skeuo && (
        <div
          className="pointer-events-none absolute inset-x-0 top-0 z-10"
          style={{
            height: 16,
            background:
              theme.mode === 'light'
                ? 'linear-gradient(180deg, rgba(255,255,255,0.78) 0%, rgba(255,255,255,0) 100%)'
                : 'linear-gradient(180deg, rgba(227,183,122,0.24) 0%, rgba(227,183,122,0) 100%)',
          }}
        />
      )}

      <div className="flex h-full flex-col">
        {/* Header bar: 3 window dots + title bar + accent pill */}
        <div
          className="flex shrink-0 items-center gap-1 px-2"
          style={{ height: 22, background: p.header, borderBottom: `1px solid ${p.border}` }}
        >
          {['#ff5f57', '#febc2e', '#28c840'].map((dot, i) => (
            <span
              key={dot}
              style={{
                width: 5,
                height: 5,
                borderRadius: m.sharp ? 0 : 9999,
                background: m.sharp ? p.accent : dot,
                opacity: m.sharp ? 1 - i * 0.3 : 1,
              }}
            />
          ))}
          <span
            className="ml-1.5"
            style={{ width: 42, height: 3, borderRadius: m.sharp ? 0 : 9999, background: p.textMuted, opacity: 0.45 }}
          />
          <span
            className="ml-auto"
            style={{ width: 28, height: 9, borderRadius: m.sharp ? 0 : 9999, background: p.accent }}
          />
        </div>

        {/* Main 3-pane area */}
        <div className="flex min-h-0 flex-1">
          {/* Left sidebar list */}
          <div
            className="flex flex-col gap-1 p-1.5"
            style={{ width: '27%', background: p.sidebar, borderRight: `1px solid ${p.border}` }}
          >
            {[0, 1, 2].map((row) => (
              <div
                key={row}
                className="flex items-center gap-1 px-1"
                style={{
                  height: 13,
                  borderRadius: m.controlRadius,
                  background: row === 0 ? `${p.accent}2b` : 'transparent',
                }}
              >
                <span
                  style={{
                    width: 4,
                    height: 4,
                    flexShrink: 0,
                    borderRadius: m.sharp ? 0 : 9999,
                    background: row === 0 ? p.accent : p.textMuted,
                    opacity: row === 0 ? 1 : 0.55,
                  }}
                />
                <span
                  style={{
                    height: 2.5,
                    flex: 1,
                    maxWidth: row === 1 ? '62%' : '78%',
                    borderRadius: m.sharp ? 0 : 9999,
                    background: row === 0 ? p.accent : p.textMuted,
                    opacity: row === 0 ? 0.85 : 0.4,
                  }}
                />
              </div>
            ))}
          </div>

          {/* Center chat: user bubble in accent + assistant bubble */}
          <div className="flex min-w-0 flex-1 flex-col justify-between gap-1 p-1.5" style={{ background: p.bg }}>
            <div className="flex justify-end">
              <div
                className="flex flex-col gap-[3px] px-1.5 py-1"
                style={{
                  width: '68%',
                  borderRadius: m.innerRadius,
                  background: p.accent,
                }}
              >
                <span style={{ height: 2.5, width: '88%', borderRadius: 9999, background: bubbleInk, opacity: 0.9 }} />
                <span style={{ height: 2.5, width: '56%', borderRadius: 9999, background: bubbleInk, opacity: 0.9 }} />
              </div>
            </div>
            <div className="flex justify-start">
              <div
                className="flex flex-col gap-[3px] px-1.5 py-1"
                style={{
                  width: '74%',
                  borderRadius: m.innerRadius,
                  background: p.surface,
                  border: `1px solid ${p.border}`,
                }}
              >
                <span style={{ height: 2.5, width: '92%', borderRadius: 9999, background: p.text, opacity: 0.55 }} />
                <span style={{ height: 2.5, width: '76%', borderRadius: 9999, background: p.textMuted, opacity: 0.7 }} />
                <span style={{ height: 2.5, width: '46%', borderRadius: 9999, background: p.textMuted, opacity: 0.5 }} />
              </div>
            </div>
          </div>

          {/* Right diff panel lines */}
          <div
            className="flex flex-col gap-[3px] p-1.5"
            style={{ width: '26%', background: p.surface, borderLeft: `1px solid ${p.border}` }}
          >
            <div className="flex items-center gap-1">
              <span
                style={{ width: 3, height: 3, borderRadius: m.sharp ? 0 : 9999, background: p.textMuted, opacity: 0.7 }}
              />
              <span
                style={{
                  height: 2.5,
                  flex: 1,
                  borderRadius: m.sharp ? 0 : 9999,
                  background: p.textMuted,
                  opacity: 0.5,
                }}
              />
            </div>
            {[true, false, true, true, false].map((added, i) => (
              <div
                key={i}
                className="flex items-center gap-1 px-1"
                style={{
                  height: 9,
                  borderRadius: m.sharp ? 0 : 2,
                  background: added ? 'rgba(34,197,94,0.16)' : 'rgba(239,68,68,0.16)',
                }}
              >
                <span
                  style={{
                    width: 2,
                    height: 5,
                    borderRadius: m.sharp ? 0 : 1,
                    background: added ? '#22c55e' : '#ef4444',
                    opacity: 0.9,
                  }}
                />
                <span
                  style={{
                    height: 2,
                    flex: 1,
                    maxWidth: added ? `${68 + ((i * 9) % 24)}%` : `${50 + ((i * 11) % 20)}%`,
                    borderRadius: 9999,
                    background: added ? '#22c55e' : '#ef4444',
                    opacity: 0.55,
                  }}
                />
              </div>
            ))}
          </div>
        </div>

        {/* Bottom mini terminal strip */}
        <div
          className="flex shrink-0 items-center gap-1.5 px-2"
          style={{ height: 31, background: p.terminalBg, borderTop: `1px solid ${p.border}` }}
        >
          <span style={{ fontFamily: FONT_MONO, fontSize: 8, lineHeight: 1, fontWeight: 700, color: p.accentSoft }}>
            $
          </span>
          <span
            style={{
              height: 2.5,
              width: '26%',
              borderRadius: m.sharp ? 0 : 9999,
              background: 'rgba(255,255,255,0.55)',
            }}
          />
          <span
            style={{ height: 2.5, width: '15%', borderRadius: m.sharp ? 0 : 9999, background: '#4ade80', opacity: 0.8 }}
          />
          <span
            style={{ height: 2.5, width: '12%', borderRadius: m.sharp ? 0 : 9999, background: p.accentSoft, opacity: 0.85 }}
          />
          <span
            className="ml-auto"
            style={{ width: 4, height: 8, borderRadius: m.sharp ? 0 : 1, background: p.accentSoft }}
          />
        </div>
      </div>
    </div>
  );
};

export const ThemeStudioModal: React.FC<ThemeStudioModalProps> = ({ open, onClose, pref, onChange }) => {
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [modeFilter, setModeFilter] = useState<ModeFilter>('all');

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const filteredThemes = TAILDECK_THEMES.filter((theme) => {
    const matchesCategory = category === 'all' || theme.category === category;
    const matchesMode = modeFilter === 'all' || theme.mode === modeFilter;
    return matchesCategory && matchesMode;
  });

  const activeAccentId = pref.accentOverride || 'theme';
  const activeAccentLabel = ACCENT_PRESETS.find((preset) => preset.id === activeAccentId)?.label ?? '跟随主题';
  const activeRadius = pref.radiusOverride || 'theme';
  const activeFontSize = pref.terminalFontSize ?? 13;

  const handleReset = () => {
    setCategory('all');
    setModeFilter('all');
    onChange({ ...DEFAULT_THEME_PREF });
  };

  const clearFilters = () => {
    setCategory('all');
    setModeFilter('all');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 backdrop-blur-sm sm:p-6"
      role="presentation"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="主题工作室"
        className="relative flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-[#0d121c] text-slate-100 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-4 py-3.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-600 text-white shadow-sm">
              <Palette className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-base font-semibold text-slate-100">主题工作室</h2>
                <span className="hidden items-center gap-1 rounded-full border border-slate-800 bg-[#111827] px-2 py-0.5 text-[10px] font-medium text-slate-400 sm:inline-flex">
                  <Sparkles className="h-3 w-3" />
                  {TAILDECK_THEMES.length} 套主题 · 实时预览
                </span>
              </div>
              <p className="truncate text-xs text-slate-400">Theme Studio · 选择主题并微调强调色、圆角与终端字号</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭主题工作室"
            title="关闭"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-[#111827] hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Filter bar */}
        <div className="shrink-0 border-b border-slate-800 px-4 py-3 sm:px-5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="主题分类">
              {CATEGORY_TABS.map((tab) => {
                const active = category === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setCategory(tab.id)}
                    className={`rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
                      active
                        ? 'bg-sky-600 text-white shadow-sm'
                        : 'border border-slate-800 bg-[#111827] text-slate-400 hover:border-slate-700 hover:text-slate-100'
                    }`}
                  >
                    {tab.id === 'all' ? `${tab.label} ${TAILDECK_THEMES.length}` : tab.label}
                  </button>
                );
              })}
            </div>

            <div className="ml-auto flex flex-wrap items-center gap-2">
              <div
                className="flex items-center rounded-lg border border-slate-800 bg-[#111827] p-0.5"
                role="group"
                aria-label="明暗模式筛选"
              >
                {MODE_TABS.map((item) => {
                  const active = modeFilter === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setModeFilter(item.id)}
                      className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                        active ? 'bg-sky-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-100'
                      }`}
                    >
                      {item.id === 'light' && <Sun className="h-3.5 w-3.5" />}
                      {item.id === 'dark' && <Moon className="h-3.5 w-3.5" />}
                      {item.label}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={handleReset}
                title="恢复默认主题与微调设置"
                className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-[#111827] px-3 py-1.5 text-xs font-medium text-slate-400 transition-colors hover:border-slate-700 hover:text-slate-100"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                恢复默认
              </button>
            </div>
          </div>
        </div>

        {/* Theme preview grid */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          {filteredThemes.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
              <Sparkles className="h-8 w-8 text-slate-400" />
              <div className="text-sm font-medium text-slate-100">没有符合筛选条件的主题</div>
              <p className="text-xs text-slate-400">试试切换分类或明暗筛选，查看全部 {TAILDECK_THEMES.length} 套精心打造的主题。</p>
              <button
                type="button"
                onClick={clearFilters}
                className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90"
              >
                清除筛选
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
              {filteredThemes.map((theme) => {
                const isActive = pref.id === theme.id;
                return (
                  <button
                    key={theme.id}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => onChange({ ...pref, id: theme.id })}
                    className={`td-theme-card group relative flex flex-col overflow-hidden rounded-xl border text-left transition-all duration-200 ${
                      isActive
                        ? 'border-sky-500 bg-[#111827] shadow-lg shadow-sky-500/15 ring-2 ring-sky-500/60'
                        : 'border-slate-800 bg-[#111827] hover:border-sky-500/50 hover:shadow-lg hover:shadow-sky-500/5'
                    }`}
                  >
                    {isActive && (
                      <span
                        className="absolute right-2.5 top-2.5 z-20 flex h-5 w-5 items-center justify-center rounded-full bg-sky-600 text-white shadow-md"
                        title="当前已应用"
                      >
                        <Check className="h-3 w-3" strokeWidth={3} />
                      </span>
                    )}

                    <div className="px-2.5 pt-2.5">
                      <ThemePreviewMockup theme={theme} />
                    </div>

                    <div className="flex flex-1 flex-col gap-1.5 p-3 pt-2.5">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-semibold text-slate-100">{theme.name}</div>
                        <div className="truncate text-[11px] text-slate-400">{theme.subtitle}</div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="inline-flex items-center gap-1 rounded-full border border-slate-800 bg-[#0d121c] px-2 py-0.5 text-[10px] font-medium text-slate-400">
                          {theme.mode === 'dark' ? <Moon className="h-2.5 w-2.5" /> : <Sun className="h-2.5 w-2.5" />}
                          {theme.mode === 'dark' ? '深色' : '浅色'}
                        </span>
                        <span className="inline-flex items-center rounded-full border border-slate-800 bg-[#0d121c] px-2 py-0.5 text-[10px] font-medium text-slate-400">
                          {theme.categoryLabel}
                        </span>
                      </div>

                      <p className="line-clamp-2 min-h-[2.6em] text-[11px] leading-relaxed text-slate-400">
                        {theme.description}
                      </p>

                      <div className="mt-auto flex items-center gap-1.5 pt-1">
                        {[
                          { color: theme.preview.bg, label: '背景色' },
                          { color: theme.preview.surface, label: '表面色' },
                          { color: theme.preview.accent, label: '强调色' },
                          { color: theme.preview.terminalBg, label: '终端底色' },
                        ].map((swatch) => (
                          <span
                            key={swatch.label}
                            title={`${swatch.label} ${swatch.color}`}
                            className="td-swatch h-3.5 w-3.5 rounded-full border border-slate-700/80 shadow-sm"
                            style={{ background: swatch.color }}
                          />
                        ))}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Fine-tuning studio bar */}
        <div className="shrink-0 border-t border-slate-800 bg-[#111827] px-4 py-3.5 sm:px-5">
          <div className="mb-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <SlidersHorizontal className="h-3.5 w-3.5" />
            精细调校
          </div>

          <div className="flex flex-wrap items-center gap-x-6 gap-y-3.5">
            {/* Accent override */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="flex items-center gap-1.5 text-xs font-medium text-slate-400">
                <Palette className="h-3.5 w-3.5" />
                强调色
              </span>
              <div className="flex items-center gap-1" role="group" aria-label="强调色覆盖">
                {ACCENT_PRESETS.map((preset) => {
                  const active = activeAccentId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      title={preset.label}
                      aria-label={`强调色：${preset.label}`}
                      aria-pressed={active}
                      onClick={() => onChange({ ...pref, accentOverride: preset.id })}
                      className={`td-swatch flex h-7 w-7 items-center justify-center rounded-full border-2 transition-transform hover:scale-110 ${
                        active ? 'border-sky-500' : 'border-transparent'
                      }`}
                    >
                      <span
                        className="td-swatch flex h-5 w-5 items-center justify-center rounded-full ring-1 ring-slate-700/60"
                        style={{ background: preset.swatch }}
                      >
                        {active && <Check className="h-3 w-3 text-white drop-shadow" strokeWidth={3} />}
                      </span>
                    </button>
                  );
                })}
              </div>
              <span className="hidden text-[11px] text-slate-400 lg:inline">{activeAccentLabel}</span>
            </div>

            {/* Radius override */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-slate-400">圆角风格</span>
              <div
                className="flex items-center rounded-lg border border-slate-800 bg-[#0d121c] p-0.5"
                role="group"
                aria-label="圆角风格覆盖"
              >
                {RADIUS_OPTIONS.map((option) => {
                  const active = activeRadius === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChange({ ...pref, radiusOverride: option.value })}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                        active ? 'bg-sky-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-100'
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Terminal font size */}
            <div className="flex items-center gap-2">
              <span className="flex items-center gap-1.5 text-xs font-medium text-slate-400">
                <Terminal className="h-3.5 w-3.5" />
                终端字号
              </span>
              <div
                className="flex items-center rounded-lg border border-slate-800 bg-[#0d121c] p-0.5"
                role="group"
                aria-label="终端字号"
              >
                {TERMINAL_FONT_SIZES.map((size) => {
                  const active = activeFontSize === size;
                  return (
                    <button
                      key={size}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChange({ ...pref, terminalFontSize: size })}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium tabular-nums transition-colors ${
                        active ? 'bg-sky-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-100'
                      }`}
                    >
                      {size}px
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
