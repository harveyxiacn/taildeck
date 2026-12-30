import React from 'react';
import { Clipboard } from 'lucide-react';

interface MobileKeyBarProps {
  ctrlActive: boolean;
  onToggleCtrl: () => void;
  onSendKey: (seq: string) => void;
  onFocusTerminal?: () => void;
}

const KEYS: Array<{ label: string; seq: string; title?: string }> = [
  { label: 'ESC', seq: '\x1b' },
  { label: 'TAB', seq: '\t' },
  { label: '^C', seq: '\x03', title: 'Ctrl+C 中断' },
  { label: '^D', seq: '\x04', title: 'Ctrl+D EOF' },
  { label: '^B', seq: '\x02', title: 'Ctrl+B tmux 前缀' },
  { label: '^L', seq: '\x0c', title: 'Ctrl+L 清屏' },
  { label: '↑', seq: '\x1b[A' },
  { label: '↓', seq: '\x1b[B' },
  { label: '←', seq: '\x1b[D' },
  { label: '→', seq: '\x1b[C' },
  { label: '/', seq: '/' },
  { label: '|', seq: '|' },
  { label: '-', seq: '-' },
  { label: '~', seq: '~' },
];

export const MobileKeyBar: React.FC<MobileKeyBarProps> = ({
  ctrlActive,
  onToggleCtrl,
  onSendKey,
  onFocusTerminal,
}) => {
  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        onSendKey(text);
        onFocusTerminal?.();
      }
    } catch {
      // Clipboard API may be blocked without permission
    }
  };

  return (
    <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-slate-800/90 bg-[#0d1320] px-2 py-1.5 select-none">
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onToggleCtrl();
          onFocusTerminal?.();
        }}
        className={`shrink-0 rounded-md px-2.5 py-1.5 font-mono text-[11px] font-semibold transition ${
          ctrlActive
            ? 'bg-sky-500 text-white shadow-sm'
            : 'border border-slate-700/90 bg-slate-800/90 text-slate-200 active:bg-slate-700'
        }`}
      >
        CTRL
      </button>
      {KEYS.map((k) => (
        <button
          key={k.label}
          type="button"
          title={k.title}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onSendKey(k.seq);
            onFocusTerminal?.();
          }}
          className="shrink-0 rounded-md border border-slate-700/80 bg-slate-900/90 px-2.5 py-1.5 font-mono text-[11px] font-medium text-slate-200 active:bg-sky-600 active:text-white"
        >
          {k.label}
        </button>
      ))}
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void handlePaste()}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-700/80 bg-slate-900/90 px-2.5 py-1.5 text-[11px] font-medium text-sky-300 active:bg-sky-600 active:text-white"
        title="粘贴剪贴板内容到终端"
      >
        <Clipboard className="h-3 w-3" />
        粘贴
      </button>
    </div>
  );
};
