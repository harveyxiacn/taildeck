# TailDeck

跨平台本地主仓（**macOS / Windows / Ubuntu / CachyOS**）+ **Tailscale 点对点零中转** + 远端 VPS 真实执行 **Claude Code & Codex** 的统一 AI 开发工作台（支持 **Web UI + Rust/Tauri v2 原生桌面端**）。

## 核心特性（v0.2.2）

- **代码总仓与 GitHub 推送全在本地**：支持管理多个本地根目录（`~/Projects`、`E:\Project`、`/mnt/work`），内置新建项目 / 克隆仓库 / 导入已有目录（含原生系统文件夹选择器）、实时带行号 Hunk Diff、一键 AI 生成 Commit 信息、本地 Commit & Push 到 GitHub，远端 VPS 永不保存 GitHub 密钥。
- **Agent & Harness 扫描 / 安装 / 升级中心**：一键扫描本机及每台 Tailscale VPS 上已安装的 14 款主流 AI 编码 Agent 与终端 Harness（`Claude Code`、`Codex`、`Gemini CLI`、`OpenCode`、`Aider`、`Goose`、`Cline`、`Amp`、`Rex`、`Mutagen`、`tmux`、`Zellij`、`gh`、`Tailscale`），在线检测 npm / GitHub 最新版本并支持一键安装与升级。
- **用户完全自定义 Agent 角色**：自由定义角色名称、`@slug` 代号、绑定主机（本机或任意 VPS）、引擎、权限策略、主题色与系统提示词（内置 `@architect`、`@coder`、`@reviewer`、`@fast` 模板且可随意增删改），在聊天框用 `@<slug>` 直接召唤或编排进多 Agent 流水线。
- **多 Agent 接力流水线 (Mission Control) & Project Memory 决策账本**：用自定义角色一键编排「架构 → 开发 → 审查」或「开发 → 异构审查 → 修复」串行流水线；将架构决策、硬性约束、避坑经验与常用命令存入本地 SQLite + `.taildeck-memory.md`，支持本机 AI 一键提炼并自动注入后续对话。
- **零污染 Checkpoint 时间轴快照**：每轮 Agent 执行前自动通过隐藏 Git ref（`refs/taildeck/checkpoints/*`）备份工作区（含未追踪文件、不污染 Commit 历史），随时一键无损回滚或 Fork 到隔离 `git worktree` 平行探索。
- **零信任分级风险审批 + 审计日志 + 远端 WAL 断线续传 + 用量观测**：自动评估工具调用风险（`low` / `medium` / `high` / `critical`），低风险只读调用可自动放行并记入审计日志，高危/生产操作弹窗展示风险原因与回滚提示；远端流式输出同步落盘 WAL 日志，断网或电脑休眠后可一键续传；完整记录各主机/引擎/项目的 Token、费用与平均耗时。
- **双通道同步（Mutagen + Git-native）+ 截图直传 + SSH 端口转发预览**：支持实时增量 **Mutagen** 与轻量零守护进程 **Git-native** 补丁双同步模式，守住 VPS 空间；输入框支持 `⌘V` 粘贴或拖拽截图自动传至远端 VPS 供 Claude/Codex 视觉分析；自动识别远端监听端口并一键建立 `ssh -N -L` 本地预览隧道。
- **多风格主题工作室（13 套主题 + 精细调校）**：内置 **拟物化**（拉丝铝浅色 / 黑曜皮革暗色）、**扁平化**（瑞士极简白 / 赛博高对比暗）、**iOS / macOS**（Liquid Glass 亮白 / 午夜毛玻璃）、**Android Material You**（莫奈暖陶浅色 / 鼠尾草绿深色）及 **大厂开发者软件**（Linear 极夜 / GitHub Primer 浅色 / VS Code 东京之夜 / Notion 暖纸白）共 13 套主题，支持 9 组强调色覆盖、圆角风格切换与 xterm.js 终端热更新配色（多端配置同步持久化）。
- **跨平台原生终端（`xterm.js` + 纯 JS `ssh2`）& Rust/Tauri v2 桌面端**：零 `node-pty` / C++ 编译依赖，仅监听 `127.0.0.1` 与 Tailscale 内网 IP（绝不暴露公网），提供超轻系统托盘桌面端，手机 / iPad 在 Tailscale 内网亦可随时审批与查 Diff。

## 快速开始

### 1. 环境准备
- 本地开发机：Node.js `>= 22.13`（推荐 `v24` / `v26`）、Git、OpenSSH、Tailscale、Mutagen
- 远端 Linux VPS：已加入同一 Tailscale 网络、本机 `~/.ssh/config` 配通免密登录、远端已安装 `claude` 和/或 `codex`（可选安装 Rex 服务端）

### 2. 安装与启动

```bash
# macOS / Ubuntu / CachyOS
./scripts/install-unix.sh
taildeck start

# Windows (PowerShell)
.\scripts\install-windows.ps1
taildeck start
```

启动后在右上角 **「VPS 与设置」** 中添加或编辑你的 Tailscale VPS SSH 主机别名即可使用（配置保存在 `~/.config/taildeck/config.json` 或 Windows `%APPDATA%\taildeck\config.json`）。

### 3. 注册系统开机自启

```bash
taildeck service install    # macOS launchd / Linux systemd --user / Windows Task Scheduler
taildeck service status
taildeck service uninstall
```

### 4. 构建 Rust + Tauri v2 原生桌面安装包

见 [desktop/README.md](./desktop/README.md)（支持 macOS `.app`/`.dmg`、Windows `.msi`/`.exe`、Ubuntu `.deb`/`.AppImage`、Arch/CachyOS `PKGBUILD`）。

### 5. 自建 TailDeck Hub 与通用 Android APK（出门在外免开手机 Tailscale）

每个用户都可以在自己的任意 Linux VPS 上部署开源的 `taildeck-hub` 并绑定自己的域名（支持 Cloudflare Tunnel / Caddy / Nginx），让手机直接安装同一份**零硬编码通用 Android APK** 访问自己 Tailscale 局域网（或自定义 SSH/WireGuard 主机）里的所有在线工作站与服务器：

```bash
# 在你自己的 VPS 上一键安装 Hub：
./scripts/install-hub.sh --domain https://taildeck.yourdomain.com --port 4395

# 生成 10 分钟有效的一次性手机配对码 / 配对串：
taildeck-hub pair
```

完整部署与本地编译 APK 指南见 [mobile/README.md](./mobile/README.md)。

## 文档与许可

- 架构设计：[ARCHITECTURE.md](./ARCHITECTURE.md)
- 桌面端打包：[desktop/README.md](./desktop/README.md)
- 自建 Hub 与通用 Android APK：[mobile/README.md](./mobile/README.md)
- License：[MIT](./LICENSE)
