import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import type { ConfigManager } from './config.js';
import type { BotLogger } from './logger.js';
import type { WxUpdateStatus } from './types.js';
import { WorkbenchNotifier } from './workbenchNotifier.js';

const execFileAsync = promisify(execFile);

export const WX_UPDATE_REPO = 'thisnick/agent-wechat';
export const WX_RELEASES_API_URL = `https://api.github.com/repos/${WX_UPDATE_REPO}/releases/latest`;
export const WX_RELEASES_PAGE_URL = `https://github.com/${WX_UPDATE_REPO}/releases`;
export const WX_UPDATE_CHECK_INTERVAL_MS = 3 * 60 * 60 * 1000;
const INITIAL_DELAY_MS = 15 * 1000;

export function parseSemver(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const m = /(?:^|[\s/])(?:wx\s+)?v?(\d+)\.(\d+)\.(\d+)/i.exec(raw.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * 比较两个版本号（返回 >0 表示 a 新于 b，<0 表示 a 旧于 b，0 表示相等）。
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

interface GithubLatestRelease {
  tag_name?: string;
  name?: string;
  published_at?: string;
  html_url?: string;
}

export class WxUpdateChecker {
  private readonly config: ConfigManager;
  private readonly logger: BotLogger;
  private readonly notifier: WorkbenchNotifier;
  private readonly onChange?: () => void;
  private readonly stateFile: string;

  private status: WxUpdateStatus;
  private initialTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private inFlight: Promise<WxUpdateStatus> | null = null;

  constructor(config: ConfigManager, logger: BotLogger, onChange?: () => void) {
    this.config = config;
    this.logger = logger;
    this.notifier = new WorkbenchNotifier(config, logger);
    this.onChange = onChange;
    this.stateFile = path.join(config.rootDir, 'data', 'wx-update-check.json');
    this.status = this.loadState();
  }

  private loadState(): WxUpdateStatus {
    const empty: WxUpdateStatus = {
      repo: WX_UPDATE_REPO,
      currentVersion: null,
      latestTag: null,
      latestVersion: null,
      publishedAt: null,
      releaseUrl: WX_RELEASES_PAGE_URL,
      hasUpdate: false,
      lastCheckedAt: null,
      lastError: null,
      lastNotifiedTag: null,
    };
    try {
      if (!fs.existsSync(this.stateFile)) return empty;
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf-8')) as Partial<WxUpdateStatus>;
      return {
        ...empty,
        ...raw,
        repo: WX_UPDATE_REPO,
        releaseUrl: typeof raw.releaseUrl === 'string' && raw.releaseUrl ? raw.releaseUrl : WX_RELEASES_PAGE_URL,
      };
    } catch {
      return empty;
    }
  }

  private saveState(): void {
    try {
      const dir = path.dirname(this.stateFile);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(this.status, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      this.logger.warn(`[wx-cli 更新检查] 状态持久化失败: ${(err as Error).message}`);
    }
  }

  getStatus(): WxUpdateStatus {
    return { ...this.status };
  }

  start(): void {
    this.stop();
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.checkNow();
    }, INITIAL_DELAY_MS);
    this.initialTimer.unref?.();

    this.intervalTimer = setInterval(() => {
      void this.checkNow();
    }, WX_UPDATE_CHECK_INTERVAL_MS);
    this.intervalTimer.unref?.();
    this.logger.info('[wx-cli 更新检查] 已启动定时检查（每 3 小时检查一次 thisnick/agent-wechat Releases）');
  }

  stop(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  private async readLocalVersion(): Promise<string | null> {
    const wxBin = this.config.getSettings().wx?.binPath?.trim() || 'wx';
    try {
      const { stdout, stderr } = await execFileAsync(wxBin, ['--version'], {
        timeout: 10_000,
        windowsHide: true,
      });
      const text = `${stdout || ''}\n${stderr || ''}`.trim();
      const parsed = parseSemver(text);
      return parsed ? parsed.join('.') : null;
    } catch (err) {
      this.logger.warn(`[wx-cli 更新检查] 读取本地版本失败 (${wxBin} --version): ${(err as Error).message}`);
      return null;
    }
  }

  private resolveProxyUrl(): string {
    const s = this.config.getSettings();
    return (
      s.decision?.proxyUrl?.trim() ||
      s.aiStudio?.proxyUrl?.trim() ||
      process.env.HTTPS_PROXY?.trim() ||
      process.env.HTTP_PROXY?.trim() ||
      ''
    );
  }

  async checkNow(): Promise<WxUpdateStatus> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runCheck().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runCheck(): Promise<WxUpdateStatus> {
    const checkedAt = Date.now();
    const currentVersion = await this.readLocalVersion();
    const proxyUrl = this.resolveProxyUrl();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let dispatcher: ProxyAgent | undefined;
    try {
      const fetchOpts: Record<string, unknown> = {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'gemini-wechat-wx-update-checker',
        },
        signal: controller.signal,
      };
      if (proxyUrl) {
        dispatcher = new ProxyAgent(proxyUrl);
        fetchOpts.dispatcher = dispatcher;
      }

      const res = await undiciFetch(WX_RELEASES_API_URL, fetchOpts as Parameters<typeof undiciFetch>[1]);
      if (!res.ok) {
        const text = (await res.text()).slice(0, 200);
        throw new Error(`GitHub API HTTP ${res.status}: ${text}`);
      }
      const data = (await res.json()) as GithubLatestRelease;
      const latestTag = (data.tag_name || data.name || '').trim() || null;
      const parsedLatest = parseSemver(latestTag);
      const latestVersion = parsedLatest ? parsedLatest.join('.') : null;
      const publishedAt = data.published_at || null;
      const releaseUrl = data.html_url || WX_RELEASES_PAGE_URL;

      const hasUpdate = Boolean(
        currentVersion && latestVersion && compareSemver(latestVersion, currentVersion) > 0,
      );

      const shouldNotify = Boolean(hasUpdate && latestTag && this.status.lastNotifiedTag !== latestTag);

      this.status = {
        ...this.status,
        currentVersion,
        latestTag,
        latestVersion,
        publishedAt,
        releaseUrl,
        hasUpdate,
        lastCheckedAt: checkedAt,
        lastError: null,
      };

      if (hasUpdate) {
        const datePart = publishedAt ? `，发布时间 ${publishedAt}` : '';
        this.logger.warn(
          `[wx-cli 更新检查] 发现新版本 ${latestTag}（当前 ${currentVersion}${datePart}）: ${releaseUrl}`,
        );
        if (shouldNotify && latestTag) {
          this.status.lastNotifiedTag = latestTag;
          void this.notifier
            .sendAlert({
              title: `[wx-cli 更新] 发现新版本 ${latestTag}`,
              body:
                `当前版本：wx ${currentVersion}\n` +
                `最新版本：${latestTag}\n` +
                (publishedAt ? `发布时间：${publishedAt}\n` : '') +
                `发布页面：${releaseUrl}`,
            })
            .catch(() => undefined);
        }
      } else {
        this.logger.info(
          `[wx-cli 更新检查] 当前已是最新版本（本地 ${currentVersion || '未知'} / 远端 ${latestTag || '未知'}）`,
        );
      }

      this.saveState();
      this.onChange?.();
      return this.getStatus();
    } catch (err) {
      const msg = (err as Error).message;
      this.status = {
        ...this.status,
        currentVersion: currentVersion ?? this.status.currentVersion,
        lastCheckedAt: checkedAt,
        lastError: msg,
      };
      this.logger.warn(`[wx-cli 更新检查] 检查失败: ${msg}`);
      this.saveState();
      this.onChange?.();
      return this.getStatus();
    } finally {
      clearTimeout(timer);
      if (dispatcher) {
        void dispatcher.close().catch(() => undefined);
      }
    }
  }
}
