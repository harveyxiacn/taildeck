import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { promisify } from 'node:util';
import { Client as SshClient } from 'ssh2';
import type { HubMachineMetrics, HubNodeInfo, RemoteAgentProcess, RemoteProcessKillResult } from '@taildeck/shared';
import { sanitizeSlug } from '@taildeck/shared';
import type { HubConfigManager } from './config.js';
import { detectDefaultSshKeyPath } from './config.js';

const execFileAsync = promisify(execFile);

interface TailscalePeerRaw {
  HostName?: string;
  DNSName?: string;
  OS?: string;
  TailscaleIPs?: string[];
  Online?: boolean;
  LastSeen?: string;
}

interface TailscaleStatusRaw {
  Self?: TailscalePeerRaw;
  Peer?: Record<string, TailscalePeerRaw>;
}

function findTailscaleBin(): string {
  const candidates = ['/usr/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'tailscale';
}

function pickIpv4(ips?: string[]): string {
  if (!Array.isArray(ips)) return '';
  return ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) || ips[0] || '';
}

function deriveNodeId(dnsName?: string, hostName?: string, ip?: string): string {
  if (dnsName) {
    const firstLabel = dnsName.replace(/\.$/, '').split('.')[0];
    if (firstLabel) return sanitizeSlug(firstLabel);
  }
  if (hostName) {
    const slug = sanitizeSlug(hostName);
    if (slug && slug !== 'project') return slug;
  }
  if (ip) return sanitizeSlug(`node-${ip}`);
  return 'node';
}

function probeTcpPort(host: string, port: number, timeoutMs = 2500): Promise<{ open: boolean; latencyMs?: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (open: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(open ? { open: true, latencyMs: Date.now() - started } : { open: false });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function probeTailDeckHealth(
  host: string,
  port: number,
  timeoutMs = 1600
): Promise<{ ok: boolean; workstationId?: string; latencyMs?: number }> {
  const started = Date.now();
  try {
    const res = await fetch(`http://${host}:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false };
    const data = (await res.json()) as { ok?: boolean; workstationId?: string };
    if (!data?.ok) return { ok: false };
    return {
      ok: true,
      workstationId: data.workstationId,
      latencyMs: Date.now() - started,
    };
  } catch {
    return { ok: false };
  }
}

export function readPublicKeyText(privateKeyPath?: string): string | undefined {
  const keyPath = privateKeyPath || detectDefaultSshKeyPath();
  if (!keyPath) return undefined;
  const pubPath = `${keyPath}.pub`;
  try {
    if (fs.existsSync(pubPath)) {
      return fs.readFileSync(pubPath, 'utf8').trim();
    }
  } catch {
    // ignore
  }
  return undefined;
}

function validPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 1 && pid <= 2147483647;
}

export function parseHubAgentProcesses(stdout: string): RemoteAgentProcess[] {
  const managedRoots = new Set<number>();
  const parents = new Map<number, number>();
  const agents: RemoteAgentProcess[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    const tdMatch = /^TD_PID\s+([1-9]\d*)$/.exec(trimmed);
    if (tdMatch) {
      const pid = Number(tdMatch[1]);
      if (validPid(pid)) managedRoots.add(pid);
      continue;
    }
    const row = /^(\d+)\s+(\d+)\s+(\S+)\s+([\d:-]+)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(.+)$/.exec(trimmed);
    if (!row) continue;
    const [, rawPid, rawParent, tty, elapsed, cpu, mem, command] = row;
    const pid = Number(rawPid);
    const ppid = Number(rawParent);
    if (!validPid(pid) || !Number.isSafeInteger(ppid)) continue;
    parents.set(pid, ppid);
    const [exe, script] = command.split(/\s+/, 2);
    const name = exe.split('/').pop();
    const engine = (name === 'node' || name === 'nodejs') && script && !script.startsWith('-')
      ? script.split('/').pop()?.replace(/\.[cm]?js$/, '') : name;
    if (engine !== 'claude' && engine !== 'codex') continue;
    agents.push({
      pid, ppid, engine, elapsed, cpuPct: Number(cpu), memPct: Number(mem),
      command: command.slice(0, 160), managedByTailDeck: false,
      orphan: tty === '?' || tty === '??' || tty === '-',
    });
  }
  if (managedRoots.size > 0) {
    for (const agent of agents) {
      let cur = agent.pid;
      const seen = new Set<number>();
      while (cur > 1 && !seen.has(cur)) {
        if (managedRoots.has(cur)) {
          agent.managedByTailDeck = true;
          agent.orphan = false;
          break;
        }
        seen.add(cur);
        cur = parents.get(cur) ?? 0;
      }
    }
  }
  return agents;
}

// BSD ps uses -U for user selection. Never fall back to a system-wide listing.
const AGENTS_CMD = [
  'export LC_ALL=C',
  'echo AGENTS_BEGIN',
  'for f in /tmp/taildeck-agent-*.pid; do [ -f "$f" ] && [ ! -L "$f" ] && [ -O "$f" ] && IFS= read -r p < "$f" && printf "TD_PID %s\\n" "$p"; done 2>/dev/null || true',
  'if [ "$(uname -s)" = Darwin ]; then ps -ww -U "$(id -u)" -o pid=,ppid=,tty=,etime=,pcpu=,pmem=,args=; else ps -ww -u "$(id -u)" -o pid=,ppid=,tty=,etime=,pcpu=,pmem=,args=; fi || exit 1',
  'echo AGENTS_END',
].join('; ');

function terminationCommand(targets: RemoteAgentProcess[], orphansOnly: boolean): string {
  // Only validated numeric IDs and literal engine names enter the shell. Never eval ps output.
  const lines = [
    'export LC_ALL=C',
    'set -f',
    'owner=$(id -u) || exit 1',
    'identity() {',
    '  pid=$1 engine=$2',
    '  info=$(ps -ww -p "$pid" -o uid=,tty=,lstart=,args= 2>/dev/null) || return 1',
    '  set -- $info',
    '  [ "$#" -ge 8 ] && [ "$1" = "$owner" ] || return 1',
    orphansOnly ? '  case "$2" in "?"|"??"|"-") ;; *) return 1;; esac' : '',
    '  born="$3$4$5$6$7"; shift 7',
    '  if [ -d /proc/self ]; then',
    '    exe=$(readlink "/proc/$pid/exe" 2>/dev/null) || return 1',
    '  else',
    '    exe=$(ps -p "$pid" -o comm=) || return 1',
    '  fi',
    '  case "${exe##*/}" in',
    '    "$engine") [ "${1##*/}" = "$engine" ] || return 1;;',
    '    node|nodejs)',
    '      case "${1##*/}" in node|nodejs) ;; *) return 1;; esac',
    '      case "$2" in -*) return 1;; esac',
    '      case "${2##*/}" in "$engine"|"$engine.js"|"$engine.cjs"|"$engine.mjs") ;; *) return 1;; esac;;',
    '    *) [ "${1##*/}" = "$engine" ] && [ "$1" -ef "/proc/$pid/exe" ] || return 1;;',
    '  esac',
    '  printf "%s" "$born:$exe"',
    '}',
  ];
  for (const { pid, engine } of targets) {
    lines.push(`if stamp_${pid}=$(identity ${pid} ${engine}) && kill -TERM ${pid} 2>/dev/null; then echo "TERM ${pid}"; else stamp_${pid}=""; fi`);
  }
  lines.push('sleep 0.8 || exit 1');
  for (const { pid, engine } of targets) {
    lines.push(`if [ -n "$stamp_${pid}" ] && [ "$(identity ${pid} ${engine})" = "$stamp_${pid}" ]; then kill -KILL ${pid} 2>/dev/null || true; fi`);
  }
  return lines.join('\n');
}

const METRICS_CMD = [
  'echo "HOST=$(hostname)"',
  'echo "USER=$(whoami)"',
  'echo "ARCH=$(uname -m)"',
  'echo "OS=$(grep PRETTY_NAME /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d \\" || sw_vers -productName 2>/dev/null || uname -s)"',
  'echo "UPTIME=$(uptime -p 2>/dev/null || uptime | sed -E "s/.*up ([^,]+),.*/up \\1/")"',
  'echo "LOAD=$(cat /proc/loadavg 2>/dev/null | awk \'{print $1" "$2" "$3}\' || sysctl -n vm.loadavg 2>/dev/null | tr -d "{}")"',
  'echo "MEM=$(free -h 2>/dev/null | awk \'/^Mem:/ {print $3"/"$2}\' || echo "")"',
  'echo "DISK=$(df -h / | awk \'NR==2 {print $3"|"$2"|"$4"|"$5}\')"',
  'echo "CLAUDE=$(bash -lc "claude --version 2>/dev/null | head -n1" || true)"',
  'echo "CODEX=$(bash -lc "codex --version 2>/dev/null | head -n1" || true)"',
  'echo "TMUX=$(tmux -V 2>/dev/null || true)"',
  AGENTS_CMD,
].join('; ');

export function parseMetricsOutput(nodeId: string, stdout: string): HubMachineMetrics {
  const map: Record<string, string> = {};
  const lines = stdout.split(/\r?\n/);
  const begin = lines.indexOf('AGENTS_BEGIN');
  const end = lines.lastIndexOf('AGENTS_END');
  const agentProcesses = begin >= 0 && end > begin
    ? parseHubAgentProcesses(lines.slice(begin + 1, end).join('\n')) : undefined;
  for (const line of lines.slice(0, begin < 0 ? lines.length : begin)) {
    const idx = line.indexOf('=');
    if (idx > 0) {
      map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  const diskParts = (map.DISK || '').split('|');
  const pctNum = diskParts[3] ? Number(diskParts[3].replace('%', '')) : undefined;
  return {
    nodeId,
    online: true,
    agentProcesses,
    hostname: map.HOST || undefined,
    user: map.USER || undefined,
    osPretty: map.OS || undefined,
    arch: map.ARCH || undefined,
    uptime: map.UPTIME || undefined,
    loadAvg: map.LOAD || undefined,
    memSummary: map.MEM || undefined,
    diskUsed: diskParts[0] || undefined,
    diskTotal: diskParts[1] || undefined,
    diskAvail: diskParts[2] || undefined,
    diskPct: Number.isFinite(pctNum) ? pctNum : undefined,
    claudeVersion: map.CLAUDE || undefined,
    codexVersion: map.CODEX || undefined,
    tmuxVersion: map.TMUX || undefined,
    checkedAt: new Date().toISOString(),
  };
}

export class HubNodeDiscovery {
  private cache: { nodes: HubNodeInfo[]; expiresAt: number } | null = null;
  private inflight: Promise<HubNodeInfo[]> | null = null;

  constructor(private readonly configManager: HubConfigManager) {}

  invalidate(): void {
    this.cache = null;
  }

  async listNodes(force = false): Promise<HubNodeInfo[]> {
    const now = Date.now();
    if (!force && this.cache && now < this.cache.expiresAt) {
      return this.cache.nodes;
    }
    if (!force && this.inflight) {
      return this.inflight;
    }
    const p = this.scanNodes();
    this.inflight = p;
    try {
      const nodes = await p;
      this.cache = { nodes, expiresAt: Date.now() + 4000 };
      return nodes;
    } finally {
      this.inflight = null;
    }
  }

  async findNode(nodeId: string, force = false): Promise<HubNodeInfo | undefined> {
    let nodes = await this.listNodes(force);
    let found = nodes.find((n) => n.id === nodeId);
    if (!found && !force) {
      nodes = await this.listNodes(true);
      found = nodes.find((n) => n.id === nodeId);
    }
    return found;
  }

  private async readTailscaleStatus(): Promise<TailscaleStatusRaw | null> {
    if (process.env.TAILDECK_HUB_DISABLE_TAILSCALE === '1') {
      return null;
    }
    try {
      const bin = findTailscaleBin();
      const { stdout } = await execFileAsync(bin, ['status', '--json'], { timeout: 4000 });
      return JSON.parse(stdout) as TailscaleStatusRaw;
    } catch {
      return null;
    }
  }

  private async scanNodes(): Promise<HubNodeInfo[]> {
    const ts = await this.readTailscaleStatus();
    const cfg = this.configManager.get();
    const seenIds = new Set<string>();
    const seenIps = new Set<string>();

    interface Candidate {
      id: string;
      hostname: string;
      dnsName?: string;
      os: string;
      tailscaleIp: string;
      online: boolean;
      lastSeen?: string;
      isSelf: boolean;
      isCustom?: boolean;
    }

    const candidates: Candidate[] = [];

    if (ts?.Self) {
      const ip = pickIpv4(ts.Self.TailscaleIPs);
      const id = deriveNodeId(ts.Self.DNSName, ts.Self.HostName, ip);
      candidates.push({
        id,
        hostname: ts.Self.HostName || os.hostname(),
        dnsName: ts.Self.DNSName?.replace(/\.$/, ''),
        os: ts.Self.OS || process.platform,
        tailscaleIp: ip || '127.0.0.1',
        online: true,
        isSelf: true,
      });
      seenIds.add(id);
      if (ip) seenIps.add(ip);
    }

    if (ts?.Peer) {
      for (const peer of Object.values(ts.Peer)) {
        const ip = pickIpv4(peer.TailscaleIPs);
        if (!ip) continue;
        const id = deriveNodeId(peer.DNSName, peer.HostName, ip);
        if (seenIds.has(id)) continue;
        candidates.push({
          id,
          hostname: peer.HostName || id,
          dnsName: peer.DNSName?.replace(/\.$/, ''),
          os: peer.OS || 'unknown',
          tailscaleIp: ip,
          online: Boolean(peer.Online),
          lastSeen: peer.LastSeen && !peer.LastSeen.startsWith('0001-') ? peer.LastSeen : undefined,
          isSelf: false,
        });
        seenIds.add(id);
        seenIps.add(ip);
      }
    }

    // Include any manually configured or heartbeat-registered nodes not discovered via Tailscale
    for (const [nodeId, ov] of Object.entries(cfg.nodes)) {
      if (seenIds.has(nodeId)) continue;
      if (ov.tailscaleIp && ov.tailscaleIp !== '127.0.0.1' && seenIps.has(ov.tailscaleIp)) continue;
      if (!ov.tailscaleIp) continue;
      const recentlyReg = ov.lastRegisteredAt ? Date.now() - Date.parse(ov.lastRegisteredAt) < 120000 : false;
      candidates.push({
        id: nodeId,
        hostname: ov.hostname || ov.label || nodeId,
        os: ov.os || 'linux',
        tailscaleIp: ov.tailscaleIp,
        online: recentlyReg || true,
        lastSeen: ov.lastRegisteredAt,
        isSelf: false,
        isCustom: true,
      });
      seenIds.add(nodeId);
      if (ov.tailscaleIp !== '127.0.0.1') seenIps.add(ov.tailscaleIp);
    }

    // Always include localhost Self fallback if Tailscale wasn't available (e.g. local dev / test)
    if (candidates.length === 0) {
      const selfId = deriveNodeId(undefined, os.hostname(), '127.0.0.1');
      candidates.push({
        id: selfId,
        hostname: os.hostname(),
        os: process.platform,
        tailscaleIp: '127.0.0.1',
        online: true,
        isSelf: true,
      });
    }

    const probed = await Promise.all(
      candidates.map(async (c): Promise<HubNodeInfo> => {
        const matched = this.configManager.findNodeOverride(c.id, c.tailscaleIp);
        const ov = matched?.data;
        const taildeckPort = ov?.taildeckPort || 4390;
        const sshPort = ov?.sshPort || 22;
        const probeHost = c.isSelf ? '127.0.0.1' : c.tailscaleIp;

        let tdHealth: { ok: boolean; workstationId?: string; latencyMs?: number } = { ok: false };
        let sshProbe: { open: boolean; latencyMs?: number } = { open: c.isSelf };

        if (c.online && probeHost) {
          const [tdRes, tcpRes] = await Promise.all([
            probeTailDeckHealth(probeHost, taildeckPort),
            c.isSelf ? Promise.resolve({ open: true, latencyMs: 1 }) : probeTcpPort(probeHost, sshPort),
          ]);
          tdHealth = tdRes;
          sshProbe = tcpRes;
        }

        const defaultSshUser =
          ov?.sshUser ||
          (c.isSelf
            ? os.userInfo().username
            : c.os.toLowerCase() === 'macos'
              ? 'macos'
              : 'ubuntu');

        return {
          id: c.id,
          name: ov?.label || c.id,
          hostname: c.hostname,
          dnsName: c.dnsName,
          os: c.os,
          tailscaleIp: c.tailscaleIp,
          online: c.online || tdHealth.ok || sshProbe.open,
          lastSeen: c.lastSeen,
          taildeckReachable: tdHealth.ok,
          taildeckPort,
          taildeckWorkstationId: tdHealth.workstationId || ov?.taildeckWorkstationId,
          hasToken: Boolean(ov?.taildeckToken),
          sshReachable: sshProbe.open,
          sshUser: defaultSshUser,
          sshPort,
          isSelf: c.isSelf,
          isCustom: c.isCustom,
          latencyMs: tdHealth.latencyMs ?? sshProbe.latencyMs,
          runningThreads: ov?.runningThreads,
          pendingApprovals: ov?.pendingApprovals,
          lastRegisteredAt: ov?.lastRegisteredAt,
        };
      })
    );

    // Sort: online TailDeck nodes first, then Self, then online SSH nodes, then offline nodes
    probed.sort((a, b) => {
      const score = (n: HubNodeInfo) => {
        if (n.online && n.taildeckReachable) return 4;
        if (n.isSelf) return 3;
        if (n.online && n.sshReachable) return 2;
        if (n.online) return 1;
        return 0;
      };
      const diff = score(b) - score(a);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });

    return probed;
  }

  private sshKeyPath(node: HubNodeInfo): string | undefined {
    const ov = this.configManager.findNodeOverride(node.id, node.tailscaleIp)?.data;
    return ov?.sshKeyPath || this.configManager.get().defaultSshKeyPath || detectDefaultSshKeyPath();
  }

  private async runMachineCommand(node: HubNodeInfo, command: string): Promise<string> {
    const maxBuffer = 8 * 1024 * 1024;
    if (node.isSelf) {
      const { stdout } = await execFileAsync('bash', ['-lc', command], { timeout: 15000, maxBuffer });
      return stdout;
    }
    const keyPath = this.sshKeyPath(node);
    if (!keyPath || !fs.existsSync(keyPath)) throw new Error('Hub 主机尚未配置 SSH 私钥，无法巡检远端机器');
    const privateKey = fs.readFileSync(keyPath);
    return new Promise<string>((resolve, reject) => {
      const conn = new SshClient();
      let settled = false;
      const chunks: Buffer[] = [];
      let size = 0;
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        conn.end();
        if (error) reject(error);
        else resolve(Buffer.concat(chunks).toString('utf8'));
      };
      const timer = setTimeout(() => done(new Error('SSH 执行超时（15s）')), 15000);
      conn.once('ready', () => {
        if (settled) return;
        conn.exec(command, (err, stream) => {
          if (err) return done(err);
          stream.stderr.resume();
          stream.on('error', done);
          stream.on('data', (chunk: Buffer) => {
            if (settled) return;
            size += chunk.length;
            if (size > maxBuffer) return done(new Error('远端输出过大'));
            chunks.push(chunk);
          });
          stream.once('close', (code: number | null) => {
            done(code === 0 ? undefined : new Error('远端命令执行失败'));
          });
        });
      });
      conn.on('error', (err) => done(new Error(`SSH 认证/连接失败: ${err.message}（请确认已将 Hub 公钥添加到目标机 ~/.ssh/authorized_keys）`)));
      conn.once('close', () => done(new Error('SSH 连接已断开')));
      try {
        conn.connect({
          host: node.tailscaleIp,
          port: node.sshPort || 22,
          username: node.sshUser || 'ubuntu',
          privateKey,
          readyTimeout: 9000,
        });
      } catch (err) {
        done(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async probeMachineMetrics(node: HubNodeInfo): Promise<HubMachineMetrics> {
    try {
      return parseMetricsOutput(node.id, await this.runMachineCommand(node, METRICS_CMD));
    } catch (err) {
      return {
        nodeId: node.id,
        online: node.isSelf || node.online,
        checkedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
        sshPublicKey: node.isSelf ? undefined : readPublicKeyText(this.sshKeyPath(node)),
      };
    }
  }

  async killMachineProcesses(
    node: HubNodeInfo, opts: { pids?: number[]; killOrphansOnly?: boolean }
  ): Promise<{ result: RemoteProcessKillResult; metrics?: HubMachineMetrics }> {
    const snapshot = parseMetricsOutput(node.id, await this.runMachineCommand(node, AGENTS_CMD));
    const current = snapshot.agentProcesses;
    if (!current) throw new Error('无法确认当前用户的 Agent 进程');
    const byPid = new Map(current.map((agent) => [agent.pid, agent]));
    const orphansOnly = opts.killOrphansOnly === true;
    const defaults = orphansOnly ? current.filter((agent) => agent.orphan).map((agent) => agent.pid) : [];
    const requested = [...new Set(opts.pids ?? defaults)];
    const skipped: RemoteProcessKillResult['skipped'] = [];
    const targets: RemoteAgentProcess[] = [];
    for (const pid of requested) {
      const agent = byPid.get(pid);
      if (!validPid(pid)) skipped.push({ pid, reason: 'PID 非法或受保护' });
      else if (!agent) skipped.push({ pid, reason: '当前不是 Claude/Codex 进程' });
      else if (orphansOnly && !agent.orphan) skipped.push({ pid, reason: '交互终端受保护' });
      else targets.push(agent);
    }

    const command = targets.length ? terminationCommand(targets, orphansOnly) + '\n' + METRICS_CMD : METRICS_CMD;
    const stdout = await this.runMachineCommand(node, command);
    const metrics = parseMetricsOutput(node.id, stdout);
    const remaining = metrics.agentProcesses;
    if (!remaining) throw new Error('无法确认终止后的 Agent 进程状态');
    const signals = new Set(stdout.split(/\r?\n/));
    const killed: number[] = [];
    for (const { pid } of targets) {
      if (!signals.has(`TERM ${pid}`)) skipped.push({ pid, reason: '进程已退出、身份已改变或无权限' });
      else if (remaining.some((agent) => agent.pid === pid)) skipped.push({ pid, reason: '进程仍在运行' });
      else killed.push(pid);
    }
    return { result: { hostId: node.id, requested, killed, skipped, remaining }, metrics };
  }
}
