import fs from 'node:fs';
import path from 'node:path';
import type { BackendKind } from './types.js';

export type MetricsRange = '4h' | '1d' | '7d';

export interface MetricsBucket {
  ts: number; // 5-minute bucket start timestamp (ms)
  replyCount: number;
  replyDurationMs: number;
  agyReplyCount: number;
  agyReplyDurationMs: number;
  agyCalls: number;
  aiStudioReplyCount: number;
  aiStudioReplyDurationMs: number;
  aiStudioCalls: number;
  dshReplyCount: number;
  dshReplyDurationMs: number;
  dshCalls: number;
  decisionCalls: number;
  decisionDurationCount: number;
  decisionDurationMs: number;
  outputTokens?: number;
  outputDurationMs?: number;
  agyOutputTokens?: number;
  agyOutputDurationMs?: number;
  aiStudioOutputTokens?: number;
  aiStudioOutputDurationMs?: number;
  dshOutputTokens?: number;
  dshOutputDurationMs?: number;
}

export interface MetricsPoint {
  ts: number;
  avgReplySec: number | null;
  agyAvgReplySec: number | null;
  aiStudioAvgReplySec: number | null;
  dshAvgReplySec: number | null;
  avgOutputTps: number | null;
  agyAvgOutputTps: number | null;
  aiStudioAvgOutputTps: number | null;
  dshAvgOutputTps: number | null;
  decisionAvgMs: number | null;
  replyCount: number;
  agyCalls: number;
  aiStudioCalls: number;
  dshCalls: number;
  decisionCalls: number;
  totalCalls: number;
}

export interface MetricsSummary {
  avgReplySec: number | null;
  agyAvgReplySec: number | null;
  aiStudioAvgReplySec: number | null;
  dshAvgReplySec: number | null;
  avgOutputTps: number | null;
  agyAvgOutputTps: number | null;
  aiStudioAvgOutputTps: number | null;
  dshAvgOutputTps: number | null;
  decisionAvgMs: number | null;
  replyCount: number;
  decisionCalls: number;
  agyCalls: number;
  aiStudioCalls: number;
  dshCalls: number;
  totalCalls: number;
}

export interface MetricsTimeSeriesResult {
  range: MetricsRange;
  bucketMinutes: number;
  generatedAt: number;
  summary: MetricsSummary;
  points: MetricsPoint[];
}

export const METRICS_BUCKET_MS = 5 * 60 * 1000; // 5 分钟基础桶
const RETENTION_MS = 8 * 24 * 60 * 60 * 1000; // 保留最近 8 天

function emptyBucket(ts: number): MetricsBucket {
  return {
    ts,
    replyCount: 0,
    replyDurationMs: 0,
    agyReplyCount: 0,
    agyReplyDurationMs: 0,
    agyCalls: 0,
    aiStudioReplyCount: 0,
    aiStudioReplyDurationMs: 0,
    aiStudioCalls: 0,
    dshReplyCount: 0,
    dshReplyDurationMs: 0,
    dshCalls: 0,
    decisionCalls: 0,
    decisionDurationCount: 0,
    decisionDurationMs: 0,
    outputTokens: 0,
    outputDurationMs: 0,
    agyOutputTokens: 0,
    agyOutputDurationMs: 0,
    aiStudioOutputTokens: 0,
    aiStudioOutputDurationMs: 0,
    dshOutputTokens: 0,
    dshOutputDurationMs: 0,
  };
}

function roundAvgSec(totalMs: number, count: number): number | null {
  if (!count || count <= 0 || !Number.isFinite(totalMs)) return null;
  return Number((totalMs / count / 1000).toFixed(2));
}

function roundAvgMs(totalMs: number, count: number): number | null {
  if (!count || count <= 0 || !Number.isFinite(totalMs)) return null;
  return Math.round(totalMs / count);
}

function roundTps(tokens: number, durationMs: number): number | null {
  if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(durationMs) || durationMs < 50) {
    return null;
  }
  const tps = Number((tokens / (durationMs / 1000)).toFixed(1));
  if (!Number.isFinite(tps) || tps <= 0 || tps > 2000) return null;
  return tps;
}

export class MetricsStore {
  private readonly filePath: string;
  private buckets = new Map<number, MetricsBucket>();
  private saveTimer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(rootDir: string) {
    this.filePath = path.join(rootDir, 'data', 'metrics-timeseries.json');
    this.load();
  }

  private align(ts: number): number {
    return Math.floor(ts / METRICS_BUCKET_MS) * METRICS_BUCKET_MS;
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as {
        buckets?: MetricsBucket[];
      };
      const cutoff = this.align(Date.now() - RETENTION_MS);
      if (Array.isArray(raw?.buckets)) {
        for (const b of raw.buckets) {
          if (!b || !Number.isFinite(b.ts) || b.ts < cutoff) continue;
          const aligned = this.align(b.ts);
          this.buckets.set(aligned, {
            ...emptyBucket(aligned),
            ...b,
            ts: aligned,
          });
        }
      }
    } catch {
      // ignore corrupted metrics file
    }
  }

  private prune(now = Date.now()): void {
    const cutoff = this.align(now - RETENTION_MS);
    for (const key of this.buckets.keys()) {
      if (key < cutoff) this.buckets.delete(key);
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 5000);
    this.saveTimer.unref?.();
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty) return;
    this.prune();
    const sorted = Array.from(this.buckets.values()).sort((a, b) => a.ts - b.ts);
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, buckets: sorted }) + '\n', 'utf-8');
    fs.renameSync(tmp, this.filePath);
    this.dirty = false;
  }

  private getOrCreateBucket(now = Date.now()): MetricsBucket {
    const ts = this.align(now);
    let b = this.buckets.get(ts);
    if (!b) {
      b = emptyBucket(ts);
      this.buckets.set(ts, b);
    }
    return b;
  }

  recordReplyLatency(backend: BackendKind, durationMs: number, now = Date.now()): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    const ms = Math.round(durationMs);
    const b = this.getOrCreateBucket(now);
    b.replyCount += 1;
    b.replyDurationMs += ms;
    if (backend === 'agy') {
      b.agyReplyCount += 1;
      b.agyReplyDurationMs += ms;
    } else if (backend === 'aistudio') {
      b.aiStudioReplyCount += 1;
      b.aiStudioReplyDurationMs += ms;
    } else if (backend === 'dsh') {
      b.dshReplyCount += 1;
      b.dshReplyDurationMs += ms;
    }
    this.scheduleSave();
  }

  recordEngineCall(backend: BackendKind, now = Date.now()): void {
    const b = this.getOrCreateBucket(now);
    if (backend === 'agy') b.agyCalls += 1;
    else if (backend === 'aistudio') b.aiStudioCalls += 1;
    else if (backend === 'dsh') b.dshCalls += 1;
    this.scheduleSave();
  }

  recordDecision(durationMs = 0, now = Date.now()): void {
    const b = this.getOrCreateBucket(now);
    b.decisionCalls += 1;
    if (Number.isFinite(durationMs) && durationMs > 0) {
      b.decisionDurationCount += 1;
      b.decisionDurationMs += Math.round(durationMs);
    }
    this.scheduleSave();
  }

  recordOutputSpeed(
    backend: BackendKind,
    outputTokens: number,
    durationMs: number,
    now = Date.now(),
  ): void {
    if (!roundTps(outputTokens, durationMs)) return;
    const tok = Math.round(outputTokens);
    const ms = Math.round(durationMs);
    const b = this.getOrCreateBucket(now);
    b.outputTokens = (b.outputTokens ?? 0) + tok;
    b.outputDurationMs = (b.outputDurationMs ?? 0) + ms;
    if (backend === 'agy') {
      b.agyOutputTokens = (b.agyOutputTokens ?? 0) + tok;
      b.agyOutputDurationMs = (b.agyOutputDurationMs ?? 0) + ms;
    } else if (backend === 'aistudio') {
      b.aiStudioOutputTokens = (b.aiStudioOutputTokens ?? 0) + tok;
      b.aiStudioOutputDurationMs = (b.aiStudioOutputDurationMs ?? 0) + ms;
    } else if (backend === 'dsh') {
      b.dshOutputTokens = (b.dshOutputTokens ?? 0) + tok;
      b.dshOutputDurationMs = (b.dshOutputDurationMs ?? 0) + ms;
    }
    this.scheduleSave();
  }

  getTimeSeries(range: MetricsRange = '4h', now = Date.now()): MetricsTimeSeriesResult {
    const spec: Record<MetricsRange, { stepBuckets: number; pointCount: number }> = {
      '4h': { stepBuckets: 1, pointCount: 48 },   // 5 分钟 × 48 = 4h
      '1d': { stepBuckets: 6, pointCount: 48 },   // 30 分钟 × 48 = 24h
      '7d': { stepBuckets: 36, pointCount: 56 },  // 3 小时 × 56 = 7d
    };
    const cfg = spec[range] ?? spec['4h'];
    const stepMs = cfg.stepBuckets * METRICS_BUCKET_MS;
    const endStart = Math.floor(now / stepMs) * stepMs;
    const firstStart = endStart - (cfg.pointCount - 1) * stepMs;

    const totals = emptyBucket(0);
    const points: MetricsPoint[] = [];

    for (let i = 0; i < cfg.pointCount; i++) {
      const slotStart = firstStart + i * stepMs;
      const agg = emptyBucket(slotStart);
      for (let j = 0; j < cfg.stepBuckets; j++) {
        const b = this.buckets.get(slotStart + j * METRICS_BUCKET_MS);
        if (!b) continue;
        agg.replyCount += b.replyCount;
        agg.replyDurationMs += b.replyDurationMs;
        agg.agyReplyCount += b.agyReplyCount;
        agg.agyReplyDurationMs += b.agyReplyDurationMs;
        agg.agyCalls += b.agyCalls;
        agg.aiStudioReplyCount += b.aiStudioReplyCount;
        agg.aiStudioReplyDurationMs += b.aiStudioReplyDurationMs;
        agg.aiStudioCalls += b.aiStudioCalls;
        agg.dshReplyCount += b.dshReplyCount;
        agg.dshReplyDurationMs += b.dshReplyDurationMs;
        agg.dshCalls += b.dshCalls;
        agg.decisionCalls += b.decisionCalls;
        agg.decisionDurationCount += b.decisionDurationCount;
        agg.decisionDurationMs += b.decisionDurationMs;
        agg.outputTokens = (agg.outputTokens ?? 0) + (b.outputTokens ?? 0);
        agg.outputDurationMs = (agg.outputDurationMs ?? 0) + (b.outputDurationMs ?? 0);
        agg.agyOutputTokens = (agg.agyOutputTokens ?? 0) + (b.agyOutputTokens ?? 0);
        agg.agyOutputDurationMs = (agg.agyOutputDurationMs ?? 0) + (b.agyOutputDurationMs ?? 0);
        agg.aiStudioOutputTokens = (agg.aiStudioOutputTokens ?? 0) + (b.aiStudioOutputTokens ?? 0);
        agg.aiStudioOutputDurationMs = (agg.aiStudioOutputDurationMs ?? 0) + (b.aiStudioOutputDurationMs ?? 0);
        agg.dshOutputTokens = (agg.dshOutputTokens ?? 0) + (b.dshOutputTokens ?? 0);
        agg.dshOutputDurationMs = (agg.dshOutputDurationMs ?? 0) + (b.dshOutputDurationMs ?? 0);
      }

      totals.replyCount += agg.replyCount;
      totals.replyDurationMs += agg.replyDurationMs;
      totals.agyReplyCount += agg.agyReplyCount;
      totals.agyReplyDurationMs += agg.agyReplyDurationMs;
      totals.agyCalls += agg.agyCalls;
      totals.aiStudioReplyCount += agg.aiStudioReplyCount;
      totals.aiStudioReplyDurationMs += agg.aiStudioReplyDurationMs;
      totals.aiStudioCalls += agg.aiStudioCalls;
      totals.dshReplyCount += agg.dshReplyCount;
      totals.dshReplyDurationMs += agg.dshReplyDurationMs;
      totals.dshCalls += agg.dshCalls;
      totals.decisionCalls += agg.decisionCalls;
      totals.decisionDurationCount += agg.decisionDurationCount;
      totals.decisionDurationMs += agg.decisionDurationMs;
      totals.outputTokens = (totals.outputTokens ?? 0) + (agg.outputTokens ?? 0);
      totals.outputDurationMs = (totals.outputDurationMs ?? 0) + (agg.outputDurationMs ?? 0);
      totals.agyOutputTokens = (totals.agyOutputTokens ?? 0) + (agg.agyOutputTokens ?? 0);
      totals.agyOutputDurationMs = (totals.agyOutputDurationMs ?? 0) + (agg.agyOutputDurationMs ?? 0);
      totals.aiStudioOutputTokens = (totals.aiStudioOutputTokens ?? 0) + (agg.aiStudioOutputTokens ?? 0);
      totals.aiStudioOutputDurationMs = (totals.aiStudioOutputDurationMs ?? 0) + (agg.aiStudioOutputDurationMs ?? 0);
      totals.dshOutputTokens = (totals.dshOutputTokens ?? 0) + (agg.dshOutputTokens ?? 0);
      totals.dshOutputDurationMs = (totals.dshOutputDurationMs ?? 0) + (agg.dshOutputDurationMs ?? 0);

      points.push({
        ts: slotStart,
        avgReplySec: roundAvgSec(agg.replyDurationMs, agg.replyCount),
        agyAvgReplySec: roundAvgSec(agg.agyReplyDurationMs, agg.agyReplyCount),
        aiStudioAvgReplySec: roundAvgSec(agg.aiStudioReplyDurationMs, agg.aiStudioReplyCount),
        dshAvgReplySec: roundAvgSec(agg.dshReplyDurationMs, agg.dshReplyCount),
        avgOutputTps: roundTps(agg.outputTokens ?? 0, agg.outputDurationMs ?? 0),
        agyAvgOutputTps: roundTps(agg.agyOutputTokens ?? 0, agg.agyOutputDurationMs ?? 0),
        aiStudioAvgOutputTps: roundTps(agg.aiStudioOutputTokens ?? 0, agg.aiStudioOutputDurationMs ?? 0),
        dshAvgOutputTps: roundTps(agg.dshOutputTokens ?? 0, agg.dshOutputDurationMs ?? 0),
        decisionAvgMs: roundAvgMs(agg.decisionDurationMs, agg.decisionDurationCount),
        replyCount: agg.replyCount,
        agyCalls: agg.agyCalls,
        aiStudioCalls: agg.aiStudioCalls,
        dshCalls: agg.dshCalls,
        decisionCalls: agg.decisionCalls,
        totalCalls: agg.agyCalls + agg.aiStudioCalls + agg.dshCalls + agg.decisionCalls,
      });
    }

    return {
      range,
      bucketMinutes: cfg.stepBuckets * 5,
      generatedAt: now,
      summary: {
        avgReplySec: roundAvgSec(totals.replyDurationMs, totals.replyCount),
        agyAvgReplySec: roundAvgSec(totals.agyReplyDurationMs, totals.agyReplyCount),
        aiStudioAvgReplySec: roundAvgSec(totals.aiStudioReplyDurationMs, totals.aiStudioReplyCount),
        dshAvgReplySec: roundAvgSec(totals.dshReplyDurationMs, totals.dshReplyCount),
        avgOutputTps: roundTps(totals.outputTokens ?? 0, totals.outputDurationMs ?? 0),
        agyAvgOutputTps: roundTps(totals.agyOutputTokens ?? 0, totals.agyOutputDurationMs ?? 0),
        aiStudioAvgOutputTps: roundTps(totals.aiStudioOutputTokens ?? 0, totals.aiStudioOutputDurationMs ?? 0),
        dshAvgOutputTps: roundTps(totals.dshOutputTokens ?? 0, totals.dshOutputDurationMs ?? 0),
        decisionAvgMs: roundAvgMs(totals.decisionDurationMs, totals.decisionDurationCount),
        replyCount: totals.replyCount,
        decisionCalls: totals.decisionCalls,
        agyCalls: totals.agyCalls,
        aiStudioCalls: totals.aiStudioCalls,
        dshCalls: totals.dshCalls,
        totalCalls: totals.agyCalls + totals.aiStudioCalls + totals.dshCalls + totals.decisionCalls,
      },
      points,
    };
  }
}
