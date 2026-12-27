import fs from 'node:fs';
import path from 'node:path';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import type { AgyPromptResult } from './agyClient.js';
import { AiStudioClient, type AiStudioImageAttachment } from './aiStudioClient.js';
import { ConfigManager } from './config.js';
import { GeminiDecisionClient } from './decisionClient.js';
import { IdentityStore } from './identityStore.js';
import { MemoryDreamer } from './memoryDreamer.js';
import { HybridMemoryRetriever } from './memoryEmbedding.js';
import { MemoryExtractor } from './memoryExtractor.js';
import { DiaryMemoryStore } from './memoryStore.js';
import { resolveEffectiveMemoryThresholds } from './thresholdResolver.js';
import type {
  DreamingRunSummary,
  HistoryRecord,
  LogLevel,
  WatchChatConfig,
  WxMe,
} from './types.js';

if (!parentPort) {
  throw new Error('memoryWorker.ts 只能在 worker_threads 中运行');
}

const port = parentPort;

interface MemoryWorkerInitData {
  rootDir: string;
  running: boolean;
  chats: WatchChatConfig[];
  me: WxMe | null;
}

function formatTimeHms(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function localDateKey(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

class MemoryWorkerRunner {
  private readonly init = workerData as MemoryWorkerInitData;
  private readonly rootDir = this.init.rootDir;
  private readonly config = new ConfigManager(this.rootDir);
  private readonly decision = new GeminiDecisionClient(this.config);
  private readonly aiStudio = new AiStudioClient(this.config);
  private readonly memoryStore = new DiaryMemoryStore(this.rootDir);
  private readonly identityStore = new IdentityStore(this.rootDir);
  private readonly retriever = new HybridMemoryRetriever(this.rootDir, this.config);
  private readonly extractor: MemoryExtractor;
  private readonly dreamer: MemoryDreamer;

  private running = Boolean(this.init.running);
  private chats: WatchChatConfig[] = Array.isArray(this.init.chats) ? this.init.chats : [];
  private me: WxMe | null = this.init.me ?? null;

  private lastScannedTs = new Map<string, number>();
  private directIdleTimers = new Map<string, NodeJS.Timeout>();
  private directPendingMsgIds = new Map<string, Set<string>>();
  private scanTimer: NodeJS.Timeout | null = null;
  private dreamingTickTimer: NodeJS.Timeout | null = null;
  private scanning = false;
  private dreamingRunning = false;
  private workbenchCheckingChats = new Set<string>();

  private rpcSeq = 0;
  private pendingRpcs = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  constructor() {
    this.extractor = new MemoryExtractor({
      rootDir: this.rootDir,
      config: this.config,
      memoryStore: this.memoryStore,
      retriever: this.retriever,
      identityStore: this.identityStore,
      onLog: (level, msg, chatId, chatName) => this.emitLog(level, msg, { chatId, chatName }),
    });
    this.dreamer = new MemoryDreamer({
      rootDir: this.rootDir,
      config: this.config,
      memoryStore: this.memoryStore,
      retriever: this.retriever,
      identityStore: this.identityStore,
      onLog: (level, msg, chatId, chatName) => this.emitLog(level, msg, { chatId, chatName }),
    });

    const now = Date.now();
    for (const c of this.chats) {
      if (c.chatId) {
        this.lastScannedTs.set(c.chatId, now);
      }
    }
    port.postMessage({ type: 'ready', threadId });
    this.scheduleNextScan();
    this.startDreamingClock();
  }

  private getScanIntervalSeconds(): number {
    const raw = Number(this.config.getSettings().memory?.scanIntervalSeconds ?? 120);
    if (!Number.isFinite(raw)) return 120;
    return Math.max(15, Math.floor(raw));
  }

  private clearScanTimer(): void {
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
  }

  private scheduleNextScan(): void {
    this.clearScanTimer();
    if (!this.running) return;
    const intervalSec = this.getScanIntervalSeconds();
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      void this.runScanCycle().finally(() => {
        if (this.running) this.scheduleNextScan();
      });
    }, intervalSec * 1000);
  }

  private startDreamingClock(): void {
    if (this.dreamingTickTimer) {
      clearInterval(this.dreamingTickTimer);
      this.dreamingTickTimer = null;
    }
    this.dreamingTickTimer = setInterval(() => {
      if (!this.running || this.dreamingRunning) return;
      void this.checkScheduledDreaming();
    }, 60_000);
    this.dreamingTickTimer.unref?.();
  }

  private emitLog(
    level: LogLevel,
    summary: string,
    extra?: { chatId?: string; chatName?: string; detail?: unknown },
  ): void {
    port.postMessage({
      type: 'log',
      level,
      summary,
      chatId: extra?.chatId,
      chatName: extra?.chatName,
      detail: extra?.detail,
    });
  }

  private emitUsage(
    kind: 'decision' | 'agy' | 'aistudio',
    data: { inputTokens?: number; outputTokens?: number; totalTokens?: number; durationMs?: number },
  ): void {
    port.postMessage({ type: 'usage_delta', kind, data });
  }

  private callHost<T>(method: string, payload: Record<string, unknown>): Promise<T> {
    const reqId = `mem${threadId}-${++this.rpcSeq}`;
    return new Promise<T>((resolve, reject) => {
      this.pendingRpcs.set(reqId, { resolve: (v) => resolve(v as T), reject });
      port.postMessage({ type: 'host_rpc', reqId, method, payload });
    });
  }

  private loadHistory(chatId: string): HistoryRecord[] {
    const safe = chatId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filePath = path.join(this.rootDir, 'data', 'history', `${safe}.json`);
    if (!fs.existsSync(filePath)) return [];
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as HistoryRecord[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private buildOnlineLlmRunner(chatId: string) {
    const memCfg = this.config.getSettings().memory;
    const useAiStudio = memCfg?.autoExtractProvider !== 'agy_only' && this.aiStudio.isReady();
    return {
      useAiStudio,
      runLlm: async (p: { prompt: string; images?: AiStudioImageAttachment[]; timeoutSeconds?: number }) => {
        if (useAiStudio) {
          const res = await this.aiStudio.runPrompt({
            prompt: p.prompt,
            images: p.images,
            timeoutSeconds: p.timeoutSeconds ?? 35,
          });
          this.emitUsage('aistudio', res.usage);
          return res.response.trim();
        }
        const res = await this.callHost<AgyPromptResult>('fast_reply_agy', {
          prompt: p.prompt,
          chatId,
          timeoutSeconds: p.timeoutSeconds ?? 45,
        });
        this.emitUsage('agy', {
          inputTokens: res.usage.input_tokens ?? 0,
          outputTokens: res.usage.output_tokens ?? 0,
          totalTokens: res.usage.total_tokens ?? 0,
        });
        return (res.response || '').trim();
      },
    };
  }

  private collectWindowImages(records: HistoryRecord[]): AiStudioImageAttachment[] {
    const images: AiStudioImageAttachment[] = [];
    const seen = new Set<string>();
    for (const r of records) {
      if (
        r.mediaAbsolutePath &&
        (r.mediaKind === 'image' || r.mediaKind === 'sticker') &&
        !seen.has(r.mediaAbsolutePath) &&
        fs.existsSync(r.mediaAbsolutePath)
      ) {
        seen.add(r.mediaAbsolutePath);
        images.push({
          absolutePath: r.mediaAbsolutePath,
          mimeType: r.mediaMimeType || 'image/png',
        });
      }
    }
    return images;
  }

  private async evaluateAndExtractBatch(
    chat: WatchChatConfig,
    records: HistoryRecord[],
    sourceTag: string,
  ): Promise<void> {
    const memCfg = this.config.getSettings().memory;
    if (!memCfg || memCfg.enabled !== true || records.length === 0) return;
    if (!this.decision.isReady()) return;

    const unprocessed = this.extractor.watermarks.filterUnprocessed(chat.chatId, records);
    if (unprocessed.length === 0) return;

    const myNick = this.me?.nickname || '哈基米猫猫';
    const windowImages = this.collectWindowImages(unprocessed);
    const transcriptLines = unprocessed.map((r) => {
      if (r.direction !== 'outgoing') {
        this.identityStore.record(r.senderId, r.senderName);
      }
      const who =
        r.direction === 'outgoing'
          ? `我(${myNick})`
          : this.identityStore.formatDisplayName(r.senderId, r.senderName);
      return `[${formatTimeHms(r.timestamp)}] ${who}: ${r.text}`;
    });

    const incomingSenderIds = unprocessed
      .filter((r) => r.direction !== 'outgoing')
      .map((r) => r.senderId);
    const effMemTh = resolveEffectiveMemoryThresholds(
      chat,
      incomingSenderIds,
      memCfg.memorizeThreshold ?? 0.67,
      memCfg.secondaryMemorizeThreshold ?? 0.43,
      this.me?.username,
    );

    const contextText = [
      `会话类型：${chat.type === 'group' ? `微信群「${chat.name}」` : `私聊「${chat.name}」`}`,
      `触发来源：${sourceTag}（共 ${unprocessed.length} 条${windowImages.length > 0 ? `，附带 ${windowImages.length} 张图片/表情包` : ''}）`,
      '',
      '【聊天记录】',
      transcriptLines.join('\n'),
    ].join('\n');

    try {
      const disableLongTerm = memCfg.disableLongTermMemory === true;
      const res = await this.decision.evaluate({
        contextText,
        images: windowImages,
        askChimeIn: false,
        askWebSearch: false,
        askMemorize: true,
        askSecondaryTtl: true,
        disableLongTermMemory: disableLongTerm,
        overrideMemorizeThreshold: effMemTh.memorizeThreshold,
        overrideSecondaryMemorizeThreshold: effMemTh.secondaryMemorizeThreshold,
        overrideSecondaryMaxTtlHours: memCfg.secondaryTtlHours ?? 72,
      });
      this.emitUsage('decision', {
        inputTokens: res.inputTokens ?? 0,
        durationMs: res.durationMs,
      });

      const ltPct = disableLongTerm
        ? '已停用'
        : res.longTermMemorizeProb !== undefined
          ? `${(res.longTermMemorizeProb * 100).toFixed(1)}%`
          : '-';
      const pct = ((res.memorizeProb ?? 0) * 100).toFixed(1);
      const effectiveTier =
        disableLongTerm && res.shouldMemorize ? 'secondary' : res.memoryTier;
      const actionLabel =
        effectiveTier === 'long_term'
          ? 'Mem0 提炼长期记忆'
          : effectiveTier === 'secondary'
            ? `Mem0 提炼近期动态(TTL=${res.secondaryTtlHours ?? memCfg.secondaryTtlHours ?? 72}h)`
            : '忽略';
      this.emitLog(
        'decision',
        `[记忆线程 #${threadId} | ${sourceTag} | ${res.model} | ${res.durationMs}ms] ${unprocessed.length} 条 | 长期 ${ltPct} / 总 ${pct}% → ${actionLabel}`,
        { chatId: chat.chatId, chatName: chat.name, detail: res },
      );

      if (res.shouldMemorize && (effectiveTier === 'long_term' || effectiveTier === 'secondary')) {
        const llm = this.buildOnlineLlmRunner(chat.chatId);
        await this.extractor.extractFromRecords({
          chat,
          records: unprocessed,
          tier: effectiveTier,
          ttlHours: res.secondaryTtlHours,
          myNick,
          images: windowImages,
          useAiStudioImages: llm.useAiStudio,
          runLlm: llm.runLlm,
          sourceTag,
          skipWatermarkFilter: true,
        });
      } else {
        // 未达记忆阈值，同样推进水位避免下次巡检重复打分
        const maxTs = Math.max(...unprocessed.map((r) => r.timestamp || 0));
        this.extractor.watermarks.markProcessed(
          chat.chatId,
          unprocessed.map((r) => r.id).filter(Boolean),
          maxTs,
        );
      }
    } catch (err) {
      this.emitLog(
        'warn',
        `[记忆线程 #${threadId} | ${sourceTag}] 评估/提炼失败: ${(err as Error).message}`,
        { chatId: chat.chatId, chatName: chat.name },
      );
    }
  }

  /**
   * 群聊被 @ 实时触发提取（仅处理未被水位标记的该轮消息及紧邻前文）。
   */
  private async handleTriggerMentionExtract(msg: Record<string, unknown>): Promise<void> {
    if (!this.running) return;
    const chatId = String(msg.chatId || '').trim();
    const messageIds = Array.isArray(msg.messageIds) ? msg.messageIds.map(String) : [];
    const chat = this.chats.find((c) => c.chatId === chatId);
    if (!chat || !chat.enabled || messageIds.length === 0) return;

    const idSet = new Set(messageIds);
    const history = this.loadHistory(chatId);
    const targetRecords = history.filter((r) => idSet.has(r.id));
    if (targetRecords.length === 0) return;

    await this.evaluateAndExtractBatch(chat, targetRecords, '群聊@实时');
  }

  /**
   * 私聊短静默聚合触发（停顿 60~90 秒无新消息，或攒够 N 条立即整段提取）。
   */
  private handleNotifyDirectActivity(msg: Record<string, unknown>): void {
    if (!this.running) return;
    const chatId = String(msg.chatId || '').trim();
    const chat = this.chats.find((c) => c.chatId === chatId && c.type === 'direct');
    if (!chat || !chat.enabled) return;

    const msgIds = Array.isArray(msg.messageIds) ? msg.messageIds.map(String).filter(Boolean) : [];
    const pendingSet = this.directPendingMsgIds.get(chatId) || new Set<string>();
    for (const id of msgIds) pendingSet.add(id);
    this.directPendingMsgIds.set(chatId, pendingSet);

    const memCfg = this.config.getSettings().memory;
    const idleSec = Math.max(15, Math.min(600, Number(memCfg?.directIdleExtractSeconds ?? 75)));
    const maxBatch = Math.max(3, Math.min(100, Number(memCfg?.directMaxBatchMessages ?? 20)));

    const prevTimer = this.directIdleTimers.get(chatId);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.directIdleTimers.delete(chatId);
    }

    const flush = () => {
      this.directIdleTimers.delete(chatId);
      const ids = Array.from(this.directPendingMsgIds.get(chatId) || []);
      this.directPendingMsgIds.delete(chatId);
      const history = this.loadHistory(chatId);
      const records =
        ids.length > 0
          ? history.filter((r) => ids.includes(r.id))
          : history.filter((r) => r.timestamp > this.extractor.watermarks.getLastTs(chatId));
      if (records.length > 0) {
        void this.evaluateAndExtractBatch(chat, records, '私聊静默聚合');
      }
    };

    if (pendingSet.size >= maxBatch) {
      flush();
      return;
    }

    const timer = setTimeout(flush, idleSec * 1000);
    timer.unref?.();
    this.directIdleTimers.set(chatId, timer);
  }

  /**
   * 群聊后台定时巡检补漏（私聊走短静默聚合，不再在这里重复切片）。
   */
  private async runScanCycle(): Promise<void> {
    if (this.scanning || !this.running) return;
    this.scanning = true;
    try {
      try {
        this.config.reload();
      } catch {
        // ignore transient reload error
      }
      const memCfg = this.config.getSettings().memory;
      if (!memCfg || memCfg.enabled !== true) return;
      this.purgeExpiredAcrossScopes();
      if (!this.decision.isReady()) return;

      const intervalMs = this.getScanIntervalSeconds() * 1000;
      for (const chat of this.chats) {
        if (!this.running) break;
        if (!chat.enabled || !chat.chatId) continue;
        // 私聊统一走短静默聚合触发，后台巡检仅负责群聊普通消息补漏
        if (chat.type === 'direct') continue;

        const now = Date.now();
        const sinceTs = this.lastScannedTs.get(chat.chatId) ?? now - intervalMs;
        const history = this.loadHistory(chat.chatId);
        const windowRecords = history
          .filter((r) => r.timestamp > sinceTs && r.timestamp <= now)
          .sort((a, b) => a.timestamp - b.timestamp);

        const nextWatermark =
          windowRecords.length > 0
            ? Math.max(now, windowRecords[windowRecords.length - 1].timestamp)
            : now;
        this.lastScannedTs.set(chat.chatId, nextWatermark);

        if (windowRecords.length === 0) continue;
        await this.evaluateAndExtractBatch(chat, windowRecords, '群聊定时补漏');
      }
    } finally {
      this.scanning = false;
    }
  }

  private purgeExpiredAcrossScopes(): void {
    const scopes = new Map<string, string>();
    scopes.set('global', '全局核心记忆');
    for (const c of this.chats) {
      if (c.chatId) scopes.set(c.chatId, c.name || c.chatId);
    }
    for (const s of this.memoryStore.listKnownChatScopes()) {
      if (!scopes.has(s.scope)) {
        scopes.set(s.scope, this.resolveScopeLabel(s.scope));
      }
    }
    for (const [scope, label] of scopes.entries()) {
      const removed = this.memoryStore.purgeExpiredEntries(scope, label);
      if (removed > 0) {
        this.emitLog('info', `[近期动态清理] ${label}: 已清理 ${removed} 条过期条目`, {
          chatId: scope === 'global' ? undefined : scope,
          chatName: label,
        });
      }
    }
  }

  private resolveScopeLabel(scope: string): string {
    if (scope === 'global') return '全局核心记忆';
    const matched = this.chats.find(
      (c) => c.chatId && c.chatId.replace(/[^a-zA-Z0-9_-]/g, '_') === scope,
    );
    if (matched?.name) return matched.name;
    return this.memoryStore.getDiaryHeaderLabel(scope) || scope;
  }

  private async checkScheduledDreaming(): Promise<void> {
    try {
      this.config.reload();
    } catch {
      // ignore
    }
    const memCfg = this.config.getSettings().memory;
    if (!memCfg || memCfg.enabled !== true) return;
    const dreamingEnabled =
      memCfg.dreamingEnabled !== undefined
        ? memCfg.dreamingEnabled
        : memCfg.dailyOrganizeEnabled !== false;
    if (!dreamingEnabled) return;

    const now = new Date();
    const targetHour = Number.isFinite(memCfg.dreamingHour) ? Number(memCfg.dreamingHour) : 4;
    const targetMinute = Number.isFinite(memCfg.dreamingMinute) ? Number(memCfg.dreamingMinute) : 0;
    const curMinutes = now.getHours() * 60 + now.getMinutes();
    const targetMinutes = targetHour * 60 + targetMinute;
    const today = localDateKey(now);

    if (curMinutes < targetMinutes) return;
    if (this.memoryStore.getLastOrganizedDate() === today) return;

    await this.executeDreaming('scheduled');
    this.memoryStore.setLastOrganizedDate(today);
  }

  private async executeDreaming(
    trigger: 'scheduled' | 'manual',
    targetScope?: string,
  ): Promise<DreamingRunSummary> {
    if (this.dreamingRunning) {
      throw new Error('Dreaming 巩固任务正在执行中，请稍候再试');
    }
    this.dreamingRunning = true;
    try {
      try {
        this.config.reload();
      } catch {
        // ignore
      }
      const scopesMap = new Map<string, { scope: string; label: string; chatType?: 'group' | 'direct' }>();
      for (const c of this.chats) {
        if (c.chatId) {
          scopesMap.set(c.chatId, { scope: c.chatId, label: c.name || c.chatId, chatType: c.type });
        }
      }
      for (const s of this.memoryStore.listKnownChatScopes()) {
        if (s.scope !== 'global' && !scopesMap.has(s.scope)) {
          scopesMap.set(s.scope, { scope: s.scope, label: this.resolveScopeLabel(s.scope) });
        }
      }

      const myNick = this.me?.nickname || '哈基米猫猫';
      const summary = await this.dreamer.runDreaming({
        trigger,
        targetScope,
        scopes: Array.from(scopesMap.values()),
        myNick,
        runLlm: async ({ provider, model, effort, prompt, timeoutSeconds }) => {
          const tryAiStudio = async () => {
            const res = await this.aiStudio.runPrompt({
              prompt,
              timeoutSeconds,
              overrideModel: model,
              overrideThinkingLevel:
                effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high'
                  ? effort
                  : undefined,
            });
            this.emitUsage('aistudio', res.usage);
            return res.response.trim();
          };
          const tryAgy = async () => {
            const res = await this.callHost<AgyPromptResult>('fast_reply_agy', {
              prompt,
              overrideModel: model,
              overrideEffort: effort,
              timeoutSeconds,
            });
            this.emitUsage('agy', {
              inputTokens: res.usage.input_tokens ?? 0,
              outputTokens: res.usage.output_tokens ?? 0,
              totalTokens: res.usage.total_tokens ?? 0,
            });
            return (res.response || '').trim();
          };

          if (provider === 'agy') {
            try {
              return await tryAgy();
            } catch (err) {
              if (this.aiStudio.isReady()) {
                this.emitLog('warn', `[Dreaming] AGY 执行失败，自动回退 AI Studio: ${(err as Error).message}`);
                return await tryAiStudio();
              }
              throw err;
            }
          } else {
            if (this.aiStudio.isReady()) {
              try {
                return await tryAiStudio();
              } catch (err) {
                this.emitLog('warn', `[Dreaming] AI Studio 执行失败，自动回退 AGY: ${(err as Error).message}`);
                return await tryAgy();
              }
            }
            return await tryAgy();
          }
        },
      });
      return summary;
    } finally {
      this.dreamingRunning = false;
    }
  }

  private async handleWorkbenchCheck(msg: Record<string, unknown>): Promise<void> {
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
    const replyRpc = (result: Record<string, unknown>) => {
      if (reqId) {
        port.postMessage({ type: 'workbench_check_reply', reqId, ...result });
      }
    };

    if (!this.running) {
      replyRpc({ needWorkbench: false });
      return;
    }
    const chatId = String(msg.chatId || '').trim();
    const chatName = String(msg.chatName || chatId).trim();
    const senderId = String(msg.senderId || '').trim();
    const senderName = String(msg.senderName || chatName).trim();
    const latestText = String(msg.latestText || '').trim();
    const attachmentNames = Array.isArray(msg.attachmentNames)
      ? msg.attachmentNames.map((x) => String(x).trim()).filter(Boolean)
      : [];
    const hasOfficeAttachment = Boolean(msg.hasOfficeAttachment);

    if (!chatId || this.workbenchCheckingChats.has(chatId)) {
      replyRpc({ needWorkbench: false });
      return;
    }
    this.workbenchCheckingChats.add(chatId);

    try {
      try {
        this.config.reload();
      } catch {
        // ignore transient reload error
      }
      const wbCfg = this.config.getWorkbenchSettings();
      if (!wbCfg.enabled) {
        replyRpc({ needWorkbench: false });
        return;
      }

      const myNick = this.me?.nickname || '哈基米猫猫';
      const history = this.loadHistory(chatId);
      const recent = history.slice(-10);
      const recentLines = recent.map((r) => {
        if (r.direction !== 'outgoing') {
          this.identityStore.record(r.senderId, r.senderName);
        }
        const who =
          r.direction === 'outgoing'
            ? `我(${myNick})`
            : this.identityStore.formatDisplayName(r.senderId, r.senderName);
        const fileNote = r.mediaFilename ? ` [附件:${r.mediaFilename}]` : '';
        return `[${formatTimeHms(r.timestamp)}] ${who}: ${r.text}${fileNote}`;
      });

      if (latestText && !recentLines.some((l) => l.includes(latestText.slice(0, 32)))) {
        recentLines.push(
          `[最新] ${senderName}: ${latestText}${attachmentNames.length > 0 ? ` [附件:${attachmentNames.join(', ')}]` : ''}`,
        );
      }

      const contextText = [
        `会话类型：微信私聊「${chatName}」`,
        hasOfficeAttachment
          ? `上下文附带办公文档附件（${attachmentNames.join('、') || '文档附件'}）。注意：若用户仅询问附件内容、查找/核对里面是否包含某项信息、要求阅读理解或口头摘要，则无需工作台；仅当明确要求编辑/排版/转换/生成新文档文件交付时才需要。`
          : '',
        '最近私聊上下文：',
        ...recentLines,
      ]
        .filter(Boolean)
        .join('\n');

      let workbenchProb = hasOfficeAttachment ? 0.8 : 0;
      let needWorkbench = false;
      let workbenchNetworkProb = 0;
      let workbenchNeedNetwork = false;

      if (this.decision.isReady()) {
        try {
          const evalRes = await this.decision.evaluate({
            contextText,
            askChimeIn: false,
            askWebSearch: false,
            askWorkbench: true,
            askWorkbenchNetwork: true,
            overrideWorkbenchThreshold: wbCfg.detectThreshold,
            overrideWorkbenchNetworkThreshold: wbCfg.networkRecommendThreshold,
            timeoutMs: 12000,
          });
          this.emitUsage('decision', {
            inputTokens: evalRes.inputTokens,
            durationMs: evalRes.durationMs,
          });
          workbenchProb = evalRes.workbenchProb ?? 0;
          workbenchNetworkProb = evalRes.workbenchNetworkProb ?? 0;
          workbenchNeedNetwork = Boolean(evalRes.workbenchNeedNetwork);
          needWorkbench = Boolean(evalRes.needWorkbench);

          this.emitLog(
            'decision',
            `[工作台识别:${evalRes.model}] ${chatName} need=${needWorkbench ? 'YES' : 'NO'} (p=${(workbenchProb * 100).toFixed(1)}%, 阈值=${(wbCfg.detectThreshold * 100).toFixed(0)}%, 办公附件=${hasOfficeAttachment ? '是' : '否'}, 建议外网=${workbenchNeedNetwork ? '开' : '关'} ${(workbenchNetworkProb * 100).toFixed(0)}%)`,
            { chatId, chatName },
          );
        } catch (err) {
          this.emitLog(
            'warn',
            `[工作台识别] ${chatName} decision 调用异常: ${(err as Error).message}`,
            { chatId, chatName },
          );
          needWorkbench = hasOfficeAttachment;
        }
      } else {
        needWorkbench = hasOfficeAttachment;
      }

      if (!needWorkbench) {
        replyRpc({ needWorkbench: false, decisionProb: workbenchProb });
        return;
      }

      const summaryRaw =
        latestText ||
        (attachmentNames.length > 0 ? `发送附件：${attachmentNames.join('、')}` : '请求工作台处理文档或写稿');
      const triggerSummary = summaryRaw.length > 180 ? `${summaryRaw.slice(0, 180)}…` : summaryRaw;

      const payload = {
        chatId,
        chatName,
        senderId,
        senderName,
        triggerSummary,
        recentMessages: recentLines.slice(-8),
        attachmentNames,
        hasOfficeAttachment,
        decisionProb: workbenchProb,
        networkRecommended: workbenchNeedNetwork,
        networkProb: workbenchNetworkProb,
      };

      if (reqId) {
        replyRpc({ needWorkbench: true, payload });
      } else {
        port.postMessage({ type: 'workbench_detected', ...payload });
      }
    } finally {
      this.workbenchCheckingChats.delete(chatId);
    }
  }

  handleMessage(msg: Record<string, unknown>): void {
    const type = String(msg.type || '');
    switch (type) {
      case 'check_workbench':
        void this.handleWorkbenchCheck(msg);
        break;
      case 'trigger_mention_extract':
        void this.handleTriggerMentionExtract(msg);
        break;
      case 'notify_direct_activity':
        this.handleNotifyDirectActivity(msg);
        break;
      case 'run_dreaming_now': {
        const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
        const targetScope =
          typeof msg.scope === 'string' && msg.scope.trim() ? msg.scope.trim() : undefined;
        void this.executeDreaming('manual', targetScope)
          .then((summary) => {
            if (reqId) port.postMessage({ type: 'dreaming_reply', reqId, ok: true, summary });
          })
          .catch((err) => {
            if (reqId) {
              port.postMessage({
                type: 'dreaming_reply',
                reqId,
                ok: false,
                error: (err as Error).message,
              });
            }
          });
        break;
      }
      case 'set_running': {
        const nextRunning = Boolean(msg.running);
        const changed = nextRunning !== this.running;
        this.running = nextRunning;
        if (!this.running) {
          this.clearScanTimer();
          for (const t of this.directIdleTimers.values()) clearTimeout(t);
          this.directIdleTimers.clear();
        } else if (changed || !this.scanTimer) {
          this.scheduleNextScan();
        }
        break;
      }
      case 'reload_config': {
        try {
          this.config.reload();
        } catch {
          // ignore transient reload error
        }
        if (Array.isArray(msg.chats)) {
          this.chats = msg.chats as WatchChatConfig[];
          const now = Date.now();
          for (const c of this.chats) {
            if (c.chatId && !this.lastScannedTs.has(c.chatId)) {
              this.lastScannedTs.set(c.chatId, now);
            }
          }
        }
        if (msg.me !== undefined) {
          this.me = (msg.me as WxMe | null) ?? null;
        }
        if (this.running) {
          this.scheduleNextScan();
        }
        break;
      }
      case 'host_rpc_reply': {
        const reqId = String(msg.reqId || '');
        const pending = this.pendingRpcs.get(reqId);
        if (!pending) return;
        this.pendingRpcs.delete(reqId);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(String(msg.error || '主线程 RPC 失败')));
        break;
      }
      case 'shutdown':
        this.running = false;
        this.clearScanTimer();
        if (this.dreamingTickTimer) {
          clearInterval(this.dreamingTickTimer);
          this.dreamingTickTimer = null;
        }
        for (const t of this.directIdleTimers.values()) clearTimeout(t);
        this.directIdleTimers.clear();
        process.exit(0);
    }
  }
}

const runner = new MemoryWorkerRunner();
port.on('message', (msg: Record<string, unknown>) => {
  runner.handleMessage(msg);
});
