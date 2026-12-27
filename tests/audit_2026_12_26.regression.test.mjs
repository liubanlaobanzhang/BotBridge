import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distUrl = (file) => pathToFileURL(path.resolve('dist', file)).href;

const { classifyMemoryDecisionTier, computeSecondaryTtlHours } = await import(distUrl('decisionClient.js'));
const {
  checkUrlSafetyLocal,
  clearLinkSafetyDnsCache,
  detectSuspiciousPunycodeDomain,
  extractGroundingLinkTokens,
  extractOutboundUrlTokens,
  isValidGroundingRedirectUrl,
  sanitizeOutboundGroundingLinks,
} = await import(distUrl('linkSafety.js'));
const { detectExecutableFile } = await import(distUrl('wxClient.js'));
const { ConfigManager } = await import(distUrl('config.js'));
const { AuthManager } = await import(distUrl('authManager.js'));
const { DiaryMemoryStore } = await import(distUrl('memoryStore.js'));
const { BotLogger } = await import(distUrl('logger.js'));
const { createServer } = await import(distUrl('server.js'));

function makeTempServerEnv(overrides = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-audit-test-'));
  const rootDir = path.join(base, 'project');
  fs.mkdirSync(path.join(rootDir, 'prompts'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'public'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'data'), { recursive: true });

  const settings = {
    wx: {
      binPath: 'wx',
      serverUrl: 'http://127.0.0.1:6175',
      account: '',
      cursorFile: 'data/wx-cursor.txt',
      reconnectDelayMs: 3000,
      sendWaitSeconds: 30,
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
      { chatId: 'chat_group_1@chatroom', name: '测试群', type: 'group', enabled: true },
      { chatId: 'wxid_friend_1', name: '小明', type: 'direct', enabled: true },
    ],
    context: {
      maxTurnsBeforeCompact: 10,
      maxCharsBeforeCompact: 10000,
      maxCompactionsBeforeReset: 2,
      summaryLookbackHours: 6,
      historyRetentionHours: 24,
    },
    memory: {
      enabled: true,
      requireApprovalForAutoExtract: true,
      allowGroupAutoMemory: false,
      maxEntriesPerChat: 100,
      maxGlobalEntries: 100,
      secondaryTtlHours: 144,
    },
    linkSafety: {
      enabled: true,
      scannerProvider: 'none',
    },
    webUi: {
      host: '127.0.0.1',
      port: 3721,
      auth: {
        enabled: true,
        bypassLocal: false,
        trustProxy: true,
        tokenTtlSeconds: 3600,
        requirePasskey2FA: true,
        trustedIpHeader: 'x-real-ip',
        allowedHosts: ['127.0.0.1', 'localhost', 'panel.example.test:8443'],
        ...(overrides.auth || {}),
      },
    },
    bot: {
      autoStart: false,
      maxLogEntries: 50,
    },
  };

  fs.writeFileSync(path.join(rootDir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'prompts', 'persona.md'), 'persona', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'prompts', 'persona-dsh.md'), 'dsh persona', 'utf8');
  return { base, rootDir, settings };
}

function httpRequest({ port, method = 'GET', path: reqPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
    const reqHeaders = { ...headers };
    if (payload !== undefined && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers: reqHeaders },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text: data, json });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function extractCookies(setCookieHeader) {
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  const map = {};
  for (const item of arr) {
    const first = item.split(';')[0];
    const idx = first.indexOf('=');
    if (idx > 0) map[first.slice(0, idx).trim()] = decodeURIComponent(first.slice(idx + 1).trim());
  }
  return map;
}

test('3.3: memory tier classification separates long-term vs secondary and computes dynamic TTL', () => {
  // Recent plan: high memorizeProb, low longTermProb -> MUST be secondary
  assert.deepEqual(
    classifyMemoryDecisionTier({
      longTermProb: 0.15,
      memorizeProb: 0.94,
      longTermThreshold: 0.78,
      secondaryThreshold: 0.43,
    }),
    { shouldMemorize: true, memoryTier: 'secondary' },
  );

  // Stable identity/preference: high longTermProb -> long_term
  assert.deepEqual(
    classifyMemoryDecisionTier({
      longTermProb: 0.88,
      memorizeProb: 0.92,
      longTermThreshold: 0.78,
      secondaryThreshold: 0.43,
    }),
    { shouldMemorize: true, memoryTier: 'long_term' },
  );

  // Noise: both low -> none
  assert.deepEqual(
    classifyMemoryDecisionTier({
      longTermProb: 0.05,
      memorizeProb: 0.12,
      longTermThreshold: 0.78,
      secondaryThreshold: 0.43,
    }),
    { shouldMemorize: false, memoryTier: 'none' },
  );

  // When disableLongTermMemory=true: any score >= secondaryThreshold MUST go to secondary (never long_term)
  assert.deepEqual(
    classifyMemoryDecisionTier({
      longTermProb: 0.95,
      memorizeProb: 0.95,
      longTermThreshold: 0.78,
      secondaryThreshold: 0.50,
      disableLongTermMemory: true,
    }),
    { shouldMemorize: true, memoryTier: 'secondary' },
  );
  assert.deepEqual(
    classifyMemoryDecisionTier({
      memorizeProb: 0.51,
      longTermThreshold: 0.78,
      secondaryThreshold: 0.50,
      disableLongTermMemory: true,
    }),
    { shouldMemorize: true, memoryTier: 'secondary' },
  );
  assert.deepEqual(
    classifyMemoryDecisionTier({
      memorizeProb: 0.49,
      longTermThreshold: 0.78,
      secondaryThreshold: 0.50,
      disableLongTermMemory: true,
    }),
    { shouldMemorize: false, memoryTier: 'none' },
  );

  // Dynamic TTL varies with prob and honors maxHours cap
  const shortTtl = computeSecondaryTtlHours(0.1, 144);
  const midTtl = computeSecondaryTtlHours(0.5, 144);
  const longTtl = computeSecondaryTtlHours(0.95, 144);
  assert.ok(shortTtl < midTtl && midTtl < longTtl);
  assert.ok(longTtl <= 144);
  assert.equal(computeSecondaryTtlHours(0.5), 42);
});

test('3.4: office attachment check excludes plain text files and memoryWorker drops -0.25 assist override', () => {
  const cwSrc = fs.readFileSync(path.resolve('src/chatWorker.ts'), 'utf8');
  const setMatch = cwSrc.match(/const OFFICE_ATTACHMENT_EXTS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(setMatch);
  const exts = new Set(
    Array.from(setMatch[1].matchAll(/'(\.[a-z0-9]+)'/gi)).map((m) => m[1].toLowerCase()),
  );
  const checkOffice = (filename) => exts.has(path.extname(String(filename || '').trim().toLowerCase()));

  assert.equal(checkOffice('note.txt'), false);
  assert.equal(checkOffice('readme.md'), false);
  assert.equal(checkOffice('table.csv'), false);
  assert.equal(checkOffice('embed.rtf'), false);

  assert.equal(checkOffice('report.docx'), true);
  assert.equal(checkOffice('slides.pptx'), true);
  assert.equal(checkOffice('budget.xlsx'), true);
  assert.equal(checkOffice('manual.pdf'), true);

  assert.equal(/else if \(item\.mediaKind === 'file'\)\s*\{\s*hasOfficeAttachment = true;/.test(cwSrc), false);

  const mwSrc = fs.readFileSync(path.resolve('src/memoryWorker.ts'), 'utf8');
  assert.equal(mwSrc.includes('officeAssistThreshold'), false);
  assert.equal(mwSrc.includes('detectThreshold - 0.25'), false);
});

test('4.1: punycode homograph domains blocked while legitimate CJK IDN allowed', async () => {
  assert.ok(detectSuspiciousPunycodeDomain('xn--ggle-55da.com'));
  assert.ok(detectSuspiciousPunycodeDomain('xn--pple-43d.com'));

  const g = await checkUrlSafetyLocal('https://xn--ggle-55da.com/login', { skipDns: true });
  assert.equal(g.safe, false);
  const a = await checkUrlSafetyLocal('https://xn--pple-43d.com/id', { skipDns: true });
  assert.equal(a.safe, false);

  // Legitimate CJK IDN (中文.cn) with public DNS stays safe
  const cjk = await checkUrlSafetyLocal('https://xn--fiq228c.cn/', {
    dnsLookup: async () => [{ address: '203.0.113.10', family: 4 }],
  });
  assert.equal(cjk.safe, true);
});

test('4.9: DNS lookup failure/timeout fails closed and private IPs are blocked', async () => {
  clearLinkSafetyDnsCache();

  const failed = await checkUrlSafetyLocal('https://flaky.example.test/page', {
    dnsLookup: async () => null,
  });
  assert.equal(failed.safe, false);
  assert.match(failed.reason || '', /DNS/);

  const priv = await checkUrlSafetyLocal('https://rebind.example.test/page', {
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  assert.equal(priv.safe, false);

  const pub = await checkUrlSafetyLocal('https://ok.example.test/page', {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(pub.safe, true);
});

test('4.6: linkSafety handles uppercase/trailing-dot grounding URLs and blocks unsafe bare/markdown URLs', async () => {
  assert.equal(
    isValidGroundingRedirectUrl('HTTPS://VERTEXAISEARCH.CLOUD.GOOGLE.COM/grounding-api-redirect/abc123'),
    true,
  );
  assert.equal(
    isValidGroundingRedirectUrl('https://vertexaisearch.cloud.google.com./grounding-api-redirect/abc123'),
    true,
  );

  const gTokens = extractGroundingLinkTokens(
    '看 HTTPS://vertexaisearch.cloud.google.com/grounding-api-redirect/x 和 [源](https://vertexaisearch.cloud.google.com./grounding-api-redirect/y)',
  );
  assert.equal(gTokens.length, 2);

  const allTokens = extractOutboundUrlTokens(
    '参考 https://example.com/safe. 以及 https://xn--ggle-55da.com/login',
  );
  assert.equal(allTokens.length, 2);
  assert.equal(allTokens[0].url, 'https://example.com/safe');
  assert.equal(allTokens[0].isGrounding, false);

  const settings = { linkSafety: { enabled: true, scannerProvider: 'none' } };
  const sanitized = await sanitizeOutboundGroundingLinks(
    '正常链接 https://example.com/ok 钓鱼链接 https://xn--ggle-55da.com/login 本地 http://127.0.0.1/admin 下载 https://evil.test/a.exe',
    settings,
    {
      checkLocalOptions: {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      },
    },
  );
  assert.equal(sanitized.text.includes('https://example.com/ok'), true);
  assert.equal(sanitized.text.includes('xn--ggle-55da.com'), false);
  assert.equal(sanitized.text.includes('127.0.0.1'), false);
  assert.equal(sanitized.text.includes('evil.test/a.exe'), false);
  assert.equal(sanitized.blockedAlerts.length, 3);
});

test('4.3 & 4.12: detectExecutableFile covers trailing space, text scripts, BOM+shebang, Mach-O, ShellLink while allowing AMR', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-exec-test-'));
  try {
    const mk = (name, content) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, content);
      return p;
    };

    const plain = mk('benign.txt', 'just plain text');
    assert.equal(detectExecutableFile(plain, 'benign.txt'), null);
    assert.ok(detectExecutableFile(plain, 'evil.exe '));
    for (const ext of ['.mjs', '.py', '.svg', '.html', '.url', '.iso', '.docm']) {
      assert.ok(detectExecutableFile(plain, `payload${ext}`), `expected ${ext} blocked`);
    }

    const bomShebang = mk('bom.dat', Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x73, 0x68]));
    assert.ok(detectExecutableFile(bomShebang, 'notes.txt'));

    const machoFat = mk('fat.dat', Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02]));
    assert.ok(detectExecutableFile(machoFat, 'image.png'));

    const lnk = mk('shortcut.dat', Buffer.from([0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00]));
    assert.ok(detectExecutableFile(lnk, 'pic.jpg'));

    const mz = mk('fake.png', Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
    assert.ok(detectExecutableFile(mz, 'fake.png', 'image/png'));

    // AMR audio starts with #!AMR and MUST NOT be blocked
    const amr = mk('voice.amr', Buffer.from('#!AMR\n\x00\x00', 'latin1'));
    assert.equal(detectExecutableFile(amr, 'voice.amr', 'audio/amr'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4.7: botEngine admin auto-approve handlers force allowNetwork=false', () => {
  const src = fs.readFileSync(path.resolve('src/botEngine.ts'), 'utf8');
  assert.equal(/allowNetwork\s*:\s*networkRecommended/.test(src), false);
});

test('4.4, 4.8, 4.10, 4.11: auth lockout exemption, password change requires currentPassword, login CSRF/Origin, memory approve scope guard', async () => {
  const { base, rootDir } = makeTempServerEnv();
  const config = new ConfigManager(rootDir);
  const auth = new AuthManager(rootDir, config);
  auth.setPassword('InitialStrongPwd!2026');
  const logger = new BotLogger(20);
  const memStore = new DiaryMemoryStore(rootDir);

  const mockEngine = {
    getSnapshot: () => ({
      running: false,
      sessions: [],
      watchChats: config.getSettings().watchChats,
      securityAlerts: [],
    }),
    reloadConfig: async () => {},
    getMemoryStore: () => memStore,
    recordSecurityAlert: () => {},
    clearSecurityAlerts: () => {},
    on: () => {},
    off: () => {},
  };

  const app = createServer(rootDir, config, logger, {}, {}, {}, {}, auth, mockEngine);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    // 4.10: login with neither Origin nor Referer and no CSRF token MUST return 403
    const loginNoOrigin = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: { Host: `127.0.0.1:${port}` },
      body: { password: 'InitialStrongPwd!2026' },
    });
    assert.equal(loginNoOrigin.status, 403);

    // 4.10: login with bot_csrf cookie but missing X-CSRF-Token MUST return 403
    const statusRes = await httpRequest({
      port,
      path: '/api/auth/status',
      headers: { Host: `127.0.0.1:${port}` },
    });
    const statusCookies = extractCookies(statusRes.headers['set-cookie']);
    assert.ok(statusCookies.bot_csrf);
    const loginBadCsrf = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        Cookie: `bot_csrf=${encodeURIComponent(statusCookies.bot_csrf)}`,
      },
      body: { password: 'InitialStrongPwd!2026' },
    });
    assert.equal(loginBadCsrf.status, 403);

    // 4.4: 5 unknown remote failures trigger account lockout, but loopback login still succeeds (exempt from remote DoS lock)
    for (let i = 0; i < 5; i++) {
      const r = await httpRequest({
        port,
        method: 'POST',
        path: '/api/auth/login',
        headers: {
          Host: 'panel.example.test:8443',
          Origin: 'https://panel.example.test:8443',
          'X-Real-IP': `198.51.100.${10 + i}`,
        },
        body: { password: 'wrong-password-123' },
      });
      assert.equal(r.status, 401);
    }
    const remoteBlocked = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: {
        Host: 'panel.example.test:8443',
        Origin: 'https://panel.example.test:8443',
        'X-Real-IP': '198.51.100.250',
      },
      body: { password: 'InitialStrongPwd!2026' },
    });
    assert.equal(remoteBlocked.status, 401);
    assert.match(remoteBlocked.json.error, /锁定/);

    // Localhost login with valid Origin + CSRF still works despite remote account lockout
    const localLogin = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        Cookie: `bot_csrf=${encodeURIComponent(statusCookies.bot_csrf)}`,
        'X-CSRF-Token': statusCookies.bot_csrf,
      },
      body: { password: 'InitialStrongPwd!2026' },
    });
    assert.equal(localLogin.status, 200);
    const cookies = extractCookies(localLogin.headers['set-cookie']);
    const csrf1 = cookies.bot_csrf || statusCookies.bot_csrf;
    const authHeaders = {
      Host: `127.0.0.1:${port}`,
      Origin: `http://127.0.0.1:${port}`,
      Cookie: `bot_session=${encodeURIComponent(cookies.bot_session)}; bot_csrf=${encodeURIComponent(csrf1)}`,
      'X-CSRF-Token': csrf1,
    };

    // 4.8: changing password without currentPassword or with wrong currentPassword fails 400
    const pwdMissing = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/password',
      headers: authHeaders,
      body: { newPassword: 'NewStrongPassword!2026' },
    });
    assert.equal(pwdMissing.status, 400);

    const pwdWrong = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/password',
      headers: authHeaders,
      body: { currentPassword: 'wrong-old-password', newPassword: 'NewStrongPassword!2026' },
    });
    assert.equal(pwdWrong.status, 400);

    const pwdOk = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/password',
      headers: authHeaders,
      body: { currentPassword: 'InitialStrongPwd!2026', newPassword: 'NewStrongPassword!2026' },
    });
    assert.equal(pwdOk.status, 200);

    // Re-login with new password
    const relogin = await httpRequest({
      port,
      method: 'POST',
      path: '/api/auth/login',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
      },
      body: { password: 'NewStrongPassword!2026' },
    });
    assert.equal(relogin.status, 200);
    const c2 = extractCookies(relogin.headers['set-cookie']);
    const authHeaders2 = {
      Host: `127.0.0.1:${port}`,
      Origin: `http://127.0.0.1:${port}`,
      Cookie: `bot_session=${encodeURIComponent(c2.bot_session)}; bot_csrf=${encodeURIComponent(c2.bot_csrf)}`,
      'X-CSRF-Token': c2.bot_csrf,
    };

    // 4.11: approving pending memory into global or unknown scope fails 400
    const queued = memStore.enqueuePendingCandidate({
      scope: 'chat_group_1@chatroom',
      scopeLabel: '测试群',
      tier: 'secondary',
      ttlHours: 48,
      content: '群友小明喜欢喝拿铁',
      sourceChatId: 'chat_group_1@chatroom',
    });
    assert.ok(queued.candidate);

    const approveGlobal = await httpRequest({
      port,
      method: 'POST',
      path: `/api/memory/pending/${encodeURIComponent(queued.candidate.id)}/approve`,
      headers: authHeaders2,
      body: { scope: 'global', tier: 'long_term' },
    });
    assert.equal(approveGlobal.status, 400);

    const approveUnknown = await httpRequest({
      port,
      method: 'POST',
      path: `/api/memory/pending/${encodeURIComponent(queued.candidate.id)}/approve`,
      headers: authHeaders2,
      body: { scope: 'evil_unwatched_scope' },
    });
    assert.equal(approveUnknown.status, 400);

    // Approving into original scope succeeds
    const approveOk = await httpRequest({
      port,
      method: 'POST',
      path: `/api/memory/pending/${encodeURIComponent(queued.candidate.id)}/approve`,
      headers: authHeaders2,
      body: {},
    });
    assert.equal(approveOk.status, 200);
    assert.equal(memStore.getEntries('global').length, 0);
    assert.equal(memStore.getEntries('chat_group_1@chatroom').length, 1);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});
