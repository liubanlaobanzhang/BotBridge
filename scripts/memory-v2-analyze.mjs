#!/usr/bin/env node
/**
 * memory-v2-analyze.mjs — 离线分析 memory-v2-trace.mjs 采集的 JSONL 轨迹
 *
 * 用法：
 *   node memory-v2-analyze.mjs <trace目录 | trace-*.tar.gz | 文件...> [--json summary.json]
 *
 * 只依赖 Node 标准库；直接读取 trace-YYYY-MM-DD.jsonl 与 .jsonl.gz。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------
const DAY_MS = 86400000;
const pad2 = (n) => String(n).padStart(2, '0');
function q(sorted, p) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}
function stats(vals) {
  const a = vals.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return { n: 0, min: null, p50: null, p90: null, p95: null, p99: null, max: null, avg: null, sum: 0 };
  const sum = a.reduce((s, x) => s + x, 0);
  return {
    n: a.length,
    min: a[0],
    p50: q(a, 0.5),
    p90: q(a, 0.9),
    p95: q(a, 0.95),
    p99: q(a, 0.99),
    max: a[a.length - 1],
    avg: sum / a.length,
    sum,
  };
}
function fmt(v, digits = 0) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-';
  return digits > 0 ? Number(v).toFixed(digits) : String(Math.round(v));
}
function fmtLocal(ts, sec = false) {
  if (!Number.isFinite(ts)) return '-';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}${sec ? ':' + pad2(d.getSeconds()) : ''}`;
}
function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function hourKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}`;
}
function clip(s, n) {
  const x = String(s ?? '').replace(/\s+/g, ' ');
  return x.length > n ? x.slice(0, n) + '…' : x;
}
function table(headers, rows) {
  const out = [];
  out.push('| ' + headers.join(' | ') + ' |');
  out.push('| ' + headers.map(() => '---').join(' | ') + ' |');
  for (const r of rows) out.push('| ' + r.map((c) => String(c ?? '').replace(/\|/g, '\\|')).join(' | ') + ' |');
  return out.join('\n');
}
function pearson(pairs) {
  const n = pairs.length;
  if (n < 4) return { n, r: null };
  let sx = 0,
    sy = 0,
    sxx = 0,
    syy = 0,
    sxy = 0;
  for (const [x, y] of pairs) {
    sx += x;
    sy += y;
    sxx += x * x;
    syy += y * y;
    sxy += x * y;
  }
  const den = Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
  if (!den) return { n, r: null };
  return { n, r: (n * sxy - sx * sy) / den };
}

// ---------------------------------------------------------------------------
// 输入解析（目录 / .jsonl / .jsonl.gz / .tar.gz）
// ---------------------------------------------------------------------------
function looksLikeTraceDir(d) {
  try {
    return fs.readdirSync(d).some((f) => /\.jsonl(\.gz)?$/i.test(f));
  } catch {
    return false;
  }
}
function extractTarGz(tarPath) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mvtrace-analyze-'));
  const r = spawnSync('tar', ['-xzf', tarPath, '-C', tmp], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`解压失败：${r.stderr || r.error?.message || 'tar 不可用'}`);
  }
  // BFS 找到包含 trace 文件的目录
  const queue = [tmp];
  while (queue.length) {
    const d = queue.shift();
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((e) => e.isFile() && /\.jsonl(\.gz)?$/i.test(e.name))) return d;
    for (const e of entries) if (e.isDirectory()) queue.push(path.join(d, e.name));
  }
  return tmp;
}
function collectInputFiles(inputs) {
  const files = [];
  for (const input of inputs) {
    const p = path.resolve(input);
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      throw new Error(`输入路径不存在：${input}`);
    }
    if (st.isDirectory()) {
      const names = fs
        .readdirSync(p)
        .filter((f) => /\.jsonl(\.gz)?$/i.test(f) && (f.startsWith('trace-') || f.includes('trace')))
        .sort();
      for (const n of names) files.push(path.join(p, n));
      if (names.length === 0) {
        const all = fs.readdirSync(p).filter((f) => /\.jsonl(\.gz)?$/i.test(f)).sort();
        for (const n of all) files.push(path.join(p, n));
      }
    } else if (/\.tar\.gz$|\.tgz$/i.test(p)) {
      const dir = extractTarGz(p);
      const names = fs.readdirSync(dir).filter((f) => /\.jsonl(\.gz)?$/i.test(f)).sort();
      for (const n of names) files.push(path.join(dir, n));
    } else if (/\.jsonl(\.gz)?$/i.test(p)) {
      files.push(p);
    } else {
      throw new Error(`不支持的文件类型：${input}`);
    }
  }
  return files;
}

function loadEvents(files) {
  const events = [];
  let lines = 0;
  let bad = 0;
  const fileStats = [];
  for (const f of files) {
    let raw = null;
    let text;
    try {
      raw = fs.readFileSync(f);
      text = /\.gz$/i.test(f) ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
    } catch (e) {
      fileStats.push({ file: path.basename(f), error: e?.message || String(e) });
      continue;
    }
    let ok = 0;
    let badHere = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      lines++;
      try {
        const ev = JSON.parse(line);
        if (ev && typeof ev === 'object' && typeof ev.kind === 'string') {
          events.push(ev);
          ok++;
        } else {
          badHere++;
        }
      } catch {
        badHere++;
        bad++;
      }
    }
    fileStats.push({ file: path.basename(f), events: ok, bad: badHere, bytes: raw ? raw.length : 0 });
  }
  return { events, lines, bad, fileStats };
}

// ---------------------------------------------------------------------------
// 分析主体
// ---------------------------------------------------------------------------
function analyze(events) {
  const byKind = {};
  for (const ev of events) byKind[ev.kind] = (byKind[ev.kind] || 0) + 1;

  const metas = events.filter((e) => e.kind === 'meta').sort((a, b) => a.ts - b.ts);
  const meta = metas[metas.length - 1] || null;
  const samples = events.filter((e) => e.kind === 'sample').sort((a, b) => a.ts - b.ts);
  const probes = events.filter((e) => e.kind === 'probe').sort((a, b) => a.ts - b.ts);
  const queryProbes = probes.filter((p) => p.mode === 'query');
  const batchProbes = probes.filter((p) => p.mode === 'batch');
  const msgs = events.filter((e) => e.kind === 'msg').sort((a, b) => a.ts - b.ts);
  const decisions = events.filter((e) => e.kind === 'decision').sort((a, b) => a.ts - b.ts);
  const logs = events.filter((e) => ['warn', 'error', 'info', 'cont', 'compaction', 'log', 'collector_error'].includes(e.kind));
  const errors = events.filter((e) => e.kind === 'collector_error');
  const warnErrors = logs.filter((e) => e.kind === 'warn' || e.kind === 'error');

  // metrics 桶：按 ts 去重保留最后一条
  const bucketMap = new Map();
  for (const ev of events) {
    if (ev.kind === 'metrics' && ev.bucket && Number.isFinite(ev.bucket.ts)) {
      bucketMap.set(ev.bucket.ts, ev.bucket);
    }
  }
  const buckets = [...bucketMap.values()].sort((a, b) => a.ts - b.ts);

  const allTs = events.map((e) => e.ts).filter((t) => Number.isFinite(t));
  const range = allTs.length ? { start: Math.min(...allTs), end: Math.max(...allTs) } : null;

  // ---- 探测统计 ----
  const QUERY_APP_LIMIT = 2500;
  const BATCH_APP_LIMIT = 15000;
  function probeSummary(list, appLimit) {
    const used = list.filter((p) => !p.skipped);
    const skipped = list.filter((p) => p.skipped);
    const msVals = used.map((p) => p.ms).filter(Number.isFinite);
    const okCount = used.filter((p) => p.ok).length;
    const failCount = used.filter((p) => !p.ok).length;
    const timedOut = used.filter((p) => p.timedOut).length;
    const slow = used.filter((p) => !p.ok || (Number.isFinite(p.ms) && p.ms >= appLimit)).length;
    const errCodes = {};
    for (const p of used) {
      if (p.ok) continue;
      const c = String(p.errCode ?? (p.timedOut ? 'timeout' : 'unknown'));
      errCodes[c] = (errCodes[c] || 0) + 1;
    }
    const byDay = new Map();
    for (const p of list) {
      const k = dayKey(p.ts);
      let d = byDay.get(k);
      if (!d) {
        d = { day: k, total: 0, skipped: 0, used: [] };
        byDay.set(k, d);
      }
      d.total++;
      if (p.skipped) d.skipped++;
      else d.used.push(p);
    }
    const dayRows = [...byDay.values()]
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((d) => {
        const u = d.used;
        const st = stats(u.map((p) => p.ms));
        const ok = u.filter((p) => p.ok).length;
        return {
          day: d.day,
          total: d.total,
          skipped: d.skipped,
          ok,
          fail: u.length - ok,
          timedOut: u.filter((p) => p.timedOut).length,
          slow: u.filter((p) => !p.ok || p.ms >= appLimit).length,
          p50: st.p50,
          p90: st.p90,
          max: st.max,
        };
      });
    // 连续慢/失败窗口
    const windows = [];
    let cur = null;
    for (const p of list) {
      if (p.skipped) {
        if (cur) windows.push(cur);
        cur = null;
        continue;
      }
      const slow = !p.ok || (Number.isFinite(p.ms) && p.ms >= appLimit);
      if (slow) {
        if (!cur) cur = { start: p.ts, end: p.ts, count: 0, okInWindow: 0, timeout: 0, maxMs: 0, minMs: Infinity, errCodes: {} };
        cur.end = p.ts;
        cur.count++;
        if (p.ok) cur.okInWindow++;
        if (p.timedOut) cur.timeout++;
        if (Number.isFinite(p.ms)) {
          cur.maxMs = Math.max(cur.maxMs, p.ms);
          cur.minMs = Math.min(cur.minMs, p.ms);
        }
        if (!p.ok) {
          const c = String(p.errCode ?? 'err');
          cur.errCodes[c] = (cur.errCodes[c] || 0) + 1;
        }
      } else if (cur) {
        windows.push(cur);
        cur = null;
      }
    }
    if (cur) windows.push(cur);
    for (const w of windows) {
      w.durationMin = Math.max(0, Math.round((w.end - w.start) / 60000));
      if (!Number.isFinite(w.minMs)) w.minMs = null;
    }
    return {
      total: list.length,
      usedCount: used.length,
      skipped: skipped.length,
      skipReasons: skipped.reduce((m, p) => {
        const r = String(p.reason || 'unknown');
        m[r] = (m[r] || 0) + 1;
        return m;
      }, {}),
      okCount,
      failCount,
      timedOut,
      slow,
      okRate: used.length ? okCount / used.length : null,
      stats: stats(msVals),
      p50: stats(msVals).p50,
      p90: stats(msVals).p90,
      max: stats(msVals).max,
      errCodes,
      byDay: dayRows,
      slowWindows: windows,
      appLimit,
    };
  }
  const qSummary = probeSummary(queryProbes, QUERY_APP_LIMIT);
  const bSummary = probeSummary(batchProbes, BATCH_APP_LIMIT);

  // ---- 样本统计 ----
  const sampleStats = {
    load1: stats(samples.map((s) => s.load1)),
    load5: stats(samples.map((s) => s.load5)),
    memAvailKB: stats(samples.map((s) => s.memAvailKB)),
    memUsedPct: stats(samples.map((s) => s.memUsedPct)),
    agyCount: stats(samples.map((s) => s.agyCount)),
    agyRssKB: stats(samples.map((s) => s.agyRssKB)),
    agyCpuPct: stats(samples.map((s) => s.agyCpuPct)),
    appRssKB: stats(samples.map((s) => s.appRssKB)),
    memScanMs: stats(samples.map((s) => s.memScanMs)),
    memFiles: stats(samples.map((s) => s.memFiles)),
    memBytes: stats(samples.map((s) => s.memBytes)),
    memMaxFileMs: stats(samples.map((s) => s.memMaxFileMs)),
    proxyTcpMs: stats(samples.map((s) => s.proxyTcpOk ? s.proxyTcpMs : null)),
  };
  const proxyTcpFail = samples.filter((s) => s.proxyTcpOk === false).length;
  const vecMissing = samples.filter((s) => s.vecFound === false).length;
  const vecItemsVals = samples.map((s) => s.vecItems).filter((v) => typeof v === 'number');
  const vecBytesVals = samples.map((s) => s.vecBytes).filter((v) => typeof v === 'number');
  // app 重启（appPid 变化）
  const restarts = [];
  let prevPid = null;
  for (const s of samples) {
    if (s.appPid && prevPid && s.appPid !== prevPid) restarts.push({ ts: s.ts, from: prevPid, to: s.appPid });
    if (s.appPid) prevPid = s.appPid;
  }
  // 采样日表
  const sampleDays = new Map();
  for (const s of samples) {
    const k = dayKey(s.ts);
    let d = sampleDays.get(k);
    if (!d) {
      d = { day: k, samples: [], vecBytes: null, vecItems: null };
      sampleDays.set(k, d);
    }
    d.samples.push(s);
    if (s.vecBytes) d.vecBytes = s.vecBytes;
    if (typeof s.vecItems === 'number') d.vecItems = s.vecItems;
  }
  const sampleDayRows = [...sampleDays.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((d) => {
      const arr = d.samples;
      const scan = stats(arr.map((s) => s.memScanMs));
      const load = stats(arr.map((s) => s.load1));
      const agy = stats(arr.map((s) => s.agyCount));
      const avail = stats(arr.map((s) => s.memAvailKB));
      return {
        day: d.day,
        samples: arr.length,
        scanP50: scan.p50,
        scanP90: scan.p90,
        scanMax: scan.max,
        loadAvg: load.avg,
        loadMax: load.max,
        agyAvg: agy.avg,
        agyMax: agy.max,
        availMinMB: avail.min === null ? null : Math.round(avail.min / 1024),
        vecBytes: d.vecBytes,
        vecItems: d.vecItems,
      };
    });
  // 采样间断
  function findGaps(arr, expectedMs) {
    const gaps = [];
    let med = expectedMs;
    if (!med && arr.length > 2) {
      const diffs = [];
      for (let i = 1; i < arr.length; i++) diffs.push(arr[i].ts - arr[i - 1].ts);
      diffs.sort((a, b) => a - b);
      med = q(diffs, 0.5) || 60000;
    }
    const limit = (med || 60000) * 3;
    for (let i = 1; i < arr.length; i++) {
      const g = arr[i].ts - arr[i - 1].ts;
      if (g > limit) gaps.push({ start: arr[i - 1].ts, end: arr[i].ts, minutes: Math.round((g / 60000) * 10) / 10 });
    }
    return gaps;
  }
  const sampleGaps = findGaps(samples, meta?.intervals?.sampleMs ?? 0);
  const probeGaps = findGaps(queryProbes.filter((p) => !p.skipped), meta?.intervals?.probeMs ?? 0);

  // ---- metrics 统计 ----
  const mTotal = {
    buckets: buckets.length,
    replyCount: 0,
    replyDurationMs: 0,
    agyReplyCount: 0,
    agyReplyDurationMs: 0,
    aiStudioReplyCount: 0,
    dshReplyCount: 0,
    decisionCalls: 0,
    decisionDurationCount: 0,
    decisionDurationMs: 0,
    agyCalls: 0,
  };
  const metricDays = new Map();
  for (const b of buckets) {
    for (const k of Object.keys(mTotal)) {
      if (k !== 'buckets' && typeof b[k] === 'number') mTotal[k] += b[k];
    }
    const day = dayKey(b.ts);
    let d = metricDays.get(day);
    if (!d) {
      d = {
        day,
        buckets: 0,
        replyCount: 0,
        replyDurationMs: 0,
        agyReplyCount: 0,
        agyReplyDurationMs: 0,
        decisionCalls: 0,
        decisionDurationCount: 0,
        decisionDurationMs: 0,
        agyCalls: 0,
        bucketAvgMax: null,
      };
      metricDays.set(day, d);
    }
    d.buckets++;
    d.replyCount += b.replyCount || 0;
    d.replyDurationMs += b.replyDurationMs || 0;
    d.agyReplyCount += b.agyReplyCount || 0;
    d.agyReplyDurationMs += b.agyReplyDurationMs || 0;
    d.decisionCalls += b.decisionCalls || 0;
    d.decisionDurationCount += b.decisionDurationCount || 0;
    d.decisionDurationMs += b.decisionDurationMs || 0;
    d.agyCalls += b.agyCalls || 0;
    if (b.replyCount > 0) {
      const avg = b.replyDurationMs / b.replyCount / 1000;
      if (d.bucketAvgMax === null || avg > d.bucketAvgMax) d.bucketAvgMax = avg;
    }
  }
  const metricDayRows = [...metricDays.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((d) => ({
      day: d.day,
      buckets: d.buckets,
      replies: d.replyCount,
      avgReplySec: d.replyCount ? d.replyDurationMs / d.replyCount / 1000 : null,
      agyAvgSec: d.agyReplyCount ? d.agyReplyDurationMs / d.agyReplyCount / 1000 : null,
      maxBucketAvgSec: d.bucketAvgMax,
      decisionCalls: d.decisionCalls,
      decisionAvgMs: d.decisionDurationCount ? d.decisionDurationMs / d.decisionDurationCount : null,
      agyCalls: d.agyCalls,
    }));
  const slowBuckets = buckets
    .filter((b) => b.replyCount > 0)
    .map((b) => ({
      ts: b.ts,
      avgReplySec: b.replyDurationMs / b.replyCount / 1000,
      replyCount: b.replyCount,
      agyAvgSec: b.agyReplyCount ? b.agyReplyDurationMs / b.agyReplyCount / 1000 : null,
      decisionAvgMs: b.decisionDurationCount ? b.decisionDurationMs / b.decisionDurationCount : null,
    }))
    .sort((a, b) => b.avgReplySec - a.avgReplySec)
    .slice(0, 10);

  // ---- 消息到达→回复 配对（近似） ----
  const pendingIn = new Map();
  const deltaFirst = [];
  const deltaLast = [];
  const replyPairs = [];
  for (const m of msgs) {
    const chat = m.chat || '(unknown)';
    if (m.dir === 'in') {
      const p = pendingIn.get(chat);
      if (!p || m.ts - p.lastTs > 180000) pendingIn.set(chat, { firstTs: m.ts, lastTs: m.ts, count: 1 });
      else {
        p.lastTs = m.ts;
        p.count++;
      }
    } else if (m.dir === 'out') {
      const p = pendingIn.get(chat);
      if (!p) continue;
      if (m.ts - p.lastTs > 180000 || m.ts < p.lastTs) {
        pendingIn.delete(chat);
        continue;
      }
      const dFirst = m.ts - p.firstTs;
      const dLast = m.ts - p.lastTs;
      deltaFirst.push(dFirst);
      deltaLast.push(dLast);
      replyPairs.push({ ts: m.ts, chat, dFirstMs: dFirst, dLastMs: dLast, inCount: p.count, backend: m.backend });
      pendingIn.delete(chat);
    }
  }

  // ---- 日志聚合 ----
  function normMsg(s) {
    return String(s || '')
      .replace(/0x[0-9a-f]+/gi, '0xH')
      .replace(/\b\d+(?:\.\d+)?\b/g, 'N')
      .replace(/\/[^\s:]+/g, '/PATH')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);
  }
  const errPatterns = new Map();
  for (const w of warnErrors) {
    const key = `${w.kind}|${clip(normMsg(w.msg), 120)}`;
    let p = errPatterns.get(key);
    if (!p) {
      p = { key, kind: w.kind, count: 0, firstTs: w.ts, lastTs: w.ts, example: clip(w.msg, 140) };
      errPatterns.set(key, p);
    }
    p.count++;
    p.firstTs = Math.min(p.firstTs, w.ts);
    p.lastTs = Math.max(p.lastTs, w.ts);
  }
  const topErrPatterns = [...errPatterns.values()].sort((a, b) => b.count - a.count).slice(0, 12);
  const keywords = [
    ['embedding', /embedding|Embedding/i],
    ['向量', /向量/],
    ['超时/timeout', /超时|timeout|timed out/i],
    ['网络错误', /ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|EOF|ECONNRESET/i],
    ['401/API key', /401|API key not valid|INVALID_ARGUMENT/i],
    ['429/额度', /429|RESOURCE_EXHAUSTED|quota|额度/i],
    ['5xx', /\b50[234]\b/],
    ['agy热进程已关闭', /agy 热进程已关闭/],
    ['预热失败', /预热.*失败/],
    ['Decision失败', /Decision 调用失败/],
    ['记忆巡检/提炼失败', /记忆巡检|提炼.*失败/],
    ['location不支持', /location is not supported/i],
  ];
  const kwCounts = {};
  for (const [name, re] of keywords) {
    kwCounts[name] = {
      warnError: warnErrors.filter((w) => re.test(w.msg || '')).length,
      info: logs.filter((w) => w.kind === 'info' && re.test(w.msg || '')).length,
    };
  }
  const decisionMsAll = decisions.map((d) => d.ms).filter(Number.isFinite);
  const decisionByCat = { memoryThread: [], patrol: [], other: [] };
  for (const d of decisions) {
    if (!Number.isFinite(d.ms)) continue;
    const txt = String(d.msg || '');
    if (txt.includes('记忆线程')) decisionByCat.memoryThread.push(d.ms);
    else if (/\[(?:深夜)?巡检\s*\|/.test(txt) || /\[(?:深夜)?巡检\|/.test(txt)) decisionByCat.patrol.push(d.ms);
    else decisionByCat.other.push(d.ms);
  }

  // ---- 小时聚合与相关性 ----
  const hours = new Map();
  function getHour(ts) {
    const k = hourKey(ts);
    let h = hours.get(k);
    if (!h) {
      h = {
        hour: k,
        samples: [],
        load1: [],
        memScanMs: [],
        agyCount: [],
        queryN: 0,
        querySlow: 0,
        queryMs: [],
        batchN: 0,
        batchSlow: 0,
        batchMs: [],
        replyCount: 0,
        replyDurationMs: 0,
        decisionCount: 0,
        decisionMs: 0,
        deltasLast: [],
      };
      hours.set(k, h);
    }
    return h;
  }
  for (const s of samples) {
    const h = getHour(s.ts);
    h.samples.push(1);
    if (Number.isFinite(s.load1)) h.load1.push(s.load1);
    if (Number.isFinite(s.memScanMs)) h.memScanMs.push(s.memScanMs);
    if (Number.isFinite(s.agyCount)) h.agyCount.push(s.agyCount);
  }
  for (const p of queryProbes) {
    if (p.skipped) continue;
    const h = getHour(p.ts);
    h.queryN++;
    if (Number.isFinite(p.ms)) h.queryMs.push(p.ms);
    if (!p.ok || p.ms >= QUERY_APP_LIMIT) h.querySlow++;
  }
  for (const p of batchProbes) {
    if (p.skipped) continue;
    const h = getHour(p.ts);
    h.batchN++;
    if (Number.isFinite(p.ms)) h.batchMs.push(p.ms);
    if (!p.ok || p.ms >= BATCH_APP_LIMIT) h.batchSlow++;
  }
  for (const b of buckets) {
    if (!b.ts) continue;
    const h = getHour(b.ts);
    h.replyCount += b.replyCount || 0;
    h.replyDurationMs += b.replyDurationMs || 0;
    h.decisionCount += b.decisionDurationCount || 0;
    h.decisionMs += b.decisionDurationMs || 0;
  }
  for (const rp of replyPairs) {
    const h = getHour(rp.ts);
    h.deltasLast.push(rp.dLastMs);
  }
  const hourRows = [];
  for (const h of [...hours.values()].sort((a, b) => a.hour.localeCompare(b.hour))) {
    if (h.samples.length === 0 && h.queryN === 0 && h.replyCount === 0) continue;
    const qMs = stats(h.queryMs);
    const bMs = stats(h.batchMs);
    const scan = stats(h.memScanMs);
    const load = stats(h.load1);
    const agy = stats(h.agyCount);
    const dl = stats(h.deltasLast);
    hourRows.push({
      hour: h.hour,
      samples: h.samples.length,
      load1Avg: load.avg,
      agyAvg: agy.avg,
      scanP50: scan.p50,
      queryN: h.queryN,
      querySlowPct: h.queryN ? (h.querySlow / h.queryN) * 100 : null,
      queryP50: qMs.p50,
      batchN: h.batchN,
      batchSlowPct: h.batchN ? (h.batchSlow / h.batchN) * 100 : null,
      batchP50: bMs.p50,
      replyCount: h.replyCount,
      replyAvgSec: h.replyCount ? h.replyDurationMs / h.replyCount / 1000 : null,
      decisionAvgMs: h.decisionCount ? h.decisionMs / h.decisionCount : null,
      inOutP50Ms: dl.p50,
    });
  }
  const hourWithReply = hourRows.filter((r) => r.replyCount > 0 && r.replyAvgSec !== null);
  const correlations = {
    replyVsQuerySlowPct: pearson(hourWithReply.filter((r) => r.queryN > 0 && r.querySlowPct !== null).map((r) => [r.querySlowPct, r.replyAvgSec])),
    replyVsBatchSlowPct: pearson(hourWithReply.filter((r) => r.batchN > 0 && r.batchSlowPct !== null).map((r) => [r.batchSlowPct, r.replyAvgSec])),
    replyVsMemScanP50: pearson(hourWithReply.filter((r) => r.scanP50 !== null).map((r) => [r.scanP50, r.replyAvgSec])),
    replyVsLoad1: pearson(hourWithReply.filter((r) => r.load1Avg !== null).map((r) => [r.load1Avg, r.replyAvgSec])),
    replyVsAgyCount: pearson(hourWithReply.filter((r) => r.agyAvg !== null).map((r) => [r.agyAvg, r.replyAvgSec])),
  };
  // 对比：探测正常小时 vs 探测慢/失败小时
  function compareGroups(rows, probeField, slowField) {
    const fast = [];
    const slow = [];
    for (const r of rows) {
      if (!r[probeField] || r[slowField] === null) continue;
      if (r[slowField] > 0) slow.push(r);
      else fast.push(r);
    }
    const agg = (arr) => {
      const rc = arr.reduce((s, r) => s + r.replyCount, 0);
      const dur = arr.reduce((s, r) => s + r.replyAvgSec * r.replyCount, 0);
      return {
        hours: arr.length,
        replies: rc,
        weightedAvgSec: rc ? dur / rc : null,
        medianHourAvgSec: stats(arr.map((r) => r.replyAvgSec)).p50,
      };
    };
    return { fast: agg(fast), slow: agg(slow) };
  }
  const compare = {
    query: compareGroups(hourWithReply, 'queryN', 'querySlowPct'),
    batch: compareGroups(hourWithReply, 'batchN', 'batchSlowPct'),
  };

  // ---- 自动判读 ----
  const findings = [];
  const qUsed = queryProbes.filter((p) => !p.skipped);
  const bUsed = batchProbes.filter((p) => !p.skipped);
  if (qUsed.length === 0 && bUsed.length === 0) {
    findings.push('全程未采集到有效的 embedding 主动探测（可能设置关闭、无 Key 或使用了 --no-probe）。');
  } else {
    const qErr = qSummary.errCodes;
    const authLike = Object.entries(qErr).filter(([c]) => ['401', '403', '400'].includes(c));
    if (authLike.length) {
      findings.push(`Embedding query 探测出现鉴权/参数类失败：${authLike.map(([c, n]) => `code=${c}×${n}`).join(', ')}（优先核对线上 GEMINI_AISTUDIO_API_KEY 是否有效、是否 401/API key not valid）。`);
    }
    if (qSummary.usedCount > 0) {
      const p = qSummary.stats;
      findings.push(
        `Embedding query：${qSummary.usedCount} 次，成功率 ${fmt((qSummary.okRate ?? 0) * 100, 1)}%，p50=${fmt(p.p50)}ms，p90=${fmt(p.p90)}ms，max=${fmt(p.max)}ms，超时/超 2.5s 占比 ${fmt((qSummary.slow / qSummary.usedCount) * 100, 1)}%。` +
          (qSummary.slow > 0 ? ' 线上每轮 embedQuery 上限 2500ms，命中即等满 2.5s 并退化纯词法。' : ' 未命中 2.5s 上限。'),
      );
    }
    if (bSummary.usedCount > 0) {
      const p = bSummary.stats;
      findings.push(
        `Embedding batch(8 条文档)：${bSummary.usedCount} 次，成功率 ${fmt((bSummary.okRate ?? 0) * 100, 1)}%，p50=${fmt(p.p50)}ms，p90=${fmt(p.p90)}ms，max=${fmt(p.max)}ms，超时/超 15s 占比 ${fmt((bSummary.slow / bSummary.usedCount) * 100, 1)}%。` +
          (bSummary.slow > 0 ? ' 缺失 1~12 条向量时线上同步补算会阻塞至 15s 上限。' : ' 未命中 15s 上限。'),
      );
    }
    if (qSummary.okRate !== null && qSummary.okRate < 0.9) findings.push('Embedding query 成功率偏低（<90%），按报告 P0-2 会每轮重试无降级。');
  }
  const scanP90 = sampleStats.memScanMs.p90;
  if (scanP90 !== null) {
    findings.push(
      `NAS 记忆目录扫描（1 轮模拟 getEntries+index 读取）：p50=${fmt(sampleStats.memScanMs.p50, 1)}ms，p90=${fmt(scanP90, 1)}ms，max=${fmt(sampleStats.memScanMs.max, 1)}ms（${fmt(sampleStats.memFiles.p50, 0)} 个文件 / ${fmt(sampleStats.memBytes.p50, 0)} 字节）。` +
        (scanP90 > 200 ? ' 存在明显 NFS 放大，符合 P2-1。' : ' 单轮扫描本身开销不大。'),
    );
  }
  if (compare.query.fast.hours && compare.query.slow.hours) {
    const f = compare.query.fast,
      s = compare.query.slow;
    findings.push(
      `回复延迟对比（高延迟 embedding 小时 vs 正常小时）：query 慢/失败小时加权平均回复 ${fmt(s.weightedAvgSec, 1)}s（${s.hours}h/${s.replies} 条），正常小时 ${fmt(f.weightedAvgSec, 1)}s（${f.hours}h/${f.replies} 条）。`,
    );
  }
  if (compare.batch.fast.hours && compare.batch.slow.hours) {
    const f = compare.batch.fast,
      s = compare.batch.slow;
    findings.push(
      `batch 慢/失败小时加权平均回复 ${fmt(s.weightedAvgSec, 1)}s（${s.hours}h），正常小时 ${fmt(f.weightedAvgSec, 1)}s（${f.hours}h）。`,
    );
  }
  if (sampleStats.agyCount.max !== null) {
    findings.push(`agy.real 进程数：avg=${fmt(sampleStats.agyCount.avg, 1)}，max=${fmt(sampleStats.agyCount.max, 0)}；应用重启 ${restarts.length} 次。`);
  }
  if (proxyTcpFail > 0) findings.push(`代理端口 TCP 探测失败 ${proxyTcpFail}/${samples.length} 次。`);
  if (sampleGaps.length > 0) findings.push(`采样中断 ${sampleGaps.length} 段（最大 ${fmt(Math.max(...sampleGaps.map((g) => g.minutes)), 1)} 分钟），可能跟踪器/Pod 重启。`);

  return {
    generatedAt: Date.now(),
    range,
    meta,
    metaCount: metas.length,
    byKind,
    probes: { query: qSummary, batch: bSummary },
    samples: {
      count: samples.length,
      ...sampleStats,
      proxyTcpFail,
      vecMissing,
      vecItems: stats(vecItemsVals),
      vecBytesLast: vecBytesVals.length ? vecBytesVals[vecBytesVals.length - 1] : null,
      appRestarts: restarts,
      gaps: sampleGaps,
      byDay: sampleDayRows,
    },
    metrics: {
      buckets: buckets.length,
      totals: mTotal,
      overallAvgReplySec: mTotal.replyCount ? mTotal.replyDurationMs / mTotal.replyCount / 1000 : null,
      agyAvgReplySec: mTotal.agyReplyCount ? mTotal.agyReplyDurationMs / mTotal.agyReplyCount / 1000 : null,
      decisionAvgMs: mTotal.decisionDurationCount ? mTotal.decisionDurationMs / mTotal.decisionDurationCount : null,
      byDay: metricDayRows,
      slowBuckets,
    },
    pairing: {
      replies: replyPairs.length,
      deltaFirstMs: stats(deltaFirst),
      deltaLastMs: stats(deltaLast),
      note: '近似值：同会话“最后入站→出站回复”连配，包含防抖等待 + Decision/工作台识别 + 记忆阶段 + 模型生成 + 发送，不能单独当记忆耗时。',
    },
    log: {
      decisions: decisions.length,
      decisionMs: stats(decisionMsAll),
      decisionByCat: {
        memoryThread: stats(decisionByCat.memoryThread),
        patrol: stats(decisionByCat.patrol),
        other: stats(decisionByCat.other),
      },
      warnErrors: warnErrors.length,
      warnings: warnErrors.filter((w) => w.kind === 'warn').length,
      errors: warnErrors.filter((w) => w.kind === 'error').length,
      collectorErrors: errors.length,
      topPatterns: topErrPatterns,
      keywords: kwCounts,
      probeGaps,
    },
    hourly: hourRows,
    comparisons: compare,
    correlations,
    findings,
  };
}

// ---------------------------------------------------------------------------
// Markdown 输出
// ---------------------------------------------------------------------------
function renderMarkdown(a, fileStats, badLines) {
  const L = [];
  const push = (s = '') => L.push(s);
  push(`# 记忆 V2 生产跟踪分析报告`);
  push();
  push(`- 生成时间：${fmtLocal(a.generatedAt, true)}（本机时区）`);
  if (a.range) push(`- 数据时间范围：${fmtLocal(a.range.start, true)} ~ ${fmtLocal(a.range.end, true)}`);
  push(`- 事件总量：${Object.values(a.byKind).reduce((s, n) => s + n, 0)}；解析失败行：${badLines}`);
  const m = a.meta;
  if (m) {
    push(`- 跟踪器版本：${m.version}，主机：${m.host}，Node ${m.node}`);
    const e = m.embedding || {};
    push(`- Embedding 配置：model=\`${e.model}\`, enabled=${e.enabled}（settings.embeddingEnabled=${e.embeddingEnabledSetting}）, key=${e.apiKeyPresent ? '已配置' : '缺失'}（来源 ${e.keySource}，sha8 ${e.keySha8 || '-'}）`);
    push(`- 代理：实际=${e.proxyUrl || '(直连)'}；建议=${e.suggestedProxy || '(直连)'}；aiStudio.enabled=${e.aiStudioEnabled}`);
    push(`- 间隔：sample ${m.intervals.sampleMs}ms / probe ${m.intervals.probeMs}ms / batch ${m.intervals.batchMs}ms / metrics ${m.intervals.metricsMs}ms`);
    push(`- dist 代码指纹：${Object.entries(m.codeHashes || {}).map(([k, v]) => `${k}=${v || '-'}`).join('，')}`);
  }
  const metaChanges = a.metaCount > 1 ? `（共 ${a.metaCount} 次 meta，跟踪器重启过或多次 once）` : '';
  push(`- meta 记录：${a.metaCount} 次${metaChanges}`);
  push();

  push(`## 1. 自动判读`) ;
  push();
  if (!a.findings.length) push('- 无');
  for (const f of a.findings) push(`- ${f}`);
  push();

  push(`## 2. Embedding 主动探测`);
  push();
  function probeTable(sum) {
    if (!sum.total) return '（无探测记录）';
    const rows = [];
    rows.push(['探测总数', sum.total]);
    rows.push(['有效/跳过', `${sum.usedCount} / ${sum.skipped} ${Object.keys(sum.skipReasons).length ? JSON.stringify(sum.skipReasons) : ''}`]);
    rows.push(['成功/失败/超时', `${sum.okCount} / ${sum.failCount} / ${sum.timedOut}`]);
    rows.push(['成功率', sum.okRate === null ? '-' : `${(sum.okRate * 100).toFixed(1)}%`]);
    rows.push(['耗时 p50 / p90 / max (ms)', `${fmt(sum.stats.p50)} / ${fmt(sum.stats.p90)} / ${fmt(sum.stats.max)}`]);
    rows.push([`命中线上上限（>=${sum.appLimit}ms 或失败）`, `${sum.slow} (${sum.usedCount ? ((sum.slow / sum.usedCount) * 100).toFixed(1) : '-'}%)`]);
    rows.push(['错误码分布', Object.keys(sum.errCodes).length ? JSON.stringify(sum.errCodes) : '-']);
    return table(['项', '值'], rows);
  }
  push(`### 2.1 query（单条 RETRIEVAL_QUERY，线上上限 2500ms）`);
  push();
  push(probeTable(a.probes.query));
  push();
  push(`### 2.2 batch（${a.meta?.intervals?.batchSize || 8} 条 RETRIEVAL_DOCUMENT，线上上限 15000ms）`);
  push();
  push(probeTable(a.probes.batch));
  push();
  function dayTable(rows) {
    if (!rows.length) return '（无）';
    return table(
      ['日期', '总数', '跳过', '成功', '失败', '超时', '慢/失败(>=上限)', 'p50ms', 'p90ms', 'maxms'],
      rows.map((r) => [r.day, r.total, r.skipped, r.ok, r.fail, r.timedOut, r.slow, fmt(r.p50), fmt(r.p90), fmt(r.max)]),
    );
  }
  push(`### 2.3 按日探测`);
  push();
  push(`query：`);
  push(dayTable(a.probes.query.byDay));
  push();
  push(`batch：`);
  push(dayTable(a.probes.batch.byDay));
  push();
  push(`### 2.4 连续慢/失败窗口（>=线上上限或失败）`);
  push();
  function windows(list) {
    if (!list.length) return '（无）';
    const show = list.length > 24 ? [...list.slice(0, 12), null, ...list.slice(-12)] : list;
    const rows = show.map((w) =>
      w === null
        ? ['…', '…', '…', '…', '…', '…']
        : [
            fmtLocal(w.start, true),
            fmtLocal(w.end, true),
            `${w.durationMin}m`,
            w.count,
            `${w.okInWindow}成功/${w.timeout}超时`,
            `${fmt(w.minMs)}~${fmt(w.maxMs)}ms ${Object.keys(w.errCodes).length ? JSON.stringify(w.errCodes) : ''}`,
          ],
    );
    return table(['开始', '结束', '持续', '事件数', '结果', '耗时/错误码'], rows);
  }
  push(`query：`);
  push(windows(a.probes.query.slowWindows));
  push();
  push(`batch：`);
  push(windows(a.probes.batch.slowWindows));
  push();

  push(`## 3. 系统 / 进程 / NFS 采样`);
  push();
  const s = a.samples;
  {
    const rows = [
      ['采样点数', s.count],
      ['load1 avg / p90 / max', `${fmt(s.load1.avg, 2)} / ${fmt(s.load1.p90, 2)} / ${fmt(s.load1.max, 2)}`],
      ['MemAvailable min (MB)', s.memAvailKB.min === null ? '-' : fmt(s.memAvailKB.min / 1024)],
      ['MemUsed% avg / max', `${fmt(s.memUsedPct.avg, 1)} / ${fmt(s.memUsedPct.max, 1)}`],
      ['agy.real 数量 avg / max', `${fmt(s.agyCount.avg, 2)} / ${fmt(s.agyCount.max)}`],
      ['agy.real RSS 合计 max (MB)', fmt(s.agyRssKB.max / 1024)],
      ['agy.real CPU% 合计 max', fmt(s.agyCpuPct.max, 1)],
      ['主进程 RSS max (MB)', fmt(s.appRssKB.max / 1024)],
      ['主进程重启次数', s.appRestarts.length],
      ['记忆扫描 p50 / p90 / p99 / max (ms)', `${fmt(s.memScanMs.p50, 2)} / ${fmt(s.memScanMs.p90, 2)} / ${fmt(s.memScanMs.p99, 2)} / ${fmt(s.memScanMs.max, 2)}`],
      ['单文件读取最大耗时 p90 / max (ms)', `${fmt(s.memMaxFileMs.p90, 2)} / ${fmt(s.memMaxFileMs.max, 2)}`],
      ['记忆文件数 / 字节（中位）', `${fmt(s.memFiles.p50)} / ${fmt(s.memBytes.p50)}`],
      ['向量缓存缺失采样数', s.vecMissing],
      ['向量缓存 items（最近）', s.vecItems.n ? `${fmt(s.vecItems.p50)}（min ${fmt(s.vecItems.min)} / max ${fmt(s.vecItems.max)}）` : '-'],
      ['向量缓存大小（最近，KB）', s.vecBytesLast === null ? '-' : fmt(s.vecBytesLast / 1024, 1)],
      ['代理端口 TCP 失败次数', `${s.proxyTcpFail}/${s.count}`],
    ];
    push(table(['指标', '值'], rows));
  }
  push();
  push(`按日采样：`);
  push();
  push(
    table(
      ['日期', '采样', 'scanP50ms', 'scanP90ms', 'scanMaxms', 'load1 avg/max', 'agy avg/max', '可用内存 min MB', 'vecBytes', 'vecItems'],
      s.byDay.map((d) => [d.day, d.samples, fmt(d.scanP50, 2), fmt(d.scanP90, 2), fmt(d.scanMax, 2), `${fmt(d.loadAvg, 2)}/${fmt(d.loadMax, 2)}`, `${fmt(d.agyAvg, 1)}/${fmt(d.agyMax)}`, d.availMinMB ?? '-', d.vecBytes ?? '-', d.vecItems ?? '-']),
    ),
  );
  push();
  if (s.appRestarts.length) {
    push(`应用主进程重启：${s.appRestarts.map((r) => `${fmtLocal(r.ts, true)}(pid ${r.from}→${r.to})`).join('，')}`);
    push();
  }
  if (s.gaps.length) {
    push(`采样间断（>3×间隔）：共 ${s.gaps.length} 段，最大 ${Math.max(...s.gaps.map((g) => g.minutes))} 分钟`);
    push();
  }

  push(`## 4. 回复与 Decision 延迟（应用自身 metrics 5 分钟桶）`);
  push();
  const mt = a.metrics;
  push(`- 桶数 ${mt.buckets}，回复总数 ${mt.totals.replyCount}，整体加权平均回复 ${fmt(mt.overallAvgReplySec, 2)}s（agy ${fmt(mt.agyAvgReplySec, 2)}s）`);
  push(`- Decision 调用 ${mt.totals.decisionCalls} 次，平均 ${fmt(mt.decisionAvgMs)}ms；agyCalls=${mt.totals.agyCalls}`);
  push();
  push(
    table(
      ['日期', '桶', '回复数', '平均回复s', 'agy平均s', '桶内最慢均值s', 'Decision次数', 'Decision均值ms', 'agyCalls'],
      mt.byDay.map((d) => [d.day, d.buckets, d.replies, fmt(d.avgReplySec, 2), fmt(d.agyAvgSec, 2), fmt(d.maxBucketAvgSec, 2), d.decisionCalls, fmt(d.decisionAvgMs), d.agyCalls]),
    ),
  );
  push();
  push(`最慢 10 个 5 分钟桶：`);
  push();
  push(
    table(
      ['时间', '桶均回复s', '回复数', 'agy均s', 'Decision均ms'],
      mt.slowBuckets.map((b) => [fmtLocal(b.ts), fmt(b.avgReplySec, 2), b.replyCount, fmt(b.agyAvgSec, 2), fmt(b.decisionAvgMs)]),
    ),
  );
  push();

  push(`## 5. 消息到达 → 出站回复（日志配对近似）`);
  push();
  push(`- 配对成功 ${a.pairing.replies} 次`);
  push(`- 首条入站→回复：p50=${fmt(a.pairing.deltaFirstMs.p50)}ms，p90=${fmt(a.pairing.deltaFirstMs.p90)}ms，max=${fmt(a.pairing.deltaFirstMs.max)}ms`);
  push(`- 末条入站→回复：p50=${fmt(a.pairing.deltaLastMs.p50)}ms，p90=${fmt(a.pairing.deltaLastMs.p90)}ms，max=${fmt(a.pairing.deltaLastMs.max)}ms`);
  push(`- 口径说明：${a.pairing.note}`);
  push();

  push(`## 6. 日志告警与 Decision 事件`);
  push();
  push(`- WARN ${a.log.warnings} / ERROR ${a.log.errors} / collector_error ${a.log.collectorErrors}`);
  push(`- DECISION 事件 ${a.log.decisions} 条：耗时 p50=${fmt(a.log.decisionMs.p50)}ms，p90=${fmt(a.log.decisionMs.p90)}ms，p95=${fmt(a.log.decisionMs.p95)}ms，max=${fmt(a.log.decisionMs.max)}ms`);
  push(`  - 记忆线程：n=${a.log.decisionByCat.memoryThread.n}，p50=${fmt(a.log.decisionByCat.memoryThread.p50)}ms，p90=${fmt(a.log.decisionByCat.memoryThread.p90)}ms`);
  push(`  - 巡检：n=${a.log.decisionByCat.patrol.n}，p50=${fmt(a.log.decisionByCat.patrol.p50)}ms，p90=${fmt(a.log.decisionByCat.patrol.p90)}ms`);
  push(`  - 其他：n=${a.log.decisionByCat.other.n}，p50=${fmt(a.log.decisionByCat.other.p50)}ms，p90=${fmt(a.log.decisionByCat.other.p90)}ms`);
  push();
  push(`Top WARN/ERROR 模式：`);
  push();
  push(
    table(
      ['级别', '次数', '首次', '末次', '模式/示例'],
      a.log.topPatterns.map((p) => [p.kind, p.count, fmtLocal(p.firstTs), fmtLocal(p.lastTs), `${p.key.split('|').slice(1).join('|')}`]),
    ),
  );
  push();
  push(`关键词命中（WARN/ERROR | INFO）：`);
  push();
  push(table(['关键词', 'WARN/ERROR', 'INFO'], Object.entries(a.log.keywords).map(([k, v]) => [k, v.warnError, v.info])));
  push();

  push(`## 7. 小时聚合与相关性`);
  push();
  if (a.hourly.length) {
    const rows = a.hourly.map((r) => [
      r.hour,
      r.samples,
      fmt(r.load1Avg, 2),
      fmt(r.agyAvg, 1),
      fmt(r.scanP50, 1),
      r.queryN ? `${r.queryN} (${fmt(r.querySlowPct)}% 慢)` : '-',
      fmt(r.queryP50),
      r.batchN ? `${r.batchN} (${fmt(r.batchSlowPct)}% 慢)` : '-',
      r.replyCount || '-',
      fmt(r.replyAvgSec, 1),
      fmt(r.decisionAvgMs),
      fmt(r.inOutP50Ms),
    ]);
    push(
      table(
        ['小时', '采样', 'load1', 'agy数', 'scanP50ms', 'query探测(慢%)', 'queryP50ms', 'batch探测(慢%)', '回复数', '桶均回复s', 'Decision均ms', '末条入站→回复P50ms'],
        rows,
      ),
    );
  } else push('（无小时数据）');
  push();
  push(`相关性（小时粒度 Pearson r，需 ≥4 个小时点）：`);
  push();
  push(
    table(
      ['关系', 'n', 'r'],
      Object.entries(a.correlations).map(([k, v]) => [k, v.n, v.r === null ? '-' : v.r.toFixed(3)]),
    ),
  );
  push();
  push(`分组对比（有回复的小时）：`);
  push();
  push(
    table(
      ['探测', '组', '小时数', '回复数', '加权平均回复s', '小时均值中位s'],
      ['fast', 'slow'].map((g) => {
        const x = a.comparisons.query[g];
        return [`query`, g === 'fast' ? '全天探测正常' : '出现慢/失败', x.hours, x.replies, fmt(x.weightedAvgSec, 2), fmt(x.medianHourAvgSec, 2)];
      }).concat(
        ['fast', 'slow'].map((g) => {
          const x = a.comparisons.batch[g];
          return [`batch`, g === 'fast' ? '全天探测正常' : '出现慢/失败', x.hours, x.replies, fmt(x.weightedAvgSec, 2), fmt(x.medianHourAvgSec, 2)];
        }),
      ),
    ),
  );
  push();

  if (a.log.probeGaps.length) {
    push(`query 探测间断（>3×间隔）：共 ${a.log.probeGaps.length} 段，最大 ${Math.max(...a.log.probeGaps.map((g) => g.minutes))} 分钟`);
    push();
  }

  push(`## 8. 输入文件`);
  push();
  push(table(['文件', '事件', '坏行', '字节'], fileStats.map((f) => [f.file, f.events ?? '-', f.bad ?? '-', f.bytes ?? '-'])));
  push();
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------
function main() {
  const argv = process.argv.slice(2);
  const inputs = [];
  let jsonOut = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') {
      jsonOut = argv[++i];
    } else if (a === '--help' || a === '-h') {
      console.log('用法: node memory-v2-analyze.mjs <trace目录|trace-*.tar.gz|trace-*.jsonl[.gz]...> [--json summary.json]');
      return 0;
    } else {
      inputs.push(a);
    }
  }
  if (!inputs.length) {
    console.error('缺少输入路径。用法: node memory-v2-analyze.mjs <trace目录|trace-*.tar.gz|文件...> [--json summary.json]');
    return 2;
  }
  const files = collectInputFiles(inputs);
  if (!files.length) {
    console.error('未找到任何 .jsonl/.jsonl.gz 事件文件');
    return 2;
  }
  const { events, bad, fileStats } = loadEvents(files);
  if (!events.length) {
    console.error('事件文件为空或无法解析');
    return 2;
  }
  const summary = analyze(events);
  const md = renderMarkdown(summary, fileStats, bad);
  console.log(md);
  if (jsonOut) {
    fs.writeFileSync(jsonOut, JSON.stringify({ ...summary, fileStats, badLines: bad }, null, 2), 'utf8');
    console.error(`JSON 摘要已写入：${path.resolve(jsonOut)}`);
  }
  return 0;
}

try {
  process.exitCode = main();
} catch (e) {
  console.error('分析失败：', e?.stack || e);
  process.exitCode = 1;
}
