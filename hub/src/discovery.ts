import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { promisify } from 'node:util';
import { Client as SshClient } from 'ssh2';
import type { HubMachineMetrics, HubNodeInfo } from '@taildeck/shared';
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
].join('; ');

function parseMetricsOutput(nodeId: string, stdout: string): HubMachineMetrics {
  const map: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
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

  async probeMachineMetrics(node: HubNodeInfo): Promise<HubMachineMetrics> {
    if (node.isSelf) {
      try {
        const { stdout } = await execFileAsync('bash', ['-lc', METRICS_CMD], { timeout: 10000 });
        return parseMetricsOutput(node.id, stdout);
      } catch (err) {
        return {
          nodeId: node.id,
          online: true,
          checkedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const cfg = this.configManager.get();
    const ov = this.configManager.findNodeOverride(node.id, node.tailscaleIp)?.data;
    const keyPath = ov?.sshKeyPath || cfg.defaultSshKeyPath || detectDefaultSshKeyPath();
    const pubKey = readPublicKeyText(keyPath);

    if (!keyPath || !fs.existsSync(keyPath)) {
      return {
        nodeId: node.id,
        online: node.online,
        checkedAt: new Date().toISOString(),
        error: 'Hub 主机尚未配置 SSH 私钥，无法巡检远端机器',
        sshPublicKey: pubKey,
      };
    }

    let privateKey: Buffer;
    try {
      privateKey = fs.readFileSync(keyPath);
    } catch (err) {
      return {
        nodeId: node.id,
        online: node.online,
        checkedAt: new Date().toISOString(),
        error: `读取 SSH 私钥失败: ${err instanceof Error ? err.message : String(err)}`,
        sshPublicKey: pubKey,
      };
    }

    return new Promise((resolve) => {
      const conn = new SshClient();
      let settled = false;
      const done = (result: HubMachineMetrics) => {
        if (settled) return;
        settled = true;
        try {
          conn.end();
        } catch {
          // ignore
        }
        resolve(result);
      };

      const timer = setTimeout(() => {
        done({
          nodeId: node.id,
          online: false,
          checkedAt: new Date().toISOString(),
          error: 'SSH 连接超时（10s）',
          sshPublicKey: pubKey,
        });
      }, 10000);

      conn.on('ready', () => {
        conn.exec(METRICS_CMD, (err, stream) => {
          if (err) {
            clearTimeout(timer);
            done({
              nodeId: node.id,
              online: true,
              checkedAt: new Date().toISOString(),
              error: err.message,
              sshPublicKey: pubKey,
            });
            return;
          }
          let out = '';
          stream.on('data', (d: Buffer) => {
            out += d.toString('utf8');
          });
          stream.on('close', () => {
            clearTimeout(timer);
            done(parseMetricsOutput(node.id, out));
          });
        });
      });

      conn.on('error', (err) => {
        clearTimeout(timer);
        done({
          nodeId: node.id,
          online: node.online,
          checkedAt: new Date().toISOString(),
          error: `SSH 认证/连接失败: ${err.message}（请确认已将 Hub 公钥添加到目标机 ~/.ssh/authorized_keys）`,
          sshPublicKey: pubKey,
        });
      });

      conn.connect({
        host: node.tailscaleIp,
        port: node.sshPort || 22,
        username: node.sshUser || 'ubuntu',
        privateKey,
        readyTimeout: 9000,
      });
    });
  }
}
