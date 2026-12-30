import React, { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ArrowLeft, Plug, RefreshCw, Terminal as TerminalIcon } from 'lucide-react';
import type { HubNodeInfo } from '@taildeck/shared';
import { hubApi } from '../api';
import { getThemeById, loadSavedThemePref } from '../lib/themes';
import { MobileKeyBar } from './MobileKeyBar';

interface HubDirectTerminalProps {
  node: HubNodeInfo;
  initialMode?: 'shell' | 'tmux' | 'rex' | 'claude' | 'codex';
  onClose: () => void;
}

export const HubDirectTerminal: React.FC<HubDirectTerminalProps> = ({
  node,
  initialMode = 'shell',
  onClose,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const ctrlRef = useRef(false);

  const [mode, setMode] = useState<'shell' | 'tmux' | 'rex' | 'claude' | 'codex'>(initialMode);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'closed' | 'error'>('connecting');
  const [statusMsg, setStatusMsg] = useState('');
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [ctrlActive, setCtrlActive] = useState(false);

  useEffect(() => {
    ctrlRef.current = ctrlActive;
  }, [ctrlActive]);

  const sendRaw = (data: string) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'data', data }));
    }
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const savedPref = loadSavedThemePref();
    const activeTheme = getThemeById(savedPref.id);

    const term = new XTerm({
      cursorBlink: true,
      fontSize: window.innerWidth < 640 ? 12 : savedPref.terminalFontSize || 13,
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      theme: activeTheme.xterm,
      scrollback: 4000,
    });
    termRef.current = term;

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(el);
    fit.fit();

    setStatus('connecting');
    setStatusMsg(`正在经 TailDeck Hub 连接 ${node.name}...`);

    const wsUrl = hubApi.buildDirectSshWsUrl(node.id, {
      mode,
      cols: String(term.cols),
      rows: String(term.rows),
    });

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { type: string; data?: string; message?: string; user?: string };
        if (msg.type === 'ready') {
          setStatus('connected');
          setStatusMsg(`${msg.user || node.sshUser || ''}@${node.name}`);
          fit.fit();
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
          term.focus();
        } else if (msg.type === 'data' && msg.data) {
          term.write(msg.data);
        } else if (msg.type === 'error') {
          setStatus('error');
          setStatusMsg(msg.message || '连接错误');
          term.writeln(`\r\n\x1b[31m[TailDeck Hub Terminal] ${msg.message || ''}\x1b[0m`);
        } else if (msg.type === 'exit') {
          setStatus('closed');
          setStatusMsg('会话已结束');
          term.writeln('\r\n\x1b[33m[Session closed]\x1b[0m');
        }
      } catch {
        // ignore
      }
    };

    ws.onerror = () => {
      setStatus('error');
      setStatusMsg('WebSocket 连接失败');
    };

    ws.onclose = () => {
      setStatus((prev) => (prev === 'error' ? 'error' : 'closed'));
    };

    const dataDisposable = term.onData((data) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ctrlRef.current && data.length === 1) {
        const upper = data.toUpperCase().charCodeAt(0);
        if (upper >= 64 && upper <= 95) {
          ws.send(JSON.stringify({ type: 'data', data: String.fromCharCode(upper - 64) }));
          setCtrlActive(false);
          return;
        }
      }
      ws.send(JSON.stringify({ type: 'data', data }));
    });

    const resizeObserver = new ResizeObserver(() => {
      try {
        fit.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      } catch {
        // ignore
      }
    });
    resizeObserver.observe(el);

    return () => {
      resizeObserver.disconnect();
      dataDisposable.dispose();
      ws.close();
      wsRef.current = null;
      term.dispose();
      termRef.current = null;
    };
  }, [node.id, node.name, node.sshUser, mode, reconnectSeq]);

  return (
    <div className="h-dvh-screen fixed inset-0 z-50 flex flex-col bg-[#080c14] text-slate-100">
      <header className="safe-top flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800/90 bg-[#0e1420] px-3 py-2 text-xs">
        <div className="flex items-center gap-2">
          <button
            onClick={onClose}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-medium text-slate-200 hover:bg-slate-800"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            返回
          </button>
          <TerminalIcon className="h-4 w-4 text-sky-400" />
          <div className="leading-tight">
            <div className="font-semibold text-white">{node.name}</div>
            <div className="font-mono text-[10px] text-slate-400">
              {node.tailscaleIp} · {node.isSelf ? 'Hub 本机' : 'Tailscale SSH'}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${
              status === 'connected'
                ? 'bg-emerald-500/15 text-emerald-300'
                : status === 'connecting'
                  ? 'bg-amber-500/15 text-amber-300'
                  : 'bg-rose-500/15 text-rose-300'
            }`}
          >
            <Plug className="h-3 w-3" />
            <span className="max-w-[140px] truncate">{statusMsg || status}</span>
          </span>
          <button
            onClick={() => setReconnectSeq((s) => s + 1)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2 py-1 text-slate-200 hover:bg-slate-700"
          >
            <RefreshCw className="h-3 w-3" />
            重连
          </button>
        </div>
      </header>

      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-800/80 bg-[#0b101b] px-3 py-1.5 text-xs">
        {(['shell', 'tmux', 'rex', 'claude', 'codex'] as const).map((m) => (
          <button
            key={m}
            onClick={() => setMode(m)}
            className={`shrink-0 rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
              mode === m ? 'bg-sky-600 text-white' : 'bg-slate-900 text-slate-400 hover:text-slate-200'
            }`}
          >
            {m === 'shell' ? 'Bash' : m === 'tmux' ? 'tmux' : m === 'rex' ? 'Rex' : m === 'claude' ? 'Claude CLI' : 'Codex CLI'}
          </button>
        ))}
      </div>

      <div ref={containerRef} className="min-h-0 flex-1 p-2" />

      <div className="safe-bottom">
        <MobileKeyBar
          ctrlActive={ctrlActive}
          onToggleCtrl={() => setCtrlActive((v) => !v)}
          onSendKey={sendRaw}
          onFocusTerminal={() => termRef.current?.focus()}
        />
      </div>
    </div>
  );
};
