export type ChatKind = 'group' | 'direct';
export type BackendKind = 'agy' | 'dsh' | 'aistudio';
export type EffortLevel = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface WxSettings {
  binPath: string;
  serverUrl: string;
  account: string;
  cursorFile: string;
  reconnectDelayMs: number;
  sendWaitSeconds: number;
  /** 项目启动时是否自动调起本地 wx-cli 守护进程（默认 false） */
  autoStartDaemon?: boolean;
}

export interface AgySettings {
  binPath: string;
  model: string;
  effort: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  sandbox: boolean;
  sandboxDir: string;
  disableTerminal: boolean;
  disableSlashCommands: boolean;
  printTimeoutSeconds: number;
  decisionTimeoutSeconds: number;
  hotMount?: boolean;
  useSharedServer?: boolean;
  isolateProcess?: boolean;
  enforceStrictToolAllowlist?: boolean;
  allowedTools?: string[];
  allowedMcpTools?: string[];
  deniedMcpTools?: string[];
}

export interface PersonaSettings {
  systemPromptFile: string;
  dshSystemPromptFile?: string;
  workbenchSystemPromptFile?: string;
  modelPromptFiles?: Record<string, string>;
}

export interface MemberThresholdOverride {
  displayName?: string;
  chimeInThreshold?: number;
  periodicChimeInThreshold?: number;
  lateNightChimeInThreshold?: number;
  webSearchThreshold?: number;
  memorizeThreshold?: number;
  secondaryMemorizeThreshold?: number;
}

export interface WatchChatConfig {
  name: string;
  chatId: string;
  type: ChatKind;
  enabled: boolean;
  replyQuoteOnMention?: boolean;
  activeWindowSeconds?: number;
  maxChimeInsPerWindow?: number;
  debounceMs?: number;
  recentContextMessages?: number;
  emptyMentionContextMessages?: number;
  periodicChimeInEnabled?: boolean;
  periodicChimeInIntervalSeconds?: number;
  periodicChimeInThreshold?: number;
  idleResetMinutes?: number;
  idleResetMinInputTokens?: number;
  modelOverride?: string;
  effortOverride?: EffortLevel | '';
  /** 私聊是否允许触发工作台授权提醒（仅对 type='direct' 生效，默认 true） */
  workbenchEnabled?: boolean;
  /** 是否允许在该会话自主发送表情包（默认跟随全局 stickers.enabled） */
  stickersEnabled?: boolean;
  /** 是否允许在该会话回复语音条（默认跟随全局 voiceReply.enabled） */
  voiceReplyEnabled?: boolean;
  /** 是否允许在该会话生成图片（默认跟随全局 imageGen.enabled） */
  imageGenEnabled?: boolean;
  /** 该会话每日生图上限（0=无限，留空跟随全局默认） */
  imageGenDailyLimit?: number;
  memberThresholds?: Record<string, MemberThresholdOverride>;
}

export interface ContextSettings {
  enableCompaction?: boolean;
  maxTurnsBeforeCompact: number;
  maxCharsBeforeCompact: number;
  maxCompactionsBeforeReset: number;
  summaryLookbackHours: number;
  historyRetentionHours: number;
  idleResetMinutes?: number;
  idleResetMinInputTokens?: number;
  contextWindowTokens?: number;
  groupBackgroundMessages?: number;
  mentionContextMessages?: number;
  emptyMentionContextMessages?: number;
  enableQuoteContext?: boolean;
  quoteContextBefore?: number;
  quoteContextAfter?: number;
  periodicBufferMaxMessages?: number;
  queuedMergeMaxMessages?: number;
  summaryMaxMessages?: number;
  fastReplyDirectContextMessages?: number;
}

export interface MediaSettings {
  enabled: boolean;
  enableStickers: boolean;
  enableImages: boolean;
  enableVoice: boolean;
  enableFiles?: boolean;
  ffmpegPath: string;
  downloadWaitSeconds: number;
  maxCacheFiles: number;
  cacheRetentionDays?: number;
}

export type LinkSafetyScannerProvider = 'none' | 'google_safe_browsing' | 'cloudflare_url_scanner';

export interface LinkSafetySettings {
  enabled?: boolean;
  curlTimeoutSeconds?: number;
  scannerProvider?: LinkSafetyScannerProvider;
  googleSafeBrowsingApiKey?: string;
  cloudflareAccountId?: string;
  cloudflareApiToken?: string;
  cloudflareVisibility?: 'public' | 'unlisted';
  scannerTimeoutSeconds?: number;
  proxyUrl?: string;
}

export interface DecisionSettings {
  provider: 'gemini-decision' | 'agy';
  apiKey: string;
  model: string;
  proxyUrl?: string;
  testTimeoutMs?: number;
  chimeInThreshold: number;
  webSearchThreshold: number;
  enableWebSearchDecision: boolean;
  fallbackToAgy: boolean;
  includeImages?: boolean;
}

export interface DshFallbackSettings {
  enabled: boolean;
  dshBinPath: string;
  profile: string;
  provider: string;
  model: string;
  effort?: string;
  workbuddyPluginPath: string;
  dshTuiPatchPath?: string;
  displayName: string;
  timeoutSeconds: number;
  autoFailoverOnExhausted: boolean;
  autoRecoverToAgy: boolean;
}

export interface AiStudioSettings {
  enabled: boolean;
  apiKey: string;
  model: string;
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  proxyUrl?: string;
  timeoutSeconds: number;
  displayName: string;
}

export type GeminiLiveSurface = 'auto' | 'live_interactions' | 'bidi_generate_content';
export type GeminiLiveThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';
export type GeminiLiveResponseModality = 'AUDIO' | 'TEXT';
export type GeminiLiveVadMode = 'auto' | 'manual';

export interface GeminiLiveSettings {
  enabled: boolean;
  apiKey: string;
  model: string;
  customModel?: string;
  surface?: GeminiLiveSurface;
  thinkingLevel?: GeminiLiveThinkingLevel;
  responseModality?: GeminiLiveResponseModality;
  voice?: string;
  language?: string;
  vadMode?: GeminiLiveVadMode;
  enableGoogleSearch?: boolean;
  enableInputTranscription?: boolean;
  enableOutputTranscription?: boolean;
  ephemeralTokenTtlSeconds?: number;
  proxyUrl?: string;
  timeoutSeconds: number;
  displayName?: string;
}

export interface LateNightSettings {
  enabled: boolean;
  startTime: string; // HH:mm, e.g. "00:45"
  endTime: string; // HH:mm, e.g. "06:00"
  intervalSeconds?: number;
  chimeInThreshold?: number;
}

export interface PeriodicChimeInSettings {
  enabled: boolean;
  intervalSeconds: number;
  threshold?: number;
}

export interface QuotaSettings {
  pollIntervalSeconds: number;
  exhaustedThreshold: number;
}

export interface ConcurrencySettings {
  enabled: boolean;
  fastReplyPoolSize: number;
  staleQueueTimeoutSeconds: number;
  staleQueueMinNewMessages: number;
  quoteWhenBusy: boolean;
  syncFastReplyToMain: boolean;
}

export type MemoryTier = 'long_term' | 'secondary';
export type MemoryFactKind = 'fact' | 'preference' | 'event';
export type MemoryApprovalStatus = 'approved' | 'pending' | 'rejected';
export type MemoryPageKind = 'index' | 'person' | 'topic' | 'recent';
export type MemoryActionKind = 'ADD' | 'UPDATE' | 'DELETE' | 'NOOP';

export interface MemoryRelation {
  targetId?: string;
  targetName: string;
  relation: string;
  note?: string;
}

export interface MemoryWikiPageMeta {
  kind: MemoryPageKind;
  key: string;
  title: string;
  filePath: string;
  entryCount: number;
  updatedAt: string;
  relations?: MemoryRelation[];
}

export interface DreamingScopeChange {
  op: 'ADD' | 'UPDATE' | 'DELETE' | 'PROMOTE' | 'EXPIRE' | 'FLAG_PENDING' | 'INDEX';
  summary: string;
}

export interface DreamingScopeResult {
  scope: string;
  scopeLabel: string;
  backupDir: string;
  historyMessagesReviewed: number;
  added: number;
  updated: number;
  deleted: number;
  promoted: number;
  expiredPurged: number;
  pendingFlagged: number;
  indexUpdated: boolean;
  changes: DreamingScopeChange[];
  rolledBackAt?: string;
}

export interface DreamingRunSummary {
  runId: string;
  startedAt: string;
  finishedAt: string;
  trigger: 'scheduled' | 'manual';
  provider: 'aistudio' | 'agy';
  model?: string;
  scopes: DreamingScopeResult[];
}

export interface MemorySettings {
  enabled: boolean;
  scanIntervalSeconds?: number;
  dailyOrganizeEnabled?: boolean;
  memorizeThreshold: number;
  secondaryMemorizeThreshold?: number;
  secondaryTtlHours?: number;
  maxEntriesPerChat: number;
  maxGlobalEntries: number;
  coreInjectCount: number;
  recallTopK: number;
  autoExtractProvider: 'aistudio_first' | 'agy_only';
  /** 群聊自动提炼长期记忆开关（保留向后兼容字段，审批由 requireApprovalForAutoExtract 统一控制） */
  allowGroupAutoMemory?: boolean;
  /** 自动提炼结果是否必须经过管理员审批才写入 Wiki（默认 true，私聊与群聊统一跟随；疑似指令与 global 永远强制拦截） */
  requireApprovalForAutoExtract?: boolean;
  /** 私聊短静默聚合触发秒数（默认 75s） */
  directIdleExtractSeconds?: number;
  /** 私聊未处理消息达到此数量时立即触发提取（默认 20） */
  directMaxBatchMessages?: number;
  /** 是否启用 Gemini Embedding 混合检索（默认 true，失败自动降级到词法+实体检索） */
  embeddingEnabled?: boolean;
  /** Embedding 模型名称（默认 gemini-embedding-001） */
  embeddingModel?: string;
  /** 是否启用离线 Dreaming 每日巩固（默认跟随 dailyOrganizeEnabled !== false） */
  dreamingEnabled?: boolean;
  /** 每日定时 Dreaming 小时（0~23，默认 4） */
  dreamingHour?: number;
  /** 每日定时 Dreaming 分钟（0~59，默认 0） */
  dreamingMinute?: number;
  /** Dreaming 执行引擎（'aistudio' | 'agy'，默认 'aistudio'） */
  dreamingProvider?: 'aistudio' | 'agy';
  /** Dreaming 覆写模型名称 */
  dreamingModel?: string;
  /** Dreaming 思考强度覆写 */
  dreamingEffort?: EffortLevel | 'minimal' | '';
  /** 常驻 index.md 最大注入行数（默认 120） */
  maxIndexLines?: number;
  /** 私聊回复时是否单向只读穿透参考该好友在各群的已批准人物档案（默认 true；群聊永远禁止穿透） */
  allowDirectCrossGroupRead?: boolean;
  /** 暂时停用长期记忆：大于第一个阈值（secondaryMemorizeThreshold）全部进短期记忆，且禁止 Dreaming 晋升/新增长期记忆 */
  disableLongTermMemory?: boolean;
}

export interface MemoryEntry {
  id: string;
  scope: string; // 'global' or chatId
  tier?: MemoryTier;
  expiresAt?: string;
  content: string;
  subject?: string;
  subjectId?: string;
  tags: string[];
  weight: number; // 1~5
  createdAt: string;
  updatedAt: string;
  hits: number;
  // 审计溯源字段 (F-03)
  kind?: MemoryFactKind;
  sourceChatId?: string;
  sourceMessageIds?: string[];
  authorId?: string;
  approvedBy?: string;
  approvalStatus?: MemoryApprovalStatus;
  // V2 分层 Wiki 元数据
  pageKind?: MemoryPageKind;
  pageKey?: string;
  topicTitle?: string;
  relations?: MemoryRelation[];
}

export interface PendingMemoryCandidate {
  id: string;
  scope: string; // 宿主强制为 chatId，绝不为 'global'
  scopeLabel: string;
  tier: MemoryTier;
  ttlHours?: number;
  content: string;
  kind: MemoryFactKind;
  subject?: string;
  subjectId?: string;
  tags: string[];
  sourceChatId: string;
  sourceMessageIds: string[];
  authorId?: string;
  createdAt: string;
  status: MemoryApprovalStatus;
  reviewedBy?: string;
  reviewedAt?: string;
  // V2 Mem0 操作与 Diff 审批字段
  operation?: 'ADD' | 'UPDATE' | 'DELETE';
  targetEntryId?: string;
  previousContent?: string;
  pageKind?: MemoryPageKind;
  pageKey?: string;
  topicTitle?: string;
  relations?: MemoryRelation[];
}

export interface SecuritySettings {
  /** 管理员微信 senderId 白名单（严格按 senderId 校验，禁止按显示名授权） */
  adminIds?: string[];
}

export type WorkbenchNetworkMode = 'public_only' | 'allowlist';

export interface WorkbenchNotifySettings {
  telegramEnabled?: boolean;
  telegramBotToken?: string;
  telegramChatId?: string;
  telegramProxyUrl?: string;
  serverChanEnabled?: boolean;
  serverChanKey?: string;
  consolePublicUrl?: string;
  browserNotificationEnabled?: boolean;
  soundAlertEnabled?: boolean;
}

export interface WorkbenchSettings {
  enabled: boolean;
  /** 是否将工作台系统提示词注入到工作台 agy 会话（默认 true） */
  systemPromptEnabled?: boolean;
  /** gemini-decision-2 判定需要工作台的概率阈值 (0~1) */
  detectThreshold: number;
  /** gemini-decision-2 判定建议开启受控外网的概率阈值 (0~1) */
  networkRecommendThreshold: number;
  /** 私聊收到附件且未在生成回复时的等待合并毫秒数（默认 3000ms） */
  directAttachmentDebounceMs: number;
  /** 管理员私聊是否免审直通默认工作台（默认 false，走控制台审批） */
  allowAdminAutoApprove: boolean;
  /** 审批面板预填默认模型 */
  defaultModel: string;
  /** 审批面板预填默认思考强度 */
  defaultEffort: EffortLevel;
  /** 审批面板预填默认临时提升时长（分钟） */
  defaultDurationMinutes: number;
  /** 审批面板预填默认硬性最大轮数 */
  defaultMaxTurns: number;
  /** 待审申请超时自动失效时长（分钟，默认 30） */
  pendingExpireMinutes: number;
  /** 工作台沙箱滑动保留时长（小时，默认 6） */
  sandboxRetentionHours: number;
  /** 忙碌到期后的续期宽限时长（分钟，默认 30） */
  expiryGraceMinutes: number;
  /** 工作台单轮执行超时（秒，默认 300） */
  turnTimeoutSeconds: number;
  /** 工作台单条沙箱命令超时（秒，默认 60） */
  commandTimeoutSeconds: number;
  /** 沙箱硬内存限制（MB，默认 1024） */
  maxMemoryMb: number;
  /** 沙箱最大进程数（默认 64） */
  maxProcesses: number;
  /** 沙箱单文件大小上限（MB，默认 50） */
  maxSingleFileMb: number;
  /** 单私聊工作区总容量上限（MB，默认 300） */
  maxSandboxMb: number;
  /** 受控外网放行模式 */
  networkMode: WorkbenchNetworkMode;
  /** 严格白名单模式下的允许公网域名列表 */
  allowedDomains: string[];
  /** NAS 持久化只读工具链 venv 目录（只读锁定路径） */
  toolchainVenvPath?: string;
  /** NAS 持久化只读中文字体目录（只读锁定路径） */
  toolchainFontsPath?: string;
  /** 外部提醒推送设置（Telegram Bot / 方糖 Server酱） */
  notify?: WorkbenchNotifySettings;
}

export type WorkbenchRequestStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface WorkbenchApprovalRequest {
  id: string;
  chatId: string;
  chatName: string;
  senderId: string;
  senderName: string;
  triggerSummary: string;
  recentMessages: string[];
  attachmentNames: string[];
  hasOfficeAttachment: boolean;
  decisionProb: number;
  networkRecommended: boolean;
  networkProb: number;
  status: WorkbenchRequestStatus;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  reviewedBy?: string;
  reviewedAt?: number;
  grantId?: string;
}

export interface WorkbenchGrant {
  id: string;
  chatId: string;
  chatName: string;
  model: string;
  effort: EffortLevel;
  allowNetwork: boolean;
  durationMinutes: number;
  maxTurns: number;
  usedTurns: number;
  grantedAt: number;
  expiresAt: number;
  approvedBy: string;
  conversationId: string | null;
  systemPromptHash?: string | null;
  revokedAt?: number | null;
}

export interface WorkbenchSandboxFileInfo {
  relativePath: string;
  name: string;
  size: number;
  mtimeMs: number;
}

export interface WorkbenchSandboxMeta {
  chatId: string;
  chatName: string;
  dirPath: string;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  busy: boolean;
  pendingExpiryNotice: boolean;
  graceExpiresAt: number | null;
  fileCount: number;
  totalBytes: number;
}

export interface WorkbenchActiveRun {
  runId: string;
  chatId: string;
  chatName: string;
  grantId: string;
  model: string;
  effort: EffortLevel;
  allowNetwork: boolean;
  startedAt: number;
  currentCommand?: string | null;
  commandCount: number;
}

export interface WorkbenchAuditEntry {
  id: string;
  timestamp: number;
  chatId: string;
  chatName: string;
  kind:
    | 'request_created'
    | 'request_approved'
    | 'request_rejected'
    | 'grant_revoked'
    | 'grant_expired'
    | 'run_started'
    | 'run_finished'
    | 'run_aborted'
    | 'command_exec'
    | 'network_allowed'
    | 'network_blocked'
    | 'sandbox_expiring'
    | 'sandbox_cleaned'
    | 'sandbox_renewed'
    | 'notify_sent';
  summary: string;
  detail?: string;
  ok?: boolean;
}

export interface WorkbenchErrorReport {
  id: string;
  timestamp: number;
  chatId: string;
  chatName: string;
  model: string;
  effort: EffortLevel;
  error: string;
  isSecurityViolation?: boolean;
}

export type WorkbenchTraceStepKind =
  | 'thinking'
  | 'tool_call'
  | 'command_exec'
  | 'agent_response'
  | 'system';

export interface WorkbenchTraceStep {
  id: string;
  timestamp: number;
  stepIndex?: number;
  kind: WorkbenchTraceStepKind;
  status: 'running' | 'done' | 'error' | 'blocked';
  title: string;
  content?: string;
  toolName?: string;
  toolParameters?: Record<string, unknown> | null;
  toolOutput?: string;
  command?: string;
  cwd?: string;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  durationMs?: number;
}

export interface WorkbenchRunRecord {
  runId: string;
  chatId: string;
  chatName: string;
  grantId: string;
  model: string;
  effort: EffortLevel;
  allowNetwork: boolean;
  conversationId: string | null;
  baselineStepIndex?: number;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  startedAt: number;
  finishedAt?: number | null;
  durationSeconds?: number;
  promptPreview: string;
  deliverables: Array<{ displayName: string; relativePath: string }>;
  error?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    thinking_tokens?: number;
    total_tokens?: number;
  };
  steps: WorkbenchTraceStep[];
}

export interface WorkbenchRunSummary {
  runId: string;
  chatId: string;
  chatName: string;
  model: string;
  effort: EffortLevel;
  allowNetwork: boolean;
  conversationId: string | null;
  baselineStepIndex?: number;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  startedAt: number;
  finishedAt?: number | null;
  durationSeconds?: number;
  promptPreview: string;
  deliverables: Array<{ displayName: string; relativePath: string }>;
  error?: string;
  stepCount: number;
  thinkingCount: number;
  commandCount: number;
  usage?: WorkbenchRunRecord['usage'];
}

export interface WorkbenchSnapshot {
  enabled: boolean;
  pendingRequests: WorkbenchApprovalRequest[];
  activeGrants: WorkbenchGrant[];
  activeRuns: WorkbenchActiveRun[];
  sandboxes: WorkbenchSandboxMeta[];
  auditLogs: WorkbenchAuditEntry[];
  recentErrors: WorkbenchErrorReport[];
  recentRuns: WorkbenchRunSummary[];
}

export interface WebUiAuthSettings {
  enabled: boolean;
  bypassLocal: boolean;
  trustProxy: boolean;
  tokenTtlSeconds: number;
  requirePasskey2FA: boolean;
  /** 受控反向代理写入的单一客户端 IP 头，默认 x-real-ip（绝不优先信任客户端可伪造的 CF-Connecting-IP） */
  trustedIpHeader?: string;
  /** 允许访问的 Host 白名单（不含协议，如 hakimi.laobanzhang.de5.net:8443） */
  allowedHosts?: string[];
}

export interface WebUiSettings {
  host: string;
  port: number;
  auth?: WebUiAuthSettings;
}

export interface BotSettings {
  autoStart: boolean;
  maxLogEntries: number;
}

export interface StickerSettings {
  enabled: boolean;
  cooldownSeconds: number;
  maxPerReply: number;
  autoTagOnImport: boolean;
}

export interface VoiceReplySettings {
  enabled: boolean;
  provider: 'gemini_live' | 'gemini_tts';
  ttsModel: 'gemini-3.8-flash-lite-tts' | 'gemini-3.8-flash-tts';
  ttsVoice: string;
  ttsStyle?: string;
  maxChars: number;
  sendTranscriptText: boolean;
  keepAliveMinutes: number;
}

export type ImageGenQuality = 'standard' | 'original';

export interface ImageGenSettings {
  enabled: boolean;
  detectThreshold: number;
  modelOverride?: string;
  effortOverride?: EffortLevel | '';
  timeoutSeconds: number;
  maxConcurrent: number;
  imageQuality: ImageGenQuality;
  defaultGroupDailyLimit: number;
  defaultDirectDailyLimit: number;
}

export type UsageMonitorMode = 'auto' | 'standalone' | 'cli';
export type UsageMonitorRange = 'today' | '24h' | '7d' | '14d' | '30d' | 'all';

export interface UsageMonitorSettings {
  enabled: boolean;
  mode: UsageMonitorMode;
  standaloneUrl: string;
  standaloneToken?: string;
  /** 只读锁定本地脚本根目录，禁止通过 Web API 修改 */
  pluginDir?: string;
  timeoutMs: number;
  cacheTtlSeconds: number;
  autoIncludeSandboxRoots: boolean;
  /** 仅统计机器人相关请求（默认 true）：CLI 模式自动注入 4 环境变量硬隔离，Standalone 混流时过滤并提醒 */
  botOnly: boolean;
}

export interface UsageMonitorSummary {
  calls: number;
  sessions: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  responseTokens: number;
  totalTokens: number;
  cacheHitPct: number | null;
  avgTps: number | null;
  avgTtftSec: number | null;
  costUsd: number;
  savedCostUsd: number;
  unpricedCalls: number;
}

export interface UsageMonitorTrendPoint {
  label: string;
  ts?: number;
  calls: number;
  totalTokens: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  costUsd: number;
}

export interface UsageMonitorModelItem {
  label: string;
  shortName: string;
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  responseTokens: number;
  totalTokens: number;
  cacheHitPct: number | null;
  avgTps: number | null;
  avgTtftSec: number | null;
  costUsd: number;
  unpricedCalls: number;
  tokenSharePct: number;
  costSharePct: number;
}

export interface UsageMonitorSessionItem {
  cascadeId: string;
  shortId: string;
  title: string;
  appSource: string;
  primaryModel: string;
  stepCount: number;
  totalTokens: number;
  cacheHitPct: number | null;
  costUsd: number;
  lastModifiedMs: number;
  wechatChatId?: string;
  wechatChatName?: string;
  wechatChatType?: ChatKind;
  isWorkbench?: boolean;
}

export interface UsageMonitorReport {
  enabled: boolean;
  available: boolean;
  source: 'standalone' | 'cli' | 'none';
  mode: UsageMonitorMode;
  range: UsageMonitorRange;
  fetchedAt: number;
  cached: boolean;
  hasData: boolean;
  summary: UsageMonitorSummary;
  trend: UsageMonitorTrendPoint[];
  models: UsageMonitorModelItem[];
  sessions: UsageMonitorSessionItem[];
  diagnostics: {
    error?: string | null;
    fallbackNote?: string | null;
    detectedCliScript?: string | null;
    recommendedExtraScanDirsJson: string;
    botOnly: boolean;
    filteredNonBotSessions: number;
    mixedTrafficWarning?: string | null;
    recommendedIsolatedEnvText: string;
  };
}

export interface UsageMonitorTestResult {
  available: boolean;
  source: 'standalone' | 'cli' | 'none';
  latencyMs: number;
  hasData: boolean;
  calls: number;
  sessions: number;
  error?: string | null;
  fallbackNote?: string | null;
  detectedCliScript?: string | null;
  recommendedExtraScanDirsJson: string;
  botOnly: boolean;
  filteredNonBotSessions: number;
  mixedTrafficWarning?: string | null;
  recommendedIsolatedEnvText: string;
}

export interface Settings {
  wx: WxSettings;
  agy: AgySettings;
  persona: PersonaSettings;
  watchChats: WatchChatConfig[];
  context: ContextSettings;
  media?: MediaSettings;
  stickers?: StickerSettings;
  voiceReply?: VoiceReplySettings;
  imageGen?: ImageGenSettings;
  usageMonitor?: UsageMonitorSettings;
  linkSafety?: LinkSafetySettings;
  decision?: DecisionSettings;
  dshFallback?: DshFallbackSettings;
  aiStudio?: AiStudioSettings;
  geminiLive?: GeminiLiveSettings;
  lateNight?: LateNightSettings;
  periodicChimeIn?: PeriodicChimeInSettings;
  quota?: QuotaSettings;
  concurrency?: ConcurrencySettings;
  memory?: MemorySettings;
  security?: SecuritySettings;
  workbench?: WorkbenchSettings;
  webUi: WebUiSettings;
  bot: BotSettings;
}

export interface WxMe {
  accountId: string;
  alias: string | null;
  nickname: string;
  username: string;
}

export interface WxChatSummary {
  id: string;
  peerId: string;
  displayName: string;
  kind: 'group' | 'direct' | string;
  unreadCount?: number;
}

export interface WxMessageMentions {
  all?: boolean;
  self?: boolean;
  userIds?: string[];
  state?: string;
}

export interface WxMessageQuote {
  id?: string;
  serverId?: string;
  senderId?: string;
  senderName?: string;
  body?: string | null;
  text?: string | null;
  embeddedText?: string | null;
  type?: number;
}

export interface WxMessageLink {
  title?: string;
  description?: string;
  url?: string;
}

export interface WxMessage {
  id: string;
  serverId?: string;
  threadId: string;
  peerId: string;
  senderId: string;
  senderName?: string;
  direction: 'incoming' | 'outgoing' | string;
  body: string | null;
  type: number;
  appMessageType?: number | null;
  createdAt: string;
  mentions?: WxMessageMentions | null;
  quote?: WxMessageQuote | null;
  link?: WxMessageLink | null;
  media?: unknown[];
}

export interface WxWatchEvent {
  cursor?: string;
  kind?: string;
  createdAt?: string;
  data?: {
    direction?: string;
    messageId?: string;
    threadId?: string;
    origin?: string;
    change?: string;
  };
  event?: {
    cursor?: string;
    kind?: string;
    createdAt?: string;
    data?: {
      direction?: string;
      messageId?: string;
      threadId?: string;
      origin?: string;
      change?: string;
    };
  };
}

export interface HistoryRecord {
  id: string;
  serverId?: string;
  msgType?: number;
  chatId: string;
  senderId: string;
  senderName: string;
  direction: 'incoming' | 'outgoing';
  text: string;
  timestamp: number;
  isMentionSelf?: boolean;
  mediaKind?: 'sticker' | 'image' | 'voice' | 'file';
  mediaRelativePath?: string;
  mediaAbsolutePath?: string;
  mediaMimeType?: string;
  mediaFilename?: string;
}

export interface AgyQuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  resetTime?: string | null;
  description?: string | null;
}

export interface AgyQuotaGroup {
  name: string;
  description?: string;
  buckets: AgyQuotaBucket[];
}

export interface AccountUsageSnapshot {
  fetchedAt: number | null;
  error: string | null;
  groups: AgyQuotaGroup[];
  geminiExhausted: boolean;
}

export interface BotUsageStats {
  usageDate?: string;
  agyCalls: number;
  agyInputTokens: number;
  agyOutputTokens: number;
  agyTotalTokens: number;
  dshCalls: number;
  dshInputTokens: number;
  dshOutputTokens: number;
  dshTotalTokens: number;
  dshWorkbuddyCredits: number;
  aiStudioCalls: number;
  aiStudioInputTokens: number;
  aiStudioOutputTokens: number;
  aiStudioTotalTokens: number;
  decisionCalls: number;
  decisionInputTokens: number;
  decisionTotalDurationMs?: number;
  decisionDurationCount?: number;
  imageGenCalls?: number;
  totalReplyCount?: number;
  totalReplyDurationMs?: number;
  agyReplyCount?: number;
  agyReplyDurationMs?: number;
  aiStudioReplyCount?: number;
  aiStudioReplyDurationMs?: number;
  dshReplyCount?: number;
  dshReplyDurationMs?: number;
  recentReplyDurationsMs?: number[];
  recentAgyReplyDurationsMs?: number[];
  recentAiStudioReplyDurationsMs?: number[];
  recentDshReplyDurationsMs?: number[];
  latestOutputTps?: number | null;
  latestOutputTpsBackend?: BackendKind | null;
  latestOutputTpsAt?: number | null;
  recentOutputTps?: number[];
  recentAgyOutputTps?: number[];
  recentAiStudioOutputTps?: number[];
  recentDshOutputTps?: number[];
}

export type SecurityAlertKind =
  | 'permission_wall'
  | 'executable_blocked'
  | 'unsafe_link_blocked'
  | 'disallowed_tool_blocked'
  | 'active_attachment_blocked'
  | 'sandbox_violation'
  | 'auth_lockout'
  | 'workbench_alert'
  | 'workbench_sandbox_expiring';

export interface SecurityAlert {
  id: string;
  timestamp: number;
  kind: SecurityAlertKind;
  chatId?: string;
  chatName?: string;
  senderName?: string;
  message: string;
  detail?: string;
}

export interface ChatSessionState {
  chatId: string;
  chatName: string;
  type: ChatKind;
  backend: BackendKind;
  workerThreadId?: number | null;
  decisionThreadId?: number | null;
  agyHotMounted?: boolean;
  queuedChimeIns?: number;
  conversationId: string | null;
  dshSessionId: string | null;
  aiStudioInteractionId: string | null;
  initialized: boolean;
  turnCount: number;
  charCount: number;
  lastInputTokens: number;
  compactionCount: number;
  totalReplies: number;
  totalReplyDurationMs?: number;
  replyDurationCount?: number;
  avgReplyDurationMs?: number | null;
  lastReplyDurationMs?: number | null;
  lastReplyAt: number | null;
  lastSummary: string | null;
  lastSummaryAt: number | null;
  activeUntil: number | null;
  chimeInCount: number;
  imageGenCountToday?: number;
  imageGenDate?: string;
  imageGenBusy?: boolean;
  pendingShiftNotice?: string | null;
  busy: boolean;
}

export type LogLevel = 'info' | 'warn' | 'error' | 'message' | 'decision' | 'compaction';

export interface LogEntry {
  id: string;
  timestamp: number;
  level: LogLevel;
  chatId?: string;
  chatName?: string;
  summary: string;
  detail?: unknown;
}

export interface WxUpdateStatus {
  repo: string;
  currentVersion: string | null;
  latestTag: string | null;
  latestVersion: string | null;
  publishedAt: string | null;
  releaseUrl: string;
  hasUpdate: boolean;
  lastCheckedAt: number | null;
  lastError: string | null;
  lastNotifiedTag: string | null;
}

export interface BotSnapshot {
  running: boolean;
  wxConnected: boolean;
  wxWatcherRunning: boolean;
  me: WxMe | null;
  startedAt: number;
  activeBackend: BackendKind;
  activeModelLabel: string;
  lateNightActive: boolean;
  lateNightWindow: string;
  sessions: ChatSessionState[];
  watchChats: WatchChatConfig[];
  agyModel: string;
  agySandbox: boolean;
  agyHotMountEnabled?: boolean;
  agyServerRunning?: boolean;
  fastReplyPoolSize?: number;
  fastReplyPoolReady?: number;
  memoryEnabled?: boolean;
  decisionProvider: 'gemini-decision' | 'agy';
  decisionModel: string;
  decisionReady: boolean;
  geminiLiveEnabled?: boolean;
  geminiLiveModel?: string;
  geminiLiveSurface?: 'live_interactions' | 'bidi_generate_content';
  geminiLiveReady?: boolean;
  accountUsage: AccountUsageSnapshot;
  botUsage: BotUsageStats;
  securityAlerts: SecurityAlert[];
  workbench?: WorkbenchSnapshot;
  wxUpdate?: WxUpdateStatus;
}
