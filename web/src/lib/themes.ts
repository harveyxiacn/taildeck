import type { ThemePreference } from '@taildeck/shared';

export type ThemeCategory = 'default' | 'skeuo' | 'flat' | 'ios' | 'android' | 'pro';
export type ThemeStyleEngine = 'default' | 'skeuo-light' | 'skeuo-dark' | 'flat' | 'cyber' | 'ios-light' | 'ios-dark' | 'android' | 'linear' | 'github' | 'notion';

export interface XtermThemePalette {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
}

export interface TailDeckTheme {
  id: string;
  name: string;
  subtitle: string;
  category: ThemeCategory;
  categoryLabel: string;
  mode: 'dark' | 'light';
  style: ThemeStyleEngine;
  description: string;
  tags: string[];
  preview: {
    bg: string;
    sidebar: string;
    header: string;
    surface: string;
    border: string;
    text: string;
    textMuted: string;
    accent: string;
    accentSoft: string;
    terminalBg: string;
  };
  cssVars: Record<string, string>;
  xterm: XtermThemePalette;
}

export interface AccentPreset {
  id: string;
  label: string;
  swatch: string;
  darkVars: Record<string, string>;
  lightVars: Record<string, string>;
}

export const THEME_STORAGE_KEY = 'taildeck_theme_pref_v1';
export const THEME_CHANGE_EVENT = 'taildeck:theme-change';

const LIGHT_SEMANTIC_COLORS: Record<string, string> = {
  '--color-emerald-200': '#065f46',
  '--color-emerald-300': '#047857',
  '--color-emerald-400': '#059669',
  '--color-emerald-500': '#10b981',
  '--color-emerald-600': '#059669',
  '--color-emerald-950': '#ecfdf5',
  '--color-amber-100': '#78350f',
  '--color-amber-200': '#92400e',
  '--color-amber-300': '#b45309',
  '--color-amber-400': '#d97706',
  '--color-amber-500': '#f59e0b',
  '--color-amber-600': '#d97706',
  '--color-orange-200': '#9a3412',
  '--color-orange-500': '#ea580c',
  '--color-rose-200': '#9f1239',
  '--color-rose-300': '#be123c',
  '--color-rose-400': '#e11d48',
  '--color-rose-500': '#f43f5e',
  '--color-rose-600': '#e11d48',
  '--color-rose-700': '#be123c',
  '--color-rose-800': '#ffe4e6',
  '--color-rose-950': '#fff1f2',
  '--color-red-300': '#b91c1c',
  '--color-red-500': '#dc2626',
  '--color-violet-200': '#5b21b6',
  '--color-violet-300': '#6d28d9',
  '--color-violet-400': '#7c3aed',
  '--color-violet-500': '#7c3aed',
  '--color-violet-600': '#6d28d9',
  '--color-indigo-200': '#3730a3',
  '--color-indigo-300': '#4338ca',
  '--color-indigo-400': '#4f46e5',
  '--color-indigo-500': '#4f46e5',
  '--color-indigo-600': '#4338ca',
};

function makeAccentVars(
  mode: 'dark' | 'light',
  colors: { c200: string; c300: string; c400: string; c500: string; c600: string }
): Record<string, string> {
  return {
    '--color-sky-200': colors.c200,
    '--color-sky-300': colors.c300,
    '--color-sky-400': colors.c400,
    '--color-sky-500': colors.c500,
    '--color-sky-600': colors.c600,
    '--td-accent': mode === 'dark' ? colors.c400 : colors.c600,
    '--td-accent-solid': colors.c600,
    '--td-focus-ring': mode === 'dark' ? `${colors.c400}55` : `${colors.c600}40`,
  };
}

export const ACCENT_PRESETS: AccentPreset[] = [
  { id: 'theme', label: '跟随主题', swatch: 'conic-gradient(#38bdf8, #818cf8, #f472b6, #34d399, #38bdf8)', darkVars: {}, lightVars: {} },
  {
    id: 'apple-blue',
    label: '苹果蓝',
    swatch: '#0A84FF',
    darkVars: makeAccentVars('dark', { c200: '#bfdbfe', c300: '#60a5fa', c400: '#3b9eff', c500: '#0a84ff', c600: '#0071e3' }),
    lightVars: makeAccentVars('light', { c200: '#004999', c300: '#0062cc', c400: '#007aff', c500: '#0a84ff', c600: '#0071e3' }),
  },
  {
    id: 'linear-indigo',
    label: 'Linear 紫蓝',
    swatch: '#5E6AD2',
    darkVars: makeAccentVars('dark', { c200: '#c7d2fe', c300: '#a5b4fc', c400: '#818cf8', c500: '#5e6ad2', c600: '#4f5bd5' }),
    lightVars: makeAccentVars('light', { c200: '#312e81', c300: '#4338ca', c400: '#5e6ad2', c500: '#5e6ad2', c600: '#4f46e5' }),
  },
  {
    id: 'emerald',
    label: '翡翠绿',
    swatch: '#10B981',
    darkVars: makeAccentVars('dark', { c200: '#a7f3d0', c300: '#6ee7b7', c400: '#34d399', c500: '#10b981', c600: '#059669' }),
    lightVars: makeAccentVars('light', { c200: '#064e3b', c300: '#047857', c400: '#059669', c500: '#10b981', c600: '#059669' }),
  },
  {
    id: 'terracotta',
    label: '莫奈暖陶',
    swatch: '#B5542D',
    darkVars: makeAccentVars('dark', { c200: '#fed7aa', c300: '#fdba74', c400: '#f97316', c500: '#ea580c', c600: '#c2410c' }),
    lightVars: makeAccentVars('light', { c200: '#7c2d12', c300: '#9a3412', c400: '#b5542d', c500: '#c25930', c600: '#b5542d' }),
  },
  {
    id: 'swiss-red',
    label: '瑞士红',
    swatch: '#E63946',
    darkVars: makeAccentVars('dark', { c200: '#fecdd3', c300: '#fda4af', c400: '#fb7185', c500: '#f43f5e', c600: '#e63946' }),
    lightVars: makeAccentVars('light', { c200: '#881337', c300: '#be123c', c400: '#e63946', c500: '#e63946', c600: '#d62839' }),
  },
  {
    id: 'brass-gold',
    label: '复古黄铜',
    swatch: '#C8944A',
    darkVars: makeAccentVars('dark', { c200: '#fde68a', c300: '#f3cf95', c400: '#d9a75f', c500: '#c8944a', c600: '#a87532' }),
    lightVars: makeAccentVars('light', { c200: '#78350f', c300: '#92400e', c400: '#b45309', c500: '#b97e33', c600: '#9c6724' }),
  },
  {
    id: 'cyber-cyan',
    label: '赛博霓虹青',
    swatch: '#00D8EB',
    darkVars: makeAccentVars('dark', { c200: '#a5f3fc', c300: '#67e8f9', c400: '#00f0ff', c500: '#00d4e5', c600: '#00a8b8' }),
    lightVars: makeAccentVars('light', { c200: '#164e63', c300: '#0e7490', c400: '#0891b2', c500: '#06b6d4', c600: '#0e7490' }),
  },
  {
    id: 'sakura',
    label: '樱花粉紫',
    swatch: '#D946EF',
    darkVars: makeAccentVars('dark', { c200: '#f5d0fe', c300: '#f0abfc', c400: '#e879f9', c500: '#d946ef', c600: '#c026d3' }),
    lightVars: makeAccentVars('light', { c200: '#701a75', c300: '#86198f', c400: '#a21caf', c500: '#c026d3', c600: '#a21caf' }),
  },
];

export const TAILDECK_THEMES: TailDeckTheme[] = [
  // 1. DEFAULT
  {
    id: 'taildeck-obsidian',
    name: 'TailDeck 曜石蓝',
    subtitle: 'Default Obsidian',
    category: 'default',
    categoryLabel: '默认经典',
    mode: 'dark',
    style: 'default',
    description: '原版深海曜石底色配清澈天蓝强调色，长时间盯代码与 Diff 稳重不刺眼。',
    tags: ['暗色', '默认', '高对比'],
    preview: {
      bg: '#0b0f17',
      sidebar: '#0d121c',
      header: '#0e1420',
      surface: '#111827',
      border: '#1e293b',
      text: '#f1f5f9',
      textMuted: '#94a3b8',
      accent: '#0284c7',
      accentSoft: '#38bdf8',
      terminalBg: '#080c14',
    },
    cssVars: {
      '--td-bg-base': '#0b0f17',
      '--td-bg-sidebar': '#0d121c',
      '--td-bg-header': '#0e1420',
      '--td-bg-surface': '#101725',
      '--td-bg-elevated': '#111827',
      '--td-bg-code': '#090d15',
      '--td-bg-terminal': '#080c14',
      '--td-text-strong': '#ffffff',
      '--td-scrollbar': '#293548',
      '--td-subtle-border': 'rgba(255, 255, 255, 0.08)',
      '--td-subtle-fill': 'rgba(255, 255, 255, 0.04)',
      ...makeAccentVars('dark', { c200: '#bae6fd', c300: '#7dd3fc', c400: '#38bdf8', c500: '#0ea5e9', c600: '#0284c7' }),
    },
    xterm: {
      background: '#080c14',
      foreground: '#e2e8f0',
      cursor: '#38bdf8',
      selectionBackground: '#1e3a5f',
      black: '#0f172a',
      red: '#f87171',
      green: '#4ade80',
      yellow: '#facc15',
      blue: '#38bdf8',
      magenta: '#c084fc',
      cyan: '#22d3ee',
      white: '#e2e8f0',
    },
  },

  // 2. SKEUOMORPHIC LIGHT (Brushed Aluminum)
  {
    id: 'skeuo-aluminum',
    name: '经典金属浅色',
    subtitle: 'Skeuomorphic Aluminum',
    category: 'skeuo',
    categoryLabel: '拟物化',
    mode: 'light',
    style: 'skeuo-light',
    description: '致敬经典 macOS Aqua / 拉丝铝硬件控制台：拉丝金属纹理、1px 倒角高光、内凹输入框与可按压立体按键。',
    tags: ['拟物化', '浅色', '拉丝铝', '立体触感'],
    preview: {
      bg: '#dfe3e8',
      sidebar: '#e8ebef',
      header: '#eef0f3',
      surface: '#f5f6f8',
      border: '#bcc2ca',
      text: '#1f2429',
      textMuted: '#5b6470',
      accent: '#1a73e8',
      accentSoft: '#4c8df6',
      terminalBg: '#12161c',
    },
    cssVars: {
      ...LIGHT_SEMANTIC_COLORS,
      '--td-bg-base': '#dfe3e8',
      '--td-bg-sidebar': '#e7eaee',
      '--td-bg-header': '#eef0f3',
      '--td-bg-surface': '#f2f4f7',
      '--td-bg-elevated': '#f7f8fa',
      '--td-bg-code': '#eceff3',
      '--td-bg-terminal': '#12161c',
      '--td-text-strong': '#15191e',
      '--td-scrollbar': '#aeb6c1',
      '--td-subtle-border': 'rgba(31, 36, 41, 0.14)',
      '--td-subtle-fill': 'rgba(31, 36, 41, 0.05)',
      '--color-slate-50': '#0f141a',
      '--color-slate-100': '#1c2127',
      '--color-slate-200': '#2a313a',
      '--color-slate-300': '#3e4752',
      '--color-slate-400': '#5a6573',
      '--color-slate-500': '#6f7b8a',
      '--color-slate-600': '#8e98a6',
      '--color-slate-700': '#b7bec8',
      '--color-slate-800': '#c5cbd3',
      '--color-slate-900': '#eceff2',
      '--color-slate-950': '#ffffff',
      ...makeAccentVars('light', { c200: '#0b479e', c300: '#145cc2', c400: '#1a73e8', c500: '#2b7de9', c600: '#1a73e8' }),
    },
    xterm: {
      background: '#12161c',
      foreground: '#e8edf2',
      cursor: '#4c8df6',
      selectionBackground: '#264f78',
      black: '#1f2429',
      red: '#ff6b6b',
      green: '#51cf66',
      yellow: '#fcc419',
      blue: '#4c8df6',
      magenta: '#cc5de8',
      cyan: '#22b8cf',
      white: '#f1f3f5',
    },
  },

  // 3. SKEUOMORPHIC DARK (Obsidian Leather & Brass)
  {
    id: 'skeuo-leather',
    name: '黑曜皮革暗色',
    subtitle: 'Obsidian Leather & Brass',
    category: 'skeuo',
    categoryLabel: '拟物化',
    mode: 'dark',
    style: 'skeuo-dark',
    description: '深黑荔枝皮革质感配复古黄铜渐变金属按键、细腻压印光影与低饱和暖白文字，沉稳如专业音频工作站。',
    tags: ['拟物化', '暗色', '皮革黄铜', '硬件风'],
    preview: {
      bg: '#121110',
      sidebar: '#171514',
      header: '#1d1a18',
      surface: '#201d1a',
      border: '#352e27',
      text: '#ede8e0',
      textMuted: '#a69a8b',
      accent: '#c8944a',
      accentSoft: '#e3b77a',
      terminalBg: '#0b0a09',
    },
    cssVars: {
      '--td-bg-base': '#121110',
      '--td-bg-sidebar': '#171514',
      '--td-bg-header': '#1d1a18',
      '--td-bg-surface': '#1f1c19',
      '--td-bg-elevated': '#23201c',
      '--td-bg-code': '#0e0d0c',
      '--td-bg-terminal': '#0b0a09',
      '--td-text-strong': '#f5efe6',
      '--td-scrollbar': '#463c31',
      '--td-subtle-border': 'rgba(227, 183, 122, 0.14)',
      '--td-subtle-fill': 'rgba(227, 183, 122, 0.06)',
      '--color-slate-50': '#f8f4ed',
      '--color-slate-100': '#ede8e0',
      '--color-slate-200': '#dbd3c7',
      '--color-slate-300': '#c2b8a8',
      '--color-slate-400': '#9c9080',
      '--color-slate-500': '#7a6f60',
      '--color-slate-600': '#5b5145',
      '--color-slate-700': '#3f372e',
      '--color-slate-800': '#302a23',
      '--color-slate-900': '#1c1916',
      '--color-slate-950': '#100e0c',
      ...makeAccentVars('dark', { c200: '#fde6bd', c300: '#e8c28a', c400: '#d7a55d', c500: '#c8944a', c600: '#a87532' }),
    },
    xterm: {
      background: '#0b0a09',
      foreground: '#ede8e0',
      cursor: '#d7a55d',
      selectionBackground: '#4b3822',
      black: '#1c1916',
      red: '#e06c65',
      green: '#8fbc7b',
      yellow: '#e3b77a',
      blue: '#7fa6c9',
      magenta: '#c48cb3',
      cyan: '#72b5a4',
      white: '#ede8e0',
    },
  },

  // 4. FLAT LIGHT (Swiss Grid)
  {
    id: 'flat-swiss',
    name: '瑞士极简白',
    subtitle: 'Flat Swiss Grid',
    category: 'flat',
    categoryLabel: '扁平化',
    mode: 'light',
    style: 'flat',
    description: '纯粹瑞士国际平面设计风格：零圆角、零阴影、1px 锐利分割线、高对比纯白网格与醒目包豪斯红点缀。',
    tags: ['扁平化', '浅色', '零圆角', '瑞士风'],
    preview: {
      bg: '#ffffff',
      sidebar: '#f7f7f5',
      header: '#ffffff',
      surface: '#f5f5f2',
      border: '#d8d8d2',
      text: '#111111',
      textMuted: '#60605b',
      accent: '#e63946',
      accentSoft: '#ff5c68',
      terminalBg: '#111111',
    },
    cssVars: {
      ...LIGHT_SEMANTIC_COLORS,
      '--td-bg-base': '#ffffff',
      '--td-bg-sidebar': '#f7f7f5',
      '--td-bg-header': '#ffffff',
      '--td-bg-surface': '#f7f7f5',
      '--td-bg-elevated': '#ffffff',
      '--td-bg-code': '#f3f3ef',
      '--td-bg-terminal': '#111111',
      '--td-text-strong': '#0a0a0a',
      '--td-scrollbar': '#c8c8c0',
      '--td-subtle-border': '#dcdcd5',
      '--td-subtle-fill': '#f2f2ee',
      '--color-slate-50': '#0a0a0a',
      '--color-slate-100': '#111111',
      '--color-slate-200': '#222220',
      '--color-slate-300': '#3a3a36',
      '--color-slate-400': '#5f5f59',
      '--color-slate-500': '#76766e',
      '--color-slate-600': '#9b9b92',
      '--color-slate-700': '#cfcfc8',
      '--color-slate-800': '#dfdfda',
      '--color-slate-900': '#f5f5f2',
      '--color-slate-950': '#ffffff',
      ...makeAccentVars('light', { c200: '#8d111b', c300: '#b81d29', c400: '#d62839', c500: '#e63946', c600: '#e63946' }),
    },
    xterm: {
      background: '#111111',
      foreground: '#f5f5f2',
      cursor: '#e63946',
      selectionBackground: '#4a1b1f',
      black: '#111111',
      red: '#ff525f',
      green: '#4cc980',
      yellow: '#ffd166',
      blue: '#4ea8de',
      magenta: '#c77dff',
      cyan: '#56cfe1',
      white: '#ffffff',
    },
  },

  // 5. FLAT DARK (Cyber Hard-Edge)
  {
    id: 'flat-cyber',
    name: '赛博高对比暗',
    subtitle: 'Flat Cyber Hard-Edge',
    category: 'flat',
    categoryLabel: '扁平化',
    mode: 'dark',
    style: 'cyber',
    description: '零模糊极客平面暗黑风：OLED 纯黑底、电光青霓虹高对比色块、硬偏移投影与干脆利落的硬边几何线条。',
    tags: ['扁平化', '暗色', '高对比', '硬阴影'],
    preview: {
      bg: '#050507',
      sidebar: '#09090d',
      header: '#0a0a0f',
      surface: '#0e0e14',
      border: '#252534',
      text: '#f2f2f7',
      textMuted: '#8f93a8',
      accent: '#00d8eb',
      accentSoft: '#00f0ff',
      terminalBg: '#000000',
    },
    cssVars: {
      '--td-bg-base': '#050507',
      '--td-bg-sidebar': '#09090d',
      '--td-bg-header': '#0b0b10',
      '--td-bg-surface': '#0e0e15',
      '--td-bg-elevated': '#11111a',
      '--td-bg-code': '#040406',
      '--td-bg-terminal': '#000000',
      '--td-text-strong': '#ffffff',
      '--td-scrollbar': '#2b2b3d',
      '--td-subtle-border': '#252536',
      '--td-subtle-fill': 'rgba(0, 240, 255, 0.06)',
      '--color-slate-50': '#ffffff',
      '--color-slate-100': '#f2f2f7',
      '--color-slate-200': '#dcdce6',
      '--color-slate-300': '#b8bad0',
      '--color-slate-400': '#8d90a8',
      '--color-slate-500': '#696c84',
      '--color-slate-600': '#484b61',
      '--color-slate-700': '#2f3042',
      '--color-slate-800': '#232333',
      '--color-slate-900': '#101018',
      '--color-slate-950': '#060609',
      ...makeAccentVars('dark', { c200: '#a5f3fc', c300: '#67e8f9', c400: '#00f0ff', c500: '#00d8eb', c600: '#00a3b5' }),
    },
    xterm: {
      background: '#000000',
      foreground: '#f2f2f7',
      cursor: '#00f0ff',
      selectionBackground: '#004852',
      black: '#09090d',
      red: '#ff3366',
      green: '#00ff9d',
      yellow: '#ffe600',
      blue: '#00c8ff',
      magenta: '#ff3bf5',
      cyan: '#00f0ff',
      white: '#f2f2f7',
    },
  },

  // 6. iOS / macOS LIGHT (Liquid Glass)
  {
    id: 'ios-liquid-light',
    name: 'Liquid Glass 亮白',
    subtitle: 'iOS / macOS Glass Light',
    category: 'ios',
    categoryLabel: 'iOS / macOS',
    mode: 'light',
    style: 'ios-light',
    description: '参考 iOS / macOS 液态毛玻璃设计：柔彩氛围光底衬 + 高透磨砂半透明面板 + 1px 玻璃高光棱线 + 苹果系统蓝。',
    tags: ['iOS/macOS', '浅色', '毛玻璃', '大圆角'],
    preview: {
      bg: '#edf2fa',
      sidebar: '#f5f8fd',
      header: '#f7faff',
      surface: '#ffffff',
      border: '#d6e0ee',
      text: '#0b1220',
      textMuted: '#58677d',
      accent: '#007aff',
      accentSoft: '#4da3ff',
      terminalBg: '#101520',
    },
    cssVars: {
      ...LIGHT_SEMANTIC_COLORS,
      '--td-bg-base': '#ebf1fa',
      '--td-bg-sidebar': 'rgba(255, 255, 255, 0.74)',
      '--td-bg-header': 'rgba(255, 255, 255, 0.78)',
      '--td-bg-surface': 'rgba(255, 255, 255, 0.80)',
      '--td-bg-elevated': 'rgba(255, 255, 255, 0.88)',
      '--td-bg-code': 'rgba(237, 243, 252, 0.92)',
      '--td-bg-terminal': '#101520',
      '--td-text-strong': '#0b1220',
      '--td-scrollbar': 'rgba(100, 116, 139, 0.35)',
      '--td-subtle-border': 'rgba(15, 23, 42, 0.09)',
      '--td-subtle-fill': 'rgba(15, 23, 42, 0.04)',
      '--td-glass-rim': 'rgba(255, 255, 255, 0.92)',
      '--color-slate-50': '#080e1a',
      '--color-slate-100': '#0f172a',
      '--color-slate-200': '#1e293b',
      '--color-slate-300': '#334155',
      '--color-slate-400': '#52627a',
      '--color-slate-500': '#6b7b93',
      '--color-slate-600': '#94a3b8',
      '--color-slate-700': '#cbd5e1',
      '--color-slate-800': '#dbe3ef',
      '--color-slate-900': '#eef3fa',
      '--color-slate-950': '#ffffff',
      ...makeAccentVars('light', { c200: '#004799', c300: '#0062cc', c400: '#007aff', c500: '#0a84ff', c600: '#0071e3' }),
    },
    xterm: {
      background: '#101520',
      foreground: '#eef4ff',
      cursor: '#0a84ff',
      selectionBackground: '#1f4570',
      black: '#1c2434',
      red: '#ff6961',
      green: '#30d158',
      yellow: '#ffd60a',
      blue: '#0a84ff',
      magenta: '#bf5af2',
      cyan: '#64d2ff',
      white: '#f2f6fc',
    },
  },

  // 7. iOS / macOS DARK (Midnight Glass)
  {
    id: 'ios-midnight-glass',
    name: '午夜毛玻璃',
    subtitle: 'iOS / macOS Glass Dark',
    category: 'ios',
    categoryLabel: 'iOS / macOS',
    mode: 'dark',
    style: 'ios-dark',
    description: '深色 Apple 生态磨砂玻璃：极光深蓝紫氛围底衬 + 细腻半透明高斯模糊 + 发丝高光玻璃棱边 + 灵动靛紫蓝。',
    tags: ['iOS/macOS', '暗色', '极光毛玻璃', '大圆角'],
    preview: {
      bg: '#090b12',
      sidebar: '#131724',
      header: '#161b29',
      surface: '#1b2030',
      border: '#2d3448',
      text: '#f2f4f8',
      textMuted: '#99a3ba',
      accent: '#7d7aff',
      accentSoft: '#a29fff',
      terminalBg: '#06070c',
    },
    cssVars: {
      '--td-bg-base': '#090b12',
      '--td-bg-sidebar': 'rgba(20, 24, 38, 0.72)',
      '--td-bg-header': 'rgba(24, 28, 44, 0.78)',
      '--td-bg-surface': 'rgba(28, 33, 50, 0.74)',
      '--td-bg-elevated': 'rgba(32, 38, 58, 0.80)',
      '--td-bg-code': 'rgba(10, 12, 20, 0.88)',
      '--td-bg-terminal': '#06070c',
      '--td-text-strong': '#f8fafc',
      '--td-scrollbar': 'rgba(148, 163, 184, 0.30)',
      '--td-subtle-border': 'rgba(255, 255, 255, 0.11)',
      '--td-subtle-fill': 'rgba(255, 255, 255, 0.05)',
      '--td-glass-rim': 'rgba(255, 255, 255, 0.18)',
      '--color-slate-50': '#f8fafc',
      '--color-slate-100': '#f2f4f8',
      '--color-slate-200': '#dde2ee',
      '--color-slate-300': '#bfc7db',
      '--color-slate-400': '#8f9ab4',
      '--color-slate-500': '#6c7791',
      '--color-slate-600': '#4c566f',
      '--color-slate-700': '#323a52',
      '--color-slate-800': '#252c40',
      '--color-slate-900': '#161b2a',
      '--color-slate-950': '#0b0e18',
      ...makeAccentVars('dark', { c200: '#d8d7ff', c300: '#b3b1ff', c400: '#8d8bff', c500: '#7d7aff', c600: '#635fff' }),
    },
    xterm: {
      background: '#06070c',
      foreground: '#eef1f9',
      cursor: '#7d7aff',
      selectionBackground: '#302f6b',
      black: '#141824',
      red: '#ff6961',
      green: '#32d74b',
      yellow: '#ffd60a',
      blue: '#64a6ff',
      magenta: '#bf5af2',
      cyan: '#64d2ff',
      white: '#f2f4f8',
    },
  },

  // 8. ANDROID MATERIAL YOU LIGHT (Monet Terracotta)
  {
    id: 'android-terracotta',
    name: '莫奈暖陶浅色',
    subtitle: 'Android Material You Light',
    category: 'android',
    categoryLabel: 'Android M3',
    mode: 'light',
    style: 'android',
    description: '参考 Android 15/16 Material You 动态取色：暖奶油底 + Tonal 暖陶容器层次替代生硬线条 + 全圆胶囊药丸按钮。',
    tags: ['Android', 'Material You', '浅色', '胶囊圆角'],
    preview: {
      bg: '#fff8f3',
      sidebar: '#f9ede4',
      header: '#fcf2eb',
      surface: '#f5e5d9',
      border: '#e5cfc0',
      text: '#2a1e17',
      textMuted: '#755c4e',
      accent: '#b5542d',
      accentSoft: '#d9754c',
      terminalBg: '#1f1815',
    },
    cssVars: {
      ...LIGHT_SEMANTIC_COLORS,
      '--td-bg-base': '#fff8f3',
      '--td-bg-sidebar': '#faeee5',
      '--td-bg-header': '#fdf3ec',
      '--td-bg-surface': '#f6e7dc',
      '--td-bg-elevated': '#fff4ec',
      '--td-bg-code': '#f2e1d5',
      '--td-bg-terminal': '#1f1815',
      '--td-text-strong': '#231711',
      '--td-scrollbar': '#d4b8a6',
      '--td-subtle-border': 'rgba(92, 56, 36, 0.14)',
      '--td-subtle-fill': 'rgba(181, 84, 45, 0.08)',
      '--color-slate-50': '#1f140e',
      '--color-slate-100': '#2a1e17',
      '--color-slate-200': '#3d2c23',
      '--color-slate-300': '#543f33',
      '--color-slate-400': '#755c4e',
      '--color-slate-500': '#8e7363',
      '--color-slate-600': '#b29888',
      '--color-slate-700': '#dec6b6',
      '--color-slate-800': '#ebd7c9',
      '--color-slate-900': '#f7e8dd',
      '--color-slate-950': '#fffbf8',
      ...makeAccentVars('light', { c200: '#6e2b11', c300: '#8f3d1d', c400: '#b5542d', c500: '#c46037', c600: '#b5542d' }),
    },
    xterm: {
      background: '#1f1815',
      foreground: '#f6ebe4',
      cursor: '#f0946d',
      selectionBackground: '#593322',
      black: '#2a1e17',
      red: '#f2786d',
      green: '#8bc98a',
      yellow: '#f2c179',
      blue: '#7fb3d5',
      magenta: '#d494b8',
      cyan: '#7ac2bd',
      white: '#f6ebe4',
    },
  },

  // 9. ANDROID MATERIAL YOU DARK (Sage Forest)
  {
    id: 'android-sage-dark',
    name: '鼠尾草绿深色',
    subtitle: 'Android Material You Dark',
    category: 'android',
    categoryLabel: 'Android M3',
    mode: 'dark',
    style: 'android',
    description: 'Android Material 3 护眼森林调色阶：深鼠尾草绿 Tonal 分层容器 + 柔绿胶囊主按钮 + 无阴影温润大圆角。',
    tags: ['Android', 'Material You', '暗色', '护眼绿'],
    preview: {
      bg: '#0f1512',
      sidebar: '#141c18',
      header: '#161f1a',
      surface: '#1a241f',
      border: '#2b3a32',
      text: '#e2ece5',
      textMuted: '#92a89a',
      accent: '#7ab88b',
      accentSoft: '#9fc9a8',
      terminalBg: '#0a0f0c',
    },
    cssVars: {
      '--td-bg-base': '#0f1512',
      '--td-bg-sidebar': '#141c18',
      '--td-bg-header': '#161f1a',
      '--td-bg-surface': '#1a241f',
      '--td-bg-elevated': '#1e2a23',
      '--td-bg-code': '#0c110e',
      '--td-bg-terminal': '#0a0f0c',
      '--td-text-strong': '#eef6f0',
      '--td-scrollbar': '#31443a',
      '--td-subtle-border': 'rgba(159, 201, 168, 0.14)',
      '--td-subtle-fill': 'rgba(159, 201, 168, 0.08)',
      '--color-slate-50': '#f2f8f4',
      '--color-slate-100': '#e2ece5',
      '--color-slate-200': '#cde0d3',
      '--color-slate-300': '#b0c9b8',
      '--color-slate-400': '#8ba594',
      '--color-slate-500': '#698272',
      '--color-slate-600': '#495f52',
      '--color-slate-700': '#314339',
      '--color-slate-800': '#25342c',
      '--color-slate-900': '#17211c',
      '--color-slate-950': '#0d1310',
      ...makeAccentVars('dark', { c200: '#cde9d3', c300: '#a8d5b3', c400: '#8cc49a', c500: '#6bb07e', c600: '#498f5d' }),
    },
    xterm: {
      background: '#0a0f0c',
      foreground: '#e2ece5',
      cursor: '#9fc9a8',
      selectionBackground: '#264232',
      black: '#141c18',
      red: '#e5837c',
      green: '#9fc9a8',
      yellow: '#dec787',
      blue: '#89b8d4',
      magenta: '#c59bc9',
      cyan: '#82c7bd',
      white: '#e2ece5',
    },
  },

  // 10. BIG-TECH PRO: LINEAR DARK
  {
    id: 'pro-linear',
    name: 'Linear 极夜',
    subtitle: 'Linear Precision Dark',
    category: 'pro',
    categoryLabel: '大厂软件',
    mode: 'dark',
    style: 'linear',
    description: '致敬 Linear 极致工程美学：极深玄黑底色、克制 6px 精密圆角、微光 1px 渐变发丝边与经典靛蓝微光。',
    tags: ['大厂', 'Linear', '暗色', '极致克制'],
    preview: {
      bg: '#08090c',
      sidebar: '#0c0d12',
      header: '#0d0f15',
      surface: '#11131b',
      border: '#1f2230',
      text: '#e6e8f0',
      textMuted: '#8a8f98',
      accent: '#5e6ad2',
      accentSoft: '#818cf8',
      terminalBg: '#06070a',
    },
    cssVars: {
      '--td-bg-base': '#08090c',
      '--td-bg-sidebar': '#0c0d12',
      '--td-bg-header': '#0d0f15',
      '--td-bg-surface': '#11131a',
      '--td-bg-elevated': '#141720',
      '--td-bg-code': '#07080b',
      '--td-bg-terminal': '#06070a',
      '--td-text-strong': '#f7f8f8',
      '--td-scrollbar': '#272a38',
      '--td-subtle-border': 'rgba(255, 255, 255, 0.08)',
      '--td-subtle-fill': 'rgba(255, 255, 255, 0.035)',
      '--color-slate-50': '#f7f8f8',
      '--color-slate-100': '#e6e8f0',
      '--color-slate-200': '#cfd3df',
      '--color-slate-300': '#adb3c2',
      '--color-slate-400': '#858a99',
      '--color-slate-500': '#626675',
      '--color-slate-600': '#444857',
      '--color-slate-700': '#2a2e3d',
      '--color-slate-800': '#1d202c',
      '--color-slate-900': '#11131b',
      '--color-slate-950': '#090a0e',
      ...makeAccentVars('dark', { c200: '#c7d2fe', c300: '#a5b4fc', c400: '#818cf8', c500: '#5e6ad2', c600: '#4e5ac0' }),
    },
    xterm: {
      background: '#06070a',
      foreground: '#e6e8f0',
      cursor: '#818cf8',
      selectionBackground: '#262b4d',
      black: '#11131b',
      red: '#f26d7d',
      green: '#4cc38a',
      yellow: '#f2c97d',
      blue: '#7c8aff',
      magenta: '#c084fc',
      cyan: '#56d4dd',
      white: '#e6e8f0',
    },
  },

  // 11. BIG-TECH PRO: GITHUB PRIMER LIGHT
  {
    id: 'pro-github-light',
    name: 'GitHub Primer 浅色',
    subtitle: 'GitHub Primer Light',
    category: 'pro',
    categoryLabel: '大厂软件',
    mode: 'light',
    style: 'github',
    description: '正统 GitHub 浅色开发界面：纯白内容区 + 柔和灰侧边栏 + 标准 #D0D7DE 发丝边框与经典 GitHub 行动蓝。',
    tags: ['大厂', 'GitHub', '浅色', '代码阅读'],
    preview: {
      bg: '#ffffff',
      sidebar: '#f6f8fa',
      header: '#f6f8fa',
      surface: '#f6f8fa',
      border: '#d0d7de',
      text: '#1f2328',
      textMuted: '#656d76',
      accent: '#0969da',
      accentSoft: '#218bff',
      terminalBg: '#24292f',
    },
    cssVars: {
      ...LIGHT_SEMANTIC_COLORS,
      '--td-bg-base': '#ffffff',
      '--td-bg-sidebar': '#f6f8fa',
      '--td-bg-header': '#f6f8fa',
      '--td-bg-surface': '#f6f8fa',
      '--td-bg-elevated': '#ffffff',
      '--td-bg-code': '#f6f8fa',
      '--td-bg-terminal': '#24292f',
      '--td-text-strong': '#1f2328',
      '--td-scrollbar': '#c5ccd4',
      '--td-subtle-border': '#d0d7de',
      '--td-subtle-fill': '#f3f4f6',
      '--color-slate-50': '#1f2328',
      '--color-slate-100': '#1f2328',
      '--color-slate-200': '#24292f',
      '--color-slate-300': '#424a53',
      '--color-slate-400': '#59636e',
      '--color-slate-500': '#6e7781',
      '--color-slate-600': '#8c959f',
      '--color-slate-700': '#c2cad2',
      '--color-slate-800': '#d0d7de',
      '--color-slate-900': '#f0f3f6',
      '--color-slate-950': '#ffffff',
      ...makeAccentVars('light', { c200: '#0550ae', c300: '#0969da', c400: '#0969da', c500: '#218bff', c600: '#0969da' }),
    },
    xterm: {
      background: '#24292f',
      foreground: '#eaeef2',
      cursor: '#54aeff',
      selectionBackground: '#38587a',
      black: '#24292f',
      red: '#ff8182',
      green: '#4ac26b',
      yellow: '#d4a72c',
      blue: '#54aeff',
      magenta: '#c297ff',
      cyan: '#76e3ea',
      white: '#f6f8fa',
    },
  },

  // 12. BIG-TECH PRO: VS CODE TOKYO NIGHT
  {
    id: 'pro-tokyo-night',
    name: 'VS Code 东京之夜',
    subtitle: 'VS Code Tokyo Night',
    category: 'pro',
    categoryLabel: '大厂软件',
    mode: 'dark',
    style: 'linear',
    description: '开发者社区人气常青的 VS Code 配色：深邃靛蓝夜空底色，搭配通透电光蓝、薰衣草紫与薄荷绿语法层次。',
    tags: ['大厂', 'VS Code', '暗色', '程序员最爱'],
    preview: {
      bg: '#1a1b26',
      sidebar: '#16161e',
      header: '#16161e',
      surface: '#1f2335',
      border: '#292e42',
      text: '#c0caf5',
      textMuted: '#787c99',
      accent: '#7aa2f7',
      accentSoft: '#bb9af7',
      terminalBg: '#13141c',
    },
    cssVars: {
      '--td-bg-base': '#1a1b26',
      '--td-bg-sidebar': '#16161e',
      '--td-bg-header': '#16161e',
      '--td-bg-surface': '#1f2335',
      '--td-bg-elevated': '#24283b',
      '--td-bg-code': '#13141c',
      '--td-bg-terminal': '#13141c',
      '--td-text-strong': '#dce4ff',
      '--td-scrollbar': '#3b4261',
      '--td-subtle-border': 'rgba(192, 202, 245, 0.11)',
      '--td-subtle-fill': 'rgba(122, 162, 247, 0.07)',
      '--color-slate-50': '#dce4ff',
      '--color-slate-100': '#c0caf5',
      '--color-slate-200': '#a9b1d6',
      '--color-slate-300': '#9aa5ce',
      '--color-slate-400': '#787c99',
      '--color-slate-500': '#565f89',
      '--color-slate-600': '#414868',
      '--color-slate-700': '#333a57',
      '--color-slate-800': '#292e42',
      '--color-slate-900': '#1f2335',
      '--color-slate-950': '#15161e',
      ...makeAccentVars('dark', { c200: '#c0caf5', c300: '#9eceff', c400: '#7aa2f7', c500: '#5d8af0', c600: '#3d6ee0' }),
    },
    xterm: {
      background: '#13141c',
      foreground: '#c0caf5',
      cursor: '#7aa2f7',
      selectionBackground: '#33467c',
      black: '#15161e',
      red: '#f7768e',
      green: '#9ece6a',
      yellow: '#e0af68',
      blue: '#7aa2f7',
      magenta: '#bb9af7',
      cyan: '#7dcfff',
      white: '#c0caf5',
    },
  },

  // 13. BIG-TECH PRO: NOTION WARM PAPER
  {
    id: 'pro-notion-paper',
    name: 'Notion 暖纸白',
    subtitle: 'Notion Editorial Paper',
    category: 'pro',
    categoryLabel: '大厂软件',
    mode: 'light',
    style: 'notion',
    description: '致敬 Notion 沉浸文档体验：温润不刺眼的书纸米白底色、柔和炭墨文字与极轻盈的分隔层次，适合白天专注阅读与长对话。',
    tags: ['大厂', 'Notion', '浅色', '护眼暖纸'],
    preview: {
      bg: '#ffffff',
      sidebar: '#f7f6f3',
      header: '#fbfbfa',
      surface: '#f7f6f3',
      border: '#e8e6e0',
      text: '#37352f',
      textMuted: '#787774',
      accent: '#2383e2',
      accentSoft: '#529cca',
      terminalBg: '#1f1e1b',
    },
    cssVars: {
      ...LIGHT_SEMANTIC_COLORS,
      '--td-bg-base': '#ffffff',
      '--td-bg-sidebar': '#f7f6f3',
      '--td-bg-header': '#fbfbfa',
      '--td-bg-surface': '#f7f6f3',
      '--td-bg-elevated': '#ffffff',
      '--td-bg-code': '#f4f3ef',
      '--td-bg-terminal': '#1f1e1b',
      '--td-text-strong': '#262520',
      '--td-scrollbar': '#d3d1cb',
      '--td-subtle-border': '#e8e6e0',
      '--td-subtle-fill': 'rgba(55, 53, 47, 0.04)',
      '--color-slate-50': '#262520',
      '--color-slate-100': '#37352f',
      '--color-slate-200': '#47453e',
      '--color-slate-300': '#5d5b53',
      '--color-slate-400': '#787774',
      '--color-slate-500': '#91908b',
      '--color-slate-600': '#b2b0a9',
      '--color-slate-700': '#dad8d0',
      '--color-slate-800': '#e8e6e0',
      '--color-slate-900': '#f4f3ef',
      '--color-slate-950': '#ffffff',
      ...makeAccentVars('light', { c200: '#0b5394', c300: '#1a6ec1', c400: '#2383e2', c500: '#2e8de8', c600: '#2383e2' }),
    },
    xterm: {
      background: '#1f1e1b',
      foreground: '#efede8',
      cursor: '#6bb2f5',
      selectionBackground: '#3c4b5c',
      black: '#262520',
      red: '#eb5757',
      green: '#4dab9a',
      yellow: '#dfab01',
      blue: '#529cca',
      magenta: '#9a6dd7',
      cyan: '#59b3c6',
      white: '#efede8',
    },
  },
];

export const DEFAULT_THEME_PREF: ThemePreference = {
  id: 'taildeck-obsidian',
  accentOverride: 'theme',
  radiusOverride: 'theme',
  terminalFontSize: 13,
};

export function getThemeById(id?: string): TailDeckTheme {
  return TAILDECK_THEMES.find((t) => t.id === id) || TAILDECK_THEMES[0];
}

export function loadSavedThemePref(): ThemePreference {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_THEME_PREF };
    const parsed = JSON.parse(raw) as Partial<ThemePreference>;
    return {
      id: typeof parsed.id === 'string' && TAILDECK_THEMES.some((t) => t.id === parsed.id) ? parsed.id : DEFAULT_THEME_PREF.id,
      accentOverride: typeof parsed.accentOverride === 'string' ? parsed.accentOverride : 'theme',
      radiusOverride:
        parsed.radiusOverride === 'sharp' || parsed.radiusOverride === 'medium' || parsed.radiusOverride === 'pill'
          ? parsed.radiusOverride
          : 'theme',
      terminalFontSize:
        typeof parsed.terminalFontSize === 'number' && parsed.terminalFontSize >= 11 && parsed.terminalFontSize <= 18
          ? parsed.terminalFontSize
          : 13,
    };
  } catch {
    return { ...DEFAULT_THEME_PREF };
  }
}

export function saveThemePref(pref: ThemePreference): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(pref));
  } catch {
    // ignore storage quota errors
  }
}

const ALL_MANAGED_CSS_VARS = Array.from(
  new Set([
    ...TAILDECK_THEMES.flatMap((t) => Object.keys(t.cssVars)),
    ...ACCENT_PRESETS.flatMap((a) => [...Object.keys(a.darkVars), ...Object.keys(a.lightVars)]),
  ])
);

export function applyThemeToDocument(pref: ThemePreference): TailDeckTheme {
  const theme = getThemeById(pref.id);
  const root = document.documentElement;

  // Clear previously set theme vars so switching between light/dark leaves zero stale overrides
  for (const key of ALL_MANAGED_CSS_VARS) {
    root.style.removeProperty(key);
  }

  for (const [k, v] of Object.entries(theme.cssVars)) {
    root.style.setProperty(k, v);
  }

  // Optional Accent Override
  if (pref.accentOverride && pref.accentOverride !== 'theme') {
    const preset = ACCENT_PRESETS.find((a) => a.id === pref.accentOverride);
    if (preset) {
      const overrides = theme.mode === 'light' ? preset.lightVars : preset.darkVars;
      for (const [k, v] of Object.entries(overrides)) {
        root.style.setProperty(k, v);
      }
    }
  }

  root.dataset.theme = theme.id;
  root.dataset.themeMode = theme.mode;
  root.dataset.themeStyle = theme.style;
  root.dataset.radiusOverride = pref.radiusOverride || 'theme';
  root.classList.toggle('dark', theme.mode === 'dark');
  root.style.colorScheme = theme.mode;

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', theme.preview.header);
  }

  saveThemePref(pref);
  window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT, { detail: { theme, pref } }));
  return theme;
}
