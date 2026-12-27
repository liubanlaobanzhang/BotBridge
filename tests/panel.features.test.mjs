import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuthManager } from '../dist/authManager.js';
import { ConfigManager } from '../dist/config.js';
import { BotLogger } from '../dist/logger.js';
import { METRICS_BUCKET_MS, MetricsStore } from '../dist/metricsStore.js';
import { createServer, sanitizeNextPath } from '../dist/server.js';
import {
  detectImageMimeFromMagic,
  extractStickerTokens,
  StickerStore,
} from '../dist/stickerStore.js';
import {
  buildLiveConnectEvent,
  buildWavFromPcm24kMono,
  decodeLiveWsFrameEvents,
  detectExplicitVoiceRequest,
  sanitizeTextForSpeech,
  shouldReplyWithVoice,
} from '../dist/voiceTtsClient.js';

function makeTempProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-panel-test-'));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'prompts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  fs.writeFileSync(path.join(root, 'prompts', 'persona.md'), 'test persona\n', 'utf-8');
  fs.writeFileSync(path.join(root, 'public', 'index.html'), '<html><body>SECRET_CONSOLE</body></html>', 'utf-8');
  fs.writeFileSync(path.join(root, 'public', 'app.js'), 'console.log("SECRET_APP_JS");', 'utf-8');
  fs.writeFileSync(path.join(root, 'public', 'login.html'), '<html><body>LOGIN_PAGE</body></html>', 'utf-8');
  fs.writeFileSync(path.join(root, 'public', 'login.js'), 'console.log("LOGIN_JS");', 'utf-8');
  fs.writeFileSync(path.join(root, 'public', 'theme-init.js'), '/* theme */', 'utf-8');
  fs.writeFileSync(
    path.join(root, 'settings.json'),
    JSON.stringify({
      wx: { binPath: 'wx', serverUrl: 'http://127.0.0.1:6175', account: '', cursorFile: 'data/wx-cursor.txt', reconnectDelayMs: 3000, sendWaitSeconds: 30 },
      agy: { binPath: 'agy', model: 'gemini-helium-low', effort: 'low', sandbox: true, sandboxDir: '.agy-sandbox', disableTerminal: true, disableSlashCommands: true, printTimeoutSeconds: 60, decisionTimeoutSeconds: 30 },
      persona: { systemPromptFile: 'prompts/persona.md' },
      watchChats: [],
      context: { maxTurnsBeforeCompact: 20, maxCharsBeforeCompact: 50000, maxCompactionsBeforeReset: 3, summaryLookbackHours: 6, historyRetentionHours: 48 },
      webUi: {
        host: '127.0.0.1',
        port: 0,
        auth: { enabled: true, bypassLocal: false, trustProxy: false, tokenTtlSeconds: 10800, requirePasskey2FA: true },
      },
      bot: { autoStart: false, maxLogEntries: 100 },
    }),
    'utf-8',
  );
  return root;
}

function makeFakeEngine() {
  return {
    on() {},
    off() {},
    getSnapshot() { return { running: false }; },
    recordSecurityAlert() {},
    getWorkbenchManager() { return { on() {}, off() {}, getSnapshot() { return {}; } }; },
    async refreshWxIdentityAndChats() {},
  };
}

test('sanitizeNextPath blocks open redirects and login loops', () => {
  assert.equal(sanitizeNextPath('/'), '/');
  assert.equal(sanitizeNextPath('/?tab=stats'), '/?tab=stats');
  assert.equal(sanitizeNextPath('//evil.com'), '/');
  assert.equal(sanitizeNextPath('https://evil.com/x'), '/');
  assert.equal(sanitizeNextPath('/\\evil.com'), '/');
  assert.equal(sanitizeNextPath('/login'), '/');
  assert.equal(sanitizeNextPath('/login?next=/'), '/');
  assert.equal(sanitizeNextPath('/login.html'), '/');
  assert.equal(sanitizeNextPath(''), '/');
  assert.equal(sanitizeNextPath(null), '/');
});

test('standalone /login intercepts unauthenticated access to / and /app.js', async () => {
  const root = makeTempProject();
  const config = new ConfigManager(root);
  const logger = new BotLogger(50);
  const auth = new AuthManager(root, config);
  auth.setPassword('StrongPass!234');
  const app = createServer(root, config, logger, {}, {}, {}, {}, auth, makeFakeEngine());

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 未登录访问 / -> 302 跳转 /login?next=%2F
    const resRoot = await fetch(`${base}/`, { redirect: 'manual' });
    assert.equal(resRoot.status, 302);
    assert.equal(resRoot.headers.get('location'), '/login?next=%2F');
    const rootBody = await resRoot.text();
    assert.ok(!rootBody.includes('SECRET_CONSOLE'));

    // 未登录访问 /app.js -> 401 且不泄漏脚本
    const resAppJs = await fetch(`${base}/app.js`, { redirect: 'manual' });
    assert.equal(resAppJs.status, 401);
    const appJsBody = await resAppJs.text();
    assert.ok(!appJsBody.includes('SECRET_APP_JS'));

    // 访问 /login -> 200 下发登录页并种下 bot_csrf Cookie
    const resLogin = await fetch(`${base}/login`, { redirect: 'manual' });
    assert.equal(resLogin.status, 200);
    const loginHtml = await resLogin.text();
    assert.ok(loginHtml.includes('LOGIN_PAGE'));
    const setCookie = resLogin.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('bot_csrf='));

    // 公开资源 /login.js 与 /theme-init.js 放行
    const resLoginJs = await fetch(`${base}/login.js`);
    assert.equal(resLoginJs.status, 200);
    const resTheme = await fetch(`${base}/theme-init.js`);
    assert.equal(resTheme.status, 200);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/system/restart validates target, confirm flag, and triggers restart callback', async () => {
  const root = makeTempProject();
  const settingsPath = path.join(root, 'settings.json');
  const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
  raw.webUi.auth.enabled = false;
  raw.webUi.auth.bypassLocal = true;
  fs.writeFileSync(settingsPath, JSON.stringify(raw), 'utf-8');

  const config = new ConfigManager(root);
  const logger = new BotLogger(50);
  const auth = new AuthManager(root, config);
  let restartCalls = 0;
  const app = createServer(root, config, logger, {}, {}, {}, {}, auth, makeFakeEngine(), undefined, {
    requestProcessRestart: () => { restartCalls += 1; },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const st = await fetch(`${base}/api/auth/status`);
    const stData = await st.json();
    const csrf = stData.csrfToken;
    const headers = {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrf,
      Cookie: `bot_csrf=${encodeURIComponent(csrf)}`,
    };

    const badTarget = await fetch(`${base}/api/system/restart`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target: 'shell', confirm: true }),
    });
    assert.equal(badTarget.status, 400);

    const noConfirm = await fetch(`${base}/api/system/restart`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target: 'bot' }),
    });
    assert.equal(noConfirm.status, 400);

    const okBot = await fetch(`${base}/api/system/restart`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target: 'bot', confirm: true }),
    });
    assert.equal(okBot.status, 200);
    const okData = await okBot.json();
    assert.equal(okData.restarting, true);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(restartCalls, 1);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MetricsStore aggregates 4h/1d/7d buckets accurately and prunes old entries', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-metrics-test-'));
  try {
    const store = new MetricsStore(root);
    const now = Math.floor(Date.now() / METRICS_BUCKET_MS) * METRICS_BUCKET_MS;
    // 写入当前桶与 9 天前过期桶
    store.recordReplyLatency('agy', 2000, now);
    store.recordReplyLatency('agy', 4000, now);
    store.recordReplyLatency('aistudio', 1500, now);
    store.recordEngineCall('agy', now);
    store.recordEngineCall('agy', now);
    store.recordEngineCall('aistudio', now);
    store.recordDecision(300, now);
    store.recordDecision(500, now);
    store.recordEngineCall('dsh', now - 9 * 24 * 60 * 60 * 1000);
    store.flush();

    const s4 = store.getTimeSeries('4h', now);
    assert.equal(s4.points.length, 48);
    assert.equal(s4.bucketMinutes, 5);
    assert.equal(s4.summary.replyCount, 3);
    assert.equal(s4.summary.avgReplySec, 2.5);
    assert.equal(s4.summary.agyAvgReplySec, 3);
    assert.equal(s4.summary.aiStudioAvgReplySec, 1.5);
    assert.equal(s4.summary.decisionAvgMs, 400);
    assert.equal(s4.summary.totalCalls, 5);
    assert.equal(s4.points[0].avgReplySec, null); // 空桶返回 null 而非 0

    const s1d = store.getTimeSeries('1d', now);
    assert.equal(s1d.points.length, 48);
    assert.equal(s1d.bucketMinutes, 30);

    const s7d = store.getTimeSeries('7d', now);
    assert.equal(s7d.points.length, 56);
    assert.equal(s7d.bucketMinutes, 180);
    assert.equal(s7d.summary.dshCalls, 0); // 9 天前数据已裁剪
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('extractStickerTokens filters unknown IDs, enforces maxCount, and handles sticker-only replies', () => {
  const valid = new Set(['cat_happy', 'cat_sleep']);
  const r1 = extractStickerTokens('好耶！[sticker:cat_happy] [sticker:fake_id] [sticker:cat_sleep]', valid, 1);
  assert.equal(r1.cleanedText, '好耶！');
  assert.deepEqual(r1.stickerIds, ['cat_happy']);

  const r2 = extractStickerTokens('[sticker:cat_sleep]', valid, 1);
  assert.equal(r2.cleanedText, '');
  assert.deepEqual(r2.stickerIds, ['cat_sleep']);

  const r3 = extractStickerTokens('晚安 [sticker:cat_happy] [sticker:cat_happy] [sticker:cat_sleep]', valid, 2);
  assert.equal(r3.cleanedText, '晚安');
  assert.deepEqual(r3.stickerIds, ['cat_happy', 'cat_sleep']);
});

test('StickerStore persists entries, updates metadata, and detects image magic bytes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-sticker-test-'));
  try {
    const store = new StickerStore(root);
    store.upsert({ id: 'stk1', source: 'uploaded', description: '开心摇摆', tags: ['开心'], mood: '开心' });
    assert.equal(store.getEnabledIds().has('stk1'), true);
    store.updateMeta('stk1', { enabled: false, description: '开心摇摆2' });
    assert.equal(store.getEnabledIds().has('stk1'), false);
    assert.equal(store.get('stk1')?.description, '开心摇摆2');
    store.incrementUsed('stk1');
    assert.equal(store.get('stk1')?.usedCount, 1);

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.deepEqual(detectImageMimeFromMagic(pngHeader), { mime: 'image/png', ext: '.png' });
    assert.equal(detectImageMimeFromMagic(Buffer.from('MZ\x90\x00')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('VoiceTtsClient helpers build valid WAV header and enforce strict trigger policy', () => {
  const pcm = Buffer.alloc(4800, 1);
  const wav = buildWavFromPcm24kMono(pcm);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(40), pcm.length);

  assert.equal(detectExplicitVoiceRequest('发条语音给我听听'), true);
  assert.equal(detectExplicitVoiceRequest('请用语音回复'), true);
  assert.equal(detectExplicitVoiceRequest('别发语音了打字吧'), false);
  assert.equal(detectExplicitVoiceRequest('今天天气不错'), false);

  const cfg = { enabled: true, maxChars: 20 };
  // 普通文字聊天绝不触发语音
  assert.equal(shouldReplyWithVoice([{ formattedText: '你好呀' }], '你好呀', cfg), false);
  // 入站语音触发
  assert.equal(shouldReplyWithVoice([{ mediaKind: 'voice', formattedText: '[语音]' }], '收到啦', cfg), true);
  // 显式请求触发
  assert.equal(shouldReplyWithVoice([{ formattedText: '发条语音给我' }], '好的喵', cfg), true);
  // 超长回退文字
  assert.equal(
    shouldReplyWithVoice([{ mediaKind: 'voice', formattedText: '[语音]' }], '这是一段非常非常非常非常非常非常非常长的话超过二十个字符', cfg),
    false,
  );
  // 单会话关闭覆盖全局开启
  assert.equal(shouldReplyWithVoice([{ mediaKind: 'voice', formattedText: '[语音]' }], '收到', cfg, false), false);
  // sanitizeTextForSpeech 剥离 Markdown 与 URL
  assert.equal(sanitizeTextForSpeech('**你好** https://example.com `ok`'), '你好 ok');
});

test('VoiceTtsClient Live WS helpers use `id` on connect and decode binary/Blob/batch frames', async () => {
  const evt = buildLiveConnectEvent('v1_abc123');
  assert.deepEqual(evt, { event_type: 'interaction.connect', id: 'v1_abc123' });
  assert.equal('interaction_id' in evt, false);

  const single = JSON.stringify({ event_type: 'interaction.connected' });
  assert.deepEqual(await decodeLiveWsFrameEvents(single), [{ event_type: 'interaction.connected' }]);

  const bytes = new TextEncoder().encode(single);
  assert.deepEqual(await decodeLiveWsFrameEvents(bytes.buffer), [{ event_type: 'interaction.connected' }]);
  assert.deepEqual(await decodeLiveWsFrameEvents(bytes), [{ event_type: 'interaction.connected' }]);
  assert.deepEqual(await decodeLiveWsFrameEvents(new Blob([single])), [{ event_type: 'interaction.connected' }]);

  const batch = JSON.stringify({
    events: [
      { event_type: 'output.audio.append', data: 'AQID' },
      { event_type: 'output.audio.stop' },
    ],
  });
  assert.deepEqual(await decodeLiveWsFrameEvents(new Blob([batch])), [
    { event_type: 'output.audio.append', data: 'AQID' },
    { event_type: 'output.audio.stop' },
  ]);

  assert.deepEqual(await decodeLiveWsFrameEvents('not-json'), []);
});
