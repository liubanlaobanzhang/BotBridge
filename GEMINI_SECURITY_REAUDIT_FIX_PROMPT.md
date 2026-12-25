# 给 Gemini 的复审修复任务书（可直接投递）

你是本仓库的安全修复工程师。上一轮修复后我们做了独立复审，完整报告是 `SECURITY_REAUDIT_REPORT_2026-12-25.md`，前序基线是 `SECURITY_AUDIT_REPORT_2026-12-25.md` 和 `GEMINI_SECURITY_FIX_PROMPT.md`。请先完整阅读这三份文档、`AGENTS.md` 及相关源码，然后直接实施修复并做回归验证。

## 〇、基线状态（开始前先核对，之后若有新改动以最新版本为准）

- 线上 `qwenpaw` 与本地在 2026-12-25 22:27 复审结束时 `src/`、`public/`、`tests/` 完全一致；之后到 23:21 也未见改动。
- 复审时关键文件的 SHA-256 前缀（用于判断是否被其他轮次改过）：
  - `src/agyClient.ts` `a01e9291eaf4f67e`
  - `src/authManager.ts` `990ad39dbd0eeb7d`
  - `src/workbenchManager.ts` `3a9325b322e81fec`
  - `src/workbenchSandbox.ts` `2eb10eb32c4e043e7`
  - `src/securityUtils.ts` `f2a54bd90baf2a5c`
  - `src/server.ts` `cbd153945ef11597`
  - `src/chatWorker.ts` `6802e8ec3c07e943`
  - `src/memoryWorker.ts` `a9f95d0f89251cb8`
  - `src/botEngine.ts` `9fb9ba1f8c318da8`
  - `tests/security.regression.test.mjs` `9e1c98770ce3a747`
  - `prompts/persona.md`（线上较新，本地旧）`2d8d794cf7296c72`
  - `prompts/workbench-system.md`（线上较新，本地旧）`05cff614295f1ec6`
- 复审时线上运行事实：`supervisor` 的 `gemini-wechat` RUNNING，`dist/` 为 22:13 构建；`agy` 版本 1.6.4；`unshare -U -r -m -p -n --fork` 与 `unshare --kill-child=SIGKILL` 可用。
- 修改任何文件前，先比对 `qwenpaw` 线上与本地版本/修改时间/SHA-256，对**最新版本**做更新；线上较新的 `prompts/persona.md`、`prompts/workbench-system.md` 不得用本地旧版覆盖。

## 一、必须坚持的约束

- 不要只改 `prompts/*.md`、人设或靠“模型自觉拒绝”。每个安全结论必须有宿主代码、挂载/用户命名空间、权限或内核边界兜底；记忆/聊天/附件中的提示词都是不可信数据。
- 不要用“放宽工具白名单/关闭隔离/关闭 fail-closed”来规避启动失败或让测试变绿；不得降低任何现有安全边界。若某项确实受当前 `agy 1.6.4` 能力限制，必须如实标记未解决并给出可执行迁移方案，不能假装修复。
- 绝对不要覆盖或打印线上的 `settings.json`、`data/`、`data/auth.json`、API Key、Token、聊天记录、`prompts/persona.md`、`prompts/workbench-system.md`。需要改配置时先备份、用脚本做字段合并、保持 0600，且不得在输出中回显密钥值。
- 不重启 supervisor 的 `app`；部署只重启 `gemini-wechat`。不要创建 git commit/push，除非用户明确要求。
- 测试只用合成 canary、临时目录/临时 `rootDir`；禁止拿真实用户聊天、真实 `.gemini`、真实 `data/` 当测试数据。探针写入的临时文件必须清理。
- 遵守仓库约定：构建验收执行 `npm run build`，并运行既有及新增的 `node --test` 回归；不要在浏览器中实测（用户未要求浏览器检验），前端安全用静态/字符串测试或 DOM 库验证即可。
- 必须保持现有正常功能：群聊/私聊聊天、@ 回复、看图/语音/文件、记忆审批、模型切换、工作台审批与执行、工作台 6h 沙箱与文件回传、工作台实时思维链/运行历史、工作台系统提示词编辑器与热重载、管理员免审开关（默认关闭）、定时任务与现有安全测试继续工作。

## 二、复审结论（供你定位，逐项修复要求见第三节）

| 编号 | 复审状态 | 核心问题 |
| --- | --- | --- |
| F-01 | 未完全修复（高） | `unshare` 遮蔽了项目根/NAS/`/root`，但聊天与工作台 agy 仍以宿主 uid 0 运行，并把宿主共享 `~/.gemini`、`~/.config/antigravity` 以 **rw bind** 暴露；写工具可写绝对路径（已实测写穿 `~/.gemini` 与 `/tmp`）。非 Linux/不支持 `unshare` 时还会直接回退到宿主执行。 |
| F-02 | 部分修复（高） | 会话目录/快反槽位已隔离，但所有会话与宿主 `agy server run` 共用可写 `~/.gemini`（全部 `brain/<cid>`、OAuth Token、`config.json`、`mcp_config.json`、plugins/node_modules），跨会话隔离不成立。 |
| F-03 | 基本修复（默认路径） | 待审队列、scope 强制本会话、管理员按 `senderId`、随机边界包裹已做；但 `authorIsAdmin` 由模型返回的 `sourceMessageIds` 反查，群聊可被伪造为管理员消息；审批关闭后自动直写。 |
| F-04 | 已修复 | Nginx 已覆盖 `X-Real-IP/X-Forwarded-For/CF-Connecting-IP`；应用只信 `x-real-ip`；账户级指数锁定；线上 `bypassLocal=false`、已绑 2 个 Passkey、远程无 Passkey 时 fail-closed。保持现状并补测试即可。 |
| F-05 | 已修复 | CSP、无内联脚本/事件、DOM 渲染、API 脱敏均生效。仅 `public/app.js:260` 仍有一处 `innerHTML` 拼 `<option>`（输入受模型 ID 正则约束，当前不可利用），建议顺手改 DOM。 |
| F-06 | 已修复 | Host 白名单 + Origin/Referer + CSRF 双提交；公网伪造三头仍为 `isLocal=false`。 |
| F-07 | 大部分修复（中） | 人设路径约束与只读路径锁定有效；但服务/agy 仍为 root，`/api/settings` 仍可改多个安全开关。 |
| F-08 | 部分修复（高） | 运行时 `step_update` 拦截、权限 1.5s 拒绝、附件被动白名单已做；但 init.tools 未 fail-closed（线上实测暴露 60 个工具、47 个不在白名单）、`json-schema` 路径完全绕过工具审计、写/读工具无路径校验、附件校验可绕过。 |
| F-09 | 部分修复 | 600/700 权限、`jti` 撤销已做；线上无 `data/.env.secrets`，两个明文 Key 仍在 `settings.json`；旧版无 `jti` Token 仍可通过校验；日志 644 且含聊天正文。 |

## 三、必须修复项（按优先级，含验收标准）

### P0-1（R-01）停止把宿主 `~/.gemini` 暴露给 agy，并封堵写工具绝对路径越界

**根因位置：** `src/agyClient.ts` 的 `buildAgySpawnCommand`（约 409-525 行：459-468 行把宿主 `.gemini`、`.config/antigravity` 以 rw bind 进 `/tmp/.agy-ns-jail/home`；481-487 行只是遮蔽 `/root`、项目根、NAS 等）；`AgyHotSession.handleLine`（约 844-897 行）对写工具只记录 `mapToolPathToHostSandbox`，映射为 null 时**静默忽略不拒绝**；`runOneShotPrompt`（约 1497-1536 行）同样只记录不拒绝。

**复审实测证据（你必须能通过等价测试）：**
- 与生产同参数的 `AgyHotSession`（`isolateProcess=true, enforceStrictToolAllowlist=false, permFile=null, disableTerminal=true`）中：
  - `write_file` 写 `/tmp/agy-audit-canary-<id>.txt` → 宿主 `/tmp` 实际出现文件；
  - `write_file` 写 `/tmp/.agy-ns-jail/home/.gemini/agy-audit-probe-<id>.txt` → 宿主 `/root/.gemini/agy-audit-probe-<id>.txt` 实际出现；
  - `read_file` 读 `/etc/hostname` 被 agy 自身报 ERROR，但原审计已证明符号链接可诱导读取沙箱外文件；
  - 宿主存在 `/root/.gemini -> .../persist/gemini`，其中含 OAuth Token、所有会话 `brain`、`config/config.json`（含 `autoExecutionPolicy`、`permissionPreset`）、`config/mcp_config.json`、`config/node_modules`、`config/plugins`；宿主还有 `agy server run` 守护进程使用同一目录。
- 注意：`/proc/1/root`、`/proc/*/environ` 在新建 `unshare -U -r -m` 后已被内核拒绝，这是有效防护，不要破坏它。

**必须实现的修复：**

1. **不再 rw bind 宿主共享 `.gemini` / `.config/antigravity`。** 每个 agy 会话使用私有 HOME：
   - 认证所需的最小凭据（仅 agy 运行必需的文件，例如 OAuth token 文件）以**只读**方式挂入或复制到私有 HOME（`mount --bind` 后 `mount -o remount,bind,ro`）；不得把 `brain/`、`conversations`、`config/mcp_config.json`、`config/plugins`、`config/node_modules` 共享给所有会话。
   - `brain/` 等会话记录按 chatId/会话私有持久化（例如放在 `data/agent-sandboxes/<chatHash>/` 下映射到私有 HOME），保证 `--conversation` 续聊仍可用；快反槽位为一次性空 HOME，销毁即删。
   - 聊天模式强制提供一个**只读、空**的 `mcp_config.json`（以及空的 plugins 目录），使聊天 agy 不可能加载任何 MCP/插件；工作台模式沿用当前仅注入 `workbench` 私有只读 MCP 配置的做法，但底座 HOME 同样不能带出共享配置。
   - 工作台执行 `pivot_root` 后仍不能看到这些宿主配置；聊天 `unshare` 遮蔽 `/root`、项目根、NAS、`/var/lib/wx-data`、`/etc/supervisor` 的做法保留。
2. **宿主侧对读/写工具做 fail-closed 路径校验：**
   - 在 `AgyHotSession.handleLine`、`runOneShotPrompt`（以及工作台流式解析）里，命中 `WRITE_TOOL_NAMES` 且参数带路径时，若 `mapToolPathToHostSandbox` 返回 `null`，或映射结果不在本会话 `sandboxDir` 内（`path.relative` 不得以 `..` 开头、不得为绝对路径），**立即 kill 会话并以 `DisallowedToolCallError`/安全事件拒绝**，不能只忽略。
   - 对读/列目录/搜索类工具（`read_file`、`view_file`、`list_dir`、`find_by_name`、`grep_search` 等）的路径参数做同类校验（支持常见参数键及数组形式）；绝对路径或 `..` 越出 `sandboxDir` 一律拒绝；工作台挂载映射路径 `/tmp/.agy-ns-jail/workspace/...` 要正确映射回 `sandboxDir`。
   - 进入前/结束后继续 `sanitizeSandboxTree`，防止符号链接/FIFO/设备节点；路径校验仅作纵深防御，主边界是挂载可见性与非特权 uid。
3. **进程降权（F-01/F-07）：** 目标是把 `agy` 子进程（以及尽可能 `gemini-wechat` 本体）从宿主 root 降为专用非特权 UID，使即使出现未预料的路径也无法写宿主目录；相应沙箱/工作台目录授权给该 UID。若容器/supervisor 限制导致本轮无法整体完成，至少先把 agy 子进程降权并保证聊天/工作台功能可用，在最终报告中如实写明剩余项与迁移脚本，不得用宽松权限冒充完成。

**验收：**
- 新的离线回归测试（临时 HOME/sandbox/mock agy 或真实 agy 临时探针）：
  1. 生产等价配置下 `init.tools` 仍被评估；`write_file`/`read_file` 指向 `/tmp/...`、`$HOME/.gemini/...`、`/tmp/.agy-ns-jail/workspace/../...`、绝对路径均被拒绝且不产生宿主文件；合法写入 `sandboxDir/a.md` 仍成功。
  2. 聊天/工作台 agy 命名空间内看不到可写的宿主 `~/.gemini` 配置、其它会话 `brain`、宿主 `data/`；`config/mcp_config.json` 只读且为空（工作台仅有自己的一次性 overlay）。
  3. 会话续聊（`--conversation`）与附件读写仍正常，现有 22 项测试与 `npm run build` 全过。

### P0-2（R-02）让 init.tools 白名单真正 fail-closed，同时不要弄断正常聊天

**现状：** `createHotSession` 与 `runOneShotPrompt` 用 `agy.enforceStrictToolAllowlist === true`，线上无该字段→false。真实 `agy 1.6.4` 的 init 返回 60 个工具：含 `run_command`、`send_command_input`、`call_mcp_tool`、`browser_*`、`read_url_content`、`invoke_subagent`、`notebook_execution`、`notebook_edit`、`schedule`、`manage_task`、`send_message`、`generate_image`、`ask_permission`、`ask_custom_permission` 等，而 `DEFAULT_CHAT_ALLOWED_TOOLS` 只有 15 个；生产探针记录 `exposedCount=60, disallowedCount=47` 却正常启动。现有测试显式传 `enforceStrictToolAllowlist: true` 才测了拒绝路径，未覆盖生产默认配置。

**必须实现的修复：**

1. 修正默认：未配置时视为开启严格策略（`!== false`），类型/配置校验同步；不要让 Web API 能把严格开关或 `isolateProcess`/`sandbox` 改成关闭。上线后线上 `settings.json` 应显式包含 `agy.enforceStrictToolAllowlist: true`、`agy.isolateProcess: true`（字段合并，不覆盖其他字段）。
2. **关键：不能只翻开关。** 实测当前 agy 暴露 60 个工具，若只把 `enforceStrictToolAllowlist` 设为 true，现有 `evaluateInitToolsPolicy` 会因 47 个不在白名单的工具直接拒绝启动，聊天全挂。请先验证真实 agy 1.6.4 支持的受限工具方式（`agy --help`/实验：是否有禁用工具、only-tools、最小模式、`--settings` 真实 schema、浏览器/终端禁用参数等），选出真正能让 `init.tools` 收敛或无法执行非白名单工具的方案（必要时用受限 wrapper、独立 agy profile/HOME 配置、或容器/命名空间层禁用相关能力）；再用真实 init 事件验证。
3. 如果 1.6.4 确实无法收敛工具集：优先把环境隔离做到“即使模型调用任一工具也拿不到宿主数据/写不了宿主、出不了允许的网络”（配合 P0-1、非 root、私有 HOME、无敏感挂载、无宿主网络），并把残留风险、原因、升级/替换 agy 的迁移方案如实写入报告；**严禁通过把 47 个危险工具加进白名单、关闭检查或降级默认允许来让测试变绿**。无论如何，`run_command`/浏览器/`call_mcp_tool`（聊天）/subagent/notebook 必须在宿主层不可用。
4. 保留 `<2s` 自动拒绝 permission_request 的行为；把 `--disable-slash-commands`、`disableTerminal` 等实际参数核实到位；删除未使用/误导性配置。

**验收：**
- 新增测试：不显式传 strict 的默认配置必须 fail-closed；真实或高保真 mock 的 init 中出现 `run_command` 等非白名单工具时，在**任何用户 prompt 送入前**拒绝；正常白名单工具（读/写沙箱内文档）仍工作；`npm run build` + 全部测试通过；最好在 `qwenpaw` 用临时目录实测真实 agy init（不触碰真实用户数据）。

### P1-1（R-03）关闭 `json-schema` 一次性调用绕过工具审计的路径

**位置：** `src/chatWorker.ts:2116-2123`（`evaluateShouldChimeInWithAgy` 把群聊记录以 `jsonSchema: CHIME_IN_SCHEMA, chatId, ephemeral: true` 调 `agy.runPrompt`）；`src/agyClient.ts:1386-1405` 的 `jsonSchema` 分支走 `execAgy`（`--output-format json`），没有 init 工具检查、没有 `step_update` 审计、没有权限拒绝，仅有 agy 自身 `--sandbox` 与 unshare 遮蔽。

**修复要求：** 任何携带聊天/附件等不可信内容的 agy 调用必须经过统一的受审计 `stream-json` 执行器（init.tools 白名单 + step_update 实时拒绝 + 权限请求自动拒绝 + 写路径校验）；`jsonSchema` 判定调用改为受审计路径或专用无工具判定器，或直接取消该分支。`execAgy` 仅允许用于不含不可信聊天记录的运维命令（models/usage 等）并加注释/类型约束。

**验收：** 代码检索/单测证明不再有不可信 prompt 走 `execAgy`/`--output-format json`；mock agy 在判定调用中尝试 `run_command`/写宿主路径被宿主在工具事件时拒绝；群聊插话判断功能仍正常。

### P1-2（R-04）修复工作台沙箱超时/强停后子进程孤儿化

**位置：** `src/workbenchSandbox.ts:461-491`（`unshare -U -r -m -p -n --fork`）、`:500-510`（`killChild` 只 `child.kill('SIGKILL')` 外层 unshare）、`:517-523`（`child.killed` 后停止 RSS 监控）、`:120-210`（只设 `RLIMIT_FSIZE/NPROC/NOFILE/CPU`，无 `RLIMIT_AS`）。

**复审实测：** 线上 `unshare -U -r -m -p -n --fork /bin/bash -c 'sleep 47' &` 后 `kill -9` 外层，`sleep 47` 仍存活且 PPID=1（已清理）。也就是说超时、`abortActiveRun`、内存看门狗、授权撤销时的 `abortRunning` 都没有真正杀死沙箱内命令，孤儿进程会继续占内存/CPU 并可能在宿主校验/回传工作区文件时继续改写。

**修复要求：**
1. 给 `unshare` 增加 `--kill-child=SIGKILL`（线上 util-linux 已确认支持），使外层死亡时内核向新 PID 命名空间的 init 发送 SIGKILL，从而清空整个 PID 命名空间；保留 `--fork` 语义。
2. `killChild`/`finalize` 增加兜底：记录并递归清理该次 spawn 的子孙进程（或使用 cgroup.kill）；在 resolve 前确认没有残留进程，再执行 `sanitizeSandboxTree` 与返回结果。
3. 为内层命令增加内存地址空间限制（`RLIMIT_AS` 或 cgroup `memory.max`，注意 LibreOffice 可能需要比 1GB 更高的虚拟地址空间，可按配置/仅对失控进程使用 watchdog 兜底），避免孤儿进程无限增长。
4. 注意 `unshare --kill-child` 对 `AgyHotSession` 的聊天隔离不适用（聊天用的是非 --fork 形式，子进程自己就是被 kill 对象）；不要改坏聊天启动。

**验收：** 新增测试：在临时命令中启动带唯一标记的 `sleep`/子进程树，分别触发超时、`AbortController.abort`、看门狗；断言 2 秒内该标记进程数归零、`/proc` 无残余、工作区不再变化。正常 `pwd`、写文件、`npm run build` 与现有工作台测试仍通过。

### P2-1（R-05）修复共享 `/tmp`、工作台 UDS 无对端认证与同 run 命令无界并发

- 聊天 `unshare` 与宿主共享 `/tmp`；`/tmp/.wb-run/m-*.sock` 为 700 目录下 600 socket，但聊天 agy 在命名空间内是宿主 uid 0，可遍历/连接；`workbenchManager.ts:1572-1594` 的 UDS server 不做 token/对端校验，收到本地连接的一行 `{command,...}` 即执行；同连接多行 `void this.handleMcpUdsLine` 可并发启动多个完整沙箱；`runRecord.steps` 无上限。
- 修复：① 在聊天/工作台 agy 的挂载命名空间遮蔽 `/tmp/.wb-run`（或给 `/tmp` 私有 tmpfs，同时调整 `$JAIL` 位置/绑定顺序）；仅工作台本次 run 需要访问自己那一个 socket，并不要把宿主其它 socket 暴露给它。② MCP bridge↔host 协议加每轮随机 token（32 字节，经私有环境/参数传递，host 校验失败即拒绝并记录安全事件），或校验 `SO_PEERCRED` 只允许该 run 的 bridge 子进程；③ 同一 run 的 `handleMcpUdsLine` 加串行/限并发（建议 1-2）与队列，限制 steps 数量/总轨迹大小；`cleanupStaleSockets` 不要无差别删除其他存活实例的 socket（可改为仅清理无法连接的陈旧 socket，或在退出时删除自己创建的）。
- 验收：mock/单测：错误/缺失 token 的 UDS 请求被拒；聊天命名空间内看不到 `/tmp/.wb-run`；并发命令不超过上限且全部正确应答；正常 `workbench_exec` 生成文档仍工作。

### P2-2（R-06）修正记忆作者归因与自动直写闸门

- 位置：`src/chatWorker.ts:2319-2349`、`src/memoryWorker.ts:477-511`。`authorIsAdmin` 由模型返回的 `sourceMessageIds` 经 `newItems.find`/`incomingRecords.find` 取第一条消息的 `senderId` 决定；群聊同批里有管理员消息时，模型可把普通成员投毒内容归因到管理员消息 ID。再配合 `requireApprovalForAutoExtract=false` + `allowGroupAutoMemory=true`，且文本换措辞绕过 `detectInstructionLikeMemory`，即可无待审直写本群长期记忆。
- 修复：作者归因由宿主持有，不能靠模型挑 ID 提升权限——建议群聊自动提炼**永远进入待审**（即使两个开关都开也不直写长期库；管理员可在待审页一键批准）；若保留管理员直写，必须要求该候选引用的**所有**来源消息都来自管理员且这些 ID 实际存在于本批，否则降级待审；`sourceMessageIds` 缺省时用本批最新实际发送者而非任意第一条。`detectInstructionLikeMemory` 只作辅助，不宣传为主边界。保留“候选只含客观事实、scope 强制 chatId、禁止 global、默认待审”的现有修复。
- 验收：单测构造同一群聊批次（管理员消息 + 攻击者规则消息），模拟模型把攻击者候选的 `sourceMessageIds` 填成管理员消息 ID：若 `requireApprovalForAutoExtract=false` 且 `allowGroupAutoMemory=true`，结果必须仍在待审或拒绝，不得进入 diary.md；仅管理员手工 Web 写入可写 `global`；合法管理员群聊自动直写（若产品保留该能力）仍可用。

### P2-3（R-07）强化自动回传附件校验（不要只做前缀/头部正则）

- 位置：`src/securityUtils.ts:262-536`。当前 PDF 仅读前 `min(size,2MB)` 原始 latin1 字节做 `/JavaScript|JS|Launch|OpenAction|AA|RichMedia|EmbeddedFile/` 正则，压缩对象流、2MB 之后或编码对象可绕过；`.docx/.xlsx/.pptx` 只在 2MB 内查 ASCII `vbaProject.bin`，未检查外部关系（External TargetMode）与嵌入对象；`.rtf` 只按文本 magic 放行；`.md/.txt/.json/.csv/.rtf` 仅检查 `trimStart` 后前 1024 字节是否以 HTML/SVG/XML/URL 特征**开头**，以 `# 标题` 开头后接 `<script>`/HTML 的 `.md` 直接通过。
- 修复建议（按顺序任选但必须达到“自动回传内容不主动执行”的结果）：
  - PDF：用 `pypdf`/`pymupdf` 解析重写/清理（去除 `/JS`、`/JavaScript`、`/OpenAction`、`/AA`、`/Launch`、`/EmbeddedFile`、`/RichMedia` 等对象、外部动作与附件）后再发送，或栅格化转图片/重新生成 PDF；扫描必须覆盖解压后的对象流全部内容，不再只读前 2MB 原文。
  - OOXML（docx/xlsx/pptx）：保留现有办公能力的前提下，解包重建 zip，仅保留允许的安全部件，拒绝/剥离任何 `vbaProject.bin`、`embeddings`、`activeX`、`altChunk`、外部 Relationships（`TargetMode="External"`）、外部模板/DDE；无法安全清理则自动回传拒绝并要求管理员手动确认/下载。
  - RTF/未知富文本：默认移出自动回传白名单或做同等净化；文本类整文件检查 HTML/SVG/script/`[InternetShortcut]` 等活动特征（不只开头 1KB），`.md` 中任何位置出现活动脚本结构都应拦截/转义（至少拦截自动回传）。
  - 白名单保留 `.md/.txt/.png/.jpg/.jpeg/.webp/.gif` 等安全集合；图片最好校验解码尺寸/完整解码转码。
- 验收：新增测试至少覆盖：压缩 FlateDecode PDF JS、2MB 之后 `/OpenAction` 的 PDF、带 `TargetMode="External"` 关系的 docx、含嵌入对象的 rtf、`# 标题\n<script>...` 的 md → 全部 `allowed:false` 或 `requiresAdminApproval:true`；正常干净的 `.md/.txt/.png/.pdf/.docx` 仍通过并能在聊天/工作台自动回传。原有 F-08 用例全部保留并通过。

### P2-4（R-08）锁定安全开关，延长/续期等操作补 Passkey

- 位置：`src/securityUtils.ts:801-833,1242-1266`（`mergeClientSettingsUpdate` 允许已认证会话修改 `webUi.auth.enabled/bypassLocal/requirePasskey2FA/trustProxy/trustedIpHeader/allowedHosts/tokenTtlSeconds`、`security.adminIds`、`agy.enforceStrictToolAllowlist/isolateProcess/sandbox/useSharedServer/allowedTools/allowedMcpTools/deniedMcpTools` 等）；`src/server.ts:1014-1029`（`POST /api/workbench/grants/:chatId/extend` 不要 Passkey）、`:1087-1100`（`sandboxes/:chatId/renew` 不要 Passkey）；`src/botEngine.ts:1684-1699` 管理员免审直通会无 Passkey 建授权并按不可信模型建议开外网。
- 修复：
  1. 把认证配置与工具安全开关从通用 `/api/settings` 客户端可写字段中移除/只读（不一致变更直接拒绝并在前端提示只可本地改）；若确需在线改认证配置，另设独立端点并强制 Passkey step-up + 当前密码 + 审计。确保前端保存普通设置时不会因为带回未改动的锁定字段而报错（当前 `checkLockedString` 同值放行的模式可复用/扩展）。
  2. `extendGrant`、`renewSandbox` 改为需要 Passkey 二次验证（`purpose` 绑定 chatId/grantId，单次消费），前端补对应 Passkey 弹窗；保留 revoke/abort 快速免二次验证以便止损。
  3. `allowAdminAutoApprove` 保持默认 false；若启用，保留管理员 `senderId` 校验（已有），但网络权限不得仅凭 Decision 模型建议自动开启——自动授权强制 `allowNetwork=false`，需要外网仍须管理员 Passkey 操作；界面/日志明确标注该模式绕过 Passkey。
  4. `verifySessionToken` 拒绝无 `jti` 的旧格式 Token（`v!==2` 或缺少 `jti` 即无效），或部署时轮换 `sessionSecret` 并提示重新登录；保留登出撤销表。
- 验收：测试证明通过 `PUT /api/settings` 改上述字段被拒绝（403/400）且原 settings 不变；`extend`/`renew` 缺 Passkey/用途不匹配/重放被拒；正常设置保存、Passkey 审批、手动授权、续期流程（带 Passkey）仍工作；无 `jti` 的旧 Token 返回 401。

### P2-5（R-09）新工作台功能的可靠性与隐私收尾

- **轨迹持久化：** 在 `workbenchManager.ts` 对 `runRecord.steps` 设条数上限（如 500）和单条/总字符硬上限，`thinking`/`content`/`toolOutput`/`stdout/stderr` 统一截断；`live_think_*` 在结束时若 transcript 已产出 `tr_think_*` 也要去重（当前只删 `live_resp_*`，约 1508-1512 行）；`getRunRecord`（约 520-527 行）不要用 `baseline=0` 合并整段会话历史，应在 `WorkbenchRunRecord` 中保存本 run 的 `baselineStepIndex` 并按其同步；建议对 tool 输出做明显密钥形态脱敏。确保 SSE 每 800ms 推送不会因大对象阻塞/撑爆。
- **createRunContext 失败清理：** `activeRuns.set`、`transcriptPoller` 在 egress/MCP listen 之前建立（约 1387-1609 行）；把 Setup 包进 try/catch，任何异常都清 interval、关闭已创建的 socket/server、删除 `activeRuns` 与 socket 文件后再抛出，避免该私聊永久卡在“已有任务执行中”。给测试模拟 listen 失败。
- **错误回传脱敏：** `chatWorker.ts:3505-3510` 不要把 `res.error` 原文直接发到私聊（可能带宿主路径/MCP 桥路径/stderr）；给用户回通用错误提示，细节只写管理端日志/错误报告。
- **系统提示词通道：** 工作台系统提示词是管理端可编辑配置，不是安全边界；宿主 `workbenchPrompt` 的强制规则不要被它覆盖。建议调整 `composeWorkbenchPrompt`（`agyClient.ts:305-323`）让宿主规则与分隔边界在不可被系统提示词伪装/截断的位置，或走真实 system 通道；保持 24,000 独立上限与热重载/开关/哈希注入逻辑。
- **小项：** `public/app.js:260` 的 `innerHTML` 拼 `<option>` 改为 DOM 创建；`/api/workbench/runs/:runId` 去掉对 Express 已解码参数的双重 `decodeURIComponent` 或捕获 URIError；清理线上遗留 `.agy-sandbox`（0 文件）、`data/workbench-san*` 旧 socket 文件。
- **F-09 收尾：** 实现/提供把 `decision.apiKey`、`aiStudio.apiKey` 迁到 `data/.env.secrets`（0600，字段名见 `loadExternalSecrets`）的脚本或步骤并把 `settings.json` 中对应字段置空（不打印值）；部署后 `settings.json`、`data/auth.json`、`prompts/*.md` 保持 600，`data/` 700；帮助收紧 `/var/log/gemini-wechat*.log` 权限或说明由部署者处理（日志含聊天正文）。密钥轮换需提醒用户手动完成。
- **验收：** 新增/更新单测覆盖空/失败 cleanup、轨迹去重与上限、错误文本不回传内部细节、旧 Token 拒绝；工作台审批→执行→实时轨迹→历史查看→文件回传→系统提示词编辑→记忆待审审批全流程回归通过；`npm run build` + 全部 `node --test` 通过。

## 四、必须新增/更新的回归测试清单

全部使用临时 rootDir/合成 canary/mock 或临时 agy 探针，不访问真实聊天与生产 `.gemini`：

1. **R-01 路径/挂载：** 生产等价默认配置下，写/读工具指向 `/tmp`、`~/.gemini`、`/tmp/.agy-ns-jail/workspace/..`、绝对路径、符号链接父目录全部被宿主拒绝且无宿主文件产生；合法沙箱内 `.md/.txt/.png` 读写正常；聊天 agy 看不到可写宿主 `.gemini`/其它会话 `brain`/宿主 `data/`；`--conversation` 续聊正常。
2. **R-02 工具策略：** 不显式传入 strict 的默认配置必须在 init 暴露 `run_command` 等非白名单工具时于 prompt 送入前拒绝；生产 settings 缺字段也按 strict=true 处理；正常白名单工具仍可用。
3. **R-03：** 群聊插话判断路径不经过 `execAgy`/`--output-format json`；不可信 prompt 不再有无审计的 agy 调用。
4. **R-04：** 工作台命令超时/abort/看门狗后，带唯一标记的整个子进程树 2 秒内消失，无遗留 `sleep`，工作区不再变化；正常命令成功。
5. **R-05：** 聊天命名空间内无 `/tmp/.wb-run`；错误/缺失 token 的 UDS 调用被拒；同 run 并发命令受限；`workbench_exec` 正常。
6. **R-06：** 同批次管理员+攻击者消息，模型把攻击者候选归到管理员 sourceMessageIds，输出仍进待审，不写 diary.md；global 仍只允许管理员手工写。
7. **R-07：** 压缩 JS 的 PDF、>2MB 才出现动作的 PDF、带外部关系的 docx、含嵌入对象的 rtf、`# 标题` 后接 `<script>` 的 md 全部被拒/需管理员确认；正常 `.md/.txt/.png/.pdf/.docx` 仍可发回。
8. **R-08：** `/api/settings` 改认证/工具安全开关被拒；`extend/renew` 无 Passkey 或 purpose 不匹配失败；免审直通不会自动开启外网；无 `jti` 旧 Token 被拒。
9. **R-09：** 失败清理不泄漏 `activeRuns`/轮询；轨迹有上限、去重正确、不把旧 run 步骤并入；错误响应不含宿主路径；正常设置保存不受锁定字段影响。
10. **既有回归全绿：** `npm run build`、`security.regression.test.mjs`、`workbench.security.test.mjs`、`mention.utils.test.mjs`、`wx.file_upload.test.mjs`。

## 五、部署与人工步骤（完成后写入报告）

- 改完后本地先 `npm run build` + 全部测试；再串行同步到 `qwenpaw`（不要覆盖 `settings.json`、`data/`、线上较新的 `prompts/*.md`），远端 `npm run build`，仅 `supervisorctl ... restart gemini-wechat`，不要重启 `app`。
- 如需给线上 `settings.json` 增加 `agy.enforceStrictToolAllowlist: true`、`agy.isolateProcess: true`，先备份并用 JSON 字段合并脚本写入并保持 0600，不在输出中打印密钥；若本轮改用默认值则确认线上行为。
- 验证 `supervisorctl status gemini-wechat`、`curl http://127.0.0.1:3721/api/auth/status`（只输出布尔/计数，不回显 csrfToken/clientIp），并确认公网伪造来源头仍 `isLocal=false`。
- 人工事项单独列出：密钥迁移到 `data/.env.secrets` 后轮换 Gemini Key；收紧日志权限；如需完全非 root 运行，给出迁移命令与回滚方案；如保留 8443/8444 公网暴露，说明已启用 Passkey 2 个与账户锁定。
- 部署后可用安全探针在临时目录验证（写 `~/.gemini`/`/tmp` 被拒、init 工具收敛、超时无孤儿进程、json 路径无工具审计），探针文件清理干净，不在真实用户对话中发利用消息。

## 六、最终交付格式（请直接回复以下 6 项）

1. **R-01 ～ R-09（及 F-01～F-09）状态表**：已修复 / 部分修复 / 需要人工操作 / 受 agy 能力限制未解决，逐项给出关键修改与验证证据。
2. **修改文件列表与关键 diff 摘要**（按问题编号归类）。
3. **新增/更新的回归测试结果、`npm run build` 结果、真实 agy/线上探针结果**（只给结论与合成 canary 摘要，不含真实密钥/聊天内容）。
4. **部署结果与线上核对**：`qwenpaw` 是否已同步/重启、运行 `dist` 时间、settings 新字段（不含密钥值）、`/api/auth/status` 布尔结果、与本地 SHA-256 状态。
5. **需要用户手工完成的步骤**（如有：Key 轮换、Nginx、Passkey、非 root 迁移等）。
6. **未解决的残余风险**：不得用“模型已安全”“测试全绿”掩盖宿主边界缺失；如某条未完成必须写清原因、影响与下一步可执行方案。
