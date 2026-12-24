import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MemoryEntry, MemoryTier } from './types.js';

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

function makeId(): string {
  return `mem_${crypto.randomBytes(4).toString('hex')}`;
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

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.baseDir = path.join(rootDir, 'data', 'memory');
  }

  getDiaryFilePath(scope: string): string {
    if (scope === 'global') {
      return path.join(this.baseDir, 'global', 'diary.md');
    }
    return path.join(this.baseDir, 'chats', safeScopeName(scope), 'diary.md');
  }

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
          });
        }
      } else {
        // 兼容手动写入的普通 Markdown 列表项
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
      '> 本文件由机器人自动维护（diary.md），支持本地直接编辑或通过 WebUI 管理。',
      '',
    ];

    const body = entries.map((e) => {
      const isSecondary = (e.tier || 'long_term') === 'secondary';
      const meta: string[] = [];
      if (isSecondary) meta.push('tier=secondary');
      meta.push(
        `w=${Math.max(1, Math.min(5, Math.round(e.weight || 3)))}`,
        `hits=${Math.max(0, Math.round(e.hits || 0))}`,
        e.updatedAt || e.createdAt || nowIsoLocal(),
      );
      if (isSecondary && e.expiresAt) meta.push(`exp=${e.expiresAt}`);
      if (e.subject) meta.push(`subject=${e.subject.replace(/[|()]/g, '')}`);
      if (e.subjectId) meta.push(`uid=${e.subjectId.replace(/[|()]/g, '')}`);
      if (e.tags && e.tags.length > 0) {
        meta.push(`tags=${e.tags.map((t) => t.replace(/[|()]/g, '')).join(',')}`);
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
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const md = this.serializeDiaryMarkdown(scope, scopeLabel, entries);
    fs.writeFileSync(filePath, md, 'utf-8');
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
      // 自动去重检测：若已有高度相似的记忆条目则直接合并更新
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
      // 升级不降级：长期记忆不会被二级写入降级；二级记忆被长期写入匹配则自动升级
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
      };
      entries.push(saved);
    }

    // 超限时优先保留长期记忆，再淘汰权重与热度最低的冷门条目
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

    // 更新命中计数（冷热淘汰依据）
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
      lines.push('【全局长期记忆（跨会话有效）】');
      for (const e of globalCore) {
        lines.push(`- ${labelOf(e)}${e.content}`);
      }
    }
    if (chatCore.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push('【本会话核心长期记忆】');
      for (const e of chatCore) {
        lines.push(`- ${labelOf(e)}${e.content}`);
      }
    }
    if (chatSecondary.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push('【本会话近期二级记忆（有效期内）】');
      for (const e of chatSecondary) {
        lines.push(
          `- ${labelOf(e)}${e.content}${e.expiresAt ? `（有效期至 ${e.expiresAt}）` : ''}`,
        );
      }
    }
    return lines.join('\n');
  }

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
    const lines = ['【相关记忆召回（仅在自然贴题时参考，不要生硬背诵）】'];
    for (const e of recalled) {
      const scopeTag = e.scope === 'global' ? '[全局]' : '[本会话]';
      const tierTag = (e.tier || 'long_term') === 'secondary' ? '[二级/近期]' : '[长期]';
      const lbl = opts?.formatSubject ? opts.formatSubject(e.subject, e.subjectId) : e.subject;
      lines.push(`- ${scopeTag}${tierTag}${lbl ? `[${lbl}]` : ''} ${e.content}`);
    }
    return lines.join('\n');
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
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(
      p,
      JSON.stringify({ lastDate: dateStr, updatedAt: new Date().toISOString() }, null, 2),
      'utf-8',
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
    fs.mkdirSync(path.dirname(dst), { recursive: true });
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

    // 长期记忆优先，再按权重、命中次数与更新时间降序保留更优质条目，合并高度相似条目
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
