import { ProxyAgent } from 'undici';
import type { ConfigManager } from './config.js';
import type { BotLogger } from './logger.js';

export interface WorkbenchPushMessage {
  title: string;
  body: string;
}

export interface WorkbenchPushChannelResult {
  channel: 'telegram' | 'serverchan';
  attempted: boolean;
  ok: boolean;
  error?: string;
}

/**
 * 工作台外部提醒推送器（严格仅推送通知，绝不包含免登审批链接或敏感密钥）：
 * - 可选 Telegram Bot (`sendMessage`)
 * - 可选方糖 Server酱 (`sctapi.ftqq.com/<sendKey>.send`)
 */
export class WorkbenchNotifier {
  private readonly config: ConfigManager;
  private readonly logger: BotLogger;

  constructor(config: ConfigManager, logger: BotLogger) {
    this.config = config;
    this.logger = logger;
  }

  private resolveConsoleLink(): string {
    const wb = this.config.getWorkbenchSettings();
    const custom = wb.notify?.consolePublicUrl?.trim();
    if (custom) return custom;
    const hosts = this.config.getSettings().webUi.auth?.allowedHosts;
    if (hosts && hosts.length > 0) {
      const h = hosts[0];
      if (h && !h.startsWith('127.0.0.1') && !h.startsWith('localhost')) {
        return `https://${h}`;
      }
    }
    return '';
  }

  async sendAlert(msg: WorkbenchPushMessage): Promise<WorkbenchPushChannelResult[]> {
    const wb = this.config.getWorkbenchSettings();
    const notify = wb.notify || {};
    const secrets = this.config.getEffectiveSecrets();
    const consoleUrl = this.resolveConsoleLink();
    const fullBody = consoleUrl ? `${msg.body}\n\n控制台入口：${consoleUrl}` : msg.body;

    const results: WorkbenchPushChannelResult[] = [];

    if (notify.telegramEnabled) {
      const token = secrets.workbenchTelegramBotToken?.trim() || '';
      const chatId = notify.telegramChatId?.trim() || '';
      if (!token || !chatId) {
        results.push({
          channel: 'telegram',
          attempted: false,
          ok: false,
          error: '未配置 Telegram Bot Token 或 Chat ID',
        });
      } else {
        const res = await this.sendTelegram(token, chatId, `${msg.title}\n\n${fullBody}`, notify.telegramProxyUrl);
        results.push(res);
      }
    }

    if (notify.serverChanEnabled) {
      const sendKey = secrets.workbenchServerChanKey?.trim() || '';
      if (!sendKey) {
        results.push({
          channel: 'serverchan',
          attempted: false,
          ok: false,
          error: '未配置方糖 Server酱 SendKey',
        });
      } else {
        const res = await this.sendServerChan(sendKey, msg.title, fullBody);
        results.push(res);
      }
    }

    return results;
  }

  private async sendTelegram(
    token: string,
    chatId: string,
    text: string,
    overrideProxyUrl?: string,
  ): Promise<WorkbenchPushChannelResult> {
    const proxyUrl =
      overrideProxyUrl?.trim() ||
      this.config.getSettings().decision?.proxyUrl?.trim() ||
      process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      '';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
      const fetchOpts: Record<string, unknown> = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: text.slice(0, 3800),
          disable_web_page_preview: true,
        }),
        signal: controller.signal,
      };
      if (proxyUrl) {
        fetchOpts.dispatcher = new ProxyAgent(proxyUrl);
      }
      const res = await fetch(url, fetchOpts as RequestInit);
      if (!res.ok) {
        const errText = (await res.text()).slice(0, 240);
        this.logger.warn(`[WorkbenchNotifier] Telegram 推送失败 HTTP ${res.status}: ${errText}`);
        return { channel: 'telegram', attempted: true, ok: false, error: `HTTP ${res.status}: ${errText}` };
      }
      return { channel: 'telegram', attempted: true, ok: true };
    } catch (err) {
      const e = (err as Error).message;
      this.logger.warn(`[WorkbenchNotifier] Telegram 推送异常: ${e}`);
      return { channel: 'telegram', attempted: true, ok: false, error: e };
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendServerChan(
    sendKey: string,
    title: string,
    desp: string,
  ): Promise<WorkbenchPushChannelResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const url = `https://sctapi.ftqq.com/${encodeURIComponent(sendKey)}.send`;
      const body = new URLSearchParams({
        title: title.slice(0, 120),
        desp: desp.slice(0, 16000),
      });
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
        body: body.toString(),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = (await res.text()).slice(0, 240);
        this.logger.warn(`[WorkbenchNotifier] 方糖推送失败 HTTP ${res.status}: ${errText}`);
        return { channel: 'serverchan', attempted: true, ok: false, error: `HTTP ${res.status}: ${errText}` };
      }
      const json = (await res.json().catch(() => ({}))) as { code?: number; message?: string };
      if (typeof json.code === 'number' && json.code !== 0) {
        const errMsg = json.message || `code=${json.code}`;
        this.logger.warn(`[WorkbenchNotifier] 方糖推送返回错误: ${errMsg}`);
        return { channel: 'serverchan', attempted: true, ok: false, error: errMsg };
      }
      return { channel: 'serverchan', attempted: true, ok: true };
    } catch (err) {
      const e = (err as Error).message;
      this.logger.warn(`[WorkbenchNotifier] 方糖推送异常: ${e}`);
      return { channel: 'serverchan', attempted: true, ok: false, error: e };
    } finally {
      clearTimeout(timer);
    }
  }
}
