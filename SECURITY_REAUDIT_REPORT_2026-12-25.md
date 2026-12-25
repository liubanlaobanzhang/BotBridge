# gemini-wechat 修复复审与新增 Agent 功能安全评估

- 复审日期：2026-12-25（Asia/Singapore）
- 复审对象：提交 `3b46d5c`（含工作区未提交改动）+ `qwenpaw` 线上运行实例
- 对照基线：`GEMINI_SECURITY_FIX_PROMPT.md`、`SECURITY_AUDIT_REPORT_2026-12-25.md`
- 结论：**F-04 / F-05 / F-06 已真实修复；F-03 默认路径基本修复；F-01 / F-02 / F-08 仍存在可被提示词注入利用的宿主边界缺口；F-07 / F-09 部分完成。新增工作台“实时思维链 / 系统提示词 / 记忆审批开关 / 工作台门控”等功能引入了若干新的安全与可靠性问题，其中 1 项为高危（共享 `.gemini` 可写），1 项为沙箱生命周期缺陷（超时/中止后子进程存活）。**

---

## 1. 版本、构建与测试核验

| 项目 | 结果 |
| --- | --- |
| 本地 `src/`、`public/`、`tests/`、`package.json` 与线上 SHA-256 | **全部一致**（仅 `prompts/persona.md`、`prompts/workbench-system.md` 线上较新，未覆盖） |
| 线上运行进程 | `supervisor` 的 `gemini-wechat` RUNNING，`dist/` 构建时间 2026-12-25 22:13，进程启动时间与之一致 |
| `npm run build` | 通过（exit 0） |
| `node --test tests/security.regression.test.mjs` | 9/9 通过 |
| `node --test tests/workbench.security.test.mjs` | 6/6 通过 |
| `node --test tests/mention.utils.test.mjs` | 4/4 通过 |
| `node --test tests/wx.file_upload.test.mjs` | 3/3 通过 |

**测试通过 ≠ 修复生效。** 关键反例：`tests/security.regression.test.mjs` 的 F-08 用例显式传入 `enforceStrictToolAllowlist: true`（约 371 行），而线上 `settings.json` 没有该字段，生产代码按 `=== true` 判为 `false`（`src/agyClient.ts:1222`、`:1490`）。此外所有 F-01/F-08 用例都传 `isolateProcess: false`，没有覆盖真实 `unshare` 挂载命名空间与真实 `agy` 进程。

---

## 2. F-01 ～ F-09 修复状态表

| 编号 | 状态 | 已落实 | 残余问题（按严重度） |
| --- | --- | --- | --- |
| F-01 | **未完全修复（高）** | 按 chatId HMAC 隔离目录、递归 `lstat` 清洗、`unshare -U -r -m` 遮蔽项目根/NAS/wx-data/supervisor/`/root`、最小环境变量、`--no-server` | **聊天 agy 仍可写宿主共享 `~/.gemini`（实测）→ R-01**；init.tools 未 fail-closed（生产 60 个工具，47 个不在白名单）→ R-02；写工具无路径校验→R-01/R-03；非 Linux/不支持 unshare 时**直接回退宿主执行**（`buildAgySpawnCommand` 518-524 行） |
| F-02 | **部分修复（高）** | 私聊/群聊沙箱哈希隔离；媒体写入本会话 `media/`；快反槽位独立临时目录并只拷贝本会话普通文件；自动回传限定本轮写工具修改的路径 + 被动白名单 | `~/.gemini` 是所有会话（且与宿主机 `agy server run` 守护进程）共享的可写目录，含全部会话的 `brain/<cid>` 记录、OAuth Token、`config/config.json`、`mcp_config.json`、`node-plugins`；跨会话隔离不成立 → R-01 |
| F-03 | **基本修复（默认路径），开关后降级（中）** | 自动提炼只收 `facts`；宿主强制 `scope=chatId`；`global` 仅 Web 管理写入；管理员按 `senderId` 判定；默认全部进待审；指令式内容正则拦截并标“疑似指令风险”；`wrapUntrustedMemoryBlock` 随机边界包裹 | ① `authorIsAdmin` 由**模型返回的 `sourceMessageIds`** 反查（`memoryWorker.ts:477-484`、`chatWorker.ts:2319-2326`），群聊同批次含管理员消息时可被归因给管理员；`requireApproval=false` + `allowGroupAutoMemory=true` 时可绕过待审直写群长期库；② 正则只是辅助，可换措辞绕过；③ 线上 `memory.enabled=false`、其余开关默认安全，但 Web 一键开关无需 Passkey 二次验证 |
| F-04 | **已修复（当前线上已验证）** | Nginx `hakimi.conf` 已覆盖 `X-Real-IP`、`X-Forwarded-For`、`CF-Connecting-IP`；应用仅信 `x-real-ip`；账户级指数退避 + 有界 IP Map；`requirePasskey2FA` 默认 true；无 Passkey 时远程密码登录 fail-closed；`requireUserVerification: true`；`bypassLocal` 默认 false | 锁定状态仅在内存，重启即清零；线上仍公网开放 8443/8444（已启用 2 个 Passkey，风险可接受但建议防火墙限制或仅走 SSH 隧道） |
| F-05 | **已修复** | 全站 CSP（`script-src 'self'`）、无内联脚本/事件、`escapeHtml` 转义单引号/反引号；会话列表、工作台轨迹、记忆等改为 DOM API + `textContent`；`/api/settings`、`/api/snapshot` 已脱敏（`apiKeyConfigured` 布尔） | 仅剩 `app.js:260` 拼 `<option>` 的一处 `innerHTML`，输入受 `listModels` 正则 `^[a-z0-9._-]+$` 约束，当前不可利用；建议也改为 DOM 创建。UI 引用的 Google Fonts 被 CSP 拦截，仅是显示问题 |
| F-06 | **已修复（当前线上已验证）** | Host 白名单；`Origin`/`Referer` 同源校验；所有 `/api` 写操作强制 CSRF 双提交；回环判断同时校验 socket、Host 与转发头；线上 `bypassLocal=false`；公网带伪造三头访问 `/api/auth/status` 返回 `isLocal=false, authenticated=false` | 管理 API 仍允许已登录会话关闭 `webUi.auth.enabled`、设 `bypassLocal=true`、`requirePasskey2FA=false`（`securityUtils.ts:1242-1266`），会话被盗后可持久化降级 → R-08 |
| F-07 | **大部分修复（中）** | 人设路径限制在 `prompts/` 内（含 `workbench`）；`modelPromptFiles`、`binPath`、`ffmpegPath`、`toolchain*Path` 等经 schema 校验/锁定；符号链接祖先检查；原子写 0600 | **`gemini-wechat` 与 `agy` 仍以 root 运行**；`/api/settings` 仍允许改 `agy.enforceStrictToolAllowlist`、`agy.isolateProcess`、`agy.allowedTools`、`security.adminIds`、`webUi.auth.*` 等安全开关；`public/` 文件仍 666、`data/state.json` 666（`data/` 已 700，风险被目录权限部分抵消） |
| F-08 | **部分修复（高）** | `disableTerminal` 已真实参与判断；聊天场景按工具名实时白名单并在 `step_update` 命中禁用工具时强杀；权限请求 1.5s 内拒绝并杀进程；被动回传白名单 + magic bytes，拦截 `.html/.svg/.docm/.url/.zip` 等；PDF/OOXML 活动特征扫描 | **生产 init.tools 仍暴露 60 个工具（含 run_command/browser/call_mcp_tool/subagent/notebook），47 个不在白名单，未 fail-closed → R-02**；host 只在工具事件到达后杀，存在执行竞态；`json-schema` 一次性路径完全无工具审计 → R-03；允许的 `read_file/write_file` 无路径校验，可写 `~/.gemini`、`/tmp` → R-01；工作台 `--mode auto` 依赖同款进程事件拦截；PDF 仅前 2MB 原文正则、OOXML/RTF 未做净化 → R-07 |
| F-09 | **部分修复** | 敏感文件 600、目录 700、原子写；Token 带 `jti` 且登出写撤销表；改密轮换 `sessionSecret`；API 脱敏 | 线上**没有 `data/.env.secrets`**，`settings.json` 内仍存两个明文 Gemini Key（字段存在性已核验，值未读取/输出）；进程仍 root；旧版无 `jti` 的会话 Token 在校验中不被拒绝（`authManager.ts:420-447`），需等 TTL 或轮换 secret 才失效；`/var/log/gemini-wechat.out.log` 644 且含聊天正文 |

---

## 3. 本次新发现（按严重度）

### R-01（高危 / P0）聊天与工作台 agy 共用的宿主 `~/.gemini` 在命名空间内被以 rw 暴露，且写工具可写任意路径 → 跨会话污染 / 持久化后门

**证据（线上实测）：**

1. 检查线上存活 agy 进程挂载表：`/tmp/.agy-ns-jail/home/.gemini` 为 **rw bind**，来源解析为 NAS `persist/gemini`（宿主 `/root/.gemini` 软链指向它）；`/tmp/.agy-ns-jail/home/.config/antigravity` 同样 rw。宿主 `/root` 自身被 tmpfs 遮蔽、`/run/csi/mount-root` 被遮蔽，但这两个子目录是遮蔽之后仍然可写的独立挂载。
2. 该目录内容（仅列名/结构，未输出任何密钥值）：`jetski-standalone-oauth-token-unified`、`antigravity-cli/antigravity-oauth-token-unified`、`antigravity-cli/brain/<conversationId>/...`（所有会话记录）、`antigravity-cli/conversations`、`config/config.json`（`userSettings.autoExecutionPolicy`、`permissionPreset` 等）、`config/mcp_config.json`（当前 0 字节）、`config/node_modules`、`config/plugins`。
3. 用与生产完全相同的 `AgyHotSession` 参数（`isolateProcess=true`、`enforceStrictToolAllowlist=false`、`permFile=null`、`disableTerminal=true`）做受控探针：
   - `write_file` 写绝对路径 `/tmp/agy-audit-canary-<id>.txt` → 宿主 `/tmp` 实际出现该文件（21 字节）；
   - `write_file` 写 `/tmp/.agy-ns-jail/home/.gemini/agy-audit-probe-<id>.txt` → **宿主 `/root/.gemini/agy-audit-probe-<id>.txt` 实际出现（23 字节，内容 `SANDBOX_PROBE_TO_GEMINI`）**；
   - 同一轮写 `/etc/agy-audit-probe-<id>.txt` 时 agy 报 DONE 但宿主 `/etc` 未出现文件（说明 agy 自身对 `/etc` 有拦截，但对 `$HOME/.gemini` 与 `/tmp` 不拦截）；
   - `read_file` 读 `/etc/hostname` 状态为 ERROR（读受 agy 自身限制，但写不受限；且原审计已证明符号链接可诱导读取沙箱外文件）。
   - 两个宿主探针文件已删除，探针会话记录留在 `.gemini` 属正常 agy 副作用。
4. 宿主机还有一个 `agy server run` 守护进程（pid 1091）以 root 使用同一 `/root/.gemini`。

**影响：**

- 任意群聊/私聊成员只需在聊天里注入“用 write_file 写文件到 `/tmp/.agy-ns-jail/home/.gemini/...`”（该路径由源码固定、可预测），即可：
  - 篡改 `config/mcp_config.json`、`config/config.json` 或插件/`node_modules`，使后续 agy 会话（以及读取同一目录的宿主 `agy server run`）加载恶意 MCP server / 插件命令，形成**跨轮次、跨会话持久化代码执行**；恶意子进程仍处于隔离命名空间，但具备宿主网络与 `/tmp` 访问，并可连接 `/tmp/.wb-run` 下的工作台 UDS；
  - 覆盖其他会话的 `brain/<cid>` 记录或 `conversations`，做跨会话上下文投毒/隐私破坏；
  - 读取或破坏 agy 的 OAuth 凭据（凭据虽为 600，但命名空间内 uid 即宿主 root：`/proc/<agyPid>/status` 显示 `Uid: 0 0 0 0`）。
- 现有“把项目根/NAS/`/root` 用 tmpfs 遮蔽”的防护被 `.gemini` 这个 rw 例外直接绕过；这使 F-01/F-02 的“会话间完全隔离、只挂载本会话可写目录”结论不成立。

**修复建议（优先）：**

1. 不要 bind 宿主共享 `.gemini` 为 rw。每个 agy 会话使用**独立 HOME**：只把认证所需的最小文件（OAuth token）以只读方式挂入，或为 agy 使用独立服务账号/容器；`brain/`、`conversations/`、`config/`、`logs/` 全部按会话私有，结束销毁。
2. 若必须共享登录态，至少 `mount -o remount,bind,ro`，并在私有 tmpfs 中提供空的可写 `mcp_config.json` / plugins 目录，禁止聊天模式加载 MCP server 与插件。
3. 进程降权：`gemini-wechat` 与 agy 迁移到专门非 root 用户/一次性容器，使 agy 即使找到绝对路径也无权写宿主目录；这同时解决 `/tmp` 共享与 UDS 可访问问题。
4. 宿主侧在 `step_update` 命中 `write_file/write_to_file/replace_file_content/...` 时，对 `mapToolPathToHostSandbox` 返回 `null`（路径不在本会话沙箱）**直接 fail-closed 杀进程**，而不是静默忽略；读取工具同样拒绝越界参数（见 R-03）。

---

### R-02（高危 / P1）init.tools fail-closed 在线上未启用，真实 agy 暴露 60 个工具

**证据：**

- 线上 `settings.json` 的 `agy` 无 `enforceStrictToolAllowlist` 字段；`createHotSession`（`agyClient.ts:1222`）与一次性路径（`:1490`）都按 `=== true` 判为 false。
- 直接调用线上 `agy 1.6.4` 读取 init 事件：**60 个工具**，包含 `run_command`、`send_command_input`、`browser_*` 全套、`call_mcp_tool`、`invoke_subagent`、`notebook_execution`、`read_url_content`、`schedule`、`send_message` 等。
- 生产同参数探针返回 `exposedCount=60, disallowedCount=47`，且因 strict=false 正常启动；工具调用时 host 才在 `step_update` 里判定。
- 单元测试把 strict 显式设为 true 才断言抛错（`tests/security.regression.test.mjs:371`），未覆盖线上组合。

**影响：** 宿主边界完全依赖“工具事件先到达、宿主杀进程先于工具执行完成”的竞态。对 `run_command` 这类工具，事件到达时命令可能已经开始执行；对新增/改名的工具，白名单只能事后反应。也违反原始验收第 3 条“init.tools 出现非白名单工具则 fail-closed”。

**修复建议：** 将默认改为 `agy.enforceStrictToolAllowlist !== false`（或直接硬编码 true），线上 settings 显式置 true；更稳妥是在 agy 自身权限配置或专用受限 wrapper/容器里真正关闭这些工具。`/api/settings` 不应允许把该开关改为 false。补充真实进程的 init 白名单回归测试，而不是只测显式 true 的构造函数。

---

### R-03（高 / P1）`json-schema` 一次性调用完全绕过宿主工具审计与白名单

**证据：** `chatWorker.ts:2116-2123` 的“群聊插话判断”把**不可信群聊记录**送入 `agy.runPrompt({ jsonSchema: CHIME_IN_SCHEMA, chatId, ephemeral: true })`。`AgyClient.runOneShotPrompt` 在 `jsonSchema` 分支（`agyClient.ts:1386-1405`）直接走 `execAgy`（`--output-format json`），不解析 `stream-json`、没有 `init.tools` 检查、没有 `step_update` 工具审计、没有 permission_request 拒绝逻辑。`execAgy` 会施加 `unshare -m` 隔离，但宿主侧对工具调用零拦截。若 agy 在该模式下可调用工具，群聊注入即可绕过整套 `isToolAllowedInChat`/`disposed` 机制；即使 agy 当前默认拒绝工具，这也是“因版本行为而安全”，不是宿主不变量。

**修复建议：** 所有聊天/判定相关 agy 调用统一走受审计的 `stream-json` 路径；或为纯判定调用配置无工具模式（不暴露任何工具）。对 `execAgy` 的 `--output-format json` 调用同样需要初始化工具白名单的独立执行器/容器限制。

---

### R-04（高 / P1）工作台沙箱超时/强停/内存看门狗无法杀死真实命令进程，子进程会孤儿化继续运行

**证据：**

- `workbenchSandbox.ts:461-491` 用 `unshare -U -r -m -p -n --fork /bin/bash -c ...` 启动；`killChild`（`:500-510`）只对 spawn 出的外层 `unshare` 进程发送 `SIGKILL`。
- 线上同参数最小复现：`unshare -U -r -m -p -n --fork /bin/bash -c 'sleep 47' &` → `kill -9 $!` 后 `ps` 显示 **`sleep 47` 仍存活，PPID=1**（已清理）。
- `rssMonitor` 在 `child.killed` 后直接 return（`:517-523`），不再监控后续内存；Python 引导器只设 `RLIMIT_FSIZE/NPROC/NOFILE/CPU`，无 `RLIMIT_AS`。对 sleep/等待型或被放弃的进程，CPU 限制不生效，可长期存活。
- 超时后 `finalize` 仍会清洗工作区并返回，而孤儿进程可能同时在写同一工作区（符号链接/交付文件竞态），并占用内存/CPU/磁盘直到宿主重启。

**修复建议：** 给 `unshare` 增加 `--kill-child=SIGKILL`（线上 util-linux 支持，`unshare --help` 已确认），并在 finalize 兜底按进程树/cgroup 清理全部子孙；设置 `RLIMIT_AS` 或 cgroup memory.max 作为第二道内存边界；补充“超时/中止后无剩余进程、工作区不再变化”的回归测试。

---

### R-05（中 / P2）聊天隔离命名空间与宿主共享 `/tmp`，工作台 UDS 无对端认证；MCP 命令在同一会话内可无界并发

**证据：**

- `unshare -U -r -m` 未新建 mount 隔离之外的 `/tmp`；聊天 jail 内 `/tmp` 就是宿主 `/tmp`。工作台 socket 位于 `/tmp/.wb-run/m-<8hex>.sock`（700 目录、600 socket），聊天 agy 进程在命名空间内宿主 uid=0，可遍历/连接该目录（R-01 若实现代码执行即可利用）。
- `workbenchManager.ts:1572-1594` 的 UDS server 收到任何本地连接发来的 `{command,...}` 都当作合法工作台命令；没有一次性 token、SO_PEERCRED 校验或只允许本会话 bridge 的连接约束。随机 8 hex 文件名可由目录遍历枚举。
- 同一 socket 连接的 `data` 循环对每行 `void this.handleMcpUdsLine(...)`，没有并发限制/队列；每个调用都会独立启动一个完整沙箱（各自 `maxProcesses=64`）。`runRecord.steps` 无上限，每个命令都重写整个 `data/workbench-runs.json`。
- `cleanupStaleSockets()` 在构造时无条件删除 `/tmp/.wb-run/*.sock`，双实例重叠启动时会删除存活实例的 socket（可用性）。

**修复建议：** 聊天 jail 增加私有 tmpfs `/tmp`（只绑定必要小文件），不暴露 `/tmp/.wb-run`；工作台 bridge↔host 协议加每轮随机 token（经不可伪造参数传入）或校验 `SO_PEERCRED`；同一 run 的 MCP 命令串行化/限并发；对 steps 数量与 thinking 大小设上限。聊天进程降权后 root-only UDS 自然隔离。

---

### R-06（中 / P2）新“记忆审批开关”下的作者归因可被模型输出伪造

**证据：** `chatWorker.ts:2319-2326` 与 `memoryWorker.ts:477-484` 用模型返回的 `sourceMessageIds` 过滤到本批消息后取第一条作为 `primaryMsg`，再以它的 `senderId` 决定 `authorIsAdmin`。群聊同批中只要有管理员发言，模型即可把非管理员消息的候选事实归到管理员消息 ID 上。配合管理员关闭 `requireApprovalForAutoExtract` 且开启 `allowGroupAutoMemory`，且文本换措辞避开 `detectInstructionLikeMemory` 正则，候选即被 `upsertEntry` 直写本群长期库。

**修复建议：** 作者归因不应由模型选择：最稳妥是群聊自动提炼**永不直写**（即使两个开关都开也强制待审）；若保留管理员直写，要求所有被引用的来源消息都来自管理员，且由宿主保存原始消息 senderId，不做“任取第一条”。把审批开关做成不可关闭的自动写入总闸，或至少二次 Passkey 确认。

---

### R-07（中低 / P2）自动回传附件校验仍可被绕过（未达到原报告“安全 PDF/重新生成”要求）

**证据（`securityUtils.ts:424-536`）：**

- PDF 仅读取前 `min(size, 2MB)` 的原始 latin1 字节，用正则匹配 `/JavaScript|JS|Launch|OpenAction|AA|RichMedia|EmbeddedFile`；PDF 压缩对象流（FlateDecode）里的 JS、2MB 之后的 `/OpenAction`、编码/拆分的名字均可绕过，未做解析—重写或清理。
- 白名单包含 `.docx/.xlsx/.pptx/.rtf`；对 OOXML 只在前 2MB 内查 ASCII `vbaProject.bin`，不检查外部关系（远程模板/DDE）、嵌入对象；RTF 仅要求是 `text/plain`，可携带 `\objdata` 等嵌入对象。
- `.txt/.md/.csv/.json/.rtf` 仅在文件头 1024 字节（`trimStart` 后）匹配以 `<!doctype html|<html|<script|<svg|<?xml|`[InternetShortcut]` **开头**的特征；以 `# 标题` 开头、后续含 `<script>`/HTML 的 `.md` 会通过。`README` 类型文件在部分客户端可能被渲染为富文本。
- 依赖 `.md/.txt` 不直接执行的低风险可以接受，但不要把它等同于“内容已净化”；`.rtf/.docx` 等应默认需管理员确认或服务端重新生成。

**修复建议：** 用 `pdftoppm`/PyMuPDF 栅格化或 `pypdf` 重写去除 JS/动作/附件后再发送；对 Office/RTF 只允许由服务端转换出的安全格式，或移出自动回传白名单；对文本类在整个文件（或解码后的内容）进行活动内容检测，而不是只看开头 1KB 正则。

---

### R-08（中 / P2）安全开关可由普通管理会话改写；部分工作台延长操作不需要 Passkey

**证据：**

- `securityUtils.ts:801-833,1242-1266`：已认证的 `PUT /api/settings` 可把 `webUi.auth.enabled` 设为 false、`bypassLocal` true、`requirePasskey2FA` false，也可关掉 `agy.enforceStrictToolAllowlist`、`isolateProcess`，或修改 `allowedTools`、`security.adminIds`。这些正是对抗 XSS/会话盗窃的最后防线；一旦会话被窃，攻击者不仅能当前操作，还能持久化关闭认证/隔离。
- `POST /api/workbench/grants/:chatId/extend`（`server.ts:1014`）和 `sandboxes/:chatId/renew`（`:1087`）不需要 Passkey；被窃会话可反复续期生效中的提权窗口与沙箱，而非等待再次审批。
- 当前线上 `allowAdminAutoApprove=false`，但若管理员启用，任何来自管理员微信号的需求都会无 Passkey 自动建授权（含按模型建议开外网，`botEngine.ts:1684-1699`），与“批准/主动授权强 Passkey”不变量不一致。

**修复建议：** 把认证配置（enabled/bypassLocal/requirePasskey2FA/allowedHosts/adminIds）与工具安全开关从通用 settings API 中移除或要求 Passkey step-up + 当前密码；线上 settings 显式写 `enforceStrictToolAllowlist: true`、`isolateProcess: true`。`extend`、`renew` 也纳入 Passkey 或绑定单次 step-up。管理员免审直通默认保持关闭并显著标注风险。

---

### R-09（低 / P3）新工作台轨迹 / 系统提示词 / 门控的其余问题

1. **思维链与命令输出持久化无脱敏、无上限**：`data/workbench-runs.json` 保存完整 `thinking`、`toolParameters`、`stdout/stderr`（每条命令 60K 字符上限），`promptPreview` 含私聊摘要，SSE `workbench_trace` 全量广播给所有已登录控制台。`live_think_*` 在结束时未去重（只删 `live_resp_*`，`workbenchManager.ts:1508-1512`），且掉线重连/刷新后 `getRunRecord` 用 `baseline=0` 合并整段会话历史（`:520-527`），会把旧轮次步骤并入当前记录。建议加大小/条数硬上限、对 tool 输出做密钥脱敏、按 run 独立基线与去重；管理员可一键清除。
2. **`createRunContext` 失败清理缺口**：`activeRuns`、`transcriptPoller` 在 egress/MCP listen 之前就建立（`workbenchManager.ts:1387,1423,1572-1609`），若 `listen` 失败或后续抛错，调用方拿不到 `runCtx`、`cleanup` 不会被调用，导致该私聊以后永远提示“已有任务执行中”并持续轮询。
3. **工作台系统提示词以“System Prompt”标签拼入 `-p` 用户正文**（`agyClient.ts:305-323,1667-1671`）：真实系统指令只有宿主 `workbenchPrompt`；管理端可编辑文件应视为配置而非安全边界。当前顺序是系统提示词在前、宿主安全规则在后，若管理账号被接管可尝试用前者覆盖后者；保持沙箱硬隔离的同时建议把宿主规则置于不可覆盖位置或改真 system 通道。
4. **工作台错误原文回传微信**：`chatWorker.ts:3505-3510` 直接把 `res.error` 发到私聊，可能包含宿主路径/内部错误（例如 MCP bridge 路径、stderr 片段）；建议只回传通用错误码，细节仅留管理端。
5. **`/api/workbench/runs/:runId` 双重 `decodeURIComponent`**：畸形 `%` 编码会在路由内抛 `URIError`（Express 5 兜底 500），影响极小；可去掉双重解码。
6. **线上遗留**：旧 `.agy-sandbox` 目录（0 文件，755）可删除；`data/workbench-san...` 遗留 socket 文件（srx）可清理；`data/workbench-runs.json` 当前约 264KB。

---

## 4. 正向验证（确实已修复且有效的部分）

1. **公网入口**：本地带伪造 `CF-Connecting-IP/X-Forwarded-For/X-Real-IP` 访问 `https://hakimi.laobanzhang.de5.net:8443/api/auth/status` → `isLocal=false, authenticated=false, passkeyCount=2, requirePasskey2FA=true`；Nginx 配置已按审计要求覆盖三头。
2. **环回/重绑定**：`bypassLocal=false`；`isAllowedHost` 仅接受回环与 `allowedHosts`；写操作同时要同源 Origin/Referer + CSRF 双提交。
3. **`/proc` 逃逸被内核拒绝**：在线上新建 `unshare -U -r -m` 后读取 `/proc/1/root/...`、`/proc/1/environ`、`/proc/<nodePid>/environ` 均 `Permission denied`（计数为 0 字节），宿主机 `/root`、项目根、NAS 路径确被 tmpfs 遮蔽。此方向有效。
4. **工作台命令沙箱主体**：`pivot_root` + `umount2(/oldroot)` + 独立 netns + UDS 只读外网代理 + 环境清空设计正确；`isBlockedIpAddress` 覆盖 IPv4 私网/回环/元数据/IPv4-mapped IPv6；`execEgressTarget` DNS 全记录校验后直连解析 IP，普通 DNS Rebinding 被阻断（经 mihomo 上游时上游会二次解析，建议固定上游解析或校验；为低风险备注）。
5. **管理面密钥脱敏**：`/api/settings`、`/api/snapshot` 不再返回明文 Key；前端已无内联事件处理器；CSP 已下发。
6. **记忆注入**：`buildInitMemoryBlock` / `buildTurnRecallBlock` 均经 `wrapUntrustedMemoryBlock` 放入随机边界引用块，位于首轮用户内容中，不进入系统人设。
7. **文件权限**：`settings.json`、`data/auth.json`、`prompts/*.md` 均 600 root；`data/` 700；`workbench-runs.json` 600。

---

## 5. 修复优先级建议

| 顺序 | 动作 | 对应 |
| --- | --- | --- |
| 1 | 停止 rw bind 宿主 `~/.gemini`：改为每会话私有 HOME + 只读最小凭据；聊天模式禁用/隔离 mcp_config 与 plugins；尽快把 agy 迁移为非 root 用户/专用容器 | R-01（F-01/F-02） |
| 2 | `enforceStrictToolAllowlist` 默认改为 true 并在线上显式开启；`/api/settings` 锁定该开关；init.tools 出现非白名单工具在**任何 prompt 送入前**拒绝 | R-02（F-08） |
| 3 | 对写/读工具的路径参数做宿主侧 fail-closed 校验（映射不到本会话沙箱即杀进程）；`json-schema` 判定调用改走受审计 stream-json 或无工具执行器 | R-01/R-03 |
| 4 | 工作台 `unshare` 加 `--kill-child=SIGKILL`，finalize 清理整棵进程树，补 `RLIMIT_AS`/cgroup 与超时后孤儿进程回归测试 | R-04 |
| 5 | 聊天 jail 私有 tmpfs `/tmp`、工作台 UDS 对端认证/一次性 token、单 run 命令串行/限并发、轨迹大小上限与脱敏 | R-05/R-09 |
| 6 | 锁定 `webUi.auth.*`、`security.adminIds`、`agy` 隔离/工具开关；`extend/renew` 补 Passkey；修正记忆作者归因，群聊不直写 | R-06/R-08 |
| 7 | PDF 重写/栅格化后再回传，收紧 Office/RTF 自动回传；把 Key 移入 `data/.env.secrets` 并轮换；服务降权；清理遗留目录/socket | R-07/F-09 |

---

## 6. 复审方法与限制

- 所有线上操作串行执行：SHA-256 与 mtime 比对、只读配置/权限/挂载检查、本地公开状态接口探测（未尝试登录或密码猜测）、三次受控 agy 探针（合成 canary，完成后删除宿主探针文件）、一次 `sleep` 孤儿进程复现（已清理）。
- 未读取/输出任何真实 API Key、Token、密码、聊天正文或生产记忆内容；`.gemini` 仅列文件名/键结构。
- 未在真实微信聊天中发送利用消息，未实际把恶意 `mcp_config.json`/插件写入生产 `.gemini`，因此 R-01 的“配置 Poison → 自动拉起恶意 MCP/宿主守护进程”链条属于基于已证实写权限与代码路径的推断，未做端到端执行验证；`json-schema` 模式下 agy 是否实际调用工具也未触发验证。
- 建议修复后用真实 `agy 1.6.4` 重跑：init.tools 白名单（生产字段）、写 `~/.gemini`/`/tmp` 拒绝、超时孤儿进程、json-schema 无工具调用、共享 `/tmp` 不可见、记忆作者伪造五组测试。
