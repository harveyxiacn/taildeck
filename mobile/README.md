# TailDeck Universal Android Mobile Client (Capacitor APK)

TailDeck 移动端使用 **Capacitor 7** 将 `web/` 打包为**完全开放、零硬编码的通用 Android APK**。每个用户都使用同一份 APK，连接到**自己部署的 TailDeck Hub VPS 与域名**（或直接连自己局域网 / Tailscale 内的 TailDeck 工作站）：

- **完全自托管**：APK 内不包含任何写死的服务器地址、域名或账号，支持保存与一键切换多个个人/工作服务器配置档。
- **手机免开 Tailscale**：手机走 443 端口 HTTPS/WSS 连接你自己的 Hub 域名（不抢占 Android VPN 槽位，可与代理软件共存），后端由你的 VPS 通过你自己的 Tailscale 局域网（或手动添加的 WireGuard / 内网 / 公网 SSH 主机）连接所有在线机器。
- **统一纳管工作站与在线服务器**：
  - 在线 **TailDeck 工作站**（Mac / Windows / Linux）：完整项目、多 Agent 对话、审批、Hunk Diff、Checkpoint 与终端。
  - 任意在线 **Linux / VPS 机器**：即使家里电脑关机，依然可直连交互式 `Bash` / `tmux` / `Rex` / `Claude CLI` / `Codex CLI` 终端与系统巡检。
- **移动端专属优化**：终端触控快捷键栏（`CTRL` / `ESC` / `TAB` / `^C` / `^D` / `^B` / 方向键 / 粘贴）、刘海屏与底部手势栏安全区适配、Android 返回键导航。

## 1. 在你自己的 VPS 上部署 TailDeck Hub

```bash
# 在你自己的 Linux VPS（已加入你自己的 Tailscale 网络）上运行：
./scripts/install-hub.sh --domain https://taildeck.yourdomain.com --port 4395
```

使用 **Cloudflare Tunnel**（免开端口）、**Caddy** 或 **Nginx** 将你的域名反代到 `http://127.0.0.1:4395`（支持 WebSocket），然后生成一次性配对码：

```bash
taildeck-hub pair
```

会输出类似：
```text
Hub URL  : https://taildeck.yourdomain.com
Code     : TD-XXXX-XXXX
Pair URI : taildeck://pair?hub=https%3A%2F%2Ftaildeck.yourdomain.com&code=TD-XXXX-XXXX
```

在手机 App 中直接粘贴 `Pair URI`（或手动填域名 + 配对码），即可完成配对并签发独立设备令牌（随时可在 App 内吊销）。

## 2. 将本地电脑接入你的 Hub

在本地电脑的 TailDeck 界面点击右上角 **「VPS 与设置」→「主机 / 根目录 / 移动端」→「自建 TailDeck Hub 远程网关」**，填入你自己的 Hub 域名与 Admin Secret 并保存，本地 TailDeck 会自动每 30 秒向你的 Hub 上报在线状态与令牌。

## 3. 本机编译通用 Android APK

前置要求：Node.js 22.13+、JDK 21、Android SDK (`platforms;android-35`、`build-tools;35.0.0`)。

```bash
cd mobile
npm install
npm run build:apk
```

产出路径：
- 签名正式版通用 APK：`mobile/dist/TailDeck-v0.2.2-release.apk`
- 调试版 APK：`mobile/dist/TailDeck-v0.2.2-debug.apk`
