import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { AgyFastReplyPool, type AgyClient } from './agyClient.js';
import type { AiStudioClient } from './aiStudioClient.js';
import { cleanExpiredSandboxCache, msUntilNextLocalTime, type CacheCleanupResult } from './cacheCleaner.js';
import type { ConfigManager } from './config.js';
import type { GeminiDecisionClient } from './decisionClient.js';
import type { DshClient } from './dshClient.js';
import type { GeminiLiveClient } from './geminiLiveClient.js';
import { IdentityStore } from './identityStore.js';
import { sanitizeOutboundGroundingLinks } from './linkSafety.js';
import type { BotLogger } from './logger.js';
import { DiaryMemoryStore } from './memoryStore.js';
import { isEmptyMentionMessage, isMentioningSelf } from './mentionUtils.js';
import {
  assertPathInsideRoot,
  assertRegularFileInSandbox,
  ensureIsolatedSandboxDir,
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
  WatchChatConfig,
  WxMe,
  WxMessage,
} from './types.js';
import { WxClient, type IncomingWxEvent } from './wxClient.js';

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
  private readonly fastReplyPool: AgyFastReplyPool;
  private readonly memoryStore: DiaryMemoryStore;
  private readonly identityStore: IdentityStore;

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
  private securityAlerts: SecurityAlert[] = [];
  private cmdSeq = 0;
  private alertSeq = 0;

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
    this.geminiLive = geminiLive;
    this.fastReplyPool = new AgyFastReplyPool(agy, config, logger, () => this.emitState());
    this.memoryStore = new DiaryMemoryStore(config.rootDir);
    this.identityStore = new IdentityStore(config.rootDir);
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
  }

  private startCacheCleanupScheduler(fromDate = new Date()): void {
    if (this.cacheCleanupTimer) {
      clearTimeout(this.cacheCleanupTimer);
      this.cacheCleanupTimer = null;
    }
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
    const isolatedRoot = path.join(this.config.rootDir, 'data', 'agent-sandboxes');
    const retentionDays = Math.max(1, Number(settings.media?.cacheRetentionDays ?? 14));
    const total: CacheCleanupResult = { deletedFiles: 0, deletedDirs: 0, freedBytes: 0 };

    // 清理旧公共沙箱
    const legacyRes = cleanExpiredSandboxCache(legacySandboxDir, retentionDays);
    total.deletedFiles += legacyRes.deletedFiles;
    total.deletedDirs += legacyRes.deletedDirs;
    total.freedBytes += legacyRes.freedBytes;

    // 清理各会话隔离沙箱目录
    if (fs.existsSync(isolatedRoot)) {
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

    return { ...total, retentionDays, sandboxDir: isolatedRoot };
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
        } else if (kind === 'agy') {
          this.store.recordAgyUsage(d.inputTokens, d.outputTokens, d.totalTokens);
        } else if (kind === 'aistudio') {
          this.store.recordAiStudioUsage(d.inputTokens, d.outputTokens, d.totalTokens);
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
        } else if (kind === 'dsh') {
          this.store.recordDshUsage(d.inputTokens, d.outputTokens, d.totalTokens, d.credits);
        } else if (kind === 'aistudio') {
          this.store.recordAiStudioUsage(d.inputTokens, d.outputTokens, d.totalTokens);
        } else if (kind === 'decision') {
          this.store.recordDecisionUsage(d.inputTokens, d.durationMs);
        }
        this.emitState();
        break;
      }

      case 'reply_latency': {
        const backend = (msg.backend as BackendKind) || 'agy';
        const durationMs = Number(msg.durationMs) || 0;
        if (durationMs > 0) {
          this.store.recordReplyLatency(backend, durationMs);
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
    this.wx.startWatch((evt) => {
      void this.handleIncomingWatchEvent(evt);
    });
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
  }

  async reloadConfig(): Promise<void> {
    const { settings } = this.config.reload();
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
        sessions.push(this.store.getOrCreateSession(cfg.chatId, cfg.name || cfg.chatId, cfg.type));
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
    if (!this.rememberProcessed(evt.messageId)) return;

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
}
