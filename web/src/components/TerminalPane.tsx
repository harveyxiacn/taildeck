import React, { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Plug, RefreshCw, Terminal as TerminalIcon } from 'lucide-react';
import type { HostConfig } from '@taildeck/shared';
import { buildWsUrl } from '../api';
import {
  getThemeById,
  loadSavedThemePref,
  THEME_CHANGE_EVENT,
  type TailDeckTheme,
} from '../lib/themes';
import { MobileKeyBar } from './MobileKeyBar';

interface TerminalPaneProps {
  hosts: HostConfig[];
  initialHostId: string;
  remoteCwd?: string;
  sessionLabel?: string;
}

export const TerminalPane: React.FC<TerminalPaneProps> = ({
  hosts,
  initialHostId,
  remoteCwd,
  sessionLabel,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const ctrlRef = useRef(false);
  const [hostId, setHostId] = useState(initialHostId);
  const [mode, setMode] = useState<'shell' | 'rex' | 'claude' | 'codex'>('shell');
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
    setHostId(initialHostId);
  }, [initialHostId]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !hostId) return;

    const savedPref = loadSavedThemePref();
    const activeTheme = getThemeById(savedPref.id);

    const term = new XTerm({
      cursorBlink: true,
      fontSize: window.innerWidth < 640 ? 12 : savedPref.terminalFontSize || 13,
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      theme: activeTheme.xterm,
      scrollback: 5000,
    });
    termRef.current = term;

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(el);
    fit.fit();

    const onThemeChange = (ev: Event) => {
      const detail = (ev as CustomEvent<{ theme: TailDeckTheme; pref: { terminalFontSize?: number } }>).detail;
      if (!detail) return;
      term.options.theme = detail.theme.xterm;
      if (detail.pref.terminalFontSize) {
        term.options.fontSize = detail.pref.terminalFontSize;
      }
      try {
        fit.fit();
      } catch {
        // ignore
      }
    };
    window.addEventListener(THEME_CHANGE_EVENT, onThemeChange);

    setStatus('connecting');
    setStatusMsg(`正在经 Tailscale SSH 连接 ${hostId}...`);

    const wsUrl = buildWsUrl('/ws/terminal', {
      hostId,
      cwd: remoteCwd,
      mode,
      sessionLabel: sessionLabel || 'taildeck',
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
          setStatusMsg(`${msg.user || ''}@${hostId} · ${remoteCwd || '~'}`);
          fit.fit();
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        } else if (msg.type === 'data' && msg.data) {
          term.write(msg.data);
        } else if (msg.type === 'error') {
          setStatus('error');
          setStatusMsg(msg.message || '连接错误');
          term.writeln(`\r\n\x1b[31m[TailDeck Terminal Error] ${msg.message || ''}\x1b[0m`);
        } else if (msg.type === 'exit') {
          setStatus('closed');
          setStatusMsg('远端会话已结束');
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
        // ignore resize race
      }
    });
    resizeObserver.observe(el);

    return () => {
      window.removeEventListener(THEME_CHANGE_EVENT, onThemeChange);
      resizeObserver.disconnect();
      dataDisposable.dispose();
      ws.close();
      wsRef.current = null;
      term.dispose();
      termRef.current = null;
    };
  }, [hostId, mode, remoteCwd, sessionLabel, reconnectSeq]);

  return (
    <div className="flex h-full flex-col bg-[#080c14]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 bg-[#0e1420] px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <TerminalIcon className="h-3.5 w-3.5 text-sky-400" />
          <select
            value={hostId}
            onChange={(e) => setHostId(e.target.value)}
            className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-slate-200 focus:border-sky-500 focus:outline-none"
          >
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.label} ({h.user})
              </option>
            ))}
          </select>
          <div className="flex rounded border border-slate-700/80 bg-slate-950 p-0.5">
            {(['shell', 'rex', 'claude', 'codex'] as const).map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`rounded px-2 py-0.5 capitalize transition ${
                  mode === m ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {m === 'shell' ? 'Bash' : m === 'rex' ? 'Rex 会话' : m === 'claude' ? 'Claude TUI' : 'Codex TUI'}
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 ${
              status === 'connected'
                ? 'bg-emerald-500/15 text-emerald-300'
                : status === 'connecting'
                  ? 'bg-amber-500/15 text-amber-300'
                  : 'bg-rose-500/15 text-rose-300'
            }`}
          >
            <Plug className="h-3 w-3" />
            <span className="max-w-[240px] truncate">{statusMsg || status}</span>
          </span>
          <button
            onClick={() => setReconnectSeq((s) => s + 1)}
            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800/80 px-2 py-1 text-slate-200 hover:bg-slate-700"
          >
            <RefreshCw className="h-3 w-3" />
            重连
          </button>
        </div>
      </div>
      <div ref={containerRef} className="min-h-0 flex-1 p-2" />
      <div className="lg:hidden">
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
