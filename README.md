# TailDeck

跨平台本地主仓（**macOS / Windows / Ubuntu / CachyOS**）+ **Tailscale 点对点零中转** + 远端 VPS 真实执行 **Claude Code & Codex** 的统一 AI 开发工作台（支持 **Web UI + Rust/Tauri v2 原生桌面端**）。

## 核心特性

- **代码总仓与 GitHub 推送全在本地**：支持管理多个本地根目录（`~/Projects`、`E:\Project`、`/mnt/work`），内置新建项目 / 克隆仓库 / 导入已有目录（含原生系统文件夹选择器）、实时带行号 Hunk Diff、一键 AI 生成 Commit 信息、本地 Commit & Push 到 GitHub，远端 VPS 永不保存 GitHub 密钥。
- **守住远端 VPS 磁盘空间**：基于 **Mutagen** 按 `<workstation>/<project>` 隔离同步当前活跃项目纯源码至远端 `~/dev-tmp/`，面板实时显示各 VPS 磁盘剩余与临时目录占用，任务结束后一键停止同步并清理远端空间。
- **Lody 式 `@Agent` 跨机调度 + 逐字流式输出**：在任意本地项目输入框键入 `@` 自动补全远端 Agent（如 `@dev-claude`、`@dev-codex`、`@prod-claude`）、可选本机极速模式 `@local-claude` 与项目文件 `@src/...`；自动前置/后置 Flush 同步，支持 Claude 图形化工具审批弹窗、会话置顶/重命名/导出 Markdown 与 `⌘K` 全局命令面板。
- **跨平台原生终端（`xterm.js` + 纯 JS `ssh2`）**：零 `node-pty` / C++ 编译依赖，可在 macOS、Windows、Ubuntu、CachyOS 和手机浏览器里一键切入远端 Bash、**Rex** 持久会话、Claude TUI 或 Codex TUI。
- **并行 `git worktree` 隔离**：同一仓库一键建立隔离 Worktree 与独立 Mutagen 同步，让 Claude 与 Codex 同仓并行不冲突，完事在本地一键合并并清理双端缓存。
- **纯 Tailscale 多端直连 + Rust 桌面客户端**：仅监听 `127.0.0.1` 与本机 Tailscale IP（带访问 Token，绝不暴露公网）；提供基于 **Rust + Tauri v2** 的超轻原生桌面端（系统托盘常驻、关闭隐藏后台、免输 Token 自动登录），手机 / iPad 在 Tailscale 内网打开同一套 Web 界面即可远程审批与看 Diff。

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

## 文档与许可

- 架构设计：[ARCHITECTURE.md](./ARCHITECTURE.md)
- 桌面端打包：[desktop/README.md](./desktop/README.md)
- License：[MIT](./LICENSE)
