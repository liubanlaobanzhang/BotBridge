import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distUrl = (file) => pathToFileURL(path.resolve('dist', file)).href;

const { ConfigManager } = await import(distUrl('config.js'));
const { AuthManager } = await import(distUrl('authManager.js'));
const { createServer } = await import(distUrl('server.js'));
const { BotLogger } = await import(distUrl('logger.js'));
const {
  computeChatSandboxHash,
  extractIncomingSecretUpdates,
  mergeClientSettingsUpdate,
  redactSettingsForClient,
  validateLoopbackHttpUrl,
} = await import(distUrl('securityUtils.js'));
const {
  UsageMonitorClient,
  buildBotOnlyMonitorEnv,
  buildConversationChatMap,
  buildSandboxExtraScanDirs,
  normalizeCliUsageReportPayload,
  normalizeStandaloneTelemetryPayload,
} = await import(distUrl('usageMonitorClient.js'));
const { StateStore } = await import(distUrl('stateStore.js'));
const { MetricsStore } = await import(distUrl('metricsStore.js'));

function makeTempProject(umOverrides = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-um-test-'));
  const rootDir = path.join(base, 'project');
  fs.mkdirSync(path.join(rootDir, 'prompts'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'public'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'prompts', 'persona.md'), 'test persona\n', 'utf-8');
  fs.writeFileSync(path.join(rootDir, 'prompts', 'persona-dsh.md'), 'test dsh\n', 'utf-8');

  const settings = {
    wx: {
      binPath: 'wx',
      serverUrl: 'http://127.0.0.1:6175',
      account: '',
      cursorFile: 'data/wx-cursor.txt',
      reconnectDelayMs: 3000,
      sendWaitSeconds: 30,
      autoStartDaemon: false,
    },
    agy: {
      binPath: process.execPath,
      model: 'gemini-helium-low',
      effort: 'low',
      sandbox: true,
      sandboxDir: '.agy-sandbox',
      disableTerminal: true,
      disableSlashCommands: true,
      printTimeoutSeconds: 15,
      decisionTimeoutSeconds: 10,
      hotMount: true,
      useSharedServer: false,
      isolateProcess: false,
      enforceStrictToolAllowlist: false,
    },
    persona: {
      systemPromptFile: 'prompts/persona.md',
      dshSystemPromptFile: 'prompts/persona-dsh.md',
    },
    watchChats: [
      { chatId: '12345@chatroom', name: '测试猫猫群', type: 'group', enabled: true },
      { chatId: 'wxid_alice', name: 'Alice', type: 'direct', enabled: true },
    ],
    context: {
      maxTurnsBeforeCompact: 10,
      maxCharsBeforeCompact: 10000,
      maxCompactionsBeforeReset: 2,
      summaryLookbackHours: 6,
      historyRetentionHours: 24,
    },
    usageMonitor: {
      enabled: true,
      mode: 'auto',
      standaloneUrl: 'http://127.0.0.1:8787',
      standaloneToken: 'SECRET_UM_TOKEN_123456',
      pluginDir: path.join(base, 'plugin'),
      timeoutMs: 8000,
      cacheTtlSeconds: 30,
      autoIncludeSandboxRoots: true,
      ...umOverrides,
    },
    webUi: {
      host: '127.0.0.1',
      port: 3721,
      auth: {
        enabled: true,
        bypassLocal: false,
        trustProxy: false,
        tokenTtlSeconds: 3600,
        requirePasskey2FA: false,
        allowedHosts: ['127.0.0.1', 'localhost'],
      },
    },
    bot: {
      autoStart: false,
      maxLogEntries: 100,
    },
  };

  fs.writeFileSync(path.join(rootDir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf-8');
  return { base, rootDir, settings };
}

test('1. validateLoopbackHttpUrl 仅放行回环 HTTP/HTTPS 地址并拦截 SSRF', () => {
  assert.equal(validateLoopbackHttpUrl('http://127.0.0.1:8787/').ok, true);
  assert.equal(validateLoopbackHttpUrl('http://127.0.0.1:8787/').normalizedUrl, 'http://127.0.0.1:8787');
  assert.equal(validateLoopbackHttpUrl('http://localhost:8787').ok, true);
  assert.equal(validateLoopbackHttpUrl('http://[::1]:8787').ok, true);
  assert.equal(validateLoopbackHttpUrl('https://127.0.0.2:9000').ok, true);

  assert.equal(validateLoopbackHttpUrl('http://192.168.1.10:8787').ok, false);
  assert.equal(validateLoopbackHttpUrl('https://example.com:8787').ok, false);
  assert.equal(validateLoopbackHttpUrl('file:///etc/passwd').ok, false);
  assert.equal(validateLoopbackHttpUrl('http://user:pass@127.0.0.1:8787').ok, false);
  assert.equal(validateLoopbackHttpUrl('').ok, false);
});

test('2. usageMonitor 设置脱敏、pluginDir 只读锁定、非回环 URL 拒绝与密钥提取', () => {
  const { base, rootDir, settings } = makeTempProject();
  try {
    const redacted = redactSettingsForClient(settings, rootDir);
    assert.equal(redacted.usageMonitor.standaloneToken, '');
    assert.equal(redacted.usageMonitor.standaloneTokenConfigured, true);

    assert.throws(
      () =>
        mergeClientSettingsUpdate(settings, {
          usageMonitor: { pluginDir: '/tmp/evil-plugin' },
        }),
      /只读路径/,
    );

    assert.throws(
      () =>
        mergeClientSettingsUpdate(settings, {
          usageMonitor: { standaloneUrl: 'http://10.0.0.5:8787' },
        }),
      /usageMonitor\.standaloneUrl/,
    );

    const merged = mergeClientSettingsUpdate(settings, {
      usageMonitor: {
        enabled: true,
        mode: 'cli',
        standaloneUrl: 'http://localhost:9999/',
        standaloneToken: '',
        timeoutMs: 15000,
        cacheTtlSeconds: 20,
        autoIncludeSandboxRoots: false,
      },
    });
    assert.equal(merged.usageMonitor.mode, 'cli');
    assert.equal(merged.usageMonitor.standaloneUrl, 'http://localhost:9999');
    assert.equal(merged.usageMonitor.standaloneToken, 'SECRET_UM_TOKEN_123456');
    assert.equal(merged.usageMonitor.pluginDir, settings.usageMonitor.pluginDir);
    assert.equal(merged.usageMonitor.autoIncludeSandboxRoots, false);
    assert.equal(merged.usageMonitor.botOnly, true);

    const botOff = mergeClientSettingsUpdate(settings, {
      usageMonitor: { botOnly: false },
    });
    assert.equal(botOff.usageMonitor.botOnly, false);

    const extracted = extractIncomingSecretUpdates({
      usageMonitor: { standaloneToken: 'NEW_SECRET_TOKEN_999' },
    });
    assert.equal(extracted.usageMonitorToken, 'NEW_SECRET_TOKEN_999');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('3. Standalone 与 CLI 遥测载荷标准化及微信会话名/沙箱 Hash 归因映射', () => {
  const rootDir = '/srv/gemini-wechat';
  const aliceWsHash = computeChatSandboxHash('wxid_alice', rootDir);
  const chatMap = buildConversationChatMap(
    [
      {
        chatId: '12345@chatroom',
        chatName: '测试猫猫群',
        type: 'group',
        backend: 'agy',
        conversationId: 'aaaa1111-2222-3333-4444-555566667777',
        dshSessionId: null,
        aiStudioInteractionId: null,
        initialized: true,
        turnCount: 3,
        charCount: 100,
        lastInputTokens: 500,
        compactionCount: 0,
        totalReplies: 3,
        lastReplyAt: Date.now(),
        lastSummary: null,
        lastSummaryAt: null,
        activeUntil: null,
        chimeInCount: 0,
        busy: false,
      },
    ],
    [
      { chatId: '12345@chatroom', name: '测试猫猫群', type: 'group', enabled: true },
      { chatId: 'wxid_alice', name: 'Alice', type: 'direct', enabled: true },
    ],
    rootDir,
    {
      activeGrants: [],
      recentRuns: [
        {
          runId: 'run-1',
          chatId: 'wxid_alice',
          chatName: 'Alice',
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          allowNetwork: false,
          conversationId: 'bbbb1111-2222-3333-4444-555566667777',
          status: 'completed',
          startedAt: Date.now(),
          promptPreview: 'test',
          deliverables: [],
          stepCount: 2,
          thinkingCount: 1,
          commandCount: 1,
        },
      ],
    },
  );

  const cliReport = normalizeCliUsageReportPayload(
    {
      hasData: true,
      windows: {
        selected: {
          calls: 10,
          sessions: 2,
          inputTokens: 20000,
          cacheReadTokens: 80000,
          outputTokens: 5000,
          thinkingTokens: 2000,
          responseTokens: 3000,
          totalTokens: 105000,
          cacheHitPct: 80.0,
          costUsd: 0.42,
          savedCostUsd: 0.18,
          unpricedCalls: 0,
        },
      },
      daily14: [{ date: '2026-12-29', calls: 4, totalTokens: 40000, costUsd: 0.15 }],
      models: [
        {
          label: 'Gemini Helium',
          shortName: 'Helium',
          calls: 8,
          inputTokens: 16000,
          cacheReadTokens: 64000,
          outputTokens: 4000,
          thinkingTokens: 1500,
          responseTokens: 2500,
          totalTokens: 84000,
          avgTps: 120.0,
          avgTtftSec: 0.8,
          costUsd: 0.3,
        },
        {
          label: 'Gemini Neon',
          shortName: 'Neon',
          calls: 2,
          inputTokens: 4000,
          cacheReadTokens: 16000,
          outputTokens: 1000,
          thinkingTokens: 500,
          responseTokens: 500,
          totalTokens: 21000,
          avgTps: 70.0,
          avgTtftSec: 1.8,
          costUsd: 0.12,
        },
      ],
      history: [
        {
          cascadeId: 'aaaa1111-2222-3333-4444-555566667777',
          title: 'raw prompt',
          primaryModel: 'Helium',
          stepCount: 8,
          totalTokens: 84000,
          cacheHitPct: 80,
          costUsd: 0.3,
        },
        {
          cascadeId: 'cccc9999-0000-0000-0000-000000000000',
          title: 'rotated direct chat',
          workspacePath: `/srv/gemini-wechat/sandboxes/chat/${aliceWsHash}`,
          primaryModel: 'Neon',
          stepCount: 2,
          totalTokens: 21000,
          cacheHitPct: 80,
          costUsd: 0.12,
        },
      ],
    },
    '7d',
    chatMap,
  );

  assert.equal(cliReport.source, 'cli');
  assert.equal(cliReport.summary.totalTokens, 105000);
  assert.equal(cliReport.summary.avgTps, 110);
  assert.equal(cliReport.summary.avgTtftSec, 1);
  assert.equal(cliReport.sessions[0].wechatChatName, '测试猫猫群');
  assert.equal(cliReport.sessions[0].wechatChatType, 'group');
  assert.equal(cliReport.sessions[1].wechatChatName, 'Alice');
  assert.equal(cliReport.sessions[1].wechatChatType, 'direct');

  const standaloneReport = normalizeStandaloneTelemetryPayload(
    {
      consumption: {
        account: {
          calls: 5,
          conversationsCount: 1,
          inputTokens: 1000,
          cacheReadTokens: 9000,
          outputTokens: 500,
          thinkingTokens: 100,
          totalTokens: 10500,
          costUsd: 0.05,
          savedCostUsd: 0.04,
        },
        trendSeries: [{ label: '12-30', calls: 5, totalTokens: 10500, costUsd: 0.05 }],
        topConversations: [
          {
            cascadeId: 'bbbb1111-2222-3333-4444-555566667777',
            title: 'wb task',
            primaryModel: 'Neon',
            calls: 5,
            totalTokens: 10500,
            costUsd: 0.05,
          },
        ],
      },
      modelBreakdown: [
        {
          label: 'Gemini Neon',
          shortName: 'Neon',
          calls: 5,
          inputTokens: 1000,
          cacheReadTokens: 9000,
          outputTokens: 500,
          avgTokPerSec: 88.5,
          avgTtftSec: 1.25,
          costUsd: 0.05,
        },
      ],
    },
    '7d',
    chatMap,
  );

  assert.equal(standaloneReport.source, 'standalone');
  assert.equal(standaloneReport.summary.cacheHitPct, 90);
  assert.equal(standaloneReport.summary.avgTps, 88.5);
  assert.equal(standaloneReport.sessions[0].wechatChatName, 'Alice');
  assert.equal(standaloneReport.sessions[0].isWorkbench, true);
});

test('4. UsageMonitorClient 集成测试：Standalone Token 透传、缓存命中、force 刷新与 auto 回退 CLI', async () => {
  const { base, rootDir } = makeTempProject();
  const pluginPanelDir = path.join(base, 'plugin', 'sidecars', 'panel');
  fs.mkdirSync(pluginPanelDir, { recursive: true });
  const envCaptureFile = path.join(base, 'captured-env.txt');
  fs.writeFileSync(
    path.join(pluginPanelDir, 'cli-usage.mjs'),
    `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({
  extra: process.env.USAGE_MONITOR_EXTRA_SCAN_DIRS || '',
  geminiDir: process.env.ANTIGRAVITY_GEMINI_DIR || '',
  dataDir: process.env.USAGE_MONITOR_DATA_DIR || '',
  disableOrca: process.env.USAGE_MONITOR_DISABLE_ORCA_SCAN || '',
}), 'utf8');
process.stdout.write(JSON.stringify({
  hasData: true,
  windows: { selected: { calls: 7, sessions: 1, inputTokens: 100, cacheReadTokens: 900, outputTokens: 50, totalTokens: 1050, costUsd: 0.02 } },
  daily14: [{ date: '2026-12-30', calls: 7, totalTokens: 1050, costUsd: 0.02 }],
  models: [{ label: 'Helium', shortName: 'Helium', calls: 7, inputTokens: 100, cacheReadTokens: 900, outputTokens: 50, avgTps: 95, avgTtftSec: 0.6, costUsd: 0.02 }],
  history: [],
}));
`,
    'utf-8',
  );

  let serverHits = 0;
  let lastAuthHeader = '';
  const mockServer = http.createServer((req, res) => {
    serverHits += 1;
    lastAuthHeader = String(req.headers.authorization || '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        consumption: {
          account: { calls: 3, conversationsCount: 1, inputTokens: 200, cacheReadTokens: 800, outputTokens: 100, totalTokens: 1100, costUsd: 0.01 },
          trendSeries: [],
          topConversations: [],
        },
        modelBreakdown: [],
      }),
    );
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = mockServer.address().port;

  try {
    const cfgPath = path.join(rootDir, 'settings.json');
    const cfgJson = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    cfgJson.usageMonitor.standaloneUrl = `http://127.0.0.1:${port}`;
    fs.writeFileSync(cfgPath, JSON.stringify(cfgJson, null, 2), 'utf-8');

    const config = new ConfigManager(rootDir);
    const client = new UsageMonitorClient(config);

    const r1 = await client.getReport('7d', false);
    assert.equal(r1.available, true);
    assert.equal(r1.source, 'standalone');
    assert.equal(r1.cached, false);
    assert.equal(r1.summary.calls, 3);
    assert.equal(lastAuthHeader, 'Bearer SECRET_UM_TOKEN_123456');
    assert.equal(serverHits, 1);

    const r2 = await client.getReport('7d', false);
    assert.equal(r2.cached, true);
    assert.equal(serverHits, 1);

    const r3 = await client.getReport('7d', true);
    assert.equal(r3.cached, false);
    assert.equal(serverHits, 2);

    await new Promise((resolve) => mockServer.close(resolve));
    const r4 = await client.getReport('7d', true);
    assert.equal(r4.available, true);
    assert.equal(r4.source, 'cli');
    assert.equal(r4.summary.calls, 7);
    assert.ok(r4.diagnostics.fallbackNote);

    const captured = JSON.parse(fs.readFileSync(envCaptureFile, 'utf-8'));
    const expectedIsoEnv = buildBotOnlyMonitorEnv(rootDir);
    assert.deepEqual(JSON.parse(captured.extra), buildSandboxExtraScanDirs(rootDir));
    assert.equal(captured.geminiDir, expectedIsoEnv.ANTIGRAVITY_GEMINI_DIR);
    assert.equal(captured.dataDir, expectedIsoEnv.USAGE_MONITOR_DATA_DIR);
    assert.equal(captured.disableOrca, '1');
    assert.equal(fs.existsSync(expectedIsoEnv.ANTIGRAVITY_GEMINI_DIR), true);
    assert.equal(fs.existsSync(expectedIsoEnv.USAGE_MONITOR_DATA_DIR), true);

    // 5) botOnly=false 不再强制注入 ANTIGRAVITY_GEMINI_DIR 与 USAGE_MONITOR_DATA_DIR
    const cfgJson2 = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    cfgJson2.usageMonitor.botOnly = false;
    cfgJson2.usageMonitor.mode = 'cli';
    fs.writeFileSync(cfgPath, JSON.stringify(cfgJson2, null, 2), 'utf-8');
    config.reload();
    const r5 = await client.getReport('7d', true);
    assert.equal(r5.diagnostics.botOnly, false);
    const capturedOff = JSON.parse(fs.readFileSync(envCaptureFile, 'utf-8'));
    assert.equal(capturedOff.geminiDir, '');
    assert.equal(capturedOff.dataDir, '');
    assert.equal(capturedOff.disableOrca, '');
  } finally {
    try { mockServer.close(); } catch {}
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('5. Express 路由 /api/metrics/agy-monitor 与 /test 受鉴权保护且正常响应', async () => {
  const { base, rootDir } = makeTempProject({ enabled: false });
  let srv;
  try {
    const config = new ConfigManager(rootDir);
    const logger = new BotLogger(50);
    const auth = new AuthManager(rootDir, config);
    const fakeEngine = {
      getSnapshot: () => ({}),
      getMetricsTimeSeries: () => ({ range: '4h', bucketMinutes: 5, generatedAt: Date.now(), summary: {}, points: [] }),
      getAgyMonitorReport: async (range, force) => ({
        enabled: false,
        available: false,
        source: 'none',
        mode: 'auto',
        range,
        fetchedAt: Date.now(),
        cached: false,
        hasData: false,
        summary: { calls: 0, sessions: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 0, cacheHitPct: null, avgTps: null, avgTtftSec: null, costUsd: 0, savedCostUsd: 0, unpricedCalls: 0 },
        trend: [],
        models: [],
        sessions: [],
        diagnostics: { error: null, fallbackNote: null, detectedCliScript: null, recommendedExtraScanDirsJson: '[]' },
        _forceSeen: force,
      }),
      testAgyMonitorConnection: async () => ({
        available: false,
        source: 'none',
        latencyMs: 5,
        hasData: false,
        calls: 0,
        sessions: 0,
        error: 'mock unavailable',
        fallbackNote: null,
        detectedCliScript: null,
        recommendedExtraScanDirsJson: '[]',
      }),
      on: () => {},
      off: () => {},
      recordSecurityAlert: () => {},
    };
    const app = createServer(rootDir, config, logger, {}, {}, {}, {}, auth, fakeEngine);
    srv = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = srv.address().port;

    const unauthRes = await fetch(`http://127.0.0.1:${port}/api/metrics/agy-monitor?range=7d`);
    assert.equal(unauthRes.status, 401);

    const cfgPath = path.join(rootDir, 'settings.json');
    const cfgJson = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    cfgJson.webUi.auth.bypassLocal = true;
    fs.writeFileSync(cfgPath, JSON.stringify(cfgJson, null, 2), 'utf-8');
    config.reload();

    const okRes = await fetch(`http://127.0.0.1:${port}/api/metrics/agy-monitor?range=30d&force=1`);
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.range, '30d');
    assert.equal(body._forceSeen, true);

    const csrfTok = 'csrf_test_token_0123456789abcdef0123456789';
    const testRes = await fetch(`http://127.0.0.1:${port}/api/metrics/agy-monitor/test`, {
      method: 'POST',
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        Cookie: `bot_csrf=${csrfTok}`,
        'X-CSRF-Token': csrfTok,
      },
    });
    assert.equal(testRes.status, 200);
    const testBody = await testRes.json();
    assert.equal(testBody.ok, true);
    assert.equal(testBody.available, false);
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('6. botOnly 过滤 Standalone 混流会话并生成混流告警', () => {
  const mixedRaw = {
    consumption: {
      account: { calls: 4, conversationsCount: 2, inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 300, totalTokens: 3300, costUsd: 0.05 },
      trendSeries: [],
      topConversations: [
        { cascadeId: 'bot-1', title: 'wx chat', workspacePath: '/srv/gw/sandboxes/chat/abcdef0123456789abcdef01', calls: 2, totalTokens: 2000, costUsd: 0.03 },
        { cascadeId: 'personal-1', title: 'my vscode', workspacePath: '/home/user/my-app', calls: 2, totalTokens: 1300, costUsd: 0.02 },
      ],
    },
    modelBreakdown: [],
  };
  const filtered = normalizeStandaloneTelemetryPayload(mixedRaw, '7d', undefined, { botOnly: true, rootDir: '/srv/gw' });
  assert.equal(filtered.sessions.length, 1);
  assert.equal(filtered.sessions[0].cascadeId, 'bot-1');
  assert.equal(filtered.diagnostics.filteredNonBotSessions, 1);
  assert.ok(filtered.diagnostics.mixedTrafficWarning);

  const unfiltered = normalizeStandaloneTelemetryPayload(mixedRaw, '7d', undefined, { botOnly: false, rootDir: '/srv/gw' });
  assert.equal(unfiltered.sessions.length, 2);
  assert.equal(unfiltered.diagnostics.filteredNonBotSessions, 0);
  assert.equal(unfiltered.diagnostics.mixedTrafficWarning, null);
});

test('7. StateStore 与 MetricsStore 实时输出速度 (TPS) 记录、异常过滤与分引擎聚合', () => {
  const { base, rootDir } = makeTempProject();
  try {
    const store = new StateStore(rootDir);
    assert.equal(store.recordOutputSpeed('agy', 100, 10), null); // 时长过短
    assert.equal(store.recordOutputSpeed('agy', 100000, 100), null); // 超上限异常值
    assert.equal(store.recordOutputSpeed('agy', 200, 2000), 100);
    assert.equal(store.recordOutputSpeed('dsh', 100, 2000), 50);
    const bu = store.getBotUsage();
    assert.equal(bu.latestOutputTps, 50);
    assert.equal(bu.latestOutputTpsBackend, 'dsh');
    assert.deepEqual(bu.recentOutputTps, [100, 50]);
    assert.deepEqual(bu.recentAgyOutputTps, [100]);
    assert.deepEqual(bu.recentDshOutputTps, [50]);

    const metrics = new MetricsStore(rootDir);
    const now = Date.now();
    metrics.recordOutputSpeed('agy', 300, 3000, now); // 100 tok/s
    metrics.recordOutputSpeed('aistudio', 240, 2000, now); // 120 tok/s
    const ts = metrics.getTimeSeries('4h', now);
    assert.equal(ts.summary.agyAvgOutputTps, 100);
    assert.equal(ts.summary.aiStudioAvgOutputTps, 120);
    assert.equal(ts.summary.avgOutputTps, 108); // 540 / 5s
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
