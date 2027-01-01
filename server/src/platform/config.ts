import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostConfig, TailDeckConfig } from '@taildeck/shared';
import { expandHome, getAppConfigDir, getDefaultWorkstationId } from './env.js';

export function getConfigFilePath(): string {
  return path.join(getAppConfigDir(), 'config.json');
}

function defaultWorkspaceRoots(): string[] {
  const home = os.homedir();
  const candidates = [path.join(home, 'Projects')];
  if (process.platform === 'win32') {
    if (fs.existsSync('E:\\Project')) candidates.push('E:\\Project');
    if (fs.existsSync('D:\\Projects')) candidates.push('D:\\Projects');
  }
  const existing = candidates.filter((c) => fs.existsSync(c));
  return existing.length > 0 ? existing : [path.join(home, 'Projects')];
}

function defaultHosts(): HostConfig[] {
  return [
    {
      id: 'dev-vps',
      label: 'Dev VPS (主力开发)',
      alias: 'dev',
      sshHost: 'dev-vps',
      user: 'ubuntu',
      role: 'dev',
      remoteDevRoot: '~/dev-tmp',
      defaultEngine: 'claude',
      rexEnabled: true,
      notes: '在右上角「VPS 与设置」中修改为你的 ~/.ssh/config 主机别名（推荐通过 Tailscale 内网连接）',
      opsCommands: [
        {
          id: 'dev-health',
          label: '系统与磁盘巡检',
          command: 'uptime && df -h / && free -h && du -sh ~/dev-tmp/* 2>/dev/null || true',
          dangerous: false,
          description: '查看负载、内存、根盘与 ~/dev-tmp 占用',
        },
        {
          id: 'dev-rex',
          label: '检查 Rex 与 CLI 版本',
          command: 'XDG_RUNTIME_DIR=/run/user/$(id -u) rex server status 2>&1 || true; bash -lc "claude --version 2>/dev/null; codex --version 2>/dev/null"',
          dangerous: false,
          description: '确认远端 Rex 服务端与 Claude/Codex CLI 版本',
        },
      ],
    },
    {
      id: 'prod-vps',
      label: 'Prod VPS (线上生产)',
      alias: 'prod',
      sshHost: 'prod-vps',
      user: 'ubuntu',
      role: 'prod',
      remoteDevRoot: '~/dev-tmp',
      defaultEngine: 'claude',
      rexEnabled: true,
      notes: '生产服务器示例节点，请谨慎操作线上服务目录',
      opsCommands: [
        {
          id: 'prod-health',
          label: '系统负载与磁盘',
          command: 'uptime && df -h / && free -h',
          dangerous: false,
          description: '只读检查生产机负载、内存与根盘剩余空间',
        },
        {
          id: 'prod-failed-units',
          label: '检查异常 systemd 服务',
          command: 'systemctl --failed --no-pager',
          dangerous: false,
          description: '列出当前处于 failed 状态的系统服务',
        },
      ],
    },
  ];
}

export function createDefaultConfig(): TailDeckConfig {
  return {
    port: Number(process.env.TAILDECK_PORT || 4390),
    bindTailscale: true,
    accessToken: crypto.randomBytes(24).toString('hex'),
    workstationId: getDefaultWorkstationId(),
    workspaceRoots: defaultWorkspaceRoots(),
    importedProjects: [],
    hosts: defaultHosts(),
    notifyOnComplete: true,
    defaultWithGit: false,
  };
}

export class ConfigManager {
  private readonly filePath: string;
  private config: TailDeckConfig;

  constructor(filePath = getConfigFilePath()) {
    this.filePath = filePath;
    this.config = this.loadOrCreate();
  }

  getPath(): string {
    return this.filePath;
  }

  get(): TailDeckConfig {
    return this.config;
  }

  private loadOrCreate(): TailDeckConfig {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(this.filePath)) {
      const fresh = createDefaultConfig();
      this.writeDisk(fresh);
      return fresh;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<TailDeckConfig>;
      const fallback = createDefaultConfig();
      const merged: TailDeckConfig = {
        port: typeof parsed.port === 'number' ? parsed.port : fallback.port,
        bindTailscale: typeof parsed.bindTailscale === 'boolean' ? parsed.bindTailscale : fallback.bindTailscale,
        accessToken: typeof parsed.accessToken === 'string' && parsed.accessToken.length >= 16 ? parsed.accessToken : fallback.accessToken,
        workstationId: typeof parsed.workstationId === 'string' && parsed.workstationId ? parsed.workstationId : fallback.workstationId,
        workspaceRoots:
          Array.isArray(parsed.workspaceRoots) && parsed.workspaceRoots.length > 0
            ? parsed.workspaceRoots.map((r) => path.resolve(expandHome(r)))
            : fallback.workspaceRoots,
        importedProjects: Array.isArray(parsed.importedProjects)
          ? parsed.importedProjects.map((p) => path.resolve(expandHome(p)))
          : [],
        hosts: Array.isArray(parsed.hosts) && parsed.hosts.length > 0 ? parsed.hosts : fallback.hosts,
        notifyOnComplete: typeof parsed.notifyOnComplete === 'boolean' ? parsed.notifyOnComplete : fallback.notifyOnComplete,
        defaultWithGit: typeof parsed.defaultWithGit === 'boolean' ? parsed.defaultWithGit : fallback.defaultWithGit,
        syncIgnores: Array.isArray(parsed.syncIgnores)
          ? parsed.syncIgnores.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
          : undefined,
        dailyBudgetUsd:
          typeof parsed.dailyBudgetUsd === 'number' && Number.isFinite(parsed.dailyBudgetUsd) && parsed.dailyBudgetUsd > 0
            ? Math.round(parsed.dailyBudgetUsd * 100) / 100
            : undefined,
        theme: parsed.theme && typeof parsed.theme.id === 'string' ? parsed.theme : undefined,
        hub:
          parsed.hub && typeof parsed.hub.url === 'string' && typeof parsed.hub.secret === 'string'
            ? {
                url: parsed.hub.url.trim().replace(/\/+$/, ''),
                secret: parsed.hub.secret.trim(),
                autoRegister: parsed.hub.autoRegister !== false,
                nodeId: typeof parsed.hub.nodeId === 'string' ? parsed.hub.nodeId.trim() || undefined : undefined,
              }
            : undefined,
        ota:
          parsed.ota && typeof parsed.ota === 'object'
            ? {
                autoCheck: parsed.ota.autoCheck !== false,
                githubRepo:
                  typeof parsed.ota.githubRepo === 'string' && parsed.ota.githubRepo.trim()
                    ? parsed.ota.githubRepo.trim()
                    : undefined,
                customManifestUrl:
                  typeof parsed.ota.customManifestUrl === 'string' && parsed.ota.customManifestUrl.trim()
                    ? parsed.ota.customManifestUrl.trim()
                    : undefined,
              }
            : undefined,
      };
      return merged;
    } catch {
      const fresh = createDefaultConfig();
      this.writeDisk(fresh);
      return fresh;
    }
  }

  private writeDisk(cfg: TailDeckConfig): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.filePath, `${JSON.stringify(cfg, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  update(patch: Partial<TailDeckConfig>): TailDeckConfig {
    let nextDailyBudget = this.config.dailyBudgetUsd;
    if ('dailyBudgetUsd' in patch) {
      const raw = patch.dailyBudgetUsd;
      nextDailyBudget =
        typeof raw === 'number' && Number.isFinite(raw) && raw > 0
          ? Math.round(raw * 100) / 100
          : undefined;
    }
    let nextOta = this.config.ota;
    if ('ota' in patch) {
      if (!patch.ota) {
        nextOta = undefined;
      } else {
        const gh = typeof patch.ota.githubRepo === 'string' ? patch.ota.githubRepo.trim() : '';
        const customUrl = typeof patch.ota.customManifestUrl === 'string' ? patch.ota.customManifestUrl.trim() : '';
        nextOta = {
          autoCheck: patch.ota.autoCheck !== false,
          ...(gh ? { githubRepo: gh } : {}),
          ...(customUrl ? { customManifestUrl: customUrl } : {}),
        };
      }
    }
    const next: TailDeckConfig = {
      ...this.config,
      ...patch,
      dailyBudgetUsd: nextDailyBudget,
      ota: nextOta,
      workspaceRoots: patch.workspaceRoots
        ? Array.from(new Set(patch.workspaceRoots.map((r) => path.resolve(expandHome(r.trim()))).filter(Boolean)))
        : this.config.workspaceRoots,
      importedProjects: patch.importedProjects
        ? Array.from(new Set(patch.importedProjects.map((p) => path.resolve(expandHome(p.trim()))).filter(Boolean)))
        : this.config.importedProjects || [],
      hosts: patch.hosts ? patch.hosts : this.config.hosts,
      syncIgnores: patch.syncIgnores
        ? Array.from(new Set(patch.syncIgnores.map((p) => p.trim()).filter(Boolean)))
        : this.config.syncIgnores,
    };
    this.config = next;
    this.writeDisk(next);
    return next;
  }

  upsertHost(host: HostConfig): TailDeckConfig {
    const hosts = [...this.config.hosts];
    const idx = hosts.findIndex((h) => h.id === host.id);
    if (idx >= 0) hosts[idx] = host;
    else hosts.push(host);
    return this.update({ hosts });
  }

  deleteHost(hostId: string): TailDeckConfig {
    const hosts = this.config.hosts.filter((h) => h.id !== hostId);
    return this.update({ hosts });
  }
}
