import type {
  HostConfig, HostMetrics, RemoteAgentProcess, RemoteProcessKillResult, RemoteWorkspaceEntry,
} from '@taildeck/shared';
import { quoteRemotePath } from '../agents/dispatcher.js';
import { discoverBinaries, shQuote } from '../platform/env.js';
import { execSshControl } from '../platform/ssh.js';

type ActiveRuns = Array<{ threadId: string; remotePidFile?: string }>;

function agentEngine(command: string): RemoteAgentProcess['engine'] | undefined {
  const [exe, script] = command.split(/\s+/, 2);
  const name = exe.split('/').pop();
  if (name === 'claude' || name === 'codex') return name;
  if ((name === 'node' || name === 'nodejs') && script && !script.startsWith('-')) {
    const entry = script.split('/').pop()?.replace(/\.[cm]?js$/, '');
    if (entry === 'claude' || entry === 'codex') return entry;
  }
  return undefined;
}

// Modern ps rows include a tty column; older callers/fixtures may omit it.
const PS_ROW_WITH_TTY =
  /^(\d+)\s+(\d+)\s+(\S+)\s+([\d:-]+)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(.+)$/;
const PS_ROW_LEGACY =
  /^(\d+)\s+(\d+)\s+([\d:-]+)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(.+)$/;

interface ParsedPsRow {
  pid: number;
  ppid: number;
  tty: string;
  elapsed: string;
  cpu: string;
  mem: string;
  args: string;
}

function parsePsRow(line: string): ParsedPsRow | null {
  const trimmed = line.trim();
  const rowWithTty = trimmed.match(PS_ROW_WITH_TTY);
  // Elapsed time always starts with a digit; a real tty is '?', '-', 'pts/0', 'tty1', etc.
  if (rowWithTty && !/^\d/.test(rowWithTty[3])) {
    return {
      pid: Number(rowWithTty[1]),
      ppid: Number(rowWithTty[2]),
      tty: rowWithTty[3],
      elapsed: rowWithTty[4],
      cpu: rowWithTty[5],
      mem: rowWithTty[6],
      args: rowWithTty[7],
    };
  }
  const legacy = trimmed.match(PS_ROW_LEGACY);
  if (!legacy) return null;
  return {
    pid: Number(legacy[1]),
    ppid: Number(legacy[2]),
    // No tty column: treat as detached so legacy fixtures stay backwards compatible.
    tty: '?',
    elapsed: legacy[3],
    cpu: legacy[4],
    mem: legacy[5],
    args: legacy[6],
  };
}

export function hasInteractiveTty(tty: string | undefined): boolean {
  if (!tty) return false;
  return tty !== '?' && tty !== '??' && tty !== '-';
}

export function parseRemoteAgentProcesses(
  stdout: string, managedPids = new Map<number, string>()
): RemoteAgentProcess[] {
  const parents = new Map<number, number>();
  const agents: RemoteAgentProcess[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const row = parsePsRow(line);
    if (!row) continue;
    const { pid, ppid, tty, elapsed, cpu, mem, args } = row;
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647 || !Number.isSafeInteger(ppid)) continue;
    parents.set(pid, ppid);
    const engine = agentEngine(args);
    if (!engine) continue;
    agents.push({
      pid, ppid, elapsed, engine, cpuPct: Number(cpu), memPct: Number(mem),
      command: args.slice(0, 160),
      managedByTailDeck: false,
      // Interactive terminal sessions are user-owned, not leaked headless agents:
      // keep them visible for manual termination, but never auto-flag as orphans.
      orphan: !hasInteractiveTty(tty),
    });
  }
  // The PID file points at the outer supervisor, above bash, tee and node launchers.
  for (const agent of agents) {
    const seen = new Set<number>();
    let pid = agent.pid;
    while (pid > 1 && !seen.has(pid)) {
      const threadId = managedPids.get(pid);
      if (threadId !== undefined) {
        agent.threadId = threadId;
        agent.managedByTailDeck = true;
        agent.orphan = false;
        break;
      }
      seen.add(pid);
      pid = parents.get(pid) ?? 0;
    }
  }
  return agents;
}

function processProbe(activeRuns: ActiveRuns): string {
  const lines = ['export LC_ALL=C'];
  for (const { remotePidFile } of activeRuns) {
    if (!remotePidFile || !/^\/tmp\/taildeck-agent-[A-Za-z0-9_-]+\.pid$/.test(remotePidFile)) continue;
    lines.push(
      `f=${shQuote(remotePidFile)}`,
      'if [ -f "$f" ] && [ ! -L "$f" ] && IFS= read -r pid < "$f"; then',
      `  printf 'TD_PID %s %s\\n' "$f" "$pid"`,
      'fi'
    );
  }
  lines.push('ps -ww -u "$(id -u)" -o pid=,ppid=,tty=,etime=,pcpu=,pmem=,args=');
  return lines.join('\n');
}

function readProcesses(stdout: string, activeRuns: ActiveRuns): RemoteAgentProcess[] {
  const threads = new Map(activeRuns.map((run) => [run.remotePidFile, run.threadId]));
  const managed = new Map<number, string>();
  for (const match of stdout.matchAll(/^TD_PID (\S+) ([1-9]\d*)$/gm)) {
    const thread = threads.get(match[1]);
    if (thread) managed.set(Number(match[2]), thread);
  }
  return parseRemoteAgentProcesses(stdout, managed);
}

// Recheck the executable and entry point on the host, including before escalation.
// Never use a blanket pkill here: agent children may include unrelated tools.
function terminationScript(targets: RemoteAgentProcess[]): string {
  const lines = [
    'export LC_ALL=C',
    'set -f',
    'identity() {',
    '  pid=$1 engine=$2',
    '  info=$(ps -ww -p "$pid" -o lstart=,args= 2>/dev/null) || return 1',
    '  exe=$(readlink "/proc/$pid/exe" 2>/dev/null || ps -p "$pid" -o comm=) || return 1',
    '  set -- $info',
    '  [ "$#" -ge 6 ] || return 1',
    '  born="$1$2$3$4$5"; shift 5',
    '  case "${exe##*/}" in',
    '    "$engine") [ "${1##*/}" = "$engine" ] || return 1;;',
    '    node|nodejs)',
    '      case "${1##*/}" in node|nodejs) ;; *) return 1;; esac',
    '      case "$2" in -*) return 1;; esac',
    '      case "${2##*/}" in "$engine"|"$engine.js"|"$engine.cjs"|"$engine.mjs") ;; *) return 1;; esac;;',
    // Native installers can symlink the CLI to a versioned executable.
    '    *) [ "${1##*/}" = "$engine" ] && [ "$1" -ef "/proc/$pid/exe" ] || return 1;;',
    '  esac',
    '  printf "%s" "$born"',
    '}',
  ];
  for (const { pid, engine } of targets) {
    lines.push(`if stamp_${pid}=$(identity ${pid} ${engine}) && kill -TERM ${pid} 2>/dev/null; then echo "TERM ${pid}"; else stamp_${pid}=""; fi`);
  }
  lines.push('sleep 0.8');
  for (const { pid, engine } of targets) {
    lines.push(`if [ -n "$stamp_${pid}" ] && [ "$(identity ${pid} ${engine})" = "$stamp_${pid}" ]; then kill -KILL ${pid} 2>/dev/null; fi`);
  }
  return lines.join('\n');
}

export class HostOpsManager {
  private getSshBin(): string {
    const bin = discoverBinaries().ssh;
    if (!bin) throw new Error('未找到 ssh 可执行文件');
    return bin;
  }

  async listAgentProcesses(host: HostConfig, activeRuns: ActiveRuns = []): Promise<RemoteAgentProcess[]> {
    const result = await execSshControl(this.getSshBin(), host.sshHost, processProbe(activeRuns), {
      timeoutMs: 10000, connectTimeoutSec: 8,
    });
    if (result.code !== 0) throw new Error(result.stderr || '读取远端 Agent 进程失败');
    return readProcesses(result.stdout, activeRuns);
  }

  async killAgentProcesses(host: HostConfig, opts: {
    pids?: number[]; killOrphansOnly?: boolean; activeRuns?: ActiveRuns;
  }): Promise<RemoteProcessKillResult> {
    const current = await this.listAgentProcesses(host, opts.activeRuns);
    const byPid = new Map(current.map((agent) => [agent.pid, agent]));
    const defaults = opts.killOrphansOnly ? current.filter((p) => p.orphan).map((p) => p.pid) : [];
    const requested = [...new Set(opts.pids ?? defaults)];
    const skipped: RemoteProcessKillResult['skipped'] = [];
    const targets = new Map<number, RemoteAgentProcess>();
    const seen = new Set<number>();
    const visit = (agent: RemoteAgentProcess) => {
      if (seen.has(agent.pid)) return;
      seen.add(agent.pid);
      for (const child of current) {
        if (child.ppid === agent.pid && child.threadId === agent.threadId) visit(child);
      }
      targets.set(agent.pid, agent);
    };
    for (const pid of requested) {
      const agent = byPid.get(pid);
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647) {
        skipped.push({ pid, reason: 'PID 非法或受保护' });
      } else if (!agent) {
        skipped.push({ pid, reason: '当前不是 Claude/Codex 进程' });
      } else if (opts.killOrphansOnly && !agent.orphan) {
        skipped.push({
          pid,
          reason: agent.managedByTailDeck ? '当前由 TailDeck 托管' : '非孤儿进程（交互终端受保护）',
        });
      } else {
        visit(agent);
      }
    }
    const killed: number[] = [];
    if (!targets.size) return { hostId: host.id, requested, killed, skipped, remaining: current };
    const res = await execSshControl(this.getSshBin(), host.sshHost, terminationScript([...targets.values()]), {
      timeoutMs: 15000, connectTimeoutSec: 8,
    });
    const remaining = await this.listAgentProcesses(host, opts.activeRuns);
    const signalled = new Set(res.stdout.split(/\r?\n/));
    for (const pid of requested) {
      if (!targets.has(pid)) continue;
      if (!signalled.has(`TERM ${pid}`)) {
        skipped.push({ pid, reason: res.stderr.trim() || '进程已退出、身份已改变或无权限' });
      } else if (remaining.some((agent) => agent.pid === pid)) {
        skipped.push({ pid, reason: '进程仍在运行' });
      } else killed.push(pid);
    }
    return { hostId: host.id, requested, killed, skipped, remaining };
  }

  async probeMetrics(host: HostConfig, activeRuns: ActiveRuns = []): Promise<HostMetrics> {
    const checkedAt = new Date().toISOString();
    const ssh = this.getSshBin();

    const root = quoteRemotePath(host.remoteDevRoot);
    const probeScript = [
      'printf "HOST=%s\\n" "$(hostname)"',
      'printf "USER=%s\\n" "$(whoami)"',
      'printf "ARCH=%s\\n" "$(uname -m)"',
      'printf "OS=%s\\n" "$(grep -m1 ^PRETTY_NAME= /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d \'"\')"',
      'printf "DISK=%s\\n" "$(df -h / | tail -n 1)"',
      'printf "UPTIME=%s\\n" "$(uptime -p 2>/dev/null || uptime)"',
      'printf "LOAD=%s\\n" "$(cut -d" " -f1-3 /proc/loadavg 2>/dev/null || true)"',
      'printf "CLAUDE=%s\\n" "$(bash -lc "claude --version 2>/dev/null" | head -n 1)"',
      'printf "CODEX=%s\\n" "$(bash -lc "codex --version 2>/dev/null" | head -n 1)"',
      'if XDG_RUNTIME_DIR=/run/user/$(id -u) rex server status >/dev/null 2>&1; then echo "REX=ok"; else echo "REX=off"; fi',
      'echo "WORKSPACES_BEGIN"',
      `if [ -d ${root} ]; then`,
      `  for m in ${root}/*; do`,
      '    [ -d "$m" ] || continue',
      '    mname=$(basename "$m")',
      '    has_sub=0',
      '    for p in "$m"/*; do',
      '      [ -d "$p" ] || continue',
      '      has_sub=1',
      '      pname=$(basename "$p")',
      '      sz_kb=$(du -sk "$p" 2>/dev/null | cut -f1)',
      '      sz_h=$(du -sh "$p" 2>/dev/null | cut -f1)',
      '      printf "%s\\t%s\\t%s\\t%s\\t%s\\n" "$mname" "$pname" "$p" "$sz_h" "$sz_kb"',
      '    done',
      '    if [ "$has_sub" -eq 0 ]; then',
      '      sz_kb=$(du -sk "$m" 2>/dev/null | cut -f1)',
      '      sz_h=$(du -sh "$m" 2>/dev/null | cut -f1)',
      '      printf "_legacy\\t%s\\t%s\\t%s\\t%s\\n" "$mname" "$m" "$sz_h" "$sz_kb"',
      '    fi',
      '  done',
      'fi',
      'echo "WORKSPACES_END"',
      processProbe(activeRuns),
    ].join('\n');

    try {
      const res = await execSshControl(ssh, host.sshHost, probeScript, {
        connectTimeoutSec: 8, timeoutMs: 15000,
      });

      if (res.code !== 0) {
        return {
          hostId: host.id,
          online: false,
          remoteWorkspaces: [],
          checkedAt,
          error: (res.stderr || res.stdout || `SSH exit ${res.code}`).trim(),
        };
      }

      const kv: Record<string, string> = {};
      const workspaces: RemoteWorkspaceEntry[] = [];
      let inWs = false;

      const [metrics, processes = ''] = res.stdout.split(/^WORKSPACES_END\r?$/m);
      for (const line of metrics.split(/\r?\n/)) {
        if (line === 'WORKSPACES_BEGIN') {
          inWs = true;
          continue;
        }
        if (inWs && line.trim()) {
          const [machine, project, remotePath, sizeHuman, sizeKbStr] = line.split('\t');
          if (machine && project && remotePath) {
            workspaces.push({
              machine,
              project,
              remotePath,
              sizeHuman: sizeHuman || '0',
              sizeKb: Number(sizeKbStr) || 0,
            });
          }
          continue;
        }
        const eq = line.indexOf('=');
        if (eq > 0) {
          kv[line.slice(0, eq)] = line.slice(eq + 1).trim();
        }
      }

      const diskParts = (kv.DISK || '').trim().split(/\s+/);
      const diskTotal = diskParts[1];
      const diskUsed = diskParts[2];
      const diskAvail = diskParts[3];
      const diskPct = diskParts[4] ? parseInt(diskParts[4].replace('%', ''), 10) : undefined;

      return {
        hostId: host.id,
        online: true,
        hostname: kv.HOST,
        user: kv.USER,
        osPretty: kv.OS,
        arch: kv.ARCH,
        diskTotal,
        diskUsed,
        diskAvail,
        diskPct: Number.isFinite(diskPct) ? diskPct : undefined,
        loadAvg: kv.LOAD,
        uptime: kv.UPTIME,
        claudeVersion: kv.CLAUDE || undefined,
        codexVersion: kv.CODEX || undefined,
        rexReachable: kv.REX === 'ok',
        remoteWorkspaces: workspaces,
        agentProcesses: readProcesses(processes, activeRuns),
        checkedAt,
      };
    } catch (err) {
      return {
        hostId: host.id,
        online: false,
        remoteWorkspaces: [],
        checkedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async deleteRemoteWorkspace(host: HostConfig, machine: string, project: string): Promise<void> {
    const safeSeg = /^[a-zA-Z0-9._-]+$/;
    if ([project, machine].some((seg) => !safeSeg.test(seg) || seg === '.' || seg === '..')) {
      throw new Error('非法的远端目录名称');
    }
    const ssh = this.getSshBin();
    const target =
      machine === '_legacy'
        ? `${host.remoteDevRoot}/${project}`
        : `${host.remoteDevRoot}/${machine}/${project}`;
    const res = await execSshControl(ssh, host.sshHost, `rm -rf -- ${quoteRemotePath(target)}`, {
      connectTimeoutSec: 8, timeoutMs: 15000,
    });
    if (res.code !== 0) {
      throw new Error(res.stderr || res.stdout || '删除远端工作区失败');
    }
  }

  async runOpsCommand(host: HostConfig, command: string, timeoutMs = 30000): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const ssh = this.getSshBin();
    const clampedTimeout = Number.isFinite(timeoutMs) ? Math.min(Math.max(Math.round(timeoutMs), 1000), 180000) : 30000;
    return execSshControl(ssh, host.sshHost, command, {
      connectTimeoutSec: 10, timeoutMs: clampedTimeout,
    });
  }
}
