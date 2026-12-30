import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentCatalogItem,
  HostConfig,
  MachineToolScanResult,
  ScannedToolStatus,
} from '@taildeck/shared';
import { discoverBinaries, execBin, findBinary } from '../platform/env.js';

export const AGENT_HARNESS_CATALOG: AgentCatalogItem[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    kind: 'agent',
    binary: 'claude',
    vendor: 'Anthropic',
    description: 'Anthropic 官方终端编码 Agent，支持 stream-json、交互审批、MCP 与多模型接入',
    homepage: 'https://docs.anthropic.com/en/docs/claude-code',
    npmPackage: '@anthropic-ai/claude-code',
    installCommands: {
      linux: 'curl -fsSL https://claude.ai/install.sh | bash',
      darwin: 'curl -fsSL https://claude.ai/install.sh | bash',
      win32: 'npm install -g @anthropic-ai/claude-code',
    },
    upgradeCommands: {
      linux: 'claude update || npm install -g @anthropic-ai/claude-code@latest',
      darwin: 'claude update || npm install -g @anthropic-ai/claude-code@latest',
      win32: 'npm install -g @anthropic-ai/claude-code@latest',
    },
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    kind: 'agent',
    binary: 'codex',
    vendor: 'OpenAI',
    description: 'OpenAI 终端编码 Agent，支持沙盒执行、codex exec --json、审查模式与 Worktree',
    homepage: 'https://github.com/openai/codex',
    npmPackage: '@openai/codex',
    githubRepo: 'openai/codex',
    installCommands: {
      linux: 'npm install -g @openai/codex',
      darwin: 'npm install -g @openai/codex',
      win32: 'npm install -g @openai/codex',
    },
    upgradeCommands: {
      linux: 'npm install -g @openai/codex@latest',
      darwin: 'npm install -g @openai/codex@latest',
      win32: 'npm install -g @openai/codex@latest',
    },
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    kind: 'agent',
    binary: 'gemini',
    vendor: 'Google',
    description: 'Google 开源终端 AI 编码助手，大上下文与多模态工具调用',
    homepage: 'https://github.com/google-gemini/gemini-cli',
    npmPackage: '@google/gemini-cli',
    githubRepo: 'google-gemini/gemini-cli',
    installCommands: {
      linux: 'npm install -g @google/gemini-cli',
      darwin: 'npm install -g @google/gemini-cli',
      win32: 'npm install -g @google/gemini-cli',
    },
    upgradeCommands: {
      linux: 'npm install -g @google/gemini-cli@latest',
      darwin: 'npm install -g @google/gemini-cli@latest',
      win32: 'npm install -g @google/gemini-cli@latest',
    },
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    kind: 'agent',
    binary: 'opencode',
    vendor: 'SST / Anomaly',
    description: '开源多模型终端编码 Agent，支持自定义 Provider 与 TUI 界面',
    homepage: 'https://opencode.ai',
    npmPackage: 'opencode-ai',
    githubRepo: 'anomalyco/opencode',
    installCommands: {
      linux: 'curl -fsSL https://opencode.ai/install | bash',
      darwin: 'curl -fsSL https://opencode.ai/install | bash',
      win32: 'npm install -g opencode-ai',
    },
    upgradeCommands: {
      linux: 'opencode upgrade || npm install -g opencode-ai@latest',
      darwin: 'opencode upgrade || npm install -g opencode-ai@latest',
      win32: 'npm install -g opencode-ai@latest',
    },
  },
  {
    id: 'aider',
    name: 'Aider',
    kind: 'agent',
    binary: 'aider',
    vendor: 'Aider',
    description: '经典 Git 原生 AI 结对编程工具，支持主流开源与闭源模型',
    homepage: 'https://aider.chat',
    githubRepo: 'Aider-AI/aider',
    installCommands: {
      linux: 'python3 -m pip install --user aider-install && aider-install',
      darwin: 'python3 -m pip install --user aider-install && aider-install',
      win32: 'py -m pip install aider-install && aider-install',
    },
    upgradeCommands: {
      linux: 'aider --upgrade || python3 -m pip install --user --upgrade aider-chat',
      darwin: 'aider --upgrade || python3 -m pip install --user --upgrade aider-chat',
      win32: 'py -m pip install --upgrade aider-chat',
    },
  },
  {
    id: 'goose',
    name: 'Goose CLI',
    kind: 'agent',
    binary: 'goose',
    vendor: 'Block',
    description: '开源可扩展本地/远端 AI 工程 Agent，原生支持 MCP 生态',
    homepage: 'https://block.github.io/goose',
    githubRepo: 'block/goose',
    installCommands: {
      linux: 'curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash',
      darwin: 'curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash',
      win32: 'winget install Block.Goose',
    },
    upgradeCommands: {
      linux: 'goose update',
      darwin: 'goose update',
      win32: 'goose update',
    },
  },
  {
    id: 'cline',
    name: 'Cline CLI',
    kind: 'agent',
    binary: 'cline',
    vendor: 'Cline',
    description: 'Cline 命令行版自主编码 Agent，支持多模型与 Plan/Act 双模式',
    homepage: 'https://cline.bot',
    npmPackage: 'cline',
    installCommands: {
      linux: 'npm install -g cline',
      darwin: 'npm install -g cline',
      win32: 'npm install -g cline',
    },
    upgradeCommands: {
      linux: 'npm install -g cline@latest',
      darwin: 'npm install -g cline@latest',
      win32: 'npm install -g cline@latest',
    },
  },
  {
    id: 'amp',
    name: 'Amp CLI',
    kind: 'agent',
    binary: 'amp',
    vendor: 'Sourcegraph',
    description: 'Sourcegraph 推出的团队级终端编码 Agent',
    homepage: 'https://ampcode.com',
    npmPackage: '@sourcegraph/amp',
    installCommands: {
      linux: 'npm install -g @sourcegraph/amp',
      darwin: 'npm install -g @sourcegraph/amp',
      win32: 'npm install -g @sourcegraph/amp',
    },
    upgradeCommands: {
      linux: 'npm install -g @sourcegraph/amp@latest',
      darwin: 'npm install -g @sourcegraph/amp@latest',
      win32: 'npm install -g @sourcegraph/amp@latest',
    },
  },
  {
    id: 'rex',
    name: 'Rex Multiplexer',
    kind: 'harness',
    binary: 'rex',
    vendor: 'Superlogical',
    description: '专为长驻 AI Agent 打造的客户端/服务端持久化终端复用器（libghostty 内核）',
    homepage: 'https://www.superlogical.com/rex',
    installCommands: {
      linux: 'curl -fsSL https://pkgs.superlogical.com/rex/install.sh | sh && XDG_RUNTIME_DIR=/run/user/$(id -u) rex server install',
      darwin: 'brew install --cask rex-app',
      win32: 'winget install Superlogical.Rex',
    },
    upgradeCommands: {
      linux: 'curl -fsSL https://pkgs.superlogical.com/rex/install.sh | sh',
      darwin: 'brew upgrade --cask rex-app',
      win32: 'winget upgrade Superlogical.Rex',
    },
  },
  {
    id: 'mutagen',
    name: 'Mutagen',
    kind: 'harness',
    binary: 'mutagen',
    vendor: 'Mutagen',
    description: '跨平台亚秒级增量文件同步与网络转发引擎（TailDeck 实时同步底座）',
    homepage: 'https://mutagen.io',
    githubRepo: 'mutagen-io/mutagen',
    installCommands: {
      linux: 'brew install mutagen-io/mutagen/mutagen || echo "Download release from github.com/mutagen-io/mutagen/releases"',
      darwin: 'brew install mutagen-io/mutagen/mutagen',
      win32: 'winget install Mutagen.Mutagen',
    },
    upgradeCommands: {
      linux: 'brew upgrade mutagen-io/mutagen/mutagen',
      darwin: 'brew upgrade mutagen-io/mutagen/mutagen',
      win32: 'winget upgrade Mutagen.Mutagen',
    },
  },
  {
    id: 'tmux',
    name: 'tmux',
    kind: 'harness',
    binary: 'tmux',
    vendor: 'OpenBSD',
    description: '经典轻量级终端多路复用器，适合任意 Linux 服务器持久会话',
    homepage: 'https://github.com/tmux/tmux',
    githubRepo: 'tmux/tmux',
    installCommands: {
      linux: 'sudo apt-get update && sudo apt-get install -y tmux',
      darwin: 'brew install tmux',
      win32: 'wsl -e sudo apt-get install -y tmux',
    },
    upgradeCommands: {
      linux: 'sudo apt-get update && sudo apt-get install --only-upgrade -y tmux',
      darwin: 'brew upgrade tmux',
      win32: 'wsl -e sudo apt-get install --only-upgrade -y tmux',
    },
  },
  {
    id: 'zellij',
    name: 'Zellij',
    kind: 'harness',
    binary: 'zellij',
    vendor: 'Zellij',
    description: 'Rust 编写的现代化终端工作区与多路复用器，自带布局和插件生态',
    homepage: 'https://zellij.dev',
    githubRepo: 'zellij-org/zellij',
    installCommands: {
      linux: 'cargo install --locked zellij || bash <(curl -L https://zellij.dev/launch)',
      darwin: 'brew install zellij',
      win32: 'winget install Zellij.Zellij',
    },
    upgradeCommands: {
      linux: 'cargo install --locked zellij',
      darwin: 'brew upgrade zellij',
      win32: 'winget upgrade Zellij.Zellij',
    },
  },
  {
    id: 'gh',
    name: 'GitHub CLI (gh)',
    kind: 'harness',
    binary: 'gh',
    vendor: 'GitHub',
    description: 'GitHub 官方命令行工具，支持 PR、Issue、Release 与自动化凭据',
    homepage: 'https://cli.github.com',
    githubRepo: 'cli/cli',
    installCommands: {
      linux: 'sudo apt-get update && sudo apt-get install -y gh',
      darwin: 'brew install gh',
      win32: 'winget install GitHub.cli',
    },
    upgradeCommands: {
      linux: 'sudo apt-get update && sudo apt-get install --only-upgrade -y gh',
      darwin: 'brew upgrade gh',
      win32: 'winget upgrade GitHub.cli',
    },
  },
  {
    id: 'tailscale',
    name: 'Tailscale',
    kind: 'harness',
    binary: 'tailscale',
    vendor: 'Tailscale',
    description: '基于 WireGuard 的零配置私密内网组网工具（TailDeck 传输层底座）',
    homepage: 'https://tailscale.com',
    githubRepo: 'tailscale/tailscale',
    installCommands: {
      linux: 'curl -fsSL https://tailscale.com/install.sh | sh',
      darwin: 'brew install --cask tailscale',
      win32: 'winget install Tailscale.Tailscale',
    },
    upgradeCommands: {
      linux: 'sudo apt-get update && sudo apt-get install --only-upgrade -y tailscale',
      darwin: 'brew upgrade --cask tailscale',
      win32: 'winget upgrade Tailscale.Tailscale',
    },
  },
];

export function extractSemver(raw: string): string | undefined {
  const m = raw.match(/(?:^|[^0-9.])v?(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)(?=$|[^0-9.])/i);
  if (m) return m[1];
  const m2 = raw.match(/(?:^|[^0-9.])v?(\d+\.\d+[a-z]?)(?=$|[^0-9.])/i);
  return m2 ? m2[1] : undefined;
}

export function isNewerSemver(installed?: string, latest?: string): boolean {
  if (!installed || !latest) return false;
  const parse = (v: string) =>
    v
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  const a = parse(installed);
  const b = parse(latest);
  for (let i = 0; i < 3; i++) {
    const ai = a[i] || 0;
    const bi = b[i] || 0;
    if (bi > ai) return true;
    if (bi < ai) return false;
  }
  return false;
}

interface LatestCacheEntry {
  version: string | null;
  expiresAt: number;
}

export class AgentHarnessManager {
  private readonly latestCache = new Map<string, LatestCacheEntry>();

  getCatalog(): AgentCatalogItem[] {
    return AGENT_HARNESS_CATALOG;
  }

  async fetchLatestVersion(item: AgentCatalogItem): Promise<string | null> {
    const cached = this.latestCache.get(item.id);
    if (cached && Date.now() < cached.expiresAt) return cached.version;

    let latest: string | null = null;
    try {
      if (item.npmPackage) {
        const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(item.npmPackage)}/latest`, {
          signal: AbortSignal.timeout(4500),
          headers: { Accept: 'application/json' },
        });
        if (res.ok) {
          const data = (await res.json()) as { version?: string };
          if (data.version) latest = data.version;
        }
      } else if (item.githubRepo) {
        const res = await fetch(`https://api.github.com/repos/${item.githubRepo}/releases/latest`, {
          signal: AbortSignal.timeout(4500),
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'TailDeck/0.2' },
        });
        if (res.ok) {
          const data = (await res.json()) as { tag_name?: string };
          if (data.tag_name) latest = extractSemver(data.tag_name) || data.tag_name.replace(/^v/i, '');
        }
      }
    } catch {
      latest = null;
    }

    this.latestCache.set(item.id, { version: latest, expiresAt: Date.now() + 10 * 60 * 1000 });
    return latest;
  }

  async scanLocal(checkUpdates = false): Promise<MachineToolScanResult> {
    const scannedAt = new Date().toISOString();
    const home = os.homedir();
    const hasNonEmptyFile = (p: string) => {
      try {
        return fs.statSync(p).size > 0;
      } catch {
        return false;
      }
    };
    const fileContains = (p: string, re: RegExp) => {
      try {
        return re.test(fs.readFileSync(p, 'utf8'));
      } catch {
        return false;
      }
    };
    const localAuthChecks: Record<string, () => boolean> = {
      claude: () =>
        hasNonEmptyFile(path.join(home, '.claude', '.credentials.json')) ||
        hasNonEmptyFile(path.join(home, '.claude', 'credentials.json')) ||
        Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) ||
        fileContains(path.join(home, '.claude', 'settings.json'), /ANTHROPIC_(API_KEY|AUTH_TOKEN)/) ||
        fileContains(path.join(home, '.claude.json'), /oauthAccount/),
      codex: () => hasNonEmptyFile(path.join(home, '.codex', 'auth.json')) || Boolean(process.env.OPENAI_API_KEY),
      gemini: () =>
        hasNonEmptyFile(path.join(home, '.gemini', 'oauth_creds.json')) ||
        hasNonEmptyFile(path.join(home, '.gemini', 'google_accounts.json')) ||
        Boolean(process.env.GEMINI_API_KEY),
      opencode: () =>
        hasNonEmptyFile(path.join(home, '.local', 'share', 'opencode', 'auth.json')) ||
        hasNonEmptyFile(path.join(home, '.config', 'opencode', 'auth.json')),
      gh: () => hasNonEmptyFile(path.join(home, '.config', 'gh', 'hosts.yml')),
    };

    const latestMap = new Map<string, string | null>();
    if (checkUpdates) {
      await Promise.all(
        AGENT_HARNESS_CATALOG.map(async (item) => {
          latestMap.set(item.id, await this.fetchLatestVersion(item));
        })
      );
    }

    const tools: ScannedToolStatus[] = await Promise.all(
      AGENT_HARNESS_CATALOG.map(async (item) => {
        const extra =
          item.id === 'tailscale' && process.platform === 'darwin'
            ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale']
            : item.id === 'rex' && process.platform === 'darwin'
              ? ['/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex']
              : [];
        const binPath = findBinary(item.binary, extra);
        let installedVersion: string | undefined;
        if (binPath) {
          const vFlag = item.id === 'tmux' ? '-V' : item.id === 'mutagen' || item.id === 'rex' ? 'version' : '--version';
          const res = await execBin(binPath, [vFlag], { timeoutMs: 4000 }).catch(() => ({
            code: 1,
            stdout: '',
            stderr: '',
          }));
          installedVersion = extractSemver(`${res.stdout}\n${res.stderr}`);
        }
        const latestVersion = latestMap.get(item.id) || undefined;
        const installed = Boolean(binPath);
        return {
          item,
          installed,
          binaryPath: binPath || undefined,
          installedVersion,
          latestVersion,
          updateAvailable: isNewerSemver(installedVersion, latestVersion),
          authConfigured: installed && localAuthChecks[item.id] ? localAuthChecks[item.id]() : undefined,
        };
      })
    );

    return {
      targetId: 'local',
      label: `本机 (${os.hostname()})`,
      os: process.platform,
      arch: process.arch,
      scannedAt,
      tools,
    };
  }

  async scanRemoteHost(host: HostConfig, checkUpdates = false): Promise<MachineToolScanResult> {
    const scannedAt = new Date().toISOString();
    const ssh = discoverBinaries().ssh;
    if (!ssh) {
      return {
        targetId: host.id,
        label: host.label,
        os: 'linux',
        arch: 'unknown',
        scannedAt,
        tools: [],
        error: '未找到本机 ssh 可执行文件',
      };
    }

    const latestMap = new Map<string, string | null>();
    const latestPromise = checkUpdates
      ? Promise.all(
          AGENT_HARNESS_CATALOG.map(async (item) => {
            latestMap.set(item.id, await this.fetchLatestVersion(item));
          })
        )
      : Promise.resolve();

    const probeLines = [
      'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
      'printf "META\\t%s\\t%s\\n" "$(uname -s | tr A-Z a-z)" "$(uname -m)"',
    ];
    for (const item of AGENT_HARNESS_CATALOG) {
      const vFlag = item.id === 'tmux' ? '-V' : item.id === 'mutagen' || item.id === 'rex' ? 'version' : '--version';
      const authCheck =
        item.id === 'claude'
          ? '([ -s "$HOME/.claude/.credentials.json" ] || [ -s "$HOME/.claude/credentials.json" ] || [ -n "$ANTHROPIC_API_KEY" ] || [ -n "$ANTHROPIC_AUTH_TOKEN" ] || grep -qE "ANTHROPIC_(API_KEY|AUTH_TOKEN)|oauthAccount" "$HOME/.claude/settings.json" "$HOME/.claude.json" 2>/dev/null) && echo 1 || echo 0'
          : item.id === 'codex'
            ? '([ -s "$HOME/.codex/auth.json" ] || [ -n "$OPENAI_API_KEY" ]) && echo 1 || echo 0'
            : item.id === 'gemini'
              ? '([ -s "$HOME/.gemini/oauth_creds.json" ] || [ -s "$HOME/.gemini/google_accounts.json" ] || [ -n "$GEMINI_API_KEY" ]) && echo 1 || echo 0'
              : item.id === 'opencode'
                ? '([ -s "$HOME/.local/share/opencode/auth.json" ] || [ -s "$HOME/.config/opencode/auth.json" ]) && echo 1 || echo 0'
                : item.id === 'gh'
                  ? '[ -s "$HOME/.config/gh/hosts.yml" ] && echo 1 || echo 0'
                  : 'echo ""';
      probeLines.push(
        `p=$(command -v ${item.binary} 2>/dev/null || true); v=""; a=""; if [ -n "$p" ]; then v=$("$p" ${vFlag} 2>&1 | head -n 2 | tr "\\n" " "); a=$(${authCheck}); fi; printf "TOOL\\t${item.id}\\t%s\\t%s\\t%s\\n" "$p" "$v" "$a"`
      );
    }

    const [sshRes] = await Promise.all([
      execBin(ssh, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host.sshHost, `bash -lc '${probeLines.join('; ').replace(/'/g, `'\\''`)}'`], {
        timeoutMs: 25000,
      }),
      latestPromise,
    ]);

    if (sshRes.code !== 0) {
      return {
        targetId: host.id,
        label: host.label,
        os: 'linux',
        arch: 'unknown',
        scannedAt,
        tools: [],
        error: (sshRes.stderr || sshRes.stdout || `SSH exit ${sshRes.code}`).trim(),
      };
    }

    let remoteOs = 'linux';
    let remoteArch = 'unknown';
    const foundMap = new Map<string, { path: string; rawVer: string; auth: string }>();

    for (const line of sshRes.stdout.split(/\r?\n/)) {
      const parts = line.split('\t');
      if (parts[0] === 'META') {
        remoteOs = parts[1] || 'linux';
        remoteArch = parts[2] || 'unknown';
      } else if (parts[0] === 'TOOL' && parts[1]) {
        foundMap.set(parts[1], {
          path: parts[2] || '',
          rawVer: parts[3] || '',
          auth: parts[4] || '',
        });
      }
    }

    const tools: ScannedToolStatus[] = AGENT_HARNESS_CATALOG.map((item) => {
      const hit = foundMap.get(item.id);
      const installed = Boolean(hit?.path);
      const installedVersion = hit?.rawVer ? extractSemver(hit.rawVer) : undefined;
      const latestVersion = latestMap.get(item.id) || undefined;
      return {
        item,
        installed,
        binaryPath: hit?.path || undefined,
        installedVersion,
        latestVersion,
        updateAvailable: isNewerSemver(installedVersion, latestVersion),
        authConfigured: installed ? (hit?.auth === '1' ? true : hit?.auth === '0' ? false : undefined) : undefined,
      };
    });

    return {
      targetId: host.id,
      label: host.label,
      os: remoteOs,
      arch: remoteArch,
      scannedAt,
      tools,
    };
  }

  async installOrUpgrade(
    target: 'local' | HostConfig,
    toolId: string,
    action: 'install' | 'upgrade'
  ): Promise<{ command: string; code: number | null; stdout: string; stderr: string }> {
    const item = AGENT_HARNESS_CATALOG.find((c) => c.id === toolId);
    if (!item) throw new Error(`未知工具: ${toolId}`);

    if (target === 'local') {
      const platformKey = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux';
      const cmd = action === 'upgrade' ? item.upgradeCommands[platformKey] : item.installCommands[platformKey];
      const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/bash';
      const args = process.platform === 'win32' ? ['-NoProfile', '-Command', cmd] : ['-lc', cmd];
      const res = await execBin(shell, args, { timeoutMs: 180000 });
      return { command: cmd, ...res };
    }

    const ssh = discoverBinaries().ssh;
    if (!ssh) throw new Error('未找到本机 ssh 可执行文件');
    const cmd = action === 'upgrade' ? item.upgradeCommands.linux : item.installCommands.linux;
    const res = await execBin(
      ssh,
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', target.sshHost, `bash -lc '${cmd.replace(/'/g, `'\\''`)}'`],
      { timeoutMs: 180000 }
    );
    return { command: cmd, ...res };
  }
}
