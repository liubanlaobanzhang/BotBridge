import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isToolAllowedInWorkbench, normalizeAgyModelAndEffort } from '../dist/agyClient.js';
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
