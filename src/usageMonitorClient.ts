import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConfigManager } from './config.js';
import { computeChatSandboxHash, validateLoopbackHttpUrl } from './securityUtils.js';
import type {
  ChatKind,
  ChatSessionState,
  UsageMonitorModelItem,
  UsageMonitorRange,
  UsageMonitorReport,
  UsageMonitorSessionItem,
  UsageMonitorSummary,
  UsageMonitorTestResult,
  UsageMonitorTrendPoint,
  WatchChatConfig,
  WorkbenchSnapshot,
} from './types.js';

export interface ChatAttribution {
  chatId: string;
  chatName: string;
  chatType: ChatKind;
  isWorkbench?: boolean;
}

export interface ConversationChatMap {
  byConversationId: Map<string, ChatAttribution>;
  bySandboxHash: Map<string, ChatAttribution>;
}

const HASH_RE = /\b(?:chat_|workbench_)?([0-9a-f]{24})\b/i;

function safeNum(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function safeInt(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function safeNullableNum(val: unknown, digits = 2): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Number(n.toFixed(digits));
}

function asObj(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

function asArr(val: unknown): unknown[] {
  return Array.isArray(val) ? val : [];
}

function emptySummary(): UsageMonitorSummary {
  return {
    calls: 0,
    sessions: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    responseTokens: 0,
    totalTokens: 0,
    cacheHitPct: null,
    avgTps: null,
    avgTtftSec: null,
    costUsd: 0,
    savedCostUsd: 0,
    unpricedCalls: 0,
  };
}

export function normalizeMonitorRange(raw?: string): UsageMonitorRange {
  const s = String(raw || '7d').trim().toLowerCase();
  if (s === 'today' || s === '4h') return 'today';
  if (s === '24h' || s === '1d') return '24h';
  if (s === '14d') return '14d';
  if (s === '30d') return '30d';
  if (s === 'all') return 'all';
  return '7d';
}

/**
 * 构造本项目按会话隔离的私有 HOME 扫描 glob 列表（供 USAGE_MONITOR_EXTRA_SCAN_DIRS 使用）。
 */
export function buildSandboxExtraScanDirs(rootDir: string): string[] {
  return [
    path.join(rootDir, 'sandboxes', 'homes', '*', '.gemini', 'antigravity-cli'),
    path.join(rootDir, 'sandboxes', 'homes', '*', '.gemini', 'antigravity'),
    path.join(rootDir, 'sandboxes', 'fast', '*', '_home', '.gemini', 'antigravity-cli'),
  ];
}

/**
 * 构造 antigravity-usage-monitor 专属硬隔离环境变量（4 变量组合彻底屏蔽宿主个人账本与客户端目录）。
 */
export function buildBotOnlyMonitorEnv(rootDir: string): Record<string, string> {
  const base = path.join(rootDir, 'data', 'usage-monitor');
  return {
    ANTIGRAVITY_GEMINI_DIR: path.join(base, 'empty-gemini'),
    USAGE_MONITOR_DATA_DIR: path.join(base, 'data'),
    USAGE_MONITOR_DISABLE_ORCA_SCAN: '1',
    USAGE_MONITOR_EXTRA_SCAN_DIRS: JSON.stringify(buildSandboxExtraScanDirs(rootDir)),
  };
}

/**
 * 格式化 POSIX shell / supervisord 可直接复用的隔离环境变量文本。
 */
export function formatIsolatedStandaloneEnvText(rootDir: string): string {
  const envMap = buildBotOnlyMonitorEnv(rootDir);
  return Object.entries(envMap)
    .map(([k, v]) => `${k}='${v.replace(/'/g, `'\\''`)}'`)
    .join('\n');
}

const BOT_SANDBOX_PATH_RE = /\/sandboxes\/(?:chat|workbench|homes|fast|\.generate_image)(?:\/|$)/i;

/**
 * 判断某条 monitor 会话是否归属于本机器人。
 */
export function isBotOwnedSession(
  rawSession: Record<string, unknown>,
  attr: ChatAttribution | null,
  rootDir?: string,
): boolean {
  if (attr) return true;
  const wsPath = String(rawSession.workspacePath || '').replace(/\\/g, '/');
  const wsName = String(rawSession.workspaceName || '').replace(/\\/g, '/');
  if (rootDir && rootDir.trim()) {
    const normRoot = path.resolve(rootDir).replace(/\\/g, '/').replace(/\/+$/, '');
    const sandboxPrefix = `${normRoot}/sandboxes/`;
    if (wsPath.toLowerCase().startsWith(sandboxPrefix.toLowerCase())) {
      return true;
    }
  }
  return BOT_SANDBOX_PATH_RE.test(wsPath) || BOT_SANDBOX_PATH_RE.test(wsName);
}

/**
 * 解析 antigravity-usage-monitor 的 cli-usage.mjs 脚本路径（只读文件校验）。
 */
export function resolveCliUsageScriptPath(pluginDir?: string): string | null {
  const candidates: string[] = [];
  if (pluginDir && pluginDir.trim()) {
    const clean = pluginDir.trim();
    candidates.push(
      path.join(clean, 'sidecars', 'panel', 'cli-usage.mjs'),
      path.join(clean, 'cli-usage.mjs'),
      clean,
    );
  } else {
    candidates.push(
      path.join(os.homedir(), '.gemini', 'config', 'plugins', 'usage-monitor', 'sidecars', 'panel', 'cli-usage.mjs'),
    );
  }
  for (const cand of candidates) {
    try {
      if (cand.endsWith('.mjs') && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return null;
}

/**
 * 建立 conversationId / 沙箱 hash 到微信群/好友名称的映射表。
 */
export function buildConversationChatMap(
  sessions: ChatSessionState[],
  watchChats: WatchChatConfig[],
  rootDir: string,
  workbench?: Pick<WorkbenchSnapshot, 'activeGrants' | 'recentRuns'>,
): ConversationChatMap {
  const byConversationId = new Map<string, ChatAttribution>();
  const bySandboxHash = new Map<string, ChatAttribution>();
  const chatMeta = new Map<string, { chatName: string; chatType: ChatKind }>();

  for (const wc of watchChats || []) {
    if (!wc?.chatId) continue;
    chatMeta.set(wc.chatId, {
      chatName: wc.name || wc.chatId,
      chatType: wc.type || 'group',
    });
  }

  const registerHashes = (chatId: string, attr: ChatAttribution) => {
    const wsHash = computeChatSandboxHash(chatId, rootDir).toLowerCase();
    const chatHomeHash = computeChatSandboxHash(chatId, `${rootDir}:home:chat`).toLowerCase();
    const wbHomeHash = computeChatSandboxHash(chatId, `${rootDir}:home:workbench`).toLowerCase();
    bySandboxHash.set(wsHash, { chatId: attr.chatId, chatName: attr.chatName, chatType: attr.chatType, isWorkbench: false });
    bySandboxHash.set(chatHomeHash, { chatId: attr.chatId, chatName: attr.chatName, chatType: attr.chatType, isWorkbench: false });
    bySandboxHash.set(wbHomeHash, { chatId: attr.chatId, chatName: attr.chatName, chatType: attr.chatType, isWorkbench: true });
  };

  for (const wc of watchChats || []) {
    if (!wc?.chatId) continue;
    registerHashes(wc.chatId, {
      chatId: wc.chatId,
      chatName: wc.name || wc.chatId,
      chatType: wc.type || 'group',
    });
  }

  for (const s of sessions || []) {
    if (!s?.chatId) continue;
    const meta = chatMeta.get(s.chatId);
    const attr: ChatAttribution = {
      chatId: s.chatId,
      chatName: meta?.chatName || s.chatName || s.chatId,
      chatType: meta?.chatType || s.type || 'group',
      isWorkbench: false,
    };
    registerHashes(s.chatId, attr);
    if (s.conversationId && s.conversationId.trim()) {
      byConversationId.set(s.conversationId.trim().toLowerCase(), attr);
    }
  }

  if (workbench) {
    for (const g of workbench.activeGrants || []) {
      if (g?.conversationId && g.conversationId.trim()) {
        const meta = chatMeta.get(g.chatId);
        byConversationId.set(g.conversationId.trim().toLowerCase(), {
          chatId: g.chatId,
          chatName: meta?.chatName || g.chatName || g.chatId,
          chatType: meta?.chatType || 'direct',
          isWorkbench: true,
        });
      }
    }
    for (const r of workbench.recentRuns || []) {
      if (r?.conversationId && r.conversationId.trim()) {
        const meta = chatMeta.get(r.chatId);
        byConversationId.set(r.conversationId.trim().toLowerCase(), {
          chatId: r.chatId,
          chatName: meta?.chatName || r.chatName || r.chatId,
          chatType: meta?.chatType || 'direct',
          isWorkbench: true,
        });
      }
    }
  }

  return { byConversationId, bySandboxHash };
}

export function resolveChatAttribution(
  cascadeId: string,
  workspacePath: string | undefined,
  workspaceName: string | undefined,
  chatMap?: ConversationChatMap,
): ChatAttribution | null {
  if (!chatMap) return null;
  const cid = String(cascadeId || '').trim().toLowerCase();
  if (cid && chatMap.byConversationId.has(cid)) {
    return chatMap.byConversationId.get(cid)!;
  }
  const haystack = `${workspacePath || ''} ${workspaceName || ''}`;
  const m = HASH_RE.exec(haystack);
  if (m) {
    const found = chatMap.bySandboxHash.get(m[1].toLowerCase());
    if (found) return found;
  }
  return null;
}

function computeWeightedSpeed(models: UsageMonitorModelItem[]): { avgTps: number | null; avgTtftSec: number | null } {
  let tpsWeight = 0;
  let tpsSum = 0;
  let ttftWeight = 0;
  let ttftSum = 0;
  for (const m of models) {
    const w = Math.max(1, m.calls);
    if (m.avgTps !== null && m.avgTps > 0) {
      tpsSum += m.avgTps * w;
      tpsWeight += w;
    }
    if (m.avgTtftSec !== null && m.avgTtftSec >= 0) {
      ttftSum += m.avgTtftSec * w;
      ttftWeight += w;
    }
  }
  return {
    avgTps: tpsWeight > 0 ? Number((tpsSum / tpsWeight).toFixed(1)) : null,
    avgTtftSec: ttftWeight > 0 ? Number((ttftSum / ttftWeight).toFixed(2)) : null,
  };
}

function normalizeModelItems(rawModels: unknown[]): UsageMonitorModelItem[] {
  const prelim = rawModels.map((item) => {
    const m = asObj(item);
    const inputTokens = safeInt(m.inputTokens);
    const cacheReadTokens = safeInt(m.cacheReadTokens);
    const outputTokens = safeInt(m.outputTokens);
    const thinkingTokens = safeInt(m.thinkingTokens);
    const responseTokens =
      m.responseTokens !== undefined ? safeInt(m.responseTokens) : Math.max(0, outputTokens - thinkingTokens);
    const totalTokens = safeInt(m.totalTokens) || inputTokens + cacheReadTokens + outputTokens;
    const promptTokens = inputTokens + cacheReadTokens;
    const cacheHitPct =
      m.cacheHitPct !== undefined && m.cacheHitPct !== null
        ? safeNullableNum(m.cacheHitPct, 1)
        : promptTokens > 0
          ? Number(((cacheReadTokens / promptTokens) * 100).toFixed(1))
          : null;
    const label = String(m.label || m.model || m.shortName || 'Unknown');
    const shortName = String(m.shortName || label);
    const costUsd = Number(safeNum(m.costUsd).toFixed(4));
    return {
      label,
      shortName,
      calls: safeInt(m.calls),
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      totalTokens,
      cacheHitPct,
      avgTps: safeNullableNum(m.avgTps ?? m.avgTokPerSec, 1),
      avgTtftSec: safeNullableNum(m.avgTtftSec ?? m.avgTtft, 2),
      costUsd,
      unpricedCalls: safeInt(m.unpricedCalls),
      tokenSharePct: safeNum(m.tokenSharePct),
      costSharePct: safeNum(m.costSharePct),
    };
  });
  const totalTokAll = prelim.reduce((s, x) => s + x.totalTokens, 0);
  const totalCostAll = prelim.reduce((s, x) => s + x.costUsd, 0);
  return prelim
    .map((m) => ({
      ...m,
      tokenSharePct:
        m.tokenSharePct > 0
          ? Number(m.tokenSharePct.toFixed(1))
          : totalTokAll > 0
            ? Number(((m.totalTokens / totalTokAll) * 100).toFixed(1))
            : 0,
      costSharePct:
        m.costSharePct > 0
          ? Number(m.costSharePct.toFixed(1))
          : totalCostAll > 0
            ? Number(((m.costUsd / totalCostAll) * 100).toFixed(1))
            : 0,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls);
}

function normalizeSessionItem(raw: unknown, chatMap?: ConversationChatMap): UsageMonitorSessionItem | null {
  const s = asObj(raw);
  const cascadeId = String(s.cascadeId || s.id || '').trim();
  if (!cascadeId) return null;
  const workspacePath = typeof s.workspacePath === 'string' ? s.workspacePath : undefined;
  const workspaceName = typeof s.workspaceName === 'string' ? s.workspaceName : undefined;
  const attr = resolveChatAttribution(cascadeId, workspacePath, workspaceName, chatMap);
  const inTok = safeInt(s.inputTokens);
  const cacheTok = safeInt(s.cacheReadTokens);
  const totalTokens = safeInt(s.totalTokens) || inTok + cacheTok + safeInt(s.outputTokens);
  const promptTok = inTok + cacheTok;
  return {
    cascadeId,
    shortId: String(s.shortId || cascadeId.slice(0, 8)),
    title: String(s.title || workspaceName || cascadeId.slice(0, 8)),
    appSource: String(s.appSource || 'cli'),
    primaryModel: String(s.primaryModel || s.model || '--'),
    stepCount: safeInt(s.stepCount ?? s.calls),
    totalTokens,
    cacheHitPct:
      s.cacheHitPct !== undefined && s.cacheHitPct !== null
        ? safeNullableNum(s.cacheHitPct, 1)
        : promptTok > 0
          ? Number(((cacheTok / promptTok) * 100).toFixed(1))
          : null,
    costUsd: Number(safeNum(s.costUsd).toFixed(4)),
    lastModifiedMs: safeInt(s.lastModifiedMs),
    ...(attr
      ? {
          wechatChatId: attr.chatId,
          wechatChatName: attr.chatName,
          wechatChatType: attr.chatType,
          isWorkbench: attr.isWorkbench === true,
        }
      : {}),
  };
}

/**
 * 标准化 standalone HTTP `/api/telemetry` 响应。
 */
export function normalizeStandaloneTelemetryPayload(
  raw: unknown,
  range: UsageMonitorRange,
  chatMap?: ConversationChatMap,
  meta?: {
    detectedCliScript?: string | null;
    recommendedExtraScanDirsJson?: string;
    recommendedIsolatedEnvText?: string;
    mode?: 'auto' | 'standalone' | 'cli';
    botOnly?: boolean;
    rootDir?: string;
  },
): UsageMonitorReport {
  const root = asObj(raw);
  const consumption = asObj(root.consumption);
  const presets = asObj(consumption.presets);
  const account = asObj(consumption.account);
  const presetFallback = asObj(presets[range]);
  const bucket = Object.keys(account).length > 0 ? account : presetFallback;

  const models = normalizeModelItems(asArr(root.modelBreakdown));
  const weighted = computeWeightedSpeed(models);
  const activeConv = asObj(root.activeConversation);
  const avgTps =
    weighted.avgTps ??
    safeNullableNum(activeConv.avgTokPerSec ?? activeConv.lastKnownTokPerSec ?? activeConv.latestTokPerSec, 1);
  const avgTtftSec =
    weighted.avgTtftSec ??
    safeNullableNum(activeConv.avgTtftSec ?? activeConv.lastKnownTtftSec ?? activeConv.latestTtftSec, 2);

  const inputTokens = safeInt(bucket.inputTokens);
  const cacheReadTokens = safeInt(bucket.cacheReadTokens);
  const outputTokens = safeInt(bucket.outputTokens);
  const thinkingTokens = safeInt(bucket.thinkingTokens);
  const responseTokens =
    bucket.responseTokens !== undefined ? safeInt(bucket.responseTokens) : Math.max(0, outputTokens - thinkingTokens);
  const totalTokens = safeInt(bucket.totalTokens) || inputTokens + cacheReadTokens + outputTokens;
  const promptTokens = inputTokens + cacheReadTokens;
  const calls = safeInt(bucket.calls);
  const sessionsCount = safeInt(bucket.conversationsCount ?? bucket.sessions);
  const cacheHitPct =
    bucket.cacheHitPct !== undefined && bucket.cacheHitPct !== null
      ? safeNullableNum(bucket.cacheHitPct, 1)
      : promptTokens > 0
        ? Number(((cacheReadTokens / promptTokens) * 100).toFixed(1))
        : null;

  const trend: UsageMonitorTrendPoint[] = asArr(consumption.trendSeries).map((pt) => {
    const p = asObj(pt);
    const ts = safeInt(p.ts ?? p.startMs ?? p.timestampMs);
    const label = String(p.label || p.date || (ts > 0 ? new Date(ts).toISOString().slice(5, 16) : ''));
    return {
      label,
      ...(ts > 0 ? { ts } : {}),
      calls: safeInt(p.calls),
      totalTokens: safeInt(p.totalTokens),
      inputTokens: safeInt(p.inputTokens),
      cacheReadTokens: safeInt(p.cacheReadTokens),
      outputTokens: safeInt(p.outputTokens),
      costUsd: Number(safeNum(p.costUsd).toFixed(4)),
    };
  });

  const botOnly = meta?.botOnly !== false;
  const rawSessions =
    asArr(consumption.topConversations).length > 0
      ? asArr(consumption.topConversations)
      : asArr(root.conversations);
  let filteredNonBotSessions = 0;
  const sessions: UsageMonitorSessionItem[] = [];
  for (const rawItem of rawSessions) {
    const rawObj = asObj(rawItem);
    const norm = normalizeSessionItem(rawItem, chatMap);
    if (!norm) continue;
    const attr = norm.wechatChatId
      ? { chatId: norm.wechatChatId, chatName: norm.wechatChatName || '', chatType: norm.wechatChatType || 'group', isWorkbench: norm.isWorkbench }
      : null;
    if (botOnly && !isBotOwnedSession(rawObj, attr, meta?.rootDir)) {
      filteredNonBotSessions += 1;
      continue;
    }
    sessions.push(norm);
    if (sessions.length >= 20) break;
  }

  const mixedTrafficWarning =
    botOnly && filteredNonBotSessions > 0
      ? `检测到 Standalone 返回了 ${filteredNonBotSessions} 条非机器人会话（已在会话榜过滤，但总览 KPI / 趋势 / 模型汇总仍可能含非机器人流量）。建议按隔离环境变量单独启动 standalone.mjs，或切换为 cli 模式实现全口径纯净统计。`
      : null;

  return {
    enabled: true,
    available: true,
    source: 'standalone',
    mode: meta?.mode || 'auto',
    range,
    fetchedAt: Date.now(),
    cached: false,
    hasData: calls > 0 || totalTokens > 0 || models.length > 0 || sessions.length > 0,
    summary: {
      calls,
      sessions: sessionsCount || sessions.length,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      totalTokens,
      cacheHitPct,
      avgTps,
      avgTtftSec,
      costUsd: Number(safeNum(bucket.costUsd).toFixed(4)),
      savedCostUsd: Number(safeNum(bucket.savedCostUsd).toFixed(4)),
      unpricedCalls: safeInt(bucket.unpricedCalls),
    },
    trend,
    models,
    sessions,
    diagnostics: {
      error: null,
      fallbackNote: null,
      detectedCliScript: meta?.detectedCliScript ?? null,
      recommendedExtraScanDirsJson: meta?.recommendedExtraScanDirsJson || '[]',
      botOnly,
      filteredNonBotSessions,
      mixedTrafficWarning,
      recommendedIsolatedEnvText: meta?.recommendedIsolatedEnvText || '',
    },
  };
}

/**
 * 标准化 `cli-usage.mjs overview --json` 响应。
 */
export function normalizeCliUsageReportPayload(
  raw: unknown,
  range: UsageMonitorRange,
  chatMap?: ConversationChatMap,
  meta?: {
    detectedCliScript?: string | null;
    recommendedExtraScanDirsJson?: string;
    recommendedIsolatedEnvText?: string;
    mode?: 'auto' | 'standalone' | 'cli';
    botOnly?: boolean;
    rootDir?: string;
  },
): UsageMonitorReport {
  const root = asObj(raw);
  const windows = asObj(root.windows);
  const selected = asObj(windows.selected);
  const byRange = asObj(windows[range]);
  const fallback7d = asObj(windows['7d']);
  const bucket =
    Object.keys(selected).length > 0
      ? selected
      : Object.keys(byRange).length > 0
        ? byRange
        : fallback7d;

  const models = normalizeModelItems(asArr(root.models));
  const weighted = computeWeightedSpeed(models);

  const inputTokens = safeInt(bucket.inputTokens);
  const cacheReadTokens = safeInt(bucket.cacheReadTokens);
  const outputTokens = safeInt(bucket.outputTokens);
  const thinkingTokens = safeInt(bucket.thinkingTokens);
  const responseTokens =
    bucket.responseTokens !== undefined ? safeInt(bucket.responseTokens) : Math.max(0, outputTokens - thinkingTokens);
  const totalTokens = safeInt(bucket.totalTokens) || inputTokens + cacheReadTokens + outputTokens;
  const promptTokens = inputTokens + cacheReadTokens;
  const calls = safeInt(bucket.calls);
  const sessionsCount = safeInt(bucket.sessions ?? bucket.conversationsCount);
  const cacheHitPct =
    bucket.cacheHitPct !== undefined && bucket.cacheHitPct !== null
      ? safeNullableNum(bucket.cacheHitPct, 1)
      : promptTokens > 0
        ? Number(((cacheReadTokens / promptTokens) * 100).toFixed(1))
        : null;

  const trend: UsageMonitorTrendPoint[] = asArr(root.daily14).map((pt) => {
    const p = asObj(pt);
    const dateStr = String(p.date || p.label || '');
    return {
      label: dateStr.length >= 10 ? dateStr.slice(5, 10) : dateStr,
      calls: safeInt(p.calls),
      totalTokens: safeInt(p.totalTokens),
      costUsd: Number(safeNum(p.costUsd).toFixed(4)),
    };
  });

  const botOnly = meta?.botOnly !== false;
  let filteredNonBotSessions = 0;
  const sessions: UsageMonitorSessionItem[] = [];
  for (const rawItem of asArr(root.history)) {
    const rawObj = asObj(rawItem);
    const norm = normalizeSessionItem(rawItem, chatMap);
    if (!norm) continue;
    const attr = norm.wechatChatId
      ? { chatId: norm.wechatChatId, chatName: norm.wechatChatName || '', chatType: norm.wechatChatType || 'group', isWorkbench: norm.isWorkbench }
      : null;
    if (botOnly && !isBotOwnedSession(rawObj, attr, meta?.rootDir)) {
      filteredNonBotSessions += 1;
      continue;
    }
    sessions.push(norm);
    if (sessions.length >= 20) break;
  }

  return {
    enabled: true,
    available: true,
    source: 'cli',
    mode: meta?.mode || 'auto',
    range,
    fetchedAt: Date.now(),
    cached: false,
    hasData: Boolean(root.hasData) || calls > 0 || totalTokens > 0 || models.length > 0,
    summary: {
      calls,
      sessions: sessionsCount || sessions.length,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      totalTokens,
      cacheHitPct,
      avgTps: weighted.avgTps,
      avgTtftSec: weighted.avgTtftSec,
      costUsd: Number(safeNum(bucket.costUsd).toFixed(4)),
      savedCostUsd: Number(safeNum(bucket.savedCostUsd).toFixed(4)),
      unpricedCalls: safeInt(bucket.unpricedCalls),
    },
    trend,
    models,
    sessions,
    diagnostics: {
      error: null,
      fallbackNote: null,
      detectedCliScript: meta?.detectedCliScript ?? null,
      recommendedExtraScanDirsJson: meta?.recommendedExtraScanDirsJson || '[]',
      botOnly,
      filteredNonBotSessions,
      mixedTrafficWarning: null,
      recommendedIsolatedEnvText: meta?.recommendedIsolatedEnvText || '',
    },
  };
}

function execFilePromise(
  cmd: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { ...options, shell: false, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || String(err)).slice(0, 400);
        reject(new Error(msg));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

export class UsageMonitorClient {
  private readonly config: ConfigManager;
  private cache = new Map<string, { expiresAt: number; report: UsageMonitorReport }>();
  private inFlight = new Map<string, Promise<UsageMonitorReport>>();

  constructor(config: ConfigManager) {
    this.config = config;
  }

  invalidateCache(): void {
    this.cache.clear();
  }

  getRecommendedExtraScanDirsJson(): string {
    return JSON.stringify(buildSandboxExtraScanDirs(this.config.rootDir));
  }

  getRecommendedIsolatedEnvText(): string {
    return formatIsolatedStandaloneEnvText(this.config.rootDir);
  }

  private async fetchFromStandalone(
    standaloneUrl: string,
    token: string | undefined,
    range: UsageMonitorRange,
    timeoutMs: number,
    botOnly: boolean,
    chatMap?: ConversationChatMap,
    detectedCliScript?: string | null,
    mode: 'auto' | 'standalone' | 'cli' = 'auto',
  ): Promise<UsageMonitorReport> {
    const check = validateLoopbackHttpUrl(standaloneUrl);
    if (!check.ok || !check.normalizedUrl) {
      throw new Error(`Standalone 地址被安全策略拒绝: ${check.reason || '非回环地址'}`);
    }
    const endpoint = `${check.normalizedUrl}/api/telemetry?range=${encodeURIComponent(range)}&omitSteps=1`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token && token.trim()) {
      headers.Authorization = `Bearer ${token.trim()}`;
    }
    const res = await fetch(endpoint, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Standalone HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const payload = (await res.json()) as unknown;
    return normalizeStandaloneTelemetryPayload(payload, range, chatMap, {
      detectedCliScript,
      recommendedExtraScanDirsJson: this.getRecommendedExtraScanDirsJson(),
      recommendedIsolatedEnvText: this.getRecommendedIsolatedEnvText(),
      mode,
      botOnly,
      rootDir: this.config.rootDir,
    });
  }

  private async fetchFromCli(
    scriptPath: string,
    range: UsageMonitorRange,
    timeoutMs: number,
    autoIncludeSandboxRoots: boolean,
    botOnly: boolean,
    chatMap?: ConversationChatMap,
    mode: 'auto' | 'standalone' | 'cli' = 'auto',
  ): Promise<UsageMonitorReport> {
    const extraScanJson = this.getRecommendedExtraScanDirsJson();
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (botOnly) {
      const isoEnv = buildBotOnlyMonitorEnv(this.config.rootDir);
      fs.mkdirSync(isoEnv.ANTIGRAVITY_GEMINI_DIR, { recursive: true });
      fs.mkdirSync(isoEnv.USAGE_MONITOR_DATA_DIR, { recursive: true });
      env.ANTIGRAVITY_GEMINI_DIR = isoEnv.ANTIGRAVITY_GEMINI_DIR;
      env.USAGE_MONITOR_DATA_DIR = isoEnv.USAGE_MONITOR_DATA_DIR;
      env.USAGE_MONITOR_DISABLE_ORCA_SCAN = isoEnv.USAGE_MONITOR_DISABLE_ORCA_SCAN;
      if (autoIncludeSandboxRoots) {
        env.USAGE_MONITOR_EXTRA_SCAN_DIRS = isoEnv.USAGE_MONITOR_EXTRA_SCAN_DIRS;
      }
    } else if (autoIncludeSandboxRoots) {
      env.USAGE_MONITOR_EXTRA_SCAN_DIRS = extraScanJson;
    }
    const args = [scriptPath, 'overview', '--json', '--range', range, '--limit', '20'];
    const { stdout } = await execFilePromise(process.execPath, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
    const trimmed = stdout.trim();
    if (!trimmed) {
      throw new Error('cli-usage.mjs 未输出任何 JSON 数据');
    }
    const payload = JSON.parse(trimmed) as unknown;
    return normalizeCliUsageReportPayload(payload, range, chatMap, {
      detectedCliScript: scriptPath,
      recommendedExtraScanDirsJson: extraScanJson,
      recommendedIsolatedEnvText: this.getRecommendedIsolatedEnvText(),
      mode,
      botOnly,
      rootDir: this.config.rootDir,
    });
  }

  private buildUnavailableReport(
    enabled: boolean,
    mode: 'auto' | 'standalone' | 'cli',
    range: UsageMonitorRange,
    botOnly: boolean,
    error: string | null,
    detectedCliScript: string | null,
    fallbackNote?: string | null,
  ): UsageMonitorReport {
    return {
      enabled,
      available: false,
      source: 'none',
      mode,
      range,
      fetchedAt: Date.now(),
      cached: false,
      hasData: false,
      summary: emptySummary(),
      trend: [],
      models: [],
      sessions: [],
      diagnostics: {
        error,
        fallbackNote: fallbackNote ?? null,
        detectedCliScript,
        recommendedExtraScanDirsJson: this.getRecommendedExtraScanDirsJson(),
        botOnly,
        filteredNonBotSessions: 0,
        mixedTrafficWarning: null,
        recommendedIsolatedEnvText: this.getRecommendedIsolatedEnvText(),
      },
    };
  }

  async getReport(
    rawRange?: string,
    force = false,
    chatMap?: ConversationChatMap,
  ): Promise<UsageMonitorReport> {
    const range = normalizeMonitorRange(rawRange);
    const cfg = this.config.getUsageMonitorSettings();
    const botOnly = cfg.botOnly !== false;
    const detectedCliScript = resolveCliUsageScriptPath(cfg.pluginDir);

    if (!cfg.enabled) {
      return this.buildUnavailableReport(false, cfg.mode, range, botOnly, null, detectedCliScript);
    }

    const now = Date.now();
    if (!force) {
      const hit = this.cache.get(range);
      if (hit && hit.expiresAt > now) {
        return { ...hit.report, cached: true };
      }
    }

    const existing = this.inFlight.get(range);
    if (existing) {
      return existing;
    }

    const task = (async (): Promise<UsageMonitorReport> => {
      const token = this.config.getEffectiveSecrets().usageMonitorToken;
      let standaloneErr: string | null = null;

      if (cfg.mode === 'standalone' || cfg.mode === 'auto') {
        try {
          const report = await this.fetchFromStandalone(
            cfg.standaloneUrl,
            token,
            range,
            cfg.timeoutMs,
            botOnly,
            chatMap,
            detectedCliScript,
            cfg.mode,
          );
          this.cache.set(range, { expiresAt: Date.now() + cfg.cacheTtlSeconds * 1000, report });
          return report;
        } catch (err) {
          standaloneErr = err instanceof Error ? err.message : String(err);
          if (cfg.mode === 'standalone') {
            return this.buildUnavailableReport(true, cfg.mode, range, botOnly, standaloneErr, detectedCliScript);
          }
        }
      }

      if (cfg.mode === 'cli' || cfg.mode === 'auto') {
        if (!detectedCliScript) {
          const msg = '未检测到 cli-usage.mjs 脚本（请在 settings.json 配置只读 usageMonitor.pluginDir，或将插件安装到 ~/.gemini/config/plugins/usage-monitor）';
          return this.buildUnavailableReport(
            true,
            cfg.mode,
            range,
            botOnly,
            standaloneErr ? `${standaloneErr}；已尝试回退 CLI 但${msg}` : msg,
            null,
            standaloneErr ? `Standalone 不可用，已尝试回退 CLI: ${standaloneErr}` : null,
          );
        }
        try {
          const report = await this.fetchFromCli(
            detectedCliScript,
            range,
            cfg.timeoutMs,
            cfg.autoIncludeSandboxRoots,
            botOnly,
            chatMap,
            cfg.mode,
          );
          if (standaloneErr) {
            report.diagnostics.fallbackNote = `Standalone 不可用，已自动回退 CLI 离线扫描 (${standaloneErr})`;
          }
          this.cache.set(range, { expiresAt: Date.now() + cfg.cacheTtlSeconds * 1000, report });
          return report;
        } catch (err) {
          const cliErr = err instanceof Error ? err.message : String(err);
          return this.buildUnavailableReport(
            true,
            cfg.mode,
            range,
            botOnly,
            standaloneErr ? `Standalone: ${standaloneErr} | CLI: ${cliErr}` : cliErr,
            detectedCliScript,
            standaloneErr ? `Standalone 不可用，回退 CLI 失败` : null,
          );
        }
      }

      return this.buildUnavailableReport(true, cfg.mode, range, botOnly, '未知的采集模式', detectedCliScript);
    })();

    this.inFlight.set(range, task);
    try {
      return await task;
    } finally {
      if (this.inFlight.get(range) === task) {
        this.inFlight.delete(range);
      }
    }
  }

  /**
   * 主动探测连接（即使 enabled=false 也允许在设置页测试连通性）。
   */
  async testConnection(chatMap?: ConversationChatMap): Promise<UsageMonitorTestResult> {
    const start = Date.now();
    const cfg = this.config.getUsageMonitorSettings();
    const botOnly = cfg.botOnly !== false;
    const detectedCliScript = resolveCliUsageScriptPath(cfg.pluginDir);
    const recommendedExtraScanDirsJson = this.getRecommendedExtraScanDirsJson();
    const recommendedIsolatedEnvText = this.getRecommendedIsolatedEnvText();
    const token = this.config.getEffectiveSecrets().usageMonitorToken;

    let standaloneErr: string | null = null;
    if (cfg.mode === 'standalone' || cfg.mode === 'auto') {
      try {
        const report = await this.fetchFromStandalone(
          cfg.standaloneUrl,
          token,
          '7d',
          cfg.timeoutMs,
          botOnly,
          chatMap,
          detectedCliScript,
          cfg.mode,
        );
        return {
          available: true,
          source: 'standalone',
          latencyMs: Date.now() - start,
          hasData: report.hasData,
          calls: report.summary.calls,
          sessions: report.summary.sessions,
          error: null,
          fallbackNote: null,
          detectedCliScript,
          recommendedExtraScanDirsJson,
          botOnly,
          filteredNonBotSessions: report.diagnostics.filteredNonBotSessions,
          mixedTrafficWarning: report.diagnostics.mixedTrafficWarning ?? null,
          recommendedIsolatedEnvText,
        };
      } catch (err) {
        standaloneErr = err instanceof Error ? err.message : String(err);
        if (cfg.mode === 'standalone') {
          return {
            available: false,
            source: 'none',
            latencyMs: Date.now() - start,
            hasData: false,
            calls: 0,
            sessions: 0,
            error: standaloneErr,
            fallbackNote: null,
            detectedCliScript,
            recommendedExtraScanDirsJson,
            botOnly,
            filteredNonBotSessions: 0,
            mixedTrafficWarning: null,
            recommendedIsolatedEnvText,
          };
        }
      }
    }

    if (!detectedCliScript) {
      return {
        available: false,
        source: 'none',
        latencyMs: Date.now() - start,
        hasData: false,
        calls: 0,
        sessions: 0,
        error: standaloneErr
          ? `Standalone 不可用 (${standaloneErr})，且未检测到 cli-usage.mjs`
          : '未检测到 cli-usage.mjs 脚本（默认路径 ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-usage.mjs）',
        fallbackNote: standaloneErr ? `Standalone 不可用: ${standaloneErr}` : null,
        detectedCliScript: null,
        recommendedExtraScanDirsJson,
        botOnly,
        filteredNonBotSessions: 0,
        mixedTrafficWarning: null,
        recommendedIsolatedEnvText,
      };
    }

    try {
      const report = await this.fetchFromCli(
        detectedCliScript,
        '7d',
        cfg.timeoutMs,
        cfg.autoIncludeSandboxRoots,
        botOnly,
        chatMap,
        cfg.mode,
      );
      return {
        available: true,
        source: 'cli',
        latencyMs: Date.now() - start,
        hasData: report.hasData,
        calls: report.summary.calls,
        sessions: report.summary.sessions,
        error: null,
        fallbackNote: standaloneErr ? `Standalone 不可用，已自动回退 CLI (${standaloneErr})` : null,
        detectedCliScript,
        recommendedExtraScanDirsJson,
        botOnly,
        filteredNonBotSessions: report.diagnostics.filteredNonBotSessions,
        mixedTrafficWarning: report.diagnostics.mixedTrafficWarning ?? null,
        recommendedIsolatedEnvText,
      };
    } catch (err) {
      const cliErr = err instanceof Error ? err.message : String(err);
      return {
        available: false,
        source: 'none',
        latencyMs: Date.now() - start,
        hasData: false,
        calls: 0,
        sessions: 0,
        error: standaloneErr ? `Standalone: ${standaloneErr} | CLI: ${cliErr}` : cliErr,
        fallbackNote: standaloneErr ? 'Standalone 不可用，回退 CLI 也失败' : null,
        detectedCliScript,
        recommendedExtraScanDirsJson,
        botOnly,
        filteredNonBotSessions: 0,
        mixedTrafficWarning: null,
        recommendedIsolatedEnvText,
      };
    }
  }
}
