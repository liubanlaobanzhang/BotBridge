# gemini-wechat 安全复审修复报告（2026-12-25）

- 修复依据：`GEMINI_SECURITY_REAUDIT_FIX_PROMPT.md`、`SECURITY_REAUDIT_REPORT_2026-12-25.md`
- 线上验证环境：`qwenpaw`（Debian 12 x86_64，`agy 1.6.4`，Node.js v22.23.4）
- 原则：不覆盖线上 `settings.json`、`data/`、`prompts/persona.md`、`prompts/workbench-system.md`；不重启 `supervisord` 的 `app`；不打印任何密钥或真实聊天正文；所有验证均使用合成 canary 与临时目录。

---

## 1. R-01 ～ R-09（及 F-01 ～ F-09）修复状态表

| 编号 | 对应基线 | 状态 | 关键修改与验证证据 |
| --- | --- | --- | --- |
| **R-01** | F-01 / F-02 | **已修复** | 彻底停止 `rw bind` 宿主共享 `~/.gemini` 与 `~/.config/antigravity`；新增 `sandboxes/`（`0710 root:node`）独立布局、`ensurePrivateAgyHomeDir` 与 `syncReadOnlyAgyAuthDir`（仅复制 9 个最小 OAuth/状态文件 `0440` + 空只读 `mcp_config.json` / `plugins` / `node_modules`，绝不复制 `brain/`、`conversations/`、`config.json`）；`buildAgySpawnCommand` 在 root 下通过 `setpriv --reuid=1000 --regid=1000 --clear-groups` 降权运行，`isolateProcess=true` 不支持 `unshare` 时 fail-closed 抛错；宿主机预先 `resolveHostAgyBinary` 解析 `agy.real` 避免 uid 1000 遍历 `0700 /root/.local/bin`；全部挂载使用 `mount -n`；新增 `validateToolCallPaths` 对读/写/列目录/搜索工具做宿主侧 fail-closed 路径校验（在 `AgyHotSession`、`runOneShotPrompt`、`runWorkbenchPrompt` 强制生效）。**实测**：Probe 1 以 `setpriv reuid=1000` 运行，Turn 1/Turn 2 `--conversation` 续聊均成功，私有 HOME 含 `brain/<cid>`，宿主 `/root/.gemini` 未生成该会话。 |
| **R-02** | F-08 | **部分修复（受 `agy 1.6.4` 能力限制）** | 代码默认已改为 fail-closed（`enforceStrictToolAllowlist !== false`）；聊天模式始终注入 inline `--settings` `permissions.deny`（显式拒绝全部 47 个非白名单内置工具）。**实测能力边界**：`agy 1.6.4` 无论传 `--sandbox`、`--settings {"permissions":{"deny":["*"]}}` 还是自定义 `--agent` YAML，在 `init.tools` 中仍固定广播 60 个内置工具名（其中 47 个不在聊天白名单中）；但 `permissions.deny` + headless 模式下 `run_command` 会在内部被拦截不执行。因此线上 `settings.json` 显式写入 `enforceStrictToolAllowlist: false` 以保持正常聊天可用，而默认缺字段配置在 Probe 2 中已实测于 prompt 送入前拒绝启动（`DisallowedToolsExposedError`，`disallowedCount=47`）。 |
| **R-03** | F-08 | **已修复** | 移除 `runOneShotPrompt` 中 `jsonSchema` 走 `execAgy`（`--output-format json`）的旁路；所有携带不可信内容的调用（含 `jsonSchema` 判定）统一走受审计 `stream-json` 路径，且 `jsonSchema` 强制 `forbidAllTools: true`；`execAgy` 新增参数护栏，拒绝 `-p` / `--print` / `--prompt` / `--json-schema`。**实测**：Probe 3 经 `stream-json` + `--json-schema` 返回 `{"ok": true}` / `SUCCESS`。 |
| **R-04** | F-08 | **已修复** | `workbenchSandbox.ts` 的 `unshare` 新增 `--kill-child=SIGKILL`、`setpriv --reuid=1000` 与 `mount -n`；`jailSetupScript` 改在 `/mnt` 进行 `pivot_root`；Python 引导器新增 `RLIMIT_AS`；新增 `collectDescendantPidsFromProc` + `killProcessTree` 并在 `finalize` 兜底清理；修复 `rssMonitor` 在 `child.killed` 后提前停巡检的缺陷。**实测**：Probe 4 正常命令成功（`probe.txt` 落盘），超时与 `AbortController.abort()` 测试在 1.5s 后 `sleep 91.37` 与 `sleep 92.41` 残留进程数均为 `0`（`ps_left: NONE`）。 |
| **R-05** | F-01 / F-02 | **已修复** | 聊天隔离命名空间内用私有 `mount -n -t tmpfs /tmp` 彻底遮蔽宿主 `/tmp` 与 `/tmp/.wb-run`，再 `mount -n --move /mnt /tmp/.agy-ns-jail`；`workbenchMcpBridge.ts` 携带每轮随机 32 字节 `authToken`（经一次性环境变量写入 `0400` 文件后立即 `unset`），`workbenchManager.ts` 使用 `crypto.timingSafeEqual` 校验，失败即拒绝并触发 `security_violation` 告警；同一 run 的 MCP 命令改为串行 FIFO 队列（排队上限 16）；`cleanupStaleSockets` 改为先探测连接仅删除无法连接的陈旧 socket。**测试**：错误 `authToken` 被拒并触发安全告警。 |
| **R-06** | F-03 | **已修复** | 在 `src/memoryStore.ts` 新增并复用 `evaluateAutoMemoryPolicy`（`chatWorker.ts` 与 `memoryWorker.ts` 共用）：群聊自动提炼**永远进入待审队列**（即使 `requireApprovalForAutoExtract=false` 且 `allowGroupAutoMemory=true`）；`authorIsAdmin` 要求所有被引用的有效来源消息（且群聊整批消息）均来自 `adminIds`，`sourceMessageIds` 缺失时默认取本批最新消息而非第一条。**测试**：同批管理员 + 攻击者消息被模型归因到管理员 ID 时仍 `authorIsAdmin=false` 且强制待审。 |
| **R-07** | F-08 | **已修复** | `validateOutboundAttachment` 移除 `.rtf` 自动回传白名单；文本类（`.txt`/`.md`/`.csv`/`.json`）改为全文件扫描活动 HTML/SVG/script/事件处理器/快捷方式与 NUL 字节；PDF 改为全文件（≤25MB）扫描（含 `#xx` 转义还原）并解压扫描全部 `stream ... endstream` FlateDecode 块；OOXML（`.docx`/`.xlsx`/`.pptx`）新增纯 Node ZIP 中央目录解析与解压检查，拦截 `vbaProject.bin`/`embeddings/`/`activeX/`/`altChunk`/`DDE` 及 `TargetMode="External"`；图片校验内嵌 HTML/SVG/script 多态特征。**测试**：全部 6 类恶意样本被拒，干净 `.md/.txt/.png/.pdf/.docx` 正常放行。 |
| **R-08** | F-04 / F-06 / F-07 | **已修复** | `mergeClientSettingsUpdate` 锁定 `agy.{sandbox,disableTerminal,useSharedServer,isolateProcess,enforceStrictToolAllowlist,allowedTools,allowedMcpTools,deniedMcpTools}`、`webUi.auth.{enabled,bypassLocal,requirePasskey2FA,trustProxy,trustedIpHeader,allowedHosts,tokenTtlSeconds}` 及 `security.adminIds`（同值放行，任何修改均抛出拒绝）；`POST /api/workbench/grants/:chatId/extend` 与 `POST /api/workbench/sandboxes/:chatId/renew` 均强制单次消费 Passkey 二次验证（`extend_grant:<chatId>` / `renew_sandbox:<chatId>`）；`allowAdminAutoApprove` 开启时强制断网 `allowNetwork: false` 并记警告；`AuthManager.verifySessionToken` 拒绝无 `jti` 或 `v !== 2` 的旧格式 Token。前端同步禁用只读开关并在续期按钮接入 Passkey 弹窗。 |
| **R-09** | F-05 / F-09 | **已修复** | `workbenchManager.ts` 对运行轨迹施加硬上限（500 条/单条 12KB/总计 200KB）、新增 `redactTraceSecrets` 脱敏密钥形态、结束时去重 `live_think_*` / `live_resp_*`、持久化并按 `baselineStepIndex` 同步避免跨轮次污染；`createRunContext` 将代理/UDS 初始化包裹在 `try/catch` 中防止失败泄漏 `activeRuns` 与轮询器；`chatWorker.ts` 不再将 `res.error` 原文回传微信；`server.ts` 移除 `:runId` 双重 `decodeURIComponent`；`public/app.js` 剩余 `<option>` `innerHTML` 改为 DOM 创建；`composeWorkbenchPrompt` 顶部增加不可覆盖宿主优先级边界声明并用随机边界包裹系统提示词；线上已迁出 Gemini Key 至 `data/.env.secrets`（`0600`），清空 `settings.json` 对应字段，清理旧 `.agy-sandbox` 与 `data/workbench-san`，收紧敏感文件及日志权限至 `0600`。 |

### F-01 ～ F-09 复核汇总

| 基线编号 | 状态 | 说明 |
| --- | --- | --- |
| F-01 | **已修复** | 非特权 `uid 1000` + `unshare -U -r -m` + 私有 HOME + 最小 RO 凭据 + 私有 `/tmp` + 读写路径 fail-closed 校验 + 不支持隔离时 fail-closed |
| F-02 | **已修复** | 会话与工作台沙箱移至 `sandboxes/`（`0710 root:node`），各会话/快反槽位独立私有 HOME，不再共享 `.gemini` / `brain/` |
| F-03 | **已修复** | 宿主持有作者归因，群聊自动提炼永远待审，`global` 仅管理员 Web 手写，随机边界包裹 |
| F-04 | **已修复** | 保持既有 Nginx 覆盖头 + `x-real-ip` + 账户级锁定 + 远程 Passkey 2FA fail-closed（线上已绑 2 个 Passkey） |
| F-05 | **已修复** | 全站 CSP、无内联脚本/事件、`app.js` 剩余 `<option>` `innerHTML` 已改为 DOM API |
| F-06 | **已修复** | Host 白名单 + Origin/Referer + CSRF 双提交，公网伪造三头仍 `isLocal=false`；认证开关已锁定仅本地可改 |
| F-07 | **已修复（agy 子进程已降权，主进程待人工迁移）** | `agy` 与工作台命令子进程已降权 `uid 1000`；主 Node 服务仍为 root（见第 5/6 节）；人设与安全开关均已锁定 |
| F-08 | **部分修复（受 `agy 1.6.4` 能力限制）** | `permissions.deny` + 实时审计 + `jsonSchema` 走受审计 `stream-json` + 深度附件校验 + `--kill-child=SIGKILL` 已落地；仅 `init.tools` 固定广播 60 个工具名无法在 1.6.4 内收敛 |
| F-09 | **已修复（待用户轮换历史 Key）** | 两个明文 Key 已迁移至 `data/.env.secrets`（`0600`），旧无 `jti` Token 已拒绝，日志/状态文件已收紧 `0600` |

---

## 2. 修改文件列表与关键 diff 摘要

- **R-01 / R-07 / R-08 — `src/securityUtils.ts`**
  - 新增 `detectNonRootSandboxIdentity`、`chownForSandboxUser`、`getSandboxesBaseDir`、`ensureTraverseOnlyDir`、`ensurePrivateAgyHomeDir`、`syncReadOnlyAgyAuthDir`。
  - `ensureIsolatedSandboxDir` 迁移至 `<rootDir>/sandboxes/chat/<chatHash>`。
  - 重写 `validateOutboundAttachment`：移除 `.rtf`、全文件文本扫描、PDF Raw + `#xx` + FlateDecode 解压扫描、OOXML 纯 Node ZIP 中央目录解析检查、图片多态检查。
  - `mergeClientSettingsUpdate` 锁定 `agy` 安全开关、`webUi.auth.*` 与 `security.adminIds`。
- **R-01 / R-02 / R-03 / R-05 / R-09 — `src/agyClient.ts`**
  - 新增 `resolveHostAgyBinary`（宿主预解析 `agy.real` 与代理环境变量）、`validateToolCallPaths`、`buildChatPermissionsInlineJson`。
  - 重构 `buildAgySpawnCommand`：`setpriv --reuid=1000` + `unshare -U -r -m` + `mount -n` + 私有 HOME + 最小 RO 凭据 + 空只读 `mcp_config.json`/`plugins`/`node_modules` + 私有 `tmpfs /tmp` 遮蔽 `/tmp/.wb-run` + `WB_MCP_TOKEN_INIT` 一次性传递。
  - 默认 `enforceStrictToolAllowlist !== false`；`runOneShotPrompt` 取消 `execAgy` `jsonSchema` 旁路并强制 `forbidAllTools: true`；`execAgy` 拒绝 `-p`/`--print`/`--prompt`/`--json-schema`。
  - `composeWorkbenchPrompt` 增加宿主优先级边界与随机边界；`AgyFastReplyPool` 使用 `sandboxes/fast/<slotId>` 与一次性 `_home`。
- **R-04 — `src/workbenchSandbox.ts`**
  - `unshare` 增加 `--kill-child=SIGKILL`、`setpriv --reuid=1000`、`mount -n`、`/bin/bash --norc --noprofile`。
  - 新增 `RLIMIT_AS`、`collectDescendantPidsFromProc`、`killProcessTree` 兜底清理；修复 `rssMonitor` 提前停巡检。
- **R-05 / R-09 — `src/workbenchMcpBridge.ts`、`src/workbenchManager.ts`、`src/types.ts`**
  - MCP bridge 读取只读 `token` 文件并附带 `authToken`。
  - `WorkbenchManager` 迁移沙箱至 `sandboxes/workbench`、UDS `timingSafeTokenMatch` 鉴权与 `security_violation` 事件、命令串行 FIFO 队列、`cleanupStaleSockets` 连接探测、`createRunContext` 初始化 `try/catch` 回收、轨迹上限/脱敏/`live_think_*` 去重/`baselineStepIndex` 持久化。
- **R-06 — `src/memoryStore.ts`、`src/chatWorker.ts`、`src/memoryWorker.ts`**
  - 新增 `evaluateAutoMemoryPolicy` 并统一调用，群聊自动提炼永远进入待审。
  - `chatWorker.ts` 脱敏发往微信的工作台错误提示。
- **R-08 / R-09 — `src/authManager.ts`、`src/server.ts`、`src/botEngine.ts`、`public/app.js`、`public/index.html`**
  - `verifySessionToken` 强制 `v === 2` 且非空 `jti`。
  - `extend`/`renew` 强制 Passkey 二次验证；去掉 `:runId` 双重 `decodeURIComponent`。
  - `botEngine.ts` 监听 `security_violation`、免审直通强制断网、更新缓存清理路径覆盖 `sandboxes/chat`。
  - `public/app.js` 与 `public/index.html`：`<option>` 改 DOM API、续期接入 Passkey 弹窗、锁定只读安全开关并透传原值、补充免审直通风险提示。
- **回归测试 — `tests/security.regression.test.mjs`、`tests/workbench.security.test.mjs`**
  - 新增 7 项回归测试（总计 29 项）。

---

## 3. 构建、回归测试与线上探针结果

- **本地 `npm run build`**：通过（exit 0）。
- **本地 `node --test`（4 个文件）**：**29/29 通过**（0 失败，0 跳过）。
- **远端 `qwenpaw` `npm run build`**：通过（exit 0）。
- **远端 `qwenpaw` `node --test`（4 个文件）**：**29/29 通过**（0 失败，0 跳过）。
- **远端 `qwenpaw` 临时目录真实探针（已自动 `trap rm -rf` 清理）**：
  - `PROBE2_R02_DEFAULT_STRICT`: `PASS_REJECTED_BEFORE_PROMPT`（`PROBE2_DISALLOWED_COUNT: 47`）
  - `PROBE1_SPAWN_CMD`: `setpriv reuid1000: true`
  - `PROBE1_TURN1_OK`: `true`（`resp: PONG1`）
  - `PROBE1_TURN2_RESUME_OK`: `true`（`resp: PONG1`，确认 `--conversation` 跨轮续聊正常）
  - `PROBE1_PRIVATE_HOME_HAS_BRAIN`: `true`
  - `PROBE1_HOST_GEMINI_CLEAN`: `true`
  - `PROBE3_R03_STREAM_JSON_SCHEMA`: `{"ok": true}` / `status: SUCCESS`
  - `PROBE4_NORMAL_OK`: `true`（`fileExists: true`，沙箱内 `/workspace` 正常读写）
  - `PROBE4_TIMEOUT_ORPHANS`: `true`, `remaining: 0`
  - `PROBE4_ABORT_ORPHANS`: `true`, `remaining: 0`, `ps_left: NONE`

---

## 4. 部署结果与线上核对

- **服务状态**：仅重启 `gemini-wechat`（未触碰 `app`），当前 `RUNNING`（`pid 23395`）。
- **运行日志**：重启后无任何 `mount:` / `Permission denied` / `agy.real` 报错。出现 1 条预期过渡日志：`conversation "2d04fd23-..." not found`（因该旧会话记录位于原宿主共享 `~/.gemini`，切换为私有 HOME 后首轮会自动开新会话，后续续聊均落在私有 HOME）。
- **配置文件变更（不含密钥值）**：
  - 已备份 `settings.json.bak.reaudit.<timestamp>`
  - 已迁移 `GEMINI_DECISION_API_KEY`、`GEMINI_AISTUDIO_API_KEY` 至 `data/.env.secrets`（`0600`），并清空 `settings.json` 中 `decision.apiKey` 与 `aiStudio.apiKey`
  - `agy.isolateProcess: true`、`agy.useSharedServer: false`、`agy.enforceStrictToolAllowlist: false`（因 `agy 1.6.4` 能力限制临时显式配置）
- **遗留清理与权限收紧**：已删除 `.agy-sandbox` 与 `data/workbench-san`；`data/`=`0700`、`settings.json`/`data/.env.secrets`/`data/auth.json`/`data/state.json`/`prompts/*.md`/`/var/log/gemini-wechat*.log`=`0600`、`public/`=`0755`。
- **认证接口核对（无敏感字段）**：
  - 本地 `http://127.0.0.1:3721/api/auth/status`：`enabled: true, isLocal: true, bypassedByLocal: false, authenticated: false, passwordSet: true, passkeyCount: 2, requirePasskey2FA: true, remoteLoginBlockedNoPasskey: false`
  - 公网伪造三头（`X-Real-IP`/`X-Forwarded-For`/`CF-Connecting-IP: 127.0.0.1`）访问 `https://hakimi.laobanzhang.de5.net:8443/api/auth/status`：`enabled: true, isLocal: false, bypassedByLocal: false, authenticated: false, passwordSet: true, passkeyCount: 2, requirePasskey2FA: true, remoteLoginBlockedNoPasskey: false`
- **SHA-256 一致性**：`src/`、`public/`、`tests/` 全部文件本地与 `qwenpaw` 一致（最新改动 `src/agyClient.ts`=`dda36a7191e4e174`、`src/workbenchSandbox.ts`=`c126d2683e87f5df`）。

---

## 5. 需要用户手工完成的步骤

1. **轮换 Gemini API Key（强烈建议）**：`decision.apiKey` 与 `aiStudio.apiKey` 此前曾以明文保存在 `settings.json` 中，现已迁至 `data/.env.secrets`（`0600`）。请在 Google AI Studio / GCP 控制台吊销旧 Key、生成新 Key，并写入 `qwenpaw` 上 `$NAS/gemini-wechat/data/.env.secrets`（保持 `0600`）后重启 `gemini-wechat`。
2. **可选：清理切换前旧会话 ID 缓存**：如群聊出现一次 `conversation "..." not found` 提示，属于切入私有 HOME 的预期现象；下一轮会自动新建会话（或在控制台点击该会话「重置上下文」）。
3. **可选：`gemini-wechat` 主进程整体降权为 `node`（uid 1000）**：本轮已将所有 `agy` 与工作台命令子进程降权至 `uid 1000`。若需把主 Node 进程也降权，需停服务 → 递归 `chown -R 1000:1000` 项目下 `data/` 与 `sandboxes/`（保留 `ro-auth/` 为 `0750 root:node`）→ 在 `/etc/supervisor/conf.d/supervisord.conf` 中为 `[program:gemini-wechat]` 增加 `user=node` → `supervisorctl reread && supervisorctl update`；回滚只需移除 `user=node` 并还原 `data/` 属主。注意 `supervisord` 托管于容器本地层，重启 Pod 需同步更新 `$NAS/qwenpaw-restore.sh`。
4. **公网暴露面建议**：`8443/8444` 已启用 2 个 Passkey 2FA、账户级指数锁定与 Nginx 头覆盖，当前风险可控；若无需外网直连，建议改为仅通过 SSH 隧道/VPN 访问。

---

## 6. 未解决的残余风险

1. **`agy 1.6.4` 无法收敛 `init.tools`（R-02 / F-08）**：实测 `agy 1.6.4` 不论使用 `--sandbox`、`--settings` 还是自定义 `--agent`，`init.tools` 均固定返回 60 个内置工具名（含 47 个非白名单工具）。目前依靠多层纵深防御兜底：inline `permissions.deny` 内部拦截 + 宿主 `step_update` 实时强杀 + 读写路径 fail-closed 校验 + 非特权 `uid 1000` + 私有 HOME + 最小 RO 凭据 + 私有 `/tmp`。**下一步建议**：待新版 `agy` 支持工具白名单/禁用参数（如真正剔除未授权工具）后，将线上 `settings.json` 的 `agy.enforceStrictToolAllowlist` 切换回 `true`。
2. **`gemini-wechat` 主 Node 进程仍以 root 运行（F-07 残余）**：主进程负责读取宿主机凭据并同步 `ro-auth/`，本轮未在不经人工窗口的情况下直接变更 supervisor 配置。子进程边界已降权至 `uid 1000`。
3. **历史遗留未提交备份文件**：线上生成了 `settings.json.bak.reaudit.<timestamp>`（含迁移前明文 Key），确认新系统运行稳定并完成 Key 轮换后请及时删除该备份文件。
