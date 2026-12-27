import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { GoogleGenAI } from '@google/genai';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import type { ConfigManager } from './config.js';
import type { MemoryEntry, MemoryRelation } from './types.js';

export const DEFAULT_EMBEDDING_MODEL = 'gemini-embedding-001';
export const DEFAULT_EMBEDDING_DIM = 768;

export interface CustomEmbedFn {
  (texts: string[], taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY'): Promise<Array<number[] | null>>;
}

export interface RetrievedMemoryItem {
  entry: MemoryEntry;
  score: number;
  source: 'local' | 'global' | 'cross_group' | 'relation_hop';
  sourceLabel?: string;
  relationHint?: string;
}

export interface HybridRecallMetrics {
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
  crossGroupHits: number;
  recalledCount: number;
  totalMs: number;
}

const CROSS_GROUP_CUE_RE = /群里|群友|其他群|别的群|上次在群|之前在群|群聊|大伙|大家在群/;

export interface HybridRecallOptions {
  chatId: string;
  chatType: 'group' | 'direct';
  queryText: string;
  senderId?: string;
  senderName?: string;
  senderAliases?: string[];
  topK?: number;
  /** 仅私聊可传入：群聊 chatId -> 群显示名映射，严格禁止传入私聊 ID */
  groupScopes?: Map<string, string>;
  allowCrossGroupRead?: boolean;
  /** 用于跨会话读取人物档案的回调 */
  getCrossGroupPersonMemories?: (
    peerSenderId: string,
    groupScopes: Map<string, string>,
  ) => Array<{ entry: MemoryEntry; groupName: string }>;
  /** 跳过向量查询（如纯同步测试场景） */
  skipEmbedding?: boolean;
  /** 可选：接收各子阶段耗时与命中统计 */
  onMetrics?: (metrics: HybridRecallMetrics) => void;
}

export function l2Normalize(vec: number[]): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]) || 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  const out = new Float32Array(vec.length);
  if (norm <= 0) return out;
  for (let i = 0; i < vec.length; i++) {
    out[i] = (Number(vec[i]) || 0) / norm;
  }
  return out;
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

function encodeFloat32(vec: Float32Array): string {
  const buf = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
  return buf.toString('base64');
}

function decodeFloat32(b64: string, expectedDim?: number): Float32Array | null {
  try {
    const buf = Buffer.from(b64, 'base64');
    if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null;
    const count = buf.byteLength / 4;
    if (expectedDim && count !== expectedDim) return null;
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    return new Float32Array(copy.buffer);
  } catch {
    return null;
  }
}

export function entryTextForEmbedding(entry: MemoryEntry): string {
  const parts: string[] = [];
  if (entry.subject) parts.push(`人物:${entry.subject}`);
  if (entry.topicTitle) parts.push(`话题:${entry.topicTitle}`);
  if (entry.tags && entry.tags.length > 0) parts.push(`标签:${entry.tags.join(',')}`);
  parts.push(entry.content);
  if (entry.relations && entry.relations.length > 0) {
    parts.push(
      `关系:${entry.relations.map((r) => `${r.targetName}(${r.relation})`).join(',')}`,
    );
  }
  return parts.join(' | ').trim();
}

export function hashEntryText(text: string): string {
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 16);
}

export function extractBigrams(text: string): Set<string> {
  const clean = (text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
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

export function bigramSimilarity(a: string, b: string): number {
  const sa = extractBigrams(a);
  const sb = extractBigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter += 1;
  }
  return inter / (sa.size + sb.size - inter);
}

function tokenizeSimple(text: string): string[] {
  const matches = (text || '').toLowerCase().match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{1,}/g);
  return matches ? matches : [];
}

/**
 * Gemini Embedding 客户端（复用 AI Studio API Key 与代理，严格不改全局 dispatcher）。
 * 默认使用 gemini-embedding-001 + outputDimensionality=768 + 手动 L2 归一化。
 */
export class GeminiEmbeddingClient {
  private readonly config: ConfigManager;
  private readonly dim: number;
  private readonly customEmbedFn?: CustomEmbedFn;
  private proxyAgentCache: { url: string; agent: ProxyAgent } | null = null;
  private aiCache: { key: string; proxy: string; ai: GoogleGenAI } | null = null;

  constructor(
    config: ConfigManager,
    opts?: { dim?: number; customEmbedFn?: CustomEmbedFn },
  ) {
    this.config = config;
    this.dim = opts?.dim ?? DEFAULT_EMBEDDING_DIM;
    this.customEmbedFn = opts?.customEmbedFn;
  }

  getModel(): string {
    return this.config.getSettings().memory?.embeddingModel?.trim() || DEFAULT_EMBEDDING_MODEL;
  }

  getDim(): number {
    return this.dim;
  }

  isEnabled(): boolean {
    if (this.customEmbedFn) return true;
    const mem = this.config.getSettings().memory;
    if (mem?.embeddingEnabled === false) return false;
    return this.getApiKey().length > 0;
  }

  private getApiKey(): string {
    const ext = this.config.getEffectiveSecrets();
    if (ext.aiStudioApiKey) return ext.aiStudioApiKey;
    if (ext.decisionApiKey) return ext.decisionApiKey;
    return (process.env.GEMINI_API_KEY || '').trim();
  }

  private getProxyUrl(): string {
    const s = this.config.getSettings();
    const own = s.aiStudio?.proxyUrl?.trim();
    if (own) return own;
    const dec = s.decision?.proxyUrl?.trim();
    if (dec) return dec;
    return (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '').trim();
  }

  private getProxyAgent(proxyUrl: string): ProxyAgent | undefined {
    if (!proxyUrl) return undefined;
    if (this.proxyAgentCache && this.proxyAgentCache.url === proxyUrl) {
      return this.proxyAgentCache.agent;
    }
    const agent = new ProxyAgent(proxyUrl);
    this.proxyAgentCache = { url: proxyUrl, agent };
    return agent;
  }

  private getAiClient(): GoogleGenAI | null {
    const key = this.getApiKey();
    if (!key) return null;
    const proxy = this.getProxyUrl();
    if (this.aiCache && this.aiCache.key === key && this.aiCache.proxy === proxy) {
      return this.aiCache.ai;
    }
    const dispatcher = this.getProxyAgent(proxy);
    const customFetch = dispatcher
      ? (input: string | URL | Request, init?: RequestInit) =>
          undiciFetch(input as any, {
            ...(init as any),
            dispatcher,
          }) as unknown as Promise<Response>
      : undefined;
    const ai = new GoogleGenAI({
      apiKey: key,
      ...(customFetch ? { httpOptions: { fetch: customFetch } } : {}),
    });
    this.aiCache = { key, proxy, ai };
    return ai;
  }

  async embedDocuments(
    texts: string[],
    timeoutMs = 15000,
  ): Promise<Array<Float32Array | null>> {
    if (texts.length === 0) return [];
    if (this.customEmbedFn) {
      const raw = await this.customEmbedFn(texts, 'RETRIEVAL_DOCUMENT');
      return raw.map((v) => (Array.isArray(v) && v.length > 0 ? l2Normalize(v) : null));
    }
    if (!this.isEnabled()) return texts.map(() => null);
    const ai = this.getAiClient();
    if (!ai) return texts.map(() => null);

    const model = this.getModel();
    const out: Array<Float32Array | null> = [];
    const batchSize = 32;

    for (let i = 0; i < texts.length; i += batchSize) {
      const chunk = texts.slice(i, i + batchSize);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const resp = await ai.models.embedContent({
          model,
          contents: chunk,
          config: {
            taskType: 'RETRIEVAL_DOCUMENT',
            outputDimensionality: this.dim,
            abortSignal: controller.signal,
          },
        });
        const list = resp.embeddings || [];
        for (let j = 0; j < chunk.length; j++) {
          const vals = list[j]?.values;
          out.push(Array.isArray(vals) && vals.length > 0 ? l2Normalize(vals) : null);
        }
      } catch {
        for (let j = 0; j < chunk.length; j++) {
          out.push(null);
        }
      } finally {
        clearTimeout(timer);
      }
    }
    return out;
  }

  async embedQuery(text: string, timeoutMs = 3000): Promise<Float32Array | null> {
    const clean = (text || '').trim();
    if (!clean) return null;
    if (this.customEmbedFn) {
      try {
        const raw = await this.customEmbedFn([clean], 'RETRIEVAL_QUERY');
        const v = raw?.[0];
        return Array.isArray(v) && v.length > 0 ? l2Normalize(v) : null;
      } catch {
        return null;
      }
    }
    if (!this.isEnabled()) return null;
    const ai = this.getAiClient();
    if (!ai) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await ai.models.embedContent({
        model: this.getModel(),
        contents: clean,
        config: {
          taskType: 'RETRIEVAL_QUERY',
          outputDimensionality: this.dim,
          abortSignal: controller.signal,
        },
      });
      const vals = resp.embeddings?.[0]?.values;
      return Array.isArray(vals) && vals.length > 0 ? l2Normalize(vals) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

interface VectorCachePayload {
  model: string;
  dim: number;
  items: Record<string, { scope: string; hash: string; b64: string }>;
}

/**
 * 本地可重建派生向量缓存：
 * 存放在 os.tmpdir() 下按 rootDir 哈希隔离，彻底避开 NAS NFSv3 nolock 锁问题。
 * 任何时候删除此文件，都会从 Markdown Wiki 自动增量重建。
 */
export class LocalVectorCache {
  readonly cachePath: string;
  private readonly embedder: GeminiEmbeddingClient;
  private data: VectorCachePayload | null = null;
  private decoded = new Map<string, Float32Array>();

  constructor(rootDir: string, embedder: GeminiEmbeddingClient, customCachePath?: string) {
    this.embedder = embedder;
    if (customCachePath) {
      this.cachePath = customCachePath;
    } else {
      const rootHash = crypto.createHash('sha256').update(path.resolve(rootDir)).digest('hex').slice(0, 12);
      this.cachePath = path.join(os.tmpdir(), 'gw-mem-idx', rootHash, 'vectors.v2.json');
    }
  }

  private ensureLoaded(): VectorCachePayload {
    const model = this.embedder.getModel();
    const dim = this.embedder.getDim();
    if (this.data && this.data.model === model && this.data.dim === dim) {
      return this.data;
    }
    this.decoded.clear();
    if (fs.existsSync(this.cachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.cachePath, 'utf-8')) as VectorCachePayload;
        if (parsed && parsed.model === model && parsed.dim === dim && parsed.items && typeof parsed.items === 'object') {
          this.data = parsed;
          return this.data;
        }
      } catch {
        // corrupted cache -> rebuild cleanly
      }
    }
    this.data = { model, dim, items: {} };
    return this.data;
  }

  private flush(): void {
    if (!this.data) return;
    try {
      const dir = path.dirname(this.cachePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.cachePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(this.data), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmp, this.cachePath);
    } catch {
      // non-fatal derived cache write failure
    }
  }

  getVector(entry: MemoryEntry): Float32Array | null {
    const payload = this.ensureLoaded();
    const key = `${entry.scope}:${entry.id}`;
    const text = entryTextForEmbedding(entry);
    const hash = hashEntryText(text);
    const rec = payload.items[key];
    if (!rec || rec.hash !== hash) return null;
    const cached = this.decoded.get(key);
    if (cached) return cached;
    const vec = decodeFloat32(rec.b64, payload.dim);
    if (!vec) return null;
    this.decoded.set(key, vec);
    return vec;
  }

  async ensureVectorsForEntries(entries: MemoryEntry[]): Promise<number> {
    if (!this.embedder.isEnabled() || entries.length === 0) return 0;
    const payload = this.ensureLoaded();
    const missing: Array<{ key: string; scope: string; hash: string; text: string }> = [];

    for (const e of entries) {
      const key = `${e.scope}:${e.id}`;
      const text = entryTextForEmbedding(e);
      const hash = hashEntryText(text);
      const existing = payload.items[key];
      if (!existing || existing.hash !== hash) {
        missing.push({ key, scope: e.scope, hash, text });
      }
    }
    if (missing.length === 0) return 0;

    const vectors = await this.embedder.embedDocuments(missing.map((m) => m.text));
    let updated = 0;
    for (let i = 0; i < missing.length; i++) {
      const vec = vectors[i];
      if (!vec) continue;
      const m = missing[i];
      payload.items[m.key] = {
        scope: m.scope,
        hash: m.hash,
        b64: encodeFloat32(vec),
      };
      this.decoded.set(m.key, vec);
      updated += 1;
    }
    if (updated > 0) {
      this.flush();
    }
    return updated;
  }

  invalidateScope(scope: string): void {
    const payload = this.ensureLoaded();
    let changed = false;
    for (const [k, v] of Object.entries(payload.items)) {
      if (v.scope === scope) {
        delete payload.items[k];
        this.decoded.delete(k);
        changed = true;
      }
    }
    if (changed) this.flush();
  }

  pruneMissing(validKeys: Set<string>): void {
    const payload = this.ensureLoaded();
    let changed = false;
    for (const k of Object.keys(payload.items)) {
      if (!validKeys.has(k)) {
        delete payload.items[k];
        this.decoded.delete(k);
        changed = true;
      }
    }
    if (changed) this.flush();
  }
}

/**
 * 混合检索引擎：语义向量 (Gemini Embedding) + BM25/Bigram 词法 + 实体 senderId 直查
 * + 轻量 1-Hop 人物关系联想 + 私聊单向只读穿透群档案。
 * 严格保证：召回过程绝不写盘修改任何 Markdown 文件。
 */
export class HybridMemoryRetriever {
  readonly embedder: GeminiEmbeddingClient;
  readonly vectorCache: LocalVectorCache;

  constructor(
    rootDir: string,
    config: ConfigManager,
    opts?: { dim?: number; customEmbedFn?: CustomEmbedFn; customCachePath?: string },
  ) {
    this.embedder = new GeminiEmbeddingClient(config, {
      dim: opts?.dim,
      customEmbedFn: opts?.customEmbedFn,
    });
    this.vectorCache = new LocalVectorCache(rootDir, this.embedder, opts?.customCachePath);
  }

  private buildLexicalScore(
    entry: MemoryEntry,
    opts: {
      queryLower: string;
      queryTokens: string[];
      queryBigrams: Set<string>;
      senderId: string;
      senderLower: string;
      aliasLowerSet: string[];
    },
  ): number {
    let score = 0;
    const subjLower = (entry.subject || '').toLowerCase();
    const contentLower = (entry.content || '').toLowerCase();
    const topicLower = (entry.topicTitle || '').toLowerCase();

    if (opts.senderId && entry.subjectId && entry.subjectId === opts.senderId) {
      score += 0.45;
    } else if (opts.senderLower && subjLower && subjLower.includes(opts.senderLower)) {
      score += 0.30;
    } else if (opts.aliasLowerSet.length > 0 && subjLower && opts.aliasLowerSet.some((a) => subjLower.includes(a))) {
      score += 0.25;
    }

    if (opts.senderLower && contentLower.includes(opts.senderLower)) {
      score += 0.14;
    } else if (opts.aliasLowerSet.length > 0 && opts.aliasLowerSet.some((a) => contentLower.includes(a))) {
      score += 0.12;
    }

    for (const tag of entry.tags || []) {
      const tl = tag.toLowerCase();
      if (tl && opts.queryLower.includes(tl)) {
        score += 0.18;
      }
    }
    if (topicLower && topicLower.length >= 2 && opts.queryLower.includes(topicLower)) {
      score += 0.18;
    }

    const entryBigrams = extractBigrams(
      `${entry.subject || ''} ${entry.topicTitle || ''} ${(entry.tags || []).join(' ')} ${entry.content}`,
    );
    let overlap = 0;
    for (const g of opts.queryBigrams) {
      if (entryBigrams.has(g)) overlap += 1;
    }
    if (overlap > 0) {
      const denom = Math.max(1, Math.min(entryBigrams.size, opts.queryBigrams.size));
      score += Math.min(0.45, (overlap / denom) * 0.45);
    }

    if (opts.queryTokens.length > 0) {
      let tokHits = 0;
      for (const tok of opts.queryTokens) {
        if (tok.length >= 2 && contentLower.includes(tok)) tokHits += 1;
      }
      score += Math.min(0.25, tokHits * 0.08);
    }

    return Math.min(1.0, score);
  }

  async recall(
    chatEntries: MemoryEntry[],
    globalEntries: MemoryEntry[],
    opts: HybridRecallOptions,
  ): Promise<RetrievedMemoryItem[]> {
    const tTotalStart = performance.now();
    const topK = opts.topK ?? 6;
    if (topK <= 0) {
      opts.onMetrics?.({
        embeddingEnsureMs: 0,
        embeddingMissing: 0,
        embeddingUpdated: 0,
        embeddingAsyncBg: false,
        embeddingQueryMs: 0,
        embeddingQueryHit: false,
        recallScoreMs: 0,
        crossGroupMs: 0,
        crossGroupCalled: false,
        crossGroupSkippedReason: 'topk_zero',
        crossGroupHits: 0,
        recalledCount: 0,
        totalMs: 0,
      });
      return [];
    }

    const aliasTerms = (opts.senderAliases || []).map((a) => a.trim()).filter(Boolean);
    const aliasLowerSet = Array.from(new Set(aliasTerms.map((a) => a.toLowerCase())));
    const senderLower = (opts.senderName || '').trim().toLowerCase();
    const senderId = (opts.senderId || '').trim();
    const queryLower = (opts.queryText || '').trim().toLowerCase();
    const queryBigrams = extractBigrams(`${opts.senderName || ''} ${aliasTerms.join(' ')} ${opts.queryText || ''}`);
    const queryTokens = tokenizeSimple(opts.queryText || '');

    const allLocal = [...chatEntries, ...globalEntries];
    let queryVec: Float32Array | null = null;
    let embeddingEnsureMs = 0;
    let embeddingMissing = 0;
    let embeddingUpdated = 0;
    let embeddingAsyncBg = false;
    let embeddingQueryMs = 0;

    if (!opts.skipEmbedding && this.embedder.isEnabled()) {
      // 确保向量仅在后台异步补充，若当前已有向量则立即用于语义打分
      const tEnsure = performance.now();
      embeddingMissing = allLocal.filter((e) => !this.vectorCache.getVector(e)).length;
      if (embeddingMissing > 0 && embeddingMissing <= 12) {
        // 小量缺失允许快速补算，失败静默降级
        embeddingUpdated = await this.vectorCache.ensureVectorsForEntries(allLocal).catch(() => 0);
      } else if (embeddingMissing > 12) {
        embeddingAsyncBg = true;
        void this.vectorCache.ensureVectorsForEntries(allLocal).catch(() => 0);
      }
      embeddingEnsureMs = Math.round(performance.now() - tEnsure);

      const tQuery = performance.now();
      queryVec = await this.embedder.embedQuery(opts.queryText, 2500);
      embeddingQueryMs = Math.round(performance.now() - tQuery);
    }

    const tScore = performance.now();
    const scoredPrimary: RetrievedMemoryItem[] = [];
    const evalEntry = (entry: MemoryEntry, source: 'local' | 'global') => {
      const lexScore = this.buildLexicalScore(entry, {
        queryLower,
        queryTokens,
        queryBigrams,
        senderId,
        senderLower,
        aliasLowerSet,
      });

      let semScore = 0;
      if (queryVec) {
        const docVec = this.vectorCache.getVector(entry);
        if (docVec) {
          semScore = Math.max(0, dotProduct(queryVec, docVec));
        }
      }

      let combined = 0;
      if (queryVec && semScore > 0) {
        combined = semScore * 0.55 + lexScore * 0.45;
      } else {
        combined = lexScore;
      }

      const weightBoost = ((entry.weight || 3) - 1) * 0.03;
      const tierBoost = (entry.tier || 'long_term') === 'long_term' ? 0.04 : 0;
      const globalBoost = source === 'global' ? 0.02 : 0;
      const finalScore = combined + weightBoost + tierBoost + globalBoost;

      const threshold = queryVec && semScore > 0 ? 0.36 : 0.16;
      if (combined >= threshold) {
        scoredPrimary.push({ entry, score: finalScore, source });
      }
    };

    for (const e of chatEntries) evalEntry(e, 'local');
    for (const e of globalEntries) evalEntry(e, 'global');

    scoredPrimary.sort((a, b) => b.score - a.score);
    const picked: RetrievedMemoryItem[] = scoredPrimary.slice(0, topK);
    const pickedIds = new Set(picked.map((p) => p.entry.id));

    // 轻量 1-Hop 关系联想：从本会话人物页关系行构建邻接表
    const relationSeeds = new Map<string, MemoryRelation[]>();
    const addRel = (key: string, rel: MemoryRelation) => {
      if (!key) return;
      const list = relationSeeds.get(key) || [];
      list.push(rel);
      relationSeeds.set(key, list);
    };
    for (const e of chatEntries) {
      if (!e.relations || e.relations.length === 0) continue;
      for (const rel of e.relations) {
        if (e.subjectId) addRel(`id:${e.subjectId}`, rel);
        if (e.subject) addRel(`name:${e.subject.toLowerCase()}`, rel);
      }
    }

    const seedKeys = new Set<string>();
    if (senderId) seedKeys.add(`id:${senderId}`);
    if (senderLower) seedKeys.add(`name:${senderLower}`);
    for (const p of picked.slice(0, 3)) {
      if (p.entry.subjectId) seedKeys.add(`id:${p.entry.subjectId}`);
      if (p.entry.subject) seedKeys.add(`name:${p.entry.subject.toLowerCase()}`);
    }

    let hopAdded = 0;
    const maxHops = 2;
    for (const sKey of seedKeys) {
      if (hopAdded >= maxHops) break;
      const rels = relationSeeds.get(sKey) || [];
      for (const rel of rels) {
        if (hopAdded >= maxHops) break;
        const targetLower = (rel.targetName || '').trim().toLowerCase();
        const relatedEntry = chatEntries
          .filter((e) => {
            if (pickedIds.has(e.id)) return false;
            if (rel.targetId && e.subjectId && e.subjectId === rel.targetId) return true;
            if (targetLower && e.subject && e.subject.toLowerCase() === targetLower) return true;
            return false;
          })
          .sort((a, b) => (b.weight || 3) - (a.weight || 3))[0];
        if (relatedEntry) {
          pickedIds.add(relatedEntry.id);
          picked.push({
            entry: relatedEntry,
            score: 0.35,
            source: 'relation_hop',
            relationHint: `与${rel.targetName}：${rel.relation}`,
          });
          hopAdded += 1;
        }
      }
    }
    const recallScoreMs = Math.round(performance.now() - tScore);

    // 跨会话单向穿透：仅私聊允许只读参考该好友在各群的已批准档案；群聊绝对禁止穿透
    // 本地已强命中且查询无群聊线索时跳过跨群穿透，减少按需读盘次数
    let crossGroupMs = 0;
    let crossGroupCalled = false;
    let crossGroupSkippedReason: string | undefined;
    let crossGroupHits = 0;

    if (
      opts.chatType === 'direct' &&
      opts.allowCrossGroupRead !== false &&
      senderId &&
      opts.groupScopes &&
      opts.groupScopes.size > 0 &&
      opts.getCrossGroupPersonMemories
    ) {
      const hasGroupCue = CROSS_GROUP_CUE_RE.test(opts.queryText || '');
      const localStrongEnough = picked.length >= topK && (picked[0]?.score ?? 0) >= 0.55;
      if (!hasGroupCue && localStrongEnough) {
        crossGroupSkippedReason = 'local_sufficient';
      } else {
        crossGroupCalled = true;
        const tCross = performance.now();
        const crossItems = opts.getCrossGroupPersonMemories(senderId, opts.groupScopes);
        for (const item of crossItems.slice(0, 3)) {
          if (pickedIds.has(item.entry.id)) continue;
          pickedIds.add(item.entry.id);
          picked.push({
            entry: item.entry,
            score: 0.34,
            source: 'cross_group',
            sourceLabel: item.groupName,
          });
          crossGroupHits += 1;
        }
        crossGroupMs = Math.round(performance.now() - tCross);
      }
    }

    opts.onMetrics?.({
      embeddingEnsureMs,
      embeddingMissing,
      embeddingUpdated,
      embeddingAsyncBg,
      embeddingQueryMs,
      embeddingQueryHit: Boolean(queryVec),
      recallScoreMs,
      crossGroupMs,
      crossGroupCalled,
      ...(crossGroupSkippedReason ? { crossGroupSkippedReason } : {}),
      crossGroupHits,
      recalledCount: picked.length,
      totalMs: Math.round(performance.now() - tTotalStart),
    });

    return picked;
  }

  /**
   * 仅供 Mem0 写前冲突比对使用：在本会话内找最相似的 Top-K 已有记忆。
   */
  async findSimilarForConflict(
    existingEntries: MemoryEntry[],
    candidateText: string,
    subject?: string,
    subjectId?: string,
    topK = 8,
  ): Promise<MemoryEntry[]> {
    if (existingEntries.length === 0) return [];
    const res = await this.recall(existingEntries, [], {
      chatId: existingEntries[0]?.scope || 'local',
      chatType: 'group', // 严格关闭跨会话穿透
      queryText: candidateText,
      senderId: subjectId,
      senderName: subject,
      topK,
      allowCrossGroupRead: false,
    });
    return res.map((r) => r.entry);
  }
}
