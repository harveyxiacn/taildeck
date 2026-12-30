# TailDeck 实测问题记录与修复清单（2026-12-30）

- **测试时间**：2026-12-30 17:28–18:20 (+08:00)
- **测试环境**：
  - 本机：`harveys-mac-pro`（macOS / Darwin），TailDeck `v0.2.0` 运行于 `http://127.0.0.1:4390`
  - 远端目标主机：`oracle-phoenix`（alias: `phoenix`，hostname: `instance-20261007-1516`，Ubuntu 26.04 LTS aarch64，SSH 用户 `harvey` uid=1002 无 sudo，`$HOME=/home/cc-game`）
  - 远端 CLI：`claude 2.1.358`（`claude-opus-5-6`）、`codex-cli 0.180.0`、`rex 1.0.1`
  - 测试项目：`/Users/macos/Projects/Job application`（含空格路径，7,600 目录 / 13,262 文件 / 720 MB 同步体量，内含 `.gitignore` 私有数据与 SQLite WAL 数据库）
- **总体测试结论**：
  - **可正常工作部分**：Web UI（HTTP 200）、主机巡检 `/api/hosts/metrics`、运维命令 `/api/hosts/:id/ops`、含空格目录的 Git Status/Checkpoint、Mutagen 双向同步与 `flush` 回传（13,272 文件零冲突）。远端 Phoenix 本体 `claude 2.1.358` 与 `codex-cli 0.180.0` 自身均正常可用。
  - **核心阻断结论**：**当前无法通过 TailDeck `/api/threads/:id/send` 正常执行任何 Phoenix 远端 Claude Code 或 Codex 任务**（被 P0-1 100% 阻断），且 Codex 多轮对话在第二轮必崩（P0-2），此外存在大项目首次同步超时（P1-1）及 `mutagen` ↔ `git-native` 切换数据丢失隐患（P0-3）。

---

## P0（阻断 / 高危，必须立即修复）

### [P0-1] 远端 WAL 日志路径硬编码 `$HOME/.local/state/taildeck/runs`，在非 sudo 远端机导致全部 Claude Code 与 Codex 任务 `mkdir: Permission denied`

- **复现步骤**：
  1. 在 TailDeck 中针对 `projectId: job-application-c743ac7705`、`hostId: oracle-phoenix` 创建三个会话：`th_1d0f5ec7102c4085`（Claude `acceptEdits`）、`th_f6da908dbc3147cc`（Codex `default`）、`th_55328cac68e64172`（Codex `acceptEdits`）。
  2. 调用 `POST /api/threads/:id/send` 发送只读命令。
- **实测报错**：全部 3 个会话在启动 `claude`/`codex` 前即立刻失败：
  ```text
  远端进程退出码 1
  mkdir: Permission denied（如因断网/休眠中断，可点击工具栏「断线续传」拉回远端 WAL 日志）
  ```
- **根因定位**：
  - 代码位置：`server/src/agents/dispatcher.ts:482`（定义 `remoteLogPath`）、`:645`、`:651`、`:672`（`mkdir -p "$HOME/.local/state/taildeck/runs" && ...`）以及 `:305-320`（`reattachRemoteRun`）。
  - 远端现状：`oracle-phoenix` 上 `/home/cc-game/.local/state` 目录属主为 `root:root`（权限 `drwxr-xr-x`），而 `harvey` 是无 sudo 的隔离开发用户（`uid=1002`），无权在其下创建 `taildeck/runs`；而 `harvey` 对 `$HOME`（`/home/cc-game`）、`$HOME/dev-tmp` 与 `/tmp` 均有完整写权限。
  - 叠加问题：报错信息未打印失败的具体路径，排查成本高。
- **修复建议**：
  1. 在远端命令前自动探测可写 WAL 目录并按优先级回退，例如：
     `for d in "${XDG_STATE_HOME:-$HOME/.local/state}/taildeck/runs" "$HOME/.taildeck/runs" "$HOME/dev-tmp/.taildeck-runs" "/tmp/taildeck-runs-$(id -u)"; do mkdir -p "$d" 2>/dev/null && [ -w "$d" ] && WAL_DIR="$d" && break; done`
  2. 或允许在 `HostConfig` 中配置 `remoteStateRoot`（默认自动回退），并在 `remote_runs` 表持久化实际解析后的绝对路径供 `reattachRemoteRun` 续传。
  3. 失败时明确输出具体失败的目录路径与权限诊断信息。
  4. *（Phoenix 宿主机侧可选配合：`sudo chown -R harvey:harvey /home/cc-game/.local/state`，但 TailDeck 代码层仍必须具备无权回退能力以适配任意无 sudo VPS。）*

---

### [P0-2] Codex 多轮续聊（`resume`）错误拼接 `-s workspace-write` 参数，导致第 2 轮起 100% 崩溃（exit code 2）

- **复现步骤**：
  1. 使用 `dispatcher.ts:670` 在 `resumeId` 非空时生成的精确命令在 `oracle-phoenix` 执行：
     ```bash
     codex exec resume 01a2c66b-63b5-7c80-ae49-e8434fe25d2c --json --skip-git-repo-check -s workspace-write -c approval_policy="never" "ping" < /dev/null
     ```
- **实测报错**：
  ```text
  exit code 2
  error: unexpected argument '-s' found
    tip: to pass '-s' as a value, use '-- -s'
  Usage: codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]
  ```
- **根因定位**：
  - 代码位置：`server/src/agents/dispatcher.ts:655-673`（`buildCodexRemoteCommand`）。
  - `codex-cli 0.180.0` 的 `codex exec` 支持 `-s / --sandbox`，但子命令 `codex exec resume` **不支持 `-s` 参数**（已核实 `codex exec resume --help`）。当前代码将同一份 `flags` 数组同时用于首次 `codex exec` 和后续 `codex exec resume`，导致 `default` 和 `acceptEdits` 策略下所有多轮 Codex 对话从第 2 轮开始必然崩溃。
- **修复建议**：
  1. 在 `buildCodexRemoteCommand` 中将首次运行参数与 `resume` 参数分离：`resumeId` 存在时**不要**传入 `-s workspace-write`（仅保留 `codex exec resume` 支持的 `--json`、`--skip-git-repo-check`、`--approvals-reviewer auto-review` / `-c approval_policy="never"` / `--dangerously-bypass-approvals-and-sandbox` / `-i`）。
  2. 在 `server/src/taildeck.test.ts` 中补充 `buildCodexRemoteCommand` 的首轮与 `resume` 单元测试（覆盖 `default`、`acceptEdits`、`bypass` 三种策略）。

---

### [P0-3] `mutagen` 与 `git-native` 共用同一远端路径，切换模式触发 `rm -rf ${remoteDir}/*` 存在本地双向删文件高危风险

- **代码位置**：
  - `server/src/sync/gitNative.ts:20-31`（`rm -rf ${remoteDir}/* ${remoteDir}/.git`）
  - `server/src/sync/mutagen.ts:199`（`buildRemoteDevPath(host.remoteDevRoot, workstationId, dirSlug)`）
  - `server/src/agents/dispatcher.ts:487-524`
- **根因与风险**：
  - 两种同步模式计算出**完全相同**的 `remoteDir`（`~/dev-tmp/<workstationId>/<projectSlug>`）。
  - 若项目已存在运行中的 `two-way-safe` Mutagen 同步会话，用户在某轮消息选择 `syncMode: "git-native"` 或手动点击 `POST /api/syncs/git-native/push` 时，`gitNative.pushSnapshot` 会直接在未暂停/终止 Mutagen 的情况下执行 `rm -rf ${remoteDir}/*`，Mutagen 监测到远端文件被大规模删除后可能产生冲突甚至把删除同步回本地主仓！
  - 此外，`git-native` 仅推送 `git archive HEAD` + `git diff HEAD`，会静默丢失所有 `.gitignore` 忽略的文件（例如本测试项目中关键的 `hk-job-search/private/`）及嵌套子 Git 仓库。
- **修复建议**：
  1. 为 `git-native` 使用隔离的远端目录前缀（例如 `~/dev-tmp-git/<workstationId>/<dirSlug>` 或 `<dirSlug>--git`），彻底杜绝与 Mutagen 目录碰撞。
  2. 在 `gitNative.pushSnapshot` 前显式检测同一 `localPath + hostId` 是否存在活跃 Mutagen 会话，如有则拒绝或提示先暂停/停止。
  3. UI 切换到 `git-native` 时增加提示：不包含 `.gitignore` 忽略文件与未跟踪大文件。

---

## P1（严重影响可用性、稳定性与安全边界）

### [P1-1] Mutagen 首次同步硬编码 30s `flushSync` 超时导致大项目首轮发消息必败，且未解析 Mutagen 同步进度

- **复现步骤**：
  1. 对 `/Users/macos/Projects/Job application`（720 MB / 13,262 文件）首次发消息，TailDeck 自动调用 `mutagen.startSync()` → `flushSync()`。
- **实测结果**：
  - 30 秒后 `flushSync` 抛出 `同步前置步骤失败：Mutagen flush 失败: Command timed out after 30000ms`，此时 Mutagen 实际已稳定同步到 24%（172 MB / 720 MB），并在后台继续花了约 4 分钟全部同步完成。
  - `GET /api/syncs` 全程仅返回 `"status": "Staging files on beta", "alphaFiles": 13262, "betaFiles": 0`，丢失了 Mutagen 原生输出的 `Staging progress: 2970/13262 - 172 MB/720 MB - 24%` 和 `Current file: ...`。
- **代码位置**：
  - `server/src/sync/mutagen.ts:31-145`（`parseMutagenListOutput` 未解析 `Staging progress:` 与 `Current file:`）
  - `server/src/sync/mutagen.ts:253, 261-269`（`flushSync` 硬编码 `timeoutMs: 30000`）
- **修复建议**：
  1. 在 `parseMutagenListOutput` 中解析 `Staging progress`（进度百分比、已传/总字节、文件数）与 `Current file`，透传到 `SyncSessionInfo` 与前端进度条。
  2. 区分「首次全量建链同步」与「增量 flush」：首次同步采用轮询状态至 `Watching for changes`（或更长可配置超时如 10 分钟 + 支持用户中途取消），并实时通过 WebSocket 推送 `Staging progress` 给前端，而不是 30 秒后粗暴报错中止。

---

### [P1-2] Mutagen 缺少项目级 `.taildeckignore` / 自定义忽略规则，且双向同步活 SQLite WAL/SHM 文件有损坏风险

- **代码位置**：`server/src/sync/mutagen.ts:6-26`（硬编码 `DEFAULT_IGNORES`）
- **实测现象**：
  - `Job application` 含 `hk-job-search/private/20261212_Portfolio/projects`（归档大目录）以及多个活跃 SQLite 数据库（`jobs.sqlite`、`company-research.sqlite-wal`、`salary-research.sqlite-shm` 等），导致首次同步被迫传输 720 MB / 13,262 文件，且若本机与远端同时访问 SQLite，双向同步 `-wal`/`-shm` 极易损坏数据库。
- **修复建议**：
  1. 支持读取项目根目录下的 `.taildeckignore`（逐行拼接 `--ignore` 传给 `mutagen sync create`），并在项目设置中支持自定义忽略规则。
  2. 默认忽略或提醒用户忽略 `*.sqlite-wal`、`*.sqlite-shm`、`*.db-wal`、`*.db-shm`（以及可选忽略构建产物/大压缩包）。

---

### [P1-3] Claude Code 在默认 `acceptEdits` 策略下非交互模式静默拒绝 `Bash` / `WebSearch`，且 UI 未显式呈现 `permission_denials`

- **复现步骤**：
  1. 使用 TailDeck 针对 dev 主机的默认策略 `acceptEdits`（`server.ts:552`）向 Phoenix Claude Code（`claude -p --output-format stream-json --permission-mode acceptEdits`）发送需检索网页与运行本地 Python/CLI 校验的任务。
- **实测现象**：
  - 远端 `claude-opus-5-6` 执行结果中 `tool_calls.refused` 达 **17 次**（11 次只读含 `WebSearch` 与 `claude --version`，6 次 Bash 含 `python3` 校验脚本），任务虽退出码 0，但外部公司背调与版本校验全部被静默拒绝。
  - `dispatcher.ts:1049-1054` 仅把 `permissionDenials` 塞进 `meta`，未在 `result` 摘要文案中醒目提示拒绝数量与工具名，用户极易误以为执行完整成功。
- **修复建议**：
  1. 在 `handleClaudeLine` 处理 `type === 'result'` 时，若 `Array.isArray(evt.permission_denials) && evt.permission_denials.length > 0`，在系统消息正文显式列出被拒绝的工具/命令数量与摘要，并提供一键切换至 `host-approve`（交互审批）或 `bypass`（仅限隔离 dev VPS）重试的引导。
  2. 明确在 UI 权限选择器中说明：`acceptEdits` 在非交互 `-p` 模式下仅自动放行文件编辑，会直接拒绝未预授权的 `Bash` 与 `WebSearch`；若需运行命令并审批，请选 `host-approve`。

---

### [P1-4] `assessToolRisk` 只读 Shell 正则可被命令拼接绕过，且 `workspaceRoot` 越界检查未传参处于失效状态

- **代码位置**：
  - `server/src/agents/riskPolicy.ts:44-52`（`workspaceRoot` 越界检测）与 `:67-70`（只读 Shell 降级 `low`）
  - `server/src/agents/dispatcher.ts:778-785`（调用 `assessToolRisk` 未传 `workspaceRoot`）
- **根因**：
  1. `riskPolicy.ts:67` 使用 `/^\s*(ls|pwd|cat|head|tail|git\s+(status|diff|log|branch)|rg|grep|find|wc)\b/.test(command)` 将命令降级为 `low` 并自动放行，但未排除 `;`、`&&`、`||`、`|`、`>`、`>>`、`<`、`` ` ``、`$(`、换行符等 Shell 控制符。例如 `ls && echo hacked > app.ts` 或 `cat foo | python3 evil.py` 不会命中 `CRITICAL/HIGH` 列表，却会命中 `^\s*ls\b` 被误判为 `low` 风险自动放行。
  2. `dispatcher.ts:778` 调用 `assessToolRisk` 时未传入 `workspaceRoot`（且 `riskPolicy.ts:47` 跳过了 `~` 开头路径），导致路径逃逸防护完全不会生效。
- **修复建议**：
  1. 仅当命令**不包含**任何 Shell 元字符/管道/重定向/命令替换/多行命令（`/[;&|`$<>()\r\n]/`）且符合只读命令白名单时，才允许降级为 `low`。
  2. 在 `dispatcher.ts` 中解析并传入实际工作区绝对路径作为 `workspaceRoot`（或在远端 `init` 事件获取 `evt.cwd` 后缓存到 `execEntry` 中再传入 `assessToolRisk`）。

---

## P2（体验、准确度与运维细节优化）

### [P2-1] 工具扫描器对未安装的工具误报 `authConfigured: true`

- **实测现象**：`GET /api/tools/scan?target=oracle-phoenix` 返回：
  - `gemini`: `installed: false, authConfigured: true`
  - `opencode`: `installed: false, authConfigured: true`
- **代码位置**：`server/src/agents/catalog.ts:390-415`（`scanLocal`）、`:456-515`（`scanRemoteHost`）。
- **根因**：仅检查 `[ -d "$HOME/.gemini" ]` 或 `[ -d "$HOME/.config/opencode" ]` 目录是否存在，不判断工具是否已安装，也不判断目录内是否存在实际认证凭据文件。
- **修复建议**：当 `installed === false` 时不报告 `authConfigured: true`（或改用实际凭据文件探测，如 `.claude/.credentials.json`、`.codex/auth.json`、`gh auth status`）。

---

### [P2-2] 执行前 Checkpoint 创建过早，前置同步/权限失败会向本地 Git 写入孤儿 `refs/taildeck/checkpoints/*`

- **实测现象**：本次 4 次在前置阶段就失败的请求（1 次 Mutagen 30s 超时 + 3 次 `mkdir: Permission denied`），仍在本地 `Job application` 仓库留下了 4 个 `refs/taildeck/checkpoints/*` 引用与数据库记录，尽管远端 Agent 从未启动。
- **代码位置**：`server/src/agents/dispatcher.ts:485-525`。
- **修复建议**：将 `maybeCreateCheckpoint` 延后至同步成功且远端预检通过后执行，或在 Agent 未实际启动就失败时清理本次新建的空转 Checkpoint（并支持定期裁剪旧 Checkpoint ref）。

---

### [P2-3] `/api/hosts/:id/ops` 硬编码 30s 超时不可配置 & `webDist` 路径在含空格目录可能存在 URL 编码隐患

- **代码位置**：
  - `server/src/hosts/ops.ts:154`（`runOpsCommand` 默认 `timeoutMs = 30000`，`server.ts:288` 路由未接受 `timeoutMs` 参数）
  - `server/src/server.ts:1218`（`new URL('../../web/dist', import.meta.url).pathname` 未用 `fileURLToPath`，若 TailDeck 本身安装于含空格路径会因 `%20` 找不到 `web/dist`）
- **修复建议**：
  1. `POST /api/hosts/:id/ops` 允许传入有上限保护的 `timeoutMs`（如最大 180000ms）。
  2. `server.ts:1218` 改用 `fileURLToPath(new URL('../../web/dist', import.meta.url))`。

---

### [P2-4] Phoenix 远端环境观测备注（非 TailDeck 代码 Bug，供运维参考）

1. Phoenix 的 `codex`（`0.180.0`）每次启动都会在 `stderr` 输出非致命报错：`MCP server unavailable server_name="cloudflare" reason="authentication required"`，可按需在 Phoenix 的 `~/.codex/config.toml` 登录或禁用 `cloudflare` MCP 减少日志噪音。
2. Phoenix 的 `harvey` 用户 `$HOME` 为 `/home/cc-game`，且 `/home/cc-game/.local/state` 当前属主为 `root:root`（内含 `pc-upgrade` 目录），这是触发 `[P0-1]` 的直接环境诱因。
3. Phoenix 当前 Python 3.14 环境未安装 `python-docx` / `reportlab` / `pymupdf`（如后续要在 Phoenix 直接导出 DOCX/PDF 申请包，需在 Phoenix 安装对应依赖或使用本机渲染）。

---

## 推荐修复顺序与验收标准

1. **先修 P0-1 + P0-2 + P0-3**（远端 WAL 回退路径、Codex `resume` 去掉 `-s`、`git-native` 目录隔离与 Mutagen 冲突保护），并补齐单元测试 `npm test`。
2. **再修 P1-1 + P1-2 + P1-3 + P1-4**（Mutagen 同步进度解析与长超时、`.taildeckignore`、Claude `permission_denials` 显式提醒、`riskPolicy` 防绕过与 `workspaceRoot` 透传）。
3. **最后修 P2-1 + P2-2 + P2-3**（扫描器 auth 精确度、Checkpoint 创建时机、`fileURLToPath` 与 Ops 超时参数）。
4. **实机回归验收**：
   - 重新 `npm run build` 并重启本机 `taildeck` 服务（4390 端口）。
   - 在不修改 Phoenix `/home/cc-game/.local/state` 权限的前提下，通过 TailDeck `POST /api/threads/:id/send` 对 `oracle-phoenix` 的 **Claude Code** 与 **Codex** 各跑通至少 **2 轮连续对话（含第 2 轮 `resume`）**，均返回 `exit code 0` 且成功读取/写回文件。


---

## 第二轮融合测试新发现问题与 v0.2.2 修复记录（2026-12-30 18:40–18:55）

在 `v0.2.1` 发布后，针对 `Job application` 工作流开展了第二轮深度融合测试（文件检索、项目记忆注入、`host-approve` 双向交互审批、Claude → Codex Mission Control 流水线、Mutagen 自动回传与用量/审计统计），新发现并当场修复了 3 个真实问题：

### [v0.2.2 · P0-4] `host-approve` 交互审批协议参数错误（`--permission-prompts host` 无法触发 `control_request`）

- **实测现象**：在 Phoenix 上使用 `permissionPolicy: "host-approve"` 调用 Claude Code（`2.1.358`）执行 `python3 hk-job-search/hk.py list | head -n 5` 时，`pendingApprovals` 与 `/api/audit` 全程为空，Claude 直接触发 `system/permission_denied` 自动拒绝，且提示文案自相矛盾（`当前非交互策略 host-approve ... 请切换至 host-approve`）。
- **根因**：Claude Code 双向 `stream-json` 交互审批需传 **`--permission-prompt-tool stdio`** 才会通过 stdout 发送 `control_request` (`subtype: "can_use_tool"`) 并等待 stdin `control_response`。
- **修复**：
  - `server/src/agents/dispatcher.ts`：远端（`buildClaudeRemoteCommand`）与本机（`executeLocalTurn`）均改为 `--permission-prompt-tool stdio`；
  - `formatPermissionDenialsSummary`：针对 `host-approve` 输出准确提示文案，不再自相矛盾。

### [v0.2.2 · P1-5] `@文件` 搜索（`GitEngine.listFiles`）漏掉嵌套 Git 子仓库与 `private/` 文本配置

- **实测现象**：在 `Job application` 项目中搜索 `hk.md` 返回 `[]`，搜索 `profile.json` 仅命中 `job-workbench/tests/fixtures/synthetic-profile.json`，漏掉核心工作流文件 `hk-job-search/.claude/commands/hk.md` 与 `hk-job-search/private/profile.json`。
- **根因**：`hk-job-search/` 为独立嵌套 Git 仓库，且 `private/` 在 `.gitignore` 中，顶层 `git ls-files` 不会进入子仓库或私有目录。
- **修复**：`server/src/git/gitEngine.ts` 的 `listFiles` 自动扫描一级嵌套 `.git` 子仓库并拼接前缀，且在带查询关键字时浅层索引 `private/` 目录下的非二进制文本/配置文件（排除 `*.sqlite*`、`*.pdf`、`*.docx` 等二进制文件）。

### [v0.2.2 · P1-6] 已有 Mutagen 会话无法感知 `.taildeckignore` 或 `DEFAULT_IGNORES` 变更

- **根因**：`MutagenManager.startSync` 复用已有会话时未记录或对比忽略列表指纹，导致升级后新加的 `*.sqlite-wal`、`*.sqlite-shm` 或项目 `.taildeckignore` 无法应用到旧会话。
- **修复**：`server/src/sync/mutagen.ts` 新增 `computeIgnoresHash` 并写入 Mutagen `--label ig=<hash>`，解析透传到 `SyncSessionInfo.ignoresHash`，并在 `POST /api/syncs/start` 支持 `forceRecreate: true` 无损重建同步会话（不删除远端文件）以应用最新忽略规则。
