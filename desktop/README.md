# TailDeck 原生桌面端（Rust + Tauri v2）

TailDeck 桌面端基于 **Rust + Tauri v2** 构建，提供：
- 启动自动检测并拉起本地控制面（已运行时自动复用）
- 读取本地配置自动带 Token 登录，打开即进工作台
- 系统托盘 / macOS 菜单栏图标常驻（点击关闭按钮自动隐藏到托盘，不中断 Mutagen 同步、远端 Claude/Codex 任务与 Tailscale 手机直连）
- 托盘一键复制 Tailscale 手机直连链接、一键在默认浏览器打开

## 在任意平台构建原生安装包

前置要求：Node.js 22.13+、Rust 工具链（`rustup`）。

```bash
# 1. 先构建 shared / web / server
cd ..
npm install
npm run build

# 2. 进入 desktop 构建原生安装包
cd desktop
npm install
npm run build
```

各平台默认产出物位置（`desktop/src-tauri/target/release/bundle/`）：
- **macOS**：`macos/TailDeck.app` 与 `dmg/TailDeck_*.dmg`
- **Windows**：`msi/TailDeck_*.msi` 与 `nsis/TailDeck_*-setup.exe`
- **Ubuntu / Debian**：`deb/taildeck_*.deb` 与 `appimage/taildeck_*.AppImage`
- **CachyOS / Arch Linux**：`appimage/` 或仓库 `packaging/arch/PKGBUILD`（`makepkg -si`）
