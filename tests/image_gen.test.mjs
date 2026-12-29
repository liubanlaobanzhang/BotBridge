import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildImageGenPermissionsInlineJson,
  isToolAllowedInChat,
  isToolAllowedInImageGen,
} from '../dist/agyClient.js';
import { cleanOrphanedImageGenSandboxes } from '../dist/cacheCleaner.js';
import {
  extractImageGenToken,
  locateGeneratedImageFile,
  resolveChatImageGenDailyLimit,
} from '../dist/imageGenClient.js';
import { mergeClientSettingsUpdate } from '../dist/securityUtils.js';
import { StateStore } from '../dist/stateStore.js';
import { WxClient } from '../dist/wxClient.js';

function makeTempDir(prefix = 'ig-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('wx.autoStartDaemon 默认关闭时不自动调起 wx-cli，且允许通过设置更新切换', async () => {
  const logs = [];
  const fakeConfig = {
    getSettings: () => ({
      wx: {
        binPath: 'wx-nonexistent-test-bin',
        serverUrl: 'http://127.0.0.1:65432',
        account: '',
        cursorFile: 'data/wx-cursor.txt',
        reconnectDelayMs: 3000,
        sendWaitSeconds: 30,
      },
      agy: { binPath: 'agy', model: 'gemini-helium-low', effort: 'low', sandbox: true, sandboxDir: '.agy-sandbox', disableTerminal: true, disableSlashCommands: true, printTimeoutSeconds: 90, decisionTimeoutSeconds: 20 },
      persona: { systemPromptFile: 'prompts/persona.md' },
      watchChats: [],
      context: { maxTurnsBeforeCompact: 25, maxCharsBeforeCompact: 50000, maxCompactionsBeforeReset: 3, summaryLookbackHours: 6, historyRetentionHours: 24 },
      webUi: { host: '127.0.0.1', port: 3721 },
      bot: { autoStart: false, maxLogEntries: 200 },
    }),
  };
  const fakeLogger = {
    info: (m) => logs.push(m),
    warn: (m) => logs.push(m),
    error: (m) => logs.push(m),
  };

  const wx = new WxClient(fakeConfig, fakeLogger);
  wx.getStatus = async () => {
    throw new Error('offline');
  };
  const started = await wx.ensureServerRunning();
  assert.equal(started, false);
  assert.ok(logs.some((m) => m.includes('autoStartDaemon')));

  const current = fakeConfig.getSettings();
  const mergedOn = mergeClientSettingsUpdate(current, { wx: { autoStartDaemon: true } });
  assert.equal(mergedOn.wx.autoStartDaemon, true);
  const mergedOff = mergeClientSettingsUpdate(mergedOn, { wx: { autoStartDaemon: false } });
  assert.equal(mergedOff.wx.autoStartDaemon, false);
});

test('主聊天继续禁用 generate_image，临时生图沙箱严格最小权限', () => {
  assert.equal(isToolAllowedInChat('generate_image').allowed, false);

  assert.equal(isToolAllowedInImageGen('generate_image', false).allowed, true);
  assert.equal(isToolAllowedInImageGen('finish', false).allowed, true);
  assert.equal(isToolAllowedInImageGen('view_file', false).allowed, false);
  assert.equal(isToolAllowedInImageGen('read_file', false).allowed, false);
  assert.equal(isToolAllowedInImageGen('view_file', true).allowed, true);
  assert.equal(isToolAllowedInImageGen('read_file', true).allowed, true);

  for (const forbidden of ['run_command', 'search_web', 'browser_subagent', 'write_to_file', 'write_file', 'call_mcp_tool', 'invoke_subagent']) {
    assert.equal(isToolAllowedInImageGen(forbidden, true).allowed, false, `${forbidden} 必须被禁止`);
  }

  const noRefPerm = JSON.parse(buildImageGenPermissionsInlineJson(false));
  assert.deepEqual(noRefPerm.permissions.allow, ['generate_image', 'finish']);
  assert.ok(noRefPerm.permissions.deny.includes('read_file'));
  assert.ok(noRefPerm.permissions.deny.includes('run_command'));
  assert.ok(noRefPerm.permissions.deny.includes('search_web'));

  const withRefPerm = JSON.parse(buildImageGenPermissionsInlineJson(true));
  assert.ok(withRefPerm.permissions.allow.includes('generate_image'));
  assert.ok(withRefPerm.permissions.allow.includes('read_file'));
  assert.ok(withRefPerm.permissions.deny.includes('write_file'));
  assert.ok(withRefPerm.permissions.deny.includes('call_mcp_tool'));
});

test('extractImageGenToken 正确解析并剥离标记，忽略非法或空 prompt', () => {
  const res1 = extractImageGenToken(
    '好呀我这就画给你看喵～\n[gen_image]{"prompt":"cute orange cat on rooftop at sunset","aspect_ratio":"16:9","use_reference_images":true}[/gen_image]\n[gen_image]{"prompt":"second should be ignored"}[/gen_image]',
  );
  assert.equal(res1.cleanedText, '好呀我这就画给你看喵～');
  assert.deepEqual(res1.request, {
    prompt: 'cute orange cat on rooftop at sunset',
    aspectRatio: '16:9',
    useReferenceImages: true,
  });

  const resBad = extractImageGenToken('你好呀 [gen_image]{not valid json}[/gen_image] [gen_image]{"prompt":"   "}[/gen_image]');
  assert.equal(resBad.cleanedText, '你好呀');
  assert.equal(resBad.request, null);

  const resClean = extractImageGenToken('普通文字回复');
  assert.equal(resClean.cleanedText, '普通文字回复');
  assert.equal(resClean.request, null);
});

test('StateStore 生图配额预扣、退还、无限(0)、管理员豁免与清零', () => {
  const root = makeTempDir('ig-state-');
  try {
    const store = new StateStore(root);
    store.getOrCreateSession('g1@chatroom', '测试群', 'group');

    assert.equal(store.getChatImageGenCountToday('g1@chatroom'), 0);

    // 上限 2 次：前两次成功，第三次拒绝
    const r1 = store.reserveImageGenQuota('g1@chatroom', 2, false);
    assert.deepEqual(r1, { ok: true, used: 1, limit: 2, charged: true });
    const r2 = store.reserveImageGenQuota('g1@chatroom', 2, false);
    assert.deepEqual(r2, { ok: true, used: 2, limit: 2, charged: true });
    const r3 = store.reserveImageGenQuota('g1@chatroom', 2, false);
    assert.deepEqual(r3, { ok: false, used: 2, limit: 2, charged: false });

    // 管理员豁免不扣群次数且不受上限阻拦
    const rAdmin = store.reserveImageGenQuota('g1@chatroom', 2, true);
    assert.deepEqual(rAdmin, { ok: true, used: 2, limit: 2, charged: false });

    // 失败退还
    store.refundImageGenQuota('g1@chatroom', true);
    assert.equal(store.getChatImageGenCountToday('g1@chatroom'), 1);

    // 无限模式 (0) 仍允许预扣且累计显示
    const rUnlim = store.reserveImageGenQuota('g1@chatroom', 0, false);
    assert.equal(rUnlim.ok, true);
    assert.equal(rUnlim.used, 2);

    // 手动清零
    store.resetChatImageGenQuota('g1@chatroom');
    assert.equal(store.getChatImageGenCountToday('g1@chatroom'), 0);

    // 今日总计调用数
    store.recordImageGenCall();
    assert.equal(store.getBotUsage().imageGenCalls, 1);

    // 上限解析
    const igSettings = {
      enabled: true,
      detectThreshold: 0.72,
      timeoutSeconds: 120,
      maxConcurrent: 2,
      imageQuality: 'standard',
      defaultGroupDailyLimit: 5,
      defaultDirectDailyLimit: 0,
    };
    assert.equal(resolveChatImageGenDailyLimit({ name: 'g', chatId: 'g1', type: 'group', enabled: true }, igSettings), 5);
    assert.equal(resolveChatImageGenDailyLimit({ name: 'g', chatId: 'g1', type: 'group', enabled: true, imageGenDailyLimit: 0 }, igSettings), 0);
    assert.equal(resolveChatImageGenDailyLimit({ name: 'd', chatId: 'u1', type: 'direct', enabled: true }, igSettings), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('locateGeneratedImageFile 忽略 refs/ 并支持隔离挂载路径映射', () => {
  const root = makeTempDir('ig-loc-');
  const sandboxDir = path.join(root, 'ws');
  const privateHomeDir = path.join(root, 'home');
  try {
    fs.mkdirSync(path.join(sandboxDir, 'refs'), { recursive: true });
    fs.mkdirSync(path.join(privateHomeDir, '.gemini', 'antigravity', 'brain', 'cid1'), { recursive: true });

    const refImg = path.join(sandboxDir, 'refs', 'ref_1.png');
    fs.writeFileSync(refImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const outImg = path.join(sandboxDir, 'cat_out.png');
    fs.writeFileSync(outImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]));

    // 显式隔离路径映射
    const foundMapped = locateGeneratedImageFile({
      sandboxDir,
      privateHomeDir,
      isolatedWorkspaceMount: '/tmp/.agy-ns-jail/workspace',
      toolOutputs: ['Saved to /tmp/.agy-ns-jail/workspace/cat_out.png'],
      responseText: '',
    });
    assert.equal(path.resolve(foundMapped), path.resolve(outImg));

    // refs/ 中的参考图不应被误判为生成图
    const onlyRef = locateGeneratedImageFile({
      sandboxDir: path.join(root, 'empty-ws'),
      privateHomeDir,
      isolatedWorkspaceMount: null,
      toolOutputs: [`/tmp/.agy-ns-jail/workspace/refs/ref_1.png`],
      responseText: '',
    });
    assert.equal(onlyRef, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cleanOrphanedImageGenSandboxes 仅清理超龄临时目录并保留活跃目录', () => {
  const root = makeTempDir('ig-clean-');
  try {
    const oldTask = path.join(root, 'sandboxes', '.generate_image', 'old_task');
    const freshTask = path.join(root, 'sandboxes', '.generate_image', 'fresh_task');
    const oldHome = path.join(root, 'sandboxes', 'homes', 'imggen_old');
    const chatHome = path.join(root, 'sandboxes', 'homes', 'chat_keep');

    for (const d of [oldTask, freshTask, oldHome, chatHome]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'file.tmp'), 'abc');
    }

    const oldTime = new Date(Date.now() - 5 * 60 * 60 * 1000);
    fs.utimesSync(oldTask, oldTime, oldTime);
    fs.utimesSync(oldHome, oldTime, oldTime);
    fs.utimesSync(chatHome, oldTime, oldTime);

    const res = cleanOrphanedImageGenSandboxes(root, 2 * 60 * 60 * 1000);
    assert.equal(res.deletedDirs, 2);
    assert.equal(fs.existsSync(oldTask), false);
    assert.equal(fs.existsSync(oldHome), false);
    assert.equal(fs.existsSync(freshTask), true);
    assert.equal(fs.existsSync(chatHome), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
