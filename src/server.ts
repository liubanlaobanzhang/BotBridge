import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import type { AgyClient } from './agyClient.js';
import type { AiStudioClient } from './aiStudioClient.js';
import type { AuthManager } from './authManager.js';
import type { BotEngine } from './botEngine.js';
import type { ConfigManager } from './config.js';
import type { GeminiDecisionClient } from './decisionClient.js';
import type { BotLogger } from './logger.js';
import type { Settings } from './types.js';
import type { WxClient } from './wxClient.js';

export function createServer(
  rootDir: string,
  config: ConfigManager,
  logger: BotLogger,
  wx: WxClient,
  agy: AgyClient,
  decision: GeminiDecisionClient,
  aiStudio: AiStudioClient,
  auth: AuthManager,
  engine: BotEngine,
) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  const publicDir = path.join(rootDir, 'public');
  app.use(express.static(publicDir));

  // --- 公开鉴权端点 ---
  app.get('/api/auth/status', (req: Request, res: Response) => {
    res.json({ ok: true, ...auth.getStatus(req) });
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    try {
      const password = String(req.body?.password ?? '');
      const result = await auth.loginWithPassword(req, res, password);
      res.json({ ok: true, ...result, status: auth.getStatus(req) });
    } catch (err) {
      res.status(401).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/passkey/login/verify', async (req: Request, res: Response) => {
    try {
      const ticket = String(req.body?.ticket ?? '');
      const assertion = req.body?.response;
      const result = await auth.verifyPasskeyLogin(req, res, ticket, assertion);
      res.json({ ok: true, authenticated: true, ...result, status: auth.getStatus(req) });
    } catch (err) {
      res.status(401).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/logout', (_req: Request, res: Response) => {
    auth.clearSessionCookie(res);
    res.json({ ok: true });
  });

  // --- 远程访问鉴权拦截中间件（本地连接自动放行，远程连接需通过密码 + Passkey 2FA，Token 有效期 3 小时） ---
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (auth.isAuthenticated(req)) {
      next();
      return;
    }
    res.status(401).json({
      ok: false,
      authRequired: true,
      error: '远程访问需要登录验证（Token 有效期 3 小时）',
    });
  });

  // --- 受保护的安全配置端点（密码管理 + Passkey 绑定/删除） ---
  app.post('/api/auth/password', (req: Request, res: Response) => {
    try {
      const newPassword = String(req.body?.newPassword ?? '');
      const currentPassword =
        req.body?.currentPassword !== undefined ? String(req.body.currentPassword) : undefined;
      auth.setPassword(newPassword, currentPassword);
      res.json({ ok: true, status: auth.getStatus(req) });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/passkey/register/options', async (req: Request, res: Response) => {
    try {
      const result = await auth.createPasskeyRegistrationOptions(req);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/passkey/register/verify', async (req: Request, res: Response) => {
    try {
      const challengeId = String(req.body?.challengeId ?? '');
      const name = typeof req.body?.name === 'string' ? req.body.name : undefined;
      const item = await auth.verifyPasskeyRegistration(challengeId, req.body?.response, name);
      res.json({ ok: true, passkey: { id: item.id, name: item.name, createdAt: item.createdAt }, status: auth.getStatus(req) });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.delete('/api/auth/passkey/:id', (req: Request, res: Response) => {
    try {
      const id = decodeURIComponent(String(req.params.id));
      auth.deletePasskey(id);
      res.json({ ok: true, status: auth.getStatus(req) });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // 全量快照
  app.get('/api/snapshot', (_req: Request, res: Response) => {
    res.json({
      snapshot: engine.getSnapshot(),
      settings: config.getSettings(),
      personaPrompt: config.getPersonaPrompt(),
      personas: config.getAllPersonas(),
      logs: logger.getEntries(200),
    });
  });

  // SSE 实时推送
  app.get('/api/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    sendEvent('state', engine.getSnapshot());

    const onState = (snapshot: unknown) => sendEvent('state', snapshot);
    const onLog = (entry: unknown) => sendEvent('log', entry);

    engine.on('state', onState);
    logger.on('log', onLog);

    const heartbeat = setInterval(() => {
      res.write(': ping\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(heartbeat);
      engine.off('state', onState);
      logger.off('log', onLog);
    });
  });

  // 启停控制
  app.post('/api/bot/start', async (_req: Request, res: Response) => {
    try {
      await engine.start();
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bot/stop', (_req: Request, res: Response) => {
    engine.stop();
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.post('/api/bot/refresh-wx', async (_req: Request, res: Response) => {
    try {
      await engine.refreshWxIdentityAndChats();
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // 微信会话列表（供仪表盘一键添加监听）
  app.get('/api/wx/chats', async (_req: Request, res: Response) => {
    try {
      const chats = await wx.listChats(100);
      res.json({ ok: true, items: chats });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // 获取 agy 可用模型列表
  app.get('/api/agy/models', async (req: Request, res: Response) => {
    try {
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const items = await agy.listModels(force);
      res.json({ ok: true, items, current: config.getSettings().agy.model });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // settings.json 读写
  app.get('/api/settings', (_req: Request, res: Response) => {
    res.json({ ok: true, settings: config.getSettings() });
  });

  app.put('/api/settings', async (req: Request, res: Response) => {
    try {
      const next = req.body as Settings;
      config.saveSettings(next);
      await engine.reloadConfig();
      res.json({ ok: true, settings: config.getSettings(), snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // 人设提示词读写（支持按 agy / dsh / 自定义模型 ID 分别管理）
  app.get('/api/persona', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      filePath: config.getSettings().persona.systemPromptFile,
      content: config.getPersonaPrompt(),
      personas: config.getAllPersonas(),
    });
  });

  app.put('/api/persona', async (req: Request, res: Response) => {
    try {
      const key = String(req.body?.key || 'agy').trim() || 'agy';
      const content = String(req.body?.content ?? '');
      if (!content.trim()) {
        res.status(400).json({ ok: false, error: '人设提示词不能为空' });
        return;
      }
      const saved = config.savePersonaPrompt(content, key);
      await engine.reloadConfig();
      res.json({
        ok: true,
        saved,
        content: saved.content,
        personas: config.getAllPersonas(),
        settings: config.getSettings(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // 会话手动操作
  app.post('/api/sessions/:chatId/compact', async (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId));
      const session = await engine.manualCompact(chatId);
      res.json({ ok: true, session });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/sessions/:chatId/rotate', async (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId));
      const session = await engine.manualRotate(chatId);
      res.json({ ok: true, session });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/sessions/:chatId/send', async (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId));
      const text = String(req.body?.text ?? '').trim();
      if (!text) {
        res.status(400).json({ ok: false, error: '发送内容不能为空' });
        return;
      }
      await engine.manualSendMessage(chatId, text);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/api/sessions/:chatId/history', (req: Request, res: Response) => {
    const chatId = decodeURIComponent(String(req.params.chatId));
    const limit = Number(req.query.limit) || 50;
    res.json({ ok: true, items: engine.getChatHistory(chatId, limit) });
  });

  app.get('/api/sessions/:chatId/members', async (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId));
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const items = await engine.getChatMembers(chatId, force);
      res.json({ ok: true, items });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/cache/cleanup', (_req: Request, res: Response) => {
    try {
      const result = engine.runCacheCleanupNow();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/sessions/:chatId/toggle', async (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId));
      const enabled = Boolean(req.body?.enabled);
      await engine.setChatEnabled(chatId, enabled);
      res.json({ ok: true, settings: config.getSettings(), snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.delete('/api/sessions/:chatId', async (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId));
      await engine.removeWatchChat(chatId);
      res.json({ ok: true, settings: config.getSettings(), snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/sessions/:chatId/model', (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId));
      const modelOverride = String(req.body?.modelOverride ?? '');
      const effortOverride =
        typeof req.body?.effortOverride === 'string' ? req.body.effortOverride : undefined;
      engine.setChatModelOverride(
        chatId,
        modelOverride,
        effortOverride as '' | 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined,
      );
      res.json({ ok: true, settings: config.getSettings(), snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/alerts/clear', (_req: Request, res: Response) => {
    engine.clearSecurityAlerts();
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.post('/api/logs/clear', (_req: Request, res: Response) => {
    logger.clear();
    res.json({ ok: true });
  });

  // 测试 Gemini Decision API 连通性（默认 5000ms 超时）
  app.post('/api/decision/test', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as { apiKey?: string; proxyUrl?: string; model?: string };
      const result = await decision.testConnection({
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        proxyUrl: typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // 刷新账户剩余用量 (agy usage)
  app.post('/api/usage/refresh', async (_req: Request, res: Response) => {
    try {
      const usage = await engine.refreshAccountUsage();
      res.json({ ok: true, accountUsage: usage, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // 手动切换主对话后端 (agy <-> dsh <-> aistudio)
  app.post('/api/backend/switch', async (req: Request, res: Response) => {
    try {
      const target = req.body?.backend;
      if (target !== 'agy' && target !== 'dsh' && target !== 'aistudio') {
        res.status(400).json({ ok: false, error: 'backend 必须是 "agy"、"dsh" 或 "aistudio"' });
        return;
      }
      await engine.switchBackend(target, '仪表盘手动切换');
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // 测试 AI Studio API 连通性
  app.post('/api/aistudio/test', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as { apiKey?: string; proxyUrl?: string; model?: string };
      const result = await aiStudio.testConnection({
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        proxyUrl: typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // 长期记忆 (diary.md) 管理接口
  const resolveMemoryScopeLabel = (scope: string): string => {
    if (scope === 'global') return '全局核心记忆';
    const found = config.getSettings().watchChats.find((c) => c.chatId === scope);
    return found?.name || scope;
  };

  app.get('/api/memory/scopes', (_req: Request, res: Response) => {
    const memStore = engine.getMemoryStore();
    const settings = config.getSettings();
    const seen = new Set<string>();
    const countTiers = (scope: string) => {
      const entries = memStore.getEntries(scope);
      let longTermCount = 0;
      let secondaryCount = 0;
      for (const e of entries) {
        if ((e.tier || 'long_term') === 'secondary') secondaryCount += 1;
        else longTermCount += 1;
      }
      return { count: entries.length, longTermCount, secondaryCount };
    };
    const globalCounts = countTiers('global');
    const scopes: Array<{
      scope: string;
      label: string;
      count: number;
      longTermCount: number;
      secondaryCount: number;
      filePath: string;
    }> = [
      {
        scope: 'global',
        label: '全局核心记忆 (global)',
        ...globalCounts,
        filePath: memStore.getDiaryFilePath('global'),
      },
    ];
    seen.add('global');
    for (const c of settings.watchChats) {
      if (!c.chatId || seen.has(c.chatId)) continue;
      seen.add(c.chatId);
      const counts = countTiers(c.chatId);
      scopes.push({
        scope: c.chatId,
        label: `${c.name || c.chatId} (${c.type === 'group' ? '群聊' : '私聊'})`,
        ...counts,
        filePath: memStore.getDiaryFilePath(c.chatId),
      });
    }
    res.json({
      ok: true,
      enabled: settings.memory?.enabled === true,
      scopes,
    });
  });

  app.post('/api/memory/toggle', async (req: Request, res: Response) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      const next = structuredClone(config.getSettings());
      next.memory = {
        ...(next.memory || {}),
        enabled,
        scanIntervalSeconds: next.memory?.scanIntervalSeconds ?? 120,
        dailyOrganizeEnabled: next.memory?.dailyOrganizeEnabled !== false,
        memorizeThreshold: next.memory?.memorizeThreshold ?? 0.67,
        secondaryMemorizeThreshold: next.memory?.secondaryMemorizeThreshold ?? 0.43,
        secondaryTtlHours: next.memory?.secondaryTtlHours ?? 72,
        maxEntriesPerChat: next.memory?.maxEntriesPerChat ?? 100,
        maxGlobalEntries: next.memory?.maxGlobalEntries ?? 100,
        coreInjectCount: next.memory?.coreInjectCount ?? 10,
        recallTopK: next.memory?.recallTopK ?? 4,
        autoExtractProvider: next.memory?.autoExtractProvider ?? 'aistudio_first',
      };
      config.saveSettings(next);
      await engine.reloadConfig();
      res.json({ ok: true, enabled, settings: config.getSettings(), snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/api/memory/:scope', (req: Request, res: Response) => {
    const scope = decodeURIComponent(String(req.params.scope || 'global'));
    const label = resolveMemoryScopeLabel(scope);
    const memStore = engine.getMemoryStore();
    res.json({
      ok: true,
      scope,
      label,
      filePath: memStore.getDiaryFilePath(scope),
      entries: memStore.getEntries(scope),
      rawMarkdown: memStore.getRawDiary(scope, label),
    });
  });

  app.post('/api/memory/:scope/entries', (req: Request, res: Response) => {
    try {
      const scope = decodeURIComponent(String(req.params.scope || 'global'));
      const label = resolveMemoryScopeLabel(scope);
      const memStore = engine.getMemoryStore();
      const memCfg = config.getSettings().memory;
      const maxEntries =
        scope === 'global'
          ? memCfg?.maxGlobalEntries ?? 100
          : memCfg?.maxEntriesPerChat ?? 100;
      const body = req.body || {};
      const tags = Array.isArray(body.tags)
        ? body.tags.map((t: unknown) => String(t).trim()).filter(Boolean)
        : String(body.tags || '')
            .split(/[,，]/)
            .map((t) => t.trim())
            .filter(Boolean);
      const tier = body.tier === 'secondary' ? 'secondary' : 'long_term';
      const ttlHours =
        body.ttlHours !== undefined && Number.isFinite(Number(body.ttlHours)) && Number(body.ttlHours) > 0
          ? Number(body.ttlHours)
          : memCfg?.secondaryTtlHours ?? 72;
      const saved = memStore.upsertEntry(
        scope,
        label,
        {
          id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined,
          tier,
          ttlHours,
          content: String(body.content || ''),
          subject: typeof body.subject === 'string' ? body.subject : undefined,
          tags,
          weight: Number(body.weight) || (tier === 'secondary' ? 2 : 3),
        },
        maxEntries,
      );
      res.json({
        ok: true,
        ...saved,
        entries: memStore.getEntries(scope),
        rawMarkdown: memStore.getRawDiary(scope, label),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/memory/:scope/entries/:id/promote', (req: Request, res: Response) => {
    try {
      const scope = decodeURIComponent(String(req.params.scope || 'global'));
      const entryId = decodeURIComponent(String(req.params.id || ''));
      const label = resolveMemoryScopeLabel(scope);
      const memStore = engine.getMemoryStore();
      const entry = memStore.promoteEntry(scope, label, entryId);
      if (!entry) {
        res.status(404).json({ ok: false, error: '未找到该记忆条目' });
        return;
      }
      res.json({
        ok: true,
        entry,
        entries: memStore.getEntries(scope),
        rawMarkdown: memStore.getRawDiary(scope, label),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.delete('/api/memory/:scope/entries/:id', (req: Request, res: Response) => {
    try {
      const scope = decodeURIComponent(String(req.params.scope || 'global'));
      const entryId = decodeURIComponent(String(req.params.id || ''));
      const label = resolveMemoryScopeLabel(scope);
      const memStore = engine.getMemoryStore();
      const removed = memStore.deleteEntry(scope, label, entryId);
      if (!removed) {
        res.status(404).json({ ok: false, error: '未找到该记忆条目' });
        return;
      }
      res.json({
        ok: true,
        entries: memStore.getEntries(scope),
        rawMarkdown: memStore.getRawDiary(scope, label),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.put('/api/memory/:scope/raw', (req: Request, res: Response) => {
    try {
      const scope = decodeURIComponent(String(req.params.scope || 'global'));
      const label = resolveMemoryScopeLabel(scope);
      const memStore = engine.getMemoryStore();
      const rawMarkdown = String(req.body?.rawMarkdown ?? '');
      const entries = memStore.saveRawDiary(scope, label, rawMarkdown);
      res.json({
        ok: true,
        entries,
        rawMarkdown: memStore.getRawDiary(scope, label),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  return app;
}
