# TailDeck 跨平台架构与产品设计方案

## 1. 设计目标与核心理念

TailDeck 面向「**任意本地开发机（macOS / Windows / Ubuntu / CachyOS 等）作为代码主仓 + 远端 Linux VPS 真实执行 Claude Code / Codex + 纯 Tailscale 零第三方云中转**」场景，融合：
- **Lody 风格的多机 `@Agent` 调度、文件引用与可视化 Diff 审查**
- **Rex / tmux 的远端断连持久会话**
- **Mutagen 的跨平台亚秒级源码双向同步与 VPS 空间自动回收**
- **Tauri v2（Rust）超轻量原生桌面客户端 + 纯 Tailscale 移动端直连**

| 核心诉求 | TailDeck 架构解决方案 |
| :--- | :--- |
| **本地支持 macOS / Windows / Ubuntu / CachyOS** | 控制面采用纯 TypeScript + Node.js（`node:sqlite` + 纯 JS `ssh2`，零 C++ 编译依赖）；桌面端用 Rust + Tauri v2 产出四平台原生包。 |
| **代码总仓、大素材与 GitHub 提交全在本地** | 本地支持配置多个工作根目录（如 `~/Projects`、`E:\Project`、`/mnt/work`）；VPS 永不保存 GitHub 凭据，所有 `git commit / push` 在本地完成。 |
| **保护 VPS 有限硬盘空间** | VPS 仅维护按工作站名隔离的临时目录 `~/dev-tmp/<workstation>/<project>`，自动排除 `node_modules` / `.venv` / 构建产物与大素材，完事一键清理。 |
| **纯 Tailscale 零第三方中转** | 仅监听 `127.0.0.1` 与本机 Tailscale IP（`100.64.0.0/10`）并做 Token 鉴权，不依赖任何第三方云中转与账号系统。 |
| **Agent 真实在远端 VPS 执行** | 进程直接在目标 Linux VPS 启动（也可按需使用本机 `@local-claude`），运行环境完全真实；同时支持 Claude `--include-partial-messages` 逐字流式输出与交互审批。 |

---

## 2. 总体架构图

```text
┌─────────────────────────────────────────────────────────────────────────┐
│     任意本地开发机（macOS / Windows / Ubuntu / CachyOS）                 │
│     本地项目根目录：~/Projects | E:\Project | /mnt/data/projects        │
│                                                                         │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │   TailDeck Desktop (Rust + Tauri v2) / 浏览器 & Tailscale 手机端   │  │
│  │   左栏：项目主仓 + 同步 | 中栏：@Agent 流式/终端 | 右栏：Diff/文件  │  │
│  └───────────────────────────────▲───────────────────────────────────┘  │
│                                  │ HTTP + WebSocket                     │
│                                  │（127.0.0.1 + 本机 Tailscale IP）      │
│  ┌───────────────────────────────▼───────────────────────────────────┐  │
│  │      TailDeck Control Daemon（Node.js 22+ / TS / node:sqlite）     │  │
│  │  0. Platform Adapter           — 跨 OS 路径、二进制探测与只读检测    │  │
│  │  1. Project & Worktree Manager — 并发缓存索引、新建/克隆/Worktree   │  │
│  │  2. Sync Orchestrator          — Mutagen 3s 缓存、跨 OS 同步与清理  │  │
│  │  3. Agent Dispatcher           — Claude stream-json / Codex JSONL  │  │
│  │  4. Local Git & AI Helper      — 按需 Hunk Diff、AI Commit、本地跑  │  │
│  │  5. VPS Ops & ssh2 PTY         — 磁盘巡检、运维面板、纯 JS SSH PTY  │  │
│  └──────────┬───────────────────────────────┬────────────────────────┘  │
│             │ Mutagen over Tailscale SSH    │ SSH / stream-json / PTY   │
└─────────────┼───────────────────────────────┼───────────────────────────┘
              │                               │
              ▼                               ▼
┌──────────────────────────────┐  ┌──────────────────────────────────────┐
│ Dev VPS (`100.64.x.10`)      │  │ Prod VPS (`100.64.x.20`)             │
│ 用户: dev (无 sudo 隔离)     │  │ 用户: ubuntu                         │
│                              │  │                                      │
│ ~/dev-tmp/<machine>/<proj>   │  │ ~/dev-tmp/<machine>/<proj> (用完删)   │
│  ├── macbook/app-a           │  │  ├── claude / codex / rex            │
│  ├── win-pc/app-b            │  │  └── 线上生产服务（隔离保护）          │
│  └── linux-box/app-c         │  └──────────────────────────────────────┘
│  └── claude / codex / rex    │
└──────────────────────────────┘
```

---

## 3. 目录结构

```text
taildeck/
├── ARCHITECTURE.md
├── README.md
├── LICENSE
├── package.json                 # npm workspaces (shared / server / web)
├── shared/                      # 共享协议类型与 @Agent 解析
├── server/
│   └── src/
│       ├── platform/            # 跨 OS 环境、配置、OpenSSH 解析、原生目录选择
│       ├── hosts/               # VPS 磁盘/运维巡检、纯 JS ssh2 PTY、本地运行器
│       ├── sync/                # Mutagen 缓存编排器与远端目录安全清理
│       ├── agents/              # Claude 逐字流式 + 交互审批 & Codex JSONL 调度
│       ├── git/                 # 本地并发扫描、Hunk Diff、Worktree、AI Commit、文件树
│       ├── db/                  # node:sqlite 持久化、全文检索、Markdown 导出
│       └── service/             # launchd / systemd --user / Windows Task Scheduler
├── web/                         # React 19 + Vite (manualChunks 分包) + Tailwind + xterm.js
├── desktop/                     # Rust + Tauri v2 原生桌面壳（托盘常驻、免 Token 登录）
├── packaging/arch/PKGBUILD      # Arch / CachyOS 原生打包脚本
└── scripts/                     # macOS/Linux & Windows 一键安装脚本
```

---

## 4. 安全边界

- **最小权限隔离**：建议开发 VPS 使用无 `sudo` 普通账号运行 Agent；生产 VPS 节点在 UI 标注生产警示，默认开启审批模式。
- **凭据不跨机**：GitHub 凭据仅留本地开发机；远端 CLI 登录态留各自 VPS；TailDeck Web 仅监听回环与 Tailscale 内网接口，绝不暴露公网。
- **无锁定设计**：随时脱离 TailDeck 后，代码仍在本地，同步仍可用 Mutagen，远端会话仍在 Rex / SSH。
