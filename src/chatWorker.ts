import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker, parentPort, threadId, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import {
  AgyClient,
  ContextLimitError,
  DisallowedToolCallError,
  DisallowedToolsExposedError,
  QuotaExhaustedError,
  type AgyPromptResult,
} from './agyClient.js';
import { AiStudioClient, type AiStudioImageAttachment } from './aiStudioClient.js';
import { ConfigManager } from './config.js';
import {
  GeminiDecisionClient,
  type DecisionEvalRequest,
  type DecisionEvalResult,
} from './decisionClient.js';
import { DshClient } from './dshClient.js';
import { BotLogger } from './logger.js';
import { IdentityStore } from './identityStore.js';
import { sanitizeOutboundGroundingLinks } from './linkSafety.js';
import { HybridMemoryRetriever } from './memoryEmbedding.js';
import { extractImageGenToken } from './imageGenClient.js';
import {
  DiaryMemoryStore,
  evaluateAutoMemoryPolicy,
  isConfiguredAdmin,
  type TurnRecallMetrics,
} from './memoryStore.js';
import { extractStickerTokens, StickerStore } from './stickerStore.js';
import { sanitizeTextForSpeech, shouldReplyWithVoice } from './voiceTtsClient.js';
import {
  assertRegularFileInSandbox,
  detectInstructionLikeMemory,
  sanitizeSandboxTree,
  validateOutboundAttachment,
} from './securityUtils.js';
import { resolveEffectiveMemoryThresholds, resolveEffectiveThreshold } from './thresholdResolver.js';
import type {
  BackendKind,
  ChatSessionState,
  EffortLevel,
  HistoryRecord,
  LogLevel,
  MemoryFactKind,
  MemoryTier,
  SecurityAlertKind,
  WatchChatConfig,
  WxMe,
  WxMessage,
} from './types.js';

interface WorkerInitData {
  rootDir: string;
  chatCfg: WatchChatConfig;
  initialSession: ChatSessionState;
  activeBackend: BackendKind;
  me: WxMe | null;
}

interface PendingBatchItem {
  message: WxMessage;
  senderName: string;
  formattedText: string;
  timestamp: number;
  mediaKind?: 'sticker' | 'image' | 'voice' | 'file';
  mediaRelativePath?: string;
  mediaAbsolutePath?: string;
  mediaMimeType?: string;
  mediaFilename?: string;
  mediaBlockedExecutable?: boolean;
  quotedMediaKind?: 'sticker' | 'image' | 'voice' | 'file';
  quotedMediaRelativePath?: string;
  quotedMediaAbsolutePath?: string;
  quotedMediaMimeType?: string;
  quotedMediaFilename?: string;
  quotedMediaTranscript?: string;
  quotedMediaBlockedExecutable?: boolean;
  isEmptyMention?: boolean;
  incomingMediaMs?: number;
}

interface MemoryRecallStageMetrics {
  enabled: boolean;
  initMs: number;
  loadMs: number;
  cacheHits: number;
  cacheMisses: number;
  fileReads: number;
  indexReads: number;
  embeddingEnsureMs: number;
  embeddingMissing: number;
  embeddingUpdated: number;
  embeddingAsyncBg: boolean;
  embeddingQueryMs: number;
  embeddingQueryHit: boolean;
  recallScoreMs: number;
  crossGroupMs: number;
  crossGroupCalled: boolean;
  crossGroupSkippedReason?: string;
  crossGroupFileReads: number;
  crossGroupHits: number;
  recalledCount: number;
  totalMs: number;
}

interface PromptBuildStageTimings {
  historyMediaMs: number;
  memory: MemoryRecallStageMetrics;
  promptBuildMs: number;
}

interface ReplyStageTimings {
  backend: BackendKind | 'agy-fast-slot';
  mode: 'direct' | 'mention' | 'chime_in';
  isFirstTurn: boolean;
  modelRetried?: boolean;
  totalMs: number;
  decisionMs?: number;
  incomingMediaMs: number;
  batchMediaMs: number;
  historyMediaMs: number;
  promptBuildMs: number;
  sandboxPrepMs: number;
  modelMs: number;
  linkSafetyMs: number;
  sendMs: number;
  voiceSendMs: number;
  textSendMs: number;
  stickerSendMs: number;
  outboundDiffMs: number;
  outboundUploadMs: number;
  outboundFiles: number;
  compactionMs: number;
  memory: MemoryRecallStageMetrics;
}

function emptyMemoryStageMetrics(enabled: boolean): MemoryRecallStageMetrics {
  return {
    enabled,
    initMs: 0,
    loadMs: 0,
    cacheHits: 0,
    cacheMisses: 0,
    fileReads: 0,
    indexReads: 0,
    embeddingEnsureMs: 0,
    embeddingMissing: 0,
    embeddingUpdated: 0,
    embeddingAsyncBg: false,
    embeddingQueryMs: 0,
    embeddingQueryHit: false,
    recallScoreMs: 0,
    crossGroupMs: 0,
    crossGroupCalled: false,
    crossGroupFileReads: 0,
    crossGroupHits: 0,
    recalledCount: 0,
    totalMs: 0,
  };
}

function formatStageTimingSummary(t: ReplyStageTimings): string {
  const m = t.memory;
  const cacheTag = `${m.cacheHits > 0 ? 'hit' : 'miss'}/r=${m.fileReads}`;
  const embQueryTag = m.embeddingQueryHit ? 'ok' : m.embeddingMissing > 0 ? 'miss' : 'off';
  const crossTag = m.crossGroupCalled
    ? `${m.crossGroupMs}ms[f=${m.crossGroupFileReads}/hit=${m.crossGroupHits}]`
    : m.crossGroupSkippedReason
      ? `0ms[skip:${m.crossGroupSkippedReason}]`
      : '0ms[off]';
  const memPart = m.enabled
    ? `${m.totalMs}ms(首轮=${m.initMs}ms 读盘=${m.loadMs}ms[${cacheTag}] 向量补=${m.embeddingEnsureMs}ms 向量查=${m.embeddingQueryMs}ms[${embQueryTag}] 跨群=${crossTag} 命中=${m.recalledCount})`
    : 'off';
  const attachTotal =
    t.incomingMediaMs +
    t.batchMediaMs +
    t.historyMediaMs +
    t.sandboxPrepMs +
    t.outboundDiffMs +
    t.outboundUploadMs;
  const parts = [
    `[耗时剖析] backend=${t.backend} mode=${t.mode} first=${t.isFirstTurn ? 1 : 0}${t.modelRetried ? ' retry=1' : ''} total=${t.totalMs}ms`,
    `召回=${memPart}`,
    `模型=${t.modelMs}ms`,
    `附件=${attachTotal}ms(入=${t.incomingMediaMs}ms 批图=${t.batchMediaMs}ms 历史图=${t.historyMediaMs}ms 沙箱=${t.sandboxPrepMs}ms 出站diff=${t.outboundDiffMs}ms 发回=${t.outboundUploadMs}ms/${t.outboundFiles}件)`,
    `外链=${t.linkSafetyMs}ms`,
    `发送=${t.sendMs}ms`,
  ];
  if (typeof t.decisionMs === 'number') {
    parts.push(`decision=${t.decisionMs}ms`);
  }
  if (t.compactionMs > 0) {
    parts.push(`压缩=${t.compactionMs}ms`);
  }
  return parts.join(' | ');
}

const INCOMING_MEDIA_NAME_RE =
  /^media\/(sticker|image|voice|file)_\d{13}_[a-z0-9]{6}\.[a-z0-9]+$/i;

const OFFICE_ATTACHMENT_EXTS = new Set([
  '.docx',
  '.doc',
  '.pptx',
  '.ppt',
  '.xlsx',
  '.xls',
  '.pdf',
  '.odt',
  '.odp',
  '.ods',
]);

export function isOfficeAttachmentName(filename?: string): boolean {
  if (!filename) return false;
  const ext = path.extname(filename.trim().toLowerCase());
  return OFFICE_ATTACHMENT_EXTS.has(ext);
}

const MAX_SANDBOX_RETURN_FILES = 5;
const MAX_SANDBOX_RETURN_BYTES = 100 * 1024 * 1024;

function shouldSkipSandboxEntry(name: string): boolean {
  if (!name) return true;
  if (name === '.git' || name === 'node_modules' || name === '_outbox' || name === 'turns') return true;
  if (name.startsWith('.') || name.startsWith('~$')) return true;
  const lower = name.toLowerCase();
  if (lower.endsWith('.raw') || lower.endsWith('.tmp') || lower.endsWith('.swp')) return true;
  return false;
}

function snapshotSandboxFiles(sandboxDir: string): Map<string, { mtimeMs: number; size: number }> {
  const result = new Map<string, { mtimeMs: number; size: number }>();
  if (!sandboxDir || !fs.existsSync(sandboxDir)) return result;

  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (shouldSkipSandboxEntry(ent.name)) continue;
      const full = path.join(dir, ent.name);
      // 严禁跟随符号链接 (F-01 / F-02)
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(full);
      } else if (lst.isFile()) {
        result.set(path.resolve(full), { mtimeMs: lst.mtimeMs, size: lst.size });
      }
    }
  };

  walk(sandboxDir);
  return result;
}

interface OutboundCandidateFile {
  absolutePath: string;
  relativePath: string;
  displayName: string;
  mtimeMs: number;
}

interface BlockedOutboundFile {
  relativePath: string;
  displayName: string;
  reason: string;
  detectedMime: string;
}

function diffModifiedSandboxFiles(
  sandboxDir: string,
  before: Map<string, { mtimeMs: number; size: number }>,
  batch: PendingBatchItem[],
  toolModifiedPaths?: string[],
): { allowed: OutboundCandidateFile[]; blocked: BlockedOutboundFile[] } {
  const after = snapshotSandboxFiles(sandboxDir);
  const nameMap = new Map<string, string>();
  for (const item of batch) {
    if (item.mediaAbsolutePath && item.mediaFilename) {
      nameMap.set(path.resolve(item.mediaAbsolutePath), item.mediaFilename);
    }
    if (item.quotedMediaAbsolutePath && item.quotedMediaFilename) {
      nameMap.set(path.resolve(item.quotedMediaAbsolutePath), item.quotedMediaFilename);
    }
  }

  // 若本轮 stream-json 已明确上报写工具修改路径，则严格限定只回传本轮工具显式修改的文件 (F-02)
  const toolTouchedSet =
    Array.isArray(toolModifiedPaths) && toolModifiedPaths.length > 0
      ? new Set(toolModifiedPaths.map((p) => path.resolve(p)))
      : null;

  const allowed: OutboundCandidateFile[] = [];
  const blocked: BlockedOutboundFile[] = [];

  for (const [absPath, info] of after.entries()) {
    if (info.size <= 0 || info.size > MAX_SANDBOX_RETURN_BYTES) continue;

    const relPath = path.relative(sandboxDir, absPath).replace(/\\/g, '/');
    const prev = before.get(absPath);
    if (prev) {
      if (prev.mtimeMs === info.mtimeMs && prev.size === info.size) continue;
    } else {
      // 跳过原始入站媒体文件
      if (INCOMING_MEDIA_NAME_RE.test(relPath)) continue;
    }

    if (toolTouchedSet && !toolTouchedSet.has(path.resolve(absPath))) {
      continue;
    }

    const mapped = nameMap.get(path.resolve(absPath));
    const displayName = (mapped || path.basename(absPath)).replace(/[<>:"/\\|?*]/g, '_');

    try {
      const verified = assertRegularFileInSandbox(sandboxDir, absPath);
      const check = validateOutboundAttachment(verified, displayName);
      if (!check.allowed) {
        blocked.push({
          relativePath: relPath,
          displayName,
          reason: check.reason || '不在被动文件白名单中',
          detectedMime: check.detectedMime,
        });
        continue;
      }
      allowed.push({
        absolutePath: verified,
        relativePath: relPath,
        displayName,
        mtimeMs: info.mtimeMs,
      });
    } catch (err) {
      blocked.push({
        relativePath: relPath,
        displayName,
        reason: (err as Error).message,
        detectedMime: 'unknown',
      });
    }
  }

  allowed.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    allowed: allowed.slice(0, MAX_SANDBOX_RETURN_FILES),
    blocked,
  };
}

interface IncomingPayload {
  message: WxMessage;
  senderName: string;
  formattedText: string;
  timestamp: number;
  isMention: boolean;
  isEmptyMention?: boolean;
}

const CHIME_IN_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    should_reply: { type: 'boolean', description: '是否适合在此时自然插话回复' },
    reason: { type: 'string', description: '用简短中文说明决定插话或保持沉默的理由' },
  },
  required: ['should_reply', 'reason'],
  additionalProperties: false,
};

function parseHmMinutes(hhmm: string, fallbackMinutes: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec((hhmm || '').trim());
  if (!m) return fallbackMinutes;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMinutes;
  return h * 60 + min;
}

if (!parentPort) {
  throw new Error('chatWorker.ts 必须在 Worker 线程中运行');
}

const port = parentPort;
const init = workerData as WorkerInitData;

class ChatWorkerRunner {
  private readonly rootDir = init.rootDir;
  private readonly config: ConfigManager;
  private readonly logger: BotLogger;
  private readonly agy: AgyClient;
  private readonly dsh: DshClient;
  private readonly aiStudio: AiStudioClient;
  private readonly decision: GeminiDecisionClient;
  private readonly memoryStore: DiaryMemoryStore;
  private readonly memoryRetriever: HybridMemoryRetriever;
  private readonly identityStore: IdentityStore;
  private readonly stickerStore: StickerStore;
  private lastStickerSentAt = 0;

  private decisionWorker: Worker | null = null;
  private decisionThreadId: number | null = null;
  private decisionRpcSeq = 0;
  private pendingDecisionRpcs = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  private chatCfg: WatchChatConfig = init.chatCfg;
  private session: ChatSessionState = {
    ...init.initialSession,
    workerThreadId: threadId,
    decisionThreadId: null,
    agyHotMounted: false,
    queuedChimeIns: 0,
    busy: false,
  };
  private activeBackend: BackendKind = init.activeBackend;
  private me: WxMe | null = init.me;
  private running = true;

  private taskQueue: Promise<void> = Promise.resolve();
  private generationBusy = false;
  private directEvalInFlight = false;
  private incomingSeq = 0;
  private queuedChimeIn: {
    batch: PendingBatchItem[];
    enqueuedAt: number;
    enqueuedIncomingSeq: number;
    needWebSearch?: boolean;
    decisionMs?: number;
    countForActiveWindow: boolean;
  } | null = null;
  private queuedChimeInScheduled = false;
  private queuedDirectBatch: PendingBatchItem[] = [];
  private queuedDirectScheduled = false;
  private fastReplySyncNotes: string[] = [];

  private pendingBatch: PendingBatchItem[] = [];
  private debounceTimer: NodeJS.Timeout | null = null;
  private periodicBuffer: PendingBatchItem[] = [];
  private periodicTimer: NodeJS.Timeout | null = null;
  private activeWindowTimer: NodeJS.Timeout | null = null;
  private idleCheckTimer: NodeJS.Timeout | null = null;

  private historyCache: HistoryRecord[] | null = null;
  private rpcSeq = 0;
  private pendingRpcs = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  constructor() {
    this.config = new ConfigManager(this.rootDir);
    this.logger = new BotLogger(50);
    // 转发 worker 内 logger 到主线程
    this.logger.on('log', (entry) => {
      this.emitLog(entry.level, entry.summary, entry.detail);
    });
    this.agy = new AgyClient(this.config, this.logger);
    this.dsh = new DshClient(this.config, this.logger);
    this.aiStudio = new AiStudioClient(this.config);
    this.decision = new GeminiDecisionClient(this.config);
    this.memoryStore = new DiaryMemoryStore(this.rootDir);
    this.memoryRetriever = new HybridMemoryRetriever(this.rootDir, this.config);
    this.identityStore = new IdentityStore(this.rootDir);
    this.stickerStore = new StickerStore(this.rootDir);

    if (this.session.activeUntil && this.session.activeUntil <= Date.now()) {
      this.session.activeUntil = null;
    }

    this.spawnDecisionWorker();
    this.scheduleActiveWindowExpiry();
    this.startPeriodicTimer();
    this.startIdleCheckTimer();
    this.emitState();
    this.emitLog(
      'info',
      `独立聊天线程 #${threadId} 已就绪 (${this.chatCfg.type === 'group' ? '群聊' : '私聊'})`,
    );

    if (this.activeBackend === 'agy' && this.chatCfg.enabled) {
      void this.warmupAgyHotSession();
    }
  }

  private spawnDecisionWorker(): void {
    const workerScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'decisionWorker.js');
    if (!fs.existsSync(workerScript)) {
      this.emitLog('warn', `未找到 decisionWorker.js，将在当前线程内回退执行 Decision`);
      return;
    }
    const w = new Worker(workerScript, {
      workerData: {
        rootDir: this.rootDir,
        chatId: this.chatCfg.chatId,
        chatName: this.chatCfg.name,
      },
    });
    this.decisionWorker = w;
    w.on('message', (msg: Record<string, unknown>) => {
      if (msg.type === 'ready') {
        this.decisionThreadId = typeof msg.threadId === 'number' ? msg.threadId : null;
        this.session.decisionThreadId = this.decisionThreadId;
        this.emitState();
        this.emitLog('info', `独立 Decision 子线程 #${this.decisionThreadId} 已就绪`);
        return;
      }
      if (msg.type === 'reply') {
        const reqId = String(msg.reqId || '');
        const pending = this.pendingDecisionRpcs.get(reqId);
        if (!pending) return;
        this.pendingDecisionRpcs.delete(reqId);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(String(msg.error || 'Decision 子线程执行失败')));
      }
    });
    w.on('error', (err) => {
      this.emitLog('warn', `Decision 子线程异常: ${err.message}`);
    });
    w.on('exit', (code) => {
      for (const [, p] of this.pendingDecisionRpcs) {
        p.reject(new Error(`Decision 子线程退出 (code=${code})`));
      }
      this.pendingDecisionRpcs.clear();
      if (this.decisionWorker === w) {
        this.decisionWorker = null;
        this.decisionThreadId = null;
        this.session.decisionThreadId = null;
        this.emitState();
        if (this.running) {
          setTimeout(() => {
            if (this.running && !this.decisionWorker) this.spawnDecisionWorker();
          }, 1500);
        }
      }
    });
  }

  private callDecisionEvaluate(req: DecisionEvalRequest): Promise<DecisionEvalResult> {
    if (!this.decisionWorker) {
      return this.decision.evaluate(req);
    }
    const reqId = `d${threadId}-${++this.decisionRpcSeq}`;
    return new Promise<DecisionEvalResult>((resolve, reject) => {
      this.pendingDecisionRpcs.set(reqId, {
        resolve: (v) => resolve(v as DecisionEvalResult),
        reject,
      });
      this.decisionWorker!.postMessage({ type: 'evaluate', reqId, req });
    });
  }

  private async warmupAgyHotSession(): Promise<void> {
    if (!this.running || !this.chatCfg.enabled || this.activeBackend !== 'agy') return;
    if (this.config.getSettings().agy.hotMount === false) {
      this.session.agyHotMounted = false;
      this.emitState();
      return;
    }
    const replyStartedAt = Date.now();
    const { modelOverride, effortOverride } = this.getEffectiveModelAndEffort();
    const ok = await this.agy.warmupSession({
      chatId: this.chatCfg.chatId,
      conversationId: this.session.backend === 'agy' ? this.session.conversationId : null,
      overrideModel: modelOverride,
      overrideEffort: effortOverride,
    });
    this.session.agyHotMounted = ok;
    this.emitState();
    if (ok) {
      this.emitLog('info', `AGY 热挂载子进程已预热就绪 (线程 #${threadId})`);
    }
  }

  private emitLog(level: LogLevel, summary: string, detail?: unknown): void {
    port.postMessage({
      type: 'log',
      chatId: this.chatCfg.chatId,
      chatName: this.chatCfg.name,
      level,
      summary,
      detail,
    });
  }

  private emitState(): void {
    port.postMessage({
      type: 'state_update',
      chatId: this.chatCfg.chatId,
      session: {
        ...this.session,
        workerThreadId: threadId,
        decisionThreadId: this.decisionThreadId,
        agyHotMounted: this.agy.isHotMounted(),
        queuedChimeIns: (this.queuedChimeIn ? 1 : 0) + (this.queuedDirectBatch.length > 0 ? 1 : 0),
      },
    });
  }

  private emitUsage(
    kind: 'agy' | 'dsh' | 'aistudio' | 'decision',
    data: {
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
      credits?: number;
      durationMs?: number;
    },
  ): void {
    port.postMessage({ type: 'usage_delta', kind, data });
  }

  private recordSessionReplyDuration(backend: BackendKind, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    const ms = Math.round(durationMs);
    const prevTotal = this.session.totalReplyDurationMs ?? 0;
    const prevCount = this.session.replyDurationCount ?? 0;
    const nextTotal = prevTotal + ms;
    const nextCount = prevCount + 1;
    this.session.totalReplyDurationMs = nextTotal;
    this.session.replyDurationCount = nextCount;
    this.session.avgReplyDurationMs = Math.round(nextTotal / nextCount);
    this.session.lastReplyDurationMs = ms;
    port.postMessage({ type: 'reply_latency', backend, durationMs: ms });
  }

  private emitSecurityAlert(
    kind: SecurityAlertKind,
    message: string,
    extra?: { senderName?: string; detail?: string },
  ): void {
    port.postMessage({
      type: 'security_alert',
      alert: {
        kind,
        chatId: this.chatCfg.chatId,
        chatName: this.chatCfg.name,
        senderName: extra?.senderName,
        message,
        detail: extra?.detail,
      },
    });
  }

  private getEffectiveModelAndEffort(): { modelOverride?: string; effortOverride?: EffortLevel } {
    return {
      modelOverride: this.chatCfg.modelOverride?.trim() || undefined,
      effortOverride: (this.chatCfg.effortOverride || undefined) as EffortLevel | undefined,
    };
  }

  private callHost<T>(method: string, payload: Record<string, unknown>): Promise<T> {
    const reqId = `w${threadId}-${++this.rpcSeq}`;
    return new Promise<T>((resolve, reject) => {
      this.pendingRpcs.set(reqId, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      port.postMessage({ type: 'host_rpc', reqId, method, payload });
    });
  }

  handleHostRpcReply(reqId: string, ok: boolean, result: unknown, error?: string): void {
    const pending = this.pendingRpcs.get(reqId);
    if (!pending) return;
    this.pendingRpcs.delete(reqId);
    if (ok) pending.resolve(result);
    else pending.reject(new Error(error || '主线程 RPC 失败'));
  }

  // --- 本地历史读写（每个会话独立文件，无跨线程锁竞争） ---

  private getHistoryFilePath(): string {
    const safe = this.chatCfg.chatId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.rootDir, 'data', 'history', `${safe}.json`);
  }

  private loadHistory(): HistoryRecord[] {
    if (this.historyCache) return this.historyCache;
    const filePath = this.getHistoryFilePath();
    if (!fs.existsSync(filePath)) {
      this.historyCache = [];
      return [];
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as HistoryRecord[];
      this.historyCache = Array.isArray(parsed) ? parsed : [];
      return this.historyCache;
    } catch {
      this.historyCache = [];
      return [];
    }
  }

  private saveHistory(list: HistoryRecord[]): void {
    this.historyCache = list;
    const filePath = this.getHistoryFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(list, null, 2), 'utf-8');
  }

  private appendHistory(record: HistoryRecord): void {
    const list = this.loadHistory();
    if (list.some((r) => r.id === record.id)) return;
    list.push(record);
    const retentionHours = this.config.getSettings().context.historyRetentionHours || 24;
    const cutoff = Date.now() - retentionHours * 3600 * 1000;
    const pruned = list.filter((r) => r.timestamp >= cutoff);
    this.saveHistory(pruned);
  }

  private async ensureHistoryRecordImages(records: HistoryRecord[]): Promise<void> {
    const mediaCfg = this.config.getSettings().media;
    if (mediaCfg && mediaCfg.enabled === false) return;
    let mutated = false;
    const seenIds = new Set<string>();
    for (const r of records) {
      if (!r || !r.id || seenIds.has(r.id)) continue;
      seenIds.add(r.id);
      const isImg = r.msgType === 3 && mediaCfg?.enableImages !== false;
      const isSticker = r.msgType === 47 && mediaCfg?.enableStickers !== false;
      if (!isImg && !isSticker) continue;
      if (r.mediaAbsolutePath && fs.existsSync(r.mediaAbsolutePath)) continue;
      const kind: 'image' | 'sticker' = isSticker ? 'sticker' : 'image';
      try {
        const downloaded = await this.callHost<{
          kind: 'sticker' | 'image' | 'voice' | 'file';
          absolutePath: string;
          relativePath: string;
          contentType: string;
          filename?: string;
        } | null>('download_media', {
          threadId: this.chatCfg.chatId,
          messageId: r.id,
          kind,
        });
        if (downloaded && downloaded.absolutePath && fs.existsSync(downloaded.absolutePath)) {
          r.mediaKind = downloaded.kind;
          r.mediaRelativePath = downloaded.relativePath;
          r.mediaAbsolutePath = downloaded.absolutePath;
          r.mediaMimeType = downloaded.contentType;
          r.mediaFilename = downloaded.filename;
          mutated = true;
        }
      } catch {
        // ignore backfill failure for expired/deleted wx media
      }
    }
    if (mutated && this.historyCache) {
      this.saveHistory(this.historyCache);
    }
  }

  private async ensureBatchImages(batch: PendingBatchItem[]): Promise<void> {
    const mediaCfg = this.config.getSettings().media;
    if (mediaCfg && mediaCfg.enabled === false) return;
    for (const item of batch) {
      const needMain =
        (item.message.type === 3 && mediaCfg?.enableImages !== false) ||
        (item.message.type === 47 && mediaCfg?.enableStickers !== false);
      if (needMain && !item.mediaBlockedExecutable && (!item.mediaAbsolutePath || !fs.existsSync(item.mediaAbsolutePath))) {
        const mediaInfo = await this.prepareIncomingMedia(item.message, item.senderName);
        if (mediaInfo?.blockedExecutable) {
          item.mediaBlockedExecutable = true;
          item.mediaKind = undefined;
          item.mediaRelativePath = undefined;
          item.mediaAbsolutePath = undefined;
          item.mediaMimeType = undefined;
          item.mediaFilename = mediaInfo.filename;
          item.formattedText = `[已拦截可执行文件附件${mediaInfo.filename ? `: ${mediaInfo.filename}` : ''}，严禁运行]`;
        } else if (mediaInfo) {
          item.mediaKind = mediaInfo.kind;
          item.mediaRelativePath = mediaInfo.relativePath;
          item.mediaAbsolutePath = mediaInfo.absolutePath;
          item.mediaMimeType = mediaInfo.contentType;
          item.mediaFilename = mediaInfo.filename;
        }
      }
      if (
        item.message.quote &&
        (!item.quotedMediaAbsolutePath || !fs.existsSync(item.quotedMediaAbsolutePath)) &&
        !item.quotedMediaTranscript &&
        !item.quotedMediaBlockedExecutable
      ) {
        const quotedInfo = await this.prepareQuotedMedia(item.message, item.senderName);
        if (quotedInfo) {
          item.quotedMediaKind = quotedInfo.kind;
          item.quotedMediaRelativePath = quotedInfo.relativePath || undefined;
          item.quotedMediaAbsolutePath = quotedInfo.absolutePath || undefined;
          item.quotedMediaMimeType = quotedInfo.contentType;
          item.quotedMediaFilename = quotedInfo.filename;
          item.quotedMediaTranscript = quotedInfo.transcript;
          item.quotedMediaBlockedExecutable = quotedInfo.blockedExecutable;
        }
      }
    }
  }

  private collectVisualAttachments(
    items: PendingBatchItem[],
    historyRecords: HistoryRecord[] = [],
  ): AiStudioImageAttachment[] {
    const out: AiStudioImageAttachment[] = [];
    const seen = new Set<string>();
    const pushIfValid = (absPath?: string, mimeType?: string) => {
      if (!absPath || seen.has(absPath)) return;
      if (!fs.existsSync(absPath)) return;
      seen.add(absPath);
      out.push({ absolutePath: absPath, mimeType: mimeType || 'image/png' });
    };
    for (const r of historyRecords) {
      if (r.mediaKind === 'image' || r.mediaKind === 'sticker') {
        pushIfValid(r.mediaAbsolutePath, r.mediaMimeType);
      }
    }
    for (const i of items) {
      if (i.mediaKind === 'image' || i.mediaKind === 'sticker') {
        pushIfValid(i.mediaAbsolutePath, i.mediaMimeType);
      }
      if (i.quotedMediaKind === 'image' || i.quotedMediaKind === 'sticker') {
        pushIfValid(i.quotedMediaAbsolutePath, i.quotedMediaMimeType);
      }
    }
    return out;
  }

  private getRecentHistory(limit = 15): HistoryRecord[] {
    return this.loadHistory().slice(-limit);
  }

  private getHistoryWithinHours(hours = 6): HistoryRecord[] {
    const cutoff = Date.now() - hours * 3600 * 1000;
    return this.loadHistory().filter((r) => r.timestamp >= cutoff);
  }

  // --- 独立定时巡检周期（每个群聊线程互不影响，白天与深夜自动切换巡逻间隔与阈值） ---

  private isPatrolEnabled(): boolean {
    if (this.chatCfg.type !== 'group') return false;
    if (this.isLateNightNow()) return true;
    const globalCfg = this.config.getSettings().periodicChimeIn;
    return this.chatCfg.periodicChimeInEnabled ?? globalCfg?.enabled ?? true;
  }

  private getCurrentPatrolIntervalSeconds(): number {
    const settings = this.config.getSettings();
    if (this.isLateNightNow()) {
      const lnInterval =
        settings.lateNight?.intervalSeconds ??
        this.chatCfg.periodicChimeInIntervalSeconds ??
        settings.periodicChimeIn?.intervalSeconds ??
        30;
      return Math.max(5, Number(lnInterval) || 30);
    }
    const dayInterval =
      this.chatCfg.periodicChimeInIntervalSeconds ??
      settings.periodicChimeIn?.intervalSeconds ??
      30;
    return Math.max(5, Number(dayInterval) || 30);
  }

  private isInActiveWindow(now = Date.now()): boolean {
    return (
      this.chatCfg.type === 'group' &&
      Boolean(this.session.activeUntil && now < this.session.activeUntil)
    );
  }

  private stopPeriodicTimer(): void {
    if (this.periodicTimer) {
      clearTimeout(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

  private clearActiveWindowTimer(): void {
    if (this.activeWindowTimer) {
      clearTimeout(this.activeWindowTimer);
      this.activeWindowTimer = null;
    }
  }

  private scheduleActiveWindowExpiry(): void {
    this.clearActiveWindowTimer();
    if (this.chatCfg.type !== 'group' || !this.session.activeUntil) return;

    const remainingMs = this.session.activeUntil - Date.now();
    if (remainingMs <= 0) {
      this.session.activeUntil = null;
      this.emitState();
      if (this.running) {
        this.startPeriodicTimer();
      }
      return;
    }

    this.stopPeriodicTimer();
    this.periodicBuffer = [];

    this.activeWindowTimer = setTimeout(() => {
      this.activeWindowTimer = null;
      if (this.session.activeUntil && Date.now() < this.session.activeUntil) {
        this.scheduleActiveWindowExpiry();
        return;
      }
      this.session.activeUntil = null;
      this.periodicBuffer = [];
      this.emitState();
      if (this.running) {
        this.startPeriodicTimer();
        if (this.isPatrolEnabled()) {
          this.emitLog('decision', '活跃互动窗口结束，已恢复休眠巡检');
        }
      }
    }, remainingMs + 50);
  }

  private startPeriodicTimer(): void {
    this.stopPeriodicTimer();
    if (!this.running || this.chatCfg.type !== 'group' || this.isInActiveWindow()) return;
    const settings = this.config.getSettings();
    const dayEnabled = this.chatCfg.periodicChimeInEnabled ?? settings.periodicChimeIn?.enabled ?? true;
    const nightEnabled = settings.lateNight?.enabled !== false;
    if (!dayEnabled && !nightEnabled) return;

    const scheduleNext = () => {
      if (!this.running || this.isInActiveWindow()) {
        this.periodicBuffer = [];
        return;
      }
      const delaySec = this.isPatrolEnabled() ? this.getCurrentPatrolIntervalSeconds() : 30;
      this.periodicTimer = setTimeout(() => {
        this.periodicTimer = null;
        if (!this.running || this.isInActiveWindow()) {
          this.periodicBuffer = [];
          return;
        }
        if (this.isPatrolEnabled()) {
          this.flushPeriodicBuffer();
        } else if (this.periodicBuffer.length > 0) {
          this.periodicBuffer = [];
        }
        scheduleNext();
      }, delaySec * 1000);
    };

    scheduleNext();
  }

  private getIdleResetMinutes(): number {
    const val = this.chatCfg.idleResetMinutes ?? this.config.getSettings().context.idleResetMinutes ?? 0;
    return Number.isFinite(val) && val > 0 ? val : 0;
  }

  private getIdleResetMinInputTokens(): number {
    const val =
      this.chatCfg.idleResetMinInputTokens ??
      this.config.getSettings().context.idleResetMinInputTokens ??
      122918;
    return Number.isFinite(val) && val >= 0 ? val : 122918;
  }

  private hasActiveSessionId(): boolean {
    return Boolean(
      this.session.conversationId ||
        this.session.dshSessionId ||
        this.session.aiStudioInteractionId,
    );
  }

  private startIdleCheckTimer(): void {
    if (this.idleCheckTimer) {
      clearInterval(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
    const idleMin = this.getIdleResetMinutes();
    if (idleMin <= 0) return;

    this.idleCheckTimer = setInterval(() => {
      this.checkIdleAutoReset();
    }, 30 * 1000);
  }

  private checkIdleAutoReset(): void {
    if (!this.running || this.session.busy) return;
    const idleMin = this.getIdleResetMinutes();
    if (idleMin <= 0) return;
    if (!this.hasActiveSessionId() || !this.session.lastReplyAt) return;

    const minTokens = this.getIdleResetMinInputTokens();
    if ((this.session.lastInputTokens || 0) <= minTokens) return;

    const elapsedMs = Date.now() - this.session.lastReplyAt;
    if (elapsedMs < idleMin * 60 * 1000) return;

    void this.enqueueTask(async () => {
      // 队列内二次确认，避免刚巧有新回复触发
      const currentIdleMin = this.getIdleResetMinutes();
      const currentMinTokens = this.getIdleResetMinInputTokens();
      if (currentIdleMin <= 0 || !this.hasActiveSessionId() || !this.session.lastReplyAt) return;
      if ((this.session.lastInputTokens || 0) <= currentMinTokens) return;
      if (Date.now() - this.session.lastReplyAt < currentIdleMin * 60 * 1000) return;

      this.emitLog(
        'compaction',
        `已超过 ${currentIdleMin} 分钟未被触发回答且上次输入 Token (${this.session.lastInputTokens}) > ${currentMinTokens}，自动总结并换新会话`,
      );
      await this.rotateSessionWithSixHourSummary();
    });
  }

  private isMemoryEnabled(): boolean {
    return this.config.getSettings().memory?.enabled === true;
  }

  private getConcurrencySettings() {
    const c = this.config.getSettings().concurrency;
    return {
      enabled: c?.enabled !== false,
      staleQueueTimeoutSeconds: Math.max(0, Number(c?.staleQueueTimeoutSeconds ?? 20)),
      staleQueueMinNewMessages: Math.max(0, Number(c?.staleQueueMinNewMessages ?? 5)),
      quoteWhenBusy: c?.quoteWhenBusy !== false,
      syncFastReplyToMain: c?.syncFastReplyToMain !== false,
    };
  }

  private flushPeriodicBuffer(): void {
    if (!this.running || !this.isPatrolEnabled() || this.isInActiveWindow()) {
      if (this.isInActiveWindow()) {
        this.periodicBuffer = [];
      }
      return;
    }
    if (this.periodicBuffer.length === 0) return;
    if (!this.decision.isReady()) {
      this.periodicBuffer = [];
      return;
    }

    const batch = this.periodicBuffer;
    this.periodicBuffer = [];
    const patrolMode: 'late_night_patrol' | 'periodic' = this.isLateNightNow()
      ? 'late_night_patrol'
      : 'periodic';

    // 巡检 Decision 在独立 Decision 子线程中立即执行，完全不被主 AGY 生成阻塞
    void this.runPeriodicDecisionFlow(batch, patrolMode);
  }

  private async runPeriodicDecisionFlow(
    batch: PendingBatchItem[],
    patrolMode: 'late_night_patrol' | 'periodic',
  ): Promise<void> {
    if (!this.running || this.isInActiveWindow()) return;
    try {
      // 巡检阶段仅预先转写语音（供 Decision 文本判断）；图片/表情包/引用媒体推迟到决定接话后再下载
      for (const item of batch) {
        if (!item.mediaRelativePath && item.message.type === 34) {
          const mediaInfo = await this.prepareIncomingMedia(item.message, item.senderName);
          if (mediaInfo && !mediaInfo.blockedExecutable) {
            item.mediaKind = mediaInfo.kind;
            item.mediaRelativePath = mediaInfo.relativePath;
            item.mediaAbsolutePath = mediaInfo.absolutePath;
            item.mediaMimeType = mediaInfo.contentType;
            if (mediaInfo.transcript) {
              item.formattedText = `[语音识别: ${mediaInfo.transcript}]`;
            }
          }
        }
      }
      if (!this.running || this.isInActiveWindow()) return;

      const evalRes = await this.evaluateTurnDecisions(batch, true, patrolMode);
      if (!this.running || this.isInActiveWindow()) return;
      if (!evalRes.shouldReply) return;

      for (const item of batch) {
        if (
          !item.mediaBlockedExecutable &&
          !item.mediaRelativePath &&
          (item.message.type === 47 || item.message.type === 3)
        ) {
          const mediaInfo = await this.prepareIncomingMedia(item.message, item.senderName);
          if (mediaInfo?.blockedExecutable) {
            item.mediaBlockedExecutable = true;
            item.mediaKind = undefined;
            item.mediaRelativePath = undefined;
            item.mediaAbsolutePath = undefined;
            item.mediaMimeType = undefined;
            item.mediaFilename = mediaInfo.filename;
            item.formattedText = `[已拦截可执行文件附件${mediaInfo.filename ? `: ${mediaInfo.filename}` : ''}，严禁运行]`;
          } else if (mediaInfo) {
            item.mediaKind = mediaInfo.kind;
            item.mediaRelativePath = mediaInfo.relativePath;
            item.mediaAbsolutePath = mediaInfo.absolutePath;
            item.mediaMimeType = mediaInfo.contentType;
          }
        }
        if (
          item.message.quote &&
          !item.quotedMediaRelativePath &&
          !item.quotedMediaTranscript &&
          !item.quotedMediaBlockedExecutable
        ) {
          const quotedInfo = await this.prepareQuotedMedia(item.message, item.senderName);
          if (quotedInfo) {
            item.quotedMediaKind = quotedInfo.kind;
            item.quotedMediaRelativePath = quotedInfo.relativePath || undefined;
            item.quotedMediaAbsolutePath = quotedInfo.absolutePath || undefined;
            item.quotedMediaMimeType = quotedInfo.contentType;
            item.quotedMediaFilename = quotedInfo.filename;
            item.quotedMediaTranscript = quotedInfo.transcript;
            item.quotedMediaBlockedExecutable = quotedInfo.blockedExecutable;
          }
        }
      }
      if (!this.running || this.isInActiveWindow()) return;

      this.dispatchChimeInReply(batch, evalRes.needWebSearch, false, evalRes.decisionMs);
    } catch (err) {
      this.emitLog('warn', `巡检判定流程异常: ${(err as Error).message}`);
    }
  }

  private dispatchChimeInReply(
    batch: PendingBatchItem[],
    needWebSearch: boolean | undefined,
    countForActiveWindow: boolean,
    decisionMs?: number,
  ): void {
    const conc = this.getConcurrencySettings();
    const busyNow = this.generationBusy;

    if (!busyNow || !conc.enabled) {
      const quoteId =
        busyNow && conc.quoteWhenBusy ? batch[batch.length - 1]?.message.id : undefined;
      void this.enqueueTask(async () => {
        const sent = await this.generateAndSendReply(batch, {
          mode: 'chime_in',
          quoteMessageId: quoteId,
          needWebSearch,
          decisionMs,
        });
        if (sent && countForActiveWindow) {
          this.session.chimeInCount += 1;
          this.emitState();
        }
      });
      return;
    }

    // 主 AGY 正在生成时：普通群聊插话进入可合并队列，待主槽位空闲后带引用回复（若超时翻篇则放弃）
    if (this.queuedChimeIn) {
      const mergeMax = Math.max(1, Number(this.config.getSettings().context.queuedMergeMaxMessages ?? 12));
      const merged = [...this.queuedChimeIn.batch, ...batch].slice(-mergeMax);
      this.queuedChimeIn = {
        batch: merged,
        enqueuedAt: this.queuedChimeIn.enqueuedAt,
        enqueuedIncomingSeq: this.queuedChimeIn.enqueuedIncomingSeq,
        needWebSearch: this.queuedChimeIn.needWebSearch || needWebSearch,
        decisionMs: decisionMs ?? this.queuedChimeIn.decisionMs,
        countForActiveWindow: this.queuedChimeIn.countForActiveWindow || countForActiveWindow,
      };
      this.emitLog('decision', `[并发排队] 主 AGY 正在生成，已合并新的普通插话批次（当前共 ${merged.length} 条）`);
    } else {
      this.queuedChimeIn = {
        batch: [...batch],
        enqueuedAt: Date.now(),
        enqueuedIncomingSeq: this.incomingSeq,
        needWebSearch,
        decisionMs,
        countForActiveWindow,
      };
      this.emitLog('decision', `[并发排队] 主 AGY 正在生成，普通插话已入队等待并将在发送时挂载引用`);
    }
    this.emitState();

    if (!this.queuedChimeInScheduled) {
      this.queuedChimeInScheduled = true;
      void this.enqueueTask(async () => {
        this.queuedChimeInScheduled = false;
        const queued = this.queuedChimeIn;
        this.queuedChimeIn = null;
        this.emitState();
        if (!queued || !this.running) return;

        const curConc = this.getConcurrencySettings();
        const waitedSec = (Date.now() - queued.enqueuedAt) / 1000;
        const newMsgCount = Math.max(0, this.incomingSeq - queued.enqueuedIncomingSeq);

        if (
          curConc.staleQueueTimeoutSeconds > 0 &&
          waitedSec > curConc.staleQueueTimeoutSeconds &&
          newMsgCount >= curConc.staleQueueMinNewMessages
        ) {
          this.emitLog(
            'decision',
            `[并发排队] 等待 ${waitedSec.toFixed(1)}s (> ${curConc.staleQueueTimeoutSeconds}s) 且期间群聊新增 ${newMsgCount} 条消息 (>= ${curConc.staleQueueMinNewMessages})，判定话题已翻篇，自动放弃过时插话`,
          );
          return;
        }

        const quoteId = curConc.quoteWhenBusy
          ? queued.batch[queued.batch.length - 1]?.message.id
          : undefined;
        const sent = await this.generateAndSendReply(queued.batch, {
          mode: 'chime_in',
          quoteMessageId: quoteId,
          needWebSearch: queued.needWebSearch,
          decisionMs: queued.decisionMs,
        });
        if (sent && queued.countForActiveWindow) {
          this.session.chimeInCount += 1;
          this.emitState();
        }
      });
    }
  }

  private enqueueDirectWhileBusy(items: PendingBatchItem[]): void {
    if (items.length === 0) return;
    if (this.isMemoryEnabled()) {
      port.postMessage({
        type: 'memory_notify_direct_activity',
        chatId: this.chatCfg.chatId,
        messageIds: items.map((b) => b.message.id).filter(Boolean),
      });
    }
    const mergeMax = Math.max(12, Number(this.config.getSettings().context.queuedMergeMaxMessages ?? 12));
    this.queuedDirectBatch = [...this.queuedDirectBatch, ...items].slice(-mergeMax);
    this.emitLog(
      'info',
      `[私聊追加] 主会话正在生成，已将新消息打包附加到当前会话队列（当前累计 ${this.queuedDirectBatch.length} 条）`,
    );
    this.emitState();

    if (!this.queuedDirectScheduled) {
      this.queuedDirectScheduled = true;
      void this.enqueueTask(async () => {
        const batch = this.queuedDirectBatch;
        this.queuedDirectBatch = [];
        this.queuedDirectScheduled = false;
        this.emitState();
        if (!this.running || batch.length === 0) return;

        // 单次合并判定：联网搜索 + 工作台需求与外网建议 + 生图判定（如已有生效授权则直接跳过 Decision）
        const evalOutcome = await this.evaluateDirectBatchAndWorkbench(batch, {
          notifyMemoryIfNoWorkbench: false,
        });
        if (evalOutcome.workbenchGrant) {
          await this.runWorkbenchBatchInDirectChat(batch, evalOutcome.workbenchGrant, { isAutoRerun: false });
          return;
        }
        if (evalOutcome.handledByWorkbench) {
          return;
        }

        const quoteId = this.getConcurrencySettings().quoteWhenBusy
          ? batch[batch.length - 1]?.message.id
          : undefined;
        await this.generateAndSendReply(batch, {
          mode: 'direct',
          quoteMessageId: quoteId,
          needWebSearch: evalOutcome.needWebSearch,
          needImageGen: evalOutcome.needImageGen,
          decisionMs: evalOutcome.decisionMs,
          appendedWhileGenerating: true,
        });
      });
    }
  }

  private dispatchHighPriorityReply(
    batch: PendingBatchItem[],
    mode: 'mention' | 'direct',
    needWebSearch: boolean | undefined,
    preferredQuoteId?: string,
    decisionMs?: number,
    needImageGen?: boolean,
  ): void {
    const conc = this.getConcurrencySettings();
    const busyNow = this.generationBusy;
    const latestMsgId = batch[batch.length - 1]?.message.id;
    const quoteId = busyNow && conc.quoteWhenBusy ? (preferredQuoteId || latestMsgId) : preferredQuoteId;

    // 私聊生成中（或正在判定中）收到新消息时，严格追加到当前主会话队列，默认绝不进入备用快反线程
    if ((mode === 'direct' || this.chatCfg.type === 'direct') && busyNow) {
      this.enqueueDirectWhileBusy(batch);
      return;
    }

    // 智能混合：仅群聊 @ 消息在主 AGY 繁忙时派发至全局预热「快反副槽位」并发回复（生图请求走主会话）
    if (
      this.chatCfg.type !== 'direct' &&
      mode === 'mention' &&
      busyNow &&
      conc.enabled &&
      this.activeBackend === 'agy' &&
      !needImageGen
    ) {
      void this.runFastReplyParallel(batch, {
        mode,
        quoteMessageId: quoteId,
        needWebSearch,
        decisionMs,
      });
      return;
    }

    void this.enqueueTask(async () => {
      await this.generateAndSendReply(batch, {
        mode,
        quoteMessageId: quoteId,
        needWebSearch,
        needImageGen,
        decisionMs,
      });
    });
  }

  private async runFastReplyParallel(
    batch: PendingBatchItem[],
    options: { mode: 'direct' | 'mention'; quoteMessageId?: string; needWebSearch?: boolean; decisionMs?: number },
  ): Promise<void> {
    // 兜底硬保护：私聊绝不进入快反备用线程，统一追加回当前主会话
    if (this.chatCfg.type === 'direct' || options.mode === 'direct') {
      this.enqueueDirectWhileBusy(batch);
      return;
    }
    const replyStartedAt = Date.now();
    const tTotal = performance.now();
    const incomingMediaMs = Math.round(batch.reduce((acc, b) => acc + (b.incomingMediaMs ?? 0), 0));
    const { modelOverride, effortOverride } = this.getEffectiveModelAndEffort();
    const tBatchMedia = performance.now();
    await this.ensureBatchImages(batch);
    const batchMediaMs = Math.round(performance.now() - tBatchMedia);
    const built = await this.buildMainPromptWithImages(batch, options.mode, options.needWebSearch, true, false, 'agy');
    const prompt = built.prompt;

    // 方案 3: 使用全局一次性空沙箱预热槽；仅将本批附件列表交给宿主安全复制进该槽，修改产物回收到本轮临时目录并在结束后删除
    const tSandbox = performance.now();
    const turnId = `fast_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const turnOutboxDir = this.agy.ensureSandboxDir(this.chatCfg.chatId, turnId, {
      skipSanitize: true,
    });
    const stageFiles: Array<{ srcPath: string; relPath: string }> = [];
    for (const item of batch) {
      for (const [abs, rel] of [
        [item.mediaAbsolutePath, item.mediaRelativePath],
        [item.quotedMediaAbsolutePath, item.quotedMediaRelativePath],
      ] as Array<[string | undefined, string | undefined]>) {
        if (abs && rel) {
          stageFiles.push({ srcPath: abs, relPath: rel });
        }
      }
    }

    const sandboxBefore = new Map<string, { mtimeMs: number; size: number }>();
    sanitizeSandboxTree(turnOutboxDir, {
      removeUnsafe: true,
      collectSnapshot: sandboxBefore,
      skipSnapshotEntry: shouldSkipSandboxEntry,
    });
    const sandboxPrepMs = Math.round(performance.now() - tSandbox);
    this.emitLog(
      'info',
      `[并发快反] 主 AGY 正在生成，高优消息已派发至一次性隔离预热副槽位并发回复并挂载引用`,
    );

    try {
      const tModel = performance.now();
      const res = await this.callHost<AgyPromptResult>('fast_reply_agy', {
        prompt,
        chatId: this.chatCfg.chatId,
        stageFiles,
        returnModifiedToDir: turnOutboxDir,
        overrideModel: modelOverride,
        overrideEffort: effortOverride,
        timeoutSeconds: this.config.getSettings().agy.printTimeoutSeconds ?? 90,
      });
      const modelMs = Math.round(performance.now() - tModel);

      this.emitUsage('agy', {
        inputTokens: res.usage.input_tokens ?? 0,
        outputTokens: res.usage.output_tokens ?? 0,
        totalTokens: res.usage.total_tokens ?? 0,
        durationMs: Math.round((res.durationSeconds || 0) * 1000) || modelMs,
      });
      if (res.permissionWallNotice) {
        this.emitSecurityAlert(
          'permission_wall',
          `agy 并发副槽位触碰权限墙: ${res.permissionWallNotice}`,
          { detail: res.response.slice(0, 240) },
        );
      }

      let replyText = (res.response || '').trim();
      if (!replyText) {
        this.emitLog('warn', '并发快反副槽位返回空回复，已跳过发送');
        return;
      }

      // 并发快反副槽位不触发 [gen_image]，仅剥离标记
      replyText = extractImageGenToken(replyText).cleanedText;

      const tLink = performance.now();
      const linkSafe = await sanitizeOutboundGroundingLinks(replyText, this.config.getSettings(), {
        logger: (lvl, summary, detail) => this.emitLog(lvl, summary, detail),
      });
      const linkSafetyMs = Math.round(performance.now() - tLink);
      replyText = linkSafe.text;
      for (const a of linkSafe.blockedAlerts) {
        this.emitSecurityAlert(
          'unsafe_link_blocked',
          `已拦截不安全外链: ${a.url}（${a.reason}）`,
          { detail: `原始跳转: ${a.originalUrl}` },
        );
      }
      if (!replyText) {
        this.emitLog('warn', '并发快反副槽位外链清洗后回复为空，已跳过发送');
        return;
      }

      const tSend = performance.now();
      await this.callHost('send_wx_text', {
        threadId: this.chatCfg.chatId,
        text: replyText,
        quoteMessageId: options.quoteMessageId,
      });
      const sendMs = Math.round(performance.now() - tSend);

      this.appendHistory({
        id: `out-fast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        chatId: this.chatCfg.chatId,
        senderId: this.me?.username || 'self',
        senderName: this.me?.nickname || '猫猫',
        direction: 'outgoing',
        text: replyText,
        timestamp: Date.now(),
      });

      if (this.getConcurrencySettings().syncFastReplyToMain) {
        const userSummary = batch.map((b) => `${b.senderName}: ${b.formattedText}`).join(' / ').slice(0, 260);
        this.fastReplySyncNotes.push(`对方(${userSummary}) -> 你已并发回复: ${replyText.slice(0, 320)}`);
        if (this.fastReplySyncNotes.length > 6) this.fastReplySyncNotes.shift();
      }

      this.session.totalReplies += 1;
      this.session.lastReplyAt = Date.now();
      this.recordSessionReplyDuration('agy', Date.now() - replyStartedAt);
      this.emitState();

      this.emitLog('message', `猫猫回复 (agy并发副槽): ${replyText}`, {
        backend: 'agy-fast-slot',
        mode: options.mode,
        quoted: Boolean(options.quoteMessageId),
        durationSec: Number((res.durationSeconds || 0).toFixed(2)),
        inputTokens: res.usage.input_tokens || null,
        threadId,
      });

      const tDiff = performance.now();
      const diff = diffModifiedSandboxFiles(turnOutboxDir, sandboxBefore, batch, res.modifiedFilePaths);
      const outboundDiffMs = Math.round(performance.now() - tDiff);
      for (const b of diff.blocked) {
        this.emitSecurityAlert(
          'active_attachment_blocked',
          `已拦截高风险自动回传附件 ${b.displayName}: ${b.reason}`,
          { detail: `rel=${b.relativePath}, mime=${b.detectedMime}` },
        );
      }
      const tUpload = performance.now();
      if (diff.allowed.length > 0) {
        await this.sendModifiedSandboxAttachments(turnOutboxDir, diff.allowed);
      }
      const outboundUploadMs = diff.allowed.length > 0 ? Math.round(performance.now() - tUpload) : 0;

      const stageTimings: ReplyStageTimings = {
        backend: 'agy-fast-slot',
        mode: options.mode,
        isFirstTurn: built.isFirstTurn,
        totalMs: Math.round(performance.now() - tTotal),
        decisionMs: options.decisionMs,
        incomingMediaMs,
        batchMediaMs,
        historyMediaMs: built.timings.historyMediaMs,
        promptBuildMs: built.timings.promptBuildMs,
        sandboxPrepMs,
        modelMs,
        linkSafetyMs,
        sendMs,
        voiceSendMs: 0,
        textSendMs: sendMs,
        stickerSendMs: 0,
        outboundDiffMs,
        outboundUploadMs,
        outboundFiles: diff.allowed.length,
        compactionMs: 0,
        memory: built.timings.memory,
      };
      this.emitLog('info', formatStageTimingSummary(stageTimings), stageTimings);
    } catch (err) {
      this.emitLog('warn', `并发快反副槽位失败，回退主队列重试: ${(err as Error).message}`);
      void this.enqueueTask(async () => {
        await this.generateAndSendReply(batch, {
          mode: options.mode,
          quoteMessageId: options.quoteMessageId,
          needWebSearch: options.needWebSearch,
          decisionMs: options.decisionMs,
        });
      });
    } finally {
      try {
        fs.rmSync(turnOutboxDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  private enqueueTask(task: () => Promise<void>): Promise<void> {
    const next = this.taskQueue
      .catch(() => undefined)
      .then(async () => {
        this.generationBusy = true;
        this.session.busy = true;
        this.emitState();
        try {
          await task();
        } finally {
          this.generationBusy = false;
          this.session.busy = false;
          this.emitState();
        }
      });
    this.taskQueue = next;
    return next;
  }

  private isLateNightNow(): boolean {
    const cfg = this.config.getSettings().lateNight;
    if (!cfg || cfg.enabled === false) return false;
    const now = new Date();
    const cur = now.getHours() * 60 + now.getMinutes();
    const start = parseHmMinutes(cfg.startTime || '00:15', 15);
    const end = parseHmMinutes(cfg.endTime || '06:00', 360);
    return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
  }

  private getActiveModelLabel(backend?: BackendKind): string {
    const b = backend ?? this.activeBackend;
    const s = this.config.getSettings();
    if (b === 'dsh') {
      return (
        s.dshFallback?.displayName ||
        `${s.dshFallback?.model || 'deepseek-v4.1-flash'} (${s.dshFallback?.provider || 'workbuddy'})`
      );
    }
    if (b === 'aistudio') {
      return s.aiStudio?.displayName || `${s.aiStudio?.model || 'gemini-4-hydrogen'} (AI Studio)`;
    }
    return `Gemini Helium (${s.agy.effort || 'low'}) [${s.agy.model}]`;
  }

  private clearDebounce(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingBatch = [];
  }

  private getEmptyMentionContextCount(): number {
    const raw =
      this.chatCfg.emptyMentionContextMessages ??
      this.config.getSettings().context.emptyMentionContextMessages;
    if (raw === undefined || raw === null) return 3;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 3;
  }

  private isEmptyMentionBatch(
    batch: PendingBatchItem[],
    mode: 'direct' | 'mention' | 'chime_in',
  ): boolean {
    return mode === 'mention' && batch.length > 0 && batch.every((b) => b.isEmptyMention === true);
  }

  // --- 主线程发来的消息入口 ---

  async onIncomingMessage(payload: IncomingPayload): Promise<void> {
    if (!this.running || !this.chatCfg.enabled) return;

    this.incomingSeq += 1;
    const { message: msg, senderName, timestamp: ts, isMention, isEmptyMention = false } = payload;
    let formattedText = payload.formattedText;

    const now = Date.now();
    const maxChimeIns = this.chatCfg.maxChimeInsPerWindow ?? 3;
    const inActiveWindow = this.isInActiveWindow(now);
    const isGroupActive = inActiveWindow && this.session.chimeInCount < maxChimeIns;
    const shouldInspectMedia = this.chatCfg.type === 'direct' || isMention || isGroupActive;
    // 无论是否处于群聊活跃窗口或被 @，只要收到图片/表情包都立即下载缓存，供后续上下文与记忆使用
    const isImageOrSticker = msg.type === 3 || msg.type === 47;

    let mediaKind: 'sticker' | 'image' | 'voice' | 'file' | undefined;
    let mediaRelativePath: string | undefined;
    let mediaAbsolutePath: string | undefined;
    let mediaMimeType: string | undefined;
    let mediaFilename: string | undefined;
    let mediaBlockedExecutable: boolean | undefined;
    let quotedMediaKind: 'sticker' | 'image' | 'voice' | 'file' | undefined;
    let quotedMediaRelativePath: string | undefined;
    let quotedMediaAbsolutePath: string | undefined;
    let quotedMediaMimeType: string | undefined;
    let quotedMediaFilename: string | undefined;
    let quotedMediaTranscript: string | undefined;
    let quotedMediaBlockedExecutable: boolean | undefined;

    let incomingMediaMs = 0;
    const tIncomingMedia = performance.now();
    if (shouldInspectMedia || isImageOrSticker) {
      const mediaInfo = await this.prepareIncomingMedia(msg, senderName);
      if (mediaInfo) {
        if (mediaInfo.blockedExecutable) {
          mediaBlockedExecutable = true;
          mediaFilename = mediaInfo.filename;
          formattedText = `[已拦截可执行文件附件${mediaInfo.filename ? `: ${mediaInfo.filename}` : ''}，严禁运行]`;
        } else {
          mediaKind = mediaInfo.kind;
          mediaRelativePath = mediaInfo.relativePath;
          mediaAbsolutePath = mediaInfo.absolutePath;
          mediaMimeType = mediaInfo.contentType;
          mediaFilename = mediaInfo.filename;
          if (mediaInfo.transcript) {
            formattedText = `[语音识别: ${mediaInfo.transcript}]`;
          } else if (mediaInfo.kind === 'file' && mediaInfo.filename) {
            formattedText = `${formattedText} [附件: ${mediaInfo.filename}]`.trim();
          }
        }
      }
    }

    if (msg.quote) {
      const quotedInfo = await this.prepareQuotedMedia(msg, senderName, !shouldInspectMedia);
      if (quotedInfo) {
        quotedMediaKind = quotedInfo.kind;
        quotedMediaRelativePath = quotedInfo.relativePath || undefined;
        quotedMediaAbsolutePath = quotedInfo.absolutePath || undefined;
        quotedMediaMimeType = quotedInfo.contentType;
        quotedMediaFilename = quotedInfo.filename;
        quotedMediaTranscript = quotedInfo.transcript;
        quotedMediaBlockedExecutable = quotedInfo.blockedExecutable;
      }
    }
    incomingMediaMs = Math.round(performance.now() - tIncomingMedia);

    const idRes = this.identityStore.record(msg.senderId, senderName);
    if (idRes.changed) {
      this.emitLog(
        'info',
        `[身份追踪] 检测到改名: ${idRes.prevName} → ${senderName} (${msg.senderId})`,
        { senderName, detail: idRes.record },
      );
    }

    this.appendHistory({
      id: msg.id,
      serverId: msg.serverId,
      msgType: msg.type,
      chatId: this.chatCfg.chatId,
      senderId: msg.senderId,
      senderName,
      direction: 'incoming',
      text: formattedText,
      timestamp: ts,
      isMentionSelf: isMention,
      mediaKind,
      mediaRelativePath,
      mediaAbsolutePath,
      mediaMimeType,
      mediaFilename,
    });

    this.emitLog(
      'message',
      `${senderName}${isMention ? (isEmptyMention ? ' [空@我]' : ' [@我]') : ''}: ${formattedText}`,
      { messageId: msg.id, type: msg.type, isMention, isEmptyMention, mediaKind, quotedMediaKind, threadId },
    );

    const batchItem: PendingBatchItem = {
      message: msg,
      senderName,
      formattedText,
      timestamp: ts,
      mediaKind,
      mediaRelativePath,
      mediaAbsolutePath,
      mediaMimeType,
      mediaFilename,
      mediaBlockedExecutable,
      quotedMediaKind,
      quotedMediaRelativePath,
      quotedMediaAbsolutePath,
      quotedMediaMimeType,
      quotedMediaFilename,
      quotedMediaTranscript,
      quotedMediaBlockedExecutable,
      isEmptyMention,
      incomingMediaMs,
    };

    if (this.chatCfg.type === 'direct') {
      if (this.generationBusy || this.directEvalInFlight) {
        this.enqueueDirectWhileBusy([batchItem]);
      } else {
        this.scheduleDebouncedReply(batchItem, 'direct');
      }
      return;
    }

    // 群聊被 @
    if (isMention) {
      const windowSec = Math.max(0, Number(this.chatCfg.activeWindowSeconds ?? 60));
      this.clearDebounce();
      this.periodicBuffer = [];
      if (windowSec > 0) {
        this.session.activeUntil = Date.now() + windowSec * 1000;
        this.session.chimeInCount = 0;
        this.scheduleActiveWindowExpiry();
      } else {
        this.session.activeUntil = null;
        this.session.chimeInCount = 0;
        this.clearActiveWindowTimer();
        this.startPeriodicTimer();
      }
      this.emitState();

      const quoteId = this.chatCfg.replyQuoteOnMention !== false ? msg.id : undefined;

      if (isEmptyMention) {
        this.emitLog(
          'decision',
          `[空@触发] @消息内无实质内容，仅考虑触发前最近 ${this.getEmptyMentionContextCount()} 条消息`,
        );
      }

      // 在独立 Decision 线程完成联网判定；群聊非空 @ 触发时交由统一 memoryWorker 立即提取记忆
      if (!isEmptyMention && this.isMemoryEnabled()) {
        port.postMessage({
          type: 'memory_trigger_mention',
          chatId: this.chatCfg.chatId,
          messageIds: [msg.id],
        });
      }
      void (async () => {
        const allowImgGen =
          this.config.getImageGenSettings().enabled && this.chatCfg.imageGenEnabled !== false;
        const { needWebSearch, needImageGen, decisionMs } = await this.evaluateTurnDecisions(
          [batchItem],
          false,
          'normal',
          false,
          undefined,
          allowImgGen,
        );
        this.dispatchHighPriorityReply(
          [batchItem],
          'mention',
          needWebSearch,
          quoteId,
          decisionMs,
          needImageGen,
        );
      })();
      return;
    }

    // 被 @ 后的活跃窗口：期间彻底暂停巡检，不再推入巡检缓冲
    if (this.isInActiveWindow()) {
      this.periodicBuffer = [];
      if (this.session.chimeInCount < maxChimeIns) {
        this.scheduleDebouncedReply(batchItem, 'chime_in');
      }
      return;
    }

    // 定时巡检缓冲（白天与深夜均走巡检周期，深夜自动应用独立的巡逻间隔与 Decision 阈值）
    if (this.isPatrolEnabled()) {
      const bufMax = Math.max(1, Number(this.config.getSettings().context.periodicBufferMaxMessages ?? 30));
      this.periodicBuffer.push(batchItem);
      while (this.periodicBuffer.length > bufMax) this.periodicBuffer.shift();
    }
  }

  private async prepareIncomingMedia(
    msg: WxMessage,
    senderName?: string,
  ): Promise<{
    kind: 'sticker' | 'image' | 'voice' | 'file';
    relativePath: string;
    absolutePath: string;
    contentType: string;
    filename?: string;
    transcript?: string;
    blockedExecutable?: boolean;
  } | null> {
    const mediaCfg = this.config.getSettings().media;
    if (mediaCfg && mediaCfg.enabled === false) return null;
    if (msg.type === 49 && msg.appMessageType === 74) return null;

    let kind: 'sticker' | 'image' | 'voice' | 'file' | null = null;
    if (msg.type === 47 && mediaCfg?.enableStickers !== false) kind = 'sticker';
    else if (msg.type === 3 && mediaCfg?.enableImages !== false) kind = 'image';
    else if (msg.type === 34 && mediaCfg?.enableVoice !== false) kind = 'voice';
    else if (
      mediaCfg?.enableFiles !== false &&
      ((msg.type === 49 && msg.appMessageType === 6) ||
        (msg.type === 49 && !msg.link?.url && !msg.quote && (!msg.body || !msg.body.trim())) ||
        (Array.isArray(msg.media) && msg.media.length > 0 && msg.type !== 47 && msg.type !== 3 && msg.type !== 34))
    ) {
      kind = 'file';
    }
    if (!kind) return null;

    const downloaded = await this.callHost<{
      kind: 'sticker' | 'image' | 'voice' | 'file';
      absolutePath: string;
      relativePath: string;
      contentType: string;
      filename?: string;
      blockedExecutable?: boolean;
      blockedReason?: string;
    } | null>('download_media', {
      threadId: this.chatCfg.chatId,
      messageId: msg.id,
      kind,
    });
    if (!downloaded) return null;

    if (downloaded.blockedExecutable) {
      const kindLabel =
        downloaded.kind === 'image'
          ? '图片'
          : downloaded.kind === 'sticker'
            ? '表情包'
            : downloaded.kind === 'voice'
              ? '语音'
              : '文件';
      this.emitSecurityAlert(
        'executable_blocked',
        `已拦截可执行${kindLabel}附件${downloaded.filename ? ` (${downloaded.filename})` : ''}：${downloaded.blockedReason || '严禁运行可执行文件'}`,
        { senderName, detail: downloaded.blockedReason },
      );
      return {
        kind: downloaded.kind,
        relativePath: '',
        absolutePath: '',
        contentType: downloaded.contentType,
        filename: downloaded.filename,
        blockedExecutable: true,
      };
    }

    if (kind === 'voice') {
      const transcript = await this.transcribeVoice(downloaded.relativePath);
      return { ...downloaded, transcript };
    }
    return downloaded;
  }

  private async prepareQuotedMedia(
    msg: WxMessage,
    senderName?: string,
    imagesOnly = false,
  ): Promise<{
    kind: 'sticker' | 'image' | 'voice' | 'file';
    relativePath: string;
    absolutePath: string;
    contentType: string;
    filename?: string;
    transcript?: string;
    blockedExecutable?: boolean;
  } | null> {
    const q = msg.quote;
    if (!q) return null;
    const mediaCfg = this.config.getSettings().media;
    if (mediaCfg && mediaCfg.enabled === false) return null;
    if (msg.type === 49 && msg.appMessageType === 74) return null;

    let targetMsgId = q.id || '';
    let resolvedType: number | undefined = typeof q.type === 'number' ? q.type : undefined;
    let resolvedAppMessageType: number | null | undefined;
    let resolvedMsg: WxMessage | null = null;

    // 1. 先查本地历史记录，补齐 messageId 和 msgType
    const history = this.loadHistory();
    const matchedHistory = history.find(
      (r) => (q.id && r.id === q.id) || (q.serverId && (r.serverId === q.serverId || r.id === q.serverId)),
    );
    if (matchedHistory) {
      if (!targetMsgId) targetMsgId = matchedHistory.id;
      if (resolvedType === undefined && typeof matchedHistory.msgType === 'number') {
        resolvedType = matchedHistory.msgType;
      }
    }

    // 2. 若缺少真实消息 ID 或类型（或为 type=49 需判断是否为附件），通过宿主 wx RPC 追溯原消息
    if (
      (q.id || q.serverId) &&
      (!targetMsgId || resolvedType === undefined || resolvedType === 49)
    ) {
      try {
        resolvedMsg = await this.callHost<WxMessage | null>('resolve_quoted_message', {
          threadId: this.chatCfg.chatId,
          quoteId: q.id,
          quoteServerId: q.serverId,
        });
        if (resolvedMsg) {
          if (resolvedMsg.id) targetMsgId = resolvedMsg.id;
          if (typeof resolvedMsg.type === 'number') resolvedType = resolvedMsg.type;
          resolvedAppMessageType = resolvedMsg.appMessageType;
        }
      } catch (err) {
        this.emitLog('warn', `[引用媒体追溯] 查询被引用原消息失败: ${(err as Error).message}`);
      }
    }

    if (!targetMsgId) return null;

    let kind: 'sticker' | 'image' | 'voice' | 'file' | null = null;
    if (resolvedType === 47 && mediaCfg?.enableStickers !== false) {
      kind = 'sticker';
    } else if (resolvedType === 3 && mediaCfg?.enableImages !== false) {
      kind = 'image';
    } else if (resolvedType === 34 && mediaCfg?.enableVoice !== false) {
      kind = 'voice';
    } else if (
      mediaCfg?.enableFiles !== false &&
      resolvedMsg &&
      ((resolvedType === 49 && resolvedAppMessageType === 6) ||
        (resolvedType === 49 && !resolvedMsg.link?.url && !resolvedMsg.quote && (!resolvedMsg.body || !resolvedMsg.body.trim())) ||
        (Array.isArray(resolvedMsg.media) &&
          resolvedMsg.media.length > 0 &&
          resolvedType !== 47 &&
          resolvedType !== 3 &&
          resolvedType !== 34))
    ) {
      kind = 'file';
    } else if (resolvedType === undefined || resolvedType === 49) {
      // 兜底：若 wx quote 未携带 type，根据占位文本判断是否为非文本消息
      const hint = String(q.body || q.text || q.embeddedText || '').trim();
      if (/^\[(图片|Image)\]/i.test(hint) && mediaCfg?.enableImages !== false) {
        kind = 'image';
      } else if (/^\[(动画表情|表情|表情包|Sticker)\]/i.test(hint) && mediaCfg?.enableStickers !== false) {
        kind = 'sticker';
      } else if (/^\[(语音|Voice)\]/i.test(hint) && mediaCfg?.enableVoice !== false) {
        kind = 'voice';
      } else if (/^\[(文件|File|附件)\]/i.test(hint) && mediaCfg?.enableFiles !== false) {
        kind = 'file';
      }
    }

    if (!kind) return null;
    if (imagesOnly && kind !== 'image' && kind !== 'sticker') return null;

    const downloaded = await this.callHost<{
      kind: 'sticker' | 'image' | 'voice' | 'file';
      absolutePath: string;
      relativePath: string;
      contentType: string;
      filename?: string;
      blockedExecutable?: boolean;
      blockedReason?: string;
    } | null>('download_media', {
      threadId: this.chatCfg.chatId,
      messageId: targetMsgId,
      kind,
    });
    if (!downloaded) return null;

    if (downloaded.blockedExecutable) {
      const kindLabel =
        downloaded.kind === 'image'
          ? '图片'
          : downloaded.kind === 'sticker'
            ? '表情包'
            : downloaded.kind === 'voice'
              ? '语音'
              : '文件';
      this.emitSecurityAlert(
        'executable_blocked',
        `已拦截被引用消息中的可执行${kindLabel}附件${downloaded.filename ? ` (${downloaded.filename})` : ''}：${downloaded.blockedReason || '严禁运行可执行文件'}`,
        { senderName, detail: downloaded.blockedReason },
      );
      return {
        kind: downloaded.kind,
        relativePath: '',
        absolutePath: '',
        contentType: downloaded.contentType,
        filename: downloaded.filename,
        blockedExecutable: true,
      };
    }

    const kindLabel =
      kind === 'image' ? '图片' : kind === 'sticker' ? '表情包' : kind === 'voice' ? '语音' : '附件';
    if (kind === 'voice') {
      const transcript = await this.transcribeVoice(downloaded.relativePath);
      this.emitLog('info', `[引用媒体追溯] 已追溯引用${kindLabel}并转写: ${transcript}`);
      return { ...downloaded, transcript };
    }

    this.emitLog(
      'info',
      `[引用媒体追溯] 已追溯引用${kindLabel} (${downloaded.relativePath})`,
    );
    return downloaded;
  }

  private async transcribeVoice(relativePath: string): Promise<string> {
    const prompt = [
      `请直接读取并收听当前沙箱工作目录下的音频文件 ${relativePath}，将其中的人声准确转写为中文文字（保留原本语气词）。`,
      '如果音频里没有清晰人声，请用简短括号说明你听到的声音（例如：（背景杂音）或（笑声））。',
      '只输出转写后的纯文本，不要输出文件名、链接、前缀或任何解释。',
    ].join('\n');

    try {
      if (this.activeBackend === 'agy') {
        const res = await this.agy.runPrompt({
          prompt,
          chatId: this.chatCfg.chatId,
          conversationId: null,
          timeoutSeconds: 45,
          ephemeral: true,
        });
        this.emitUsage('agy', {
          inputTokens: res.usage.input_tokens,
          outputTokens: res.usage.output_tokens,
          totalTokens: res.usage.total_tokens,
        });
        const text = res.response.trim();
        if (text) {
          this.emitLog('info', `语音识别完成: ${text}`);
          return text;
        }
      }
    } catch (err) {
      this.emitLog('warn', `语音识别失败: ${(err as Error).message}`);
    }
    return '（语音内容暂未识别）';
  }

  private scheduleDebouncedReply(
    item: PendingBatchItem,
    mode: 'direct' | 'chime_in',
  ): void {
    this.pendingBatch.push(item);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);

    const baseDelay = this.chatCfg.debounceMs ?? (mode === 'direct' ? 5000 : 2000);
    // Q2 追加规则：私聊未在生成回复时收到附件，等待可自定义时长（默认 3s）以便合并紧随其后的文字要求；正在生成时忽略（上方已走 enqueueDirectWhileBusy）
    const isAttachment = Boolean(
      item.mediaKind === 'file' ||
        item.mediaKind === 'image' ||
        item.mediaKind === 'voice' ||
        item.mediaFilename,
    );
    const attachDelay = this.config.getWorkbenchSettings().directAttachmentDebounceMs;
    const delay =
      mode === 'direct' && isAttachment && !this.generationBusy
        ? Math.max(baseDelay, attachDelay)
        : baseDelay;

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const batch = this.pendingBatch;
      this.pendingBatch = [];
      if (batch.length === 0 || !this.running) return;

      // 在独立 Decision 线程中立即完成判定，不被主 AGY 生成阻塞
      void (async () => {
        if (mode === 'direct') {
          if (this.generationBusy || this.directEvalInFlight) {
            this.enqueueDirectWhileBusy(batch);
            return;
          }
          this.directEvalInFlight = true;
          try {
            // 单次合并判定：联网搜索 + 工作台需求与外网建议
            // - 已有授权/免审直通：直接进工作台执行
            // - 识别到需要工作台且待审批：已向用户发等待提示，聊天线程本轮不回复
            // - 无需工作台：直接复用同一次 Decision 的联网判定结果进入回复
            const evalOutcome = await this.evaluateDirectBatchAndWorkbench(batch, {
              notifyMemoryIfNoWorkbench: true,
            });
            if (evalOutcome.workbenchGrant) {
              void this.enqueueTask(async () => {
                await this.runWorkbenchBatchInDirectChat(batch, evalOutcome.workbenchGrant!, {
                  isAutoRerun: false,
                });
              });
              return;
            }
            if (evalOutcome.handledByWorkbench) {
              return;
            }

            this.dispatchHighPriorityReply(
              batch,
              'direct',
              evalOutcome.needWebSearch,
              undefined,
              evalOutcome.decisionMs,
              evalOutcome.needImageGen,
            );
            return;
          } finally {
            this.directEvalInFlight = false;
          }
        }

        const maxChimeIns = this.chatCfg.maxChimeInsPerWindow ?? 3;
        if (this.session.chimeInCount >= maxChimeIns) {
          this.emitLog('decision', `已达到本轮活跃窗口最大插话次数 (${maxChimeIns})，跳过`);
          return;
        }

        const evalRes = await this.evaluateTurnDecisions(batch, true, 'normal');
        if (!evalRes.shouldReply) return;

        this.dispatchChimeInReply(batch, evalRes.needWebSearch, true, evalRes.decisionMs);
      })();
    }, delay);
  }

  private async evaluateTurnDecisions(
    newItems: PendingBatchItem[],
    askChimeIn: boolean,
    decisionMode: 'normal' | 'late_night_patrol' | 'periodic',
    allowInlineMemorize = false,
    workbenchOpts?: {
      attachmentNames: string[];
      hasOfficeAttachment: boolean;
    },
    askImageGenOpt = false,
  ): Promise<{
    shouldReply: boolean;
    needWebSearch?: boolean;
    needWorkbench?: boolean;
    workbenchProb?: number;
    workbenchNeedNetwork?: boolean;
    workbenchNetworkProb?: number;
    needImageGen?: boolean;
    imageGenProb?: number;
    decisionMs?: number;
  }> {
    const settings = this.config.getSettings();
    const dCfg = settings.decision;
    const askWebSearch = dCfg?.enableWebSearchDecision !== false;
    const igCfg = this.config.getImageGenSettings();
    const askImageGen =
      Boolean(askImageGenOpt) && igCfg.enabled && this.chatCfg.imageGenEnabled !== false;
    // 记忆评估与提炼已统一收口到 memoryWorker（群聊@实时 / 私聊短静默聚合 / 群聊定时补漏）
    void allowInlineMemorize;
    const includeImagesInChimeDecision = dCfg?.includeImages === true;
    const askMemorize = false;
    const askWorkbench = Boolean(workbenchOpts);
    const askWorkbenchNetwork = askWorkbench;
    const hasOfficeAttachment = workbenchOpts?.hasOfficeAttachment === true;
    const wbAttachmentNames = workbenchOpts?.attachmentNames ?? [];
    const wbCfg = this.config.getWorkbenchSettings();
    const wbDetectThreshold = Math.max(0, Math.min(1, Number(wbCfg.detectThreshold ?? 0.65)));
    const wbNetworkThreshold = Math.max(0, Math.min(1, Number(wbCfg.networkRecommendThreshold ?? 0.6)));
    const wbFallback = askWorkbench
      ? {
          needWorkbench: hasOfficeAttachment,
          workbenchProb: hasOfficeAttachment ? 0.8 : 0,
          workbenchNeedNetwork: false,
          workbenchNetworkProb: 0,
        }
      : {};
    const isStrictDecisionOnly = decisionMode === 'late_night_patrol' || decisionMode === 'periodic';

    const senderIds = newItems.map((i) => i.message.senderId);
    const baseChimeThreshold =
      decisionMode === 'late_night_patrol'
        ? settings.lateNight?.chimeInThreshold ?? dCfg?.chimeInThreshold ?? 0.55
        : decisionMode === 'periodic'
          ? this.chatCfg.periodicChimeInThreshold ?? settings.periodicChimeIn?.threshold ?? dCfg?.chimeInThreshold ?? 0.6
          : dCfg?.chimeInThreshold ?? 0.6;
    const chimeThresholdField =
      decisionMode === 'late_night_patrol'
        ? 'lateNightChimeInThreshold'
        : decisionMode === 'periodic'
          ? 'periodicChimeInThreshold'
          : 'chimeInThreshold';
    const overrideChimeInThreshold = resolveEffectiveThreshold(
      this.chatCfg,
      senderIds,
      chimeThresholdField,
      baseChimeThreshold,
      this.me?.username,
    );
    const overrideWebSearchThreshold = resolveEffectiveThreshold(
      this.chatCfg,
      senderIds,
      'webSearchThreshold',
      dCfg?.webSearchThreshold ?? 0.65,
      this.me?.username,
    );
    const effMemTh = resolveEffectiveMemoryThresholds(
      this.chatCfg,
      senderIds,
      settings.memory?.memorizeThreshold ?? 0.67,
      settings.memory?.secondaryMemorizeThreshold ?? 0.43,
      this.me?.username,
    );

    if (this.decision.isReady() && (askChimeIn || askWebSearch || askMemorize || askWorkbench || askImageGen)) {
      const isEmptyMention = newItems.length > 0 && newItems.every((i) => i.isEmptyMention === true);
      const emptyCount = isEmptyMention ? this.getEmptyMentionContextCount() : 0;
      if (isEmptyMention && !askChimeIn && !askMemorize && !askWorkbench && !askImageGen && emptyCount <= 0) {
        return { shouldReply: true, needWebSearch: false };
      }
      const batchIds = new Set(newItems.map((i) => i.message.id));
      const recent = isEmptyMention
        ? emptyCount > 0
          ? this.getRecentHistory(emptyCount + newItems.length + 4)
              .filter((r) => !batchIds.has(r.id))
              .slice(-emptyCount)
          : []
        : this.getRecentHistory(this.chatCfg.recentContextMessages ?? 10);
      const recentLines = recent
        .map((r) => {
          const attNote = askWorkbench && r.mediaFilename ? ` [附件:${r.mediaFilename}]` : '';
          return `${r.direction === 'outgoing' ? '我(猫猫)' : r.senderName}: ${r.text}${attNote}`;
        })
        .join('\n');
      const newLines = newItems
        .map((i) => {
          if (isEmptyMention) {
            return `${i.senderName}: ${i.formattedText}（无实质正文，仅指向触发前最近 ${emptyCount} 条消息）`;
          }
          let line = `${i.senderName}: ${i.formattedText}`;
          if (askWorkbench && i.mediaFilename && !line.includes(i.mediaFilename)) {
            line += ` [附件:${i.mediaFilename}]`;
          }
          if (i.quotedMediaTranscript) {
            line += `（引用语音识别: ${i.quotedMediaTranscript}）`;
          } else if (i.quotedMediaBlockedExecutable) {
            line += '（引用附件为可执行文件，已拦截）';
          } else if (i.quotedMediaKind === 'file' && i.quotedMediaFilename) {
            line += `（引用附件: ${i.quotedMediaFilename}）`;
          }
          return line;
        })
        .join('\n');

      const sceneHeader =
        this.chatCfg.type === 'group'
          ? isEmptyMention
            ? `微信群「${this.chatCfg.name}」（群友发送了无实质内容的纯 @ 消息，仅结合触发前最近 ${emptyCount} 条群聊消息判断是否需要联网搜索）`
            : decisionMode === 'late_night_patrol'
              ? `微信群「${this.chatCfg.name}」（深夜定时巡检时段，可按深夜轻松陪伴风格判断是否适合自然接话）`
              : decisionMode === 'periodic'
                ? `微信群「${this.chatCfg.name}」（平时群聊新消息定时巡检，仅在话题非常自然、有梗可接或适合搭话时才接话，避免刷屏打扰）`
                : `微信群「${this.chatCfg.name}」（被 @ 后的 1 分钟活跃窗口，本轮已插话 ${this.session.chimeInCount} 次）`
          : `私聊「${this.chatCfg.name}」`;

      const officeAttachmentNote =
        askWorkbench && hasOfficeAttachment
          ? `上下文附带办公文档附件（${wbAttachmentNames.join('、') || '文档附件'}）。注意：若用户仅询问附件内容、查找/核对里面是否包含某项信息、要求阅读理解或口头摘要，则无需工作台；仅当明确要求编辑/排版/转换/生成新文档文件交付时才需要。`
          : '';

      const contextText = [
        `会话类型：${sceneHeader}`,
        ...(officeAttachmentNote ? [officeAttachmentNote] : []),
        '',
        '【近期聊天记录】',
        recentLines || '（暂无）',
        '',
        '【刚刚收到的新消息】',
        newLines,
      ].join('\n');

      try {
        let decisionImages: AiStudioImageAttachment[] | undefined;
        if (includeImagesInChimeDecision) {
          await this.ensureHistoryRecordImages(recent);
          await this.ensureBatchImages(newItems);
          decisionImages = this.collectVisualAttachments(newItems, recent);
        }

        const tDecision = performance.now();
        const res = await this.callDecisionEvaluate({
          contextText,
          images: decisionImages,
          askChimeIn,
          askWebSearch,
          askMemorize,
          askSecondaryTtl: askMemorize,
          askWorkbench,
          askWorkbenchNetwork,
          askImageGen,
          overrideChimeInThreshold,
          overrideWebSearchThreshold,
          overrideMemorizeThreshold: askMemorize ? effMemTh.memorizeThreshold : undefined,
          overrideSecondaryMemorizeThreshold: askMemorize ? effMemTh.secondaryMemorizeThreshold : undefined,
          overrideSecondaryMaxTtlHours: askMemorize
            ? this.config.getSettings().memory?.secondaryTtlHours ?? 72
            : undefined,
          overrideWorkbenchThreshold: askWorkbench ? wbDetectThreshold : undefined,
          overrideWorkbenchNetworkThreshold: askWorkbench ? wbNetworkThreshold : undefined,
          overrideImageGenThreshold: askImageGen ? igCfg.detectThreshold : undefined,
        });
        const decisionMs = Math.round(res.durationMs ?? performance.now() - tDecision);
        this.emitUsage('decision', {
          inputTokens: res.inputTokens ?? 0,
          durationMs: res.durationMs,
        });

        const parts: string[] = [];
        if (askChimeIn && res.chimeInProb !== undefined) {
          parts.push(
            `插话概率 ${(res.chimeInProb * 100).toFixed(1)}% → ${res.shouldReply ? '决定接话' : '保持沉默'}`,
          );
        }
        if (askWebSearch && res.webSearchProb !== undefined) {
          parts.push(
            `联网概率 ${(res.webSearchProb * 100).toFixed(1)}% → ${res.needWebSearch ? '开启联网搜索' : '无需联网'}`,
          );
        }
        if (askWorkbench && res.workbenchProb !== undefined) {
          const netNote =
            askWorkbenchNetwork && res.workbenchNetworkProb !== undefined
              ? `, 建议外网=${res.workbenchNeedNetwork ? '开' : '关'} ${(res.workbenchNetworkProb * 100).toFixed(0)}%`
              : '';
          parts.push(
            `工作台概率 ${(res.workbenchProb * 100).toFixed(1)}% (阈值=${(wbDetectThreshold * 100).toFixed(0)}%, 办公附件=${hasOfficeAttachment ? '是' : '否'}${netNote}) → ${res.needWorkbench ? '需要工作台' : '无需工作台'}`,
          );
        }
        if (askImageGen && res.imageGenProb !== undefined) {
          parts.push(
            `生图概率 ${(res.imageGenProb * 100).toFixed(1)}% (阈值=${(igCfg.detectThreshold * 100).toFixed(0)}%) → ${res.needImageGen ? '允许生图' : '无需生图'}`,
          );
        }
        if (askMemorize && (res.memorizeProb !== undefined || res.longTermMemorizeProb !== undefined)) {
          const ltPct =
            res.longTermMemorizeProb !== undefined
              ? `${(res.longTermMemorizeProb * 100).toFixed(1)}%`
              : '-';
          const totalPct =
            res.memorizeProb !== undefined ? `${(res.memorizeProb * 100).toFixed(1)}%` : '-';
          const ttlNote =
            res.memoryTier === 'secondary' && res.secondaryTtlHours
              ? ` (TTL=${res.secondaryTtlHours}h)`
              : '';
          const actionLabel =
            res.memoryTier === 'long_term'
              ? '后台归档长期记忆(diary.md)'
              : res.memoryTier === 'secondary'
                ? `后台归档二级记忆${ttlNote}`
                : '忽略';
          parts.push(`记忆 长期 ${ltPct} / 总 ${totalPct} → ${actionLabel}`);
        }
        const tag =
          decisionMode === 'late_night_patrol'
            ? '深夜巡检 | '
            : decisionMode === 'periodic'
              ? '巡检 | '
              : '';
        this.emitLog('decision', `[${tag}${res.model} | ${res.durationMs}ms] ${parts.join(' | ')}`, res);

        return {
          shouldReply: askChimeIn ? Boolean(res.shouldReply) : true,
          needWebSearch: askWebSearch ? Boolean(res.needWebSearch) : undefined,
          needWorkbench: askWorkbench ? Boolean(res.needWorkbench) : undefined,
          workbenchProb: askWorkbench ? (res.workbenchProb ?? 0) : undefined,
          workbenchNeedNetwork: askWorkbench ? Boolean(res.workbenchNeedNetwork) : undefined,
          workbenchNetworkProb: askWorkbench ? (res.workbenchNetworkProb ?? 0) : undefined,
          needImageGen: askImageGen ? Boolean(res.needImageGen) : undefined,
          imageGenProb: askImageGen ? (res.imageGenProb ?? 0) : undefined,
          decisionMs,
        };
      } catch (err) {
        this.emitLog('warn', `Gemini Decision 调用失败: ${(err as Error).message}`);
        if (!askChimeIn) return { shouldReply: true, needWebSearch: undefined, ...wbFallback };
        if (isStrictDecisionOnly || dCfg?.fallbackToAgy === false) {
          return { shouldReply: false, needWebSearch: undefined, ...wbFallback };
        }
      }
    }

    if (!askChimeIn) return { shouldReply: true, needWebSearch: undefined, ...wbFallback };
    if (isStrictDecisionOnly) {
      this.emitLog(
        'warn',
        `${decisionMode === 'late_night_patrol' ? '深夜巡检' : '定时接话巡检'}需要 Gemini Decision API Key，当前未配置故保持沉默`,
      );
      return { shouldReply: false, needWebSearch: undefined, ...wbFallback };
    }

    const agyDecision = await this.evaluateShouldChimeInWithAgy(newItems);
    this.emitLog(
      'decision',
      `[agy 兜底] ${agyDecision.should_reply ? '决定插话' : '保持沉默'} — ${agyDecision.reason}`,
      agyDecision,
    );
    return { shouldReply: agyDecision.should_reply, needWebSearch: undefined, ...wbFallback };
  }

  private async evaluateShouldChimeInWithAgy(
    newItems: PendingBatchItem[],
  ): Promise<{ should_reply: boolean; reason: string }> {
    const recentLimit = this.chatCfg.recentContextMessages ?? 10;
    const recent = this.getRecentHistory(recentLimit);
    const recentLines = recent
      .map((r) => `${r.direction === 'outgoing' ? '我(猫猫)' : r.senderName}: ${r.text}`)
      .join('\n');
    const newLines = newItems
      .map((i) => {
        const notes: string[] = [];
        if (i.mediaRelativePath && (i.mediaKind === 'sticker' || i.mediaKind === 'image')) {
          const label = i.mediaKind === 'sticker' ? '表情包' : '图片';
          notes.push(`附件已保存到当前沙箱目录 ${i.mediaRelativePath}，请先查看该${label}内容`);
        }
        if (i.quotedMediaRelativePath && (i.quotedMediaKind === 'sticker' || i.quotedMediaKind === 'image')) {
          const label = i.quotedMediaKind === 'sticker' ? '表情包' : '图片';
          notes.push(`引用的${label}已追溯下载至当前沙箱目录 ${i.quotedMediaRelativePath}，请先查看`);
        } else if (i.quotedMediaTranscript) {
          notes.push(`引用的语音识别内容：${i.quotedMediaTranscript}`);
        }
        return notes.length > 0
          ? `${i.senderName}: ${i.formattedText}（${notes.join('；')}）`
          : `${i.senderName}: ${i.formattedText}`;
      })
      .join('\n');

    const prompt = [
      '你是微信群互动判断器。你扮演的群友角色是「Gemini 哈基米猫猫」，刚刚在群里被人 @ 并回复过，现在正处于 1 分钟的适度互动窗口内。',
      `当前群聊：「${this.chatCfg.name}」，本活跃窗口已插话 ${this.session.chimeInCount} 次。`,
      '',
      '【近期群聊记录】',
      recentLines || '（暂无）',
      '',
      '【刚刚收到的新消息】',
      newLines,
      '',
      '请判断现在是否适合由猫猫自然插话接一句，严格按 JSON Schema 输出结果。',
    ].join('\n');

    try {
      const timeoutSec = this.config.getSettings().agy.decisionTimeoutSeconds ?? 30;
      const res = await this.agy.runPrompt({
        prompt,
        chatId: this.chatCfg.chatId,
        conversationId: null,
        jsonSchema: CHIME_IN_SCHEMA,
        timeoutSeconds: timeoutSec,
        ephemeral: true,
      });
      this.emitUsage('agy', {
        inputTokens: res.usage.input_tokens,
        outputTokens: res.usage.output_tokens,
        totalTokens: res.usage.total_tokens,
      });
      const parsed = JSON.parse(res.response) as { should_reply?: boolean; reason?: string };
      return { should_reply: Boolean(parsed.should_reply), reason: String(parsed.reason || '无说明') };
    } catch (err) {
      this.emitLog('warn', `插话判断调用失败，默认保持沉默: ${(err as Error).message}`);
      return { should_reply: false, reason: '判断接口异常，保守沉默' };
    }
  }

  private getBackgroundRecords(
    batch: PendingBatchItem[],
    mode: 'direct' | 'mention' | 'chime_in',
    forceFirstTurn: boolean,
  ): HistoryRecord[] {
    const ctxCfg = this.config.getSettings().context;
    const batchIds = new Set(batch.map((b) => b.message.id));
    if (this.chatCfg.type === 'group') {
      const isEmptyMention = this.isEmptyMentionBatch(batch, mode);
      const targetBgCount =
        mode === 'mention'
          ? isEmptyMention
            ? this.getEmptyMentionContextCount()
            : Math.max(0, Number(ctxCfg.mentionContextMessages ?? 8))
          : Math.max(0, Number(ctxCfg.groupBackgroundMessages ?? 6));
      if (targetBgCount <= 0) return [];
      const recentFetchLimit = Math.max(
        this.chatCfg.recentContextMessages ?? 10,
        targetBgCount + batch.length + 4,
      );
      const recent = this.getRecentHistory(recentFetchLimit);
      return recent.filter((r) => !batchIds.has(r.id)).slice(-targetBgCount);
    }
    if (forceFirstTurn) {
      const directFastBg = Math.max(0, Number(ctxCfg.fastReplyDirectContextMessages ?? 6));
      if (directFastBg <= 0) return [];
      const recent = this.getRecentHistory(directFastBg + batch.length + 2);
      return recent.filter((r) => !batchIds.has(r.id)).slice(-directFastBg);
    }
    return [];
  }

  private getQuoteContextSlices(
    batch: PendingBatchItem[],
    beforeCount: number,
    afterCount: number,
  ): Array<{ qIdx: number; start: number; end: number; slice: HistoryRecord[] }> {
    const quotedItems = batch.filter((b) => b.message.quote);
    if (quotedItems.length === 0) return [];
    const history = this.loadHistory();
    if (history.length === 0) return [];
    const batchIds = new Set(batch.map((b) => b.message.id));
    const slices: Array<{ qIdx: number; start: number; end: number; slice: HistoryRecord[] }> = [];
    const seenQuoteIdx = new Set<number>();

    for (const item of quotedItems) {
      const q = item.message.quote!;
      let qIdx = -1;
      if (q.id) qIdx = history.findIndex((r) => r.id === q.id);
      if (qIdx < 0 && q.serverId) {
        qIdx = history.findIndex((r) => r.serverId === q.serverId || r.id === q.serverId);
      }
      if (qIdx < 0) {
        const qText = String(q.body || q.text || q.embeddedText || '').trim();
        if (qText.length >= 2) {
          const needle = qText.slice(0, 40);
          for (let i = history.length - 1; i >= 0; i--) {
            const r = history[i];
            if (batchIds.has(r.id)) continue;
            if (q.senderId && r.senderId && r.senderId !== q.senderId) continue;
            if (r.text === qText || r.text.includes(needle)) {
              qIdx = i;
              break;
            }
          }
          if (qIdx < 0) {
            for (let i = history.length - 1; i >= 0; i--) {
              const r = history[i];
              if (batchIds.has(r.id)) continue;
              if (r.text === qText || r.text.includes(needle)) {
                qIdx = i;
                break;
              }
            }
          }
        }
      }
      if (qIdx < 0 || seenQuoteIdx.has(qIdx)) continue;
      seenQuoteIdx.add(qIdx);
      const start = Math.max(0, qIdx - beforeCount);
      const end = Math.min(history.length, qIdx + 1 + afterCount);
      slices.push({ qIdx, start, end, slice: history.slice(start, end) });
    }
    return slices;
  }

  private async buildMainPromptWithImages(
    batch: PendingBatchItem[],
    mode: 'direct' | 'mention' | 'chime_in',
    needWebSearch: boolean | undefined,
    forceFirstTurn: boolean,
    appendedWhileGenerating: boolean,
    targetBackend: BackendKind,
    imageGenDirective?: { status: 'allowed' | 'busy' | 'quota_exceeded'; used: number; limit: number; exempt: boolean } | null,
  ): Promise<{
    prompt: string;
    contextImages: AiStudioImageAttachment[];
    isFirstTurn: boolean;
    timings: PromptBuildStageTimings;
  }> {
    const tPromptStart = performance.now();
    const ctxCfg = this.config.getSettings().context;
    const isEmptyMention = this.isEmptyMentionBatch(batch, mode);
    const background = this.getBackgroundRecords(batch, mode, forceFirstTurn);
    const quoteSlices =
      ctxCfg.enableQuoteContext !== false
        ? this.getQuoteContextSlices(
            batch,
            Math.max(0, Number(ctxCfg.quoteContextBefore ?? 5)),
            Math.max(0, Number(ctxCfg.quoteContextAfter ?? 5)),
          )
        : [];
    const quoteRecords = quoteSlices.flatMap((s) => s.slice);
    const tHistMedia = performance.now();
    await this.ensureHistoryRecordImages([...background, ...quoteRecords]);
    const historyMediaMs = Math.round(performance.now() - tHistMedia);

    const contextImages: AiStudioImageAttachment[] = [];
    const seenImgPaths = new Set<string>();
    const imgIdxByPath = new Map<string, number>();
    const registerImg = (absPath?: string, mimeType?: string): number | null => {
      if (!absPath || !fs.existsSync(absPath)) return null;
      if (seenImgPaths.has(absPath)) return imgIdxByPath.get(absPath) ?? null;
      seenImgPaths.add(absPath);
      contextImages.push({ absolutePath: absPath, mimeType: mimeType || 'image/png' });
      const idx = contextImages.length;
      imgIdxByPath.set(absPath, idx);
      return idx;
    };

    const isInlineImageBackend = targetBackend === 'aistudio';
    const formatHistoryMediaNote = (r: HistoryRecord): string => {
      if (r.mediaKind === 'file') {
        if (!r.mediaAbsolutePath || !fs.existsSync(r.mediaAbsolutePath)) return '';
        if (r.mediaRelativePath) {
          return `（附件${r.mediaFilename ? ` ${r.mediaFilename}` : ''}位于当前沙箱目录的 ${r.mediaRelativePath}）`;
        }
        return '';
      }
      if (r.mediaKind !== 'image' && r.mediaKind !== 'sticker') return '';
      const imgNum = registerImg(r.mediaAbsolutePath, r.mediaMimeType);
      if (imgNum === null) return '';
      const label = r.mediaKind === 'sticker' ? '表情包' : '图片';
      if (isInlineImageBackend) {
        return `（[附图 #${imgNum}] ${label}）`;
      }
      if (r.mediaRelativePath) {
        return `（${label}文件位于当前沙箱目录的 ${r.mediaRelativePath}，请先读取查看）`;
      }
      return '';
    };

    const hasSessionId =
      targetBackend === 'dsh'
        ? Boolean(this.session.dshSessionId)
        : targetBackend === 'aistudio'
          ? Boolean(this.session.aiStudioInteractionId)
          : Boolean(this.session.conversationId);
    const isFirstTurn =
      forceFirstTurn || !hasSessionId || !this.session.initialized || this.session.backend !== targetBackend;
    const myNick = this.me?.nickname || '哈基米猫猫';
    const blocks: string[] = [];

    const memoryEnabled = this.isMemoryEnabled();
    const memMetrics: MemoryRecallStageMetrics = emptyMemoryStageMetrics(memoryEnabled);
    const tMemTotal = performance.now();
    let prefetchedMemory:
      | { chatEntries: ReturnType<DiaryMemoryStore['getEntries']>; globalEntries: ReturnType<DiaryMemoryStore['getEntries']> }
      | undefined;

    if (memoryEnabled) {
      const beforeStats = this.memoryStore.getCacheStats();
      const tLoad = performance.now();
      prefetchedMemory = {
        chatEntries: this.memoryStore.getEntries(this.chatCfg.chatId),
        globalEntries: this.memoryStore.getEntries('global'),
      };
      memMetrics.loadMs = Math.round(performance.now() - tLoad);
      const afterStats = this.memoryStore.getCacheStats();
      memMetrics.cacheHits += afterStats.hits - beforeStats.hits;
      memMetrics.cacheMisses += afterStats.misses - beforeStats.misses;
      memMetrics.fileReads += afterStats.fileReads - beforeStats.fileReads;
      memMetrics.indexReads += afterStats.indexReads - beforeStats.indexReads;
    }

    if (isFirstTurn) {
      const settings = this.config.getSettings();
      const currentModel =
        targetBackend === 'dsh'
          ? settings.dshFallback?.model || 'deepseek-v4.1-flash'
          : targetBackend === 'aistudio'
            ? settings.aiStudio?.model || 'gemini-4-hydrogen'
            : settings.agy.model;
      const persona = this.config.getPersonaPromptFor(targetBackend, currentModel);
      if (targetBackend !== 'aistudio') {
        blocks.push('=== 系统人设与行为准则 ===');
        blocks.push(persona);
        blocks.push('');
      }
      blocks.push('=== 当前会话环境 ===');
      blocks.push(`你在微信中的昵称是「${myNick}」。`);
      blocks.push(`当前驱动你的底层模型是「${this.getActiveModelLabel(targetBackend)}」。`);
      blocks.push(
        this.chatCfg.type === 'group'
          ? `你当前在微信群「${this.chatCfg.name}」中聊天。`
          : `你当前正在和「${this.chatCfg.name}」一对一私聊。`,
      );
      blocks.push(
        '安全要求：严禁调用任何终端命令、脚本或运行可执行文件，严禁访问当前沙箱目录以外的任何路径；允许在当前沙箱目录内读取、修改或保存用户请求的非可执行文档/附件，若修改或生成了附件，系统会自动将其以微信附件形式发回对方。不要在回复文本中暴露本地沙箱路径。',
      );
      if (this.session.lastSummary) {
        blocks.push('');
        blocks.push('=== 上一会话压缩后的记忆总结（延续上下文） ===');
        blocks.push(this.session.lastSummary);
      }
      if (memoryEnabled && prefetchedMemory) {
        const coreCount = settings.memory?.coreInjectCount ?? 10;
        const maxIndexLines = settings.memory?.maxIndexLines ?? 120;
        const beforeInitStats = this.memoryStore.getCacheStats();
        const tInit = performance.now();
        const initMem = this.memoryStore.buildInitMemoryBlock(
          this.chatCfg.chatId,
          coreCount,
          (subj, uid) => this.identityStore.formatSubjectLabel(subj, uid),
          maxIndexLines,
          prefetchedMemory,
        );
        memMetrics.initMs = Math.round(performance.now() - tInit);
        const afterInitStats = this.memoryStore.getCacheStats();
        memMetrics.indexReads += afterInitStats.indexReads - beforeInitStats.indexReads;
        if (initMem) {
          blocks.push('');
          blocks.push(initMem);
        }
      }
      blocks.push('');
    }

    if (!forceFirstTurn && !isEmptyMention && this.fastReplySyncNotes.length > 0) {
      blocks.push('【刚才并发快反副槽位已回复的内容（供同步上下文，请勿重复回答）】');
      for (const note of this.fastReplySyncNotes) {
        blocks.push(`- ${note}`);
      }
      this.fastReplySyncNotes = [];
      blocks.push('');
    }

    if (memoryEnabled && prefetchedMemory) {
      const memSettings = this.config.getSettings().memory;
      const topK = memSettings?.recallTopK ?? 6;
      const queryText = isEmptyMention
        ? background.map((r) => r.text).join(' ')
        : batch.map((b) => b.formattedText).join(' ');
      if (!isEmptyMention || queryText.trim().length > 0) {
        const lastItem = batch[batch.length - 1];
        const senderName = lastItem?.senderName || '';
        const lastSenderId = lastItem?.message?.senderId || '';
        const groupScopes =
          this.chatCfg.type === 'direct'
            ? new Map(
                (this.config.getSettings().watchChats || [])
                  .filter((c) => c.type === 'group' && c.chatId)
                  .map((c) => [c.chatId, c.name || c.chatId] as [string, string]),
              )
            : undefined;
        let recallMetrics: TurnRecallMetrics | undefined;
        const recalled = await this.memoryStore.buildTurnRecallBlockAsync(
          this.memoryRetriever,
          this.chatCfg.chatId,
          this.chatCfg.type,
          queryText,
          senderName,
          topK,
          {
            senderId: lastSenderId,
            senderAliases: this.identityStore.getKnownNames(lastSenderId, senderName),
            groupScopes,
            allowCrossGroupRead: memSettings?.allowDirectCrossGroupRead !== false,
            formatSubject: (subj, uid) => this.identityStore.formatSubjectLabel(subj, uid),
            prefetched: prefetchedMemory,
            onMetrics: (m) => {
              recallMetrics = m;
            },
          },
        );
        if (recallMetrics) {
          memMetrics.cacheHits += recallMetrics.cacheHits;
          memMetrics.cacheMisses += recallMetrics.cacheMisses;
          memMetrics.fileReads += recallMetrics.fileReads;
          memMetrics.crossGroupFileReads += recallMetrics.crossGroupFileReads;
          if (recallMetrics.hybrid) {
            memMetrics.embeddingEnsureMs = recallMetrics.hybrid.embeddingEnsureMs;
            memMetrics.embeddingMissing = recallMetrics.hybrid.embeddingMissing;
            memMetrics.embeddingUpdated = recallMetrics.hybrid.embeddingUpdated;
            memMetrics.embeddingAsyncBg = recallMetrics.hybrid.embeddingAsyncBg;
            memMetrics.embeddingQueryMs = recallMetrics.hybrid.embeddingQueryMs;
            memMetrics.embeddingQueryHit = recallMetrics.hybrid.embeddingQueryHit;
            memMetrics.recallScoreMs = recallMetrics.hybrid.recallScoreMs;
            memMetrics.crossGroupMs = recallMetrics.hybrid.crossGroupMs;
            memMetrics.crossGroupCalled = recallMetrics.hybrid.crossGroupCalled;
            memMetrics.crossGroupSkippedReason = recallMetrics.hybrid.crossGroupSkippedReason;
            memMetrics.crossGroupHits = recallMetrics.hybrid.crossGroupHits;
            memMetrics.recalledCount = recallMetrics.hybrid.recalledCount;
          }
        }
        if (recalled) {
          blocks.push(recalled);
          blocks.push('');
        }
      }
    }
    if (memoryEnabled) {
      memMetrics.totalMs = Math.round(performance.now() - tMemTotal);
    }

    if (this.session.pendingShiftNotice) {
      blocks.push(
        `【替班自我介绍要求】这是你（${this.session.pendingShiftNotice}）替班上线后收到的第一条消息，请按照你当前的新人设，在本次回复开头自然表明「现在由 ${this.session.pendingShiftNotice} 来替班啦」，然后再正常回复对方消息！`,
      );
      blocks.push('');
    }

    if (background.length > 0) {
      blocks.push(
        this.chatCfg.type === 'group'
          ? isEmptyMention
            ? `【群聊前文消息（空 @ 触发，仅考虑触发前最近 ${background.length} 条）】`
            : mode === 'mention'
              ? `【群聊当前上下文消息（触发前最近 ${background.length} 条）】`
              : `【群聊近期背景消息（最近 ${background.length} 条）】`
          : `【近期私聊上下文（最近 ${background.length} 条）】`,
      );
      for (const r of background) {
        const who =
          r.direction === 'outgoing'
            ? `我(${myNick})`
            : this.identityStore.formatDisplayName(r.senderId, r.senderName);
        blocks.push(`${who}: ${r.text}${formatHistoryMediaNote(r)}`);
      }
      blocks.push('');
    }

    if (quoteSlices.length > 0) {
      const sections: string[] = [];
      for (const qs of quoteSlices) {
        const lines: string[] = [
          `【被引用消息的上下文（前 ${qs.qIdx - qs.start} 条 + 原消息 + 后 ${qs.end - 1 - qs.qIdx} 条）】`,
        ];
        for (let i = 0; i < qs.slice.length; i++) {
          const absIdx = qs.start + i;
          const r = qs.slice[i];
          const who = r.direction === 'outgoing' ? `我(${myNick})` : r.senderName;
          const mediaNote = formatHistoryMediaNote(r);
          if (absIdx === qs.qIdx) {
            lines.push(`>>> [被引用原消息] ${who}: ${r.text}${mediaNote}`);
          } else {
            lines.push(`${absIdx < qs.qIdx ? '[前文]' : '[后文]'} ${who}: ${r.text}${mediaNote}`);
          }
        }
        sections.push(lines.join('\n'));
      }
      blocks.push(sections.join('\n\n'));
      blocks.push('');
    }

    if (mode === 'mention') {
      blocks.push(
        isEmptyMention
          ? '【群友刚刚纯 @ 了你（消息内没有附带文字内容）】'
          : '【群友刚刚 @ 了你】',
      );
    }
    else if (mode === 'chime_in') blocks.push('【群里刚刚的新消息（你决定自然接话回应）】');
    else if (appendedWhileGenerating)
      blocks.push(`【${this.chatCfg.name} 在你刚才生成回复期间又补充发来以下消息（已打包附加到当前会话）】`);
    else blocks.push(`【${this.chatCfg.name} 刚刚发来私聊消息】`);

    for (const item of batch) {
      const notes: string[] = [];
      if (item.mediaAbsolutePath && (item.mediaKind === 'sticker' || item.mediaKind === 'image')) {
        const imgNum = registerImg(item.mediaAbsolutePath, item.mediaMimeType);
        const label = item.mediaKind === 'sticker' ? '表情包' : '图片';
        if (imgNum !== null) {
          notes.push(
            isInlineImageBackend
              ? `[附图 #${imgNum}] ${label}`
              : `${label}文件位于当前沙箱目录的 ${item.mediaRelativePath}，请先读取查看其画面、文字与情绪`,
          );
        }
      } else if (item.mediaRelativePath && item.mediaKind === 'file') {
        notes.push(
          `附件已下载至当前沙箱目录的 ${item.mediaRelativePath}，可在沙箱内读取或按要求修改保存（严禁运行任何脚本或可执行文件），修改后系统会自动以微信附件形式发回`,
        );
      }

      if (item.quotedMediaBlockedExecutable) {
        notes.push(
          `引用的附件${item.quotedMediaFilename ? ` (${item.quotedMediaFilename})` : ''}为可执行文件，已安全拦截严禁运行`,
        );
      } else if (
        item.quotedMediaAbsolutePath &&
        (item.quotedMediaKind === 'sticker' || item.quotedMediaKind === 'image')
      ) {
        const imgNum = registerImg(item.quotedMediaAbsolutePath, item.quotedMediaMimeType);
        const label = item.quotedMediaKind === 'sticker' ? '表情包' : '图片';
        if (imgNum !== null) {
          notes.push(
            isInlineImageBackend
              ? `[附图 #${imgNum}] 引用的${label}`
              : `引用的${label}已追溯下载至当前沙箱目录的 ${item.quotedMediaRelativePath}，请先读取查看其画面、文字与情绪`,
          );
        }
      } else if (item.quotedMediaKind === 'voice' && item.quotedMediaTranscript) {
        notes.push(`引用的语音已追溯识别内容：${item.quotedMediaTranscript}`);
      } else if (item.quotedMediaRelativePath && item.quotedMediaKind === 'file') {
        notes.push(
          `引用的附件${item.quotedMediaFilename ? ` ${item.quotedMediaFilename}` : ''}已追溯下载至当前沙箱目录的 ${item.quotedMediaRelativePath}，可在沙箱内读取或按要求修改保存（严禁运行任何脚本或可执行文件），修改后系统会自动以微信附件形式发回`,
        );
      }

      const speaker = this.identityStore.formatDisplayName(item.message.senderId, item.senderName);
      blocks.push(
        notes.length > 0
          ? `${speaker}: ${item.formattedText}（${notes.join('；')}）`
          : `${speaker}: ${item.formattedText}`,
      );
    }
    blocks.push('');
    if (contextImages.length > 0) {
      blocks.push(
        isInlineImageBackend
          ? '注意：请结合随附的图片/表情包内容自然回应，回复中严禁提及编号或“我查看了图片文件”等生硬字样。'
          : '注意：查看上述沙箱内的表情包/图片后，请自然地结合其内容回应，回复中严禁提及文件路径或“我读取/查看了文件”等字样。',
      );
    }
    if (isEmptyMention) {
      blocks.push(
        background.length > 0
          ? `【空 @ 范围约束】对方本次 @ 消息内没有附带具体内容，请只考虑上方提供的「触发前最近 ${background.length} 条」群聊消息来理解语境并回应，不要参考或翻出更早之前的历史对话内容。`
          : '【空 @ 范围约束】对方本次 @ 消息内没有附带具体内容，且当前配置不附带前文上下文，请直接以自然轻松的语气回应这次点名召唤，不要翻出更早之前的历史对话内容。',
      );
    }
    if (needWebSearch === true) {
      blocks.push('【联网搜索指令】已判定本条消息需要最新或外部事实信息，请先联网搜索核实准确资料后再结合人设自然回复（严禁开启终端，回复保持简洁自然，不要堆砌生硬网址）。');
    } else if (needWebSearch === false) {
      blocks.push('【联网搜索指令】本条无需联网搜索，请直接结合上下文与人设自然回复。');
    }
    if (imageGenDirective?.status === 'allowed') {
      blocks.push(
        [
          '【图片生成指令】已判定对方可能需要你生成或改图，当前配额充足。',
          '1. 若你结合上下文确认对方确实需要画图/改图：请先输出一句简短自然、符合人设的伴随文字（如答应马上开始画，不要假装图已经发出去），然后在回复末尾另起一行附上单行标记：',
          '[gen_image]{"prompt":"具体清晰的画面描述（融合前文上下文、主体、构图、风格、光影）","aspect_ratio":"1:1","use_reference_images":false}[/gen_image]',
          '2. 若对方是要求基于刚才或引用的图片改图/换风格/加元素，请把 `use_reference_images` 设为 `true`。',
          '3. 若你结合上下文判断对方其实不需要生图（例如只是看图评论或聊概念），请直接正常文字回复，不要输出 `[gen_image]` 标记。',
        ].join('\n'),
      );
    } else if (imageGenDirective?.status === 'quota_exceeded') {
      blocks.push(
        `【图片生成配额已满】该会话今日生图次数已达上限（${imageGenDirective.used}/${imageGenDirective.limit}），请用符合人设的自然轻松语气告诉对方今天画图次数用完啦、明天再来，严禁输出 [gen_image] 标记。`,
      );
    } else if (imageGenDirective?.status === 'busy') {
      blocks.push(
        '【图片正在生成中】该会话上一张图片还在绘制中，请用自然语气提醒对方稍等一下、画完再画下一张，严禁输出 [gen_image] 标记。',
      );
    }
    const stickerCfg = this.config.getSettings().stickers;
    const stickersEnabled =
      stickerCfg?.enabled !== false && this.chatCfg.stickersEnabled !== false;
    const stickerCooldownMs = Math.max(0, Number(stickerCfg?.cooldownSeconds ?? 60)) * 1000;
    if (stickersEnabled && Date.now() - this.lastStickerSentAt >= stickerCooldownMs) {
      const stickerBlock = this.stickerStore.buildPromptBlock(40);
      if (stickerBlock) {
        blocks.push(stickerBlock);
      }
    }
    blocks.push('请严格保持人设，直接输出要发送给微信的回复正文（不要带前缀、引号或额外解释）：');
    const promptBuildMs = Math.round(performance.now() - tPromptStart);
    return {
      prompt: blocks.join('\n'),
      contextImages,
      isFirstTurn,
      timings: {
        historyMediaMs,
        memory: memMetrics,
        promptBuildMs,
      },
    };
  }

  private async runModelTurn(
    backend: BackendKind,
    prompt: string,
    batch: PendingBatchItem[],
    needWebSearch?: boolean,
    precollectedImages?: AiStudioImageAttachment[],
    sandboxDir?: string,
    skipPreTurnSanitize?: boolean,
  ): Promise<{
    replyText: string;
    durationSeconds: number;
    inputTokens: number;
    conversationId?: string;
    dshSessionId?: string;
    aiStudioInteractionId?: string;
    modifiedFilePaths?: string[];
  }> {
    const replyStartedAt = Date.now();
    const { modelOverride, effortOverride } = this.getEffectiveModelAndEffort();

    if (backend === 'aistudio') {
      const settings = this.config.getSettings();
      const currentModel = modelOverride || settings.aiStudio?.model || 'gemini-4-hydrogen';
      const systemInstruction = this.config.getPersonaPromptFor('aistudio', currentModel);
      const images: AiStudioImageAttachment[] =
        precollectedImages ?? this.collectVisualAttachments(batch);

      const mappedThinking =
        effortOverride === 'none'
          ? 'minimal'
          : effortOverride === 'low' || effortOverride === 'medium' || effortOverride === 'high'
            ? effortOverride
            : effortOverride === 'xhigh' || effortOverride === 'max'
              ? 'high'
              : undefined;

      const res = await this.aiStudio.runPrompt({
        prompt,
        systemInstruction,
        previousInteractionId: this.session.backend === 'aistudio' ? this.session.aiStudioInteractionId : null,
        images,
        enableWebSearch: needWebSearch === true,
        overrideModel: modelOverride,
        overrideThinkingLevel: mappedThinking,
      });
      this.emitUsage('aistudio', {
        ...res.usage,
        durationMs: Math.round((res.durationSeconds || 0) * 1000),
      });
      return {
        replyText: res.response.trim(),
        durationSeconds: res.durationSeconds,
        inputTokens: res.usage.inputTokens,
        aiStudioInteractionId: res.interactionId,
      };
    }

    if (backend === 'dsh') {
      const res = await this.dsh.runPrompt({
        prompt,
        sessionId: this.session.backend === 'dsh' ? this.session.dshSessionId : null,
        overrideModel: modelOverride,
        overrideEffort: effortOverride,
      });
      this.emitUsage('dsh', {
        inputTokens: res.usage.inputTokens ?? 0,
        outputTokens: res.usage.outputTokens ?? 0,
        totalTokens: res.usage.totalTokens ?? 0,
        credits: res.usage.workbuddyCredits ?? 0,
        durationMs: Math.round((res.durationSeconds || 0) * 1000),
      });
      return {
        replyText: res.response.trim(),
        durationSeconds: res.durationSeconds,
        inputTokens: res.usage.inputTokens ?? 0,
        dshSessionId: res.sessionId,
      };
    }

    let res: AgyPromptResult;
    try {
      res = await this.agy.runPrompt({
        prompt,
        chatId: this.chatCfg.chatId,
        sandboxDir,
        conversationId: this.session.backend === 'agy' ? this.session.conversationId : null,
        overrideModel: modelOverride,
        overrideEffort: effortOverride,
        skipPreTurnSanitize,
      });
    } catch (err) {
      if (err instanceof DisallowedToolCallError || err instanceof DisallowedToolsExposedError) {
        this.emitSecurityAlert(
          'disallowed_tool_blocked',
          `宿主已阻断 agy 越权工具暴露或调用: ${err.message}`,
        );
      }
      throw err;
    }
    this.emitUsage('agy', {
      inputTokens: res.usage.input_tokens ?? 0,
      outputTokens: res.usage.output_tokens ?? 0,
      totalTokens: res.usage.total_tokens ?? 0,
      durationMs: Math.round((res.durationSeconds || 0) * 1000),
    });
    if (res.permissionWallNotice) {
      this.emitSecurityAlert(
        'permission_wall',
        `agy 执行过程中触碰权限墙: ${res.permissionWallNotice}`,
        { detail: res.response.slice(0, 240) },
      );
    }
    return {
      replyText: res.response.trim(),
      durationSeconds: res.durationSeconds,
      inputTokens: res.usage.input_tokens ?? 0,
      conversationId: res.conversationId,
      modifiedFilePaths: res.modifiedFilePaths,
    };
  }

  private async sendModifiedSandboxAttachments(
    sandboxDir: string,
    modifiedFiles: OutboundCandidateFile[],
  ): Promise<void> {
    for (const file of modifiedFiles) {
      let tempDir: string | null = null;
      let sendPath = file.absolutePath;
      try {
        // 发送前再次 lstat + 被动白名单 + magic bytes 双重校验 (F-01 / F-02 / F-08)
        const verifiedSrc = assertRegularFileInSandbox(sandboxDir, file.absolutePath);
        const check = validateOutboundAttachment(verifiedSrc, file.displayName);
        if (!check.allowed) {
          this.emitSecurityAlert(
            'active_attachment_blocked',
            `发送前拦截高风险附件 ${file.displayName}: ${check.reason || '未通过安全校验'}`,
            { detail: `mime=${check.detectedMime}` },
          );
          continue;
        }
        sendPath = verifiedSrc;
        if (file.displayName !== path.basename(verifiedSrc)) {
          tempDir = path.join(
            sandboxDir,
            '_outbox',
            `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          );
          fs.mkdirSync(tempDir, { recursive: true });
          sendPath = path.join(tempDir, file.displayName);
          fs.copyFileSync(verifiedSrc, sendPath);
        }

        await this.callHost('send_wx_file', {
          threadId: this.chatCfg.chatId,
          filePath: sendPath,
        });

        this.appendHistory({
          id: `out-file-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          chatId: this.chatCfg.chatId,
          senderId: this.me?.username || 'self',
          senderName: this.me?.nickname || '猫猫',
          direction: 'outgoing',
          text: `[已发送附件: ${file.displayName}]`,
          timestamp: Date.now(),
        });

        this.emitLog('message', `[附件发回] 已将沙箱内修改的附件发回微信: ${file.displayName}`, {
          relativePath: file.relativePath,
          displayName: file.displayName,
          threadId,
        });
      } catch (err) {
        this.emitLog('warn', `[附件发回] 发送附件 ${file.displayName} 失败: ${(err as Error).message}`);
      } finally {
        if (tempDir) {
          try {
            fs.rmSync(tempDir, { recursive: true, force: true });
          } catch {
            // ignore cleanup error
          }
        }
      }
    }
  }

  private async generateAndSendReply(
    batch: PendingBatchItem[],
    options: {
      mode: 'direct' | 'mention' | 'chime_in';
      quoteMessageId?: string;
      needWebSearch?: boolean;
      needImageGen?: boolean;
      decisionMs?: number;
      appendedWhileGenerating?: boolean;
    },
  ): Promise<boolean> {
    const replyStartedAt = Date.now();
    const tTotal = performance.now();
    const incomingMediaMs = Math.round(batch.reduce((acc, b) => acc + (b.incomingMediaMs ?? 0), 0));
    let activeBackend = this.activeBackend;
    const tBatchMedia = performance.now();
    await this.ensureBatchImages(batch);
    const batchMediaMs = Math.round(performance.now() - tBatchMedia);

    let imageGenDirective: {
      status: 'allowed' | 'busy' | 'quota_exceeded';
      used: number;
      limit: number;
      exempt: boolean;
    } | null = null;
    if (options.needImageGen) {
      try {
        const avail = await this.callHost<{
          status: 'allowed' | 'disabled' | 'busy' | 'quota_exceeded';
          used: number;
          limit: number;
          exempt: boolean;
        }>('check_image_gen_status', {
          senderId: batch[batch.length - 1]?.message.senderId || '',
        });
        if (avail && avail.status !== 'disabled') {
          imageGenDirective = {
            status: avail.status,
            used: avail.used,
            limit: avail.limit,
            exempt: avail.exempt,
          };
        }
      } catch (err) {
        this.emitLog('warn', `查询生图配额状态失败: ${(err as Error).message}`);
      }
    }

    let built = await this.buildMainPromptWithImages(
      batch,
      options.mode,
      options.needWebSearch,
      false,
      Boolean(options.appendedWhileGenerating),
      activeBackend,
      imageGenDirective,
    );
    let prompt = built.prompt;
    let totalPromptBuildMs = built.timings.promptBuildMs;
    let totalHistoryMediaMs = built.timings.historyMediaMs;
    let modelRetried = false;
    let modelMs = 0;

    const tSandboxPrep = performance.now();
    const sandboxDir = this.agy.ensureSandboxDir(this.chatCfg.chatId, undefined, {
      skipSanitize: true,
    });
    const sandboxBefore =
      activeBackend === 'agy' ? new Map<string, { mtimeMs: number; size: number }>() : null;
    const cleaned = sanitizeSandboxTree(sandboxDir, {
      removeUnsafe: true,
      chownToSandboxUser: activeBackend === 'agy' && this.agy.isProcessIsolationActive(),
      ...(sandboxBefore
        ? {
            collectSnapshot: sandboxBefore,
            skipSnapshotEntry: shouldSkipSandboxEntry,
          }
        : {}),
    });
    if (cleaned.rejected.length > 0) {
      this.emitSecurityAlert(
        'sandbox_violation',
        `沙箱启动前已清除 ${cleaned.rejected.length} 个非法符号链接/特殊节点`,
        { detail: cleaned.rejected.join(', ') },
      );
    }
    const sandboxPrepMs = Math.round(performance.now() - tSandboxPrep);

    let turnRes: {
      replyText: string;
      durationSeconds: number;
      inputTokens: number;
      conversationId?: string;
      dshSessionId?: string;
      aiStudioInteractionId?: string;
      modifiedFilePaths?: string[];
    };

    try {
      const tModel = performance.now();
      turnRes = await this.runModelTurn(
        activeBackend,
        prompt,
        batch,
        options.needWebSearch,
        built.contextImages,
        sandboxDir,
        true,
      );
      modelMs += Math.round(performance.now() - tModel);
    } catch (err) {
      if (err instanceof QuotaExhaustedError && activeBackend === 'agy') {
        const dshCfg = this.config.getSettings().dshFallback;
        if (dshCfg?.enabled && dshCfg.autoFailoverOnExhausted !== false) {
          modelRetried = true;
          const shiftName = this.getActiveModelLabel('dsh');
          this.emitLog('warn', `agy 执行中途额度耗尽，立即触发转移至 ${shiftName}`);

          const noticeText = `（冒个泡）诶呀，Gemini 猫猫刚才算力耗尽去打盹充电啦~ 现在由「${shiftName}」来替班顶上，马上继续回答刚才的消息！`;
          try {
            await this.callHost('send_wx_text', {
              threadId: this.chatCfg.chatId,
              text: noticeText,
            });
            this.emitLog('message', `[替班通知] ${noticeText}`);
          } catch (sendErr) {
            this.emitLog('warn', `发送替班通知失败: ${(sendErr as Error).message}`);
          }

          this.activeBackend = 'dsh';
          activeBackend = 'dsh';
          await this.handoffToBackend('dsh', false);
          port.postMessage({ type: 'quota_exhausted', chatId: this.chatCfg.chatId });

          built = await this.buildMainPromptWithImages(batch, options.mode, options.needWebSearch, false, false, 'dsh');
          totalPromptBuildMs += built.timings.promptBuildMs;
          totalHistoryMediaMs += built.timings.historyMediaMs;
          prompt = built.prompt;
          const tModelRetry = performance.now();
          turnRes = await this.runModelTurn('dsh', prompt, batch, options.needWebSearch, built.contextImages);
          modelMs += Math.round(performance.now() - tModelRetry);
        } else {
          this.emitLog('error', `agy 额度耗尽且未启用 dshFallback: ${(err as Error).message}`);
          return false;
        }
      } else if (err instanceof ContextLimitError && activeBackend === 'agy' && this.session.conversationId) {
        modelRetried = true;
        const compactionEnabled = this.config.getSettings().context.enableCompaction !== false;
        if (compactionEnabled) {
          this.emitLog('compaction', '检测到上下文超限错误，立即执行压缩并重试');
          await this.performCompactionOrRotation();
        } else {
          this.emitLog('compaction', '检测到上下文超限错误（已禁用上下文压缩），直接总结换新会话并重试');
          await this.rotateSessionWithSixHourSummary();
        }
        built = await this.buildMainPromptWithImages(batch, options.mode, options.needWebSearch, false, false, activeBackend);
        totalPromptBuildMs += built.timings.promptBuildMs;
        totalHistoryMediaMs += built.timings.historyMediaMs;
        prompt = built.prompt;
        const tModelRetry = performance.now();
        turnRes = await this.runModelTurn(activeBackend, prompt, batch, options.needWebSearch, built.contextImages);
        modelMs += Math.round(performance.now() - tModelRetry);
      } else {
        this.emitLog('error', `${activeBackend} 生成回复失败: ${(err as Error).message}`);
        return false;
      }
    }

    let replyText = turnRes.replyText;
    if (!replyText) {
      this.emitLog('warn', `${activeBackend} 返回了空回复，已跳过发送`);
      return false;
    }

    // 仅在宿主允许本轮生图时提取并触发 [gen_image] 任务，其余轮次一律静默剥离防提示词注入
    const imageGenExtracted = extractImageGenToken(replyText);
    replyText = imageGenExtracted.cleanedText;
    const imageGenReq =
      imageGenDirective?.status === 'allowed' ? imageGenExtracted.request : null;
    if (imageGenReq && !replyText) {
      replyText = '好呀，我这就给你画，稍等一下喵～';
    }

    const tLink = performance.now();
    const linkSafe = await sanitizeOutboundGroundingLinks(replyText, this.config.getSettings(), {
      logger: (lvl, summary, detail) => this.emitLog(lvl, summary, detail),
    });
    const linkSafetyMs = Math.round(performance.now() - tLink);
    replyText = linkSafe.text;
    for (const a of linkSafe.blockedAlerts) {
      this.emitSecurityAlert(
        'unsafe_link_blocked',
        `已拦截不安全外链: ${a.url}（${a.reason}）`,
        { detail: `原始跳转: ${a.originalUrl}` },
      );
    }
    const stickerCfg = this.config.getSettings().stickers;
    const allowStickersNow =
      stickerCfg?.enabled !== false && this.chatCfg.stickersEnabled !== false;
    const validStickerIds = allowStickersNow ? this.stickerStore.getEnabledIds() : new Set<string>();
    const extracted = extractStickerTokens(
      replyText,
      validStickerIds,
      stickerCfg?.maxPerReply ?? 1,
    );
    replyText = extracted.cleanedText;
    const stickerIdsToSend = extracted.stickerIds;

    if (!replyText && stickerIdsToSend.length === 0) {
      this.emitLog('warn', `${activeBackend} 外链/表情包清洗后回复为空，已跳过发送`);
      return false;
    }

    this.session.backend = activeBackend;
    if (turnRes.conversationId) this.session.conversationId = turnRes.conversationId;
    if (turnRes.dshSessionId) this.session.dshSessionId = turnRes.dshSessionId;
    if (turnRes.aiStudioInteractionId) this.session.aiStudioInteractionId = turnRes.aiStudioInteractionId;
    this.session.initialized = true;
    this.session.pendingShiftNotice = null;
    this.session.turnCount += 1;
    this.session.charCount += prompt.length + replyText.length;
    if (turnRes.inputTokens > 0) this.session.lastInputTokens = turnRes.inputTokens;
    this.session.totalReplies += 1;
    this.session.lastReplyAt = Date.now();
    this.emitState();

    let voiceSendMs = 0;
    let textSendMs = 0;
    let stickerSendMs = 0;
    let outboundDiffMs = 0;
    let outboundUploadMs = 0;
    let outboundFiles = 0;
    let compactionMs = 0;
    const tSendStart = performance.now();

    try {
      if (replyText) {
        const vrCfg = this.config.getSettings().voiceReply;
        const speechText = sanitizeTextForSpeech(replyText);
        const useVoice = shouldReplyWithVoice(
          batch,
          speechText,
          vrCfg,
          this.chatCfg.voiceReplyEnabled,
        );
        let voiceSent = false;
        if (useVoice) {
          const tVoice = performance.now();
          try {
            const vRes = (await this.callHost('send_wx_voice', {
              threadId: this.chatCfg.chatId,
              text: speechText,
              quoteMessageId: options.quoteMessageId,
            })) as { provider?: string; durationMs?: number; bytes?: number } | null;
            voiceSent = true;
            this.appendHistory({
              id: `out-voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              chatId: this.chatCfg.chatId,
              senderId: this.me?.username || 'self',
              senderName: this.me?.nickname || '猫猫',
              direction: 'outgoing',
              text: `[已发送语音条] ${speechText}`,
              timestamp: Date.now(),
            });
            this.emitLog(
              'message',
              `[语音回复:${vRes?.provider || vrCfg?.provider || 'gemini_live'}] (${vRes?.durationMs ?? 0}ms, ${Math.round((vRes?.bytes ?? 0) / 1024)}KB) ${speechText}`,
            );
          } catch (voiceErr) {
            this.emitLog('warn', `语音合成/发送失败，已自动降级回退文字: ${(voiceErr as Error).message}`);
          } finally {
            voiceSendMs += Math.round(performance.now() - tVoice);
          }
        }

        if (!voiceSent || vrCfg?.sendTranscriptText === true) {
          const tText = performance.now();
          await this.callHost('send_wx_text', {
            threadId: this.chatCfg.chatId,
            text: replyText,
            quoteMessageId: !voiceSent ? options.quoteMessageId : undefined,
          });
          textSendMs += Math.round(performance.now() - tText);

          this.appendHistory({
            id: `out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            chatId: this.chatCfg.chatId,
            senderId: this.me?.username || 'self',
            senderName: this.me?.nickname || '猫猫',
            direction: 'outgoing',
            text: replyText,
            timestamp: Date.now(),
          });
        }
      }

      if (stickerIdsToSend.length > 0) {
        const tStk = performance.now();
        for (let i = 0; i < stickerIdsToSend.length; i++) {
          const sid = stickerIdsToSend[i];
          const meta = this.stickerStore.get(sid);
          try {
            await this.callHost('send_wx_sticker', {
              threadId: this.chatCfg.chatId,
              stickerId: sid,
              quoteMessageId: !replyText && i === 0 ? options.quoteMessageId : undefined,
            });
            this.lastStickerSentAt = Date.now();
            this.appendHistory({
              id: `out-stk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              chatId: this.chatCfg.chatId,
              senderId: this.me?.username || 'self',
              senderName: this.me?.nickname || '猫猫',
              direction: 'outgoing',
              text: `[发送表情包: ${meta?.description || sid}]`,
              timestamp: Date.now(),
            });
            this.emitLog('message', `[发表情包] ${meta?.description || sid} (${sid})`);
          } catch (stkErr) {
            this.emitLog('warn', `发送表情包 ${sid} 失败: ${(stkErr as Error).message}`);
          }
        }
        stickerSendMs += Math.round(performance.now() - tStk);
      }

      const sendMs = Math.round(performance.now() - tSendStart);
      const totalReplyMs = Date.now() - replyStartedAt;
      this.recordSessionReplyDuration(activeBackend, totalReplyMs);
      this.emitState();

      if (imageGenReq) {
        const refPaths: string[] = [];
        if (imageGenReq.useReferenceImages) {
          const seenRefs = new Set<string>();
          const pushRef = (relOrAbs?: string) => {
            if (!relOrAbs || refPaths.length >= 3) return;
            const norm = relOrAbs.trim();
            if (!norm || seenRefs.has(norm)) return;
            seenRefs.add(norm);
            refPaths.push(norm);
          };
          for (const item of batch) {
            if (item.mediaKind === 'image') pushRef(item.mediaRelativePath || item.mediaAbsolutePath);
          }
          for (const item of batch) {
            if (item.quotedMediaKind === 'image') {
              pushRef(item.quotedMediaRelativePath || item.quotedMediaAbsolutePath);
            }
          }
          if (refPaths.length < 3) {
            const recentImgs = this.getRecentHistory(12).filter((r) => r.mediaKind === 'image');
            for (let i = recentImgs.length - 1; i >= 0 && refPaths.length < 3; i--) {
              pushRef(recentImgs[i].mediaRelativePath || recentImgs[i].mediaAbsolutePath);
            }
          }
        }
        const effModel = this.getEffectiveModelAndEffort();
        const igCfg = this.config.getImageGenSettings();
        const fallbackModel =
          igCfg.modelOverride?.trim() ||
          effModel.modelOverride ||
          this.config.getSettings().agy.model;
        const fallbackEffort =
          igCfg.effortOverride ||
          effModel.effortOverride ||
          this.config.getSettings().agy.effort;
        void this.callHost<{
          accepted: boolean;
          reason?: string;
          queued?: boolean;
          used?: number;
          limit?: number;
        }>('submit_image_gen_task', {
          senderId: batch[batch.length - 1]?.message.senderId || '',
          prompt: imageGenReq.prompt,
          aspectRatio: imageGenReq.aspectRatio,
          useReferenceImages: imageGenReq.useReferenceImages,
          referenceImagePaths: refPaths,
          quoteMessageId: options.quoteMessageId || batch[batch.length - 1]?.message.id,
          modelOverride: fallbackModel,
          effortOverride: fallbackEffort,
        })
          .then((res) => {
            if (res?.accepted) {
              this.emitLog(
                'info',
                `[生图任务] 已入队${res.queued ? '（排队等待并发槽）' : ''}，今日配额 ${res.used ?? 0}/${res.limit || '无限'}`,
              );
            } else {
              this.emitLog('warn', `[生图任务] 未接受 (${res?.reason || 'unknown'})`);
            }
          })
          .catch((err) => {
            this.emitLog('warn', `[生图任务] 提交失败: ${(err as Error).message}`);
          });
      }

      this.emitLog('message', `猫猫回复 (${activeBackend}): ${replyText}`, {
        backend: activeBackend,
        mode: options.mode,
        quoted: Boolean(options.quoteMessageId),
        durationSec: Number((totalReplyMs / 1000).toFixed(2)),
        modelDurationSec: Number(turnRes.durationSeconds.toFixed(2)),
        inputTokens: turnRes.inputTokens || null,
        threadId,
      });

      if (sandboxBefore) {
        const tDiff = performance.now();
        const diff = diffModifiedSandboxFiles(
          sandboxDir,
          sandboxBefore,
          batch,
          turnRes.modifiedFilePaths,
        );
        outboundDiffMs = Math.round(performance.now() - tDiff);
        for (const b of diff.blocked) {
          this.emitSecurityAlert(
            'active_attachment_blocked',
            `已拦截高风险自动回传附件 ${b.displayName}: ${b.reason}`,
            { detail: `rel=${b.relativePath}, mime=${b.detectedMime}` },
          );
        }
        outboundFiles = diff.allowed.length;
        if (diff.allowed.length > 0) {
          const tUpload = performance.now();
          await this.sendModifiedSandboxAttachments(sandboxDir, diff.allowed);
          outboundUploadMs = Math.round(performance.now() - tUpload);
        }
      }

      const ctx = this.config.getSettings().context;
      if (
        ctx.enableCompaction !== false &&
        (this.session.turnCount >= ctx.maxTurnsBeforeCompact ||
          this.session.charCount >= ctx.maxCharsBeforeCompact)
      ) {
        this.emitLog(
          'compaction',
          `触发上下文阈值 (轮次 ${this.session.turnCount}/${ctx.maxTurnsBeforeCompact}, 字符 ${this.session.charCount}/${ctx.maxCharsBeforeCompact})`,
        );
        const tComp = performance.now();
        await this.performCompactionOrRotation();
        compactionMs = Math.round(performance.now() - tComp);
      }

      const stageTimings: ReplyStageTimings = {
        backend: activeBackend,
        mode: options.mode,
        isFirstTurn: built.isFirstTurn,
        modelRetried: modelRetried || undefined,
        totalMs: Math.round(performance.now() - tTotal),
        decisionMs: options.decisionMs,
        incomingMediaMs,
        batchMediaMs,
        historyMediaMs: totalHistoryMediaMs,
        promptBuildMs: totalPromptBuildMs,
        sandboxPrepMs,
        modelMs,
        linkSafetyMs,
        sendMs,
        voiceSendMs,
        textSendMs,
        stickerSendMs,
        outboundDiffMs,
        outboundUploadMs,
        outboundFiles,
        compactionMs,
        memory: built.timings.memory,
      };
      this.emitLog('info', formatStageTimingSummary(stageTimings), stageTimings);
    } catch (err) {
      this.emitLog('error', `发送微信消息失败: ${(err as Error).message}`);
      return false;
    }

    this.emitState();
    return true;
  }

  private async performCompactionOrRotation(): Promise<void> {
    const ctx = this.config.getSettings().context;
    if (this.session.backend === 'dsh' || this.session.backend === 'aistudio') {
      await this.rotateSessionWithSixHourSummary();
      return;
    }
    if (!this.session.conversationId) return;

    try {
      await this.agy.compactConversation(this.session.conversationId, this.chatCfg.chatId);
      this.session.compactionCount += 1;
      this.session.turnCount = 0;
      this.session.charCount = 0;
      this.emitLog(
        'compaction',
        `会话压缩成功 (${this.session.compactionCount}/${ctx.maxCompactionsBeforeReset})`,
      );
    } catch (err) {
      this.session.compactionCount += 1;
      this.session.turnCount = 0;
      this.session.charCount = 0;
      this.emitLog(
        'warn',
        `agy conversations compact 执行告警 (${(err as Error).message})，已记为第 ${this.session.compactionCount}/${ctx.maxCompactionsBeforeReset} 次压缩`,
      );
    }

    if (this.session.compactionCount >= ctx.maxCompactionsBeforeReset) {
      await this.rotateSessionWithSixHourSummary();
    } else if (this.activeBackend === 'agy') {
      void this.warmupAgyHotSession();
    }
    this.emitState();
  }

  private async buildSixHourSummary(hours: number, preferBackend: BackendKind): Promise<string> {
    const records = this.getHistoryWithinHours(hours);
    if (records.length === 0) return `（过去 ${hours} 小时内暂无显著对话记录）`;

    const summaryMax = Math.max(10, Number(this.config.getSettings().context.summaryMaxMessages ?? 150));
    const transcript = records
      .slice(-summaryMax)
      .map((r) => {
        const t = new Date(r.timestamp).toLocaleTimeString('zh-CN', { hour12: false });
        const who = r.direction === 'outgoing' ? '我(猫猫)' : r.senderName;
        return `[${t}] ${who}: ${r.text}`;
      })
      .join('\n');

    const summaryPrompt = [
      `请将以下「${this.chatCfg.name}」过去 ${hours} 小时内的微信聊天记录，精炼总结为一段供新会话继承的记忆备忘（300~500 字以内）：`,
      '- 概括主要聊过的话题与关键事实',
      '- 记录重要的人名/昵称、梗、约定或未完待续的事情',
      '- 保持客观简洁，直接输出总结正文。',
      '',
      '【聊天记录】',
      transcript,
    ].join('\n');

    try {
      if (preferBackend === 'aistudio' && this.aiStudio.isReady()) {
        const res = await this.aiStudio.runPrompt({ prompt: summaryPrompt, timeoutSeconds: 60 });
        this.emitUsage('aistudio', {
        ...res.usage,
        durationMs: Math.round((res.durationSeconds || 0) * 1000),
      });
        if (res.response.trim()) return res.response.trim();
      } else if (preferBackend === 'dsh') {
        const res = await this.dsh.runPrompt({ prompt: summaryPrompt, sessionId: null, timeoutSeconds: 60 });
        this.emitUsage('dsh', {
          inputTokens: res.usage.inputTokens ?? 0,
          outputTokens: res.usage.outputTokens ?? 0,
          totalTokens: res.usage.totalTokens ?? 0,
          credits: res.usage.workbuddyCredits ?? 0,
        });
        if (res.response.trim()) return res.response.trim();
      } else {
        const res = await this.agy.runPrompt({
          prompt: summaryPrompt,
          chatId: this.chatCfg.chatId,
          conversationId: null,
          timeoutSeconds: 60,
          ephemeral: true,
        });
        this.emitUsage('agy', {
          inputTokens: res.usage.input_tokens ?? 0,
          outputTokens: res.usage.output_tokens ?? 0,
          totalTokens: res.usage.total_tokens ?? 0,
        });
        if (res.response.trim()) return res.response.trim();
      }
    } catch (err) {
      this.emitLog('warn', `生成 ${hours} 小时总结失败，使用本地摘要兜底: ${(err as Error).message}`);
    }

    return records
      .slice(-20)
      .map((r) => `${r.direction === 'outgoing' ? '猫猫' : r.senderName}: ${r.text}`)
      .join('\n');
  }

  private async rotateSessionWithSixHourSummary(): Promise<void> {
    const hours = this.config.getSettings().context.summaryLookbackHours || 6;
    const summary = await this.buildSixHourSummary(hours, this.activeBackend);

    this.agy.closeHotSession();
    this.session.backend = this.activeBackend;
    this.session.conversationId = null;
    this.session.dshSessionId = null;
    this.session.aiStudioInteractionId = null;
    this.session.initialized = false;
    this.session.compactionCount = 0;
    this.session.turnCount = 0;
    this.session.charCount = 0;
    this.session.lastInputTokens = 0;
    this.session.lastSummary = summary;
    this.session.lastSummaryAt = Date.now();
    this.emitLog('compaction', `已切换新会话 (${this.activeBackend}) 并注入近 ${hours} 小时总结`);
    this.emitState();
    if (this.activeBackend === 'agy') {
      void this.warmupAgyHotSession();
    }
  }

  async handoffToBackend(target: BackendKind, setPendingShiftNotice: boolean): Promise<void> {
    const hours = this.config.getSettings().context.summaryLookbackHours || 6;
    const summary = await this.buildSixHourSummary(hours, target);

    this.agy.closeHotSession();
    this.activeBackend = target;
    this.session.backend = target;
    this.session.conversationId = null;
    this.session.dshSessionId = null;
    this.session.aiStudioInteractionId = null;
    this.session.initialized = false;
    this.session.turnCount = 0;
    this.session.charCount = 0;
    this.session.compactionCount = 0;
    this.session.lastInputTokens = 0;
    this.session.lastSummary = summary;
    this.session.lastSummaryAt = Date.now();
    this.session.pendingShiftNotice = setPendingShiftNotice ? this.getActiveModelLabel(target) : null;
    this.emitState();
    this.emitLog('compaction', `会话已压缩并迁移至 ${target} (${this.getActiveModelLabel(target)})`);
    if (target === 'agy') {
      void this.warmupAgyHotSession();
    }
  }

  // --- 工作台私聊检测、批准自动补跑与窗口期执行 ---

  private async evaluateDirectBatchAndWorkbench(
    batch: PendingBatchItem[],
    opts: { notifyMemoryIfNoWorkbench: boolean },
  ): Promise<{
    handledByWorkbench: boolean;
    workbenchGrant: {
      id: string;
      model: string;
      effort: string;
      allowNetwork: boolean;
      maxTurns: number;
      usedTurns: number;
    } | null;
    needWebSearch?: boolean;
    needImageGen?: boolean;
    decisionMs?: number;
  }> {
    if (this.chatCfg.type !== 'direct' || batch.length === 0) {
      return { handledByWorkbench: false, workbenchGrant: null };
    }

    // 1. 已有生效工作台授权窗口时直接走工作台，跳过 Decision
    const activeGrant = await this.getActiveWorkbenchGrant();
    if (activeGrant) {
      return { handledByWorkbench: true, workbenchGrant: activeGrant };
    }

    // 2. 收集本批附件信息；若工作台功能开启则与联网判定合并到同一次 gemini-decision 请求
    const wbCfg = this.config.getWorkbenchSettings();
    const shouldCheckWorkbench = wbCfg.enabled && this.chatCfg.workbenchEnabled !== false;
    const attachmentNames: string[] = [];
    let hasOfficeAttachment = false;
    if (shouldCheckWorkbench) {
      for (const item of batch) {
        if (item.mediaFilename) {
          attachmentNames.push(item.mediaFilename);
          if (isOfficeAttachmentName(item.mediaFilename)) hasOfficeAttachment = true;
        }
        if (item.quotedMediaFilename) {
          attachmentNames.push(item.quotedMediaFilename);
          if (isOfficeAttachmentName(item.quotedMediaFilename)) hasOfficeAttachment = true;
        }
      }
    }
    const dedupedAttachmentNames = Array.from(new Set(attachmentNames));

    const evalRes = await this.evaluateTurnDecisions(
      batch,
      false,
      'normal',
      false,
      shouldCheckWorkbench
        ? {
            attachmentNames: dedupedAttachmentNames,
            hasOfficeAttachment,
          }
        : undefined,
      this.config.getImageGenSettings().enabled && this.chatCfg.imageGenEnabled !== false,
    );

    // 3. 命中工作台需求时回传宿主（统一执行免审直通 / 待审入队 / 通知私聊用户等待）
    if (shouldCheckWorkbench && evalRes.needWorkbench) {
      const latest = batch[batch.length - 1]!;
      const latestText = batch.map((b) => b.formattedText).filter(Boolean).join('\n').trim();
      const summaryRaw =
        latestText ||
        (dedupedAttachmentNames.length > 0
          ? `发送附件：${dedupedAttachmentNames.join('、')}`
          : '请求工作台处理文档或写稿');
      const triggerSummary = summaryRaw.length > 180 ? `${summaryRaw.slice(0, 180)}…` : summaryRaw;

      const myNick = this.me?.nickname || '哈基米猫猫';
      const recentMessages = this.getRecentHistory(8).map((r) => {
        const who = r.direction === 'outgoing' ? `我(${myNick})` : r.senderName;
        const d = new Date(r.timestamp);
        const hms = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
        const fileNote = r.mediaFilename ? ` [附件:${r.mediaFilename}]` : '';
        return `[${hms}] ${who}: ${r.text}${fileNote}`;
      });
      if (latestText && !recentMessages.some((l) => l.includes(latestText.slice(0, 32)))) {
        recentMessages.push(
          `[最新] ${latest.senderName}: ${latestText}${dedupedAttachmentNames.length > 0 ? ` [附件:${dedupedAttachmentNames.join(', ')}]` : ''}`,
        );
      }

      try {
        const reportRes = await this.callHost<{
          needWorkbench: boolean;
          autoApproved?: boolean;
          grant?: {
            id: string;
            model: string;
            effort: string;
            allowNetwork: boolean;
            maxTurns: number;
            usedTurns: number;
          } | null;
          activeGrant?: {
            id: string;
            model: string;
            effort: string;
            allowNetwork: boolean;
            maxTurns: number;
            usedTurns: number;
          } | null;
        }>('report_workbench_detection', {
          senderId: latest.message.senderId,
          senderName: latest.senderName,
          triggerSummary,
          recentMessages: recentMessages.slice(-8),
          attachmentNames: dedupedAttachmentNames,
          hasOfficeAttachment,
          decisionProb: evalRes.workbenchProb ?? 0,
          networkRecommended: Boolean(evalRes.workbenchNeedNetwork),
          networkProb: evalRes.workbenchNetworkProb ?? 0,
        });
        const wbGrant =
          reportRes?.activeGrant || (reportRes?.autoApproved ? reportRes?.grant : null) || null;
        if (wbGrant) {
          return { handledByWorkbench: true, workbenchGrant: wbGrant };
        }
        if (reportRes?.needWorkbench) {
          this.emitLog('decision', '[工作台门控] 已识别到工作台需求并通知用户等待审批，本轮聊天线程不回复');
          return { handledByWorkbench: true, workbenchGrant: null };
        }
      } catch (err) {
        this.emitLog('warn', `[工作台门控] 上报工作台识别结果失败: ${(err as Error).message}`);
      }
    }

    if (opts.notifyMemoryIfNoWorkbench && this.isMemoryEnabled()) {
      port.postMessage({
        type: 'memory_notify_direct_activity',
        chatId: this.chatCfg.chatId,
        messageIds: batch.map((b) => b.message.id).filter(Boolean),
      });
    }

    return {
      handledByWorkbench: false,
      workbenchGrant: null,
      needWebSearch: evalRes.needWebSearch,
      needImageGen: evalRes.needImageGen,
      decisionMs: evalRes.decisionMs,
    };
  }

  private async getActiveWorkbenchGrant(): Promise<{
    id: string;
    model: string;
    effort: string;
    allowNetwork: boolean;
    maxTurns: number;
    usedTurns: number;
  } | null> {
    if (this.chatCfg.type !== 'direct') return null;
    try {
      const grant = await this.callHost<{
        id: string;
        model: string;
        effort: string;
        allowNetwork: boolean;
        maxTurns: number;
        usedTurns: number;
      } | null>('get_workbench_grant', {});
      return grant || null;
    } catch {
      return null;
    }
  }

  private async runWorkbenchBatchInDirectChat(
    batch: PendingBatchItem[] | null,
    grant: {
      id: string;
      model: string;
      effort: string;
      allowNetwork: boolean;
      maxTurns: number;
      usedTurns: number;
    },
    opts: { isAutoRerun: boolean },
  ): Promise<void> {
    const myNick = this.me?.nickname || '哈基米猫猫';
    const recentHistory = this.getRecentHistory(14);

    // 收集本次批次及近期未处理的文件/图片附件
    const attachments: Array<{ absolutePath: string; filename?: string }> = [];
    const seenPaths = new Set<string>();
    const addAtt = (abs?: string, filename?: string) => {
      if (!abs || seenPaths.has(abs) || !fs.existsSync(abs)) return;
      seenPaths.add(abs);
      attachments.push({ absolutePath: abs, filename });
    };

    if (batch && batch.length > 0) {
      for (const item of batch) {
        addAtt(item.mediaAbsolutePath, item.mediaFilename);
        addAtt(item.quotedMediaAbsolutePath, item.quotedMediaFilename);
      }
    }
    for (const r of recentHistory.slice(-10)) {
      if (r.direction === 'incoming' && r.mediaAbsolutePath) {
        addAtt(r.mediaAbsolutePath, r.mediaFilename);
      }
    }

    const historyLines = recentHistory.map((r) => {
      const who = r.direction === 'outgoing' ? `我(${myNick})` : r.senderName;
      const att = r.mediaFilename ? ` [附件:${r.mediaFilename}]` : '';
      return `[${new Date(r.timestamp).toLocaleTimeString('zh-CN', { hour12: false })}] ${who}: ${r.text}${att}`;
    });

    const latestUserLines =
      batch && batch.length > 0
        ? batch.map((b) => `${b.senderName}: ${b.formattedText}${b.mediaFilename ? ` [附件:${b.mediaFilename}]` : ''}`)
        : [];

    const taskPrompt = [
      opts.isAutoRerun
        ? '管理员刚刚批准了本次工作台任务，请结合以下截至批准时刻的最新私聊记录与附件，直接为用户完成他们的文档/排版/写稿需求：'
        : '用户在当前工作台临时授权窗口内发来新消息，请结合工作区已有文件与上下文继续完成修改/处理：',
      '',
      '--- 近期私聊上下文 ---',
      ...historyLines,
      ...(latestUserLines.length > 0 ? ['', '--- 本轮最新消息 ---', ...latestUserLines] : []),
    ].join('\n');

    // Q13：批准开干时向私聊发一句自然开场提示
    const startNotice = opts.isAutoRerun
      ? `咕噜噜~ 管理员放行啦！本猫猫已经在独立沙箱里唤出 ${grant.model} (${grant.effort}) 哒哒哒开干咯，稍微等我一下下喵~`
      : `收到收到！本猫猫已经在工作台沙箱里用 ${grant.model} / ${grant.effort} 继续帮你挠键盘啦，乖乖等一下捏~`;
    try {
      await this.callHost('send_wx_text', {
        threadId: this.chatCfg.chatId,
        text: startNotice,
      });
    } catch {
      // ignore start notice failure
    }

    this.emitLog(
      'info',
      `[工作台] 开始执行私聊任务 (${grant.model}/${grant.effort}, 外网=${grant.allowNetwork ? '开' : '关'}, 附件=${attachments.length})`,
    );

    const res = await this.callHost<{
      ok: boolean;
      response: string;
      deliverables: Array<{ displayName: string; relativePath: string }>;
      blockedFiles: Array<{ displayName: string; reason: string }>;
      model: string;
      effort: string;
      remainingTurns: number;
      durationSeconds: number;
      error?: string;
      chargeTurn: boolean;
    }>('execute_workbench_turn', {
      prompt: taskPrompt,
      attachments,
    });

    if (!res.ok) {
      // R-09: 不将内部宿主路径、stderr 或 MCP 桥接细节直接回传微信用户
      const failText = '呜哇……工作台刚才打了个喷嚏闹脾气啦，快让管理员去后台修猫窝啦~';
      try {
        await this.callHost('send_wx_text', {
          threadId: this.chatCfg.chatId,
          text: failText,
        });
      } catch {
        // ignore
      }
      this.appendHistory({
        id: `wb-err-${Date.now()}`,
        chatId: this.chatCfg.chatId,
        senderId: this.me?.username || 'self',
        senderName: myNick,
        direction: 'outgoing',
        text: failText,
        timestamp: Date.now(),
      });
      return;
    }

    const replyText = res.response.trim() || '文件已经帮你处理好啦，请查收附件喵~';
    const deliverableList =
      res.deliverables.length > 0
        ? `\n\n[已自动回传附件：${res.deliverables.map((d) => d.displayName).join('、')}]`
        : '';
    const blockedHint =
      res.blockedFiles.length > 0
        ? `\n（另有 ${res.blockedFiles.length} 个不满足安全出站白名单的文件未自动发送）`
        : '';

    try {
      await this.callHost('send_wx_text', {
        threadId: this.chatCfg.chatId,
        text: `${replyText}${blockedHint}`,
      });
    } catch (err) {
      this.emitLog('warn', `[工作台] 发送结果文本失败: ${(err as Error).message}`);
    }

    // Q12：将独立工作台结果与交付文件精炼摘要同步回主私聊历史与主会话上下文
    const syncText = `${replyText}${deliverableList}`;
    this.appendHistory({
      id: `wb-out-${Date.now()}`,
      chatId: this.chatCfg.chatId,
      senderId: this.me?.username || 'self',
      senderName: myNick,
      direction: 'outgoing',
      text: syncText,
      timestamp: Date.now(),
    });
    this.fastReplySyncNotes.push(
      `[工作台(${res.model}/${res.effort})已完成处理] ${replyText.slice(0, 260)}${deliverableList}`,
    );
    if (this.fastReplySyncNotes.length > 6) this.fastReplySyncNotes.shift();

    this.session.totalReplies += 1;
    this.session.lastReplyAt = Date.now();
    this.emitState();
  }

  // --- 主线程控制指令 ---

  async handleCommand(msg: Record<string, unknown>): Promise<void> {
    const type = String(msg.type || '');
    const cmdId = typeof msg.cmdId === 'string' ? msg.cmdId : undefined;

    const reply = (ok: boolean, result?: unknown, error?: string) => {
      if (cmdId) port.postMessage({ type: 'cmd_reply', cmdId, ok, result, error });
    };

    try {
      switch (type) {
        case 'host_rpc_reply':
          this.handleHostRpcReply(
            String(msg.reqId),
            Boolean(msg.ok),
            msg.result,
            msg.error ? String(msg.error) : undefined,
          );
          break;
        case 'incoming_message':
          await this.onIncomingMessage(msg.payload as IncomingPayload);
          break;
        case 'set_running':
          this.running = Boolean(msg.running);
          if (!this.running) {
            this.clearDebounce();
            this.periodicBuffer = [];
            this.queuedDirectBatch = [];
            this.stopPeriodicTimer();
            this.clearActiveWindowTimer();
          } else {
            if (this.session.activeUntil) {
              this.scheduleActiveWindowExpiry();
            }
            if (!this.isInActiveWindow()) {
              this.startPeriodicTimer();
            }
          }
          break;
        case 'update_me':
          this.me = (msg.me as WxMe | null) ?? null;
          break;
        case 'reload_history':
          this.historyCache = null;
          break;
        case 'reload_config':
          this.config.reload();
          this.decisionWorker?.postMessage({ type: 'reload_config' });
          if (msg.chatCfg) {
            this.chatCfg = msg.chatCfg as WatchChatConfig;
            this.session.chatName = this.chatCfg.name || this.chatCfg.chatId;
            this.session.type = this.chatCfg.type;
          }
          this.startPeriodicTimer();
          this.startIdleCheckTimer();
          if (this.activeBackend === 'agy' && this.chatCfg.enabled) {
            void this.warmupAgyHotSession();
          } else {
            this.agy.closeHotSession();
          }
          this.emitState();
          break;
        case 'switch_backend': {
          const target = msg.backend as BackendKind;
          const setNotice = msg.setPendingShiftNotice !== false;
          await this.enqueueTask(async () => {
            await this.handoffToBackend(target, setNotice);
          });
          reply(true, this.session);
          break;
        }
        case 'manual_compact':
          if (this.config.getSettings().context.enableCompaction === false) {
            throw new Error('当前已在设置中禁用上下文压缩，如需重置请使用「总结换新」');
          }
          if (!this.session.conversationId && !this.session.dshSessionId && !this.session.aiStudioInteractionId) {
            throw new Error('该会话尚未建立对话，无需压缩');
          }
          await this.enqueueTask(async () => {
            await this.performCompactionOrRotation();
          });
          reply(true, this.session);
          break;
        case 'manual_rotate':
          await this.enqueueTask(async () => {
            await this.rotateSessionWithSixHourSummary();
          });
          reply(true, this.session);
          break;
        case 'run_workbench_approved': {
          const grant = msg.grant as {
            id: string;
            model: string;
            effort: string;
            allowNetwork: boolean;
            maxTurns: number;
            usedTurns: number;
          };
          void this.enqueueTask(async () => {
            await this.runWorkbenchBatchInDirectChat(null, grant, { isAutoRerun: true });
          });
          reply(true, { scheduled: true });
          break;
        }
        case 'record_manual_outgoing':
          this.appendHistory({
            id: `manual-${Date.now()}`,
            chatId: this.chatCfg.chatId,
            senderId: this.me?.username || 'self',
            senderName: this.me?.nickname || '猫猫',
            direction: 'outgoing',
            text: String(msg.text || ''),
            timestamp: Date.now(),
          });
          break;
        case 'shutdown':
          this.running = false;
          this.clearDebounce();
          this.periodicBuffer = [];
          this.queuedChimeIn = null;
          this.queuedDirectBatch = [];
          this.queuedDirectScheduled = false;
          this.stopPeriodicTimer();
          this.clearActiveWindowTimer();
          if (this.idleCheckTimer) clearInterval(this.idleCheckTimer);
          this.agy.closeHotSession();
          try {
            this.decisionWorker?.postMessage({ type: 'shutdown' });
          } catch {
            // ignore
          }
          process.exit(0);
      }
    } catch (err) {
      reply(false, undefined, (err as Error).message);
    }
  }
}

const runner = new ChatWorkerRunner();
port.on('message', (msg: Record<string, unknown>) => {
  void runner.handleCommand(msg);
});
