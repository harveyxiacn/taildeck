import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { Client as SshClient, type ClientChannel } from 'ssh2';
import type { HubNodeInfo } from '@taildeck/shared';
import type { WebSocket } from 'ws';
import { detectDefaultSshKeyPath } from './config.js';
import { readPublicKeyText } from './discovery.js';

export type HubTerminalMode = 'shell' | 'tmux' | 'rex' | 'claude' | 'codex';

export interface HubTerminalOptions {
  mode?: HubTerminalMode;
  cwd?: string;
  cols?: number;
  rows?: number;
  sshKeyPath?: string;
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Lightweight zero-C++-dependency local POSIX PTY bridge via Python3 stdlib
const PY_LOCAL_PTY_BRIDGE = `
import base64, fcntl, json, os, pty, select, signal, struct, sys, termios

cols = int(sys.argv[1]) if len(sys.argv) > 1 else 100
rows = int(sys.argv[2]) if len(sys.argv) > 2 else 30
shell = os.environ.get("SHELL") or "/bin/bash"

pid, master_fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"
    try:
        os.chdir(os.path.expanduser("~"))
    except Exception:
        pass
    os.execvp(shell, [shell, "-l"])

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(4, r), max(20, c), 0, 0))
    except Exception:
        pass

set_winsize(master_fd, rows, cols)

stdin_fd = sys.stdin.fileno()
buf = b""
try:
    while True:
        rlist, _, _ = select.select([master_fd, stdin_fd], [], [], 0.25)
        if master_fd in rlist:
            try:
                data = os.read(master_fd, 4096)
                if not data:
                    break
                sys.stdout.write(json.dumps({"t": "d", "b": base64.b64encode(data).decode("ascii")}) + "\\n")
                sys.stdout.flush()
            except OSError:
                break
        if stdin_fd in rlist:
            chunk = os.read(stdin_fd, 4096)
            if not chunk:
                break
            buf += chunk
            while b"\\n" in buf:
                line, buf = buf.split(b"\\n", 1)
                if not line:
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                    if msg.get("t") == "d":
                        os.write(master_fd, base64.b64decode(msg.get("b", "")))
                    elif msg.get("t") == "r":
                        set_winsize(master_fd, int(msg.get("r", 30)), int(msg.get("c", 100)))
                except Exception:
                    pass
        res_pid, _ = os.waitpid(pid, os.WNOHANG)
        if res_pid == pid:
            break
finally:
    try:
        os.kill(pid, signal.SIGHUP)
    except Exception:
        pass
    try:
        os.close(master_fd)
    except Exception:
        pass
`;

function buildStartupCommand(options: HubTerminalOptions): string | null {
  const cmds: string[] = [];
  if (options.cwd) {
    cmds.push(`cd ${shQuote(options.cwd)}`);
  }
  if (options.mode === 'claude') {
    cmds.push('claude');
  } else if (options.mode === 'codex') {
    cmds.push('codex');
  } else if (options.mode === 'tmux') {
    cmds.push('tmux attach 2>/dev/null || tmux new -s taildeck');
  } else if (options.mode === 'rex') {
    cmds.push('XDG_RUNTIME_DIR=/run/user/$(id -u) rex ls 2>/dev/null || bash');
  }
  return cmds.length > 0 ? `${cmds.join(' && ')}\n` : null;
}

export function attachHubKeepalive(ws: WebSocket, intervalMs = 25000): () => void {
  const timer = setInterval(() => {
    if (ws.readyState === ws.OPEN) {
      try {
        ws.ping();
      } catch {
        // ignore
      }
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function attachLocalHubPty(ws: WebSocket, node: HubNodeInfo, options: HubTerminalOptions = {}): void {
  const cols = options.cols || 96;
  const rows = options.rows || 28;
  const stopKeepalive = attachHubKeepalive(ws);

  const child = spawn('python3', ['-u', '-c', PY_LOCAL_PTY_BRIDGE, String(cols), String(rows)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      TERM: 'xterm-256color',
      LANG: process.env.LANG || 'C.UTF-8',
    },
  });

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    stopKeepalive();
    try {
      child.kill('SIGHUP');
    } catch {
      // ignore
    }
  };

  ws.send(JSON.stringify({ type: 'ready', host: node.id, user: os.userInfo().username }));

  const startup = buildStartupCommand(options);
  if (startup) {
    child.stdin.write(`${JSON.stringify({ t: 'd', b: Buffer.from(startup, 'utf8').toString('base64') })}\n`);
  }

  let stdoutBuf = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf8');
    let nl = stdoutBuf.indexOf('\n');
    while (nl >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      nl = stdoutBuf.indexOf('\n');
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as { t?: string; b?: string };
        if (parsed.t === 'd' && parsed.b && ws.readyState === ws.OPEN) {
          const text = Buffer.from(parsed.b, 'base64').toString('utf8');
          ws.send(JSON.stringify({ type: 'data', data: text }));
        }
      } catch {
        // ignore malformed bridge frame
      }
    }
  });

  child.stderr.on('data', (chunk: Buffer) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'data', data: chunk.toString('utf8') }));
    }
  });

  child.on('error', (err) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'error', message: `本地终端启动失败: ${err.message}` }));
      ws.close();
    }
    cleanup();
  });

  child.on('close', () => {
    cleanup();
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'exit' }));
      ws.close();
    }
  });

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString('utf8')) as { type: string; data?: string; cols?: number; rows?: number };
      if (msg.type === 'data' && typeof msg.data === 'string' && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify({ t: 'd', b: Buffer.from(msg.data, 'utf8').toString('base64') })}\n`);
      } else if (
        msg.type === 'resize' &&
        typeof msg.cols === 'number' &&
        typeof msg.rows === 'number' &&
        !child.stdin.destroyed
      ) {
        child.stdin.write(`${JSON.stringify({ t: 'r', c: msg.cols, r: msg.rows })}\n`);
      }
    } catch {
      // ignore
    }
  });

  ws.on('close', cleanup);
  ws.on('error', cleanup);
}

export function attachRemoteHubSshPty(ws: WebSocket, node: HubNodeInfo, options: HubTerminalOptions = {}): void {
  const stopKeepalive = attachHubKeepalive(ws);
  const keyPath = options.sshKeyPath || detectDefaultSshKeyPath();
  const pubKey = readPublicKeyText(keyPath);

  if (!keyPath || !fs.existsSync(keyPath)) {
    ws.send(
      JSON.stringify({
        type: 'error',
        message: 'TailDeck Hub 未找到 SSH 私钥（~/.ssh/taildeck_hub_ed25519），请先在 Hub 主机初始化 SSH 密钥并将公钥加入目标机 authorized_keys。',
      })
    );
    stopKeepalive();
    ws.close();
    return;
  }

  let privateKey: Buffer;
  try {
    privateKey = fs.readFileSync(keyPath);
  } catch (err) {
    ws.send(JSON.stringify({ type: 'error', message: `读取 Hub SSH 私钥失败: ${err instanceof Error ? err.message : String(err)}` }));
    stopKeepalive();
    ws.close();
    return;
  }

  const conn = new SshClient();
  let stream: ClientChannel | null = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    stopKeepalive();
    try {
      stream?.end();
    } catch {
      // ignore
    }
    try {
      conn.end();
    } catch {
      // ignore
    }
  };

  conn.on('ready', () => {
    conn.shell(
      {
        term: 'xterm-256color',
        cols: options.cols || 96,
        rows: options.rows || 28,
      },
      (err, ch) => {
        if (err) {
          ws.send(JSON.stringify({ type: 'error', message: `打开远端 PTY 失败: ${err.message}` }));
          cleanup();
          ws.close();
          return;
        }
        stream = ch;
        ws.send(JSON.stringify({ type: 'ready', host: node.id, user: node.sshUser || 'ubuntu' }));

        const startup = buildStartupCommand(options);
        if (startup) {
          ch.write(startup);
        }

        ch.on('data', (data: Buffer) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'data', data: data.toString('utf8') }));
          }
        });

        ch.stderr?.on('data', (data: Buffer) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'data', data: data.toString('utf8') }));
          }
        });

        ch.on('close', () => {
          cleanup();
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'exit' }));
            ws.close();
          }
        });
      }
    );
  });

  conn.on('error', (err) => {
    if (ws.readyState === ws.OPEN) {
      const hint = pubKey ? `\n\n请将以下 Hub 公钥添加到 ${node.name} 的 ~/.ssh/authorized_keys：\n${pubKey}` : '';
      ws.send(JSON.stringify({ type: 'error', message: `SSH 连接 ${node.sshUser}@${node.tailscaleIp} 失败: ${err.message}${hint}` }));
      ws.close();
    }
    cleanup();
  });

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString('utf8')) as { type: string; data?: string; cols?: number; rows?: number };
      if (msg.type === 'data' && typeof msg.data === 'string' && stream) {
        stream.write(msg.data);
      } else if (msg.type === 'resize' && stream && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
        stream.setWindow(Math.max(4, msg.rows), Math.max(20, msg.cols), 0, 0);
      }
    } catch {
      // ignore
    }
  });

  ws.on('close', cleanup);
  ws.on('error', cleanup);

  conn.connect({
    host: node.tailscaleIp,
    port: node.sshPort || 22,
    username: node.sshUser || 'ubuntu',
    privateKey,
    readyTimeout: 15000,
    keepaliveInterval: 15000,
  });
}
