# Gemini 复审修复报告 —— 独立复核结论（2026-12-26）

- 复核对象：`SECURITY_REAUDIT_FIX_REPORT_2026-12-25.md` 对应的本地工作区与 `qwenpaw` 线上实例
- 复核时间：2026-12-26 00:11 ～ 00:35（Asia/Singapore）
- 结论：**Gemini 报告基本可信，R-01、R-03、R-04、R-05、R-06、R-07、R-08、R-09 的核心修复已落地并独立验证通过；R-02/F-08 仍是“部分修复”（Gemini 自己也如实标明，init.tools 在 agy 1.6.4 下仍固定广播 60 个工具，线上显式 `enforceStrictToolAllowlist:false`）。此外本次复核发现 1 项新的网络策略绕过、2 份含旧明文 Key 的备份文件仍在服务器上，以及若干低风险运维/隔离残余。**

---

## 1. 独立验证结果

| 项目 | 结果 | 独立证据 |
| --- | --- | --- |
| 本地构建 | 通过（exit 0） | `npm run build` |
| 本地回归测试 | **30/30 通过** | security 15 + workbench 8 + mention 4 + wx 3（Gemini 报告写 29，之后新增了密钥轮换同步测试） |
| 源码一致性 | 本地 `src/`、`public/`、`tests/` 全部与线上 SHA-256 一致（仅 `prompts/workbench-system.md` 线上较新，未覆盖） | 逐文件比对 |
| 线上运行 | `gemini-wechat` RUNNING（pid 24590）；`dist/` 00:01 构建；存活 agy 子进程 user=node(uid 1000)，主 Node 仍 root | `supervisorctl`、`ps` |
| R-01 私有 HOME / 挂载 | **实测通过** | 存活 agy 进程 `Uid:1000`；`mountinfo` 显示 `/tmp` 为私有 tmpfs、`/tmp/.agy-ns-jail/home` 来自 `sandboxes/homes` 私有目录、9 个凭据文件/`plugins`/`node_modules`/`mcp_config.json` 均为 ro bind、项目根、NAS、`/root` 被 ro tmpfs 遮蔽。以生产等价 `AgyHotSession`（`strict=false`）探针尝试写 `/tmp/agy-audit-canary-*.txt` 与 `mcp_config.json` → 宿主在 `step_update` 直接抛 `DisallowedToolCallError`（“工具 write_file 访问了沙箱外部或非法路径”）；宿主 `/tmp` 未出现 canary，宿主 `/root/.gemini/config/mcp_config.json` 仍为 0 字节。 |
| R-02 init 工具 | **部分修复（与报告一致）** | 默认值改为 `!== false`，单测覆盖；线上 `settings.json` 显式 `enforceStrictToolAllowlist:false`，真实 agy 仍广播 60 个工具（47 个非白名单）。本体探针请求 `run_command` 时由宿主拦截（`DisallowedToolCallError: disableTerminal 已启用`），但这是工具事件到达后的拦截，仍属结论中已披露的残余风险。 |
| R-03 jsonSchema 旁路 | **代码核对通过** | `runOneShotPrompt` 统一 `--output-format stream-json` + `--settings`，`forbidAllTools = Boolean(options.jsonSchema)` 对任何工具 step 直接拒绝；`execAgy` 拒绝 `-p/--print/--prompt/--json-schema`；`evaluateShouldChimeInWithAgy` 仍带 `jsonSchema` 但走新路径。对应单测通过。 |
| R-04 孤儿进程 | **实测通过** | 线上直接调用 `dist/workbenchSandbox.js`：正常命令 `ok=true` 且文件写入；`sleep 73.91` 5s 超时 → `timedOut=true, dur≈5.0s`；`sleep 74.23` 1.2s abort → `aborted=true`；1.2s 后 `ps` 残留进程数 **0**。代码已加 `--kill-child=SIGKILL`、`setpriv`、`RLIMIT_AS`、`killProcessTree`。 |
| R-05 UDS / 私有 tmp | **实测+代码通过** | 存活 agy 的 `/tmp` 是独立 tmpfs，看不到宿主 `/tmp/.wb-run`；UDS socket 为 `root:node 0660`，每轮 32 字节 token 恒定时间校验、错误 token 触发 `security_violation`；同 run 命令 FIFO 串行、上限 16；单测通过。 |
| R-06 记忆归因 | **代码+单测通过** | `evaluateAutoMemoryPolicy`（`memoryStore.ts:69-146`）群聊永远待审、`authorIsAdmin` 要求全部引用来源及整批消息均为管理员；`chatWorker`/`memoryWorker` 均复用；单测覆盖管理员+攻击者同批场景。 |
| R-07 附件扫描 | **代码+单测通过（残余为启发式边界）** | 移除 `.rtf`；文本整文件扫描；PDF 整文件+hex 还原+Flate 流解压扫描；OOXML 中央目录/解压检查外部关系、vba、embeddings、activeX、altChunk、DDE；图片内嵌 HTML/SVG 检测；单测覆盖 6 类恶意样本与干净样本。 |
| R-08 安全开关 / Passkey | **代码+单测+线上状态通过** | `mergeClientSettingsUpdate` 锁定 `agy.{sandbox,disableTerminal,useSharedServer,isolateProcess,enforceStrictToolAllowlist,allowedTools,allowedMcpTools,deniedMcpTools}`、`webUi.auth.*`、`security.adminIds`；`extend`/`renew` 均 `verifyStepUpPasskey`（`extend_grant:<chatId>` / `renew_sandbox:<chatId>`）；`verifySessionToken` 强制 `v===2` 且非空 `jti`；线上 `bypassLocal:false, requirePasskey2FA:true, passkeyCount:2, allowAdminAutoApprove:false`；公网伪造三头（含 `X-Real-IP:127.0.0.1`）仍返回 `isLocal:false, authenticated:false, clientIpIs127:false`。 |
| R-09 轨迹/清理/密钥 | **代码+单测+线上权限通过** | 轨迹上限 500 条/单条 12KB/总 200KB、`redactTraceSecrets`、`baselineStepIndex`、`live_think_*` 去重、`createRunContext` try/catch 回收；`chatWorker` 错误脱敏；密钥迁移 `data/.env.secrets`(600) 且 `settings.json` 的 `decision.apiKey`/`aiStudio.apiKey` 长度为 0；`/var/log/gemini-wechat*.log` 600；`.env.secrets` 键名仅 `GEMINI_DECISION_API_KEY`、`GEMINI_AISTUDIO_API_KEY`。 |

本复核未改动任何业务代码/配置；所有探针使用临时 chatId/临时 sandbox/home，已清理（`ls /tmp/agy-audit-* /tmp/audit-*` 残留数为 0），未读取或输出任何真实 Key/Token/聊天正文。

---

## 2. 仍需处理的问题

### V-01（中高，新发现）工作台 `allowNetwork=false` 时，内置 `search_web` 仍可联网，且绕过外网安检代理与审计

- 位置：`src/agyClient.ts:347-370` `isToolAllowedInWorkbench` 对非终端工具回退到 `isToolAllowedInChat`；`DEFAULT_CHAT_ALLOWED_TOOLS`（`:165-181`）包含 `search_web`，`isToolAllowedWorkbench('search_web')` 实测返回 `{"allowed":true}`；`runWorkbenchPrompt` 的 `permissions.allow`（`:1948-1981`）也允许 `search_web`。
- 网络边界：`buildAgySpawnCommand` 对 agy 只做 `unshare -U -r -m`（`agyClient.ts:726-744`），**没有独立 netns**；agy 自身进程仍共享宿主网络并通过宿主代理访问模型 API。`grant.allowNetwork` 只决定是否为 `workbench_exec` 子沙箱创建 UDS 出网代理（`workbenchManager.ts:1661-1692`），并不会限制 agy 进程本身。
- 影响：管理员批准工作台时选择“完全断网”，提示词/状态都向管理员承诺断网，但被提示词注入的模型仍可调用 `search_web`，把 `/workspace` 中私聊附件内容编码进搜索词外发，且不经过 `WorkbenchEgressProxy` 的 80/443、IP 黑名单、域名白名单与 `network_allowed/network_blocked` 审计。即使 `allowNetwork=true`，`search_web` 也绕过受控代理与域名白名单。
- 修复建议：工作台策略中始终禁止 `search_web`（`isToolAllowedInWorkbench` 显式返回 false，并从 `runWorkbenchPrompt` 的 `permissions.allow` 中移除）；需要联网调研的任务在 `allowNetwork=true` 时通过 `workbench_exec` + 受控代理完成。若未来允许搜索，必须经过宿主审计代理且 `allowNetwork=false` 时硬禁用。聊天模式可继续保留 `search_web`（其本来就允许联网）。
- 验收：`isToolAllowedInWorkbench('search_web')` 返回 false；mock/真实工作台 `--mode auto` 下模型尝试 `search_web` 被宿主 `DisallowedToolCallError` 拒绝；`allowNetwork=false` 时工作台无法产生任何出站请求；现有文档生成任务不受影响。

### V-02（中，立即清理）两份含旧明文 API Key 的 settings 备份仍留在线上

- 线上实际存在：
  - `settings.json.bak.reaudit.20261225234241`（600，6667 字节，含 53 字符 `decision.apiKey` 与 53 字符 `aiStudio.apiKey`）
  - `settings.json.bak.20261225`（600，4575 字节，同样含两个 53 字符明文 Key）
- Gemini 报告第 6 节只提到 `bak.reaudit` 一份，遗漏了更早的 `settings.json.bak.20261225`。两份目前 root 600、目录不可被 agy 访问，但仍是敏感明文副本，且旧 Key 此前已暴露过。
- 建议：确认 `data/.env.secrets` 新流程正常后**立即删除两份备份**；按报告第 5 节尽快在 Google 控制台吊销并轮换旧 Key，将新 Key 写入 `data/.env.secrets`（0600）并重启 `gemini-wechat`；不要只删备份而不轮换。之后可审计是否还有 `data/`、`history`、旧日志中的历史明文副本。

### V-03（低，隔离纵深）所有 agy 会话共用 uid 1000，会话间隔离依赖私有挂载/路径校验而非 UID 隔离

- 每个 chat/workbench/fast 的 sandbox、home 都 chown 给同一个 `node(uid1000)`；`/proc` 仍共享宿主 PID 命名空间且未启用 Yama（本机无 `ptrace_scope` 文件）。会话间隔离依靠：`sandboxes` 为 `0710 root:node` 不可枚举、目录名为带盐哈希、每个 agy 的 mount namespace 私有且路径不暴露、宿主 `validateToolCallPaths` fail-closed。
- 这意味着防线一旦在宿主路径校验或挂载配置上出现回归，同一 uid 的其他 agy 进程可能经 `/proc/<pid>/root/...`（若 dumpable/无 Yama 限制）互相访问私有 HOME/workbench token。当前未发现可直接触发路径（agy 只有读/写/列目录工具且路径校验拒越界，workbench_exec 在独立 pivot_root 中无 `/proc`），属于纵深不足而非已证实可利用漏洞。
- 建议：长期为每个会话分配独立 UID（或每会话独立容器/用户命名空间映射到不同宿主 UID）、把 agy 放入独立 PID 命名空间并挂载隐藏 `/proc/<other>`、启用 `fs.suid_dumpable=0`/Yama `ptrace_scope=1`；至少确保 `PR_SET_DUMPABLE=0`。这也能让 R-05 的 UDS 权限/UNIX 凭据成为第二道边界。

### V-04（低/运维与功能迁移）

1. **NFS `.nfs*` 旧凭据副本累积**：`syncReadOnlyAgyAuthDir` 每次 agy 启动都用“临时文件 + rename”覆盖 `sandboxes/ro-auth/` 下已有 token 文件；NFS 上旧文件被重命名为 `.nfs000...` 继续保留。线上当前有 **18 个 `.nfs*` 文件**（root:node 0440，含旧 OAuth token/状态副本），目录 `ro-auth` 对 uid1000 可读。建议仅在内容变化时原子更新、启动时清理过期 `.nfs*`（注意不要删除正在被挂载使用的 inode 的目录项导致问题，可在确认无引用后清理）。
2. **旧工作台沙箱文件未迁移**：线上 `data/workbench-state.json` 仍记录 `dirPath: data/workbench-sandboxes/...`，旧目录有 5 个文件；新 `sandboxes/workbench/` 为空。下次该私聊进入工作台时 `ensureWorkbenchSandbox` 会把 `dirPath` 指向新目录，旧文件不会出现在新工作区/UI。若这 5 个文件仍需保留，请一次性复制到新 `<root>/sandboxes/workbench/<hash>/workspace/` 并修正状态路径；旧 `data/agent-sandboxes` 69 个旧聊天媒体文件可留给每日清理或手工删除。
3. **旧会话 ID 一次性失效**：Gemini 报告已说明，切换私有 HOME 后旧 `conversationId` 不可续，仅影响一次体验；可在部署说明/控制台重置上下文。
4. **主 Node 进程仍为 root**：报告已如实列为残余项；本轮仅 agy/工作台命令子进程降为 uid1000。迁移主进程到 node 用户时按报告步骤执行并更新 `qwenpaw-restore.sh`，否则 Pod 重启会恢复 root。
5. **`settings.json` 中的 `enforceStrictToolAllowlist:false`**：这是为保持聊天可用的显式降级，务必确认 `qwenpaw-restore.sh`、备份恢复、新环境部署脚本不会把此字段丢掉或覆盖（默认缺字段会 fail-closed 拒绝全部会话启动）。升级 agy 若支持工具收敛后应立即改回 true 并补真实 init 测试。

---

## 3. 总评

- **Gemini 这轮修复是真实有效的**：最严重的三条（共享可写 `.gemini`、写工具绝对路径、工作台孤儿进程）都已从代码与线上行为上闭合，且有可复现探针支持；附件、记忆、Passkey、安全开关、密钥外置也明显加强。
- **严格说没有“100% 修完”**：R-02/F-08 的 init.tools 白名单在 agy 1.6.4 上仍无法收敛，线上显式关闭了 fail-closed（靠降权+路径校验+实时拦截兜底）；这是报告已披露的已知残余，不是隐瞒。
- **新增需回给 Gemini 的 1 个实质修复项**：V-01 工作台 `search_web` 绕过外网开关与审计。其余 V-02～V-04 建议同步处理/清理。
