import type { HostConfig, HostMetrics, RemoteWorkspaceEntry } from '@taildeck/shared';
import { discoverBinaries, execBin } from '../platform/env.js';

export class HostOpsManager {
  private getSshBin(): string {
    const bin = discoverBinaries().ssh;
    if (!bin) throw new Error('未找到 ssh 可执行文件');
    return bin;
  }

  async probeMetrics(host: HostConfig): Promise<HostMetrics> {
    const checkedAt = new Date().toISOString();
    const ssh = this.getSshBin();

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
      `if [ -d ${host.remoteDevRoot} ]; then`,
      `  for m in ${host.remoteDevRoot}/*; do`,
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
    ].join('\n');

    try {
      const res = await execBin(
        ssh,
        ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host.sshHost, probeScript],
        { timeoutMs: 15000 }
      );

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

      for (const line of res.stdout.split(/\r?\n/)) {
        if (line === 'WORKSPACES_BEGIN') {
          inWs = true;
          continue;
        }
        if (line === 'WORKSPACES_END') {
          inWs = false;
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
    if (!safeSeg.test(project) || (!safeSeg.test(machine) && machine !== '_legacy')) {
      throw new Error('非法的远端目录名称');
    }
    const ssh = this.getSshBin();
    const target =
      machine === '_legacy'
        ? `${host.remoteDevRoot}/${project}`
        : `${host.remoteDevRoot}/${machine}/${project}`;
    const res = await execBin(
      ssh,
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host.sshHost, `rm -rf ${target}`],
      { timeoutMs: 15000 }
    );
    if (res.code !== 0) {
      throw new Error(res.stderr || res.stdout || '删除远端工作区失败');
    }
  }

  async runOpsCommand(host: HostConfig, command: string, timeoutMs = 30000): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const ssh = this.getSshBin();
    const clampedTimeout = Number.isFinite(timeoutMs) ? Math.min(Math.max(Math.round(timeoutMs), 1000), 180000) : 30000;
    return execBin(
      ssh,
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host.sshHost, command],
      { timeoutMs: clampedTimeout }
    );
  }
}
