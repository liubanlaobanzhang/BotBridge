import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  WORKBENCH_SYSTEM_PROMPT_MAX_CHARS,
  buildWorkbenchPermissionsInlineJson,
  composeWorkbenchPrompt,
  isToolAllowedInChat,
  isToolAllowedInWorkbench,
  normalizeAgyModelAndEffort,
} from '../dist/agyClient.js';
import { evaluateEgressTarget, isBlockedIpAddress, isDomainAllowed } from '../dist/workbenchEgressProxy.js';
import {
  diffWorkbenchDeliverables,
  snapshotWorkbenchWorkspace,
} from '../dist/workbenchManager.js';
import { resolveSandboxCwdRel } from '../dist/workbenchSandbox.js';

test('Model and effort normalization keeps suffix consistent and avoids agy --model/--effort conflict', () => {
  assert.deepEqual(normalizeAgyModelAndEffort('gemini-helium-low', 'medium'), {
    model: 'gemini-helium-medium',
    effort: 'medium',
    baseModel: 'gemini-helium',
    hasEmbeddedEffort: true,
  });
  assert.deepEqual(normalizeAgyModelAndEffort('gemini-4-neon-high', 'xhigh'), {
    model: 'gemini-4-neon-xhigh',
    effort: 'xhigh',
    baseModel: 'gemini-4-neon',
    hasEmbeddedEffort: true,
  });
  assert.deepEqual(normalizeAgyModelAndEffort('claude-opus-5-5-low', ''), {
    model: 'claude-opus-5-5-low',
    effort: 'low',
    baseModel: 'claude-opus-5-5',
    hasEmbeddedEffort: true,
  });
});

test('Workbench tool allowlist strictly blocks native run_command & browser tools, allows only workbench_exec', () => {
  assert.equal(isToolAllowedInWorkbench('run_command').allowed, false);
  assert.equal(isToolAllowedInWorkbench('send_command_input').allowed, false);
  assert.equal(isToolAllowedInWorkbench('browser_subagent').allowed, false);
  assert.equal(isToolAllowedInWorkbench('open_browser_url').allowed, false);
  assert.equal(isToolAllowedInWorkbench('call_mcp_tool', { ServerName: 'other', ToolName: 'exec' }).allowed, false);

  assert.equal(isToolAllowedInWorkbench('workbench_exec').allowed, true);
  assert.equal(isToolAllowedInWorkbench('mcp_workbench_workbench_exec').allowed, true);
  assert.equal(isToolAllowedInWorkbench('call_mcp_tool', { ServerName: 'workbench', ToolName: 'workbench_exec' }).allowed, true);
  assert.equal(isToolAllowedInWorkbench('read_file').allowed, true);
  assert.equal(isToolAllowedInWorkbench('write_file').allowed, true);
});

test('V-01: Workbench forbids built-in search_web so networking only goes through audited workbench_exec egress', () => {
  assert.equal(isToolAllowedInWorkbench('search_web').allowed, false);
  assert.equal(isToolAllowedInWorkbench('search_web', { Query: 'secret' }).allowed, false);
  // 聊天模式保留 search_web，不影响普通群聊/私聊联网搜索
  assert.equal(isToolAllowedInChat('search_web').allowed, true);

  const perm = JSON.parse(buildWorkbenchPermissionsInlineJson());
  assert.ok(Array.isArray(perm.permissions.allow));
  assert.ok(Array.isArray(perm.permissions.deny));
  assert.equal(perm.permissions.allow.includes('search_web'), false);
  assert.equal(perm.permissions.deny.includes('search_web'), true);
  assert.equal(perm.permissions.allow.includes('workbench_exec'), true);
  assert.equal(perm.permissions.allow.includes('view_file'), true);
});

test('Egress guard blocks all loopback, private RFC1918, cloud metadata, and IPv4-mapped IPv6 addresses', async () => {
  const blockedIps = [
    '127.0.0.1',
    '127.0.1.1',
    '10.0.0.5',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::ffff:127.0.0.1',
    'fe80::1',
    'fc00::1',
  ];
  for (const ip of blockedIps) {
    assert.equal(isBlockedIpAddress(ip).blocked, true, `expected ${ip} to be blocked`);
  }
  assert.equal(isBlockedIpAddress('1.1.1.1').blocked, false);
  assert.equal(isBlockedIpAddress('8.8.8.8').blocked, false);

  // Target policy checks
  const resLocal = await evaluateEgressTarget('localhost', 443, 'CONNECT', {
    networkMode: 'public_only',
    allowedDomains: [],
    skipDnsLookup: true,
  });
  assert.equal(resLocal.allowed, false);

  const resPort = await evaluateEgressTarget('1.1.1.1', 3721, 'CONNECT', {
    networkMode: 'public_only',
    allowedDomains: [],
    skipDnsLookup: true,
  });
  assert.equal(resPort.allowed, false);

  const resPost = await evaluateEgressTarget('1.1.1.1', 80, 'POST', {
    networkMode: 'public_only',
    allowedDomains: [],
    skipDnsLookup: true,
  });
  assert.equal(resPost.allowed, false);

  const resGet = await evaluateEgressTarget('1.1.1.1', 80, 'GET', {
    networkMode: 'public_only',
    allowedDomains: [],
    skipDnsLookup: true,
  });
  assert.equal(resGet.allowed, true);

  assert.equal(isDomainAllowed('files.pythonhosted.org', ['pythonhosted.org']), true);
  assert.equal(isDomainAllowed('evil-pythonhosted.org', ['pythonhosted.org']), false);

  const resAllowDeny = await evaluateEgressTarget('example.com', 443, 'CONNECT', {
    networkMode: 'allowlist',
    allowedDomains: ['pypi.org'],
    skipDnsLookup: true,
  });
  assert.equal(resAllowDeny.allowed, false);
});

test('Sandbox cwd validator rejects traversal outside /workspace', () => {
  assert.equal(resolveSandboxCwdRel(''), '/workspace');
  assert.equal(resolveSandboxCwdRel('reports/2026'), '/workspace/reports/2026');
  assert.equal(resolveSandboxCwdRel('/workspace/inbox'), '/workspace/inbox');
  assert.throws(() => resolveSandboxCwdRel('../etc'));
  assert.throws(() => resolveSandboxCwdRel('/workspace/../../root'));
  assert.throws(() => resolveSandboxCwdRel('a\0b'));
});

test('Deliverable diff detects created/modified safe files, ignores _tmp/hidden, and blocks scripts/active HTML', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-diff-test-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'inbox'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '_tmp'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'inbox', 'orig.txt'), 'hello original', 'utf-8');

    const before = snapshotWorkbenchWorkspace(tmpDir);

    // Unmodified file stays excluded; scratch file in _tmp excluded; active script/html blocked; new txt allowed
    fs.writeFileSync(path.join(tmpDir, '_tmp', 'preview.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(tmpDir, 'helper.py'), 'print("hi")\n', 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'evil.html'), '<html><script>alert(1)</script></html>', 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'final_report.md'), '# 排版后的最终稿件\n正文内容', 'utf-8');

    const diff = diffWorkbenchDeliverables(tmpDir, before);
    assert.deepEqual(
      diff.allowed.map((f) => f.displayName),
      ['final_report.md'],
    );
    const blockedNames = diff.blocked.map((b) => b.displayName).sort();
    assert.deepEqual(blockedNames, ['evil.html', 'helper.py']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('composeWorkbenchPrompt isolates system prompt budget from task body and handles empty prompt', () => {
  assert.equal(composeWorkbenchPrompt({ systemPrompt: '   ', hostRulesAndTask: '任务正文' }), '任务正文');

  const bigSys = 'S'.repeat(WORKBENCH_SYSTEM_PROMPT_MAX_CHARS + 500);
  const taskBody = '【本次私聊任务上下文】请排版 report.docx';
  const combined = composeWorkbenchPrompt({ systemPrompt: bigSys, hostRulesAndTask: taskBody });
  assert.ok(combined.includes('=== 工作台系统提示词（System Prompt） ==='));
  assert.ok(combined.includes('工作台系统提示词超过 24000 字符已截断'));
  assert.ok(combined.endsWith(taskBody));
});

test('R-05/R-09: WorkbenchManager rejects unauthorized UDS tokens, redacts trace secrets, and cleans up failed setup', async () => {
  const { ConfigManager } = await import('../dist/config.js');
  const { BotLogger } = await import('../dist/logger.js');
  const { WorkbenchManager, redactTraceSecrets } = await import('../dist/workbenchManager.js');
  const net = await import('node:net');

  // Redaction check
  const sample = 'output key=AIzaSyDummyTestKeyValue1234567890 token=sk-DummySecretValue1234567890abcdef';
  const redacted = redactTraceSecrets(sample);
  assert.equal(redacted.includes('AIzaSyDummy'), false);
  assert.equal(redacted.includes('sk-DummySecret'), false);
  assert.ok(redacted.includes('[REDACTED_SECRET]'));

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-r05-test-'));
  try {
    fs.mkdirSync(path.join(base, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(base, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(base, 'settings.json'),
      JSON.stringify({
        wx: { binPath: 'wx', serverUrl: 'http://127.0.0.1:6175', account: '', cursorFile: 'data/c.txt', reconnectDelayMs: 1000, sendWaitSeconds: 10 },
        agy: { binPath: 'agy', model: 'gemini-helium-low', effort: 'low', sandbox: true, sandboxDir: '.agy', disableTerminal: true, disableSlashCommands: true, printTimeoutSeconds: 30, decisionTimeoutSeconds: 10 },
        persona: { systemPromptFile: 'prompts/p.md' },
        watchChats: [],
        context: { maxTurnsBeforeCompact: 5, maxCharsBeforeCompact: 5000, maxCompactionsBeforeReset: 2, summaryLookbackHours: 2, historyRetentionHours: 24 },
        webUi: { host: '127.0.0.1', port: 3721 },
        bot: { autoStart: false, maxLogEntries: 50 },
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(base, 'prompts', 'p.md'), 'persona', 'utf8');

    const cfg = new ConfigManager(base);
    const mgr = new WorkbenchManager(base, cfg, new BotLogger(50));
    const grant = mgr.createManualGrant({
      chatId: 'direct_r05',
      chatName: 'R05测试',
      model: 'gemini-helium-low',
      effort: 'low',
      durationMinutes: 10,
      maxTurns: 2,
      allowNetwork: false,
    });

    if (process.platform !== 'win32') {
      const runCtx = await mgr.createRunContext('direct_r05', 'R05测试', grant, 'test');
      let secViolation = false;
      mgr.once('security_violation', () => { secViolation = true; });
      try {
        const resp = await new Promise((resolve, reject) => {
          const cli = net.createConnection(runCtx.mcpSocketPath, () => {
            cli.write(JSON.stringify({ action: 'exec', authToken: 'WRONG_TOKEN', command: 'echo PWNED' }) + '\n');
          });
          let buf = '';
          cli.setEncoding('utf8');
          cli.on('data', (c) => {
            buf += c;
            const idx = buf.indexOf('\n');
            if (idx >= 0) {
              cli.destroy();
              resolve(JSON.parse(buf.slice(0, idx)));
            }
          });
          cli.on('error', reject);
        });
        assert.equal(resp.ok, false);
        assert.match(resp.killedReason, /authToken/);
        assert.equal(secViolation, true);
      } finally {
        await runCtx.cleanup();
        mgr.dispose();
      }
    } else {
      mgr.dispose();
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('R-09: chatWorker sanitizes workbench errors, trace caps & baselineStepIndex prevent cross-turn merge and live_think dup', async () => {
  const { ConfigManager } = await import('../dist/config.js');
  const { BotLogger } = await import('../dist/logger.js');
  const { WorkbenchManager } = await import('../dist/workbenchManager.js');
  const { ensurePrivateAgyHomeDir } = await import('../dist/securityUtils.js');

  // 1. Static check: chatWorker does not send raw res.error back to WeChat
  const cw = fs.readFileSync(path.resolve('src/chatWorker.ts'), 'utf8');
  assert.equal(/\$\{res\.error/.test(cw), false, 'chatWorker.ts must not interpolate raw res.error into WeChat message');

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-r09-test-'));
  try {
    fs.mkdirSync(path.join(base, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(base, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(base, 'settings.json'),
      JSON.stringify({
        wx: { binPath: 'wx', serverUrl: 'http://127.0.0.1:6175', account: '', cursorFile: 'data/c.txt', reconnectDelayMs: 1000, sendWaitSeconds: 10 },
        agy: { binPath: 'agy', model: 'gemini-helium-low', effort: 'low', sandbox: true, sandboxDir: '.agy', disableTerminal: true, disableSlashCommands: true, printTimeoutSeconds: 30, decisionTimeoutSeconds: 10 },
        persona: { systemPromptFile: 'prompts/p.md' },
        watchChats: [],
        context: { maxTurnsBeforeCompact: 5, maxCharsBeforeCompact: 5000, maxCompactionsBeforeReset: 2, summaryLookbackHours: 2, historyRetentionHours: 24 },
        webUi: { host: '127.0.0.1', port: 3721 },
        bot: { autoStart: false, maxLogEntries: 50 },
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(base, 'prompts', 'p.md'), 'persona', 'utf8');

    const cfg = new ConfigManager(base);
    const mgr = new WorkbenchManager(base, cfg, new BotLogger(50));
    try {
      const privHome = ensurePrivateAgyHomeDir(base, 'direct_r09', 'workbench');
      const cid = 'conv_r09_12345678';
      const logDir = path.join(privHome, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'OLD_TURN_THINKING', content: 'old' }),
          JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'NEW_TURN_THINKING', content: 'new' }),
        ].join('\n') + '\n',
        'utf8',
      );

      const grant = mgr.createManualGrant({
        chatId: 'direct_r09',
        chatName: 'R09测试',
        model: 'gemini-helium-low',
        effort: 'low',
        durationMinutes: 10,
        maxTurns: 3,
        allowNetwork: false,
      });
      grant.conversationId = cid;

      // Fake baselineStepIndex = 2 (should exclude step 0)
      const rec = {
        runId: 'wbr_r09_1',
        chatId: 'direct_r09',
        chatName: 'R09测试',
        grantId: grant.id,
        model: grant.model,
        effort: grant.effort,
        allowNetwork: false,
        conversationId: cid,
        baselineStepIndex: 2,
        status: 'completed',
        startedAt: Date.now(),
        finishedAt: Date.now(),
        promptPreview: 'test',
        deliverables: [],
        steps: [
          { id: 'live_think_2', timestamp: Date.now(), kind: 'thinking', status: 'done', title: 'live', content: 'DUP_LIVE' },
        ],
      };
      mgr.runRecords.push(rec);
      const synced = mgr.getRunRecord('wbr_r09_1');
      assert.ok(synced);
      assert.equal(synced.steps.some((s) => (s.content || '').includes('OLD_TURN_THINKING')), false);
      assert.equal(synced.steps.some((s) => (s.content || '').includes('NEW_TURN_THINKING')), true);

      // Step cap check
      for (let i = 0; i < 600; i++) {
        synced.steps.push({ id: `s_${i}`, timestamp: Date.now() + i, kind: 'system', status: 'done', title: `s${i}`, content: 'x' });
      }
      mgr.enforceRunTraceCaps(synced);
      assert.ok(synced.steps.length <= 500);
    } finally {
      mgr.dispose();
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Direct chat merges web search and workbench gemini-decision evaluation into a single call', () => {
  const cwSrc = fs.readFileSync(path.resolve('src/chatWorker.ts'), 'utf8');
  const beSrc = fs.readFileSync(path.resolve('src/botEngine.ts'), 'utf8');

  // Direct chat paths must route through evaluateDirectBatchAndWorkbench and never invoke check_workbench_for_direct
  assert.equal(cwSrc.includes('check_workbench_for_direct'), false);
  assert.equal(cwSrc.includes('checkWorkbenchBeforeDirectReply'), false);
  assert.equal(cwSrc.includes("evaluateDirectBatchAndWorkbench(batch"), true);
  assert.equal(cwSrc.includes("'report_workbench_detection'"), true);

  // evaluateTurnDecisions must include askWorkbench + askWorkbenchNetwork in the same callDecisionEvaluate request
  const evalFnIdx = cwSrc.indexOf('private async evaluateTurnDecisions(');
  assert.ok(evalFnIdx > -1);
  const evalFnBody = cwSrc.slice(evalFnIdx, cwSrc.indexOf('private async evaluateShouldChimeInWithAgy('));
  assert.ok(evalFnBody.includes('askWebSearch,'));
  assert.ok(evalFnBody.includes('askWorkbench,'));
  assert.ok(evalFnBody.includes('askWorkbenchNetwork,'));
  assert.ok(evalFnBody.includes('overrideWorkbenchThreshold:'));
  assert.ok(evalFnBody.includes('overrideWorkbenchNetworkThreshold:'));
  assert.ok(evalFnBody.includes('工作台概率'));

  // Host RPC must handle report_workbench_detection via applyDirectWorkbenchDetection with forced allowNetwork=false on admin auto-approve
  assert.ok(beSrc.includes("method === 'report_workbench_detection'"));
  const applyIdx = beSrc.indexOf('private applyDirectWorkbenchDetection(');
  assert.ok(applyIdx > -1);
  const applyBody = beSrc.slice(applyIdx, beSrc.indexOf('private async checkWorkbenchForDirectChat('));
  assert.ok(applyBody.includes('allowNetwork: false'));
});
