# 项目开发与验收规范

- **每一轮修改后必须同步更新本文件（`AGENTS.md`）**：每次完成代码、配置、脚本、接口、UI、安全边界或部署拓扑变更后，必须在收尾前同步更新 `AGENTS.md` 中对应的模块说明、数据路径、运维命令与已知状态。
- 完成代码或前端页面修改后，验收只需要执行 `npm run build` 确认编译构建通过即可（如涉及安全边界或工作台逻辑，一并运行对应 `node --test` 回归测试）。
- 不要在浏览器中进行检验（不要启动浏览器子智能体、不要打开网页预览或做浏览器端到端检查），除非用户在当次对话中明确要求浏览器检验。
- **目前绝对不要**对远程服务器进行任何的修改及操作，尤其严禁启动 agent-wechat 相关进程。
- 在本地完成一轮修改后，自动询问是否需要 `git commit`。
- **绝对不要覆盖**远程服务器上的 `settings.json`、`data/` 及线上较新的 `prompts/persona.md`。

---

# 当前项目现状总览（`gemini-wechat` / 猫窝）

> 安全约定：本文档不记录任何明文密码、API Key、Bot Token、SendKey、SS 密钥或订阅 Token，敏感配置均引用服务器本地/NAS 配置文件路径（`data/.env.secrets`、`settings.json`、`data/auth.json`）。

## 1. 技术栈与运行形态

- **语言与构建**：TypeScript（ESM，`tsc` 编译到 `dist/`），Node.js v22
- **依赖**：`@google/genai`、`@simplewebauthn/server`、`express` 5、`undici`
- **常用脚本**：
  - `npm run build`：编译 TypeScript 到 `dist/`
  - `npm run start:prod`：`node dist/index.js`（线上 `supervisord` 托管）
  - `npm run test:security`：`node --test tests/security.regression.test.mjs`（15 项安全、R-01~R-08、密钥轮换同步与 Gemini Live 回归测试）
- `node --test tests/workbench.security.test.mjs`（10 项工作台模型规范化、工具白名单、外网拦截、cwd 防穿越、交付文件 diff、系统提示词限长隔离、UDS token 鉴权、轨迹去重/上限、V-01 禁止内置 `search_web` 及私聊联网+工作台单次合并 Decision 测试）
- `node --test tests/audit_2026_12_26.regression.test.mjs`（8 项 MiniMax M4 审计修复回归测试：记忆分层与动态 TTL 及停用长期记忆降级、办公附件判定、Punycode 同形字、DNS fail-closed、外链大小写/尾点与裸 URL、可执行文件扩展/魔数与 AMR 放行、免审直通强制断网、登录 CSRF/Origin、改密校验旧密码、账户锁定 DoS 豁免、待审记忆审批作用域限制）
- `node --test tests/memory.v2.test.mjs`（9 项记忆模块 V2 回归测试：旧版 `diary.md` 无损迁移、分层 Wiki 晋升与 Mem0 UPDATE/DELETE 待审 Diff、混合检索/1-Hop 关系/私聊单向穿透/降级/召回零写盘、Dreaming 快照巩固/指令拦截/一键回滚、`msgId` 水位去重与 HTTP Wiki/Dreaming 路由防穿越、Mem0 ADD→UPDATE 在线流程、per-scope 内存缓存与 mtime/版本失效/深拷贝隔离、prefetched 单次扫描与跨群按需只读单文件及条件跳过、停用长期记忆全链路降级与 `long_term` 按期失效）
- `node --test tests/image_gen.test.mjs`（6 项图片生成 `.generate_image` 临时沙箱与 `wx.autoStartDaemon` 默认关闭回归测试：最小工具白名单与主聊天持续禁用 `generate_image`、`[gen_image]` 标记解析剥离、配额预扣/退还/无限/管理员豁免/清零、隔离挂载路径映射与忽略 `refs/`、超龄临时目录清理）
- `node --test tests/usage_monitor.test.mjs`（7 项 `antigravity-usage-monitor` 对接与实时 TPS 回归测试：回环 URL 校验防 SSRF、`usageMonitor.pluginDir` 只读锁定与令牌脱敏提取、Standalone/CLI 载荷标准化与微信会话名/沙箱 Hash 归因映射、Standalone Token 透传与缓存/`auto` 回退 CLI 及 `botOnly` 4 环境变量硬隔离注入、`/api/metrics/agy-monitor*` 鉴权路由验证、Standalone 混流过滤与告警、`StateStore`/`MetricsStore` 实时输出速度 TPS 计算与分引擎聚合）
- `node --test tests/mention.utils.test.mjs` / `tests/wx.file_upload.test.mjs`：@ 提及与文件上传相关测试（合计 62 项）

## 2. 模块结构（`src/`）

### 2.1 核心入口与线程调度
| 文件 | 职责 |
| --- | --- |
| `src/index.ts` | 进程入口，初始化配置、日志、鉴权、微信/模型客户端、`BotEngine` 与 Express 服务 |
| `src/botEngine.ts` | 主引擎：管理 `wx watch` 事件流、按会话 `worker_threads`（`chatWorker`）、独立记忆巡检线程（`memoryWorker`）、`AgyFastReplyPool` 快反副槽位、额度轮询、每日 `00:20` 沙箱缓存清理，以及工作台审批补跑、检测上报落库（`report_workbench_detection` / `applyDirectWorkbenchDetection`）与执行编排 |
| `src/chatWorker.ts` | 单会话独立工作线程：防抖合并、私聊附件合并等待（默认 3s，可配）、私聊繁忙严格追加（`queuedDirectBatch` / `directEvalInFlight`，**默认不进入备用快反线程**）、私聊单次合并 `gemini-decision` 判定（`evaluateDirectBatchAndWorkbench` 同次请求评估联网搜索 + 工作台需求 + 外网建议，已有授权窗口直接跳过 Decision）、工作台门控（命中待审批时本轮不回复）、上下文压缩/换新、媒体预处理、安全附件回传与工作台结果摘要回写；**记忆首轮与本轮召回同轮单次 `prefetched` 预取，并输出 `[耗时剖析]` 分阶段耗时日志（召回/读盘/向量补算与查询/跨群/模型/入出站附件/外链/发送/Decision/压缩）** |
| `src/decisionWorker.ts` | 独立 `Decision` 子线程：不阻塞主生成线程完成群聊插话、联网、工作台需求及外网建议判定 |
| `src/memoryWorker.ts` | 独立记忆与工作台识别线程：接管全部在线记忆提取（群聊被 `@` 实时触发、私聊短静默聚合触发、群聊定时巡检补漏）、离线 Dreaming 定时（默认 `04:00`）与手动触发 RPC（保留 `check_workbench` 兼容入口，私聊主链路已合并至 `chatWorker`） |

### 2.2 模型与外部客户端
| 文件 | 职责 |
| --- | --- |
| `src/agyClient.ts` | `agy` CLI 封装：支持热挂载 `stream-json`、模型与思考强度规范化（`normalizeAgyModelAndEffort`，遵循 `baseModel-effort` 后缀规则防冲突）、Linux `unshare -U -r -m` 挂载隔离、聊天工具白名单、权限自动拒绝（<2s）、快反副槽位池 `AgyFastReplyPool` 常驻保活（20s 巡检 `startKeepAlive`、全新私有 HOME 槽位 180s 冷启动超时、失败指数退避重试、异步递归清理槽目录），以及工作台专用 `runWorkbenchPrompt`（`--mode auto` + `mcp(workbench/workbench_exec)` + 宿主强杀原生 `run_command`/浏览器/其他 MCP）与独立系统提示词限长组装（`composeWorkbenchPrompt`，系统提示词独立 24,000 字符上限，不挤压任务正文） |
| `src/decisionClient.ts` | Gemini Decision 客户端（线上配置为 `gemini-decision-2`）：插话、联网、记忆/二级记忆 TTL、工作台需求及外网建议、以及图片生成（`need_image_gen`）概率评估 |
| `src/aiStudioClient.ts` | AI Studio API（Interactions）替班/辅助客户端 |
| `src/dshClient.ts` | `dsh-tui`（DeepSeek）替班客户端 |
| `src/geminiLiveClient.ts` | Gemini Live 客户端（含配置校验、脱敏与协议路由） |
| `src/wxClient.ts` | AgentWechat `wx` CLI 封装：`wx watch`、`messages get/list`、`groups members list`、媒体下载与可执行文件拦截、发送文本/引用/图片（`sendImage` `--image-quality`）/文件；`ensureServerRunning` 受 `wx.autoStartDaemon`（默认 `false`）控制，关闭时不自动调起 `wx daemon start`/`wx serve` |

### 2.3 工作台（Workbench）子系统
| 文件 | 职责 |
| --- | --- |
| `src/workbenchSandbox.ts` | **内核级硬沙箱执行器**：Linux `unshare -U -r -m -p -n --fork` + `pivot_root` + `umount2(/oldroot)` 彻底卸载宿主根（非 Linux 或不支持时 fail-closed 拒绝执行）；仅暴露只读 `/usr`/`/lib*`/`/bin`/`/opt/workbench-venv`/`/opt/workbench-fonts`、瞬时 `/tmp` 与本私聊专属可写 `/workspace`；强制超时、RSS 内存看门狗（默认 1GB）、进程数（64）、单文件（50MB）、工作区总额（300MB）护栏 |
| `src/workbenchEgressProxy.ts` | **宿主侧 UDS 受控只读外网安检代理**：仅在批准开启外网时通过 `/tmp/.wb-run/e-<8hex>.sock` 桥接到沙箱内孤立 `lo:18080`；DNS 解析后强制拦截回环/RFC1918/链路本地/云元数据/IPv4 映射 IPv6，仅放行公网 80/443，明文 HTTP 仅允许 GET/HEAD，支持切换 `public_only` / `allowlist` |
| `src/workbenchMcpBridge.ts` | 运行在 `agy` 隔离命名空间内的极简无状态 stdio MCP 桥接进程，将 `workbench_exec` 转发至宿主短路径 UDS 套接字（`/tmp/.wb-run/m-<8hex>.sock`） |
| `src/workbenchManager.ts` | 工作台核心状态机：待审授权队列（去重合并/超时过期）、会话级临时提权窗口（自定义时长 + 硬性 `maxTurns` + 柔性到期 + 提前收回/续期）、按私聊隔离的 6h 滑动沙箱与精确到期计划任务（到期正忙则推迟并在结束后进入宽限续期提醒）、快照 SHA-256 diff 交付筛选、执行异常报告持久化、以及**实时思维链（读取 `transcript_full.jsonl`）与沙箱命令全量 `stdout/stderr` 轨迹记录** |
| `src/workbenchNotifier.ts` | 可选外部推送器（Telegram Bot、方糖 Server酱）：仅发送提醒与异常通知（不含免登审批链接） |

### 2.4 配置、记忆、鉴权与安全
| 文件 | 职责 |
| --- | --- |
| `src/config.ts` | `ConfigManager`：`settings.json` 加载校验、`prompts/` 边界检查（含 `workbenchSystemPromptFile` -> `prompts/workbench-system.md`）、外部密钥合并、`resolveEffectiveWorkbenchSettings()`、`getWorkbenchSystemPrompt()` |
| `src/authManager.ts` | 控制面鉴权：scrypt 密码、Passkey WebAuthn 登录 2FA、账户级指数退避锁定、Host 白名单与同源 Origin/Referer 校验、CSRF 双提交 Cookie、`jti` 登出撤销，以及**工作台审批专用单次消费 Passkey 二次验证（`createStepUpPasskeyOptions` / `verifyStepUpPasskey`）** |
| `src/securityUtils.ts` | 路径防穿越、递归 `lstat` 清洗符号链接/FIFO/设备节点、按会话隔离沙箱目录、被动出站附件白名单 + Magic Bytes 校验、前端配置脱敏与只读路径锁定、`data/.env.secrets` 加载 |
| `src/memoryStore.ts` | **V2 分层 Wiki 记忆存储**（Markdown 唯一真相源：`index.md`、`people/<uid>.md` 含关系行、`topics/<slug>.md`、`recent.md`），启动自动备份并无损迁移旧版 `diary.md`；**内置 per-scope + per-file 内存缓存与 mtime/ctime/size/ino + 版本号失效（返回深拷贝防外部污染）、`getCrossGroupPersonMemories` 按需直读目标 `people/<uid>.md` 单文件、`buildInitMemoryBlock`/`buildTurnRecallBlockAsync` 支持 `prefetched` 同轮单次扫描与缓存命中统计**；支持待审队列 `ADD/UPDATE/DELETE` Diff、Dreaming 快照与一键回滚、私聊单向穿透群档案，召回过程零写盘 |
| `src/memoryEmbedding.ts` | Gemini Embedding（`gemini-embedding-001`、768 维 L2 归一化、复用 AI Studio API Key 与 `undici` 代理）+ 本地临时目录可重建向量缓存（避开 NAS NFSv3 锁）+ 混合检索器（语义 + 词法 + `senderId` 直查 + 1-Hop 关系联想 + 失败平滑降级）；**支持 `onMetrics` 输出 `HybridRecallMetrics` 各子阶段耗时，私聊跨群穿透在本地强命中且无群聊线索时自动跳过** |
| `src/memoryExtractor.ts` | 统一在线 Mem0 提取与冲突裁决引擎：持久化 `msgId` 水位去重表（`extract-watermarks.json`），Stage 1 抽取客观事实/关系，Stage 2 写前混合检索 Top-8 比对并裁决 `ADD/UPDATE/DELETE/NOOP` |
| `src/memoryDreamer.ts` | 离线 Dreaming 睡眠巩固引擎：先打快照、清理过期 `recent.md`、回看 `history/*.json` 核验纠错/去重/状态演进/晋升长期并重建精简 `index.md`；支持 AI Studio 或 AGY 引擎切换，命中指令注入风险的变更一律拦截转 `pending.json` |
| `src/identityStore.ts` / `src/stateStore.ts` / `src/thresholdResolver.ts` / `src/linkSafety.ts` / `src/mentionUtils.ts` / `src/cacheCleaner.ts` / `src/wxUpdateChecker.ts` / `src/logger.ts` / `src/types.ts` | 成员改名追踪、会话状态与用量持久化（含按会话自然日图片生成配额预扣/退还/清零及 `imageGenCalls`）、成员级阈值覆写、出站 grounding 链接安全校验、@ 判定、过期缓存与孤立 `.generate_image` 临时沙箱清理、`thisnick/agent-wechat`（`wx-cli`）每 3 小时 GitHub Releases 更新检查（状态落盘 `data/wx-update-check.json`）、日志事件总线与全局类型定义 |
| `src/imageGenClient.ts` | **图片生成协调器（`.generate_image` 独立临时沙箱）**：解析剥离 `[gen_image]{...}[/gen_image]` 标记、全局并发队列（默认 2）与单会话串行（1）、群聊管理员豁免、参考图复制与产物路径映射校验、经 `validateOutboundAttachment` 校验后调用 `wx.sendImage` 发送并记入历史（支持连续改图引用）、失败自动退还配额并温和文字降级、完成后立即销毁临时沙箱与私有 HOME |
| `src/usageMonitorClient.ts` | **`antigravity-usage-monitor` 只读遥测聚合客户端**：支持 `auto`（优先本机回环 Standalone HTTP + 可选 Bearer Token，失败自动回退无守护 `cli-usage.mjs --json`）、`standalone`、`cli` 三模式；默认开启 `botOnly`（CLI 模式自动创建并注入 `ANTIGRAVITY_GEMINI_DIR`、`USAGE_MONITOR_DATA_DIR`、`USAGE_MONITOR_DISABLE_ORCA_SCAN=1` 与 `USAGE_MONITOR_EXTRA_SCAN_DIRS` 4 环境变量硬隔离，彻底屏蔽个人 IDE/Desktop/CLI 账本；Standalone 返回混流会话时自动过滤并输出混流告警与专属隔离环境变量命令），内置短时缓存与并发去重，并将 `cascadeId` 与沙箱目录 Hash 归因映射回微信群/好友与工作台名称 |
| `src/server.ts` | Express 5 Web 控制面与 SSE（`/api/events`，含 `state`、`log`、`workbench_trace` 事件）：严格 CSP（`script-src 'self'`，零内联脚本/事件）、统计与遥测接口（`/api/metrics/timeseries`、`/api/metrics/agy-monitor`、`/api/metrics/agy-monitor/test`）、记忆管理接口（含 `/api/memory/scopes` 返回审批状态与 `/api/memory/approval-toggle` 一键开/关）、全套 `/api/workbench/*`（含 `/api/workbench/system-prompt`、`/api/workbench/passkey/options`、`/api/workbench/runs`、`/api/workbench/runs/:runId`、`/api/workbench/errors/clear`、沙箱文件浏览/下载/续期/清空） |

### 2.5 前端与提示词
- `public/index.html`、`public/app.js`、`public/theme-init.js`、`public/logo.jpg`：
  - 主导航标签整合为 7 项：`总览`、`监听会话`、`工作台`、`统计`、`实时日志`、`记忆与人设`、`设置`（保留旧 tab 名称兼容跳转映射）；已移除被 CSP 阻断的 Google Fonts 外链 `<link>`，并修复 `<= 920px` 窄屏顶栏标题截断与零 `·` (`U+00B7`) 规范。
  - **统一设置中心（`#tab-settings`）**：左侧带 `<search>` 即时搜索与 4 组目录导航（`模型与引擎`：`Antigravity CLI` / `Gemini Decision` / `AI Studio API` / `微信语音回复` / `DeepSeek Harness`；`对话与智能`；`微信与内容`；`安全与运维`），内部统一采用 `.toggle-list`（桌面端自适应 2 列独立开关卡片、宽度不足自动回落单栏 + 胶囊拨动开关）、`.field-grid`（2 列纯输入网格）、`.range-field`（概率滑块与数字/百分比双向同步）、`.codex-setting-row`（左侧标题 + 右侧高对比胶囊按钮 `[ 模型名  强度 ⌄ ]`，点击后经 Top Layer `popover="manual"` + 视口自适应定位弹出 `.codex-card`：`⚡` 最低 / `↺` 恢复默认 / 可点击 `模型名 ›` 进入列表并内嵌 `自定义模型 ID（可选）` 输入框 / 粗胶囊圆点滑块拖拽吸附 / 右侧 `∞` 最高按钮，双向同步原生 `<select>`）、`.settings-disclosure`（折叠收起 `安全锁定项`、高级微调参数与测试工具）；`微信语音回复` 已将原 `微信语音条回复` 与 `Gemini Live 实时模型` 整合为单张卡片，内置 `.voice-engine-picker` 卡片切换 `Gemini Live 实时语音` 与 `Gemini 3.8 TTS` 并动态展开对应参数区；取消各卡片重复的绿色保存按钮，改为底部粘性脏状态保存栏 `#settings-save-bar`（有未保存更改时出现 `放弃更改` / `保存并热重载`，并将 `voiceReply` 纳入统一保存；独立操作页标 `data-standalone-settings="true"`）。「会话与成员微调」合并为分段切换，`群聊单成员` 默认勾选 `仅显示已自定义` 并展示统计计数与紧凑行布局。
  - 工作台页面采用统一顶部标题栏 + 左右两栏布局（`<980px` 自动单栏）：左栏为「生效中授权窗口 & 运行中任务」（修复状态圆点换行问题，任务横条格式 `[状态] HH:MM:SS | 会话名 | 模型 (N 思维链 / M 命令)`，点击弹出原生 `<dialog id="wb-trace-dialog">` 查看实时轨迹）与「实时命令与外网安检审计流」；右栏为「待审批工作台授权队列」与「6 小时独立隔离沙箱文件管理」。「工作台设置」弹窗（`<dialog id="wb-settings-dialog">`，高度上限 `70dvh`）拆分为 3 个分段 Tab（`基础与触发`、`资源护栏与外网`、`私聊开关与推送`）并配备底部固定操作栏。
  - 「记忆与人设」页面精简为 `记忆 Wiki` 与 `人设提示词`（侧边栏提供 `记忆策略与阈值 ↗` 快捷跳转）；修复 `switch-mem-wiki-tab` 点击报 `ReferenceError: el is not defined` 的 bug，修正 `btn-mem-toggle` 启用态按钮样式，并新增 `formatDisplayName()` 处理空白填充字符昵称。
  - 「统计」页面（`#tab-stats`）新增「实时输出速度」KPI（`#stats-kpi-tps`，随 SSE 实时刷新）、「输出速度走势（tok/s）」折线图（`#chart-output-speed`）以及「Antigravity 深度用量与速度遥测」面板（`#agy-mon-sheet`），提供 `今日 / 24h / 7d / 30d / 全部` 切换、6 项 KPI（总 Token、缓存命中率、等值 API 成本、平均 TPS、平均 TTFT、调用/会话数）、Token 与成本双轴趋势图、模型 Token 构成堆叠图、按模型/按微信会话消耗排行表与 Standalone 混流告警；「总览」首页 `#usage-panel` 同步新增实时输出速度 (TPS) 列（由 `chatWorker`/`botEngine` 透传 `durationMs` + `StateStore.recordOutputSpeed` 经 SSE 实时推送）；「设置 → 安全与运维」新增「AGY 用量监控对接」（`#sec-sys-usage-monitor`），支持模式/回环地址/脱敏令牌、`botOnly` 开关、隔离环境变量预览、只读 `pluginDir` 展示与连通性探测。
- `prompts/`：`persona.md`（主班 `agy`，线上较新）、`persona-dsh.md`（替班 `dsh-tui`）、`workbench-system.md`（工作台 `agy` 专用系统提示词，Antigravity 风格工程与沙箱协作规范）。

---

## 3. 核心设计约束与安全不变量

- **工作台与聊天隔离架构（复审加固后）**：
  - 所有沙箱与私有 HOME 位于 `<rootDir>/sandboxes/`（`0710 root:node`，与 `0700 root:root` 的 `data/` 解耦）：`chat/<hash>`、`workbench/<hash>`、`fast/<slotId>`、`homes/<kind>_<hash>`、`ro-auth/`（仅复制最小 9 个 OAuth/状态文件 `0440` + 空只读 `mcp_config.json`/`plugins`/`node_modules`）。
  - `agy` 与工作台命令子进程在 Linux root 下通过 `setpriv --reuid=1000 --regid=1000 --clear-groups` + `unshare -U -r -m` + `mount -n` 降权隔离运行，私有 `tmpfs /tmp` 遮蔽宿主 `/tmp` 与 `/tmp/.wb-run`，宿主预解析真实 `agy.real` 二进制；不支持隔离时 fail-closed 拒绝执行。
  - `agy` 侧永远禁用原生 `run_command`/浏览器/无关 MCP；聊天模式始终注入 inline `permissions.deny` 并在宿主 `step_update` 强制校验读写路径（`validateToolCallPaths`）与 `jsonSchema` 统一走受审计 `stream-json`（禁止 `execAgy` 跑 `-p`/`--json-schema`）；工作台命令通过短路径 UDS（`/tmp/.wb-run/m-*.sock` + 每轮 32 字节 `authToken` + 串行 FIFO 队列）交由宿主 `pivot_root` + `--kill-child=SIGKILL` 沙箱执行。
  - **V-01 工作台联网约束**：工作台策略（`isToolAllowedInWorkbench`）与 `buildWorkbenchPermissionsInlineJson` 均禁止内置 `search_web`（并写入 `permissions.deny`），因为 agy 主进程共享宿主网络、内置搜索不会经过 `allowNetwork` 开关与 `WorkbenchEgressProxy` 审计；工作台联网调研必须通过 `workbench_exec` 子沙箱和受控外网代理。聊天模式仍保留 `search_web`。
  - **注**：`agy 1.6.4` 的 `init.tools` 固定广播 60 个内置工具名，代码默认 `enforceStrictToolAllowlist !== false`（fail-closed），线上 `settings.json` 因版本限制显式置 `false` 并由 `permissions.deny` + 宿主拦截 + 降权隔离兜底。
- **审批与配置强保护**：工作台「批准并执行」「主动授权」「续期授权」「续期沙箱」全部强制通过服务端 Passkey 二次验证（用途单次绑定消费）；`allowAdminAutoApprove` 开启时强制断网 `allowNetwork=false`；`/api/settings` 锁定 `agy` 安全开关、`webUi.auth.*` 与 `security.adminIds`；`verifySessionToken` 拒绝无 `jti` / `v !== 2` 的旧 Token。
- **记忆 V2 短期化策略与性能剖析（2026-12-27）**：新增 `memory.disableLongTermMemory` 开关（Web UI「设置 → 记忆策略 → 暂时停用长期记忆（全部进短期记忆）」）；开启后 `Decision` 仅评估 `should_memorize`（达到 `secondaryMemorizeThreshold` 即进短期记忆）、`memoryWorker`/`memoryExtractor`/`memoryDreamer` 硬钳制所有新增/更新为 `secondary` 并禁止 `PROMOTE`；`DiaryMemoryStore` 支持任意层级按 `expiresAt` 到期过滤与清理，并提供 `applyExpiryToLongTermEntries(scope, label, 168)` 批量为现有长期记忆设置 7 天有效期（TTL 上限由 72h 放宽至 720h）。
- **沙箱单次遍历与按文件缓存失效（2026-12-27）**：基于 `[耗时剖析]` 实测定位群聊沙箱准备耗时 ~2.0–2.3s（100 文件/19M 在 NFSv3 上被重复全量遍历 + 冗余 `chown`/`chmod`）。已优化 `ensureTraverseOnlyDir`/`ensureSecureDir` 先 `lstatSync` 校验仅在权限/属主不一致时写入；扩展 `sanitizeSandboxTree` 单次遍历同步完成安全清洗、属主同步与快照采集（跳过快照收集的 `turns`/隐藏目录仍递归清洗）；`chatWorker` 与 `agyClient` 合并为每轮单次遍历（`skipSanitize` / `skipPreTurnSanitize`）；`memoryStore.invalidateScopeCache` 改为按变动文件精准失效 `parsedFileCache`。
- **记忆归因与出站附件**：V2 在线提取私聊与群聊统一跟随面板 `requireApprovalForAutoExtract` 开关，但**命中指令注入风险（`detectInstructionLikeMemory`）与写入 `global` 永远由宿主硬拦截**；`authorIsAdmin` 仍严格按 `senderId` 判定并防止混合群批借模型选管理员 `sourceMessageIds` 提权；跨会话边界为**单向穿透**（私聊可只读参考好友在各群的已批准人物档案，群聊绝对禁止穿透读取私聊或他群）。自动回传附件移除 `.rtf`，文本全文件扫描、PDF 全文件 + FlateDecode 解压扫描、OOXML ZIP 中央目录与外部关系校验。
- **私聊并发语义**：私聊生成或判定期间收到新消息，严格追加到当前主会话队列（`queuedDirectBatch` / `directEvalInFlight`），默认不进入备用快反槽位；非工作台授权窗口内的私聊消息通过 `evaluateDirectBatchAndWorkbench` 在同一次 `gemini-decision` 调用中合并评估联网搜索、工作台需求与外网建议（消除原 `[工作台识别:...]` 与联网判定的双次串行请求，办公附件提示语与异常回退策略保持不变）；识别到需工作台且待审批时，通过 `report_workbench_detection` 上报宿主并主动通知私聊用户，跳过本轮普通回复；工作台异常不扣减授权轮数且后台弹出异常报告。
- **模型后缀规则**：`agy` 模型 ID 最后一个 `-` 后即思考强度（如 `gemini-helium-low`、`gemini-4-neon-medium`），不得出现 `--model xxx-low --effort medium` 冲突。
- **生图与启动控制（2026-12-30）**：
  - **启动时不自动调起 `wx-cli`**：新增 `wx.autoStartDaemon`（默认 `false`，可在「设置 → 微信连接与基础服务」切换）；关闭时 `wxClient.ensureServerRunning()` 与 `launcher.py` 均不自动执行 `wx daemon start`/`wx serve`；未连上 `wx` 时不启动 `wx watch` 轮询报错，手动启动后点击刷新/重连即可自动接入监听。
  - **Windows 本地启动与 `AgyHotSession.start()` 容错**：`AgyHotSession.start()` 捕获 `buildAgySpawnCommand()` 的同步异常并转为 Promise rejection，防止预热快反槽位直接击穿主进程；代码层维持 `isolateProcess !== false` fail-closed（Linux 线上不受影响），本地 Windows `settings.json`（已被 `.gitignore` 忽略）显式配置 `agy.isolateProcess: false`、`agy.enforceStrictToolAllowlist: false` 与 `wx.autoStartDaemon: false`。
  - **`.generate_image` 独立临时沙箱生图**：普通聊天会话保持禁用 `generate_image`；通过 `gemini-decision-2` 单次合并 `need_image_gen` 判定（群聊仅 `@`/引用触发，私聊工作台优先）+ 主模型输出 `[gen_image]` 标记的两阶段流程触发。每次生图在 `sandboxes/.generate_image/<taskId>/` 与 `sandboxes/homes/imggen_*` 下拉起一次性隔离 `agy` 进程（仅放行 `generate_image`、`finish` 及有参考图时的只读 `view_file`/`read_file`/`list_dir`），驱动模型默认跟随当前主聊天模型。群聊默认上限 `5` 次/日、私聊默认 `0`（无限），均可在会话微调中自定义并由 `POST /api/chats/:chatId/image-gen/reset` 一键清零；群聊管理员（`security.adminIds`）豁免上限且不扣群次数。

---

## 4. 远程服务器 (`ssh: qwenpaw`) 与同步部署指南

### 4.1 SSH 连接与跳板拓扑

- 本地 SSH 配置：`~/.ssh/config`（Windows：`C:\Users\laobanzhang\.ssh\config`）
  - 跳板机 `NanoNeuro` / `nanoneuro`：`nanoneuro.cc.cd:22`，`AddressFamily inet6`（纯 IPv6 连接）
  - 目标机 `qwenpaw`：`ProxyJump NanoNeuro`，连接反向隧道 `127.0.0.1:2222`
- **Windows PowerShell 注意事项**：
  - 管道发送 Bash 脚本到 SSH 时必须剔除 CRLF：`| ssh qwenpaw "tr -d '\r' | bash -s"`
  - 不要并发发起多个 SSH/SCP 连接（易触发跳板 `Connection reset by peer`），请**串行执行**。
  - 禁止在 `bash -c` 中使用会匹配到自身命令行的 `pkill -f`。

### 4.2 NAS 持久化目录与容器路径

`qwenpaw` 是临时 Pod（Debian 12 x86_64，PID 1 为 `supervisord`），重启后容器镜像层会还原，sshd 与 `/root` 会丢失，关键文件均持久化在 NAS：

```bash
NAS=/run/csi/mount-root/nas/4079184d856ecc166ed19d4887083405/workspaces/default
# （容器内软链：/app/working/workspaces/default -> $NAS）
```

| 路径 | 用途 |
| --- | --- |
| `$NAS/gemini-wechat/` | 猫窝项目本体（`src/`, `dist/`, `public/`, `prompts/`, `settings.json`, `data/`） |
| `$NAS/gemini-wechat/data/workbench-state.json` | 工作台待审队列、生效授权、沙箱元数据、审计与异常报告持久化 |
| `$NAS/gemini-wechat/data/workbench-runs.json` | 最近 20 次工作台 Agent 思维链与命令执行轨迹持久化 |
| `$NAS/gemini-wechat/data/workbench-sandboxes/` | 按私聊哈希隔离的 6h 滑动工作台沙箱（`/workspace`） |
| `$NAS/persist/workbench-venv/` | 持久化按需只读挂载的办公 Python venv（`python-docx`/`python-pptx`/`openpyxl`/`pypdf`/`pymupdf`/`reportlab`/`pillow`/`matplotlib`/`markdown`/`beautifulsoup4`/`lxml`） |
| `$NAS/persist/workbench-fonts/` | 持久化中文字体（`wqy-zenhei.ttc`） |
| `$NAS/persist/bin/` | `agy` 代理包装脚本与 `agy.real`（Linux 环境变量代理注入） |
| `$NAS/persist/gemini/` | `agy` 登录态与配置持久化（含 `brain/<cid>/.system_generated/logs/transcript_full.jsonl`） |
| `$NAS/persist/mihomo/` | `mihomo` 配置及 Cloudflare WARP IPv6 账号（`warp-account.json`） |
| `$NAS/persist/wx-data/backup/` | `wx-backup.sh` 每 5 分钟在线备份的微信数据（含 SQLCipher 加密 `.db`） |
| `$NAS/persist/wx-backup.sh` | 微信数据定时备份脚本 |
| `$NAS/qwenpaw-ssh-up.sh` | Pod 重启后一键恢复 `sshd`、反向隧道（`2222`/`13721`）并调用 `qwenpaw-restore.sh` |
| `$NAS/qwenpaw-restore.sh` | 恢复全局代理、`mihomo`、`hk-tunnel`、`wx-serve`、`wx-backup`、`gemini-wechat` 及按需 CLI 工具（`pandoc`/`poppler-utils`/`fonts-wqy-zenhei`/`libreoffice-*`，零后台常驻） |
| `$NAS/id_tunnel` | `qwenpaw` 到跳板机的 SSH 隧道私钥 |

容器本地运行路径（重启会重建，由恢复脚本拉起或运行时自动创建）：

- `/tmp/.wb-run/`（`chmod 700`）：工作台短路径瞬时 UDS 套接字目录（`m-*.sock`、`e-*.sock`）
- `/var/lib/wx-data`（`chmod 700`）：`wx-serve` 实际数据目录（避免 NFSv3 `nolock` 导致 SQLite WAL 报错 `500 operation_failed`）
- `/var/lib/wx-data/api-token`：`AGENT_WECHAT_TOKEN_FILE`
- `/etc/supervisor/conf.d/supervisord.conf`：`supervisord` 主配置（不自动 include 其他 `.conf`）
- `/var/log/*.log`：各服务日志（如 `/var/log/gemini-wechat.out.log`、`/var/log/gemini-wechat.err.log`）
- 全局代理配置：`/etc/profile.d/99-proxy.sh`, `/root/.bashrc`, `/etc/environment`, `/etc/apt/apt.conf.d/99proxy`, `/etc/chromium.d/99-proxy`

### 4.3 `supervisord` 服务与代理端口

- `supervisord` 管理服务：`app`（**平台主服务，禁止重启**）、`dbus`、`xvfb`、`xfce4`、`mihomo`、`hk-tunnel`、`wx-serve`、`wx-backup`、`gemini-wechat`
- `mihomo`（`mode: global`, `ipv6: true`, `external-controller: 127.0.0.1:9090`）端口规划：
  - `127.0.0.1:7890`：美国 LAX 落地（`agy`、`gemini-wechat`、`decision`/`aiStudio` 代理及默认 Shell）
  - `127.0.0.1:7891`：香港节点（经 `hk-tunnel` `127.0.0.1:17891` SSH SOCKS5 转发，专供 `wx-serve`）
  - `127.0.0.1:7892`：Cloudflare WARP 用户态 WireGuard IPv6 出口（容器无 `/dev/net/tun` 和 `CAP_NET_ADMIN`）
- `NO_PROXY`：`localhost,127.0.0.1,::1,127.0.1.1,127.0.1.2,127.0.1.3,154.49.152.13`
- Web 面板：`https://hakimi.laobanzhang.de5.net:8443` 与 `:8444`（经 `nanoneuro` Nginx SNI → `127.0.0.1:18446` → 隧道 `127.0.0.1:13721` → 容器 `3721`；证书在 `nanoneuro:/root/cert/hakimi.laobanzhang.de5.net/`）

### 4.4 常用同步、部署与重启命令

```powershell
# 1. 本地编译与回归测试
npm run build
npm run test:security
node --test tests/workbench.security.test.mjs

# 2. 打包改动文件（注意不要覆盖服务器 settings.json 与 data/）
tar -czf patch.tar.gz src/workbenchManager.ts src/agyClient.ts public/index.html public/app.js
scp patch.tar.gz qwenpaw:/tmp/patch.tar.gz
Remove-Item patch.tar.gz

# 3. 远端解压、编译并重启 gemini-wechat（串行执行）
@'
set -e
NAS=/run/csi/mount-root/nas/4079184d856ecc166ed19d4887083405/workspaces/default
cd "$NAS/gemini-wechat"
tar -xzf /tmp/patch.tar.gz
rm -f /tmp/patch.tar.gz
npm run build
supervisorctl -c /etc/supervisor/conf.d/supervisord.conf restart gemini-wechat
sleep 12
supervisorctl -c /etc/supervisor/conf.d/supervisord.conf status gemini-wechat
curl -sf http://127.0.0.1:3721/api/auth/status
'@ | ssh qwenpaw "tr -d '\r' | bash -s"
```

### 4.5 Pod 重启后恢复与常见排查

- Pod 重启后在容器内终端直接执行：`bash /run/csi/mount-root/nas/4079184d856ecc166ed19d4887083405/workspaces/default/qwenpaw-ssh-up.sh`
- 检查微信与机器人服务：`supervisorctl -c /etc/supervisor/conf.d/supervisord.conf status wx-serve wx-backup gemini-wechat`
- `wx watch` 游标异常（`Event connection unavailable`）：检查 `$NAS/gemini-wechat/data/wx-cursor.txt` 是否领先当前容器游标，必要时删除后重启 `gemini-wechat`。
- 切换 `qwenpaw` 运行状态时，切勿重启 `[program:app]`。

---

## 5. 当前 Git 与同步状态（2026-12-25）

- 最近已提交：`f160164`（工作台初版上线）、`3b46d5c`（模型-思考强度规范化、Passkey 审批二次验证、CSS 与告警修复）。
- 当前工作区与 `qwenpaw` 线上保持 SHA-256 一致（含本轮复审修复，尚未 `git commit`）：
  - **快反常驻预热修复（2026-12-27，已同步 `qwenpaw` 并重启生效，已提交 `fix(agy): 快反副槽位常驻保活与冷启动超时修复`）**：修复 `WARN 预热一次性隔离快反副槽位失败: agy 热进程已关闭`（线上 `10:07:44` 建槽、`10:08:27` 失败）。根因：快反槽位使用全新私有 HOME，首次冷启动（OAuth/插件目录迁移）在 4 个主会话并发预热时超过 `AgyHotSession.start()` 原 30s 默认初始化超时；超时 `dispose()` 先触发 `failAll('agy 热进程已关闭')` 掩盖了真实超时原因，且 `destroySlot` 同步 `rmSync` 在 NFS 上失败并遗留孤儿槽目录。修复：`AgyFastReplyPool` 槽位 `start(180_000)`；`AgyHotSession.start()` 默认超时提至 120s，超时先摘走 `initReject` 再 `dispose()` 并拒绝为 `agy 热挂载初始化超时 (Ns)`；池新增 20s 常驻巡检（`startKeepAlive`，`unref`）自动 `pruneDead` + 补槽、启动失败按 15s 起指数退避（上限 120s）后自动重试、就绪日志 `快反副槽位 AGY 热挂载子进程已预热就绪，保持常驻待命`；`destroySlot` 改为异步 `fs.rm` + 延迟重试（最多 4 次）；`runFastPrompt` 先 `await slot.session.start(180_000)` 再派发。验证：本地/远端 `npm run build` 与 46/46 回归通过；重启后 `10:15:59` 快反槽就绪，`agy.real` 进程 5 个（4 主会话 + 1 快反槽）；`10:18` 强杀快反 agy 后 `10:19:20` 自动补位就绪并清理旧槽目录，无新增 WARN；本地与远端 `src/agyClient.ts`、`dist/agyClient.js` SHA-256 一致。
  - **MiniMax M4 审计修复（2026-12-27，基于 `sim/TEST_REPORT_2026-12-26.md`，已部署 `qwenpaw` 并重启生效、待 `git commit`）**：
    - **已修复**：
      - P0 记忆分层阈值：`src/decisionClient.ts` 将 `askMemorize` 拆分为正交的 `should_memorize_long_term` 与 `should_memorize`（新增 `classifyMemoryDecisionTier` 与 `longTermMemorizeProb`），并将 `askSecondaryTtl` 接入 `memoryWorker.ts`/`chatWorker.ts` 实时计算二级记忆动态 TTL（`computeSecondaryTtlHours(prob, maxHours)`）。
      - P0 工作台辅助门槛误判：`src/chatWorker.ts` 收窄 `OFFICE_ATTACHMENT_EXTS`（移除 `.txt`/`.md`/`.csv`/`.rtf` 与 `mediaKind === 'file'` 兜底），`src/memoryWorker.ts` 移除 `officeAssistThreshold`（`-0.25`）并中立化附件提示，严格遵循 `detectThreshold`；`decisionClient.ts` 的 `need_workbench` 显式排除仅询问附件内容。
      - 4.1 同形异义域名（`src/linkSafety.ts`）：新增 `detectSuspiciousPunycodeDomain`（`domainToUnicode` 解码 + 西里尔/希腊/变音符骨架折叠 + 混写与纯 ASCII 同形字拦截 + 品牌词归一化比对，兼容合法中文 IDN）。
      - 4.3 & 4.12 可执行文件检测与图片通道拦截提示（`src/wxClient.ts`、`src/chatWorker.ts`）：扩展高危扩展名（`.mjs`/`.py`/`.svg`/`.html`/`.url`/`.iso`/`.docm` 等）、归一化尾随空格/点、补齐 Mach-O/ShellLink/UTF-8+UTF-16 BOM+shebang 头检测（豁免 `#!AMR` 语音头）；`downloadMedia` 对图片/表情包同步执行可执行头检测并在 `chatWorker.ts` 透传 `mediaBlockedExecutable` 替换为拦截提示文案。
      - 4.4 账户级锁定防滥用（`src/authManager.ts`）：本机与曾完整通过认证（含 Passkey 2FA）的可信客户端 IP 豁免远程 `accountBucket` 锁定（仍受单 IP 限流）；账户锁上限降至 15 分钟并支持 2 小时空闲衰减 `strikes`。
      - 4.6 链接清洗增强（`src/linkSafety.ts`）：grounding 前缀改为大小写不敏感并兼容主机尾点；`sanitizeOutboundGroundingLinks` 扩展至扫描所有非 grounding 的裸/Markdown HTTP(S) URL（安全链接原样保留）。
      - 4.7 免审直通强制断网（`src/botEngine.ts`）：两处 `workbench_detected` 管理员免审分支对齐 R-08，强制 `allowNetwork: false`、`approvedBy: 'admin_auto_no_passkey'`。
      - 4.8 改密校验旧密码（`src/authManager.ts`、`public/app.js`）：已设密码时省略或错误 `currentPassword` 均拒绝。
      - 4.9 DNS 失败 fail-closed（`src/linkSafety.ts`）：解析超时/失败仅在命中 10 分钟正向缓存时放行，否则拒绝放行。
      - 4.10 登录 CSRF/Origin 校验（`src/authManager.ts`、`src/server.ts`）：`POST /api/auth/login` 与 `POST /api/auth/passkey/login/verify` 接入 `isValidOriginOrCsrfForLogin`。
      - 4.11 待审记忆审批 `overrideScope` 限制（`src/memoryStore.ts`、`src/server.ts`）：禁止审批写入 `global` 或未监听的任意 `scope`。
    - **按用户明确要求不予修复**：4.2 沙箱文件列表/下载缺 Passkey 二次验证；4.5 敏感个人信息自动提炼（记忆提炼提示词）。
    - **验证**：本地与 `qwenpaw` 远端 `npm run build` 均通过；`node --test tests/security.regression.test.mjs tests/workbench.security.test.mjs tests/mention.utils.test.mjs tests/wx.file_upload.test.mjs tests/audit_2026_12_26.regression.test.mjs` **39/39 通过**；`gemini-wechat` 已重启（`RUNNING`，4 个会话线程与记忆巡检线程均就绪），`GET http://127.0.0.1:3721/api/auth/status` 返回 HTTP 200（`ok: true`, `passwordSet: true`, `passkeyCount: 2`）。
  - **发布版本**：`0.2.0-alpha.2`（`package.json` / `package-lock.json`），Git 标签 `v0.2.0-alpha.2`（预发布，上一版 `v0.2.0-alpha.1`）。
  - **`wx-cli` 每 3h 自动更新检查（2026-12-27）**：新增 `src/wxUpdateChecker.ts`，由 `BotEngine.initialize()` 启动（15 秒后首检，之后每 3 小时检查一次 `https://api.github.com/repos/thisnick/agent-wechat/releases/latest`，复用 `decision.proxyUrl` / `HTTPS_PROXY` 走 `mihomo(US)` `127.0.0.1:7890`）；比对本地 `wx --version` 与远端 tag 语义版本，状态持久化到 `data/wx-update-check.json`（`0600`），发现新版本写入 `实时日志`（`WARN`）并按 tag 去重通过 `WorkbenchNotifier` 推送（若已启用 Telegram/Server酱）；`BotSnapshot` 新增只读 `wxUpdate` 字段，新增鉴权路由 `GET/POST /api/wx/update-check`。
  - **独立登录页 `/login`（2026-12-27）**：新增 `public/login.html` + `public/login.js`（Porcelain Jade 瓷白翡翠 × 深森墨玉双主题，零内联脚本/事件，支持密码 + Passkey 两步验证与安全 `next` 跳转）；`src/server.ts` 新增 `sanitizeNextPath` 与页面鉴权拦截（未登录访问 `/`、`index.html` 自动 `302` 跳转 `/login?next=...`，未登录访问 `/app.js` 等受保护静态资源返回 `401` JSON，仅放行 `/login`、`/login.js`、`/theme-init.js`、`/logo.jpg`、`/favicon.ico`）；移除主页旧 `#auth-overlay` 遮罩。新增 `tests/panel.features.test.mjs`。
  - **Nginx 自定义报错页（2026-12-27）**：新增 `nginx/error-pages/`（`err.css`、`err.js`、`404/500/502/503/504.html`，Porcelain Jade 双主题 + 自动重连探测）与 `nginx/hakimi.conf` 镜像；已部署至 `NanoNeuro:/etc/nginx/error-pages/hakimi/` 并更新 `/etc/nginx/http.d/hakimi.conf`（备份 `.bak.20261227`），`location /api/` 保持 `proxy_intercept_errors off`（502/503/504 返回 JSON `@api_unavailable`），`location /` 启用美化报错页并已 reload 验证生效。
  - **面板服务重启与维护（2026-12-27）**：新增 `AuthManager.hasPasskeys()`、`POST /api/system/passkey/options`（用途限定 `system_restart:bot` / `system_restart:wx`）、`POST /api/system/restart`（已绑定 Passkey 时强制单次消费二次验证；`bot` 优雅停机退出由 `supervisord` 自动拉起并支持前端自动重连刷新；`wx` 调用 `supervisorctl` 重启 `wx-serve`）；入口位于「系统与安全 → 服务重启与维护」与顶栏「运行详情」弹窗底部快捷按钮。
  - **全新「统计」选项卡与时间序列持久化（2026-12-27）**：新增 `src/metricsStore.ts`（`data/metrics-timeseries.json`，5 分钟基础桶，保留 8 天并自动裁剪，支持 `4h`/48 点×5m、`1d`/48 点×30m、`7d`/56 点×3h）、`GET /api/metrics/timeseries?range=4h|1d|7d` 与本地静态 `public/vendor/echarts.min.js`（ECharts v5.6.0，零外部 CDN）；前端新增「统计」标签页，含 4 项 KPI 汇总与 3 张支持缩放及浅/深色主题联动的图表（平均回复用时分引擎拆线、Decision 平均耗时、机器人调用量堆叠柱状图）。
  - **允许发表情包（混合模式 + 自动识图打标，2026-12-27）**：`WxClient` 封装 `listSavedStickers`/`syncSavedStickers`/`addStickerFromFile`/`downloadSavedSticker`/`removeSavedSticker`/`sendSticker`；新增 `src/stickerStore.ts`（`data/stickers.json` `0600` + `data/stickers-cache/`，`autoTagStickerImage` 自动识图打标、`extractStickerTokens` 剥离并过滤未知 ID、`detectImageMimeFromMagic` 真实图像魔数校验）；接入 `BotEngine`（`send_wx_sticker` RPC 防跨会话）与 `chatWorker`（冷却控制、提示词目录注入、纯表情包回复支持）；新增 `/api/stickers*` 路由与「系统与安全 → 表情包库管理」面板。
  - **允许语音接入（Gemini Live 文本转音频流 + 可选 Gemini 3.8 TTS → `wx --voice`，2026-12-27）**：`WxClient` 新增 `sendVoice`；新增 `src/voiceTtsClient.ts`（`buildWavFromPcm24kMono` 24kHz PCM 封 WAV、`detectExplicitVoiceRequest` 含否定词排除、`sanitizeTextForSpeech`、`shouldReplyWithVoice` 严格限定仅入站语音或用户显式请求时触发；默认 `gemini_live` 保活复用 `gemini-live-1` WebSocket 省 RPD，支持切换 `gemini_tts` `gemini-3.8-flash-lite-tts`/`gemini-3.8-flash-tts`）；接入 `BotEngine`（`send_wx_voice` RPC，沙箱 `_voice/` 临时 WAV 即发即删）、`chatWorker`（失败自动降级回退文字）、`POST /api/voice/test-send` 及「设置 → 微信语音回复」统一配置与测试面板。已修复 Live WS 建连超时（握手字段 `interaction_id` → `id`、设置 `binaryType = 'arraybuffer'` 并兼容 `Blob`/`ArrayBuffer`/批次帧解码、补齐握手阶段 `close` 快速失败监听）并补充回归测试。
  - **Decision 判定文案全量优化与阈值调优（2026-12-27）**：基于 `qwenpaw` 线上日志（2026-12-25 13:50 ~ 12-27 10:43，1,512 条 `[DECISION]`）复盘，优化 `src/decisionClient.ts` 全部 7 项判定问题文案（强化 `should_reply` 防机器人循环接话与安慰豁免、收敛 `should_memorize` 降低低收益空跑、明晰 `secondary_ttl` 时间刻度、强化 `need_workbench` 宁缺毋滥与只读查询拦截并保留未明确要求生成文件时的保守判定），同步更新 `src/memoryWorker.ts` 办公附件只读提示文案；远程 `qwenpaw` `settings.json` 原地调整：`periodicChimeIn.threshold` `0.772 → 0.790`、`memory.secondaryMemorizeThreshold` `0.43 → 0.50`，并在 `学海墨香分享阁` 为「大肥鱼」（`wxid_9ulb3qi52vvl22`）配置单成员覆写（`chimeInThreshold: 0.85`、`periodicChimeInThreshold: 0.92`、`lateNightChimeInThreshold: 0.90`）。
  - **聊天沙箱媒体权限修复（2026-12-26）**：修复 `setpriv(uid=1000)` 降权后热挂载 `agy` 无法读取新下载图片/表情包/附件（`stat /tmp/.agy-ns-jail/workspace/media/...: permission denied`）的问题——`wxClient.downloadMedia` 创建 `media/` 与落盘最终媒体文件后立即调用 `chownForSandboxUser`；`AgyHotSession.sendTurn` 每轮发送前与 `AgyFastReplyPool.runFastPrompt` 拷贝 `stageFiles` 后递归同步属主；`chownForSandboxUser` 增加属主比对避免重复 `chown` 系统调用；已同步 `qwenpaw`、远端 `npm run build` + 31/31 回归测试通过并重启生效。
  - **密钥轮换同步修复（2026-12-26）**：修复通过 Web UI `PUT /api/settings` 更新密钥时新 Key 仅写入 `settings.json` 而被 `data/.env.secrets` 旧 Key 覆盖导致 401 的问题（新增 `extractIncomingSecretUpdates` + `upsertExternalSecrets` 原子写入 `data/.env.secrets` `0600` 并清空 `settings.json` 明文字段；`TRACE_SECRET_RE` 增加 `AQ.` 前缀脱敏）；已同步 `qwenpaw` 并通过 30/30 回归测试，实测 `gemini-decision-2` 恢复 HTTP 200（`295ms`）。
  - **安全复审修复（R-01 ～ R-09，详见 `SECURITY_REAUDIT_FIX_REPORT_2026-12-25.md`）**：已同步 `qwenpaw`、远端 `npm run build` 与 **29/29 回归测试通过**、重启 `gemini-wechat` 正常运行；`decision.apiKey`/`aiStudio.apiKey` 已迁移至 `data/.env.secrets`（`0600`）并从 `settings.json` 清空；旧 `.agy-sandbox` 与 `data/workbench-san` 已清理；全部 4 组线上临时目录探针（`setpriv uid 1000` + 私有 HOME + `--conversation` 续聊、默认 strict init 拒绝、`stream-json --json-schema`、沙箱超时/abort 零孤儿进程）均通过；公网伪造三头仍 `isLocal=false`。
  - **V-01 / V-02 补救（2026-12-26，详见 `SECURITY_REAUDIT_FIX_VERIFICATION_2026-12-26.md`）**：① V-01 已修复并同步 `qwenpaw`、远端 `npm run build` + **31/31 回归测试通过**（security 15 + workbench 9 + mention 4 + wx 3）、重启 `gemini-wechat` 正常运行；`search_web` 在工作台被宿主策略拒绝且不在 `permissions.allow`、已加入 `permissions.deny`，聊天模式不变；② V-02 已删除线上两份含旧明文 Key 的备份 `settings.json.bak.20261225` 与 `settings.json.bak.reaudit.20261225234241`，项目/日志明文 Key 模式扫描仅剩 `data/.env.secrets`（0600，预期）与测试中的合成 dummy 串；**旧的 `decision.apiKey`/`aiStudio.apiKey` 仍需用户在 Google 控制台手动吊销并轮换**。
  - UDS 套接字短路径 `/tmp/.wb-run/` 修复 `EADDRINUSE`
  - 命中工作台待审批时聊天线程跳过回复 + 私聊繁忙严格追加主会话
  - 修复 `agy` MCP 权限规则 `mcp(workbench/workbench_exec)` 与 `--mode auto`（实测生成 `out.docx` 成功）
  - 工作台布局重构（已同步 `qwenpaw`，待 `git commit`）：任务横条改为 `[状态]HH:MM:SS ·会话名·模型 (N思维链/M命令)`；`DESIGN.md` 新增「悬浮窗高度最高不超过整个窗口的 70%」规范（`max-height: 70vh; max-height: 70dvh;`）；移除工作台选项卡下的「工作台系统提示词（agy）」板块；工作台改为左右两栏（左：生效中授权窗口 & 运行中任务、实时命令与外网安检审计流；右：待审批工作台授权队列、6 小时独立隔离沙箱文件管理）；「工作台参数、护栏与外部提醒推送」改为顶部按钮触发 `70vh/70dvh` 悬浮窗（`<dialog id="wb-settings-dialog">`）
  - 新增工作台 `agy` 独立系统提示词通道（`prompts/workbench-system.md`、`persona.workbenchSystemPromptFile`、`workbench.systemPromptEnabled`、`grant.systemPromptHash` 首次及变更后自动注入、`/api/workbench/system-prompt`、`composeWorkbenchPrompt` 24,000 字符独立预算、前端工作台编辑器与「记忆与人设」联动）
  - 调优 `src/decisionClient.ts` 提示词：`should_reply` 增强负面情绪安慰识别并在 `false_description` 显式豁免；修复 `secondary_ttl` 错别字与跨天/当日时间刻度语义冲突（注：`askSecondaryTtl` 当前无调用入口）
  - 新增记忆模块审批可选开关（已同步 `qwenpaw` 并重启生效，SHA-256 一致，待 `git commit`）：`POST /api/memory/approval-toggle`、`GET /api/memory/scopes` 返回 `requireApprovalForAutoExtract` / `allowGroupAutoMemory`、`mergeClientSettingsUpdate` 布尔规范化，以及前端待审队列一键 `审批：开/关` 按钮与记忆参数复选框（关闭审批后私聊普通事实直写本会话 `diary.md`，疑似指令风险内容仍强制待审，禁止自动写入 `global`）。
- 历史遗留未提交文件（与工作台无关，请勿误混提交）：`src/wxClient.ts`、`tests/wx.file_upload.test.mjs`、`GEMINI_SECURITY_FIX_PROMPT.md`、`SECURITY_AUDIT_REPORT_2026-12-25.md`、`security-audit/`。

---

## 6. 本地模拟测试环境（`sim/`，2026-12-26 新增）

> 用途：在**不接触真实微信**的前提下，用真实 `agy` + 真实 `gemini-decision-2` 回放多人群聊/私聊场景做产品测试与阈值评估。完整报告见 `sim/TEST_REPORT_2026-12-26.md`。

### 6.1 目录结构

| 路径 | 说明 |
| --- | --- |
| `sim/remote/` | 从 `qwenpaw` **只读**拉取的 `settings.json` 与 `prompts/*.md`（基线，勿改） |
| `sim/mock/launcher.cs` | C# 启动器源码（C# 5，csc 编译）；**必须直接写 stdout 原始 UTF-8 字节流**，管道场景 `Console.OutputEncoding` 不生效会导致中文乱码 |
| `sim/mock/wx-mock.mjs` | mock wx 逻辑；argv 经环境变量 `SIM_WX_ARGV`（JSON 数组）传入 |
| `sim/bin/wx-mock.exe` | 编译产物（`WxClient` 用 `spawn(shell:false)`，必须是真 `.exe`） |
| `sim/state/` | mock 状态：`messages.json`/`media.json`/`queue.jsonl`/`outbox.jsonl`/`calls.jsonl`/`cursor.txt`/`seq.json`/`members.json`/`chats.json`/`me.json` |
| `sim/run/` | 隔离运行根（`dist/`+`public/`+`prompts/`+`settings.json`+`data/`+`sandboxes/`），端口 **3799** |
| `sim/fixtures/` | 测试夹具：`blue.png`/`red.png`/`anim.gif`/`tone.wav`/`voice.amr`/`note.txt`/`sneaky.txt`/`evil.exe`/`evil.png` |
| `sim/tools/*.mjs` | `setup`（生成运行根）、`reset-state`（覆盖重置状态+机器人 cursor/history）、`harness`（注入/读出站）、`scenario-batch{1,2a,3,4a,4b}`、`sample-thresholds`、`eval-thresholds`、`probe-*` |
| `sim/tmp/` | 临时产物（场景结果 JSON、阈值采样、探针脚本） |

### 6.2 启动与复现

```powershell
# 编译 mock wx（覆盖编译，无需删除）
& 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe' /nologo /target:exe /out:sim\bin\wx-mock.exe sim\mock\launcher.cs

# 生成运行根与夹具
node sim/tools/setup.mjs
node sim/tools/make-fixtures.mjs
node sim/tools/make-media-fixtures.mjs

# 启动（密钥仅走环境变量，不落盘；须用后台任务，Start-Process 会被父 shell 回收）
$env:SIM_STATE_DIR="$PWD\sim\state"; $env:SIM_WX_SCRIPT="$PWD\sim\mock\wx-mock.mjs"
$env:SIM_NODE=(Get-Command node).Source
$env:GEMINI_DECISION_API_KEY='<key>'; $env:HTTPS_PROXY='http://127.0.0.1:7897'; $env:NO_PROXY='localhost,127.0.0.1,::1'
node sim/run/dist/index.js
```

### 6.3 模拟环境与线上的偏离（仅 `sim/run/settings.json`）

| 项 | 线上 | 模拟 | 原因 |
| --- | --- | --- | --- |
| `agy.isolateProcess` | `true` | `false` | Windows 无 `unshare`，命名空间隔离不可用 |
| `wx.binPath` | `/usr/local/bin/wx` | `sim/bin/wx-mock.exe` | 不接触真实微信 |
| `webUi.port` | 3721 | 3799 | 避免端口冲突 |
| `watchChats` | 4 个真实会话 | 模拟群 + 老班长 + 朔九. | 测试夹具 |
| `decision.proxyUrl` | `127.0.0.1:7890` | `127.0.0.1:7897` | 本地仅 7897 可达 |

### 6.4 已知坑位（踩过的）

1. **中文乱码**：C# 启动器在管道场景必须写原始 UTF-8 字节，否则 Node `setEncoding('utf-8')` 读到 GBK 重编码字节 → 机器人抱怨「乱码」、Decision 吃到乱码分数。
2. **@ 夹具格式**：微信真实格式是 `@昵称` **后接** U+2005（不是 `@`+U+2005+昵称）。产品代码 `isMentioningSelf` 本身正确。
3. **cursor 语义**：机器人把持久化 cursor 作为 `--after` 传给 mock，重置状态时必须同步重置 `sim/run/data/wx-cursor.txt`，否则新注入消息被全部跳过。
4. **进程生命周期**：必须用后台任务启动 `node sim/run/dist/index.js`；`Start-Process` 启动的进程会随父 shell 退出被回收（表现为「agy 热进程已关闭」刷屏后进程消失）。
5. **`--json` 是无值开关**：mock 解析 argv 时不能对它 `i++` 跳过下一个参数。

### 6.5 本轮测试发现（待修复，详见报告）

| 优先级 | 项 | 位置 |
| --- | --- | --- |
| P0 | 记忆分层阈值失效：近期计划（82.6~94.6%）全部落入长期记忆，`secondaryTtlHours` 形同虚设 | `src/decisionClient.ts:221-233`（`should_memorize` 的 true/false 描述未区分长期/二级） |
| P0 | 工作台辅助门槛误判：带附件时门槛降到 `detectThreshold-0.25=0.40`，p=57.6% 即触发门控并本轮不回复 | `src/memoryWorker.ts:899-902` + `src/chatWorker.ts:3340-3342`（任何 `file` 都算办公附件） |
| P1 | 沙箱文件列表/下载缺 Passkey 二次验证（同组 renew/DELETE 都有） | `src/server.ts:1079-1104` |
| P1 | 群聊负面情绪被提炼为敏感个人信息（「被裁员」）进待审队列 | 记忆提炼提示词 |
| P2 | 图片/表情包通道未透传 `blockedExecutable`，伪装 PE 被拦但无用户提示 | `src/chatWorker.ts:1410-1428` |
| P2 | `askSecondaryTtl` 无调用入口，二级记忆 TTL 恒为固定值 | `src/decisionClient.ts:235` |
| P2 | `detectExecutableFile` 未覆盖 `.py/.mjs/.cjs/.svg/.html/.url/.iso`/Mach-O/无 shebang 脚本（出站侧已拦） | `src/wxClient.ts:35-78` |
| P3 | 语音**发送**能力不存在（全库仅 `sendText`/`sendFile`；入站语音识别正常） | — |

**阈值评估结论（35 条真实样本）**：`periodicChimeIn.threshold=0.772`、`decision.chimeInThreshold=0.65`、`webSearchThreshold=0.48`、`networkRecommendThreshold=0.6` 均合理（提问 84~91% / 负面情绪 96~98% / 闲聊 <16% / 群友对话 <9% / 需联网 97.9~98.7%，区分度干净）；**仅记忆分层阈值（0.78/0.43）失效**。

---

## 7. 记忆 V2 生产只读跟踪（2026-12-27 新增）

针对 `sim/MEMORY_V2_SLOWDOWN_REPORT_2026-12-27.md` 的慢回复问题，新增零第三方依赖的生产只读采集器与离线分析器，**不修改线上业务代码、`settings.json`、`data/` 或 `prompts/`**。

### 7.1 脚本与用法

| 文件 | 说明 |
| --- | --- |
| `scripts/memory-v2-trace.mjs` | 采集器（v1.0.1）：日志尾部跟踪 + 系统/进程/记忆目录扫描与单文件读延迟采样 + embedding 主动探测（复用应用 `node_modules` 的 `@google/genai` + `undici`，与生产同样走 ProxyAgent）+ metrics 5 分钟桶采集 |
| `scripts/memory-v2-analyze.mjs` | 离线分析器：读 trace 目录 / `.jsonl` / `.jsonl.gz` / `.tar.gz`，输出中文 Markdown 报告与可选 `--json summary.json` |

- 采集器命令：`once`（一轮试采后退出，不写 pid）、`run`（常驻前台，写 pid）、`start`/`stop`/`status`（本机独立常驻模式）。常用参数：`--app-dir`、`--out-dir`、`--log-dir`、`--sample-interval-ms`（默认 60000）、`--probe-interval-ms`（300000）、`--batch-interval-ms`（1800000）、`--query-timeout-ms`（默认 8000，线上托管用 15000）、`--batch-timeout-ms`（默认 16000，线上托管用 20000）、`--batch-size`（8）、`--backfill-window-min`（默认 30）、`--retention-days`（14）、`--no-probe`、`--no-batch`。
- 输出事件（`trace-YYYY-MM-DD.jsonl`，旧于 2 天自动 gzip，保留 14 天）：`meta`（配置摘要不含明文 key，仅 `keySha8`/`keySource`；dist 四文件 sha256 前 12 位）、`sample`（load、MemAvailable、agy.real 数量/RSS/CPU、主进程 RSS/启动时长、记忆目录扫描耗时与 20 类计数、向量缓存 items/字节、代理端口 TCP 探测）、`probe`（`mode=query|batch`，`ok/ms/timedOut/errCode/errMsg/embeddingCount/vecLen`，并标注 `underGoLimit`=是否 <2500ms、`underBatchLimit`=是否 <15000ms）、`metrics`（5 分钟桶，首次全量后仅变更即新桶）、`msg`（仅元数据：chat/sender/dir/backend/chars，**不存消息正文与回复正文**）、`decision`（含耗时 ms 与原始判定摘要）、`info/warn/error`（经脱敏与截断）、`compaction`、`cont`（续行）。
- 日志跟踪支持轮转/截断与 `tracker-state.json` 断点续读（首次或状态丢失时仅回填最近 30 分钟 / 末尾 256KB，避免无日期历史续行错判）。`redact()` 屏蔽 `AIza*`、`AQ.*`、`sk-*`、Bearer、`api_key/token/password/secret` 赋值及 URL 凭据；`[记忆 Wiki:*]` INFO 行剥离记忆正文。**v1.0.1 隐私修复**：`[MESSAGE]` 多行长回复续行不再作为 `cont` 落盘（直接跳过）；`INFO_KEEP_RE` 增补 `热重载|配置|退出信号|优雅关闭|监听流|已连接|暂停` 以保留热重载/优雅退出诊断行。
- 本地验证：分析器用法 `node scripts/memory-v2-analyze.mjs <trace目录|trace-*.tar.gz|文件...> [--json summary.json]`。

### 7.2 远端部署位置（`qwenpaw`）

| 路径 | 说明 |
| --- | --- |
| `$NAS/persist/memory-trace/memory-v2-trace.mjs` | 采集器 v1.0.1（0755）；SHA-256 `6d0035282467f74f25e0df09fe6f7e60d5bec3c6e1e2d9061070458ba9527126`（本地/远端一致） |
| `$NAS/persist/memory-trace/data/` | `trace-YYYY-MM-DD.jsonl`、`tracker-state.json`、`tracker.pid`、`daemon.log`（仅本机 `start` 模式用） |
| `/var/log/memory-v2-trace.out.log` / `.err.log` | `supervisord` 托管时的 stdout/stderr 日志（容器本地） |
| `$NAS/persist/memory-trace/qwenpaw-restore.sh.bak.20261227` | 修改前的恢复脚本备份 |

- 采集器已以 `[program:memory-v2-trace]` 写入 `$NAS/qwenpaw-restore.sh` 的 `blocks` 字典并注册进 `supervisord`（`autostart=true`、`autorestart=true`、`priority=55`、`run` 子命令、`--query-timeout-ms 15000 --batch-timeout-ms 20000`）。Pod 重启后执行 `qwenpaw-restore.sh` 会永久拉起；**不要**用 `node ... stop`（会被 supervisord 自动重启），改用 `supervisorctl -c /etc/supervisor/conf.d/supervisord.conf stop|start|restart memory-v2-trace`。采集器 `run` 自行写 `tracker.pid`，`status` 仍可用。

```bash
# 远端状态与启停
NAS=/run/csi/mount-root/nas/4079184d856ecc166ed19d4887083405/workspaces/default
TR="$NAS/persist/memory-trace"
supervisorctl -c /etc/supervisor/conf.d/supervisord.conf status memory-v2-trace
node "$TR/memory-v2-trace.mjs" status --out-dir "$TR/data"
supervisorctl -c /etc/supervisor/conf.d/supervisord.conf restart memory-v2-trace
# 一次性试采（不写 pid）
node "$TR/memory-v2-trace.mjs" once --app-dir "$NAS/gemini-wechat" --out-dir "$TR/data" --log-dir /var/log
# 打包最近 trace 回本地分析
cd "$TR/data" && tar -czf /tmp/memory-trace-$(date +%F).tar.gz trace-*.jsonl* tracker-state.json
```

```powershell
# 本地取回并分析（Windows 必须具备 tar 命令）
scp qwenpaw:/tmp/memory-trace-YYYY-MM-DD.tar.gz .
node scripts/memory-v2-analyze.mjs .\memory-trace-YYYY-MM-DD.tar.gz --json summary.json
```

### 7.3 首次线上验证结果（2026-12-27 15:25–15:38 SGT）

- 远端 `once` 试采：119 事件 / 0 解析失败；真实 trace 回本地经分析器完整出报告（配对 7 次“末条入站→出站回复” p50=16000ms；metrics 32 桶/35 次回复加权均值 15.69s，Decision 139 次均值 462ms）。
- **线上 embedding key 有效**（`file:GEMINI_AISTUDIO_API_KEY`，sha8 `d9dde422`，proxy `http://127.0.0.1:7890`）；**query 单条探测耗时剧烈抖动**：1.08s、8.34s、10.61s、13.92s 成功，另一次 8.0s 截断超时；**batch 8 条稳定 0.72~0.80s** → 生产 `embedQuery` 的 2500ms 上限极易命中，印证报告根因。
- 环境快照：load1 0.4~0.98、MemAvailable ≈1.45GB、5 个 `agy.real` 合计 RSS ≈1.77GB、主进程 RSS 302~309MB、记忆目录扫描 386~712ms（20 文件 / 28,096 字节，单文件最长 33~63ms）、向量缓存 93 items / 390,652B。
- 服务状态：注册进 supervisord 时恢复脚本 `update` 把 `gemini-wechat`、`wx-backup` 识别为 changed 重启了一次；随后全部 RUNNING，`gemini-wechat` PID 76069、`/api/auth/status` HTTP 200、四个会话与快反槽均预热就绪；`memory-v2-trace` PID 76070 RUNNING 并由 supervisord 托管。
- **本地环境清理**：已验证本地 `settings.json` 中失效的旧 key（`decision.apiKey` sha8 `87b230c1`、`aiStudio.apiKey` sha8 `9c906382`）已原地替换为有效新 Key（sha8 `d9dde422`，与线上一致的 key），无本地 `data/.env.secrets`；本地 `once` 探测 query 1.25s / batch 8 条 0.61s 成功，trace 中无明文 key。文档不记录明文 key。

### 7.4 首份跟踪报告诊断要点（2026-12-27 18:15 采样，报告 `result.md`）

- 总体：741 事件（sample 167 / probe 45 / metrics 159 原始快照→去重后 53 桶 / decision 104 / msg 109 / info 140 / warn 3 / cont 10）；回复 49 次加权平均 16.23s；Decision 211 次均值 467ms；query 36 次探测 p50 1052ms，32/36 正常（≤1.45s），4 次慢（8336ms、8006ms 截断超时、13922ms、10613ms）全部集中在开始采集的 15:26–15:36；15:42 后所有 query 探测 736–1442ms、无超时，batch 9/9 成功 720–1408ms。→ **本轮回复慢不是 embedding 服务整体不可用/持续慢导致**；query 慢与小时回复时长的 r=-0.562 反向，属早期冷启动噪声。
- 最慢桶：18:00 桶 29.09s = 老班长私聊 17:59:12 发文本 + 17:59:15 发 DOCX 修改稿 → 17:59:41 回复；Decision 334ms，无需工作台/联网，Decision 后 agy 读附件生成约 23s，与记忆召回无关；10:05（32.99s）/13:30（32.43s）在采集开始前，无法归因。17:30（19.62s）/17:55（19.58s）/16:20（18.55s）附近 query 探测均正常（736–1003ms），日志显示 Decision 后 agy 生成 8–14s，主要耗时在模型生成。
- **记忆侧最可疑模块（报告 P2-1）**：`memoryStore.getEntries` 每次调用同步全量读该 scope 记忆文件，单次扫描 20 文件/28.7KB 实测 p50 488.61ms / p90 778.84ms / p99 1073.5ms / max 1282.86ms；每轮正常回复 `buildTurnRecallBlockAsync` 同步调用 `getEntries(chatId)` + `getEntries(global)`（私聊跨群再逐群 `getEntries`，≥3 次）；`memoryExtractor` 每次提炼还有 2 次 `getEntries` + Stage2 recall（再次 embedQuery），`recall` 在缺向量≤12 时会同步补算 `embedDocuments`。小时级 r=0.973 但仅 4 个小时点，无统计显著性，仅作线索；需在 chatWorker 内加分阶段耗时或给 `getEntries` 做内存缓存+版本失效后再定量。
- 干扰项：日志 `配置与人设提示词已热重载` 会触发 4 个主会话 + 快反槽重预热（16:19 两轮、16:34/16:35/16:38、17:29/17:31），造成 agy 数 6、RSS 最高 2.17GB、load1 最高 5.52、MemAvailable 低至 ~1.21GB 等抖动；4 次应用重启（15:36 恢复脚本、15:53 与 16:38 管理员 passkey、17:13:50 `收到退出信号，正在优雅关闭` 无管理员日志，疑似外部 supervisor/平台重启，非崩溃）重置热会话并污染趋势，分析时应剔除重启窗口。
- 报告口径注意：metrics 事件是同一 bucket 的重复快照，分析器按 `bucket.ts` 去重，报告数字正确；第 7 节小时相关性仅 4 个点不具统计显著性；第 5 节群聊“首条入站→回复”p90 95.9s/max 172s 是因为群聊多数消息机器人不回复而被算法累积配对，不代表单条回复延迟，有意义的指标是“末条入站→回复”p50 18s / p90 27.3s / max 30s。
- **v1.0.1 已部署**：修复 `[MESSAGE]` 多行回复续行落入 `cont` 导致正文落盘的隐私缺陷；远端已停止→替换→清理 `trace-2026-12-27.jsonl` 中 10 条 `cont` 事件（剩 751 条）→重启为 `memory-v2-trace` PID 82688 RUNNING（`gemini-wechat` PID 80335 未受影响）。用户本地 `memory-trace-2026-12-27.tar.gz` 为修复前打包，仍含 10 条 `cont` 原文，勿公开传播，需重新导出请从远端 `$NAS/persist/memory-trace/data/` 取。
