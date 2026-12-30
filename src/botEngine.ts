import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { AgyFastReplyPool, DisallowedToolCallError, type AgyClient } from './agyClient.js';
import type { AiStudioClient } from './aiStudioClient.js';
import {
  cleanExpiredSandboxCache,
  cleanOrphanedImageGenSandboxes,
  msUntilNextLocalTime,
  type CacheCleanupResult,
} from './cacheCleaner.js';
import type { ConfigManager } from './config.js';
import type { GeminiDecisionClient } from './decisionClient.js';
import type { DshClient } from './dshClient.js';
import type { GeminiLiveClient } from './geminiLiveClient.js';
import { IdentityStore } from './identityStore.js';
import { ImageGenCoordinator } from './imageGenClient.js';
import { sanitizeOutboundGroundingLinks } from './linkSafety.js';
import type { BotLogger } from './logger.js';
import { DiaryMemoryStore, isConfiguredAdmin } from './memoryStore.js';
import { MetricsStore, type MetricsRange, type MetricsTimeSeriesResult } from './metricsStore.js';
import {
  UsageMonitorClient,
  buildConversationChatMap,
  type ConversationChatMap,
} from './usageMonitorClient.js';
import { StickerStore } from './stickerStore.js';
import { VoiceTtsClient } from './voiceTtsClient.js';
import { isEmptyMentionMessage, isMentioningSelf } from './mentionUtils.js';
import {
  assertPathInsideRoot,
  assertRegularFileInSandbox,
  ensureIsolatedSandboxDir,
  sanitizeSandboxTree,
  validateOutboundAttachment,
} from './securityUtils.js';
import type { StateStore } from './stateStore.js';
import type {
  AccountUsageSnapshot,
  BackendKind,
  BotSnapshot,
  ChatSessionState,
  EffortLevel,
  HistoryRecord,
  LogLevel,
  SecurityAlert,
  SecurityAlertKind,
  UsageMonitorReport,
  UsageMonitorTestResult,
  WatchChatConfig,
  WorkbenchApprovalRequest,
  WorkbenchGrant,
  WxMe,
  WxMessage,
} from './types.js';
import {
  WorkbenchManager,
  diffWorkbenchDeliverables,
  snapshotWorkbenchWorkspace,
} from './workbenchManager.js';
import { WxClient, type IncomingWxEvent } from './wxClient.js';
import { WxUpdateChecker } from './wxUpdateChecker.js';

function parseHmMinutes(hhmm: string, fallbackMinutes: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec((hhmm || '').trim());
  if (!m) return fallbackMinutes;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMinutes;
  return h * 60 + min;
}

interface WorkerHandle {
  chatId: string;
  worker: Worker;
  pendingCmds: Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void }>;
}

export class BotEngine extends EventEmitter {
  private readonly config: ConfigManager;
  private readonly logger: BotLogger;
  private readonly wx: WxClient;
  private readonly agy: AgyClient;
  private readonly aiStudio: AiStudioClient;
  private readonly decision: GeminiDecisionClient;
  private readonly geminiLive?: GeminiLiveClient;
  private readonly store: StateStore;
  private readonly metrics: MetricsStore;
  private readonly usageMonitor: UsageMonitorClient;
  private readonly stickers: StickerStore;
  private readonly voiceTts: VoiceTtsClient;
  private readonly fastReplyPool: AgyFastReplyPool;
  private readonly memoryStore: DiaryMemoryStore;
  private readonly identityStore: IdentityStore;
  private readonly imageGen: ImageGenCoordinator;
  private readonly workbench: WorkbenchManager;
  private readonly wxUpdateChecker: WxUpdateChecker;

  private running = false;
  private wxConnected = false;
  private me: WxMe | null = null;
  private readonly startedAt = Date.now();
  private accountUsage: AccountUsageSnapshot = {
    fetchedAt: null,
    error: null,
    groups: [],
    geminiExhausted: false,
  };
  private usagePollTimer: NodeJS.Timeout | null = null;
  private cacheCleanupTimer: NodeJS.Timeout | null = null;

  private resolvedChats = new Map<string, WatchChatConfig>();
  private workers = new Map<string, WorkerHandle>();
  private memoryWorker: Worker | null = null;
  private memoryThreadId: number | null = null;
  private processedIds = new Set<string>();
  private pendingMessageTasks = new Map<string, Promise<void>>();
  private securityAlerts: SecurityAlert[] = [];
  private cmdSeq = 0;
  private alertSeq = 0;
  private wbCheckSeq = 0;
  private dreamReqSeq = 0;
  private pendingWbChecks = new Map<
    string,
    {
      resolve: (val: { needWorkbench: boolean; payload?: Record<string, unknown> }) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private pendingDreamChecks = new Map<
    string,
    {
      resolve: (val: import('./types.js').DreamingRunSummary) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(
    config: ConfigManager,
    logger: BotLogger,
    wx: WxClient,
    agy: AgyClient,
    _dsh: DshClient,
    aiStudio: AiStudioClient,
    decision: GeminiDecisionClient,
    store: StateStore,
    geminiLive?: GeminiLiveClient,
  ) {
    super();
    this.config = config;
    this.logger = logger;
    this.wx = wx;
    this.agy = agy;
    this.aiStudio = aiStudio;
    this.decision = decision;
    this.store = store;
    this.metrics = new MetricsStore(config.rootDir);
    this.usageMonitor = new UsageMonitorClient(config);
    this.stickers = new StickerStore(config.rootDir);
    this.geminiLive = geminiLive;
    this.voiceTts = new VoiceTtsClient(config, geminiLive);
    this.fastReplyPool = new AgyFastReplyPool(agy, config, logger, () => this.emitState());
    this.memoryStore = new DiaryMemoryStore(config.rootDir);
    this.identityStore = new IdentityStore(config.rootDir);
    this.imageGen = new ImageGenCoordinator({
      config,
      store,
      agy,
      wx,
      logger,
      getMe: () => this.me,
      emitState: () => this.emitState(),
      emitSecurityAlert: (kind, message, extra) => {
        this.recordSecurityAlert(kind, message, extra);
      },
      onGeneratedImageHistory: (chatId, record) => {
        this.store.appendHistory(record);
        const workerHandle = this.workers.get(chatId);
        if (workerHandle) {
          workerHandle.worker.postMessage({ type: 'reload_history' });
        }
      },
    });
    this.workbench = new WorkbenchManager(config.rootDir, config, logger);
    this.wxUpdateChecker = new WxUpdateChecker(config, logger, () => this.emitState());
    // 正常的工作台授权申请和到期续期提醒仅通过工作台专属横幅与面板展示，不污染安全告警栏；
    // 仅在检测到提示词注入/越权调用终端工具/沙箱符号链接违例/高危附件时才记入安全告警。
    this.workbench.on('change', () => {
      this.emitState();
    });
    this.workbench.on('security_violation', (evt: { chatId?: string; chatName?: string; message?: string }) => {
      this.recordSecurityAlert(
        'sandbox_violation',
        evt?.message || '[工作台安全拦截] 检测到未授权的沙箱通道访问',
        { chatId: evt?.chatId, chatName: evt?.chatName },
      );
    });
  }

  getWorkbenchManager(): WorkbenchManager {
    return this.workbench;
  }

  async runMemoryDreaming(scope?: string): Promise<import('./types.js').DreamingRunSummary> {
    if (!this.memoryWorker) {
      this.spawnMemoryWorker();
    }
    if (!this.memoryWorker) {
      throw new Error('记忆工作线程未就绪');
    }
    const reqId = `drm_${Date.now()}_${++this.dreamReqSeq}`;
    return await new Promise<import('./types.js').DreamingRunSummary>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDreamChecks.delete(reqId);
        reject(new Error('Dreaming 执行超时 (180s)'));
      }, 180_000);
      this.pendingDreamChecks.set(reqId, { resolve, reject, timer });
      this.memoryWorker!.postMessage({
        type: 'run_dreaming_now',
        reqId,
        ...(scope ? { scope } : {}),
      });
    });
  }

  getMemoryStore(): DiaryMemoryStore {
    return this.memoryStore;
  }

  recordSecurityAlert(
    kind: SecurityAlertKind,
    message: string,
    extra?: { chatId?: string; chatName?: string; senderName?: string; detail?: string },
  ): SecurityAlert {
    const entry: SecurityAlert = {
      id: `alert-${Date.now()}-${++this.alertSeq}`,
      timestamp: Date.now(),
      kind,
      chatId: extra?.chatId,
      chatName: extra?.chatName,
      senderName: extra?.senderName,
      message,
      detail: extra?.detail,
    };
    this.securityAlerts.unshift(entry);
    if (this.securityAlerts.length > 50) this.securityAlerts.length = 50;
    this.emitState();
    return entry;
  }

  async initialize(): Promise<void> {
    if (this.config.getSettings().bot.autoStart) {
      await this.start();
    } else {
      await this.refreshWxIdentityAndChats();
    }
    void this.refreshAccountUsage();
    this.startUsagePoller();
    this.startCacheCleanupScheduler();
    this.wxUpdateChecker.start();
  }

  getWxUpdateStatus(): import('./types.js').WxUpdateStatus {
    return this.wxUpdateChecker.getStatus();
  }

  async checkWxUpdateNow(): Promise<import('./types.js').WxUpdateStatus> {
    return this.wxUpdateChecker.checkNow();
  }

  private startCacheCleanupScheduler(fromDate = new Date()): void {
    if (this.cacheCleanupTimer) {
      clearTimeout(this.cacheCleanupTimer);
      this.cacheCleanupTimer = null;
    }
    this.wxUpdateChecker.stop();
    const waitMs = msUntilNextLocalTime(0, 20, fromDate);
    this.cacheCleanupTimer = setTimeout(() => {
      this.cacheCleanupTimer = null;
      try {
        const res = this.runCacheCleanupNow();
        const mb = (res.freedBytes / (1024 * 1024)).toFixed(2);
        this.logger.info(
          `[定时缓存清理 00:20] 已清理 ${res.deletedFiles} 个过期文件、${res.deletedDirs} 个空目录（释放 ${mb} MB）`,
        );
      } catch (err) {
        this.logger.warn(`[定时缓存清理 00:20] 清理异常: ${(err as Error).message}`);
      }
      this.startCacheCleanupScheduler(new Date(Date.now() + 2000));
    }, waitMs);
  }

  runCacheCleanupNow(): CacheCleanupResult & { retentionDays: number; sandboxDir: string } {
    const settings = this.config.getSettings();
    const legacySandboxDir = this.config.resolvePath(settings.agy.sandboxDir || '.agy-sandbox');
    const isolatedRoots = [
      path.join(this.config.rootDir, 'sandboxes', 'chat'),
      path.join(this.config.rootDir, 'data', 'agent-sandboxes'),
    ];
    const retentionDays = Math.max(1, Number(settings.media?.cacheRetentionDays ?? 14));
    const total: CacheCleanupResult = { deletedFiles: 0, deletedDirs: 0, freedBytes: 0 };

    // 清理旧公共沙箱
    const legacyRes = cleanExpiredSandboxCache(legacySandboxDir, retentionDays);
    total.deletedFiles += legacyRes.deletedFiles;
    total.deletedDirs += legacyRes.deletedDirs;
    total.freedBytes += legacyRes.freedBytes;

    // 清理各会话隔离沙箱目录（新 sandboxes/chat 与历史 data/agent-sandboxes）
    for (const isolatedRoot of isolatedRoots) {
      if (!fs.existsSync(isolatedRoot)) continue;
      try {
        for (const ent of fs.readdirSync(isolatedRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name === '_system' || ent.name === '_fast_slots') continue;
          const chatDir = path.join(isolatedRoot, ent.name);
          const subRes = cleanExpiredSandboxCache(chatDir, retentionDays);
          total.deletedFiles += subRes.deletedFiles;
          total.deletedDirs += subRes.deletedDirs;
          total.freedBytes += subRes.freedBytes;
        }
      } catch {
        // ignore
      }
    }

    // 清理遗留的过期 `.generate_image` 临时沙箱与私有 HOME
    const igRes = cleanOrphanedImageGenSandboxes(this.config.rootDir);
    total.deletedFiles += igRes.deletedFiles;
    total.deletedDirs += igRes.deletedDirs;
    total.freedBytes += igRes.freedBytes;

    return { ...total, retentionDays, sandboxDir: isolatedRoots[0] };
  }

  private startUsagePoller(): void {
    if (this.usagePollTimer) clearInterval(this.usagePollTimer);
    const intervalSec = Math.max(30, this.config.getSettings().quota?.pollIntervalSeconds ?? 300);
    this.usagePollTimer = setInterval(() => {
      void this.refreshAccountUsage();
    }, intervalSec * 1000);
  }

  private getWorkerScriptPath(): string {
    const distWorker = path.join(this.config.rootDir, 'dist', 'chatWorker.js');
    if (fs.existsSync(distWorker)) return distWorker;
    throw new Error(`未找到编译后的线程脚本 ${distWorker}，请先执行 npm run build`);
  }

  private getMemoryWorkerScriptPath(): string {
    const distWorker = path.join(this.config.rootDir, 'dist', 'memoryWorker.js');
    if (fs.existsSync(distWorker)) return distWorker;
    throw new Error(`未找到编译后的记忆线程脚本 ${distWorker}，请先执行 npm run build`);
  }

  private spawnMemoryWorker(): Worker | null {
    let workerPath: string;
    try {
      workerPath = this.getMemoryWorkerScriptPath();
    } catch (err) {
      this.logger.warn((err as Error).message);
      return null;
    }

    const worker = new Worker(workerPath, {
      workerData: {
        rootDir: this.config.rootDir,
        running: this.running,
        chats: Array.from(this.resolvedChats.values()),
        me: this.me,
      },
    });
    this.memoryWorker = worker;

    worker.on('message', (msg: Record<string, unknown>) => {
      void this.handleMemoryWorkerMessage(worker, msg);
    });

    worker.on('error', (err) => {
      this.logger.warn(`记忆巡检线程异常: ${err.message}`);
    });

    worker.on('exit', (code) => {
      if (this.memoryWorker === worker) {
        this.memoryWorker = null;
        this.memoryThreadId = null;
        if (this.running && code !== 0) {
          this.logger.warn(`记忆巡检线程意外退出 (code=${code})，2 秒后自动重建`);
          setTimeout(() => {
            if (this.running && !this.memoryWorker) {
              this.spawnMemoryWorker();
            }
          }, 2000);
        }
      }
    });

    return worker;
  }

  private async handleMemoryWorkerMessage(
    worker: Worker,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const type = String(msg.type || '');
    switch (type) {
      case 'ready': {
        this.memoryThreadId = typeof msg.threadId === 'number' ? msg.threadId : null;
        const intervalSec = Math.max(15, Number(this.config.getSettings().memory?.scanIntervalSeconds ?? 120));
        this.logger.info(`独立记忆巡检线程 #${this.memoryThreadId} 已就绪（扫描间隔 ${intervalSec}s）`);
        break;
      }

      case 'log':
        this.logger.log((msg.level as LogLevel) || 'info', String(msg.summary || ''), {
          chatId: msg.chatId ? String(msg.chatId) : undefined,
          chatName: msg.chatName ? String(msg.chatName) : undefined,
          detail: msg.detail,
        });
        break;

      case 'usage_delta': {
        const kind = String(msg.kind || '');
        const d = (msg.data || {}) as {
          inputTokens?: number;
          outputTokens?: number;
          totalTokens?: number;
          durationMs?: number;
        };
        if (kind === 'decision') {
          this.store.recordDecisionUsage(d.inputTokens, d.durationMs);
          this.metrics.recordDecision(d.durationMs);
        } else if (kind === 'agy') {
          this.store.recordAgyUsage(d.inputTokens, d.outputTokens, d.totalTokens);
          this.metrics.recordEngineCall('agy');
          if ((d.outputTokens ?? 0) > 0 && (d.durationMs ?? 0) >= 50) {
            this.store.recordOutputSpeed('agy', d.outputTokens!, d.durationMs!);
            this.metrics.recordOutputSpeed('agy', d.outputTokens!, d.durationMs!);
          }
        } else if (kind === 'aistudio') {
          this.store.recordAiStudioUsage(d.inputTokens, d.outputTokens, d.totalTokens);
          this.metrics.recordEngineCall('aistudio');
          if ((d.outputTokens ?? 0) > 0 && (d.durationMs ?? 0) >= 50) {
            this.store.recordOutputSpeed('aistudio', d.outputTokens!, d.durationMs!);
            this.metrics.recordOutputSpeed('aistudio', d.outputTokens!, d.durationMs!);
          }
        }
        this.emitState();
        break;
      }

      case 'host_rpc': {
        const reqId = String(msg.reqId || '');
        const method = String(msg.method || '');
        const payload = (msg.payload || {}) as Record<string, unknown>;
        try {
          let result: unknown = null;
          if (method === 'fast_reply_agy') {
            result = await this.fastReplyPool.runFastPrompt({
              prompt: String(payload.prompt || ''),
              overrideModel: payload.overrideModel ? String(payload.overrideModel) : undefined,
              overrideEffort: payload.overrideEffort ? String(payload.overrideEffort) : undefined,
              timeoutSeconds:
                typeof payload.timeoutSeconds === 'number' ? payload.timeoutSeconds : undefined,
            });
          } else {
            throw new Error(`未知记忆线程 RPC: ${method}`);
          }
          worker.postMessage({ type: 'host_rpc_reply', reqId, ok: true, result });
        } catch (err) {
          worker.postMessage({
            type: 'host_rpc_reply',
            reqId,
            ok: false,
            error: (err as Error).message,
          });
        }
        break;
      }

      case 'workbench_check_reply': {
        const reqId = String(msg.reqId || '');
        const pending = this.pendingWbChecks.get(reqId);
        if (pending) {
          this.pendingWbChecks.delete(reqId);
          clearTimeout(pending.timer);
          pending.resolve({
            needWorkbench: Boolean(msg.needWorkbench),
            payload:
              msg.payload && typeof msg.payload === 'object'
                ? (msg.payload as Record<string, unknown>)
                : undefined,
          });
        }
        break;
      }

      case 'dreaming_reply': {
        const reqId = String(msg.reqId || '');
        const pending = this.pendingDreamChecks.get(reqId);
        if (pending) {
          this.pendingDreamChecks.delete(reqId);
          clearTimeout(pending.timer);
          if (msg.ok && msg.summary) {
            pending.resolve(msg.summary as import('./types.js').DreamingRunSummary);
          } else {
            pending.reject(new Error(String(msg.error || 'Dreaming 执行失败')));
          }
        }
        break;
      }

      case 'workbench_detected': {
        const chatId = String(msg.chatId || '').trim();
        const chatName = String(msg.chatName || chatId).trim();
        const senderId = String(msg.senderId || '').trim();
        const senderName = String(msg.senderName || chatName).trim();
        const triggerSummary = String(msg.triggerSummary || '').trim();
        const recentMessages = Array.isArray(msg.recentMessages) ? msg.recentMessages.map(String) : [];
        const attachmentNames = Array.isArray(msg.attachmentNames) ? msg.attachmentNames.map(String) : [];
        const hasOfficeAttachment = Boolean(msg.hasOfficeAttachment);
        const decisionProb = Number(msg.decisionProb) || 0;
        const networkRecommended = Boolean(msg.networkRecommended);
        const networkProb = Number(msg.networkProb) || 0;

        if (!chatId) break;
        const wbCfg = this.config.getWorkbenchSettings();
        if (!wbCfg.enabled) break;
        const watchCfg = this.resolvedChats.get(chatId);
        if (!watchCfg || watchCfg.type !== 'direct' || !watchCfg.enabled || watchCfg.workbenchEnabled === false) {
          break;
        }
        // 已在工作台授权窗口中则不再重复发授权提醒
        if (this.workbench.getActiveValidGrant(chatId)) {
          break;
        }

        // 管理员免审直通（R-08：强制断网 allowNetwork=false，绝不根据模型建议自动开启外网）
        const adminIds = this.config.getSettings().security?.adminIds;
        if (wbCfg.allowAdminAutoApprove && isConfiguredAdmin(senderId, adminIds)) {
          const grant = this.workbench.createManualGrant({
            chatId,
            chatName,
            model: wbCfg.defaultModel || this.config.getSettings().agy.model,
            effort: wbCfg.defaultEffort,
            durationMinutes: wbCfg.defaultDurationMinutes,
            maxTurns: wbCfg.defaultMaxTurns,
            allowNetwork: false,
            approvedBy: 'admin_auto_no_passkey',
          });
          this.logger.warn(
            `[工作台] 管理员私聊免审直通（绕过 Passkey，已强制断网）：已自动批准 ${chatName} (${grant.model}/${grant.effort})`,
            { chatId, chatName },
          );
          void this.triggerApprovedWorkbenchRerun(chatId, grant);
          break;
        }

        const { isNew } = this.workbench.upsertPendingRequest({
          chatId,
          chatName,
          senderId,
          senderName,
          triggerSummary,
          recentMessages,
          attachmentNames,
          hasOfficeAttachment,
          decisionProb,
          networkRecommended,
          networkProb,
        });
        // 需要审批时主动告知私聊用户（仅首次创建申请时提示，避免刷屏）
        if (isNew) {
          const waitNotice =
            '唔……爪子已经按住啦！这种改文件写稿的活儿得开独立工作台才行捏，本猫猫已经戳管理员要临时授权去啦，等那边批下来马上给你哒哒哒弄好~';
          void this.wx
            .sendText(chatId, waitNotice)
            .then(() => {
              const workerHandle = this.workers.get(chatId);
              if (workerHandle) {
                return this.sendWorkerCommand(chatId, {
                  type: 'record_manual_outgoing',
                  text: waitNotice,
                }).catch(() => undefined);
              }
              return undefined;
            })
            .catch((err) => {
              this.logger.warn(
                `[工作台] 向私聊用户发送等待审批提示失败 (${chatName}): ${(err as Error).message}`,
                { chatId, chatName },
              );
            });
        }
        break;
      }
    }
  }

  private syncMemoryWorker(): void {
    const chats = Array.from(this.resolvedChats.values());
    if (!this.memoryWorker) {
      this.spawnMemoryWorker();
      return;
    }
    this.memoryWorker.postMessage({
      type: 'reload_config',
      chats,
      me: this.me,
    });
    this.memoryWorker.postMessage({ type: 'set_running', running: this.running });
  }

  private spawnChatWorker(chatCfg: WatchChatConfig): WorkerHandle {
    const chatId = chatCfg.chatId;
    const initialSession = this.store.getOrCreateSession(chatId, chatCfg.name || chatId, chatCfg.type);
    const workerPath = this.getWorkerScriptPath();

    const worker = new Worker(workerPath, {
      workerData: {
        rootDir: this.config.rootDir,
        chatCfg,
        initialSession,
        activeBackend: this.store.getActiveBackend(),
        me: this.me,
      },
    });

    const handle: WorkerHandle = {
      chatId,
      worker,
      pendingCmds: new Map(),
    };
    this.workers.set(chatId, handle);

    worker.on('message', (msg: Record<string, unknown>) => {
      void this.handleWorkerMessage(handle, msg);
    });

    worker.on('error', (err) => {
      this.logger.error(`聊天线程异常 (${chatCfg.name}): ${err.message}`, {
        chatId,
        chatName: chatCfg.name,
      });
    });

    worker.on('exit', (code) => {
      for (const p of handle.pendingCmds.values()) {
        p.reject(new Error(`聊天线程已退出 (code=${code})`));
      }
      handle.pendingCmds.clear();

      if (this.workers.get(chatId) === handle) {
        this.workers.delete(chatId);
        // 如果仍在运行且该会话仍在监听列表中，自动拉起独立线程
        const stillWatched = this.resolvedChats.get(chatId);
        if (this.running && stillWatched && code !== 0) {
          this.logger.warn(`聊天线程意外退出 (code=${code})，2 秒后自动重建`, {
            chatId,
            chatName: stillWatched.name,
          });
          setTimeout(() => {
            if (this.running && this.resolvedChats.has(chatId) && !this.workers.has(chatId)) {
              this.spawnChatWorker(this.resolvedChats.get(chatId)!);
            }
          }, 2000);
        }
      }
    });

    return handle;
  }

  private async handleWorkerMessage(
    handle: WorkerHandle,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const type = String(msg.type || '');
    switch (type) {
      case 'log':
        this.logger.log(
          (msg.level as LogLevel) || 'info',
          String(msg.summary || ''),
          {
            chatId: msg.chatId ? String(msg.chatId) : handle.chatId,
            chatName: msg.chatName ? String(msg.chatName) : undefined,
            detail: msg.detail,
          },
        );
        break;

      case 'state_update':
        if (msg.session && typeof msg.session === 'object') {
          this.store.updateSession(handle.chatId, msg.session as ChatSessionState);
          this.emitState();
        }
        break;

      case 'usage_delta': {
        const kind = String(msg.kind || '');
        const d = (msg.data || {}) as {
          inputTokens?: number;
          outputTokens?: number;
          totalTokens?: number;
          credits?: number;
          durationMs?: number;
        };
        if (kind === 'agy') {
          this.store.recordAgyUsage(d.inputTokens, d.outputTokens, d.totalTokens);
          this.metrics.recordEngineCall('agy');
          if ((d.outputTokens ?? 0) > 0 && (d.durationMs ?? 0) >= 50) {
            this.store.recordOutputSpeed('agy', d.outputTokens!, d.durationMs!);
            this.metrics.recordOutputSpeed('agy', d.outputTokens!, d.durationMs!);
          }
        } else if (kind === 'dsh') {
          this.store.recordDshUsage(d.inputTokens, d.outputTokens, d.totalTokens, d.credits);
          this.metrics.recordEngineCall('dsh');
          if ((d.outputTokens ?? 0) > 0 && (d.durationMs ?? 0) >= 50) {
            this.store.recordOutputSpeed('dsh', d.outputTokens!, d.durationMs!);
            this.metrics.recordOutputSpeed('dsh', d.outputTokens!, d.durationMs!);
          }
        } else if (kind === 'aistudio') {
          this.store.recordAiStudioUsage(d.inputTokens, d.outputTokens, d.totalTokens);
          this.metrics.recordEngineCall('aistudio');
          if ((d.outputTokens ?? 0) > 0 && (d.durationMs ?? 0) >= 50) {
            this.store.recordOutputSpeed('aistudio', d.outputTokens!, d.durationMs!);
            this.metrics.recordOutputSpeed('aistudio', d.outputTokens!, d.durationMs!);
          }
        } else if (kind === 'decision') {
          this.store.recordDecisionUsage(d.inputTokens, d.durationMs);
          this.metrics.recordDecision(d.durationMs);
        }
        this.emitState();
        break;
      }

      case 'reply_latency': {
        const backend = (msg.backend as BackendKind) || 'agy';
        const durationMs = Number(msg.durationMs) || 0;
        if (durationMs > 0) {
          this.store.recordReplyLatency(backend, durationMs);
          this.metrics.recordReplyLatency(backend, durationMs);
          this.emitState();
        }
        break;
      }

      case 'quota_exhausted':
        if (this.store.getActiveBackend() === 'agy') {
          this.store.setActiveBackend('dsh');
          void this.switchBackend('dsh', 'agy 执行中途耗尽', {
            skipChatIds: new Set([handle.chatId]),
          });
        }
        break;

      case 'security_alert': {
        const a = (msg.alert || {}) as {
          kind?: SecurityAlertKind;
          chatId?: string;
          chatName?: string;
          senderName?: string;
          message?: string;
          detail?: string;
        };
        const entry: SecurityAlert = {
          id: `alert-${Date.now()}-${++this.alertSeq}`,
          timestamp: Date.now(),
          kind: a.kind || 'permission_wall',
          chatId: a.chatId || handle.chatId,
          chatName: a.chatName,
          senderName: a.senderName,
          message: a.message || '检测到权限或安全告警',
          detail: a.detail,
        };
        this.securityAlerts.unshift(entry);
        if (this.securityAlerts.length > 50) this.securityAlerts.length = 50;
        this.logger.warn(`[安全告警:${entry.kind}] ${entry.message}`, {
          chatId: entry.chatId,
          chatName: entry.chatName,
          detail: entry.detail,
        });
        this.emitState();
        break;
      }

      case 'cmd_reply': {
        const cmdId = String(msg.cmdId || '');
        const pending = handle.pendingCmds.get(cmdId);
        if (pending) {
          handle.pendingCmds.delete(cmdId);
          if (msg.ok) pending.resolve(msg.result);
          else pending.reject(new Error(String(msg.error || 'Worker 指令失败')));
        }
        break;
      }

      case 'memory_trigger_mention': {
        if (!this.memoryWorker) {
          this.spawnMemoryWorker();
        }
        this.memoryWorker?.postMessage({
          type: 'trigger_mention_extract',
          chatId: String(msg.chatId || handle.chatId),
          messageIds: Array.isArray(msg.messageIds) ? msg.messageIds : [],
        });
        break;
      }

      case 'memory_notify_direct_activity': {
        if (!this.memoryWorker) {
          this.spawnMemoryWorker();
        }
        this.memoryWorker?.postMessage({
          type: 'notify_direct_activity',
          chatId: String(msg.chatId || handle.chatId),
          messageIds: Array.isArray(msg.messageIds) ? msg.messageIds : [],
        });
        break;
      }

      case 'direct_message_for_workbench': {
        const wbCfg = this.config.getWorkbenchSettings();
        if (!wbCfg.enabled) break;
        const watchCfg = this.resolvedChats.get(handle.chatId);
        if (!watchCfg || watchCfg.type !== 'direct' || !watchCfg.enabled || watchCfg.workbenchEnabled === false) {
          break;
        }
        // 已有生效授权窗口时直接走工作台，不再触发识别
        if (this.workbench.getActiveValidGrant(handle.chatId)) {
          break;
        }
        if (!this.memoryWorker) {
          this.spawnMemoryWorker();
        }
        this.memoryWorker?.postMessage({
          type: 'check_workbench',
          chatId: handle.chatId,
          chatName: watchCfg.name || handle.chatId,
          senderId: String(msg.senderId || ''),
          senderName: String(msg.senderName || watchCfg.name || handle.chatId),
          latestText: String(msg.latestText || ''),
          attachmentNames: Array.isArray(msg.attachmentNames) ? msg.attachmentNames : [],
          hasOfficeAttachment: Boolean(msg.hasOfficeAttachment),
        });
        break;
      }

      case 'host_rpc': {
        const reqId = String(msg.reqId || '');
        const method = String(msg.method || '');
        const payload = (msg.payload || {}) as Record<string, unknown>;
        try {
          let result: unknown = null;
          if (method === 'send_wx_text') {
            result = await this.wx.sendText(
              String(payload.threadId),
              String(payload.text),
              payload.quoteMessageId ? { quoteMessageId: String(payload.quoteMessageId) } : undefined,
            );
          } else if (method === 'send_wx_file') {
            const targetThread = String(payload.threadId);
            const targetFile = String(payload.filePath);
            // 宿主层二次兜底校验：只能发送本会话隔离沙箱内的普通被动白名单文件 (F-02 / F-08)
            if (targetThread !== handle.chatId) {
              throw new Error(`拒绝跨会话发送附件: ${targetThread} !== ${handle.chatId}`);
            }
            const chatSandboxRoot = ensureIsolatedSandboxDir(this.config.rootDir, handle.chatId);
            const verifiedPath = assertRegularFileInSandbox(chatSandboxRoot, targetFile);
            const check = validateOutboundAttachment(verifiedPath, path.basename(verifiedPath));
            if (!check.allowed) {
              throw new Error(check.reason || '附件未通过被动文件安全校验');
            }
            result = await this.wx.sendFile(targetThread, verifiedPath);
          } else if (method === 'send_wx_sticker') {
            const targetThread = String(payload.threadId);
            const stickerId = String(payload.stickerId || '').trim();
            if (targetThread !== handle.chatId) {
              throw new Error(`拒绝跨会话发送表情包: ${targetThread} !== ${handle.chatId}`);
            }
            const entry = this.stickers.get(stickerId);
            if (!entry || entry.enabled === false) {
              throw new Error(`表情包不存在或未启用: ${stickerId}`);
            }
            result = await this.wx.sendSticker(targetThread, entry.id, {
              pack: entry.pack,
              quoteMessageId: payload.quoteMessageId ? String(payload.quoteMessageId) : undefined,
            });
            this.stickers.incrementUsed(entry.id);
          } else if (method === 'send_wx_voice') {
            const targetThread = String(payload.threadId);
            const text = String(payload.text || '').trim();
            if (targetThread !== handle.chatId) {
              throw new Error(`拒绝跨会话发送语音: ${targetThread} !== ${handle.chatId}`);
            }
            const sendRes = await this.synthesizeAndSendVoice(
              targetThread,
              text,
              payload.quoteMessageId ? String(payload.quoteMessageId) : undefined,
            );
            result = sendRes;
          } else if (method === 'check_image_gen_status') {
            const watchCfg = this.resolvedChats.get(handle.chatId);
            if (!watchCfg) {
              result = { status: 'disabled', used: 0, limit: 0, exempt: false };
            } else {
              const senderId = typeof payload.senderId === 'string' ? payload.senderId : undefined;
              result = this.imageGen.checkAvailability(handle.chatId, watchCfg, senderId);
            }
          } else if (method === 'submit_image_gen_task') {
            const watchCfg = this.resolvedChats.get(handle.chatId);
            if (!watchCfg) {
              throw new Error(`未找到会话配置: ${handle.chatId}`);
            }
            const prompt = String(payload.prompt || '').trim();
            if (!prompt) {
              throw new Error('生图 prompt 不能为空');
            }
            result = this.imageGen.submitTask({
              chatId: handle.chatId,
              chatCfg: watchCfg,
              senderId: String(payload.senderId || ''),
              prompt,
              aspectRatio: typeof payload.aspectRatio === 'string' ? payload.aspectRatio : undefined,
              useReferenceImages: Boolean(payload.useReferenceImages),
              referenceImagePaths: Array.isArray(payload.referenceImagePaths)
                ? payload.referenceImagePaths.map((p) => String(p)).filter(Boolean)
                : undefined,
              quoteMessageId: payload.quoteMessageId ? String(payload.quoteMessageId) : undefined,
              modelOverride: typeof payload.modelOverride === 'string' ? payload.modelOverride : undefined,
              effortOverride: typeof payload.effortOverride === 'string' ? payload.effortOverride : undefined,
            });
          } else if (method === 'get_workbench_grant') {
            result = this.workbench.getActiveValidGrant(handle.chatId);
          } else if (method === 'check_workbench_for_direct') {
            result = await this.checkWorkbenchForDirectChat(handle.chatId, payload);
          } else if (method === 'report_workbench_detection') {
            result = this.applyDirectWorkbenchDetection(handle.chatId, payload);
          } else if (method === 'execute_workbench_turn') {
            result = await this.executeWorkbenchTurnForChat(handle.chatId, payload);
          } else if (method === 'download_media') {
            const targetThread = String(payload.threadId);
            let targetSandboxDir: string | undefined;
            if (typeof payload.sandboxDir === 'string' && payload.sandboxDir.trim()) {
              const chatSandboxRoot = ensureIsolatedSandboxDir(this.config.rootDir, targetThread);
              targetSandboxDir = assertPathInsideRoot(chatSandboxRoot, payload.sandboxDir.trim(), {
                allowEqualRoot: true,
              });
            }
            result = await this.wx.downloadMedia(
              targetThread,
              String(payload.messageId),
              payload.kind as 'sticker' | 'image' | 'voice' | 'file',
              targetSandboxDir,
            );
          } else if (method === 'resolve_quoted_message') {
            const threadId = String(payload.threadId || '');
            const qId = payload.quoteId ? String(payload.quoteId) : '';
            const qServerId = payload.quoteServerId ? String(payload.quoteServerId) : '';
            let found: WxMessage | null = null;
            if (qId) {
              try {
                found = await this.wx.getMessage(threadId, qId);
              } catch {
                found = null;
              }
            }
            if (!found && (qServerId || qId)) {
              try {
                const recent = await this.wx.listMessages(threadId, 60);
                found =
                  recent.find(
                    (m) =>
                      (qId && m.id === qId) ||
                      (qServerId && (m.serverId === qServerId || m.id === qServerId)),
                  ) ?? null;
              } catch {
                found = null;
              }
            }
            result = found;
          } else if (method === 'fast_reply_agy') {
            const chatSandboxRoot = ensureIsolatedSandboxDir(this.config.rootDir, handle.chatId);
            let returnModifiedToDir: string | undefined;
            if (typeof payload.returnModifiedToDir === 'string' && payload.returnModifiedToDir.trim()) {
              returnModifiedToDir = assertPathInsideRoot(
                chatSandboxRoot,
                payload.returnModifiedToDir.trim(),
                { allowEqualRoot: true },
              );
            }
            const stageFiles: Array<{ srcPath: string; relPath: string; chatSandboxRoot: string }> = [];
            if (Array.isArray(payload.stageFiles)) {
              for (const sf of payload.stageFiles) {
                if (!sf || typeof sf !== 'object') continue;
                const rec = sf as { srcPath?: unknown; relPath?: unknown };
                if (typeof rec.srcPath === 'string' && typeof rec.relPath === 'string' && rec.srcPath.trim() && rec.relPath.trim()) {
                  stageFiles.push({
                    srcPath: rec.srcPath.trim(),
                    relPath: rec.relPath.trim(),
                    chatSandboxRoot,
                  });
                }
              }
            }
            result = await this.fastReplyPool.runFastPrompt({
              prompt: String(payload.prompt || ''),
              chatId: handle.chatId,
              stageFiles,
              returnModifiedToDir,
              overrideModel: payload.overrideModel ? String(payload.overrideModel) : undefined,
              overrideEffort: payload.overrideEffort ? String(payload.overrideEffort) : undefined,
              timeoutSeconds:
                typeof payload.timeoutSeconds === 'number' ? payload.timeoutSeconds : undefined,
            });
          } else {
            throw new Error(`未知主线程 RPC: ${method}`);
          }
          handle.worker.postMessage({ type: 'host_rpc_reply', reqId, ok: true, result });
        } catch (err) {
          handle.worker.postMessage({
            type: 'host_rpc_reply',
            reqId,
            ok: false,
            error: (err as Error).message,
          });
        }
        break;
      }

      case 'workbench_check_reply': {
        const reqId = String(msg.reqId || '');
        const pending = this.pendingWbChecks.get(reqId);
        if (pending) {
          this.pendingWbChecks.delete(reqId);
          clearTimeout(pending.timer);
          pending.resolve({
            needWorkbench: Boolean(msg.needWorkbench),
            payload:
              msg.payload && typeof msg.payload === 'object'
                ? (msg.payload as Record<string, unknown>)
                : undefined,
          });
        }
        break;
      }

      case 'dreaming_reply': {
        const reqId = String(msg.reqId || '');
        const pending = this.pendingDreamChecks.get(reqId);
        if (pending) {
          this.pendingDreamChecks.delete(reqId);
          clearTimeout(pending.timer);
          if (msg.ok && msg.summary) {
            pending.resolve(msg.summary as import('./types.js').DreamingRunSummary);
          } else {
            pending.reject(new Error(String(msg.error || 'Dreaming 执行失败')));
          }
        }
        break;
      }

      case 'workbench_detected': {
        const chatId = String(msg.chatId || '').trim();
        const chatName = String(msg.chatName || chatId).trim();
        const senderId = String(msg.senderId || '').trim();
        const senderName = String(msg.senderName || chatName).trim();
        const triggerSummary = String(msg.triggerSummary || '').trim();
        const recentMessages = Array.isArray(msg.recentMessages) ? msg.recentMessages.map(String) : [];
        const attachmentNames = Array.isArray(msg.attachmentNames) ? msg.attachmentNames.map(String) : [];
        const hasOfficeAttachment = Boolean(msg.hasOfficeAttachment);
        const decisionProb = Number(msg.decisionProb) || 0;
        const networkRecommended = Boolean(msg.networkRecommended);
        const networkProb = Number(msg.networkProb) || 0;

        if (!chatId) break;
        const wbCfg = this.config.getWorkbenchSettings();
        if (!wbCfg.enabled) break;
        const watchCfg = this.resolvedChats.get(chatId);
        if (!watchCfg || watchCfg.type !== 'direct' || !watchCfg.enabled || watchCfg.workbenchEnabled === false) {
          break;
        }
        // 已在工作台授权窗口中则不再重复发授权提醒
        if (this.workbench.getActiveValidGrant(chatId)) {
          break;
        }

        // 管理员免审直通（R-08：强制断网 allowNetwork=false，绝不根据模型建议自动开启外网）
        const adminIds = this.config.getSettings().security?.adminIds;
        if (wbCfg.allowAdminAutoApprove && isConfiguredAdmin(senderId, adminIds)) {
          const grant = this.workbench.createManualGrant({
            chatId,
            chatName,
            model: wbCfg.defaultModel || this.config.getSettings().agy.model,
            effort: wbCfg.defaultEffort,
            durationMinutes: wbCfg.defaultDurationMinutes,
            maxTurns: wbCfg.defaultMaxTurns,
            allowNetwork: false,
            approvedBy: 'admin_auto_no_passkey',
          });
          this.logger.warn(
            `[工作台] 管理员私聊免审直通（绕过 Passkey，已强制断网）：已自动批准 ${chatName} (${grant.model}/${grant.effort})`,
            { chatId, chatName },
          );
          void this.triggerApprovedWorkbenchRerun(chatId, grant);
          break;
        }

        const { isNew } = this.workbench.upsertPendingRequest({
          chatId,
          chatName,
          senderId,
          senderName,
          triggerSummary,
          recentMessages,
          attachmentNames,
          hasOfficeAttachment,
          decisionProb,
          networkRecommended,
          networkProb,
        });
        // 需要审批时主动告知私聊用户（仅首次创建申请时提示，避免刷屏）
        if (isNew) {
          const waitNotice =
            '收到啦，这个处理文件/写稿的任务需要启用独立工作台，我已经向管理员发出了临时授权提醒，等管理员在后台通过验证批准后会马上帮你处理~';
          void this.wx
            .sendText(chatId, waitNotice)
            .then(() => {
              const workerHandle = this.workers.get(chatId);
              if (workerHandle) {
                return this.sendWorkerCommand(chatId, {
                  type: 'record_manual_outgoing',
                  text: waitNotice,
                }).catch(() => undefined);
              }
              return undefined;
            })
            .catch((err) => {
              this.logger.warn(
                `[工作台] 向私聊用户发送等待审批提示失败 (${chatName}): ${(err as Error).message}`,
                { chatId, chatName },
              );
            });
        }
        break;
      }
    }
  }

  private sendWorkerCommand<T>(
    chatId: string,
    payload: Record<string, unknown>,
    timeoutMs = 120000,
  ): Promise<T> {
    const handle = this.workers.get(chatId);
    if (!handle) {
      return Promise.reject(new Error(`未找到该会话的工作线程: ${chatId}`));
    }
    const cmdId = `c-${++this.cmdSeq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (handle.pendingCmds.has(cmdId)) {
          handle.pendingCmds.delete(cmdId);
          reject(new Error(`工作线程指令超时 (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);
      handle.pendingCmds.set(cmdId, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      handle.worker.postMessage({ ...payload, cmdId });
    });
  }

  private syncWorkers(): void {
    // 停止已从 watchChats 移除或已暂停 (enabled=false) 的线程
    for (const [chatId, handle] of Array.from(this.workers.entries())) {
      const cfg = this.resolvedChats.get(chatId);
      if (!cfg || !cfg.enabled) {
        handle.worker.postMessage({ type: 'shutdown' });
        void handle.worker.terminate();
        this.workers.delete(chatId);
        const s = this.store.getSession(chatId);
        if (s) {
          s.workerThreadId = null;
          s.busy = false;
          this.store.updateSession(chatId, s);
        }
      }
    }

    // 为每个已启用的监听会话确保独立线程运行，并同步最新配置
    for (const [chatId, chatCfg] of this.resolvedChats.entries()) {
      if (!chatCfg.enabled) continue;
      const existing = this.workers.get(chatId);
      if (!existing) {
        const h = this.spawnChatWorker(chatCfg);
        h.worker.postMessage({ type: 'set_running', running: this.running });
      } else {
        existing.worker.postMessage({ type: 'reload_config', chatCfg });
        existing.worker.postMessage({ type: 'update_me', me: this.me });
        existing.worker.postMessage({ type: 'set_running', running: this.running });
      }
    }

    this.syncMemoryWorker();
  }

  private getActiveModelLabel(backend?: BackendKind): string {
    const b = backend ?? this.store.getActiveBackend();
    const s = this.config.getSettings();
    if (b === 'dsh') {
      return (
        s.dshFallback?.displayName ||
        `${s.dshFallback?.model || 'deepseek-v4.1-flash'} (${s.dshFallback?.provider || 'workbuddy'})`
      );
    }
    if (b === 'aistudio') {
      return s.aiStudio?.displayName || `${s.aiStudio?.model || 'gemini-4-hydrogen'} (AI Studio API)`;
    }
    return `Gemini Helium (${s.agy.effort || 'low'}) [${s.agy.model}]`;
  }

  isLateNightNow(): boolean {
    const cfg = this.config.getSettings().lateNight;
    if (!cfg || cfg.enabled === false) return false;
    const now = new Date();
    const cur = now.getHours() * 60 + now.getMinutes();
    const start = parseHmMinutes(cfg.startTime || '00:15', 15);
    const end = parseHmMinutes(cfg.endTime || '06:00', 360);
    return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
  }

  async refreshAccountUsage(): Promise<AccountUsageSnapshot> {
    const threshold = this.config.getSettings().quota?.exhaustedThreshold ?? 0.001;
    try {
      const res = await this.agy.getAccountUsage(threshold);
      this.accountUsage = {
        fetchedAt: Date.now(),
        error: null,
        groups: res.groups,
        geminiExhausted: res.geminiExhausted,
      };

      const dshCfg = this.config.getSettings().dshFallback;
      if (
        res.geminiExhausted &&
        this.store.getActiveBackend() === 'agy' &&
        dshCfg?.enabled &&
        dshCfg.autoFailoverOnExhausted !== false
      ) {
        this.logger.warn('检测到 agy Gemini 账户额度已用尽，自动切换至 dsh-tui 替班');
        await this.switchBackend('dsh', 'agy 额度巡检已用尽');
      } else if (
        !res.geminiExhausted &&
        this.store.getActiveBackend() === 'dsh' &&
        dshCfg?.autoRecoverToAgy === true
      ) {
        const geminiGroup = res.groups.find((g) => /gemini/i.test(g.name));
        const hasEnough = geminiGroup?.buckets.every((b) => b.remainingFraction > 0.05);
        if (hasEnough) {
          this.logger.info('检测到 agy Gemini 账户额度已恢复，自动切回 agy');
          await this.switchBackend('agy', 'agy 额度已恢复');
        }
      }
    } catch (err) {
      this.accountUsage = {
        ...this.accountUsage,
        fetchedAt: Date.now(),
        error: (err as Error).message,
      };
    }
    this.emitState();
    return this.accountUsage;
  }

  async switchBackend(
    target: BackendKind,
    reason = '手动切换',
    options?: { skipChatIds?: Set<string> },
  ): Promise<void> {
    const current = this.store.getActiveBackend();
    if (target === 'dsh' && !this.config.getSettings().dshFallback?.enabled) {
      throw new Error('settings.json 中尚未启用 dshFallback');
    }
    if (target === 'aistudio' && !this.aiStudio.isReady()) {
      throw new Error('AI Studio API 未启用或未配置 API Key（请在 settings.json 中填写 aiStudio.apiKey 或 decision.apiKey）');
    }

    this.store.setActiveBackend(target);
    const targetLabel = this.getActiveModelLabel(target);
    this.logger.compaction(`主对话引擎切换: ${current} → ${target} (${targetLabel}) · 原因: ${reason}`);

    // 并行通知所有独立聊天线程执行上下文压缩与迁移
    const tasks: Array<Promise<unknown>> = [];
    for (const chatId of this.workers.keys()) {
      if (options?.skipChatIds?.has(chatId)) continue;
      tasks.push(
        this.sendWorkerCommand(chatId, {
          type: 'switch_backend',
          backend: target,
          setPendingShiftNotice: true,
        }),
      );
    }
    await Promise.allSettled(tasks);
    this.emitState();
  }

  async refreshWxIdentityAndChats(): Promise<void> {
    await this.wx.ensureServerRunning();
    try {
      await this.wx.getStatus();
      this.me = await this.wx.getMe();
      this.wxConnected = true;
      this.logger.info(`已连接 wx 守护进程，当前账号: ${this.me.nickname} (${this.me.username})`);
    } catch (err) {
      this.wxConnected = false;
      this.logger.warn(`连接 wx 守护进程失败: ${(err as Error).message}`);
    }

    await this.syncWatchChats();
    if (this.running && this.wxConnected && !this.wx.isWatcherRunning()) {
      this.wx.startWatch((evt) => {
        void this.handleIncomingWatchEvent(evt);
      });
    }
    this.emitState();
  }

  async syncWatchChats(): Promise<void> {
    const settings = this.config.getSettings();
    let wxChats: Array<{ id: string; displayName: string; kind: string }> = [];
    if (this.wxConnected) {
      try {
        wxChats = await this.wx.listChats(200);
      } catch (err) {
        this.logger.warn(`获取微信会话列表失败: ${(err as Error).message}`);
      }
    }

    this.resolvedChats.clear();
    for (const cfg of settings.watchChats) {
      let chatId = cfg.chatId?.trim() || '';
      if (!chatId && cfg.name && wxChats.length > 0) {
        const matched = wxChats.find(
          (c) => c.displayName === cfg.name || c.displayName.includes(cfg.name),
        );
        if (matched) {
          chatId = matched.id;
          cfg.chatId = chatId;
          this.logger.info(`已自动匹配会话「${cfg.name}」-> ${chatId}`);
        }
      }
      if (!chatId) {
        this.logger.warn(`监听项「${cfg.name}」尚未解析到 chatId，请在 settings.json 中补充或确认微信会话名称`);
        continue;
      }
      this.resolvedChats.set(chatId, cfg);
      this.store.getOrCreateSession(chatId, cfg.name || chatId, cfg.type);
    }

    this.syncWorkers();
    this.emitState();
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    void this.agy.ensureSharedServerRunning().then(() => this.emitState());
    this.fastReplyPool.ensureWarmed();
    await this.refreshWxIdentityAndChats();
    for (const h of this.workers.values()) {
      h.worker.postMessage({ type: 'set_running', running: true });
    }
    this.syncMemoryWorker();
    if (this.wxConnected) {
      this.wx.startWatch((evt) => {
        void this.handleIncomingWatchEvent(evt);
      });
    } else {
      this.logger.warn(
        'wx 守护进程未连接，暂不启动 wx watch 监听（待 wx-cli 就绪后点击「刷新/重连微信」即可自动接入）',
      );
    }
    this.logger.info(`机器人监听服务已启动（已为 ${this.workers.size} 个会话分配独立线程）`);
    this.emitState();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.wx.stopWatch();
    for (const h of this.workers.values()) {
      h.worker.postMessage({ type: 'set_running', running: false });
    }
    this.memoryWorker?.postMessage({ type: 'set_running', running: false });
    this.logger.info('机器人监听服务已暂停');
    this.emitState();
  }

  shutdown(): void {
    this.stop();
    if (this.usagePollTimer) {
      clearInterval(this.usagePollTimer);
      this.usagePollTimer = null;
    }
    if (this.cacheCleanupTimer) {
      clearTimeout(this.cacheCleanupTimer);
      this.cacheCleanupTimer = null;
    }
    this.wxUpdateChecker.stop();
    this.fastReplyPool.dispose();
    for (const h of this.workers.values()) {
      h.worker.postMessage({ type: 'shutdown' });
      void h.worker.terminate();
    }
    this.workers.clear();
    if (this.memoryWorker) {
      this.memoryWorker.postMessage({ type: 'shutdown' });
      void this.memoryWorker.terminate();
      this.memoryWorker = null;
      this.memoryThreadId = null;
    }
    this.workbench.dispose();
    this.metrics.flush();
    this.voiceTts.close();
  }

  async synthesizeAndSendVoice(
    chatId: string,
    text: string,
    quoteMessageId?: string,
  ): Promise<{ provider: 'gemini_live' | 'gemini_tts'; durationMs: number; bytes: number }> {
    const { wavBuffer, provider, durationMs } = await this.voiceTts.synthesize(text);
    const sandboxDir = ensureIsolatedSandboxDir(this.config.rootDir, chatId);
    const voiceDir = path.join(sandboxDir, '_voice');
    fs.mkdirSync(voiceDir, { recursive: true });
    const wavPath = path.join(voiceDir, `reply_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.wav`);
    try {
      fs.writeFileSync(wavPath, wavBuffer);
      await this.wx.sendVoice(chatId, wavPath, { quoteMessageId });
      return { provider, durationMs, bytes: wavBuffer.length };
    } finally {
      try { if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath); } catch {}
    }
  }

  getMetricsTimeSeries(range: MetricsRange): MetricsTimeSeriesResult {
    return this.metrics.getTimeSeries(range);
  }

  private buildUsageMonitorChatMap(): ConversationChatMap {
    const settings = this.config.getSettings();
    const wb = this.workbench.getSnapshot();
    return buildConversationChatMap(
      this.store.getAllSessions(),
      settings.watchChats || [],
      this.config.rootDir,
      {
        activeGrants: wb.activeGrants || [],
        recentRuns: wb.recentRuns || [],
      },
    );
  }

  async getAgyMonitorReport(range?: string, force = false): Promise<UsageMonitorReport> {
    return this.usageMonitor.getReport(range, force, this.buildUsageMonitorChatMap());
  }

  async testAgyMonitorConnection(): Promise<UsageMonitorTestResult> {
    return this.usageMonitor.testConnection(this.buildUsageMonitorChatMap());
  }

  getStickerStore(): StickerStore {
    return this.stickers;
  }

  resetChatImageGenQuota(chatId: string): { chatId: string; used: number } {
    this.store.resetChatImageGenQuota(chatId);
    this.logger.info('已手动清零该会话今日图片生成次数', { chatId });
    this.emitState();
    return { chatId, used: 0 };
  }

  async reloadConfig(): Promise<void> {
    const { settings } = this.config.reload();
    this.usageMonitor.invalidateCache();
    this.logger.setMaxEntries(settings.bot.maxLogEntries || 300);
    this.fastReplyPool.ensureWarmed();
    await this.syncWatchChats();
    this.startUsagePoller();
    this.startCacheCleanupScheduler();
    this.logger.info('配置与人设提示词已热重载（已同步至全部独立聊天线程）');
    this.emitState();
  }

  getSnapshot(): BotSnapshot {
    const settings = this.config.getSettings();
    const sessions: ChatSessionState[] = [];
    for (const cfg of settings.watchChats) {
      if (cfg.chatId) {
        const s = this.store.getOrCreateSession(cfg.chatId, cfg.name || cfg.chatId, cfg.type);
        sessions.push({
          ...s,
          imageGenCountToday: this.store.getChatImageGenCountToday(cfg.chatId),
          imageGenBusy: this.imageGen.isChatBusy(cfg.chatId),
        });
      }
    }
    const activeBackend = this.store.getActiveBackend();
    const ln = settings.lateNight;
    const poolStatus = this.fastReplyPool.getStatus();
    const liveSummary = this.geminiLive?.getStatusSummary();
    return {
      running: this.running,
      wxConnected: this.wxConnected,
      wxWatcherRunning: this.wx.isWatcherRunning(),
      me: this.me,
      startedAt: this.startedAt,
      activeBackend,
      activeModelLabel: this.getActiveModelLabel(activeBackend),
      lateNightActive: this.isLateNightNow(),
      lateNightWindow: ln?.enabled !== false ? `${ln?.startTime || '00:15'}-${ln?.endTime || '06:00'}` : '已关闭',
      sessions,
      watchChats: settings.watchChats,
      agyModel: settings.agy.model,
      agySandbox: settings.agy.sandbox !== false,
      agyHotMountEnabled: settings.agy.hotMount !== false,
      agyServerRunning: this.agy.isSharedServerRunning(),
      fastReplyPoolSize: poolStatus.targetSize,
      fastReplyPoolReady: poolStatus.readyCount,
      memoryEnabled: settings.memory?.enabled === true,
      decisionProvider: settings.decision?.provider || 'agy',
      decisionModel: settings.decision?.model || 'gemini-decision-1',
      decisionReady: this.decision.isReady(),
      geminiLiveEnabled: liveSummary?.enabled ?? settings.geminiLive?.enabled === true,
      geminiLiveModel:
        liveSummary?.model ??
        (settings.geminiLive?.customModel?.trim() ||
          settings.geminiLive?.model?.trim() ||
          'gemini-live-1'),
      geminiLiveSurface: liveSummary?.surface,
      geminiLiveReady: liveSummary?.ready ?? false,
      accountUsage: this.accountUsage,
      botUsage: this.store.getBotUsage(),
      securityAlerts: this.securityAlerts,
      workbench: this.workbench.getSnapshot(),
      wxUpdate: this.wxUpdateChecker.getStatus(),
    };
  }

  getChatHistory(chatId: string, limit = 50): HistoryRecord[] {
    return this.store.getRecentHistory(chatId, limit);
  }

  private emitState(): void {
    this.emit('state', this.getSnapshot());
  }

  private rememberProcessed(messageId: string): boolean {
    if (this.processedIds.has(messageId)) return false;
    this.processedIds.add(messageId);
    if (this.processedIds.size > 600) {
      const first = this.processedIds.values().next().value;
      if (first) this.processedIds.delete(first);
    }
    return true;
  }

  private async handleIncomingWatchEvent(evt: IncomingWxEvent): Promise<void> {
    if (!this.running) return;
    if (evt.direction === 'outgoing') return;
    if (this.processedIds.has(evt.messageId)) return;

    // 同一 messageId 串行处理，避免 message.committed 与紧随其后的 message.updated (file_upload_completed) 并发竞态
    const prevTask = this.pendingMessageTasks.get(evt.messageId) ?? Promise.resolve();
    const nextTask = prevTask
      .catch(() => undefined)
      .then(() => this.processIncomingWatchEventSerialized(evt));
    this.pendingMessageTasks.set(evt.messageId, nextTask);
    void nextTask.finally(() => {
      if (this.pendingMessageTasks.get(evt.messageId) === nextTask) {
        this.pendingMessageTasks.delete(evt.messageId);
      }
    });
    await nextTask;
  }

  private async processIncomingWatchEventSerialized(evt: IncomingWxEvent): Promise<void> {
    if (!this.running) return;
    if (evt.direction === 'outgoing') return;
    if (this.processedIds.has(evt.messageId)) return;

    const chatCfg = this.resolvedChats.get(evt.threadId);
    if (!chatCfg || !chatCfg.enabled) return;

    const handle = this.workers.get(evt.threadId);
    if (!handle) return;

    let msg: WxMessage;
    try {
      msg = await this.wx.getMessage(evt.threadId, evt.messageId);
    } catch (err) {
      this.logger.error(`拉取消息详情失败: ${(err as Error).message}`, {
        chatId: evt.threadId,
        chatName: chatCfg.name,
      });
      return;
    }

    if (msg.direction === 'outgoing') return;
    if (this.me?.username && msg.senderId === this.me.username) return;
    if (msg.type === 10000) return;

    // 微信发送/转发文件分两阶段：先触发 message.committed (appMessageType=74 / [File uploading])，
    // 上传完成后通过 message.updated (change=file_upload_completed) 原地更新同一 messageId 为 appMessageType=6。
    // 若收到上传中占位消息，暂不标记为已处理，等待 file_upload_completed 再下载并投递。
    if (WxClient.isUploadingFilePlaceholder(msg)) {
      if (evt.kind === 'message.updated' && evt.change === 'file_upload_completed') {
        await new Promise((r) => setTimeout(r, 500));
        try {
          msg = await this.wx.getMessage(evt.threadId, evt.messageId);
        } catch {
          // keep previous msg
        }
      }
      if (WxClient.isUploadingFilePlaceholder(msg)) {
        const preview = (msg.body || '').trim() || evt.messageId;
        this.logger.info(`收到文件上传中占位消息，等待上传完成事件: ${preview}`, {
          chatId: evt.threadId,
          chatName: chatCfg.name,
        });
        return;
      }
    }

    if (!this.rememberProcessed(evt.messageId)) return;

    const senderName = await this.wx.resolveSenderName(evt.threadId, msg.senderId, msg.senderName);
    const quoteSenderName = msg.quote?.senderId
      ? await this.wx.resolveSenderName(evt.threadId, msg.quote.senderId, msg.quote.senderName)
      : undefined;
    const formattedText = WxClient.formatMessageContent(msg, quoteSenderName);
    const ts = Date.parse(msg.createdAt) || Date.now();
    let isMention = false;
    let isEmptyMention = false;
    if (chatCfg.type === 'group') {
      const selfMentionNames: string[] = [];
      const addSelfName = (name?: string | null) => {
        const clean = String(name ?? '').trim();
        if (clean && !selfMentionNames.includes(clean)) selfMentionNames.push(clean);
      };
      addSelfName(this.me?.nickname);
      addSelfName(this.me?.alias);
      if (this.me?.username) {
        try {
          const groupMembers = await this.wx.getGroupMembers(evt.threadId);
          addSelfName(groupMembers.get(this.me.username));
        } catch {
          // ignore group member cache lookup errors
        }
      }
      isMention = isMentioningSelf(msg, this.me?.username, selfMentionNames);
      isEmptyMention = isMention
        ? isEmptyMentionMessage(msg, selfMentionNames, this.me?.username)
        : false;
    }

    // 立即投递给该会话的独立 Worker 线程处理，主线程零阻塞
    handle.worker.postMessage({
      type: 'incoming_message',
      payload: {
        message: msg,
        senderName,
        formattedText,
        timestamp: ts,
        isMention,
        isEmptyMention,
      },
    });
  }

  // --- Web UI 手动操作 API ---

  async manualCompact(chatId: string): Promise<ChatSessionState> {
    return this.sendWorkerCommand<ChatSessionState>(chatId, { type: 'manual_compact' });
  }

  async manualRotate(chatId: string): Promise<ChatSessionState> {
    return this.sendWorkerCommand<ChatSessionState>(chatId, { type: 'manual_rotate' });
  }

  async manualSendMessage(chatId: string, text: string): Promise<void> {
    const chatCfg = this.resolvedChats.get(chatId);
    if (!chatCfg) throw new Error(`未找到监听会话: ${chatId}`);
    const linkSafe = await sanitizeOutboundGroundingLinks(text, this.config.getSettings(), {
      logger: (lvl, summary, detail) =>
        this.logger.log(lvl, summary, { chatId, chatName: chatCfg.name, detail }),
    });
    for (const a of linkSafe.blockedAlerts) {
      const entry: SecurityAlert = {
        id: `alert-${Date.now()}-${++this.alertSeq}`,
        timestamp: Date.now(),
        kind: 'unsafe_link_blocked',
        chatId,
        chatName: chatCfg.name,
        message: `已拦截不安全外链: ${a.url}（${a.reason}）`,
        detail: `原始跳转: ${a.originalUrl}`,
      };
      this.securityAlerts.unshift(entry);
      if (this.securityAlerts.length > 50) this.securityAlerts.length = 50;
      this.emitState();
    }
    const safeText = linkSafe.text;
    if (!safeText) {
      throw new Error('外链安全清洗后消息内容为空，已取消发送');
    }
    await this.wx.sendText(chatId, safeText);
    const handle = this.workers.get(chatId);
    handle?.worker.postMessage({ type: 'record_manual_outgoing', text: safeText });
    this.logger.message(`[仪表盘手动发送] ${safeText}`, { chatId, chatName: chatCfg.name });
  }

  async getChatMembers(
    chatId: string,
    forceRefresh = false,
  ): Promise<
    Array<{
      id: string;
      displayName: string;
      aliases: string[];
      hasOverride: boolean;
      overrides: Record<string, unknown>;
    }>
  > {
    const settings = this.config.getSettings();
    const chatCfg = settings.watchChats.find((c) => c.chatId === chatId);
    if (!chatCfg) {
      throw new Error(`未找到监听会话: ${chatId}`);
    }

    const membersMap = new Map<string, string>();

    if (chatCfg.type === 'group') {
      try {
        const liveMembers = await this.wx.getGroupMembers(chatId, forceRefresh);
        for (const [uid, name] of liveMembers.entries()) {
          if (uid && uid !== this.me?.username) {
            membersMap.set(uid, name);
          }
        }
      } catch {
        // wx 离线时回退历史记录与已配置覆写
      }

      const history = this.store.getRecentHistory(chatId, 300);
      for (const r of history) {
        if (r.direction !== 'incoming') continue;
        if (!r.senderId || r.senderId === 'self' || r.senderId === this.me?.username) continue;
        if (!membersMap.has(r.senderId) || !membersMap.get(r.senderId)) {
          membersMap.set(r.senderId, r.senderName || r.senderId);
        }
      }
    } else {
      membersMap.set(chatCfg.chatId, chatCfg.name || chatCfg.chatId);
    }

    const overridesMap = chatCfg.memberThresholds || {};
    for (const [uid, ov] of Object.entries(overridesMap)) {
      if (!uid) continue;
      if (!membersMap.has(uid)) {
        membersMap.set(uid, ov?.displayName || uid);
      }
    }

    const items = Array.from(membersMap.entries()).map(([id, rawName]) => {
      const idRec = this.identityStore.get(id);
      const ov = overridesMap[id];
      const displayName = rawName || idRec?.currentName || ov?.displayName || id;
      const aliases = (idRec?.aliases || []).filter((a) => a && a !== displayName);
      const hasOverride = Boolean(
        ov &&
          [
            ov.chimeInThreshold,
            ov.periodicChimeInThreshold,
            ov.lateNightChimeInThreshold,
            ov.webSearchThreshold,
            ov.memorizeThreshold,
            ov.secondaryMemorizeThreshold,
          ].some((v) => typeof v === 'number' && Number.isFinite(v)),
      );
      return {
        id,
        displayName,
        aliases,
        hasOverride,
        overrides: ov ? { ...ov } : {},
      };
    });

    items.sort((a, b) => {
      if (a.hasOverride !== b.hasOverride) return a.hasOverride ? -1 : 1;
      return a.displayName.localeCompare(b.displayName, 'zh-CN');
    });
    return items;
  }

  async setChatEnabled(chatId: string, enabled: boolean): Promise<void> {
    const settings = this.config.getSettings();
    const target = settings.watchChats.find((c) => c.chatId === chatId);
    if (!target) throw new Error(`未找到监听会话: ${chatId}`);
    target.enabled = enabled;
    this.config.saveSettings(settings);
    this.syncWorkers();
    this.logger.info(
      enabled ? `已恢复监听线程` : `已暂停并回收监听线程`,
      { chatId, chatName: target.name },
    );
    this.emitState();
  }

  async removeWatchChat(chatId: string): Promise<void> {
    const settings = this.config.getSettings();
    const idx = settings.watchChats.findIndex((c) => c.chatId === chatId);
    if (idx === -1) throw new Error(`未找到监听会话: ${chatId}`);
    const [removed] = settings.watchChats.splice(idx, 1);
    this.config.saveSettings(settings);
    this.resolvedChats.delete(chatId);
    this.syncWorkers();
    this.logger.info(`已移除监听会话并终止其独立线程`, {
      chatId,
      chatName: removed.name || chatId,
    });
    this.emitState();
  }

  setChatModelOverride(chatId: string, modelOverride: string, effortOverride?: EffortLevel | ''): void {
    const settings = this.config.getSettings();
    const target = settings.watchChats.find((c) => c.chatId === chatId);
    if (!target) throw new Error(`未找到监听会话: ${chatId}`);
    target.modelOverride = modelOverride.trim();
    if (effortOverride !== undefined) {
      target.effortOverride = effortOverride;
    }
    this.config.saveSettings(settings);
    this.syncWorkers();
    this.logger.info(
      `已更新该线程专属模型: ${target.modelOverride || '跟随全局'}${target.effortOverride ? ` (${target.effortOverride})` : ''}`,
      { chatId, chatName: target.name },
    );
    this.emitState();
  }

  clearSecurityAlerts(): void {
    this.securityAlerts = [];
    this.emitState();
  }

  // ============================================================================
  // 工作台审批触发与宿主侧安全执行编排
  // ============================================================================

  approveWorkbenchRequest(
    requestId: string,
    opts: {
      model: string;
      effort: EffortLevel;
      durationMinutes: number;
      maxTurns: number;
      allowNetwork: boolean;
      approvedBy?: string;
    },
  ): { request: WorkbenchApprovalRequest; grant: WorkbenchGrant } {
    const res = this.workbench.approveRequest(requestId, {
      ...opts,
      approvedBy: opts.approvedBy || 'web_admin',
    });
    // Q3：管理员批准后立刻异步自动补跑该私聊最新请求
    void this.triggerApprovedWorkbenchRerun(res.grant.chatId, res.grant);
    return res;
  }

  createManualWorkbenchGrant(opts: {
    chatId: string;
    model: string;
    effort: EffortLevel;
    durationMinutes: number;
    maxTurns: number;
    allowNetwork: boolean;
    triggerNow?: boolean;
    approvedBy?: string;
  }): WorkbenchGrant {
    const watchCfg = this.config.getSettings().watchChats.find((c) => c.chatId === opts.chatId);
    if (!watchCfg || watchCfg.type !== 'direct') {
      throw new Error('仅支持为已配置的私聊会话开启工作台授权');
    }
    const grant = this.workbench.createManualGrant({
      chatId: opts.chatId,
      chatName: watchCfg.name || opts.chatId,
      model: opts.model,
      effort: opts.effort,
      durationMinutes: opts.durationMinutes,
      maxTurns: opts.maxTurns,
      allowNetwork: opts.allowNetwork,
      approvedBy: opts.approvedBy || 'web_admin',
    });
    if (opts.triggerNow) {
      void this.triggerApprovedWorkbenchRerun(grant.chatId, grant);
    }
    return grant;
  }

  private async triggerApprovedWorkbenchRerun(chatId: string, grant: WorkbenchGrant): Promise<void> {
    const handle = this.workers.get(chatId);
    if (!handle) {
      this.logger.warn(`[工作台] 无法自动补跑：私聊线程未运行 (${grant.chatName})`, {
        chatId,
        chatName: grant.chatName,
      });
      return;
    }
    try {
      await this.sendWorkerCommand(chatId, { type: 'run_workbench_approved', grant });
    } catch (err) {
      this.logger.warn(`[工作台] 触发批准自动补跑失败 (${grant.chatName}): ${(err as Error).message}`, {
        chatId,
        chatName: grant.chatName,
      });
    }
  }

  private applyDirectWorkbenchDetection(
    chatId: string,
    p: Record<string, unknown>,
  ): {
    needWorkbench: boolean;
    autoApproved?: boolean;
    grant?: WorkbenchGrant | null;
    activeGrant?: WorkbenchGrant | null;
  } {
    const activeGrant = this.workbench.getActiveValidGrant(chatId);
    if (activeGrant) {
      return { needWorkbench: false, activeGrant };
    }
    const wbCfg = this.config.getWorkbenchSettings();
    if (!wbCfg.enabled) return { needWorkbench: false };
    const watchCfg = this.resolvedChats.get(chatId);
    if (!watchCfg || watchCfg.type !== 'direct' || !watchCfg.enabled || watchCfg.workbenchEnabled === false) {
      return { needWorkbench: false };
    }

    const chatName = String(p.chatName || watchCfg.name || chatId);
    const senderId = String(p.senderId || '');
    const senderName = String(p.senderName || chatName);
    const triggerSummary = String(p.triggerSummary || '').trim();
    const recentMessages = Array.isArray(p.recentMessages) ? p.recentMessages.map(String) : [];
    const attachmentNames = Array.isArray(p.attachmentNames) ? p.attachmentNames.map(String) : [];
    const hasOfficeAttachment = Boolean(p.hasOfficeAttachment);
    const decisionProb = Number(p.decisionProb) || 0;
    const networkRecommended = Boolean(p.networkRecommended);
    const networkProb = Number(p.networkProb) || 0;

    // 管理员免审直通（R-08：强制断网 allowNetwork=false，绝不根据模型建议自动开启外网）
    const adminIds = this.config.getSettings().security?.adminIds;
    if (wbCfg.allowAdminAutoApprove && isConfiguredAdmin(senderId, adminIds)) {
      const grant = this.workbench.createManualGrant({
        chatId,
        chatName,
        model: wbCfg.defaultModel || this.config.getSettings().agy.model,
        effort: wbCfg.defaultEffort,
        durationMinutes: wbCfg.defaultDurationMinutes,
        maxTurns: wbCfg.defaultMaxTurns,
        allowNetwork: false,
        approvedBy: 'admin_auto_no_passkey',
      });
      this.logger.warn(
        `[工作台] 管理员免审直通（绕过 Passkey，已强制断网）：自动批准 ${chatName} (${grant.model}/${grant.effort})`,
        { chatId, chatName },
      );
      return { needWorkbench: true, autoApproved: true, grant };
    }

    const { isNew } = this.workbench.upsertPendingRequest({
      chatId,
      chatName,
      senderId,
      senderName,
      triggerSummary,
      recentMessages,
      attachmentNames,
      hasOfficeAttachment,
      decisionProb,
      networkRecommended,
      networkProb,
    });

    if (isNew) {
      const waitNotice =
        '收到啦，这个处理文件/写稿的任务需要启用独立工作台，我已经向管理员发出了临时授权提醒，等管理员在后台通过验证批准后会马上帮你处理~';
      void this.wx
        .sendText(chatId, waitNotice)
        .then(() => {
          const workerHandle = this.workers.get(chatId);
          if (workerHandle) {
            return this.sendWorkerCommand(chatId, {
              type: 'record_manual_outgoing',
              text: waitNotice,
            }).catch(() => undefined);
          }
          return undefined;
        })
        .catch((err) => {
          this.logger.warn(
            `[工作台] 向私聊用户发送等待审批提示失败 (${chatName}): ${(err as Error).message}`,
            { chatId, chatName },
          );
        });
    }

    return { needWorkbench: true, autoApproved: false };
  }

  private async checkWorkbenchForDirectChat(
    chatId: string,
    payload: Record<string, unknown>,
  ): Promise<{
    needWorkbench: boolean;
    autoApproved?: boolean;
    grant?: WorkbenchGrant | null;
    activeGrant?: WorkbenchGrant | null;
  }> {
    const activeGrant = this.workbench.getActiveValidGrant(chatId);
    if (activeGrant) {
      return { needWorkbench: false, activeGrant };
    }
    const wbCfg = this.config.getWorkbenchSettings();
    if (!wbCfg.enabled) return { needWorkbench: false };
    const watchCfg = this.resolvedChats.get(chatId);
    if (!watchCfg || watchCfg.type !== 'direct' || !watchCfg.enabled || watchCfg.workbenchEnabled === false) {
      return { needWorkbench: false };
    }

    if (!this.memoryWorker) {
      this.spawnMemoryWorker();
    }
    if (!this.memoryWorker) {
      return { needWorkbench: false };
    }

    const reqId = `wbc_${Date.now()}_${++this.wbCheckSeq}`;
    const verdict = await new Promise<{ needWorkbench: boolean; payload?: Record<string, unknown> }>(
      (resolve) => {
        const timer = setTimeout(() => {
          this.pendingWbChecks.delete(reqId);
          resolve({ needWorkbench: false });
        }, 14000);
        this.pendingWbChecks.set(reqId, { resolve, timer });
        this.memoryWorker!.postMessage({
          type: 'check_workbench',
          reqId,
          chatId,
          chatName: watchCfg.name || chatId,
          senderId: String(payload.senderId || ''),
          senderName: String(payload.senderName || watchCfg.name || chatId),
          latestText: String(payload.latestText || ''),
          attachmentNames: Array.isArray(payload.attachmentNames) ? payload.attachmentNames : [],
          hasOfficeAttachment: Boolean(payload.hasOfficeAttachment),
        });
      },
    );

    if (!verdict.needWorkbench || !verdict.payload) {
      return { needWorkbench: false };
    }

    const p = verdict.payload;
    return this.applyDirectWorkbenchDetection(chatId, {
      ...p,
      senderId: p.senderId ?? payload.senderId,
      senderName: p.senderName ?? payload.senderName,
    });
  }

  private async executeWorkbenchTurnForChat(
    chatId: string,
    payload: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    response: string;
    deliverables: Array<{ displayName: string; relativePath: string }>;
    blockedFiles: Array<{ displayName: string; reason: string }>;
    model: string;
    effort: EffortLevel;
    remainingTurns: number;
    durationSeconds: number;
    error?: string;
    chargeTurn: boolean;
  }> {
    const grant = this.workbench.getActiveValidGrant(chatId);
    if (!grant) {
      throw new Error('当前私聊工作台临时授权已失效或轮数已用尽');
    }
    const watchCfg = this.resolvedChats.get(chatId);
    const chatName = watchCfg?.name || grant.chatName || chatId;
    const wbCfg = this.config.getWorkbenchSettings();

    let runCtx: Awaited<ReturnType<WorkbenchManager['createRunContext']>> | null = null;
    const originalNameMap = new Map<string, string>();
    const inboxCopied: string[] = [];

    try {
      const promptPreview = String(payload.prompt || '').trim().slice(0, 260);
      runCtx = await this.workbench.createRunContext(chatId, chatName, grant, promptPreview);
      // 1. 将私聊附件安全复制到该私聊专属的 6h 工作台 /workspace/inbox/
      const attachments = Array.isArray(payload.attachments)
        ? (payload.attachments as Array<{ absolutePath?: string; filename?: string }>)
        : [];
      const chatSandboxRoot = ensureIsolatedSandboxDir(this.config.rootDir, chatId);
      const inboxDir = path.join(runCtx.workspaceDir, 'inbox');

      for (const att of attachments) {
        if (!att?.absolutePath) continue;
        try {
          const verifiedSrc = assertRegularFileInSandbox(chatSandboxRoot, att.absolutePath);
          fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
          const rawName = (att.filename || path.basename(verifiedSrc)).replace(/[<>:"/\\|?*]/g, '_');
          const safeName = rawName || `file_${Date.now()}`;
          const destPath = path.join(inboxDir, safeName);
          fs.copyFileSync(verifiedSrc, destPath);
          originalNameMap.set(path.resolve(destPath), safeName);
          inboxCopied.push(`inbox/${safeName}`);
        } catch {
          // 跳过非法或不存在的附件路径
        }
      }

      sanitizeSandboxTree(runCtx.workspaceDir, { removeUnsafe: true });
      const beforeSnapshot = snapshotWorkbenchWorkspace(runCtx.workspaceDir);

      // 2. 构造工作台专属安全执行提示词（系统提示词独立走 systemPrompt 通道，首次及变更后自动注入）
      const wbSysPrompt = wbCfg.systemPromptEnabled !== false ? this.config.getWorkbenchSystemPrompt().trim() : '';
      const wbSysPromptHash = wbSysPrompt
        ? crypto.createHash('sha256').update(wbSysPrompt).digest('hex').slice(0, 16)
        : '';
      const shouldInjectSysPrompt = Boolean(
        wbSysPrompt && (!grant.conversationId || grant.systemPromptHash !== wbSysPromptHash),
      );
      const userTaskPrompt = String(payload.prompt || '').trim();
      const inboxNote =
        inboxCopied.length > 0
          ? `\n【本次已导入工作区的文件】\n${inboxCopied.map((p) => `- /workspace/${p}`).join('\n')}\n`
          : '';
      const existingFiles = this.workbench
        .listSandboxFiles(chatId)
        .slice(0, 30)
        .map((f) => `- /workspace/${f.relativePath} (${(f.size / 1024).toFixed(1)} KB)`);
      const existingNote =
        existingFiles.length > 0
          ? `\n【当前 6 小时工作区已有文件】\n${existingFiles.join('\n')}\n`
          : '';

      const workbenchPrompt = [
        '【工作台安全与交付规则（宿主强制执行）】',
        '1. 你正运行在管理员临时授权的独立工作台沙箱中，工作区目录为当前目录（/workspace）。',
        '2. 如需执行 Python/Node/LibreOffice/Pandoc 等排版或文档处理命令，请调用 MCP 工具 `workbench_exec`。',
        `3. 当前沙箱外网策略：${grant.allowNetwork ? '已开启受控公网代理（仅公网 80/443，严禁内网）' : '完全断网（仅使用预装工具链离线处理）'}。`,
        '4. 请把所有中间脚本、临时文件、渲染预览图写入 `/tmp/` 或 `/workspace/_tmp/`；把需要自动回传给用户的最终交付文档（如 .docx/.pptx/.xlsx/.pdf/.md/.png 等）直接保存在 `/workspace/` 根目录或清晰子目录下（不要放在 `_tmp/` 或隐藏目录）。',
        '5. 如果需要生成或排版 Word/PPT/PDF，完成后建议用 python 检查文档结构（或用 libreoffice/pdftoppm 在 /tmp 下做核验），确保格式整洁、中文字体正常、无报错。',
        '6. 最终给用户的回复请简洁清晰，说明已完成的处理内容与交付文件名（宿主会自动将新建或修改的交付文件作为微信附件回传）。',
        inboxNote,
        existingNote,
        '【本次私聊任务上下文与用户要求】',
        userTaskPrompt,
      ]
        .filter(Boolean)
        .join('\n');

      // 3. 启动双层隔离工作台 agy 执行（实时流式回传思维链与工具调用轨迹）
      const agyRes = await this.agy.runWorkbenchPrompt({
        prompt: workbenchPrompt,
        systemPrompt: shouldInjectSysPrompt ? wbSysPrompt : undefined,
        workspaceDir: runCtx.workspaceDir,
        privateHomeDir: runCtx.privateHomeDir,
        mcpSocketPath: runCtx.mcpSocketPath,
        mcpAuthToken: runCtx.mcpAuthToken,
        conversationId: grant.conversationId,
        model: grant.model,
        effort: grant.effort,
        timeoutSeconds: wbCfg.turnTimeoutSeconds,
        signal: runCtx.abortController.signal,
        onStreamEvent: (evt) => runCtx?.onAgyStreamEvent(evt),
      });

      this.store.recordAgyUsage(
        agyRes.usage.input_tokens,
        agyRes.usage.output_tokens,
        agyRes.usage.total_tokens,
      );
      this.metrics.recordEngineCall('agy');
      if ((agyRes.usage.output_tokens ?? 0) > 0 && (agyRes.durationSeconds ?? 0) > 0) {
        const wbOutTok = agyRes.usage.output_tokens ?? 0;
        const wbDurMs = Math.round(agyRes.durationSeconds * 1000);
        this.store.recordOutputSpeed('agy', wbOutTok, wbDurMs);
        this.metrics.recordOutputSpeed('agy', wbOutTok, wbDurMs);
        this.emitState();
      }

      // 4. 对比前后快照筛选安全交付文件并自动回传
      const postSanitize = sanitizeSandboxTree(runCtx.workspaceDir, { removeUnsafe: true });
      if (postSanitize.rejected.length > 0) {
        this.recordSecurityAlert(
          'sandbox_violation',
          `[工作台] 检测到沙箱内非法符号链接/特殊文件并已清除: ${postSanitize.rejected.join(', ')}`,
          { chatId, chatName },
        );
      }
      const diff = diffWorkbenchDeliverables(runCtx.workspaceDir, beforeSnapshot, originalNameMap);

      for (const blk of diff.blocked) {
        this.recordSecurityAlert(
          'active_attachment_blocked',
          `[工作台] 已拦截不允许自动回传的文件: ${blk.displayName} (${blk.reason})`,
          { chatId, chatName, detail: `path=${blk.relativePath}, mime=${blk.detectedMime}` },
        );
      }

      const sentDeliverables: Array<{ displayName: string; relativePath: string }> = [];
      for (const file of diff.allowed) {
        try {
          const verified = assertRegularFileInSandbox(runCtx.workspaceDir, file.absolutePath);
          const check = validateOutboundAttachment(verified, file.displayName);
          if (!check.allowed) continue;
          // 如文件名需要展示友好名，复制到 _outbox 中转发送（不污染主工作区）
          const outboxDir = path.join(runCtx.workspaceDir, '_outbox');
          fs.mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
          const staged = path.join(outboxDir, file.displayName);
          fs.copyFileSync(verified, staged);
          await this.wx.sendFile(chatId, staged);
          sentDeliverables.push({
            displayName: file.displayName,
            relativePath: file.relativePath,
          });
        } catch (err) {
          this.logger.warn(`[工作台] 回传交付附件失败 (${file.displayName}): ${(err as Error).message}`, {
            chatId,
            chatName,
          });
        }
      }

      // 5. 仅在任务成功完成时扣减本轮授权次数（Q13），并记录已注入的系统提示词哈希
      const updatedGrant = this.workbench.consumeGrantTurn(
        chatId,
        grant.id,
        agyRes.conversationId,
        wbSysPromptHash || null,
      );
      const remainingTurns = updatedGrant ? Math.max(0, updatedGrant.maxTurns - updatedGrant.usedTurns) : 0;

      this.workbench.recordAudit(
        chatId,
        chatName,
        'run_finished',
        `工作台本轮完成（耗时 ${agyRes.durationSeconds.toFixed(1)}s，自动回传 ${sentDeliverables.length} 个文件，剩余 ${remainingTurns} 轮）`,
        {
          ok: true,
          detail: sentDeliverables.map((d) => d.displayName).join('、') || undefined,
        },
      );
      runCtx.finishRunRecord({
        status: 'completed',
        conversationId: agyRes.conversationId || grant.conversationId,
        durationSeconds: agyRes.durationSeconds,
        deliverables: sentDeliverables,
        usage: {
          input_tokens: agyRes.usage.input_tokens,
          output_tokens: agyRes.usage.output_tokens,
          thinking_tokens: agyRes.usage.thinking_tokens,
          total_tokens: agyRes.usage.total_tokens,
        },
      });

      return {
        ok: true,
        response: agyRes.response || (sentDeliverables.length > 0 ? '文件已经帮你处理好并发过去啦，请查收~' : '工作台任务已完成。'),
        deliverables: sentDeliverables,
        blockedFiles: diff.blocked.map((b) => ({ displayName: b.displayName, reason: b.reason })),
        model: grant.model,
        effort: grant.effort,
        remainingTurns,
        durationSeconds: agyRes.durationSeconds,
        chargeTurn: true,
      };
    } catch (err) {
      const errMsg = (err as Error).message;
      const isSecurityViolation = err instanceof DisallowedToolCallError;
      if (isSecurityViolation) {
        this.recordSecurityAlert(
          'disallowed_tool_blocked',
          `[工作台安全拦截] 检测到越权调用原生终端/禁用工具 (${err.toolName})，已强制中止`,
          { chatId, chatName, detail: errMsg },
        );
      }
      this.logger.error(`[工作台异常] ${chatName} (${grant.model}/${grant.effort}): ${errMsg}`, {
        chatId,
        chatName,
        detail: errMsg,
      });
      this.workbench.recordRunError(
        chatId,
        chatName,
        grant.model,
        grant.effort,
        errMsg,
        isSecurityViolation,
      );
      this.workbench.recordAudit(
        chatId,
        chatName,
        'run_finished',
        `工作台执行异常（未扣减轮数）：${errMsg.slice(0, 180)}`,
        { ok: false, detail: errMsg },
      );
      runCtx?.finishRunRecord({
        status: runCtx.abortController.signal.aborted ? 'aborted' : 'failed',
        error: errMsg,
      });
      return {
        ok: false,
        response: '',
        deliverables: [],
        blockedFiles: [],
        model: grant.model,
        effort: grant.effort,
        remainingTurns: Math.max(0, grant.maxTurns - grant.usedTurns),
        durationSeconds: 0,
        error: errMsg,
        chargeTurn: false,
      };
    } finally {
      if (runCtx) {
        await runCtx.cleanup();
      }
    }
  }
}
