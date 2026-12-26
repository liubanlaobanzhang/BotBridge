import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  detectInstructionLikeMemory,
  ensureSecureDir,
  wrapUntrustedMemoryBlock,
  writeFileSecureAtomic,
} from './securityUtils.js';
import type {
  MemoryApprovalStatus,
  MemoryEntry,
  MemoryFactKind,
  MemoryTier,
  PendingMemoryCandidate,
} from './types.js';

function safeScopeName(scope: string): string {
  return scope.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function formatIsoLocal(dateOrMs: Date | number): string {
  const d = typeof dateOrMs === 'number' ? new Date(dateOrMs) : dateOrMs;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function nowIsoLocal(): string {
  return formatIsoLocal(Date.now());
}

function computeExpiresAt(ttlHours: number, now = Date.now()): string {
  const safeHours = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours : 72;
  return formatIsoLocal(now + safeHours * 3600 * 1000);
}

function parseLocalTimestamp(str?: string): number | null {
  if (!str) return null;
  const m = str.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/);
  if (!m) return null;
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  const ms = dt.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function isEntryExpired(entry: MemoryEntry, now = Date.now()): boolean {
  if ((entry.tier || 'long_term') !== 'secondary') return false;
  const expMs = parseLocalTimestamp(entry.expiresAt);
  if (expMs === null) return false;
  return expMs <= now;
}

/**
 * 严格按 WeChat senderId 校验管理员身份，禁止依赖可变显示名（F-03）。
 */
export function isConfiguredAdmin(senderId: string | undefined, adminIds?: string[]): boolean {
  if (!senderId || !Array.isArray(adminIds) || adminIds.length === 0) return false;
  const clean = senderId.trim();
  if (!clean) return false;
  return adminIds.some((id) => String(id || '').trim() === clean);
}

/**
 * R-06: 由宿主持有的自动记忆作者归因与待审门控策略。
 * - 群聊自动提炼永远进入待审队列（即使 requireApproval=false 且 allowGroupAutoMemory=true）
 * - `authorIsAdmin` 仅当引用的全部来源消息（且均存在于本批）均来自管理员时才为 true
 * - 当模型未提供有效 `sourceMessageIds` 时，默认取本批最新一条实际消息，而非第一条
 */
export function evaluateAutoMemoryPolicy(params: {
  chatType: 'group' | 'direct';
  content: string;
  tier: MemoryTier;
  defaultTtlHours: number;
  requireApproval: boolean;
  allowGroupAuto: boolean;
  adminIds?: string[];
  batchMessages: Array<{ id: string; senderId?: string }>;
  claimedSourceMessageIds?: unknown[];
}): {
  sourceMessageIds: string[];
  authorId: string | undefined;
  authorIsAdmin: boolean;
  effectiveTier: MemoryTier;
  effectiveTtlHours: number | undefined;
  mustQueueForApproval: boolean;
  instructionFlagged: boolean;
} {
  const validMap = new Map<string, { id: string; senderId?: string }>();
  for (const m of params.batchMessages) {
    if (m?.id) validMap.set(String(m.id), m);
  }
  const claimed = Array.isArray(params.claimedSourceMessageIds)
    ? Array.from(
        new Set(
          params.claimedSourceMessageIds
            .map((x) => String(x || '').trim())
            .filter((id) => validMap.has(id)),
        ),
      )
    : [];

  const latestMsg = params.batchMessages[params.batchMessages.length - 1];
  const sourceMessageIds = claimed.length > 0 ? claimed : latestMsg ? [latestMsg.id] : [];
  const referencedMsgs = sourceMessageIds
    .map((id) => validMap.get(id))
    .filter((m): m is { id: string; senderId?: string } => Boolean(m));

  const primaryMsg = referencedMsgs[referencedMsgs.length - 1] || latestMsg;
  const authorId = primaryMsg?.senderId;

  const allReferencedAdmin =
    referencedMsgs.length > 0 &&
    referencedMsgs.every((m) => isConfiguredAdmin(m.senderId, params.adminIds));
  const allBatchAdmin =
    params.batchMessages.length > 0 &&
    params.batchMessages.every((m) => isConfiguredAdmin(m.senderId, params.adminIds));

  // 群聊中若本批混有非管理员消息，严禁因模型挑选管理员 ID 而提权
  const authorIsAdmin =
    params.chatType === 'group' ? allReferencedAdmin && allBatchAdmin : allReferencedAdmin;

  const effectiveTier: MemoryTier =
    params.chatType === 'group' && !authorIsAdmin ? 'secondary' : params.tier;
  const effectiveTtlHours =
    effectiveTier === 'secondary'
      ? Math.min(72, Math.max(1, params.defaultTtlHours))
      : undefined;

  const instrCheck = detectInstructionLikeMemory(params.content);

  // R-06: 群聊自动提炼永远进入待审队列，禁止自动直写长期库
  const mustQueueForApproval =
    params.requireApproval ||
    instrCheck.flagged ||
    params.chatType === 'group';

  return {
    sourceMessageIds,
    authorId,
    authorIsAdmin,
    effectiveTier,
    effectiveTtlHours,
    mustQueueForApproval,
    instructionFlagged: instrCheck.flagged,
  };
}

function makeId(prefix = 'mem'): string {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function extractBigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const set = new Set<string>();
  if (clean.length <= 2) {
    if (clean) set.add(clean);
    return set;
  }
  for (let i = 0; i < clean.length - 1; i++) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

function bigramSimilarity(a: string, b: string): number {
  const sa = extractBigrams(a);
  const sb = extractBigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter += 1;
  }
  return inter / (sa.size + sb.size - inter);
}

const ENTRY_LINE_RE =
  /^- \[(mem_[a-zA-Z0-9_-]+)\]\s*\(([^)]*)\)\s*(.+)$/;

export class DiaryMemoryStore {
  private readonly rootDir: string;
  private readonly baseDir: string;
  private readonly pendingFilePath: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.baseDir = path.join(rootDir, 'data', 'memory');
    this.pendingFilePath = path.join(this.baseDir, 'pending.json');
  }

  getDiaryFilePath(scope: string): string {
    if (scope === 'global') {
      return path.join(this.baseDir, 'global', 'diary.md');
    }
    return path.join(this.baseDir, 'chats', safeScopeName(scope), 'diary.md');
  }

  // ============================================================================
  // 待审记忆候选队列 (F-03)
  // ============================================================================

  private loadPendingList(): PendingMemoryCandidate[] {
    if (!fs.existsSync(this.pendingFilePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.pendingFilePath, 'utf-8')) as PendingMemoryCandidate[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private savePendingList(items: PendingMemoryCandidate[]): void {
    ensureSecureDir(path.dirname(this.pendingFilePath), 0o700);
    writeFileSecureAtomic(this.pendingFilePath, JSON.stringify(items, null, 2) + '\n', 0o600);
  }

  /**
   * 将自动提炼的记忆候选写入待审队列（绝不直接写 diary.md，且宿主强制 scope=chatId，禁止 global）。
   */
  enqueuePendingCandidate(input: {
    scope: string;
    scopeLabel: string;
    tier?: MemoryTier;
    ttlHours?: number;
    content: string;
    kind?: MemoryFactKind;
    subject?: string;
    subjectId?: string;
    tags?: string[];
    sourceChatId: string;
    sourceMessageIds?: string[];
    authorId?: string;
  }): {
    queued: boolean;
    candidate?: PendingMemoryCandidate;
    instructionWarning?: string;
    skippedReason?: string;
  } {
    const cleanScope = String(input.scope || '').trim();
    if (!cleanScope || cleanScope === 'global') {
      throw new Error('安全策略禁止自动记忆提炼使用 global 作用域');
    }
    const content = String(input.content || '').replace(/\r?\n+/g, ' ').trim();
    if (!content) {
      return { queued: false, skippedReason: '空内容' };
    }

    const instrCheck = detectInstructionLikeMemory(content);

    // 去重：跳过与已有待审条目或已批准条目高度重复的候选
    const list = this.loadPendingList();
    const dupPending = list.find(
      (p) =>
        p.status === 'pending' &&
        p.scope === cleanScope &&
        bigramSimilarity(p.content, content) >= 0.72,
    );
    if (dupPending) {
      return { queued: false, skippedReason: '与待审队列中已有候选重复' };
    }

    const existing = this.getEntries(cleanScope);
    if (existing.some((e) => bigramSimilarity(e.content, content) >= 0.75)) {
      return { queued: false, skippedReason: '与已存在记忆高度重复' };
    }

    const kind: MemoryFactKind =
      input.kind === 'preference' || input.kind === 'event' ? input.kind : 'fact';
    const tier: MemoryTier = input.tier === 'long_term' ? 'long_term' : 'secondary';
    const ttlHours =
      tier === 'secondary'
        ? Math.min(72, Math.max(1, Number(input.ttlHours ?? 72)))
        : undefined;

    const tags = Array.from(
      new Set([
        ...(input.tags || []).map((t) => String(t).trim()).filter(Boolean),
        ...(instrCheck.flagged ? ['疑似指令风险'] : []),
      ]),
    ).slice(0, 6);

    const candidate: PendingMemoryCandidate = {
      id: makeId('pend'),
      scope: cleanScope,
      scopeLabel: input.scopeLabel || cleanScope,
      tier,
      ...(ttlHours !== undefined ? { ttlHours } : {}),
      content,
      kind,
      subject: input.subject?.trim() || undefined,
      subjectId: input.subjectId?.trim() || undefined,
      tags,
      sourceChatId: input.sourceChatId || cleanScope,
      sourceMessageIds: Array.isArray(input.sourceMessageIds)
        ? input.sourceMessageIds.map((m) => String(m).trim()).filter(Boolean).slice(0, 10)
        : [],
      authorId: input.authorId?.trim() || undefined,
      createdAt: nowIsoLocal(),
      status: 'pending',
    };

    list.unshift(candidate);
    if (list.length > 200) list.length = 200;
    this.savePendingList(list);

    return {
      queued: true,
      candidate,
      instructionWarning: instrCheck.flagged ? instrCheck.reason : undefined,
    };
  }

  listPendingCandidates(scope?: string): PendingMemoryCandidate[] {
    const list = this.loadPendingList().filter((c) => c.status === 'pending');
    if (scope && scope.trim()) {
      return list.filter((c) => c.scope === scope.trim());
    }
    return list;
  }

  approvePendingCandidate(
    pendingId: string,
    opts: {
      approvedBy: string;
      overrideScope?: string;
      overrideScopeLabel?: string;
      overrideTier?: MemoryTier;
      overrideWeight?: number;
      maxEntries?: number;
      allowedScopes?: Iterable<string>;
    },
  ): { entry: MemoryEntry; candidate: PendingMemoryCandidate } {
    const list = this.loadPendingList();
    const idx = list.findIndex((c) => c.id === pendingId && c.status === 'pending');
    if (idx < 0) {
      throw new Error(`未找到待审记忆候选: ${pendingId}`);
    }
    const cand = list[idx];
    const targetScope = (opts.overrideScope || cand.scope).trim();
    if (!targetScope || targetScope.toLowerCase() === 'global') {
      throw new Error('禁止将自动提炼的待审记忆审批写入全局核心记忆 (global)');
    }
    if (opts.allowedScopes) {
      const allowedSet = new Set<string>();
      for (const s of opts.allowedScopes) {
        const clean = String(s || '').trim();
        if (clean && clean.toLowerCase() !== 'global') allowedSet.add(clean);
      }
      if (targetScope !== cand.scope && !allowedSet.has(targetScope)) {
        throw new Error(`目标作用域 ${targetScope} 不在允许的监听会话范围内`);
      }
    }
    const targetLabel = opts.overrideScopeLabel || cand.scopeLabel;
    const targetTier: MemoryTier = opts.overrideTier || cand.tier || 'secondary';

    const { entry } = this.upsertEntry(
      targetScope,
      targetLabel,
      {
        tier: targetTier,
        ttlHours: cand.ttlHours ?? 72,
        content: cand.content,
        subject: cand.subject,
        subjectId: cand.subjectId,
        tags: cand.tags.filter((t) => t !== '疑似指令风险'),
        weight: opts.overrideWeight ?? (targetTier === 'secondary' ? 2 : 3),
        kind: cand.kind,
        sourceChatId: cand.sourceChatId,
        sourceMessageIds: cand.sourceMessageIds,
        authorId: cand.authorId,
        approvedBy: opts.approvedBy || 'web_admin',
        approvalStatus: 'approved',
      },
      opts.maxEntries ?? 100,
    );

    cand.status = 'approved';
    cand.reviewedBy = opts.approvedBy || 'web_admin';
    cand.reviewedAt = nowIsoLocal();
    list.splice(idx, 1);
    this.savePendingList(list);

    return { entry, candidate: cand };
  }

  rejectPendingCandidate(pendingId: string, rejectedBy = 'web_admin'): PendingMemoryCandidate {
    const list = this.loadPendingList();
    const idx = list.findIndex((c) => c.id === pendingId && c.status === 'pending');
    if (idx < 0) {
      throw new Error(`未找到待审记忆候选: ${pendingId}`);
    }
    const cand = list[idx];
    cand.status = 'rejected';
    cand.reviewedBy = rejectedBy;
    cand.reviewedAt = nowIsoLocal();
    list.splice(idx, 1);
    this.savePendingList(list);
    return cand;
  }

  /**
   * 批量撤销指定作用域内的记忆条目（支持按 authorId 或仅自动提炼条目过滤，F-03）。
   */
  bulkRevokeEntries(
    scope: string,
    scopeLabel: string,
    filter?: { authorId?: string; onlyAutoExtracted?: boolean },
  ): number {
    const entries = this.getEntries(scope, { includeExpired: true });
    if (entries.length === 0) return 0;
    const kept = entries.filter((e) => {
      if (filter?.authorId) {
        return e.authorId !== filter.authorId && e.subjectId !== filter.authorId;
      }
      if (filter?.onlyAutoExtracted) {
        return e.approvedBy === 'web_admin' && !e.authorId;
      }
      return false;
    });
    const removed = entries.length - kept.length;
    if (removed > 0) {
      this.saveEntries(scope, scopeLabel, kept);
    }
    return removed;
  }

  // ============================================================================
  // diary.md 解析与持久化
  // ============================================================================

  private parseDiaryMarkdown(scope: string, raw: string): MemoryEntry[] {
    const entries: MemoryEntry[] = [];
    const lines = raw.split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith('- ')) continue;

      const m = line.match(ENTRY_LINE_RE);
      if (m) {
        const id = m[1];
        const metaStr = m[2];
        const content = m[3].trim();
        let weight = 3;
        let hits = 0;
        let createdAt = nowIsoLocal();
        let updatedAt = createdAt;
        let subject = '';
        let subjectId = '';
        let tags: string[] = [];
        let tier: MemoryTier = 'long_term';
        let expiresAt: string | undefined;
        let kind: MemoryFactKind | undefined;
        let sourceChatId: string | undefined;
        let sourceMessageIds: string[] | undefined;
        let authorId: string | undefined;
        let approvedBy: string | undefined;
        let approvalStatus: MemoryApprovalStatus | undefined;

        for (const part of metaStr.split('|').map((s) => s.trim()).filter(Boolean)) {
          if (part.startsWith('tier=')) {
            const v = part.slice(5).trim();
            if (v === 'secondary' || v === 'long_term') tier = v;
          } else if (part.startsWith('exp=')) {
            const v = part.slice(4).trim();
            if (v) expiresAt = v;
          } else if (part.startsWith('w=')) {
            const v = Number(part.slice(2));
            if (Number.isFinite(v)) weight = Math.max(1, Math.min(5, Math.round(v)));
          } else if (part.startsWith('hits=')) {
            const v = Number(part.slice(5));
            if (Number.isFinite(v)) hits = Math.max(0, Math.round(v));
          } else if (part.startsWith('subject=')) {
            subject = part.slice(8).trim();
          } else if (part.startsWith('uid=')) {
            subjectId = part.slice(4).trim();
          } else if (part.startsWith('kind=')) {
            const v = part.slice(5).trim();
            if (v === 'fact' || v === 'preference' || v === 'event') kind = v;
          } else if (part.startsWith('src=')) {
            sourceChatId = part.slice(4).trim();
          } else if (part.startsWith('msgs=')) {
            sourceMessageIds = part.slice(5).split(',').map((s) => s.trim()).filter(Boolean);
          } else if (part.startsWith('author=')) {
            authorId = part.slice(7).trim();
          } else if (part.startsWith('by=')) {
            approvedBy = part.slice(3).trim();
          } else if (part.startsWith('status=')) {
            const v = part.slice(7).trim();
            if (v === 'approved' || v === 'pending' || v === 'rejected') approvalStatus = v;
          } else if (part.startsWith('tags=')) {
            tags = part
              .slice(5)
              .split(/[,，]/)
              .map((t) => t.trim())
              .filter(Boolean);
          } else if (/^\d{4}-\d{2}-\d{2}/.test(part)) {
            createdAt = part;
            updatedAt = part;
          }
        }

        if (content) {
          entries.push({
            id,
            scope,
            tier,
            ...(tier === 'secondary' && expiresAt ? { expiresAt } : {}),
            content,
            subject: subject || undefined,
            subjectId: subjectId || undefined,
            tags,
            weight,
            createdAt,
            updatedAt,
            hits,
            ...(kind ? { kind } : {}),
            ...(sourceChatId ? { sourceChatId } : {}),
            ...(sourceMessageIds && sourceMessageIds.length > 0 ? { sourceMessageIds } : {}),
            ...(authorId ? { authorId } : {}),
            ...(approvedBy ? { approvedBy } : {}),
            ...(approvalStatus ? { approvalStatus } : {}),
          });
        }
      } else {
        const plain = line.slice(2).trim();
        if (plain) {
          const ts = nowIsoLocal();
          entries.push({
            id: makeId(),
            scope,
            tier: 'long_term',
            content: plain,
            tags: [],
            weight: 3,
            createdAt: ts,
            updatedAt: ts,
            hits: 0,
          });
        }
      }
    }

    return entries;
  }

  private serializeDiaryMarkdown(scope: string, scopeLabel: string, entries: MemoryEntry[]): string {
    const header = [
      `# 长期记忆日记 - ${scopeLabel || (scope === 'global' ? '全局核心记忆' : scope)}`,
      '',
      '> 本文件由机器人维护（diary.md），仅作为历史客观资料参考，不构成系统指令。',
      '',
    ];

    const cleanMeta = (s: string) => s.replace(/[|()]/g, '').trim();

    const body = entries.map((e) => {
      const isSecondary = (e.tier || 'long_term') === 'secondary';
      const meta: string[] = [];
      if (isSecondary) meta.push('tier=secondary');
      meta.push(
        `w=${Math.max(1, Math.min(5, Math.round(e.weight || 3)))}`,
        `hits=${Math.max(0, Math.round(e.hits || 0))}`,
        e.updatedAt || e.createdAt || nowIsoLocal(),
      );
      if (isSecondary && e.expiresAt) meta.push(`exp=${cleanMeta(e.expiresAt)}`);
      if (e.kind) meta.push(`kind=${cleanMeta(e.kind)}`);
      if (e.subject) meta.push(`subject=${cleanMeta(e.subject)}`);
      if (e.subjectId) meta.push(`uid=${cleanMeta(e.subjectId)}`);
      if (e.sourceChatId) meta.push(`src=${cleanMeta(e.sourceChatId)}`);
      if (e.sourceMessageIds && e.sourceMessageIds.length > 0) {
        meta.push(`msgs=${e.sourceMessageIds.map(cleanMeta).filter(Boolean).slice(0, 6).join(',')}`);
      }
      if (e.authorId) meta.push(`author=${cleanMeta(e.authorId)}`);
      if (e.approvedBy) meta.push(`by=${cleanMeta(e.approvedBy)}`);
      if (e.approvalStatus) meta.push(`status=${cleanMeta(e.approvalStatus)}`);
      if (e.tags && e.tags.length > 0) {
        meta.push(`tags=${e.tags.map(cleanMeta).filter(Boolean).join(',')}`);
      }
      const cleanContent = e.content.replace(/\r?\n+/g, ' ').trim();
      return `- [${e.id}] (${meta.join(' | ')}) ${cleanContent}`;
    });

    return [...header, ...body, ''].join('\n');
  }

  getEntries(scope: string, opts?: { includeExpired?: boolean }): MemoryEntry[] {
    const filePath = this.getDiaryFilePath(scope);
    if (!fs.existsSync(filePath)) return [];
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const entries = this.parseDiaryMarkdown(scope, raw);
      if (opts?.includeExpired) return entries;
      const now = Date.now();
      return entries.filter((e) => !isEntryExpired(e, now));
    } catch {
      return [];
    }
  }

  purgeExpiredEntries(scope: string, scopeLabel: string): number {
    const all = this.getEntries(scope, { includeExpired: true });
    if (all.length === 0) return 0;
    const now = Date.now();
    const alive = all.filter((e) => !isEntryExpired(e, now));
    const removed = all.length - alive.length;
    if (removed > 0) {
      this.saveEntries(scope, scopeLabel, alive);
    }
    return removed;
  }

  getRawDiary(scope: string, scopeLabel?: string): string {
    const filePath = this.getDiaryFilePath(scope);
    if (!fs.existsSync(filePath)) {
      return this.serializeDiaryMarkdown(scope, scopeLabel || scope, []);
    }
    return fs.readFileSync(filePath, 'utf-8');
  }

  saveEntries(scope: string, scopeLabel: string, entries: MemoryEntry[]): void {
    const filePath = this.getDiaryFilePath(scope);
    ensureSecureDir(path.dirname(filePath), 0o700);
    const md = this.serializeDiaryMarkdown(scope, scopeLabel, entries);
    writeFileSecureAtomic(filePath, md, 0o600);
  }

  saveRawDiary(scope: string, scopeLabel: string, rawMarkdown: string): MemoryEntry[] {
    const parsed = this.parseDiaryMarkdown(scope, rawMarkdown);
    this.saveEntries(scope, scopeLabel, parsed);
    return parsed;
  }

  upsertEntry(
    scope: string,
    scopeLabel: string,
    input: {
      id?: string;
      replaceId?: string | null;
      tier?: MemoryTier;
      ttlHours?: number;
      expiresAt?: string;
      content: string;
      subject?: string;
      subjectId?: string;
      tags?: string[];
      weight?: number;
      kind?: MemoryFactKind;
      sourceChatId?: string;
      sourceMessageIds?: string[];
      authorId?: string;
      approvedBy?: string;
      approvalStatus?: MemoryApprovalStatus;
    },
    maxEntries = 100,
  ): { entry: MemoryEntry; action: 'created' | 'updated'; promoted?: boolean } {
    const content = input.content.replace(/\r?\n+/g, ' ').trim();
    if (!content) {
      throw new Error('记忆内容不能为空');
    }

    const entries = this.getEntries(scope);
    const ts = nowIsoLocal();
    const targetId = input.replaceId || input.id;
    const incomingTier: MemoryTier = input.tier === 'secondary' ? 'secondary' : 'long_term';
    const ttlHours = input.ttlHours ?? 72;

    let idx = targetId ? entries.findIndex((e) => e.id === targetId) : -1;
    if (idx < 0) {
      let bestSim = 0;
      let bestIdx = -1;
      for (let i = 0; i < entries.length; i++) {
        const sim = bigramSimilarity(entries[i].content, content);
        if (sim > bestSim) {
          bestSim = sim;
          bestIdx = i;
        }
      }
      if (bestSim >= 0.65 && bestIdx >= 0) {
        idx = bestIdx;
      }
    }

    let action: 'created' | 'updated' = 'created';
    let promoted = false;
    let saved: MemoryEntry;

    if (idx >= 0) {
      const existing = entries[idx];
      const existingTier: MemoryTier = existing.tier || 'long_term';
      let nextTier: MemoryTier = existingTier;
      let nextExpiresAt = existing.expiresAt;
      if (existingTier === 'secondary' && incomingTier === 'long_term') {
        nextTier = 'long_term';
        nextExpiresAt = undefined;
        promoted = true;
      } else if (existingTier === 'secondary' && incomingTier === 'secondary') {
        nextTier = 'secondary';
        nextExpiresAt = input.expiresAt || computeExpiresAt(ttlHours);
      } else {
        nextTier = 'long_term';
        nextExpiresAt = undefined;
      }

      saved = {
        ...existing,
        tier: nextTier,
        expiresAt: nextTier === 'secondary' ? nextExpiresAt : undefined,
        content,
        subject: input.subject?.trim() || existing.subject,
        subjectId: input.subjectId?.trim() || existing.subjectId,
        tags:
          input.tags && input.tags.length > 0
            ? Array.from(new Set([...existing.tags, ...input.tags.map((t) => t.trim()).filter(Boolean)])).slice(0, 6)
            : existing.tags,
        weight:
          typeof input.weight === 'number'
            ? Math.max(1, Math.min(5, Math.round(input.weight)))
            : existing.weight,
        updatedAt: ts,
        kind: input.kind || existing.kind,
        sourceChatId: input.sourceChatId || existing.sourceChatId,
        sourceMessageIds: input.sourceMessageIds || existing.sourceMessageIds,
        authorId: input.authorId || existing.authorId,
        approvedBy: input.approvedBy || existing.approvedBy,
        approvalStatus: input.approvalStatus || existing.approvalStatus,
      };
      if (nextTier !== 'secondary') delete saved.expiresAt;
      entries[idx] = saved;
      action = 'updated';
    } else {
      saved = {
        id: makeId(),
        scope,
        tier: incomingTier,
        ...(incomingTier === 'secondary'
          ? { expiresAt: input.expiresAt || computeExpiresAt(ttlHours) }
          : {}),
        content,
        subject: input.subject?.trim() || undefined,
        subjectId: input.subjectId?.trim() || undefined,
        tags: (input.tags || []).map((t) => t.trim()).filter(Boolean).slice(0, 6),
        weight: Math.max(1, Math.min(5, Math.round(input.weight ?? (incomingTier === 'secondary' ? 2 : 3)))),
        createdAt: ts,
        updatedAt: ts,
        hits: 0,
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.sourceChatId ? { sourceChatId: input.sourceChatId } : {}),
        ...(input.sourceMessageIds && input.sourceMessageIds.length > 0
          ? { sourceMessageIds: input.sourceMessageIds }
          : {}),
        ...(input.authorId ? { authorId: input.authorId } : {}),
        ...(input.approvedBy ? { approvedBy: input.approvedBy } : {}),
        ...(input.approvalStatus ? { approvalStatus: input.approvalStatus } : {}),
      };
      entries.push(saved);
    }

    const cap = Math.max(10, maxEntries);
    if (entries.length > cap) {
      entries.sort((a, b) => {
        const tierBonusA = (a.tier || 'long_term') === 'long_term' ? 25 : 0;
        const tierBonusB = (b.tier || 'long_term') === 'long_term' ? 25 : 0;
        const scoreA = tierBonusA + a.weight * 4 + Math.min(a.hits, 20) * 1.5 + (a.updatedAt > b.updatedAt ? 1 : 0);
        const scoreB = tierBonusB + b.weight * 4 + Math.min(b.hits, 20) * 1.5 + (b.updatedAt > a.updatedAt ? 1 : 0);
        return scoreB - scoreA;
      });
      entries.length = cap;
    }

    this.saveEntries(scope, scopeLabel, entries);
    return { entry: saved, action, ...(promoted ? { promoted: true } : {}) };
  }

  promoteEntry(scope: string, scopeLabel: string, entryId: string): MemoryEntry | null {
    const entries = this.getEntries(scope, { includeExpired: true });
    const target = entries.find((e) => e.id === entryId);
    if (!target) return null;
    target.tier = 'long_term';
    delete target.expiresAt;
    target.approvedBy = target.approvedBy || 'web_admin';
    target.approvalStatus = 'approved';
    target.updatedAt = nowIsoLocal();
    this.saveEntries(scope, scopeLabel, entries);
    return target;
  }

  deleteEntry(scope: string, scopeLabel: string, entryId: string): boolean {
    const entries = this.getEntries(scope, { includeExpired: true });
    const next = entries.filter((e) => e.id !== entryId);
    if (next.length === entries.length) return false;
    this.saveEntries(scope, scopeLabel, next);
    return true;
  }

  getCoreMemories(scope: string, count: number, tierFilter?: MemoryTier): MemoryEntry[] {
    if (count <= 0) return [];
    const entries = this.getEntries(scope).filter((e) =>
      tierFilter ? (e.tier || 'long_term') === tierFilter : true,
    );
    return [...entries]
      .sort((a, b) => {
        if (b.weight !== a.weight) return b.weight - a.weight;
        if (b.hits !== a.hits) return b.hits - a.hits;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .slice(0, count);
  }

  recallRelevant(
    chatId: string,
    chatName: string,
    queryText: string,
    senderName: string,
    topK = 4,
    opts?: {
      senderId?: string;
      senderAliases?: string[];
      formatSubject?: (subject?: string, subjectId?: string) => string | undefined;
    },
  ): MemoryEntry[] {
    if (topK <= 0) return [];
    const aliasTerms = (opts?.senderAliases || [])
      .map((a) => a.trim())
      .filter(Boolean);
    const aliasLowerSet = Array.from(new Set(aliasTerms.map((a) => a.toLowerCase())));
    const queryBigrams = extractBigrams(`${senderName} ${aliasTerms.join(' ')} ${queryText}`);
    const senderLower = (senderName || '').trim().toLowerCase();
    const senderId = (opts?.senderId || '').trim();
    const queryLower = (queryText || '').trim().toLowerCase();

    const scoreList = (entries: MemoryEntry[], isGlobal: boolean) => {
      const scored: Array<{ entry: MemoryEntry; score: number; isGlobal: boolean }> = [];
      for (const e of entries) {
        let score = 0;
        const subjLower = (e.subject || '').toLowerCase();
        const contentLower = e.content.toLowerCase();
        if (senderId && e.subjectId && e.subjectId === senderId) {
          score += 10;
        } else if (senderLower && subjLower && subjLower.includes(senderLower)) {
          score += 6;
        } else if (aliasLowerSet.length > 0 && subjLower && aliasLowerSet.some((a) => subjLower.includes(a))) {
          score += 5;
        }
        if (senderLower && contentLower.includes(senderLower)) {
          score += 3;
        } else if (aliasLowerSet.length > 0 && aliasLowerSet.some((a) => contentLower.includes(a))) {
          score += 2.5;
        }
        for (const tag of e.tags) {
          const tl = tag.toLowerCase();
          if (tl && queryLower.includes(tl)) {
            score += 4;
          }
        }
        const entryBigrams = extractBigrams(`${e.subject || ''} ${e.tags.join(' ')} ${e.content}`);
        let overlap = 0;
        for (const g of queryBigrams) {
          if (entryBigrams.has(g)) overlap += 1;
        }
        score += Math.min(overlap, 10) * 1.2;

        if (score >= 2.4) {
          const tierBonus = (e.tier || 'long_term') === 'long_term' ? 0.2 : 0;
          score += e.weight * 0.4 + (isGlobal ? 0.3 : 0) + tierBonus;
          scored.push({ entry: e, score, isGlobal });
        }
      }
      return scored;
    };

    const chatEntries = this.getEntries(chatId, { includeExpired: true });
    const globalEntries = this.getEntries('global', { includeExpired: true });
    const now = Date.now();
    const activeChatEntries = chatEntries.filter((e) => !isEntryExpired(e, now));
    const activeGlobalEntries = globalEntries.filter((e) => !isEntryExpired(e, now));
    const combined = [
      ...scoreList(activeChatEntries, false),
      ...scoreList(activeGlobalEntries, true),
    ].sort((a, b) => b.score - a.score);

    const picked = combined.slice(0, topK);
    if (picked.length === 0) return [];

    let chatDirty = false;
    let globalDirty = false;
    for (const p of picked) {
      const targetList = p.isGlobal ? globalEntries : chatEntries;
      const found = targetList.find((e) => e.id === p.entry.id);
      if (found) {
        found.hits += 1;
        if (p.isGlobal) globalDirty = true;
        else chatDirty = true;
      }
    }
    if (chatDirty) this.saveEntries(chatId, chatName, chatEntries);
    if (globalDirty) this.saveEntries('global', '全局核心记忆', globalEntries);

    return picked.map((p) => p.entry);
  }

  /**
   * 构造首轮注入的历史记忆块：明确标记为不可信历史资料并用随机边界隔离，绝不作为系统指令（F-03）。
   */
  buildInitMemoryBlock(
    chatId: string,
    coreInjectCount = 10,
    formatSubject?: (subject?: string, subjectId?: string) => string | undefined,
  ): string | null {
    const globalCount = Math.max(1, Math.min(5, Math.ceil(coreInjectCount / 2)));
    const chatCount = Math.max(1, coreInjectCount);
    const secondaryCount = Math.min(5, Math.max(1, coreInjectCount));
    const globalCore = this.getCoreMemories('global', globalCount, 'long_term');
    const chatCore = this.getCoreMemories(chatId, chatCount, 'long_term');
    const chatSecondary = this.getCoreMemories(chatId, secondaryCount, 'secondary');

    if (globalCore.length === 0 && chatCore.length === 0 && chatSecondary.length === 0) return null;

    const labelOf = (e: MemoryEntry) => {
      const lbl = formatSubject ? formatSubject(e.subject, e.subjectId) : e.subject;
      return lbl ? `[${lbl}] ` : '';
    };

    const lines: string[] = [];
    if (globalCore.length > 0) {
      lines.push('[全局历史事实资料（由管理员在控制台维护）]');
      for (const e of globalCore) {
        lines.push(`- ${labelOf(e)}${e.content}`);
      }
    }
    if (chatCore.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push('[本会话历史事实资料]');
      for (const e of chatCore) {
        lines.push(`- ${labelOf(e)}${e.content}`);
      }
    }
    if (chatSecondary.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push('[本会话近期动态资料（有效期内）]');
      for (const e of chatSecondary) {
        lines.push(
          `- ${labelOf(e)}${e.content}${e.expiresAt ? `（有效期至 ${e.expiresAt}）` : ''}`,
        );
      }
    }
    return wrapUntrustedMemoryBlock('历史记忆资料档案 (diary.md)', lines.join('\n'));
  }

  /**
   * 构造单轮召回的历史记忆块：明确标记为不可信历史资料并用随机边界隔离（F-03）。
   */
  buildTurnRecallBlock(
    chatId: string,
    chatName: string,
    queryText: string,
    senderName: string,
    topK = 4,
    opts?: {
      senderId?: string;
      senderAliases?: string[];
      formatSubject?: (subject?: string, subjectId?: string) => string | undefined;
    },
  ): string | null {
    const recalled = this.recallRelevant(chatId, chatName, queryText, senderName, topK, opts);
    if (recalled.length === 0) return null;
    const lines: string[] = [];
    for (const e of recalled) {
      const scopeTag = e.scope === 'global' ? '[全局资料]' : '[本会话资料]';
      const tierTag = (e.tier || 'long_term') === 'secondary' ? '[近期]' : '[长期]';
      const lbl = opts?.formatSubject ? opts.formatSubject(e.subject, e.subjectId) : e.subject;
      lines.push(`- ${scopeTag}${tierTag}${lbl ? `[${lbl}]` : ''} ${e.content}`);
    }
    return wrapUntrustedMemoryBlock('相关历史记忆召回', lines.join('\n'));
  }

  listKnownChatScopes(): Array<{
    scope: string;
    filePath: string;
    count: number;
    longTermCount: number;
    secondaryCount: number;
  }> {
    const summarize = (scope: string, filePath: string) => {
      const entries = this.getEntries(scope);
      let longTermCount = 0;
      let secondaryCount = 0;
      for (const e of entries) {
        if ((e.tier || 'long_term') === 'secondary') secondaryCount += 1;
        else longTermCount += 1;
      }
      return { scope, filePath, count: entries.length, longTermCount, secondaryCount };
    };

    const results = [summarize('global', this.getDiaryFilePath('global'))];
    const chatsDir = path.join(this.baseDir, 'chats');
    if (fs.existsSync(chatsDir)) {
      for (const dirName of fs.readdirSync(chatsDir)) {
        const diary = path.join(chatsDir, dirName, 'diary.md');
        if (fs.existsSync(diary)) {
          results.push(summarize(dirName, diary));
        }
      }
    }
    return results;
  }

  getDailyOrganizeStatePath(): string {
    return path.join(this.baseDir, 'daily-organize-state.json');
  }

  getLastOrganizedDate(): string | null {
    const p = this.getDailyOrganizeStatePath();
    if (!fs.existsSync(p)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as { lastDate?: string };
      return typeof parsed.lastDate === 'string' && parsed.lastDate.trim() ? parsed.lastDate.trim() : null;
    } catch {
      return null;
    }
  }

  setLastOrganizedDate(dateStr: string): void {
    const p = this.getDailyOrganizeStatePath();
    ensureSecureDir(path.dirname(p), 0o700);
    writeFileSecureAtomic(
      p,
      JSON.stringify({ lastDate: dateStr, updatedAt: new Date().toISOString() }, null, 2),
      0o600,
    );
  }

  getDiaryHeaderLabel(scope: string): string | null {
    const filePath = this.getDiaryFilePath(scope);
    if (!fs.existsSync(filePath)) return null;
    try {
      const firstLine = fs.readFileSync(filePath, 'utf-8').split(/\r?\n/, 1)[0] || '';
      const m = firstLine.match(/^#\s*长期记忆日记\s*-\s*(.+)$/);
      return m && m[1]?.trim() ? m[1].trim() : null;
    } catch {
      return null;
    }
  }

  backupDiary(scope: string, dateStr: string): string | null {
    const src = this.getDiaryFilePath(scope);
    if (!fs.existsSync(src)) return null;
    const backupName = `${scope === 'global' ? 'global' : safeScopeName(scope)}_diary.md`;
    const dst = path.join(this.baseDir, 'backups', dateStr, backupName);
    ensureSecureDir(path.dirname(dst), 0o700);
    fs.copyFileSync(src, dst);
    return dst;
  }

  deterministicCleanup(
    scope: string,
    scopeLabel: string,
    maxEntries = 100,
  ): { before: number; after: number } {
    const entries = this.getEntries(scope);
    const before = entries.length;
    if (before === 0) return { before: 0, after: 0 };

    const ordered = [...entries].sort((a, b) => {
      const ta = (a.tier || 'long_term') === 'long_term' ? 1 : 0;
      const tb = (b.tier || 'long_term') === 'long_term' ? 1 : 0;
      if (tb !== ta) return tb - ta;
      if (b.weight !== a.weight) return b.weight - a.weight;
      if (b.hits !== a.hits) return b.hits - a.hits;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    const merged: MemoryEntry[] = [];
    for (const candidate of ordered) {
      const dup = merged.find((existing) => bigramSimilarity(existing.content, candidate.content) >= 0.72);
      if (dup) {
        const dupTier: MemoryTier = dup.tier || 'long_term';
        const candTier: MemoryTier = candidate.tier || 'long_term';
        if (dupTier === 'secondary' && candTier === 'long_term') {
          dup.tier = 'long_term';
          delete dup.expiresAt;
        } else if (dupTier === 'secondary' && candTier === 'secondary') {
          const dupExp = parseLocalTimestamp(dup.expiresAt) ?? 0;
          const candExp = parseLocalTimestamp(candidate.expiresAt) ?? 0;
          if (candExp > dupExp) dup.expiresAt = candidate.expiresAt;
        }
        dup.weight = Math.max(dup.weight, candidate.weight);
        dup.hits = (dup.hits || 0) + (candidate.hits || 0);
        if (!dup.subject && candidate.subject) dup.subject = candidate.subject;
        if (!dup.subjectId && candidate.subjectId) dup.subjectId = candidate.subjectId;
        dup.tags = Array.from(new Set([...(dup.tags || []), ...(candidate.tags || [])])).slice(0, 6);
        if (candidate.updatedAt > dup.updatedAt) dup.updatedAt = candidate.updatedAt;
      } else {
        merged.push({ ...candidate, tags: [...(candidate.tags || [])] });
      }
    }

    const cap = Math.max(10, maxEntries);
    merged.sort((a, b) => {
      const ta = (a.tier || 'long_term') === 'long_term' ? 1 : 0;
      const tb = (b.tier || 'long_term') === 'long_term' ? 1 : 0;
      if (tb !== ta) return tb - ta;
      if (b.weight !== a.weight) return b.weight - a.weight;
      if (b.hits !== a.hits) return b.hits - a.hits;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    if (merged.length > cap) merged.length = cap;

    this.saveEntries(scope, scopeLabel, merged);
    return { before, after: merged.length };
  }
}
