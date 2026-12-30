import { spawn } from 'node:child_process';
import fs from 'node:fs';
import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import type { AgyClient } from './agyClient.js';
import type { AiStudioClient } from './aiStudioClient.js';
import { WORKBENCH_SYSTEM_PROMPT_MAX_CHARS } from './agyClient.js';
import type { AuthManager } from './authManager.js';
import type { BotEngine } from './botEngine.js';
import type { ConfigManager } from './config.js';
import type { GeminiDecisionClient } from './decisionClient.js';
import type { GeminiLiveClient } from './geminiLiveClient.js';
import type { BotLogger } from './logger.js';
import {
  extractIncomingSecretUpdates,
  mergeClientSettingsUpdate,
  redactSettingsForClient,
  upsertExternalSecrets,
} from './securityUtils.js';
import type { EffortLevel } from './types.js';
import {
  autoTagStickerImage,
  detectImageMimeFromMagic,
} from './stickerStore.js';
import { detectExecutableFile, type WxClient } from './wxClient.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const PUBLIC_STATIC_PATHS = new Set([
  '/login',
  '/login.html',
  '/login.js',
  '/theme-init.js',
  '/logo.jpg',
  '/favicon.ico',
]);

export function sanitizeNextPath(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
  if (trimmed.includes('\\') || /[\u0000-\u001f\u007f]/.test(trimmed)) return '/';
  const qIdx = trimmed.indexOf('?');
  const pathOnly = (qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed).toLowerCase();
  if (pathOnly === '/login' || pathOnly === '/login.html') return '/';
  return trimmed;
}

const CSP_HEADER_VALUE =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

export interface CreateServerOptions {
  requestProcessRestart?: () => void;
}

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
  geminiLive?: GeminiLiveClient,
  options?: CreateServerOptions,
) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  // 1. 全局安全响应头与 CSP (F-05)
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Content-Security-Policy', CSP_HEADER_VALUE);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // 2. 全局 Host 白名单拦截（防 DNS Rebinding, F-06）
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!auth.isAllowedHost(req)) {
      res.status(403).json({
        ok: false,
        error: '拒绝非法 Host 头访问',
      });
      return;
    }
    // 3. 写操作强制校验 Origin / Referer 同源 (F-06)
    if (MUTATING_METHODS.has(req.method.toUpperCase())) {
      const originCheck = auth.isValidOriginForMutation(req);
      if (!originCheck.ok) {
        res.status(403).json({
          ok: false,
          error: originCheck.reason || '拒绝跨源写请求',
        });
        return;
      }
    }
    next();
  });

  // 关联认证锁定告警到日志与安全事件
  auth.setOnLockoutCallback(({ ip, lockSeconds, strikes }) => {
    logger.warn(`[安全告警:auth_lockout] 连续密码错误触发账户级锁定 ${lockSeconds}s (第 ${strikes} 轮, 来源 ${ip})`);
    engine.recordSecurityAlert(
      'auth_lockout',
      `连续密码错误触发账户级安全锁定 ${lockSeconds} 秒（第 ${strikes} 轮）`,
      { detail: `来源 IP: ${ip}` },
    );
  });

  const safeSettings = () => redactSettingsForClient(config.getSettings(), config.rootDir);

  const publicDir = path.join(rootDir, 'public');

  // 独立登录页路由：已登录或本地免密时跳回目标页，未登录时下发 login.html 并确保 CSRF Cookie
  const serveLoginPage = (req: Request, res: Response) => {
    const safeNext = sanitizeNextPath(req.query.next);
    if (auth.isAuthenticated(req)) {
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, safeNext);
      return;
    }
    auth.ensureCsrfCookie(req, res);
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(publicDir, 'login.html'));
  };
  app.get('/login', serveLoginPage);
  app.get('/login.html', serveLoginPage);

  // 页面与静态资源严格鉴权拦截（未登录不得获取主控制台 HTML / JS / 资源）
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api/')) {
      next();
      return;
    }
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      next();
      return;
    }
    if (PUBLIC_STATIC_PATHS.has(req.path)) {
      next();
      return;
    }
    if (auth.isAuthenticated(req)) {
      next();
      return;
    }
    const accept = String(req.headers.accept || '').toLowerCase();
    const isHtmlEntry = req.path === '/' || req.path === '/index.html' || accept.includes('text/html');
    res.setHeader('Cache-Control', 'no-store');
    if (isHtmlEntry) {
      const nextPath = sanitizeNextPath(req.originalUrl);
      res.redirect(302, `/login?next=${encodeURIComponent(nextPath)}`);
      return;
    }
    res.status(401).json({
      ok: false,
      authRequired: true,
      error: '管理控制面需要登录验证',
    });
  });

  app.use(express.static(publicDir));

  // --- 公开鉴权端点 ---
  app.get('/api/auth/status', (req: Request, res: Response) => {
    res.json({ ok: true, ...auth.getStatus(req, res) });
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const loginCheck = auth.isValidOriginOrCsrfForLogin(req);
    if (!loginCheck.ok) {
      res.status(403).json({ ok: false, error: loginCheck.reason || '登录请求被拒绝' });
      return;
    }
    try {
      const password = String(req.body?.password ?? '');
      const result = await auth.loginWithPassword(req, res, password);
      res.json({ ok: true, ...result, status: auth.getStatus(req, res) });
    } catch (err) {
      res.status(401).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/passkey/login/verify', async (req: Request, res: Response) => {
    const loginCheck = auth.isValidOriginOrCsrfForLogin(req);
    if (!loginCheck.ok) {
      res.status(403).json({ ok: false, error: loginCheck.reason || '登录请求被拒绝' });
      return;
    }
    try {
      const ticket = String(req.body?.ticket ?? '');
      const assertion = req.body?.response;
      const result = await auth.verifyPasskeyLogin(req, res, ticket, assertion);
      res.json({ ok: true, authenticated: true, ...result, status: auth.getStatus(req, res) });
    } catch (err) {
      res.status(401).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    // 登出立即撤销服务端 jti，防止旧 Token 被重放 (F-09)
    if (auth.isAuthenticated(req) && !auth.validateCsrfToken(req)) {
      res.status(403).json({ ok: false, error: 'CSRF 校验失败' });
      return;
    }
    auth.revokeRequestToken(req);
    auth.clearSessionCookie(res);
    res.json({ ok: true });
  });

  // --- 访问鉴权与 CSRF 拦截中间件 ---
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (!auth.isAuthenticated(req)) {
      res.status(401).json({
        ok: false,
        authRequired: true,
        error: '管理控制面需要登录验证',
      });
      return;
    }
    // 对所有写操作强制校验 CSRF Token（即使开启 bypassLocal 也必须校验, F-06）
    if (MUTATING_METHODS.has(req.method.toUpperCase()) && !auth.validateCsrfToken(req)) {
      res.status(403).json({
        ok: false,
        error: '缺少或无效的 CSRF Token（X-CSRF-Token）',
      });
      return;
    }
    next();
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

  // 全量快照（脱敏 settings，严禁返回明文 API Key）
  app.get('/api/snapshot', (_req: Request, res: Response) => {
    res.json({
      snapshot: engine.getSnapshot(),
      settings: safeSettings(),
      personaPrompt: config.getPersonaPrompt(),
      personas: config.getAllPersonas(),
      logs: logger.getEntries(200),
    });
  });

  // 统计时间序列（4h / 1d / 7d）
  app.get('/api/metrics/timeseries', (req: Request, res: Response) => {
    const raw = String(req.query.range || '4h');
    const range = raw === '1d' || raw === '7d' ? raw : '4h';
    res.json({
      ok: true,
      ...engine.getMetricsTimeSeries(range),
    });
  });

  // Antigravity Usage Monitor 只读聚合报表
  app.get('/api/metrics/agy-monitor', async (req: Request, res: Response) => {
    try {
      const range = typeof req.query.range === 'string' ? req.query.range : '7d';
      const force = req.query.force === '1' || req.query.force === 'true';
      const report = await engine.getAgyMonitorReport(range, force);
      res.json({ ok: true, ...report });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // 测试 Antigravity Usage Monitor 连通性
  app.post('/api/metrics/agy-monitor/test', async (_req: Request, res: Response) => {
    try {
      const result = await engine.testAgyMonitorConnection();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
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
    const onWbTrace = (run: unknown) => sendEvent('workbench_trace', run);

    engine.on('state', onState);
    logger.on('log', onLog);
    engine.getWorkbenchManager().on('trace', onWbTrace);

    const heartbeat = setInterval(() => {
      res.write(': ping\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(heartbeat);
      engine.off('state', onState);
      logger.off('log', onLog);
      engine.getWorkbenchManager().off('trace', onWbTrace);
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

  app.post('/api/chats/:chatId/image-gen/reset', (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId || '')).trim();
      if (!chatId) {
        res.status(400).json({ ok: false, error: '缺少 chatId' });
        return;
      }
      const result = engine.resetChatImageGenQuota(chatId);
      res.json({ ok: true, ...result, snapshot: engine.getSnapshot() });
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

  // settings.json 读写（GET 脱敏密钥，PUT 执行 schema 白名单与只读路径保护）
  app.get('/api/settings', (_req: Request, res: Response) => {
    res.json({ ok: true, settings: safeSettings() });
  });

  app.put('/api/settings', async (req: Request, res: Response) => {
    try {
      const merged = mergeClientSettingsUpdate(config.getSettings(), req.body);
      const secretUpdates = extractIncomingSecretUpdates(req.body);
      if (Object.keys(secretUpdates).length > 0) {
        upsertExternalSecrets(rootDir, secretUpdates);
        // 同步清空 settings.json 中对应明文字段，确保密钥统一托管在 data/.env.secrets (0600)
        if (secretUpdates.decisionApiKey && merged.decision) merged.decision.apiKey = '';
        if (secretUpdates.aiStudioApiKey && merged.aiStudio) merged.aiStudio.apiKey = '';
        if (secretUpdates.geminiLiveApiKey && merged.geminiLive) merged.geminiLive.apiKey = '';
        if (secretUpdates.googleSafeBrowsingApiKey && merged.linkSafety) merged.linkSafety.googleSafeBrowsingApiKey = '';
        if (secretUpdates.cloudflareApiToken && merged.linkSafety) merged.linkSafety.cloudflareApiToken = '';
        if (secretUpdates.workbenchTelegramBotToken && merged.workbench?.notify) merged.workbench.notify.telegramBotToken = '';
        if (secretUpdates.workbenchServerChanKey && merged.workbench?.notify) merged.workbench.notify.serverChanKey = '';
      }
      config.saveSettings(merged);
      await engine.reloadConfig();
      res.json({ ok: true, settings: safeSettings(), snapshot: engine.getSnapshot() });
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
      if (key !== 'workbench' && !content.trim()) {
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
        settings: safeSettings(),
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

  app.get('/api/wx/update-check', (_req: Request, res: Response) => {
    res.json({ ok: true, status: engine.getWxUpdateStatus() });
  });

  app.post('/api/wx/update-check', async (_req: Request, res: Response) => {
    try {
      const status = await engine.checkWxUpdateNow();
      res.json({ ok: true, status });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/sessions/:chatId/toggle', async (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId));
      const enabled = Boolean(req.body?.enabled);
      await engine.setChatEnabled(chatId, enabled);
      res.json({ ok: true, settings: safeSettings(), snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.delete('/api/sessions/:chatId', async (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId));
      await engine.removeWatchChat(chatId);
      res.json({ ok: true, settings: safeSettings(), snapshot: engine.getSnapshot() });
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
      res.json({ ok: true, settings: safeSettings(), snapshot: engine.getSnapshot() });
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

  // Gemini Live 系列模型接入预留状态与连通性探测（零 RPD 配额消耗）
  app.get('/api/gemini-live/status', (_req: Request, res: Response) => {
    if (!geminiLive) {
      res.json({ ok: true, enabled: false, ready: false });
      return;
    }
    res.json({ ok: true, ...geminiLive.getStatusSummary() });
  });

  app.post('/api/gemini-live/test', async (req: Request, res: Response) => {
    if (!geminiLive) {
      res.status(501).json({ ok: false, error: 'Gemini Live 客户端未注入' });
      return;
    }
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const result = await geminiLive.testConnection({
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        proxyUrl: typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        customModel: typeof body.customModel === 'string' ? body.customModel : undefined,
        surface:
          body.surface === 'auto' ||
          body.surface === 'live_interactions' ||
          body.surface === 'bidi_generate_content'
            ? body.surface
            : undefined,
        thinkingLevel:
          body.thinkingLevel === 'minimal' ||
          body.thinkingLevel === 'low' ||
          body.thinkingLevel === 'medium' ||
          body.thinkingLevel === 'high'
            ? body.thinkingLevel
            : undefined,
        vadMode:
          body.vadMode === 'auto' || body.vadMode === 'manual' ? body.vadMode : undefined,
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
      requireApprovalForAutoExtract: settings.memory?.requireApprovalForAutoExtract !== false,
      allowGroupAutoMemory: settings.memory?.allowGroupAutoMemory === true,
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
        requireApprovalForAutoExtract: next.memory?.requireApprovalForAutoExtract !== false,
        allowGroupAutoMemory: next.memory?.allowGroupAutoMemory === true,
      };
      config.saveSettings(next);
      await engine.reloadConfig();
      res.json({ ok: true, enabled, settings: safeSettings(), snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/memory/approval-toggle', async (req: Request, res: Response) => {
    try {
      const next = structuredClone(config.getSettings());
      const curRequire = next.memory?.requireApprovalForAutoExtract !== false;
      const curAllowGroup = next.memory?.allowGroupAutoMemory === true;
      const requireApprovalForAutoExtract =
        typeof req.body?.requireApprovalForAutoExtract === 'boolean'
          ? req.body.requireApprovalForAutoExtract
          : !curRequire;
      const allowGroupAutoMemory =
        typeof req.body?.allowGroupAutoMemory === 'boolean'
          ? req.body.allowGroupAutoMemory
          : curAllowGroup;
      next.memory = {
        ...(next.memory || {}),
        enabled: next.memory?.enabled === true,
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
        requireApprovalForAutoExtract,
        allowGroupAutoMemory,
      };
      config.saveSettings(next);
      await engine.reloadConfig();
      res.json({
        ok: true,
        requireApprovalForAutoExtract,
        allowGroupAutoMemory,
        settings: safeSettings(),
        snapshot: engine.getSnapshot(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // 待审记忆候选队列接口 (F-03)
  app.get('/api/memory/pending', (req: Request, res: Response) => {
    const scope = typeof req.query.scope === 'string' && req.query.scope.trim() ? req.query.scope.trim() : undefined;
    const memStore = engine.getMemoryStore();
    res.json({
      ok: true,
      items: memStore.listPendingCandidates(scope),
    });
  });

  app.post('/api/memory/pending/:id/approve', (req: Request, res: Response) => {
    try {
      const pendingId = decodeURIComponent(String(req.params.id || ''));
      const memStore = engine.getMemoryStore();
      const memCfg = config.getSettings().memory;
      const body = req.body || {};
      const targetScope = typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : undefined;
      if (targetScope && targetScope.toLowerCase() === 'global') {
        res.status(400).json({ ok: false, error: '禁止将待审记忆审批写入全局核心记忆 (global)' });
        return;
      }
      const allowedScopes = new Set<string>();
      for (const c of config.getSettings().watchChats || []) {
        if (c?.chatId && c.chatId.toLowerCase() !== 'global') allowedScopes.add(c.chatId);
      }
      const snap = engine.getSnapshot?.();
      for (const c of snap?.watchChats || []) {
        if (c?.chatId && c.chatId.toLowerCase() !== 'global') allowedScopes.add(c.chatId);
      }
      const targetTier = body.tier === 'long_term' ? 'long_term' : body.tier === 'secondary' ? 'secondary' : undefined;
      const result = memStore.approvePendingCandidate(pendingId, {
        approvedBy: 'web_admin',
        overrideScope: targetScope,
        overrideScopeLabel: targetScope ? resolveMemoryScopeLabel(targetScope) : undefined,
        overrideTier: targetTier,
        overrideWeight: typeof body.weight === 'number' ? body.weight : undefined,
        maxEntries: memCfg?.maxEntriesPerChat ?? 100,
        allowedScopes,
      });
      res.json({
        ok: true,
        ...result,
        pending: memStore.listPendingCandidates(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/memory/pending/:id/reject', (req: Request, res: Response) => {
    try {
      const pendingId = decodeURIComponent(String(req.params.id || ''));
      const memStore = engine.getMemoryStore();
      const rejected = memStore.rejectPendingCandidate(pendingId, 'web_admin');
      res.json({
        ok: true,
        rejected,
        pending: memStore.listPendingCandidates(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/memory/:scope/revoke', (req: Request, res: Response) => {
    try {
      const scope = decodeURIComponent(String(req.params.scope || ''));
      if (!scope) {
        res.status(400).json({ ok: false, error: '缺少 scope 参数' });
        return;
      }
      const label = resolveMemoryScopeLabel(scope);
      const memStore = engine.getMemoryStore();
      const body = req.body || {};
      const removed = memStore.bulkRevokeEntries(scope, label, {
        authorId: typeof body.authorId === 'string' && body.authorId.trim() ? body.authorId.trim() : undefined,
        onlyAutoExtracted: body.onlyAutoExtracted === true,
      });
      res.json({
        ok: true,
        removed,
        entries: memStore.getEntries(scope),
        rawMarkdown: memStore.getRawDiary(scope, label),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // 离线 Dreaming 巩固日志、手动触发与一键回滚（必须放在 /api/memory/:scope 之前）
  app.get('/api/memory/dreaming/logs', (req: Request, res: Response) => {
    const limitRaw = Number(req.query.limit ?? 30);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, Math.floor(limitRaw)) : 30;
    const memStore = engine.getMemoryStore();
    res.json({
      ok: true,
      runs: memStore.listDreamingRuns(limit),
    });
  });

  app.post('/api/memory/dreaming/run', async (req: Request, res: Response) => {
    try {
      const targetScope =
        typeof req.body?.scope === 'string' && req.body.scope.trim() && req.body.scope.trim() !== 'all'
          ? req.body.scope.trim()
          : undefined;
      if (targetScope && targetScope.toLowerCase() === 'global') {
        res.status(400).json({ ok: false, error: 'global 核心记忆由管理员手工维护，不参与自动 Dreaming' });
        return;
      }
      if (typeof engine.runMemoryDreaming !== 'function') {
        res.status(503).json({ ok: false, error: '当前引擎实例不支持手动触发 Dreaming' });
        return;
      }
      const summary = await engine.runMemoryDreaming(targetScope);
      res.json({
        ok: true,
        summary,
        runs: engine.getMemoryStore().listDreamingRuns(30),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/memory/dreaming/:runId/rollback', (req: Request, res: Response) => {
    try {
      const runId = decodeURIComponent(String(req.params.runId || ''));
      const scope = String(req.body?.scope || '').trim();
      if (!runId || !scope) {
        res.status(400).json({ ok: false, error: '缺少 runId 或 scope 参数' });
        return;
      }
      const memStore = engine.getMemoryStore();
      memStore.rollbackDreamingScope(runId, scope);
      res.json({
        ok: true,
        runs: memStore.listDreamingRuns(30),
        pages: memStore.listScopePages(scope),
        entries: memStore.getEntries(scope),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/api/memory/:scope/page/:kind/:key', (req: Request, res: Response) => {
    try {
      const scope = decodeURIComponent(String(req.params.scope || 'global'));
      const kind = String(req.params.kind || '').trim() as 'index' | 'person' | 'topic' | 'recent';
      if (kind !== 'index' && kind !== 'person' && kind !== 'topic' && kind !== 'recent') {
        res.status(400).json({ ok: false, error: '非法的 Wiki 页面类型' });
        return;
      }
      const key = decodeURIComponent(String(req.params.key || kind));
      const detail = engine.getMemoryStore().getPageDetail(scope, kind, key);
      res.json({ ok: true, scope, ...detail });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.put('/api/memory/:scope/page/:kind/:key', (req: Request, res: Response) => {
    try {
      const scope = decodeURIComponent(String(req.params.scope || 'global'));
      const kind = String(req.params.kind || '').trim() as 'index' | 'person' | 'topic' | 'recent';
      if (kind !== 'index' && kind !== 'person' && kind !== 'topic' && kind !== 'recent') {
        res.status(400).json({ ok: false, error: '非法的 Wiki 页面类型' });
        return;
      }
      const key = decodeURIComponent(String(req.params.key || kind));
      const rawMarkdown = String(req.body?.rawMarkdown ?? '');
      const label = resolveMemoryScopeLabel(scope);
      const saved = engine.getMemoryStore().savePageMarkdown(scope, kind, key, rawMarkdown, label);
      res.json({
        ok: true,
        scope,
        kind,
        key,
        ...saved,
        pages: engine.getMemoryStore().listScopePages(scope),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.delete('/api/memory/:scope/page/:kind/:key', (req: Request, res: Response) => {
    try {
      const scope = decodeURIComponent(String(req.params.scope || 'global'));
      const kind = String(req.params.kind || '').trim() as 'index' | 'person' | 'topic' | 'recent';
      if (kind !== 'person' && kind !== 'topic') {
        res.status(400).json({ ok: false, error: '仅允许删除人物页或话题页' });
        return;
      }
      const key = decodeURIComponent(String(req.params.key || ''));
      const label = resolveMemoryScopeLabel(scope);
      const removed = engine.getMemoryStore().deletePage(scope, kind, key, label);
      if (!removed) {
        res.status(404).json({ ok: false, error: '未找到该 Wiki 页面' });
        return;
      }
      res.json({
        ok: true,
        pages: engine.getMemoryStore().listScopePages(scope),
        entries: engine.getMemoryStore().getEntries(scope),
      });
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
      pages: memStore.listScopePages(scope),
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
          approvedBy: 'web_admin',
          approvalStatus: 'approved',
          sourceChatId: scope,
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

  // ============================================================================
  // 机器人工作台（Workbench）审批、临时提权、沙箱文件浏览与强停接口
  // ============================================================================

  app.get('/api/workbench/state', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      workbench: engine.getWorkbenchManager().getSnapshot(),
      settings: safeSettings().workbench,
    });
  });

  app.get('/api/workbench/runs', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      runs: engine.getWorkbenchManager().listRunSummaries(),
    });
  });

  app.get('/api/workbench/runs/:runId', (req: Request, res: Response) => {
    const runId = String(req.params.runId || '');
    const run = engine.getWorkbenchManager().getRunRecord(runId);
    if (!run) {
      res.status(404).json({ ok: false, error: '未找到该工作台运行记录' });
      return;
    }
    res.json({ ok: true, run });
  });

  app.post('/api/workbench/passkey/options', async (req: Request, res: Response) => {
    try {
      const purpose = String(req.body?.purpose || '').trim();
      if (!purpose) {
        res.status(400).json({ ok: false, error: '缺少验证用途标识' });
        return;
      }
      const result = await auth.createStepUpPasskeyOptions(req, purpose);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/workbench/errors/clear', (_req: Request, res: Response) => {
    engine.getWorkbenchManager().clearRunErrors();
    res.json({
      ok: true,
      workbench: engine.getWorkbenchManager().getSnapshot(),
      snapshot: engine.getSnapshot(),
    });
  });

  app.post('/api/workbench/requests/:id/approve', async (req: Request, res: Response) => {
    try {
      const id = decodeURIComponent(String(req.params.id || ''));
      const body = req.body || {};
      const passkeyRes = await auth.verifyStepUpPasskey(
        String(body.passkeyChallengeId || ''),
        body.passkeyResponse,
        `approve:${id}`,
      );
      const wbCfg = config.getWorkbenchSettings();
      const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : wbCfg.defaultModel;
      const effort = (
        typeof body.effort === 'string' && ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(body.effort)
          ? body.effort
          : wbCfg.defaultEffort
      ) as EffortLevel;
      const durationMinutes = Number(body.durationMinutes) || wbCfg.defaultDurationMinutes;
      const maxTurns = Number(body.maxTurns) || wbCfg.defaultMaxTurns;
      const allowNetwork = Boolean(body.allowNetwork);

      const result = engine.approveWorkbenchRequest(id, {
        model,
        effort,
        durationMinutes,
        maxTurns,
        allowNetwork,
        approvedBy: `passkey:${passkeyRes.passkeyName}`,
      });
      res.json({
        ok: true,
        ...result,
        workbench: engine.getWorkbenchManager().getSnapshot(),
        snapshot: engine.getSnapshot(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/workbench/requests/:id/reject', (req: Request, res: Response) => {
    try {
      const id = decodeURIComponent(String(req.params.id || ''));
      const rejected = engine.getWorkbenchManager().rejectRequest(id, 'web_admin');
      res.json({
        ok: true,
        rejected,
        workbench: engine.getWorkbenchManager().getSnapshot(),
        snapshot: engine.getSnapshot(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/workbench/grants/manual', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const chatId = String(body.chatId || '').trim();
      if (!chatId) {
        res.status(400).json({ ok: false, error: '请选择一个私聊会话' });
        return;
      }
      const passkeyRes = await auth.verifyStepUpPasskey(
        String(body.passkeyChallengeId || ''),
        body.passkeyResponse,
        `manual_grant:${chatId}`,
      );
      const wbCfg = config.getWorkbenchSettings();
      const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : wbCfg.defaultModel;
      const effort = (
        typeof body.effort === 'string' && ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(body.effort)
          ? body.effort
          : wbCfg.defaultEffort
      ) as EffortLevel;
      const durationMinutes = Number(body.durationMinutes) || wbCfg.defaultDurationMinutes;
      const maxTurns = Number(body.maxTurns) || wbCfg.defaultMaxTurns;
      const allowNetwork = Boolean(body.allowNetwork);
      const triggerNow = Boolean(body.triggerNow);

      const grant = engine.createManualWorkbenchGrant({
        chatId,
        model,
        effort,
        durationMinutes,
        maxTurns,
        allowNetwork,
        triggerNow,
        approvedBy: `passkey:${passkeyRes.passkeyName}`,
      });
      res.json({
        ok: true,
        grant,
        workbench: engine.getWorkbenchManager().getSnapshot(),
        snapshot: engine.getSnapshot(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/workbench/grants/:chatId/extend', async (req: Request, res: Response) => {
    try {
      const chatId = String(req.params.chatId || '');
      const body = req.body || {};
      await auth.verifyStepUpPasskey(
        String(body.passkeyChallengeId || ''),
        body.passkeyResponse,
        `extend_grant:${chatId}`,
      );
      const extraMinutes = Number(body.extraMinutes) || 0;
      const extraTurns = Number(body.extraTurns) || 0;
      const grant = engine.getWorkbenchManager().extendGrant(chatId, extraMinutes, extraTurns);
      res.json({
        ok: true,
        grant,
        workbench: engine.getWorkbenchManager().getSnapshot(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/workbench/grants/:chatId/revoke', (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId || ''));
      const abortRunning = Boolean(req.body?.abortRunning);
      const revoked = engine.getWorkbenchManager().revokeGrant(chatId, abortRunning);
      res.json({
        ok: true,
        revoked,
        workbench: engine.getWorkbenchManager().getSnapshot(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/workbench/runs/:chatId/abort', (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId || ''));
      const aborted = engine.getWorkbenchManager().abortActiveRun(chatId);
      res.json({
        ok: true,
        aborted,
        workbench: engine.getWorkbenchManager().getSnapshot(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/api/workbench/sandboxes/:chatId/files', (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId || ''));
      const files = engine.getWorkbenchManager().listSandboxFiles(chatId);
      res.json({ ok: true, chatId, files });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/api/workbench/sandboxes/:chatId/files/download', (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId || ''));
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      if (!relPath) {
        res.status(400).json({ ok: false, error: '缺少 path 参数' });
        return;
      }
      const { absolutePath, filename } = engine
        .getWorkbenchManager()
        .resolveSandboxFileForDownload(chatId, relPath);
      res.download(absolutePath, filename);
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/workbench/sandboxes/:chatId/renew', async (req: Request, res: Response) => {
    try {
      const chatId = String(req.params.chatId || '');
      const body = req.body || {};
      await auth.verifyStepUpPasskey(
        String(body.passkeyChallengeId || ''),
        body.passkeyResponse,
        `renew_sandbox:${chatId}`,
      );
      const hours = body.hours !== undefined ? Number(body.hours) : undefined;
      const sandbox = engine.getWorkbenchManager().renewSandbox(chatId, hours);
      res.json({
        ok: true,
        sandbox,
        workbench: engine.getWorkbenchManager().getSnapshot(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.delete('/api/workbench/sandboxes/:chatId', (req: Request, res: Response) => {
    try {
      const chatId = decodeURIComponent(String(req.params.chatId || ''));
      const cleared = engine.getWorkbenchManager().clearSandbox(chatId);
      res.json({
        ok: true,
        cleared,
        workbench: engine.getWorkbenchManager().getSnapshot(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/api/workbench/system-prompt', (_req: Request, res: Response) => {
    const wbCfg = config.getWorkbenchSettings();
    const filePath = config.getSettings().persona.workbenchSystemPromptFile || 'prompts/workbench-system.md';
    res.json({
      ok: true,
      enabled: wbCfg.systemPromptEnabled !== false,
      filePath,
      content: config.getWorkbenchSystemPrompt(),
      maxChars: WORKBENCH_SYSTEM_PROMPT_MAX_CHARS,
    });
  });

  app.put('/api/workbench/system-prompt', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      if (body.content !== undefined) {
        const nextContent = String(body.content ?? '');
        if (nextContent.length > WORKBENCH_SYSTEM_PROMPT_MAX_CHARS) {
          res.status(400).json({
            ok: false,
            error: `工作台系统提示词超过上限 (${WORKBENCH_SYSTEM_PROMPT_MAX_CHARS} 字符)`,
          });
          return;
        }
        config.savePersonaPrompt(nextContent, 'workbench');
      }
      if (typeof body.enabled === 'boolean') {
        const merged = mergeClientSettingsUpdate(config.getSettings(), {
          workbench: { systemPromptEnabled: body.enabled },
        });
        config.saveSettings(merged);
      }
      await engine.reloadConfig();
      const wbCfg = config.getWorkbenchSettings();
      const filePath = config.getSettings().persona.workbenchSystemPromptFile || 'prompts/workbench-system.md';
      res.json({
        ok: true,
        enabled: wbCfg.systemPromptEnabled !== false,
        filePath,
        content: config.getWorkbenchSystemPrompt(),
        maxChars: WORKBENCH_SYSTEM_PROMPT_MAX_CHARS,
        personas: config.getAllPersonas(),
        settings: safeSettings(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/workbench/notify/test', async (_req: Request, res: Response) => {
    try {
      const results = await engine.getWorkbenchManager().testNotifications();
      res.json({ ok: true, results });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // ============================================================================
  // 系统维护：服务重启（Passkey 二次验证）
  // ============================================================================

  const ALLOWED_RESTART_PURPOSES = new Set(['system_restart:bot', 'system_restart:wx']);

  app.post('/api/system/passkey/options', async (req: Request, res: Response) => {
    try {
      const purpose = String(req.body?.purpose || '').trim();
      if (!ALLOWED_RESTART_PURPOSES.has(purpose)) {
        res.status(400).json({ ok: false, error: '不支持的验证用途标识' });
        return;
      }
      const result = await auth.createStepUpPasskeyOptions(req, purpose);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/system/restart', async (req: Request, res: Response) => {
    try {
      const target = String(req.body?.target || '').trim();
      if (target !== 'bot' && target !== 'wx') {
        res.status(400).json({ ok: false, error: '无效的重启目标（仅支持 bot 或 wx）' });
        return;
      }

      const purpose = `system_restart:${target}`;
      let verifiedBy = 'confirm';
      if (auth.hasPasskeys()) {
        const passkeyRes = await auth.verifyStepUpPasskey(
          String(req.body?.passkeyChallengeId || ''),
          req.body?.passkeyResponse,
          purpose,
        );
        verifiedBy = `passkey:${passkeyRes.passkeyName}`;
      } else if (req.body?.confirm !== true) {
        res.status(400).json({ ok: false, error: '缺少重启确认标记 (confirm: true)' });
        return;
      }

      if (target === 'bot') {
        logger.warn(`[系统维护] 管理员触发猫窝主程序优雅重启 (验证方式: ${verifiedBy})`);
        res.json({ ok: true, target: 'bot', restarting: true, verifiedBy });
        setTimeout(() => {
          if (options?.requestProcessRestart) {
            options.requestProcessRestart();
          } else {
            process.exit(0);
          }
        }, 300).unref();
        return;
      }

      // target === 'wx'：仅在存在 supervisord 配置的 Linux 环境中调用 supervisorctl 重启 wx-serve
      const supConf = '/etc/supervisor/conf.d/supervisord.conf';
      if (process.platform !== 'linux' || !fs.existsSync(supConf)) {
        res.status(400).json({
          ok: false,
          error: '当前运行环境不支持通过 supervisorctl 重启 wx-serve',
        });
        return;
      }
      logger.warn(`[系统维护] 管理员触发 wx-serve 重启 (验证方式: ${verifiedBy})`);
      const output = await new Promise<string>((resolve, reject) => {
        const child = spawn('supervisorctl', ['-c', supConf, 'restart', 'wx-serve'], {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { child.kill('SIGTERM'); } catch {}
            reject(new Error('supervisorctl 重启 wx-serve 超时 (30s)'));
          }
        }, 30000);
        child.stdout.setEncoding('utf-8');
        child.stderr.setEncoding('utf-8');
        child.stdout.on('data', (c: string) => { stdout += c; });
        child.stderr.on('data', (c: string) => { stderr += c; });
        child.on('error', (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        });
        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const text = (stdout + '\n' + stderr).trim();
          if (code === 0) resolve(text || 'wx-serve restarted');
          else reject(new Error(`supervisorctl 退出码 ${code}: ${text.slice(0, 300)}`));
        });
      });

      void engine.refreshWxIdentityAndChats().catch(() => undefined);
      res.json({ ok: true, target: 'wx', output, verifiedBy });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // ============================================================================
  // 表情包库管理（混合模式：同步微信收藏 + 上传本地图片/GIF + 自动识图打标）
  // ============================================================================

  const getStickerSettings = () => {
    const cur = config.getSettings().stickers;
    return {
      enabled: cur?.enabled !== false,
      cooldownSeconds: cur?.cooldownSeconds ?? 60,
      maxPerReply: cur?.maxPerReply ?? 1,
      autoTagOnImport: cur?.autoTagOnImport !== false,
    };
  };

  app.get('/api/stickers', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      settings: getStickerSettings(),
      items: engine.getStickerStore().list(),
    });
  });

  app.post('/api/stickers/sync', async (_req: Request, res: Response) => {
    try {
      const store = engine.getStickerStore();
      const sCfg = getStickerSettings();
      await wx.syncSavedStickers().catch(() => undefined);
      const saved = await wx.listSavedStickers();
      let imported = 0;
      let tagged = 0;

      for (const raw of saved) {
        const id = String(raw.id || raw.md5 || raw.contentId || '').trim();
        if (!id) continue;
        const existing = store.get(id);
        let previewFile = existing?.previewFile;
        let mime = 'image/png';

        if (!previewFile) {
          const tmpOut = path.join(store.cacheDir, `tmp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`);
          try {
            fs.mkdirSync(store.cacheDir, { recursive: true });
            await wx.downloadSavedSticker(id, tmpOut);
            if (fs.existsSync(tmpOut)) {
              const buf = fs.readFileSync(tmpOut);
              const detected = detectImageMimeFromMagic(buf);
              if (detected) {
                mime = detected.mime;
                previewFile = store.savePreviewFile(id, buf, detected.ext);
              }
              try { fs.unlinkSync(tmpOut); } catch {}
            }
          } catch {
            try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch {}
          }
        }

        let description = existing?.description || String(raw.caption || raw.description || '').trim();
        let mood = existing?.mood;
        let tags = existing?.tags || [];

        if (sCfg.autoTagOnImport && !existing && previewFile) {
          const fullPreview = store.resolvePreviewPath(previewFile);
          if (fullPreview) {
            const auto = await autoTagStickerImage(fullPreview, mime, aiStudio);
            if (auto) {
              description = auto.description;
              mood = auto.mood;
              tags = auto.tags;
              tagged += 1;
            }
          }
        }

        store.upsert({
          id,
          pack: typeof raw.pack === 'string' ? raw.pack : undefined,
          source: 'wx_saved',
          description: description || '微信收藏表情',
          mood,
          tags,
          previewFile,
        });
        if (!existing) imported += 1;
      }

      res.json({
        ok: true,
        totalWx: saved.length,
        imported,
        tagged,
        items: store.list(),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post(
    '/api/stickers/upload',
    express.json({ limit: '15mb' }),
    async (req: Request, res: Response) => {
      const store = engine.getStickerStore();
      let tmpFile: string | null = null;
      try {
        const body = req.body || {};
        const filename = String(body.filename || 'sticker.png').trim();
        const rawB64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/i, '').trim();
        if (!rawB64) {
          res.status(400).json({ ok: false, error: '缺少图片数据' });
          return;
        }
        const buf = Buffer.from(rawB64, 'base64');
        if (buf.length === 0 || buf.length > 10 * 1024 * 1024) {
          res.status(400).json({ ok: false, error: '图片大小需在 1B 到 10MB 之间' });
          return;
        }
        const detected = detectImageMimeFromMagic(buf);
        if (!detected) {
          res.status(400).json({ ok: false, error: '仅支持真实 PNG / JPG / GIF / WEBP 图片' });
          return;
        }

        fs.mkdirSync(store.cacheDir, { recursive: true });
        tmpFile = path.join(store.cacheDir, `upload_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${detected.ext}`);
        fs.writeFileSync(tmpFile, buf);

        const execReason = detectExecutableFile(tmpFile, filename, detected.mime);
        if (execReason) {
          res.status(400).json({ ok: false, error: `已拦截高风险文件: ${execReason}` });
          return;
        }

        const addRes = await wx.addStickerFromFile(tmpFile);
        const rawSticker = (addRes?.sticker || addRes?.item || addRes) as Record<string, unknown>;
        const stickerId = String(rawSticker?.id || rawSticker?.md5 || rawSticker?.contentId || '').trim();
        if (!stickerId) {
          throw new Error('wx stickers add 未返回有效的表情包 ID');
        }

        const previewFile = store.savePreviewFile(stickerId, buf, detected.ext);
        let description = typeof body.description === 'string' ? body.description.trim() : '';
        let mood = typeof body.mood === 'string' ? body.mood.trim() : '';
        let tags: string[] = Array.isArray(body.tags)
          ? body.tags.map((t: unknown) => String(t).trim()).filter(Boolean)
          : typeof body.tags === 'string'
            ? body.tags.split(/[,，\s]+/).map((t: string) => t.trim()).filter(Boolean)
            : [];

        const shouldAutoTag =
          (typeof body.autoTag === 'boolean' ? body.autoTag : getStickerSettings().autoTagOnImport) &&
          !description;
        if (shouldAutoTag) {
          const auto = await autoTagStickerImage(tmpFile, detected.mime, aiStudio);
          if (auto) {
            description = auto.description;
            if (!mood) mood = auto.mood;
            if (tags.length === 0) tags = auto.tags;
          }
        }

        const item = store.upsert({
          id: stickerId,
          source: 'uploaded',
          description: description || path.basename(filename, path.extname(filename)) || '上传表情包',
          mood: mood || undefined,
          tags,
          previewFile,
          enabled: true,
        });

        res.json({ ok: true, item, items: store.list() });
      } catch (err) {
        res.status(400).json({ ok: false, error: (err as Error).message });
      } finally {
        if (tmpFile) {
          try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
        }
      }
    },
  );

  app.patch('/api/stickers/:id', (req: Request, res: Response) => {
    try {
      const id = decodeURIComponent(String(req.params.id || ''));
      const body = req.body || {};
      const item = engine.getStickerStore().updateMeta(id, {
        description: typeof body.description === 'string' ? body.description : undefined,
        mood: typeof body.mood === 'string' ? body.mood : undefined,
        tags: Array.isArray(body.tags)
          ? body.tags
          : typeof body.tags === 'string'
            ? body.tags.split(/[,，\s]+/).filter(Boolean)
            : undefined,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      });
      res.json({ ok: true, item, items: engine.getStickerStore().list() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.delete('/api/stickers/:id', async (req: Request, res: Response) => {
    try {
      const id = decodeURIComponent(String(req.params.id || ''));
      const removeFromWx = req.query.removeFromWx === '1' || req.body?.removeFromWx === true;
      const store = engine.getStickerStore();
      const existing = store.get(id);
      if (!existing) {
        res.status(404).json({ ok: false, error: '未找到该表情包' });
        return;
      }
      if (removeFromWx) {
        await wx.removeSavedSticker(id).catch(() => undefined);
      }
      store.remove(id);
      res.json({ ok: true, items: store.list() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/api/stickers/:id/preview', (req: Request, res: Response) => {
    const id = decodeURIComponent(String(req.params.id || ''));
    const store = engine.getStickerStore();
    const item = store.get(id);
    if (!item || !item.previewFile) {
      res.status(404).end();
      return;
    }
    const full = store.resolvePreviewPath(item.previewFile);
    if (!full) {
      res.status(404).end();
      return;
    }
    res.sendFile(full);
  });

  app.post('/api/stickers/:id/test-send', async (req: Request, res: Response) => {
    try {
      const id = decodeURIComponent(String(req.params.id || ''));
      const chatId = String(req.body?.chatId || '').trim();
      if (!chatId) {
        res.status(400).json({ ok: false, error: '请选择目标会话' });
        return;
      }
      const store = engine.getStickerStore();
      const item = store.get(id);
      if (!item) {
        res.status(404).json({ ok: false, error: '未找到该表情包' });
        return;
      }
      await wx.sendSticker(chatId, item.id, { pack: item.pack });
      store.incrementUsed(item.id);
      res.json({ ok: true, items: store.list() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  // ============================================================================
  // 微信语音条回复测试（Gemini Live 文本转音频流 / Gemini 3.8 TTS -> wx --voice）
  // ============================================================================

  app.post('/api/voice/test-send', async (req: Request, res: Response) => {
    try {
      const chatId = String(req.body?.chatId || '').trim();
      const text = String(req.body?.text || '').trim();
      if (!chatId || !text) {
        res.status(400).json({ ok: false, error: '请选择目标会话并输入测试朗读文本' });
        return;
      }
      const result = await engine.synthesizeAndSendVoice(chatId, text);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  return app;
}
