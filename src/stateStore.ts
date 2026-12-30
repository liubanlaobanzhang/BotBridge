import fs from 'node:fs';
import path from 'node:path';
import type {
  BackendKind,
  BotUsageStats,
  ChatKind,
  ChatSessionState,
  HistoryRecord,
} from './types.js';

interface PersistedStateFile {
  activeBackend?: BackendKind;
  botUsage?: BotUsageStats;
  sessions: Record<string, ChatSessionState>;
}

function todayDateKey(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function pushRecentDuration(list: number[] | undefined, ms: number, maxLen = 10): number[] {
  const next = Array.isArray(list) ? list.filter((n) => Number.isFinite(n) && n > 0) : [];
  next.push(Math.round(ms));
  return next.slice(-maxLen);
}

function emptyUsage(): BotUsageStats {
  return {
    usageDate: todayDateKey(),
    agyCalls: 0,
    agyInputTokens: 0,
    agyOutputTokens: 0,
    agyTotalTokens: 0,
    dshCalls: 0,
    dshInputTokens: 0,
    dshOutputTokens: 0,
    dshTotalTokens: 0,
    dshWorkbuddyCredits: 0,
    aiStudioCalls: 0,
    aiStudioInputTokens: 0,
    aiStudioOutputTokens: 0,
    aiStudioTotalTokens: 0,
    decisionCalls: 0,
    decisionInputTokens: 0,
    decisionTotalDurationMs: 0,
    decisionDurationCount: 0,
    imageGenCalls: 0,
    totalReplyCount: 0,
    totalReplyDurationMs: 0,
    agyReplyCount: 0,
    agyReplyDurationMs: 0,
    aiStudioReplyCount: 0,
    aiStudioReplyDurationMs: 0,
    dshReplyCount: 0,
    dshReplyDurationMs: 0,
    recentReplyDurationsMs: [],
    recentAgyReplyDurationsMs: [],
    recentAiStudioReplyDurationsMs: [],
    recentDshReplyDurationsMs: [],
    latestOutputTps: null,
    latestOutputTpsBackend: null,
    latestOutputTpsAt: null,
    recentOutputTps: [],
    recentAgyOutputTps: [],
    recentAiStudioOutputTps: [],
    recentDshOutputTps: [],
  };
}

export class StateStore {
  private readonly dataDir: string;
  private readonly statePath: string;
  private readonly historyDir: string;
  private activeBackend: BackendKind = 'agy';
  private botUsage: BotUsageStats = emptyUsage();
  private sessions = new Map<string, ChatSessionState>();
  private historyCache = new Map<string, HistoryRecord[]>();
  private historyMtime = new Map<string, number>();

  constructor(rootDir: string) {
    this.dataDir = path.join(rootDir, 'data');
    this.statePath = path.join(this.dataDir, 'state.json');
    this.historyDir = path.join(this.dataDir, 'history');
    fs.mkdirSync(this.historyDir, { recursive: true });
    this.loadState();
  }

  private loadState(): void {
    if (!fs.existsSync(this.statePath)) return;
    try {
      const raw = fs.readFileSync(this.statePath, 'utf-8');
      const parsed = JSON.parse(raw) as PersistedStateFile;
      if (
        parsed?.activeBackend === 'agy' ||
        parsed?.activeBackend === 'dsh' ||
        parsed?.activeBackend === 'aistudio'
      ) {
        this.activeBackend = parsed.activeBackend;
      }
      if (parsed?.botUsage) {
        const bu = parsed.botUsage;
        this.botUsage = {
          ...emptyUsage(),
          ...bu,
          recentReplyDurationsMs: Array.isArray(bu.recentReplyDurationsMs)
            ? bu.recentReplyDurationsMs.filter((n) => Number.isFinite(n) && n > 0).slice(-10)
            : [],
          recentAgyReplyDurationsMs: Array.isArray(bu.recentAgyReplyDurationsMs)
            ? bu.recentAgyReplyDurationsMs.filter((n) => Number.isFinite(n) && n > 0).slice(-10)
            : [],
          recentAiStudioReplyDurationsMs: Array.isArray(bu.recentAiStudioReplyDurationsMs)
            ? bu.recentAiStudioReplyDurationsMs.filter((n) => Number.isFinite(n) && n > 0).slice(-10)
            : [],
          recentDshReplyDurationsMs: Array.isArray(bu.recentDshReplyDurationsMs)
            ? bu.recentDshReplyDurationsMs.filter((n) => Number.isFinite(n) && n > 0).slice(-10)
            : [],
          latestOutputTps:
            typeof bu.latestOutputTps === 'number' && Number.isFinite(bu.latestOutputTps) && bu.latestOutputTps > 0
              ? bu.latestOutputTps
              : null,
          latestOutputTpsBackend:
            bu.latestOutputTpsBackend === 'agy' ||
            bu.latestOutputTpsBackend === 'aistudio' ||
            bu.latestOutputTpsBackend === 'dsh'
              ? bu.latestOutputTpsBackend
              : null,
          latestOutputTpsAt:
            typeof bu.latestOutputTpsAt === 'number' && Number.isFinite(bu.latestOutputTpsAt) && bu.latestOutputTpsAt > 0
              ? bu.latestOutputTpsAt
              : null,
          recentOutputTps: Array.isArray(bu.recentOutputTps)
            ? bu.recentOutputTps.filter((n) => Number.isFinite(n) && n > 0 && n <= 2000).slice(-10)
            : [],
          recentAgyOutputTps: Array.isArray(bu.recentAgyOutputTps)
            ? bu.recentAgyOutputTps.filter((n) => Number.isFinite(n) && n > 0 && n <= 2000).slice(-10)
            : [],
          recentAiStudioOutputTps: Array.isArray(bu.recentAiStudioOutputTps)
            ? bu.recentAiStudioOutputTps.filter((n) => Number.isFinite(n) && n > 0 && n <= 2000).slice(-10)
            : [],
          recentDshOutputTps: Array.isArray(bu.recentDshOutputTps)
            ? bu.recentDshOutputTps.filter((n) => Number.isFinite(n) && n > 0 && n <= 2000).slice(-10)
            : [],
        };
        this.ensureTodayUsage(false);
      }
      if (parsed?.sessions && typeof parsed.sessions === 'object') {
        for (const [chatId, state] of Object.entries(parsed.sessions)) {
          this.sessions.set(chatId, {
            ...state,
            backend: state.backend || this.activeBackend,
            dshSessionId: state.dshSessionId ?? null,
            aiStudioInteractionId: state.aiStudioInteractionId ?? null,
            pendingShiftNotice: state.pendingShiftNotice ?? null,
            busy: false,
          });
        }
      }
    } catch {
      // ignore corrupted state file
    }
  }

  saveState(): void {
    const obj: PersistedStateFile = {
      activeBackend: this.activeBackend,
      botUsage: this.botUsage,
      sessions: {},
    };
    for (const [chatId, state] of this.sessions.entries()) {
      obj.sessions[chatId] = { ...state, busy: false };
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.statePath, JSON.stringify(obj, null, 2) + '\n', 'utf-8');
  }

  getActiveBackend(): BackendKind {
    return this.activeBackend;
  }

  setActiveBackend(backend: BackendKind): void {
    this.activeBackend = backend;
    this.saveState();
  }

  private ensureTodayUsage(persistOnReset = true): void {
    const today = todayDateKey();
    if (this.botUsage.usageDate === today) return;
    this.botUsage = {
      ...this.botUsage,
      usageDate: today,
      agyCalls: 0,
      agyInputTokens: 0,
      agyOutputTokens: 0,
      agyTotalTokens: 0,
      dshCalls: 0,
      dshInputTokens: 0,
      dshOutputTokens: 0,
      dshTotalTokens: 0,
      dshWorkbuddyCredits: 0,
      aiStudioCalls: 0,
      aiStudioInputTokens: 0,
      aiStudioOutputTokens: 0,
      aiStudioTotalTokens: 0,
      decisionCalls: 0,
      decisionInputTokens: 0,
      decisionTotalDurationMs: 0,
      decisionDurationCount: 0,
      imageGenCalls: 0,
    };
    if (persistOnReset) {
      this.saveState();
    }
  }

  getBotUsage(): BotUsageStats {
    this.ensureTodayUsage(true);
    return { ...this.botUsage };
  }

  recordAgyUsage(inputTokens = 0, outputTokens = 0, totalTokens = 0): void {
    this.ensureTodayUsage(false);
    this.botUsage.agyCalls += 1;
    this.botUsage.agyInputTokens += inputTokens;
    this.botUsage.agyOutputTokens += outputTokens;
    this.botUsage.agyTotalTokens += totalTokens || inputTokens + outputTokens;
    this.saveState();
  }

  recordDshUsage(inputTokens = 0, outputTokens = 0, totalTokens = 0, credits = 0): void {
    this.ensureTodayUsage(false);
    this.botUsage.dshCalls += 1;
    this.botUsage.dshInputTokens += inputTokens;
    this.botUsage.dshOutputTokens += outputTokens;
    this.botUsage.dshTotalTokens += totalTokens || inputTokens + outputTokens;
    this.botUsage.dshWorkbuddyCredits = Number(
      (this.botUsage.dshWorkbuddyCredits + credits).toFixed(4),
    );
    this.saveState();
  }

  recordDecisionUsage(inputTokens = 0, durationMs = 0): void {
    this.ensureTodayUsage(false);
    this.botUsage.decisionCalls += 1;
    this.botUsage.decisionInputTokens += inputTokens;
    if (Number.isFinite(durationMs) && durationMs > 0) {
      this.botUsage.decisionTotalDurationMs =
        (this.botUsage.decisionTotalDurationMs ?? 0) + Math.round(durationMs);
      this.botUsage.decisionDurationCount =
        (this.botUsage.decisionDurationCount ?? 0) + 1;
    }
    this.saveState();
  }

  recordReplyLatency(backend: BackendKind, durationMs: number): void {
    this.ensureTodayUsage(false);
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    const ms = Math.round(durationMs);
    this.botUsage.totalReplyCount = (this.botUsage.totalReplyCount ?? 0) + 1;
    this.botUsage.totalReplyDurationMs = (this.botUsage.totalReplyDurationMs ?? 0) + ms;
    this.botUsage.recentReplyDurationsMs = pushRecentDuration(
      this.botUsage.recentReplyDurationsMs,
      ms,
    );
    if (backend === 'agy') {
      this.botUsage.agyReplyCount = (this.botUsage.agyReplyCount ?? 0) + 1;
      this.botUsage.agyReplyDurationMs = (this.botUsage.agyReplyDurationMs ?? 0) + ms;
      this.botUsage.recentAgyReplyDurationsMs = pushRecentDuration(
        this.botUsage.recentAgyReplyDurationsMs,
        ms,
      );
    } else if (backend === 'aistudio') {
      this.botUsage.aiStudioReplyCount = (this.botUsage.aiStudioReplyCount ?? 0) + 1;
      this.botUsage.aiStudioReplyDurationMs = (this.botUsage.aiStudioReplyDurationMs ?? 0) + ms;
      this.botUsage.recentAiStudioReplyDurationsMs = pushRecentDuration(
        this.botUsage.recentAiStudioReplyDurationsMs,
        ms,
      );
    } else if (backend === 'dsh') {
      this.botUsage.dshReplyCount = (this.botUsage.dshReplyCount ?? 0) + 1;
      this.botUsage.dshReplyDurationMs = (this.botUsage.dshReplyDurationMs ?? 0) + ms;
      this.botUsage.recentDshReplyDurationsMs = pushRecentDuration(
        this.botUsage.recentDshReplyDurationsMs,
        ms,
      );
    }
    this.saveState();
  }

  recordOutputSpeed(
    backend: BackendKind,
    outputTokens: number,
    durationMs: number,
    now = Date.now(),
  ): number | null {
    this.ensureTodayUsage(false);
    if (!Number.isFinite(outputTokens) || outputTokens <= 0) return null;
    if (!Number.isFinite(durationMs) || durationMs < 50) return null;
    const tps = Number((outputTokens / (durationMs / 1000)).toFixed(1));
    if (!Number.isFinite(tps) || tps <= 0 || tps > 2000) return null;

    const pushTps = (list: number[] | undefined): number[] => {
      const next = Array.isArray(list) ? list.filter((n) => Number.isFinite(n) && n > 0 && n <= 2000) : [];
      next.push(tps);
      return next.slice(-10);
    };

    this.botUsage.latestOutputTps = tps;
    this.botUsage.latestOutputTpsBackend = backend;
    this.botUsage.latestOutputTpsAt = now;
    this.botUsage.recentOutputTps = pushTps(this.botUsage.recentOutputTps);
    if (backend === 'agy') {
      this.botUsage.recentAgyOutputTps = pushTps(this.botUsage.recentAgyOutputTps);
    } else if (backend === 'aistudio') {
      this.botUsage.recentAiStudioOutputTps = pushTps(this.botUsage.recentAiStudioOutputTps);
    } else if (backend === 'dsh') {
      this.botUsage.recentDshOutputTps = pushTps(this.botUsage.recentDshOutputTps);
    }
    this.saveState();
    return tps;
  }

  recordAiStudioUsage(inputTokens = 0, outputTokens = 0, totalTokens = 0): void {
    this.ensureTodayUsage(false);
    this.botUsage.aiStudioCalls += 1;
    this.botUsage.aiStudioInputTokens += inputTokens;
    this.botUsage.aiStudioOutputTokens += outputTokens;
    this.botUsage.aiStudioTotalTokens += totalTokens || inputTokens + outputTokens;
    this.saveState();
  }

  recordImageGenCall(): void {
    this.ensureTodayUsage(false);
    this.botUsage.imageGenCalls = (this.botUsage.imageGenCalls ?? 0) + 1;
    this.saveState();
  }

  getChatImageGenCountToday(chatId: string): number {
    const session = this.sessions.get(chatId);
    if (!session) return 0;
    const today = todayDateKey();
    if (session.imageGenDate !== today) {
      session.imageGenDate = today;
      session.imageGenCountToday = 0;
      this.saveState();
      return 0;
    }
    return Math.max(0, Math.floor(session.imageGenCountToday ?? 0));
  }

  reserveImageGenQuota(
    chatId: string,
    limit: number,
    exempt: boolean,
  ): { ok: boolean; used: number; limit: number; charged: boolean } {
    const safeLimit = Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 0));
    const session = this.sessions.get(chatId);
    if (!session) {
      return { ok: true, used: 0, limit: safeLimit, charged: false };
    }
    const today = todayDateKey();
    if (session.imageGenDate !== today) {
      session.imageGenDate = today;
      session.imageGenCountToday = 0;
    }
    const currentUsed = Math.max(0, Math.floor(session.imageGenCountToday ?? 0));
    if (exempt) {
      return { ok: true, used: currentUsed, limit: safeLimit, charged: false };
    }
    if (safeLimit > 0 && currentUsed >= safeLimit) {
      return { ok: false, used: currentUsed, limit: safeLimit, charged: false };
    }
    session.imageGenCountToday = currentUsed + 1;
    this.saveState();
    return { ok: true, used: session.imageGenCountToday, limit: safeLimit, charged: true };
  }

  refundImageGenQuota(chatId: string, charged: boolean): void {
    if (!charged) return;
    const session = this.sessions.get(chatId);
    if (!session) return;
    const today = todayDateKey();
    if (session.imageGenDate !== today) return;
    session.imageGenCountToday = Math.max(0, Math.floor(session.imageGenCountToday ?? 0) - 1);
    this.saveState();
  }

  resetChatImageGenQuota(chatId: string): void {
    const session = this.sessions.get(chatId);
    if (!session) return;
    session.imageGenDate = todayDateKey();
    session.imageGenCountToday = 0;
    this.saveState();
  }

  getOrCreateSession(chatId: string, chatName: string, type: ChatKind): ChatSessionState {
    let session = this.sessions.get(chatId);
    if (!session) {
      session = {
        chatId,
        chatName,
        type,
        backend: this.activeBackend,
        conversationId: null,
        dshSessionId: null,
        aiStudioInteractionId: null,
        initialized: false,
        turnCount: 0,
        charCount: 0,
        lastInputTokens: 0,
        compactionCount: 0,
        totalReplies: 0,
        lastReplyAt: null,
        lastSummary: null,
        lastSummaryAt: null,
        activeUntil: null,
        chimeInCount: 0,
        pendingShiftNotice: null,
        busy: false,
      };
      this.sessions.set(chatId, session);
      this.saveState();
    } else {
      session.chatName = chatName;
      session.type = type;
      if (!session.backend) session.backend = this.activeBackend;
    }
    return session;
  }

  getSession(chatId: string): ChatSessionState | undefined {
    return this.sessions.get(chatId);
  }

  updateSession(chatId: string, next: ChatSessionState): void {
    this.sessions.set(chatId, { ...next });
    this.saveState();
  }

  getAllSessions(): ChatSessionState[] {
    return Array.from(this.sessions.values());
  }

  private getHistoryFilePath(chatId: string): string {
    const safe = chatId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.historyDir, `${safe}.json`);
  }

  private loadHistory(chatId: string): HistoryRecord[] {
    const filePath = this.getHistoryFilePath(chatId);
    if (!fs.existsSync(filePath)) {
      this.historyCache.set(chatId, []);
      this.historyMtime.delete(chatId);
      return [];
    }
    try {
      const stat = fs.statSync(filePath);
      const cached = this.historyCache.get(chatId);
      if (cached && this.historyMtime.get(chatId) === stat.mtimeMs) {
        return cached;
      }
      const raw = fs.readFileSync(filePath, 'utf-8');
      const list = JSON.parse(raw) as HistoryRecord[];
      const valid = Array.isArray(list) ? list : [];
      this.historyCache.set(chatId, valid);
      this.historyMtime.set(chatId, stat.mtimeMs);
      return valid;
    } catch {
      this.historyCache.set(chatId, []);
      this.historyMtime.delete(chatId);
      return [];
    }
  }

  appendHistory(record: HistoryRecord, retentionHours = 24): void {
    const list = this.loadHistory(record.chatId);
    if (list.some((r) => r.id === record.id)) {
      return;
    }
    list.push(record);
    const cutoff = Date.now() - retentionHours * 3600 * 1000;
    const pruned = list.filter((r) => r.timestamp >= cutoff);
    this.historyCache.set(record.chatId, pruned);
    const filePath = this.getHistoryFilePath(record.chatId);
    fs.writeFileSync(filePath, JSON.stringify(pruned, null, 2), 'utf-8');
    try {
      this.historyMtime.set(record.chatId, fs.statSync(filePath).mtimeMs);
    } catch {
      this.historyMtime.delete(record.chatId);
    }
  }

  getRecentHistory(chatId: string, limit = 15): HistoryRecord[] {
    const list = this.loadHistory(chatId);
    return list.slice(-limit);
  }

  getHistoryWithinHours(chatId: string, hours = 6): HistoryRecord[] {
    const list = this.loadHistory(chatId);
    const cutoff = Date.now() - hours * 3600 * 1000;
    return list.filter((r) => r.timestamp >= cutoff);
  }
}
