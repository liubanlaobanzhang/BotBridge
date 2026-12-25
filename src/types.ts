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
  /** 群聊自动提炼长期记忆开关（默认 false，仅进入待审队列且强制本群 secondary） */
  allowGroupAutoMemory?: boolean;
  /** 自动提炼结果是否必须经过管理员审批才写入 diary.md（默认 true） */
  requireApprovalForAutoExtract?: boolean;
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
}

export interface SecuritySettings {
  /** 管理员微信 senderId 白名单（严格按 senderId 校验，禁止按显示名授权） */
  adminIds?: string[];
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

export interface Settings {
  wx: WxSettings;
  agy: AgySettings;
  persona: PersonaSettings;
  watchChats: WatchChatConfig[];
  context: ContextSettings;
  media?: MediaSettings;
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
}

export type SecurityAlertKind =
  | 'permission_wall'
  | 'executable_blocked'
  | 'unsafe_link_blocked'
  | 'disallowed_tool_blocked'
  | 'active_attachment_blocked'
  | 'sandbox_violation'
  | 'auth_lockout';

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
}
