#!/usr/bin/env node
/**
 * memory-v2-trace.mjs — 记忆模块 V2 回复变慢问题的生产只读跟踪器
 *
 * 设计目标：
 *   1. 不改动 gemini-wechat 线上代码，不重启任何业务进程；
 *   2. 采样写入 NAS 持久目录，Pod 重启不丢数据；
 *   3. 输出紧凑的 JSONL，供 memory-v2-analyze.mjs 或人工离线分析；
 *   4. 绝不记录 API Key / Token，日志中的会话正文只保留元数据（不落盘文本）。
 *
 * 用法（详见 --help）：
 *   node memory-v2-trace.mjs start   [--app-dir DIR] [--out-dir DIR]   # 后台启动
 *   node memory-v2-trace.mjs stop                                     # 停止
 *   node memory-v2-trace.mjs status                                   # 查看状态
 *   node memory-v2-trace.mjs once                                     # 采集一轮并退出（测试）
 *   node memory-v2-trace.mjs run                                      # 前台循环（由 start 拉起）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const VERSION = '1.0.1';
const SELF_PATH = fileURLToPath(import.meta.url);
const NAS_WORKSPACE = '/run/csi/mount-root/nas/4079184d856ecc166ed19d4887083405/workspaces/default';
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const k = a.slice(2);
    if (k === 'no-probe' || k === 'no-batch' || k === 'help' || k === 'version') {
      out[k] = true;
      continue;
    }
    const v = argv[++i];
    if (v === undefined) throw new Error(`参数 --${k} 缺少取值`);
    out[k] = v;
  }
  return out;
}

function toInt(v, def, min, max) {
  const n = Number.parseInt(String(v ?? ''), 10);
  let x = Number.isFinite(n) ? n : def;
  if (min !== undefined) x = Math.max(min, x);
  if (max !== undefined) x = Math.min(max, x);
  return x;
}

function resolveConfig(args) {
  const env = process.env;
  let appDir = args['app-dir'] || env.GW_APP_DIR || '';
  if (!appDir) {
    const nasApp = path.join(NAS_WORKSPACE, 'gemini-wechat');
    appDir = fs.existsSync(nasApp) ? nasApp : process.cwd();
  }
  appDir = path.resolve(appDir);

  let outDir = args['out-dir'] || env.GW_TRACE_DIR || '';
  if (!outDir) {
    if (appDir.startsWith(NAS_WORKSPACE + path.sep)) {
      outDir = path.join(NAS_WORKSPACE, 'persist', 'memory-trace', 'data');
    } else {
      outDir = path.join(os.tmpdir(), 'gw-memory-trace-data');
    }
  }
  outDir = path.resolve(outDir);

  return {
    appDir,
    outDir,
    logDir: args['log-dir'] || env.GW_LOG_DIR || '/var/log',
    sampleIntervalMs: toInt(args['sample-interval-ms'] ?? env.GW_SAMPLE_INTERVAL_MS, 60_000, 5_000, 3_600_000),
    probeIntervalMs: toInt(args['probe-interval-ms'] ?? env.GW_PROBE_INTERVAL_MS, 300_000, 30_000, 86_400_000),
    batchIntervalMs: toInt(args['batch-interval-ms'] ?? env.GW_BATCH_INTERVAL_MS, 1_800_000, 60_000, 86_400_000),
    metricsIntervalMs: toInt(args['metrics-interval-ms'] ?? env.GW_METRICS_INTERVAL_MS, 300_000, 30_000, 86_400_000),
    logPollMs: toInt(args['log-poll-ms'] ?? env.GW_LOG_POLL_MS, 1000, 200, 60_000),
    queryTimeoutMs: toInt(args['query-timeout-ms'] ?? env.GW_QUERY_TIMEOUT_MS, 8000, 1000, 60_000),
    batchTimeoutMs: toInt(args['batch-timeout-ms'] ?? env.GW_BATCH_TIMEOUT_MS, 16000, 1000, 120_000),
    batchSize: toInt(args['batch-size'] ?? env.GW_BATCH_SIZE, 8, 1, 12),
    backfillWindowMin: toInt(args['backfill-window-min'] ?? env.GW_BACKFILL_WINDOW_MIN, 30, 0, 720),
    backfillBytes: toInt(args['backfill-bytes'] ?? env.GW_BACKFILL_BYTES, 262144, 4096, 8 * 1024 * 1024),
    retentionDays: toInt(args['retention-days'] ?? env.GW_RETENTION_DAYS, 14, 1, 60),
    noProbe: Boolean(args['no-probe']),
    noBatch: Boolean(args['no-batch']),
  };
}

function childArgsFromConfig(cfg) {
  const a = [
    'run',
    '--app-dir', cfg.appDir,
    '--out-dir', cfg.outDir,
    '--log-dir', cfg.logDir,
    '--sample-interval-ms', String(cfg.sampleIntervalMs),
    '--probe-interval-ms', String(cfg.probeIntervalMs),
    '--batch-interval-ms', String(cfg.batchIntervalMs),
    '--metrics-interval-ms', String(cfg.metricsIntervalMs),
    '--log-poll-ms', String(cfg.logPollMs),
    '--query-timeout-ms', String(cfg.queryTimeoutMs),
    '--batch-timeout-ms', String(cfg.batchTimeoutMs),
    '--batch-size', String(cfg.batchSize),
    '--backfill-window-min', String(cfg.backfillWindowMin),
    '--backfill-bytes', String(cfg.backfillBytes),
    '--retention-days', String(cfg.retentionDays),
  ];
  if (cfg.noProbe) a.push('--no-probe');
  if (cfg.noBatch) a.push('--no-batch');
  return a;
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------
function round2(n) {
  return Math.round(n * 100) / 100;
}
function clip(s, n) {
  const x = String(s ?? '');
  return x.length > n ? x.slice(0, n) + '…' : x;
}
function pad2(n) {
  return String(n).padStart(2, '0');
}
function localDayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const SECRET_RES = [
  /AIza[0-9A-Za-z_\-]{20,}/g,
  /AQ\.[0-9A-Za-z_\-.]{20,}/g,
  /(?:sk|pk|rk)-[0-9A-Za-z_\-]{16,}/g,
  /(Bearer\s+)[0-9A-Za-z_\-.=]+/gi,
  /((?:x-goog-api-key|api[_-]?key|access[_-]?token|token|password|passwd|secret)\s*[:=]\s*["']?)[^\s"'&,;]+/gi,
  /([?&](?:key|api_key|access_token|token)=)[^&\s]+/gi,
];
function redact(input) {
  let s = String(input ?? '');
  for (const re of SECRET_RES) s = s.replace(re, (m, p1) => (p1 ? `${p1}[REDACTED]` : '[REDACTED]'));
  return s;
}

function readEnvFile(file) {
  const out = {};
  try {
    const raw = fs.readFileSync(file, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      let t = line.trim();
      if (!t || t.startsWith('#')) continue;
      if (t.startsWith('export ')) t = t.slice(7).trim();
      const idx = t.indexOf('=');
      if (idx <= 0) continue;
      const k = t.slice(0, idx).trim();
      let v = t.slice(idx + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (k && v) out[k] = v;
    }
  } catch {
    /* ignore */
  }
  return out;
}

// ---------------------------------------------------------------------------
// JSONL 日文件写入（按天分文件，跨天 gzip，过期清理）
// ---------------------------------------------------------------------------
class DayWriter {
  constructor(outDir, retentionDays) {
    this.dir = outDir;
    this.retentionDays = retentionDays;
    this.buffers = new Map(); // dayKey -> string[]
    this.bufferBytes = 0;
    this.lastFlushAt = 0;
    fs.mkdirSync(outDir, { recursive: true });
  }
  write(ev) {
    const key = localDayKey(ev.ts || Date.now());
    let arr = this.buffers.get(key);
    if (!arr) {
      arr = [];
      this.buffers.set(key, arr);
    }
    const line = JSON.stringify(ev) + '\n';
    arr.push(line);
    this.bufferBytes += line.length;
    if (arr.length >= 120 || this.bufferBytes >= 128 * 1024 || Date.now() - this.lastFlushAt > 2000) {
      this.flushAll();
    }
  }
  flushKey(key) {
    const arr = this.buffers.get(key);
    if (!arr || arr.length === 0) return;
    this.buffers.set(key, []);
    fs.appendFileSync(path.join(this.dir, `trace-${key}.jsonl`), arr.join(''), 'utf8');
  }
  flushAll() {
    for (const key of [...this.buffers.keys()]) this.flushKey(key);
    this.bufferBytes = 0;
    this.lastFlushAt = Date.now();
  }
  rotateAndPrune(now) {
    let names = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    // 仅压缩至少 2 天前的日文件，避免跨午夜迟到事件与 .gz 并存
    const gzipBefore = localDayKey(now - 2 * DAY_MS);
    const pruneBefore = localDayKey(now - this.retentionDays * DAY_MS);
    for (const f of names) {
      const m = /^trace-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (!m) continue;
      const day = m[1];
      const full = path.join(this.dir, f);
      if (day < gzipBefore) {
        try {
          const gz = full + '.gz';
          const tmp = gz + '.tmp';
          fs.writeFileSync(tmp, zlib.gzipSync(fs.readFileSync(full), { level: 6 }));
          fs.renameSync(tmp, gz);
          fs.unlinkSync(full);
        } catch {
          /* ignore compress failure */
        }
      }
      if (day < pruneBefore) {
        try {
          fs.unlinkSync(full);
        } catch {
          /* ignore */
        }
      }
    }
    for (const f of names) {
      const m = /^trace-(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/.exec(f);
      if (m && m[1] < pruneBefore) {
        try {
          fs.unlinkSync(path.join(this.dir, f));
        } catch {
          /* ignore */
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 状态持久化（仅保存日志读取偏移，原子写）
// ---------------------------------------------------------------------------
function loadState(outDir) {
  const p = path.join(outDir, 'tracker-state.json');
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (j && typeof j === 'object' && j.pollOffsets && typeof j.pollOffsets === 'object') return j;
  } catch {
    /* ignore */
  }
  return { version: 1, pollOffsets: {} };
}
function saveState(outDir, state) {
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const p = path.join(outDir, 'tracker-state.json');
    const tmp = `${p}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ ...state, version: 1, savedAt: Date.now() }), 'utf8');
    fs.renameSync(tmp, p);
  } catch {
    /* ignore state save failure */
  }
}

// ---------------------------------------------------------------------------
// 时间解析
// ---------------------------------------------------------------------------
const LINE_RE = /^\[(\d{2}):(\d{2}):(\d{2})\]\s+\[([A-Z]+)\]\s?(.*)$/;

function nearestClockTs(h, m, s, refTs) {
  const d = new Date(refTs);
  d.setHours(h, m, s, 0);
  let ts = d.getTime();
  if (ts - refTs > 12 * 3600 * 1000) ts -= DAY_MS;
  else if (refTs - ts > 12 * 3600 * 1000) ts += DAY_MS;
  return ts;
}

/**
 * 首次启动时只回填“最近 N 分钟”的日志，保证按钟点推断的日期正确。
 * 做法：从文件末尾向前扫描，逐行按“不晚于后一行”的规则解析日期，遇到超出窗口的
 * 时间戳即停止；返回该行的字节偏移（行首）。
 */
function findRecentStartOffset(filePath, nowMs, windowMs, maxBytes) {
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    const size = st.size;
    if (!st.isFile() || size === 0 || windowMs <= 0) return size;
    const readLen = Math.min(size, maxBytes);
    const start = size - readLen;
    const buf = Buffer.alloc(readLen);
    fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, readLen, start);
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    const lineStarts = [];
    let pos = 0;
    for (const ln of lines) {
      lineStarts.push(pos);
      pos += Buffer.byteLength(ln, 'utf8') + 1;
    }
    let ref = nowMs;
    let chosen = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      const ln = lines[i].replace(/\r$/, '');
      if (!ln) continue;
      const m = LINE_RE.exec(ln);
      if (m) {
        let ts = nearestClockTs(+m[1], +m[2], +m[3], ref);
        if (ts > ref + 5000) ts -= DAY_MS;
        if (ts < nowMs - windowMs) break;
        ref = ts;
        chosen = i;
      } else if (chosen >= 0) {
        chosen = i;
      }
    }
    if (chosen < 0) return size;
    while (chosen < lines.length - 1) {
      const ln = lines[chosen].replace(/\r$/, '');
      if (!ln || LINE_RE.test(ln)) break;
      chosen++;
    }
    if (chosen > 0 && start > 0 && !LINE_RE.test(lines[chosen])) chosen++;
    const off = start + lineStarts[Math.min(chosen, lines.length - 1)];
    return Math.min(Math.max(0, off), size);
  } catch {
    return 0;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 应用日志 tail（支持轮转/截断/断点续读）
// ---------------------------------------------------------------------------
class FileTail {
  constructor(filePath, src, ctx) {
    this.path = filePath;
    this.src = src;
    this.ctx = ctx;
    this.fd = null;
    this.ino = null;
    this.offset = 0;
    this.pending = '';
    this.decoder = new StringDecoder('utf8');
    this.skipPartialLine = false;
    this.lastTs = 0;
    this.lastLevel = '';
    this.lastPollReadAt = 0;
  }
  close() {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        /* ignore */
      }
      this.fd = null;
      this.ino = null;
    }
  }
  getResumeState() {
    if (this.fd === null || this.skipPartialLine) return null;
    const complete = Math.max(0, this.offset - Buffer.byteLength(this.pending, 'utf8'));
    return { ino: this.ino, offset: complete };
  }
  openFor(st, midRun) {
    const rotated = midRun && this.ino !== null && st.ino !== this.ino;
    this.close();
    this.fd = fs.openSync(this.path, 'r');
    this.ino = st.ino;
    this.decoder = new StringDecoder('utf8');
    this.pending = '';
    this.skipPartialLine = false;
    const saved = this.ctx.state.pollOffsets[this.path];
    if (!rotated && saved && saved.ino === st.ino && Number.isFinite(saved.offset) && saved.offset <= st.size) {
      this.offset = Math.max(0, saved.offset);
    } else if (rotated) {
      this.offset = 0; // 新轮转文件，从头读
    } else {
      const windowMs = this.ctx.cfg.backfillWindowMin * 60 * 1000;
      this.offset = findRecentStartOffset(this.path, Date.now(), windowMs, this.ctx.cfg.backfillBytes);
    }
  }
  poll() {
    let st;
    try {
      st = fs.statSync(this.path);
      if (!st.isFile()) return;
    } catch {
      return; // 文件暂不存在
    }
    if (this.fd === null || this.ino !== st.ino || st.size < this.offset) {
      try {
        this.openFor(st, this.fd !== null);
      } catch {
        return;
      }
    }
    if (st.size <= this.offset) return;
    const maxChunk = 4 * 1024 * 1024;
    const want = Math.min(st.size - this.offset, maxChunk);
    const buf = Buffer.allocUnsafe(want);
    let n = 0;
    try {
      n = fs.readSync(this.fd, buf, 0, want, this.offset);
    } catch {
      this.close();
      return;
    }
    if (n <= 0) return;
    this.offset += n;
    this.lastPollReadAt = Date.now();
    this.pending += this.decoder.write(buf.subarray(0, n));
    if (this.pending.length > 1024 * 1024) {
      // 极端情况：单行超长，直接截断上游内容避免内存膨胀
      this.pending = this.pending.slice(-512 * 1024);
    }
    if (this.skipPartialLine) {
      const idx = this.pending.indexOf('\n');
      if (idx < 0) {
        this.pending = '';
        return;
      }
      this.pending = this.pending.slice(idx + 1);
      this.skipPartialLine = false;
    }
    let idx;
    while ((idx = this.pending.indexOf('\n')) >= 0) {
      let line = this.pending.slice(0, idx);
      this.pending = this.pending.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) continue;
      this.handleLine(line);
    }
  }
  handleLine(line) {
    const readAt = this.lastPollReadAt || Date.now();
    const m = LINE_RE.exec(line);
    if (!m) {
      // [MESSAGE] 的长回复/multiline 正文会以无时间戳续行出现，严禁落盘
      if (this.lastLevel === 'MESSAGE') return;
      const msg = clip(redact(line), 500);
      if (!msg.trim()) return;
      if (/\[MESSAGE\]/.test(msg)) return;
      this.ctx.emit({
        kind: 'cont',
        src: this.src,
        ts: this.lastTs || readAt,
        level: this.lastLevel || '',
        msg,
      });
      return;
    }
    const ts = nearestClockTs(+m[1], +m[2], +m[3], readAt);
    const level = m[4];
    const rest = m[5] || '';
    this.lastTs = ts;
    this.lastLevel = level;
    let chat = '';
    let body = rest;
    const cm = /^\[([^\]]{1,100})\]\s*(.*)$/.exec(body);
    if (cm && !cm[1].includes('|') && !cm[1].startsWith('记忆线程') && !cm[1].startsWith('巡检') && !cm[1].startsWith('深夜巡检')) {
      chat = cm[1];
      body = cm[2];
    }
    const emit = (ev) => this.ctx.emit({ ts, src: this.src, ...ev });

    if (level === 'MESSAGE') {
      const outM = /猫猫回复\s*\(([^)]+)\)/.exec(body);
      if (outM) {
        emit({ kind: 'msg', dir: 'out', chat, backend: clip(outM[1], 30), chars: body.length });
      } else if (/^猫猫回复/.test(body)) {
        emit({ kind: 'msg', dir: 'out', chat, backend: 'unknown', chars: body.length });
      } else {
        const sm = /^([^:：]{1,60})[:：]/.exec(body);
        emit({
          kind: 'msg',
          dir: 'in',
          chat,
          sender: clip(redact(sm ? sm[1].trim() : ''), 40),
          chars: body.length,
        });
      }
      return;
    }

    if (level === 'DECISION') {
      const dm = /\|\s*(\d+)\s*ms\]/.exec(body);
      emit({
        kind: 'decision',
        chat,
        ms: dm ? Number(dm[1]) : null,
        msg: clip(redact(rest), 420),
      });
      return;
    }

    if (level === 'INFO') {
      if (!INFO_KEEP_RE.test(rest)) return;
      const wm = /^\[记忆 Wiki:[^\]]+\]/.exec(body);
      let msg;
      if (wm) msg = `${chat ? `[${chat}] ` : ''}${wm[0]} (content omitted, chars=${rest.length})`;
      else msg = clip(redact(rest), 320);
      emit({ kind: 'info', chat, msg });
      return;
    }

    if (level === 'COMPACTION') {
      emit({ kind: 'compaction', chat, msg: clip(redact(rest), 240) });
      return;
    }

    if (level === 'WARN' || level === 'ERROR') {
      emit({ kind: level === 'WARN' ? 'warn' : 'error', chat, msg: clip(redact(rest), 800) });
      return;
    }

    if (INFO_KEEP_RE.test(rest)) {
      emit({ kind: 'log', level, chat, msg: clip(redact(rest), 300) });
    }
  }
}

    const INFO_KEEP_RE = /(记忆|Wiki|向量|embedding|Embedding|Dreaming|梦境|巩固|巡检|槽位|预热|重启|启动|就绪|停止|快反|降级|失败|超时|归档|索引|迁移|备份|恢复|替班|登录|鉴权|额度|轮询|错误|异常|WARN|ERROR|热重载|配置|退出信号|优雅关闭|监听流|已连接|暂停)/;

// ---------------------------------------------------------------------------
// 采集上下文
// ---------------------------------------------------------------------------
function createContext(cfg) {
  const writer = new DayWriter(cfg.outDir, cfg.retentionDays);
  const ctx = {
    cfg,
    writer,
    state: loadState(cfg.outDir),
    tails: [],
    metricSigs: new Map(),
    probeClients: new Map(),
    probeModule: null,
    sampleCounter: 0,
    stateDirty: false,
    lastStateSaveAt: 0,
    lastErrorSigs: new Map(),
    emit(ev) {
      try {
        writer.write(ev);
      } catch (e) {
        console.error('[memory-v2-trace] write failed:', e?.message || e);
      }
    },
    noteError(key, message) {
      const now = Date.now();
      const last = this.lastErrorSigs.get(key) || 0;
      if (now - last < 10 * 60 * 1000) return;
      this.lastErrorSigs.set(key, now);
      this.emit({ kind: 'collector_error', ts: now, key, msg: clip(redact(message), 400) });
    },
    persistState(force = false) {
      const now = Date.now();
      if (!force && now - this.lastStateSaveAt < 5000) return;
      const offsets = {};
      for (const t of this.tails) {
        const r = t.getResumeState();
        if (r) offsets[t.path] = r;
      }
      this.state.pollOffsets = { ...this.state.pollOffsets, ...offsets };
      saveState(cfg.outDir, this.state);
      this.lastStateSaveAt = now;
      this.stateDirty = false;
    },
  };
  // 应用日志 tail
  const outLog = path.join(cfg.logDir, 'gemini-wechat.out.log');
  const errLog = path.join(cfg.logDir, 'gemini-wechat.err.log');
  ctx.tails.push(new FileTail(outLog, 'out', ctx), new FileTail(errLog, 'err', ctx));
  return ctx;
}

function tailAll(ctx) {
  for (const t of ctx.tails) {
    try {
      t.poll();
      if (t.fd !== null) ctx.stateDirty = true;
    } catch (e) {
      ctx.noteError('tail:' + t.src, e?.message || String(e));
    }
  }
  ctx.persistState(false);
}

// ---------------------------------------------------------------------------
// Embedding 配置解析（复刻 src/config.ts + src/memoryEmbedding.ts 的解析规则）
// ---------------------------------------------------------------------------
function resolveEmbeddingConfig(appDir) {
  const settingsPath = path.join(appDir, 'settings.json');
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const memory = settings.memory || {};
  const fileVals = readEnvFile(path.join(appDir, 'data', '.env.secrets'));
  const env = process.env;
  const pick = (...keys) => {
    for (const k of keys) {
      const ev = (env[k] || '').trim();
      if (ev) return { value: ev, source: `env:${k}` };
      const fv = (fileVals[k] || '').trim();
      if (fv) return { value: fv, source: `file:${k}` };
    }
    return { value: '', source: 'none' };
  };
  const extDecision = pick('GEMINI_DECISION_API_KEY', 'GEMINI_API_KEY');
  const extAiStudio = pick('GEMINI_AISTUDIO_API_KEY', 'GEMINI_API_KEY');
  // ConfigManager.getEffectiveSecrets()
  const decisionApiKey = extDecision.value || String(settings.decision?.apiKey || '').trim() || '';
  const decisionSource = extDecision.value ? extDecision.source : settings.decision?.apiKey ? 'settings:decision.apiKey' : 'none';
  let aiStudioApiKey = extAiStudio.value || String(settings.aiStudio?.apiKey || '').trim() || String(settings.decision?.apiKey || '').trim() || '';
  let aiStudioSource = extAiStudio.value
    ? extAiStudio.source
    : settings.aiStudio?.apiKey
      ? 'settings:aiStudio.apiKey'
      : settings.decision?.apiKey
        ? 'settings:decision.apiKey'
        : 'none';
  // GeminiEmbeddingClient.getApiKey()
  let apiKey = aiStudioApiKey;
  let keySource = aiStudioSource;
  if (!apiKey) {
    apiKey = decisionApiKey;
    keySource = decisionSource;
  }
  if (!apiKey) {
    const g = (env.GEMINI_API_KEY || '').trim();
    if (g) {
      apiKey = g;
      keySource = 'env:GEMINI_API_KEY';
    }
  }
  const aiStudioProxy = String(settings.aiStudio?.proxyUrl || '').trim();
  const decisionProxy = String(settings.decision?.proxyUrl || '').trim();
  // 复刻线上当前逻辑（不判断 aiStudio.enabled）
  const proxyUrl = aiStudioProxy || decisionProxy || String(env.HTTPS_PROXY || env.HTTP_PROXY || '').trim();
  // 报告建议的逻辑，仅用于对照记录
  const suggestedProxy =
    (settings.aiStudio?.enabled !== false ? aiStudioProxy : '') ||
    decisionProxy ||
    String(env.HTTPS_PROXY || env.HTTP_PROXY || '').trim();
  const model = String(memory.embeddingModel || 'gemini-embedding-001').trim();
  let keySha8 = '';
  if (apiKey) keySha8 = crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 8);
  let proxyParts = null;
  try {
    const u = new URL(proxyUrl.includes('://') ? proxyUrl : `http://${proxyUrl}`);
    proxyParts = { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) };
  } catch {
    /* ignore */
  }
  return {
    model,
    dim: 768,
    apiKey,
    apiKeyPresent: apiKey.length > 0,
    keySource,
    keySha8,
    enabled: memory.embeddingEnabled !== false && apiKey.length > 0,
    embeddingEnabledSetting: memory.embeddingEnabled !== false,
    proxyUrl,
    suggestedProxy,
    proxyParts,
    aiStudioEnabled: settings.aiStudio?.enabled !== false,
    aiStudioProxy,
    decisionProxy,
    settingsMtimeMs: fs.statSync(settingsPath).mtimeMs,
    memory: {
      model,
      topK: memory.recallTopK ?? null,
      coreInjectCount: memory.coreInjectCount ?? null,
      maxEntriesPerChat: memory.maxEntriesPerChat ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// Embedding 主动探测（完全复刻 embedQuery / embedDocuments 的请求形态）
// ---------------------------------------------------------------------------
function initProbeModule(ctx) {
  if (ctx.probeModule) return ctx.probeModule;
  const req = createRequire(path.join(ctx.cfg.appDir, 'package.json'));
  const g = req('@google/genai');
  const u = req('undici');
  ctx.probeModule = { GoogleGenAI: g.GoogleGenAI, ProxyAgent: u.ProxyAgent, undiciFetch: u.fetch };
  return ctx.probeModule;
}

function getProbeClient(ctx, cfg) {
  const cacheKey = `${cfg.keySha8}|${cfg.proxyUrl}`;
  let entry = ctx.probeClients.get(cacheKey);
  if (entry) return entry.ai;
  const mod = initProbeModule(ctx);
  let dispatcher;
  if (cfg.proxyUrl) dispatcher = new mod.ProxyAgent(cfg.proxyUrl);
  const customFetch = dispatcher
    ? (input, init) => mod.undiciFetch(input, { ...(init || {}), dispatcher })
    : undefined;
  const ai = new mod.GoogleGenAI({
    apiKey: cfg.apiKey,
    ...(customFetch ? { httpOptions: { fetch: customFetch } } : {}),
  });
  ctx.probeClients.set(cacheKey, { ai, dispatcher });
  return ai;
}

function extractErrorCode(err) {
  if (!err) return null;
  const direct = err.status ?? err.code ?? err.statusCode;
  if (typeof direct === 'number') return direct;
  const text = String(err.message || err);
  const m = /"code"\s*:\s*(\d{3})/.exec(text);
  if (m) return Number(m[1]);
  if (/abort|timeout|timed out|TimeoutError/i.test(text) || err.name === 'AbortError' || err.name === 'TimeoutError') return 'timeout';
  return typeof direct === 'string' ? direct : null;
}

async function runProbe(ctx, mode) {
  const now = Date.now();
  let cfg;
  try {
    cfg = resolveEmbeddingConfig(ctx.cfg.appDir);
  } catch (e) {
    ctx.emit({ kind: 'probe', ts: now, mode, skipped: true, reason: 'settings-unreadable', errMsg: clip(redact(e?.message || e), 200) });
    return;
  }
  if (cfg.embeddingEnabledSetting === false || !cfg.apiKeyPresent) {
    ctx.emit({
      kind: 'probe',
      ts: now,
      mode,
      skipped: true,
      reason: cfg.embeddingEnabledSetting === false ? 'embedding-disabled-in-settings' : 'no-api-key',
      model: cfg.model,
      proxyUrl: cfg.proxyUrl,
    });
    return;
  }
  const timeoutMs = mode === 'query' ? ctx.cfg.queryTimeoutMs : ctx.cfg.batchTimeoutMs;
  const isQuery = mode === 'query';
  const queryText = '猫窝生产 embedding 延迟探针（只读测量，无用户数据）';
  const batchTexts = Array.from(
    { length: ctx.cfg.batchSize },
    (_, i) => `猫窝生产 embedding 批量补算探针 #${i + 1}：记忆条目向量化耗时测量，无用户数据。`,
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = performance.now();
  const base = {
    kind: 'probe',
    ts: now,
    mode,
    model: cfg.model,
    dim: cfg.dim,
    timeoutMs,
    batchSize: isQuery ? 1 : ctx.cfg.batchSize,
    embeddingEnabled: cfg.embeddingEnabledSetting,
    aiStudioEnabled: cfg.aiStudioEnabled,
    proxyUrl: cfg.proxyUrl,
    suggestedProxy: cfg.suggestedProxy,
    keySha8: cfg.keySha8,
    keySource: cfg.keySource,
  };
  try {
    const ai = getProbeClient(ctx, cfg);
    const resp = await ai.models.embedContent({
      model: cfg.model,
      contents: isQuery ? queryText : batchTexts,
      config: {
        taskType: isQuery ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
        outputDimensionality: cfg.dim,
        abortSignal: controller.signal,
      },
    });
    const ms = round2(performance.now() - t0);
    const embs = resp?.embeddings || [];
    const ev = {
      ...base,
      ok: true,
      ms,
      embeddingCount: embs.length,
      vecLen: embs[0]?.values?.length || 0,
      underGoLimit: ms < 2500,
      underBatchLimit: ms < 15000,
    };
    ctx.emit(ev);
    console.log(`[probe] ${mode} ok ms=${ms} count=${ev.embeddingCount} proxy=${cfg.proxyUrl || '(direct)'}`);
  } catch (err) {
    const ms = round2(performance.now() - t0);
    const timedOut = controller.signal.aborted;
    const ev = {
      ...base,
      ok: false,
      ms,
      timedOut,
      errCode: extractErrorCode(err),
      errMsg: clip(redact(String(err?.message || err)), 280),
    };
    ctx.emit(ev);
    console.log(`[probe] ${mode} FAIL ms=${ms} timedOut=${timedOut} code=${ev.errCode} msg=${clip(ev.errMsg, 140)}`);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 记忆目录 NFS 扫描 + 向量缓存 + 待审队列规模
// ---------------------------------------------------------------------------
function scanMemoryDir(appDir) {
  const root = path.join(appDir, 'data', 'memory');
  const t0 = process.hrtime.bigint();
  let files = 0,
    bytes = 0,
    maxMs = 0,
    people = 0,
    topics = 0,
    recent = 0,
    index = 0;
  const scopes = [path.join(root, 'global')];
  try {
    for (const d of fs.readdirSync(path.join(root, 'chats'), { withFileTypes: true })) {
      if (d.isDirectory()) scopes.push(path.join(root, 'chats', d.name));
    }
  } catch {
    /* ignore */
  }
  const readOne = (p) => {
    try {
      const s = process.hrtime.bigint();
      const b = fs.readFileSync(p);
      const e = Number(process.hrtime.bigint() - s) / 1e6;
      files++;
      bytes += b.length;
      if (e > maxMs) maxMs = e;
    } catch {
      /* ignore unreadable page */
    }
  };
  for (const scope of scopes) {
    for (const sub of ['people', 'topics']) {
      try {
        for (const e of fs.readdirSync(path.join(scope, sub), { withFileTypes: true })) {
          if (!e.isFile() || !e.name.endsWith('.md')) continue;
          readOne(path.join(scope, sub, e.name));
          if (sub === 'people') people++;
          else topics++;
        }
      } catch {
        /* ignore missing subdir */
      }
    }
    const rp = path.join(scope, 'recent.md');
    if (fs.existsSync(rp)) {
      readOne(rp);
      recent++;
    }
    const ip = path.join(scope, 'index.md');
    if (fs.existsSync(ip)) {
      readOne(ip);
      index++;
    }
  }
  const totalMs = Number(process.hrtime.bigint() - t0) / 1e6;
  let pendingCount = null;
  try {
    const pj = JSON.parse(fs.readFileSync(path.join(root, 'pending.json'), 'utf8'));
    if (Array.isArray(pj)) pendingCount = pj.length;
    else if (pj && typeof pj === 'object') pendingCount = Object.keys(pj).length;
  } catch {
    /* ignore */
  }
  return {
    memScanMs: round2(totalMs),
    memFiles: files,
    memBytes: bytes,
    memMaxFileMs: round2(maxMs),
    memPeople: people,
    memTopics: topics,
    memRecent: recent,
    memIndex: index,
    memScopes: scopes.length,
    pendingCount,
  };
}

function scanVectorCache(parseItems) {
  const base = '/tmp/gw-mem-idx';
  let best = null;
  try {
    for (const d of fs.readdirSync(base, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const p = path.join(base, d.name, 'vectors.v2.json');
      try {
        const st = fs.statSync(p);
        if (!best || st.mtimeMs > best.st.mtimeMs) best = { p, st };
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  if (!best) return { vecFound: false, vecBytes: 0, vecMtimeMs: null, vecItems: null };
  let items = null;
  if (parseItems) {
    try {
      const j = JSON.parse(fs.readFileSync(best.p, 'utf8'));
      items = j && j.items ? Object.keys(j.items).length : 0;
    } catch {
      /* ignore */
    }
  }
  return {
    vecFound: true,
    vecBytes: best.st.size,
    vecMtimeMs: Math.round(best.st.mtimeMs),
    vecItems: items,
  };
}

// ---------------------------------------------------------------------------
// 进程 / 系统采样
// ---------------------------------------------------------------------------
function readProcMem() {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    const kv = {};
    for (const line of raw.split('\n')) {
      const m = /^(\w+):\s+(\d+)\s+kB/.exec(line);
      if (m) kv[m[1]] = Number(m[2]);
    }
    const total = kv.MemTotal || 0;
    const avail = kv.MemAvailable ?? kv.MemFree ?? 0;
    return {
      memTotalKB: total,
      memAvailKB: avail,
      memUsedPct: total > 0 ? round2((1 - avail / total) * 100) : null,
      swapTotalKB: kv.SwapTotal || 0,
      swapUsedKB: Math.max(0, (kv.SwapTotal || 0) - (kv.SwapFree || 0)),
    };
  } catch {
    return {
      memTotalKB: Math.round(os.totalmem() / 1024),
      memAvailKB: Math.round(os.freemem() / 1024),
      memUsedPct: null,
      swapTotalKB: 0,
      swapUsedKB: 0,
    };
  }
}

function parseEtimeSeconds(s) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(s || '').trim());
  if (!m) return null;
  return (+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+m[3]) * 60 + +m[4];
}

function scanProcesses() {
  const out = {
    agyCount: null,
    agyRssKB: null,
    agyCpuPct: null,
    appPid: null,
    appRssKB: null,
    appCpuPct: null,
    appEtimeSec: null,
    procTotal: null,
    nodeMainCount: null,
  };
  try {
    const raw = execFileSync('ps', ['-eo', 'pid,rss,pcpu,etime,args'], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
    });
    let agy = 0,
      agyRss = 0,
      agyCpu = 0,
      total = 0,
      nodeMain = 0;
    for (const line of raw.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!m) continue;
      total++;
      const pid = Number(m[1]);
      const rss = Number(m[2]);
      const cpu = Number(m[3]) || 0;
      const etime = m[4];
      const args = m[5];
      if (/(^|\/)agy\.real(\s|$)/.test(args)) {
        agy++;
        agyRss += rss;
        agyCpu += cpu;
      }
      if (/dist\/index\.js/.test(args) && !/memory-v2-trace/.test(args)) {
        nodeMain++;
        if (out.appPid === null) {
          out.appPid = pid;
          out.appRssKB = rss;
          out.appCpuPct = round2(cpu);
          out.appEtimeSec = parseEtimeSeconds(etime);
        }
      }
    }
    out.agyCount = agy;
    out.agyRssKB = agyRss;
    out.agyCpuPct = round2(agyCpu);
    out.procTotal = total;
    out.nodeMainCount = nodeMain;
  } catch {
    /* ps unavailable (e.g. Windows local test) */
  }
  return out;
}

function tcpPing(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let done = false;
    const sock = net.connect({ host, port });
    const fin = (ok) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve({ ok, ms: round2(performance.now() - t0) });
    };
    sock.setTimeout(timeoutMs, () => fin(false));
    sock.once('connect', () => fin(true));
    sock.once('error', () => fin(false));
  });
}

async function collectSample(ctx) {
  const ts = Date.now();
  ctx.sampleCounter++;
  let load1 = null,
    load5 = null,
    load15 = null,
    cpuCount = null;
  try {
    const la = fs.readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/);
    load1 = Number(la[0]);
    load5 = Number(la[1]);
    load15 = Number(la[2]);
    cpuCount = os.cpus().length;
  } catch {
    try {
      const la = os.loadavg();
      load1 = round2(la[0]);
      load5 = round2(la[1]);
      load15 = round2(la[2]);
      cpuCount = os.cpus().length;
    } catch {
      /* ignore */
    }
  }
  const ev = {
    kind: 'sample',
    ts,
    load1,
    load5,
    load15,
    cpuCount,
    ...readProcMem(),
    ...scanProcesses(),
    ...scanMemoryDir(ctx.cfg.appDir),
    ...scanVectorCache(ctx.sampleCounter % 5 === 1),
  };
  // 代理端口 TCP 连通性（按当前嵌入配置解析）
  try {
    const cfg = resolveEmbeddingConfig(ctx.cfg.appDir);
    ev.proxyUrl = cfg.proxyUrl;
    if (cfg.proxyParts) {
      const p = await tcpPing(cfg.proxyParts.host, cfg.proxyParts.port, 1000);
      ev.proxyTcpOk = p.ok;
      ev.proxyTcpMs = p.ms;
    }
  } catch {
    /* ignore */
  }
  ctx.emit(ev);
  ctx.writer.flushAll();
}

// ---------------------------------------------------------------------------
// 指标桶快照（仅追加发生变化的 5 分钟桶；分析端按 ts 去重保留最新）
// ---------------------------------------------------------------------------
function collectMetrics(ctx) {
  const p = path.join(ctx.cfg.appDir, 'data', 'metrics-timeseries.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    ctx.noteError('metrics-read', e?.message || String(e));
    return;
  }
  const buckets = Array.isArray(raw?.buckets) ? raw.buckets : [];
  const seen = new Set();
  for (const b of buckets) {
    if (!b || !Number.isFinite(b.ts)) continue;
    seen.add(b.ts);
    const sig = JSON.stringify(b);
    if (ctx.metricSigs.get(b.ts) !== sig) {
      ctx.metricSigs.set(b.ts, sig);
      ctx.emit({ kind: 'metrics', ts: b.ts, bucket: b });
    }
  }
  for (const k of [...ctx.metricSigs.keys()]) {
    if (!seen.has(k)) ctx.metricSigs.delete(k);
  }
}

// ---------------------------------------------------------------------------
// Meta 事件
// ---------------------------------------------------------------------------
function hashFile(p) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 12);
  } catch {
    return null;
  }
}

function buildMetaEvent(ctx, mode) {
  let cfg = null;
  let cfgErr = null;
  try {
    cfg = resolveEmbeddingConfig(ctx.cfg.appDir);
  } catch (e) {
    cfgErr = e?.message || String(e);
  }
  const codeHashes = {};
  for (const f of ['memoryEmbedding.js', 'memoryStore.js', 'chatWorker.js', 'memoryWorker.js']) {
    codeHashes[f] = hashFile(path.join(ctx.cfg.appDir, 'dist', f));
  }
  return {
    kind: 'meta',
    ts: Date.now(),
    version: VERSION,
    mode,
    host: os.hostname(),
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    appDir: ctx.cfg.appDir,
    outDir: ctx.cfg.outDir,
    embedding: cfg
      ? {
          model: cfg.model,
          dim: cfg.dim,
          enabled: cfg.enabled,
          embeddingEnabledSetting: cfg.embeddingEnabledSetting,
          apiKeyPresent: cfg.apiKeyPresent,
          keySource: cfg.keySource,
          keySha8: cfg.keySha8,
          proxyUrl: cfg.proxyUrl,
          suggestedProxy: cfg.suggestedProxy,
          aiStudioEnabled: cfg.aiStudioEnabled,
          aiStudioProxy: cfg.aiStudioProxy,
          decisionProxy: cfg.decisionProxy,
          settingsMtimeMs: cfg.settingsMtimeMs,
          memory: cfg.memory,
        }
      : { error: cfgErr },
    intervals: {
      sampleMs: ctx.cfg.sampleIntervalMs,
      probeMs: ctx.cfg.probeIntervalMs,
      batchMs: ctx.cfg.batchIntervalMs,
      metricsMs: ctx.cfg.metricsIntervalMs,
      logPollMs: ctx.cfg.logPollMs,
      queryTimeoutMs: ctx.cfg.queryTimeoutMs,
      batchTimeoutMs: ctx.cfg.batchTimeoutMs,
      batchSize: ctx.cfg.batchSize,
    },
    codeHashes,
    activeProbe: !ctx.cfg.noProbe,
    activeBatch: !ctx.cfg.noProbe && !ctx.cfg.noBatch,
  };
}

// ---------------------------------------------------------------------------
// 后台控制命令
// ---------------------------------------------------------------------------
const PID_FILE = 'tracker.pid';

function readPid(outDir) {
  try {
    const n = Number.parseInt(fs.readFileSync(path.join(outDir, PID_FILE), 'utf8').trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}
function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}
function looksLikeTracker(pid) {
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return cmd.includes('memory-v2-trace');
  } catch {
    return true; // 非 Linux 或无 /proc：退化处理
  }
}
function cleanupPid(outDir) {
  try {
    const p = path.join(outDir, PID_FILE);
    if (readPid(outDir) === process.pid) fs.unlinkSync(p);
  } catch {
    /* ignore */
  }
}

function printStatus(outDir) {
  const pid = readPid(outDir);
  const running = Boolean(pid && isAlive(pid) && looksLikeTracker(pid));
  console.log(`tracker: ${running ? `RUNNING pid=${pid}` : 'STOPPED'}  outDir=${outDir}`);
  if (!running) return 1;
  // 最新 trace 文件尾部摘要
  let files = [];
  try {
    files = fs
      .readdirSync(outDir)
      .filter((f) => /^trace-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort();
  } catch {
    /* ignore */
  }
  if (files.length === 0) {
    console.log('（尚未产生 trace 数据）');
    return 0;
  }
  const latest = files[files.length - 1];
  const full = path.join(outDir, latest);
  let buf;
  try {
    const st = fs.statSync(full);
    const len = Math.min(st.size, 256 * 1024);
    const b = Buffer.alloc(len);
    const fd = fs.openSync(full, 'r');
    fs.readSync(fd, b, 0, len, st.size - len);
    fs.closeSync(fd);
    buf = b;
  } catch {
    return 0;
  }
  const lines = buf.toString('utf8').split('\n');
  let lastSample = null,
    lastQuery = null,
    lastBatch = null,
    lastMetricsTs = 0,
    lastError = null,
    lastMeta = null,
    count = 0;
  for (const line of lines) {
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    count++;
    if (ev.kind === 'sample') lastSample = ev;
    else if (ev.kind === 'probe' && ev.mode === 'query') lastQuery = ev;
    else if (ev.kind === 'probe' && ev.mode === 'batch') lastBatch = ev;
    else if (ev.kind === 'metrics' && ev.ts > lastMetricsTs) lastMetricsTs = ev.ts;
    else if (ev.kind === 'collector_error') lastError = ev;
    else if (ev.kind === 'meta') lastMeta = ev;
  }
  const brief = (x) => {
    if (!x) return null;
    const { msg, ...rest } = x;
    return rest;
  };
  console.log(`file=${latest} events(尾段)=${count}`);
  if (lastMeta) console.log('meta:', JSON.stringify({ ts: lastMeta.ts, version: lastMeta.version, embedding: lastMeta.embedding?.model, embeddingEnabled: lastMeta.embedding?.enabled, proxyUrl: lastMeta.embedding?.proxyUrl, keySource: lastMeta.embedding?.keySource }));
  if (lastSample) console.log('lastSample:', JSON.stringify(brief(lastSample)));
  if (lastQuery) console.log('lastQueryProbe:', JSON.stringify(brief(lastQuery)));
  if (lastBatch) console.log('lastBatchProbe:', JSON.stringify(brief(lastBatch)));
  if (lastMetricsTs) console.log('lastMetricsBucket:', new Date(lastMetricsTs).toISOString());
  if (lastError) console.log('lastCollectorError:', JSON.stringify({ ts: lastError.ts, key: lastError.key, msg: lastError.msg }));
  return 0;
}

async function startDaemon(cfg) {
  fs.mkdirSync(cfg.outDir, { recursive: true });
  const existing = readPid(cfg.outDir);
  if (existing && isAlive(existing) && looksLikeTracker(existing)) {
    console.log(`tracker 已在运行 pid=${existing}`);
    return 0;
  }
  const daemonLog = path.join(cfg.outDir, 'daemon.log');
  const fd = fs.openSync(daemonLog, 'a', 0o600);
  const child = spawn(process.execPath, [SELF_PATH, ...childArgsFromConfig(cfg)], {
    detached: true,
    stdio: ['ignore', fd, fd],
    cwd: cfg.outDir,
    env: process.env,
  });
  child.unref();
  fs.closeSync(fd);
  // 等待子进程写出 pid 文件
  const deadline = Date.now() + 8000;
  let pid = null;
  while (Date.now() < deadline) {
    await sleep(200);
    pid = readPid(cfg.outDir);
    if (pid && isAlive(pid)) break;
  }
  if (pid && isAlive(pid)) {
    console.log(`tracker 已启动 pid=${pid} outDir=${cfg.outDir}`);
    return 0;
  }
  console.log(`tracker 启动异常：未检测到存活进程，请检查 ${daemonLog}`);
  return 1;
}

async function stopDaemon(cfg) {
  const pid = readPid(cfg.outDir);
  if (!pid || !isAlive(pid)) {
    try {
      fs.unlinkSync(path.join(cfg.outDir, PID_FILE));
    } catch {
      /* ignore */
    }
    console.log('tracker 未运行');
    return 0;
  }
  if (!looksLikeTracker(pid)) {
    console.log(`pid ${pid} 不是本跟踪器进程，拒绝终止`);
    return 1;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    /* ignore */
  }
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && isAlive(pid)) await sleep(200);
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
  }
  try {
    fs.unlinkSync(path.join(cfg.outDir, PID_FILE));
  } catch {
    /* ignore */
  }
  console.log(`tracker 已停止 pid=${pid}`);
  return 0;
}

// ---------------------------------------------------------------------------
// 主循环
// ---------------------------------------------------------------------------
function loopEvery(ms, fn, onErr) {
  let stopped = false;
  let timer = null;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      try {
        await fn();
      } catch (e) {
        if (onErr) onErr(e);
      }
      schedule();
    }, ms);
  };
  schedule();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

async function runDaemon(ctx, once) {
  const cfg = ctx.cfg;
  fs.mkdirSync(cfg.outDir, { recursive: true });
  if (!once) {
    try {
      fs.writeFileSync(path.join(cfg.outDir, PID_FILE), String(process.pid), { encoding: 'utf8', mode: 0o600 });
    } catch (e) {
      console.error('[memory-v2-trace] 写 pid 文件失败:', e?.message || e);
    }
  }
  ctx.emit(buildMetaEvent(ctx, once ? 'once' : 'daemon'));
  ctx.writer.flushAll();

  let stopping = false;
  const stop = (sig) => {
    if (stopping) return;
    stopping = true;
    try {
      ctx.writer.flushAll();
      ctx.persistState(true);
    } catch {
      /* ignore */
    }
    if (!once) cleanupPid(cfg.outDir);
    console.log(`[memory-v2-trace] 收到 ${sig}，已刷新并退出`);
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  // 首轮采集
  await collectSample(ctx).catch((e) => ctx.noteError('sample', e?.message || String(e)));
  collectMetrics(ctx);
  tailAll(ctx);
  ctx.writer.flushAll();
  if (!cfg.noProbe) {
    await runProbe(ctx, 'query').catch((e) => ctx.noteError('probe-query', e?.message || String(e)));
    if (!cfg.noBatch) await runProbe(ctx, 'batch').catch((e) => ctx.noteError('probe-batch', e?.message || String(e)));
  }
  ctx.writer.flushAll();
  ctx.persistState(true);

  if (once) {
    console.log('[memory-v2-trace] once 采集完成');
    return;
  }

  const stops = [];
  stops.push(
    loopEvery(
      cfg.logPollMs,
      async () => {
        tailAll(ctx);
        ctx.writer.rotateAndPrune(Date.now());
        ctx.writer.flushAll();
      },
      (e) => ctx.noteError('tail-loop', e?.message || String(e)),
    ),
  );
  stops.push(
    loopEvery(
      cfg.sampleIntervalMs,
      async () => {
        await collectSample(ctx);
        ctx.persistState(true);
      },
      (e) => ctx.noteError('sample-loop', e?.message || String(e)),
    ),
  );
  stops.push(
    loopEvery(
      cfg.metricsIntervalMs,
      async () => {
        collectMetrics(ctx);
        ctx.writer.flushAll();
      },
      (e) => ctx.noteError('metrics-loop', e?.message || String(e)),
    ),
  );
  if (!cfg.noProbe) {
    stops.push(
      loopEvery(
        cfg.probeIntervalMs,
        async () => {
          await runProbe(ctx, 'query');
          ctx.writer.flushAll();
        },
        (e) => ctx.noteError('probe-loop', e?.message || String(e)),
      ),
    );
    if (!cfg.noBatch) {
      stops.push(
        loopEvery(
          cfg.batchIntervalMs,
          async () => {
            await runProbe(ctx, 'batch');
            ctx.writer.flushAll();
          },
          (e) => ctx.noteError('batch-loop', e?.message || String(e)),
        ),
      );
    }
  }
  console.log(
    `[memory-v2-trace] 后台循环已就绪 pid=${process.pid} appDir=${cfg.appDir} outDir=${cfg.outDir} sample=${cfg.sampleIntervalMs}ms probe=${cfg.probeIntervalMs}ms batch=${cfg.batchIntervalMs}ms metrics=${cfg.metricsIntervalMs}ms`,
  );
  // 常驻
  await new Promise(() => {});
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------
const HELP = `memory-v2-trace.mjs v${VERSION} — 记忆 V2 回复变慢生产只读跟踪器

命令：
  start            后台常驻启动（setsid/detached，日志写 out-dir/daemon.log）
  stop             停止后台进程
  status           查看运行状态与最近一次采集摘要
  once             采集一轮（元信息+采样+指标+近 30 分钟日志回填+一次探测）后退出
  run              前台常驻运行（通常由 start 拉起）

常用参数：
  --app-dir DIR                 gemini-wechat 项目目录（默认自动识别 $NAS/gemini-wechat）
  --out-dir DIR                 trace 输出目录（默认 $NAS/persist/memory-trace/data）
  --log-dir DIR                 应用日志目录（默认 /var/log）
  --sample-interval-ms N        系统/NFS 采样间隔（默认 60000）
  --probe-interval-ms N         单条 embedding 查询探测间隔（默认 300000）
  --batch-interval-ms N         8 条文档批量补算探测间隔（默认 1800000）
  --metrics-interval-ms N       metrics-timeseries.json 快照间隔（默认 300000）
  --query-timeout-ms N          query 探测超时（默认 8000）
  --batch-timeout-ms N          batch 探测超时（默认 16000）
  --batch-size N                batch 探测文本条数（默认 8，模拟 1~12 条缺失补算）
  --backfill-window-min N       首次启动仅回填最近 N 分钟日志（默认 30）
  --retention-days N            本地 trace 保留天数（默认 14）
  --no-probe                    关闭 embedding 主动探测（仅采样/日志）
  --no-batch                    仅做单条 query 探测
  --help

输出（out-dir 内）：
  trace-YYYY-MM-DD.jsonl(.gz)   每日事件流：meta / sample / probe / metrics / msg / decision / info / warn / error
  tracker-state.json            日志读取偏移（断点续读）
  tracker.pid / daemon.log      进程与启动日志
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  if (args.version) {
    console.log(VERSION);
    return 0;
  }
  const cmd = args._[0] || 'help';
  if (cmd === 'help') {
    console.log(HELP);
    return 0;
  }
  const cfg = resolveConfig(args);
  if (cmd === 'status') return printStatus(cfg.outDir);
  if (cmd === 'stop') return stopDaemon(cfg);
  if (cmd === 'start') return startDaemon(cfg);
  if (cmd === 'once' || cmd === 'run') {
    // 自链路检查
    if (!fs.existsSync(path.join(cfg.appDir, 'settings.json'))) {
      console.error(`未找到 ${cfg.appDir}/settings.json，请用 --app-dir 指定 gemini-wechat 目录`);
      return 2;
    }
    const ctx = createContext(cfg);
    await runDaemon(ctx, cmd === 'once');
    return 0;
  }
  console.error(`未知命令：${cmd}\n\n${HELP}`);
  return 2;
}

main()
  .then((code) => {
    if (typeof code === 'number') process.exitCode = code;
  })
  .catch((e) => {
    console.error('[memory-v2-trace] fatal:', e?.stack || e);
    process.exitCode = 1;
  });
