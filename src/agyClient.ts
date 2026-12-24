import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ConfigManager } from './config.js';
import type { BotLogger } from './logger.js';

export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface AgyPromptResult {
  conversationId: string;
  status: string;
  response: string;
  durationSeconds: number;
  usage: AgyUsage;
  permissionWallNotice?: string;
  hotMounted?: boolean;
}

export interface AgyPromptOptions {
  prompt: string;
  conversationId?: string | null;
  jsonSchema?: Record<string, unknown>;
  timeoutSeconds?: number;
  overrideModel?: string;
  overrideEffort?: string;
  ephemeral?: boolean;
}

export class ContextLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextLimitError';
  }
}

export class QuotaExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExhaustedError';
  }
}

export interface AgyModelInfo {
  id: string;
  label: string;
}

const PERMISSION_WALL_RE =
  /(permission\s+denied|not\s+permitted|blocked\s+by\s+(policy|permission|sandbox)|tool.*(denied|rejected)|被权限.*拦|权限.*拒绝|无权(限|调用)|沙箱.*限制)/i;

const QUOTA_EXHAUSTED_RE =
  /quota.{0,25}(exhaust|exceed|limit|reach|zero|empty)|rate.?limit|429|weekly.?limit|five.?hour.?limit|5-hour.?limit|out of (credits|quota)|insufficient.?quota|usage.?limit/i;

const CONTEXT_LIMIT_RE =
  /context.{0,20}(length|limit|full|exceeded|window)|token.{0,20}(limit|exceeded)|too many tokens|maximum context/i;

function sanitizePrompt(prompt: string): string {
  return prompt.length > 22000
    ? prompt.slice(0, 22000) + '\n[提示：输入过长已截断]'
    : prompt;
}

interface PendingTurn {
  startedAt: number;
  timer: NodeJS.Timeout;
  resolve: (res: AgyPromptResult) => void;
  reject: (err: Error) => void;
}

/**
 * 常驻热挂载的 agy stream-json 子进程会话：
 * 进程启动后立即完成语言服务初始化（event=init），后续每轮直接经 stdin 发送 NDJSON，
 * 实现 0ms 进程冷启动并复用 Prompt Cache。
 */
export class AgyHotSession {
  readonly model: string;
  readonly effort: string;
  private readonly binPath: string;
  private readonly sandboxDir: string;
  private readonly disableSlashCommands: boolean;
  private readonly printTimeoutSeconds: number;
  private readonly permFile: string | null;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuf = '';
  private stderrBuf = '';
  private _conversationId: string | null = null;
  private _ready = false;
  private _disposed = false;
  private _turnsSent = 0;
  private prevOutputTokens = 0;
  private initPromise: Promise<string> | null = null;
  private initResolve: ((convId: string) => void) | null = null;
  private initReject: ((err: Error) => void) | null = null;
  private pendingTurn: PendingTurn | null = null;

  constructor(opts: {
    binPath: string;
    sandboxDir: string;
    model: string;
    effort: string;
    disableSlashCommands: boolean;
    printTimeoutSeconds: number;
    permFile: string | null;
    resumeConversationId?: string | null;
  }) {
    this.binPath = opts.binPath;
    this.sandboxDir = opts.sandboxDir;
    this.model = opts.model;
    this.effort = opts.effort;
    this.disableSlashCommands = opts.disableSlashCommands;
    this.printTimeoutSeconds = opts.printTimeoutSeconds;
    this.permFile = opts.permFile;
    this._conversationId = opts.resumeConversationId || null;
  }

  get conversationId(): string | null {
    return this._conversationId;
  }

  get turnsSent(): number {
    return this._turnsSent;
  }

  isAlive(): boolean {
    return !this._disposed && this.proc !== null && !this.proc.killed && this.proc.exitCode === null;
  }

  isReady(): boolean {
    return this.isAlive() && this._ready;
  }

  isBusy(): boolean {
    return this.pendingTurn !== null;
  }

  start(initTimeoutMs = 30000): Promise<string> {
    if (this.initPromise) return this.initPromise;
    if (this._disposed) {
      return Promise.reject(new Error('AgyHotSession 已销毁'));
    }

    const args: string[] = [
      '--sandbox',
      '--model',
      this.model,
      '--effort',
      this.effort,
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
    ];
    if (this.permFile) {
      args.push('--settings', this.permFile);
    }
    if (this.disableSlashCommands) {
      args.push('--disable-slash-commands');
    }
    if (this.printTimeoutSeconds > 0) {
      args.push('--print-timeout', `${this.printTimeoutSeconds}s`);
    }
    if (this._conversationId) {
      args.push('--conversation', this._conversationId);
    }

    this.initPromise = new Promise<string>((resolve, reject) => {
      this.initResolve = resolve;
      this.initReject = reject;

      const initTimer = setTimeout(() => {
        if (!this._ready) {
          this.dispose();
          reject(new Error(`agy 热挂载初始化超时 (${Math.round(initTimeoutMs / 1000)}s)`));
        }
      }, initTimeoutMs);

      const wrappedResolve = (cid: string) => {
        clearTimeout(initTimer);
        resolve(cid);
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(initTimer);
        reject(err);
      };
      this.initResolve = wrappedResolve;
      this.initReject = wrappedReject;

      const inheritSilentConhost =
        process.platform === 'win32' && process.env.BOT_SILENT_CONHOST === '1';
      const child = spawn(this.binPath, args, {
        cwd: this.sandboxDir,
        shell: false,
        windowsHide: !inheritSilentConhost,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = child;
      child.stdout.setEncoding('utf-8');
      child.stderr.setEncoding('utf-8');

      child.stdout.on('data', (chunk: string) => {
        this.stdoutBuf += chunk;
        let idx: number;
        while ((idx = this.stdoutBuf.indexOf('\n')) >= 0) {
          const line = this.stdoutBuf.slice(0, idx).trim();
          this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
          if (line) this.handleLine(line);
        }
      });

      child.stderr.on('data', (chunk: string) => {
        this.stderrBuf += chunk;
        if (this.stderrBuf.length > 8000) {
          this.stderrBuf = this.stderrBuf.slice(-4000);
        }
      });

      child.on('error', (err) => {
        this.failAll(new Error(`agy 热进程启动失败: ${err.message}`));
      });

      child.on('close', (code) => {
        const tail = this.stderrBuf.trim().slice(-400);
        this.proc = null;
        this._ready = false;
        if (QUOTA_EXHAUSTED_RE.test(tail)) {
          this.failAll(new QuotaExhaustedError(`agy 账户额度已用尽: ${tail}`));
        } else if (CONTEXT_LIMIT_RE.test(tail)) {
          this.failAll(new ContextLimitError(`agy 上下文已满: ${tail}`));
        } else {
          this.failAll(new Error(`agy 热进程已退出 (code=${code})${tail ? `: ${tail}` : ''}`));
        }
      });
    });

    return this.initPromise;
  }

  private failAll(err: Error): void {
    if (this.initReject && !this._ready) {
      const rj = this.initReject;
      this.initReject = null;
      this.initResolve = null;
      rj(err);
    }
    if (this.pendingTurn) {
      const turn = this.pendingTurn;
      this.pendingTurn = null;
      clearTimeout(turn.timer);
      turn.reject(err);
    }
  }

  private handleLine(line: string): void {
    if (!line.startsWith('{')) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const evt = String(obj.event || '');
    if (evt === 'init') {
      const cid = typeof obj.conversation_id === 'string' ? obj.conversation_id : this._conversationId;
      if (cid) this._conversationId = cid;
      this._ready = true;
      if (this.initResolve) {
        const rs = this.initResolve;
        this.initResolve = null;
        this.initReject = null;
        rs(this._conversationId || '');
      }
      return;
    }

    if (evt === 'result') {
      const turn = this.pendingTurn;
      if (!turn) return;
      this.pendingTurn = null;
      clearTimeout(turn.timer);

      const resObj = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as {
        conversation_id?: string;
        status?: string;
        response?: string;
        error?: string;
        duration_seconds?: number;
        usage?: AgyUsage;
      };

      const errText = String(resObj.error || '');
      const respText = String(resObj.response || '').trim();
      const combined = `${errText}\n${this.stderrBuf}\n${respText}`;
      const status = String(resObj.status || 'SUCCESS');

      if (status !== 'SUCCESS' || errText) {
        if (QUOTA_EXHAUSTED_RE.test(combined)) {
          turn.reject(new QuotaExhaustedError(`agy 账户额度已用尽: ${combined.slice(0, 400)}`));
          return;
        }
        if (CONTEXT_LIMIT_RE.test(combined)) {
          turn.reject(new ContextLimitError(`agy 上下文已满: ${combined.slice(0, 400)}`));
          return;
        }
        turn.reject(new Error(`agy 热会话返回异常 (${status}): ${(errText || respText || this.stderrBuf).slice(0, 400)}`));
        return;
      }

      if (resObj.conversation_id) {
        this._conversationId = resObj.conversation_id;
      }

      const rawUsage = resObj.usage || {};
      const curOut = rawUsage.output_tokens ?? 0;
      const deltaOut = curOut >= this.prevOutputTokens ? curOut - this.prevOutputTokens : curOut;
      this.prevOutputTokens = curOut;
      const curInput = rawUsage.input_tokens ?? 0;

      const permMatch = combined.match(PERMISSION_WALL_RE);
      this.stderrBuf = '';

      turn.resolve({
        conversationId: this._conversationId || resObj.conversation_id || '',
        status,
        response: respText,
        durationSeconds: (Date.now() - turn.startedAt) / 1000,
        usage: {
          input_tokens: curInput,
          output_tokens: deltaOut,
          thinking_tokens: rawUsage.thinking_tokens,
          cache_read_tokens: rawUsage.cache_read_tokens,
          total_tokens: curInput + deltaOut,
        },
        permissionWallNotice: permMatch ? permMatch[0] : undefined,
        hotMounted: true,
      });
    }
  }

  async sendTurn(prompt: string, timeoutSeconds = 90): Promise<AgyPromptResult> {
    if (!this._ready) {
      await this.start();
    }
    if (!this.isAlive() || !this.proc) {
      throw new Error('agy 热进程已断开');
    }
    if (this.pendingTurn) {
      throw new Error('agy 热进程当前正忙');
    }

    const safePrompt = sanitizePrompt(prompt);
    const payload = JSON.stringify({
      event: 'user',
      message: {
        role: 'user',
        content: safePrompt,
      },
    });

    this._turnsSent += 1;
    const timeoutMs = Math.max(15, timeoutSeconds + 20) * 1000;

    return new Promise<AgyPromptResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingTurn) {
          this.pendingTurn = null;
          this.dispose();
          reject(new Error(`agy 热会话调用超时 (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);

      this.pendingTurn = {
        startedAt: Date.now(),
        timer,
        resolve,
        reject,
      };

      try {
        this.proc!.stdin.write(payload + '\n', 'utf-8');
      } catch (err) {
        this.pendingTurn = null;
        clearTimeout(timer);
        this.dispose();
        reject(new Error(`写入 agy 热进程 stdin 失败: ${(err as Error).message}`));
      }
    });
  }

  dispose(): void {
    this._disposed = true;
    this._ready = false;
    const p = this.proc;
    this.proc = null;
    if (p) {
      try {
        p.stdin.end();
      } catch {
        // ignore
      }
      try {
        if (!p.killed) p.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.failAll(new Error('agy 热进程已关闭'));
  }
}

export class AgyClient {
  private readonly config: ConfigManager;
  private readonly logger: BotLogger;
  private modelsCache: { fetchedAt: number; items: AgyModelInfo[] } | null = null;
  private primarySession: AgyHotSession | null = null;
  private serverRunning = false;
  private usageInFlight: Promise<{
    groups: Array<{
      name: string;
      description?: string;
      buckets: Array<{
        id: string;
        name: string;
        window: string;
        remainingFraction: number;
        resetTime?: string | null;
        description?: string | null;
      }>;
    }>;
    geminiExhausted: boolean;
  }> | null = null;

  constructor(config: ConfigManager, logger: BotLogger) {
    this.config = config;
    this.logger = logger;
  }

  isHotMounted(): boolean {
    return Boolean(this.primarySession?.isReady());
  }

  isSharedServerRunning(): boolean {
    return this.serverRunning;
  }

  async ensureSharedServerRunning(): Promise<boolean> {
    const agy = this.config.getSettings().agy;
    if (agy.useSharedServer === false) {
      this.serverRunning = false;
      return false;
    }
    const sandboxDir = this.ensureSandboxDir();
    try {
      const st = await this.execAgy(['server', 'status'], sandboxDir, 8000);
      if (st.code === 0 && /status:\s*running/i.test(st.stdout)) {
        this.serverRunning = true;
        return true;
      }
      const startRes = await this.execAgy(['server', 'start'], sandboxDir, 15000);
      this.serverRunning =
        startRes.code === 0 || /already running|started/i.test(`${startRes.stdout}\n${startRes.stderr}`);
      if (this.serverRunning) {
        this.logger.info('已启动共享 agy server 后台守护服务');
      }
      return this.serverRunning;
    } catch (err) {
      this.logger.warn(`检查/启动共享 agy server 失败（不影响 stream-json 热挂载）: ${(err as Error).message}`);
      this.serverRunning = false;
      return false;
    }
  }

  async listModels(forceRefresh = false): Promise<AgyModelInfo[]> {
    if (
      !forceRefresh &&
      this.modelsCache &&
      Date.now() - this.modelsCache.fetchedAt < 10 * 60 * 1000
    ) {
      return this.modelsCache.items;
    }
    const sandboxDir = this.ensureSandboxDir();
    const res = await this.execAgy(['models'], sandboxDir, 25000);
    if (res.code !== 0 && !res.stdout.trim()) {
      throw new Error(`agy models 执行失败 (code=${res.code}): ${res.stderr.slice(0, 300)}`);
    }
    const items: AgyModelInfo[] = [];
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || /^fetching/i.test(line)) continue;
      const parts = line.split(/\t+/);
      const id = (parts[0] || '').trim();
      const label = (parts[1] || id).trim();
      if (
        id &&
        /^[a-z0-9._-]+$/i.test(id) &&
        !/orchestrator/i.test(id) &&
        !/orchestrator/i.test(label)
      ) {
        items.push({ id, label });
      }
    }
    if (items.length > 0) {
      this.modelsCache = { fetchedAt: Date.now(), items };
    }
    return items;
  }

  ensureSandboxDir(): string {
    const agy = this.config.getSettings().agy;
    const dir = this.config.resolvePath(agy.sandboxDir || '.agy-sandbox');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  ensurePermissionsSettingsFile(): string | null {
    const agy = this.config.getSettings().agy;
    const allow = Array.isArray(agy.allowedMcpTools) ? agy.allowedMcpTools.filter(Boolean) : [];
    const deny = Array.isArray(agy.deniedMcpTools) ? agy.deniedMcpTools.filter(Boolean) : [];
    const filePath = path.join(this.config.rootDir, 'data', 'agy-mcp-permissions.json');
    if (allow.length === 0 && deny.length === 0) {
      if (fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch {
          // ignore
        }
      }
      return null;
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const payload = {
      permissions: {
        allow,
        deny,
      },
    };
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
    return filePath;
  }

  createHotSession(opts?: {
    conversationId?: string | null;
    overrideModel?: string;
    overrideEffort?: string;
    timeoutSeconds?: number;
  }): AgyHotSession {
    const agy = this.config.getSettings().agy;
    const sandboxDir = this.ensureSandboxDir();
    const model = opts?.overrideModel?.trim() || agy.model || 'gemini-helium-low';
    const effort = opts?.overrideEffort?.trim() || agy.effort || 'low';
    const timeoutSec = opts?.timeoutSeconds ?? agy.printTimeoutSeconds ?? 90;
    const permFile = this.ensurePermissionsSettingsFile();

    return new AgyHotSession({
      binPath: agy.binPath,
      sandboxDir,
      model,
      effort,
      disableSlashCommands: agy.disableSlashCommands !== false,
      printTimeoutSeconds: timeoutSec,
      permFile,
      resumeConversationId: opts?.conversationId || null,
    });
  }

  async warmupSession(opts?: {
    conversationId?: string | null;
    overrideModel?: string;
    overrideEffort?: string;
  }): Promise<boolean> {
    const agy = this.config.getSettings().agy;
    if (agy.hotMount === false) return false;

    const model = opts?.overrideModel?.trim() || agy.model || 'gemini-helium-low';
    const effort = opts?.overrideEffort?.trim() || agy.effort || 'low';
    const targetConvId = opts?.conversationId || null;

    if (
      this.primarySession &&
      this.primarySession.isAlive() &&
      this.primarySession.model === model &&
      this.primarySession.effort === effort &&
      ((targetConvId && this.primarySession.conversationId === targetConvId) ||
        (!targetConvId && this.primarySession.turnsSent === 0))
    ) {
      if (!this.primarySession.isReady()) {
        try {
          await this.primarySession.start();
        } catch {
          return false;
        }
      }
      return this.primarySession.isReady();
    }

    this.closeHotSession();
    const session = this.createHotSession({
      conversationId: targetConvId,
      overrideModel: model,
      overrideEffort: effort,
    });
    this.primarySession = session;
    try {
      await session.start();
      return session.isReady();
    } catch (err) {
      if (this.primarySession === session) {
        this.primarySession = null;
      }
      session.dispose();
      this.logger.warn(`agy 热挂载预热失败: ${(err as Error).message}`);
      return false;
    }
  }

  closeHotSession(): void {
    if (this.primarySession) {
      const s = this.primarySession;
      this.primarySession = null;
      s.dispose();
    }
  }

  async runPrompt(options: AgyPromptOptions): Promise<AgyPromptResult> {
    const agy = this.config.getSettings().agy;
    const timeoutSec = options.timeoutSeconds ?? agy.printTimeoutSeconds ?? 90;
    const model = options.overrideModel?.trim() || agy.model || 'gemini-helium-low';
    const effort = options.overrideEffort?.trim() || agy.effort || 'low';

    const useHotMount =
      agy.hotMount !== false && !options.jsonSchema && !options.ephemeral;

    if (useHotMount) {
      const targetConvId = options.conversationId || null;
      const canReuse =
        this.primarySession &&
        this.primarySession.isAlive() &&
        !this.primarySession.isBusy() &&
        this.primarySession.model === model &&
        this.primarySession.effort === effort &&
        ((targetConvId && this.primarySession.conversationId === targetConvId) ||
          (!targetConvId && this.primarySession.turnsSent === 0));

      if (!canReuse) {
        this.closeHotSession();
        this.primarySession = this.createHotSession({
          conversationId: targetConvId,
          overrideModel: model,
          overrideEffort: effort,
          timeoutSeconds: timeoutSec,
        });
      }

      const active = this.primarySession!;
      try {
        return await active.sendTurn(options.prompt, timeoutSec);
      } catch (err) {
        if (err instanceof QuotaExhaustedError || err instanceof ContextLimitError) {
          throw err;
        }
        // 热进程意外断开时自动销毁，下一轮重新热挂
        if (this.primarySession === active && !active.isAlive()) {
          this.primarySession = null;
        }
        throw err;
      }
    }

    return this.runOneShotPrompt(options, model, effort, timeoutSec);
  }

  private async runOneShotPrompt(
    options: AgyPromptOptions,
    model: string,
    effort: string,
    timeoutSec: number,
  ): Promise<AgyPromptResult> {
    const agy = this.config.getSettings().agy;
    const sandboxDir = this.ensureSandboxDir();

    // 严格遵守安全约束：强制 --sandbox、禁用 slash commands、在独立空沙箱目录运行、永不传 --dangerously-skip-permissions
    const args: string[] = [
      '--sandbox',
      '--model',
      model,
      '--effort',
      effort,
      '--output-format',
      'json',
    ];

    const permFile = this.ensurePermissionsSettingsFile();
    if (permFile) {
      args.push('--settings', permFile);
    }

    if (agy.disableSlashCommands !== false) {
      args.push('--disable-slash-commands');
    }

    if (timeoutSec > 0) {
      args.push('--print-timeout', `${timeoutSec}s`);
    }

    if (options.conversationId) {
      args.push('--conversation', options.conversationId);
    }

    if (options.jsonSchema) {
      args.push('--json-schema', JSON.stringify(options.jsonSchema));
    }

    args.push('-p', sanitizePrompt(options.prompt));

    const raw = await this.execAgy(args, sandboxDir, (timeoutSec + 20) * 1000);
    const parsed = this.parseJsonOutput(raw.stdout, raw.stderr, raw.code);

    const responseText = (parsed.response ?? '').trim();
    if (!parsed.conversation_id) {
      throw new Error(`agy 未返回 conversation_id: ${raw.stdout.slice(0, 300)}`);
    }

    const combinedOut = `${raw.stderr}\n${responseText}`;
    const permMatch = combinedOut.match(PERMISSION_WALL_RE);

    return {
      conversationId: parsed.conversation_id,
      status: parsed.status || 'SUCCESS',
      response: responseText,
      durationSeconds: parsed.duration_seconds ?? 0,
      usage: parsed.usage ?? {},
      permissionWallNotice: permMatch ? permMatch[0] : undefined,
      hotMounted: false,
    };
  }

  async compactConversation(conversationId: string): Promise<string> {
    // 压缩前先释放当前热进程，避免句柄冲突；压缩完成后由调用方或下轮无缝重连
    this.closeHotSession();
    const sandboxDir = this.ensureSandboxDir();
    const args = ['conversations', 'compact', '--yes', conversationId];
    const res = await this.execAgy(args, sandboxDir, 60000);
    if (res.code !== 0) {
      throw new Error(`agy conversations compact 失败 (code=${res.code}): ${(res.stderr || res.stdout).slice(0, 400)}`);
    }
    return (res.stdout || res.stderr).trim();
  }

  async getAccountUsage(exhaustedThreshold = 0.001): Promise<{
    groups: Array<{
      name: string;
      description?: string;
      buckets: Array<{
        id: string;
        name: string;
        window: string;
        remainingFraction: number;
        resetTime?: string | null;
        description?: string | null;
      }>;
    }>;
    geminiExhausted: boolean;
  }> {
    if (this.usageInFlight) {
      return this.usageInFlight;
    }
    const task = (async () => {
      const sandboxDir = this.ensureSandboxDir();
      const res = await this.execAgy(['usage', '--json'], sandboxDir, 20000);
      if (res.code !== 0) {
        throw new Error(`agy usage 失败 (code=${res.code}): ${(res.stderr || res.stdout).slice(0, 300)}`);
      }
      const parsed = this.parseJsonOutput(res.stdout, res.stderr, res.code) as {
        command?: {
          data?: {
            groups?: Array<{
              name: string;
              description?: string;
              buckets?: Array<{
                id: string;
                name: string;
                window: string;
                remaining_fraction?: number;
                reset_time?: string | null;
                description?: string | null;
              }>;
            }>;
          };
        };
      };

      const rawGroups = parsed.command?.data?.groups ?? [];
      const groups = rawGroups.map((g) => ({
        name: g.name,
        description: g.description,
        buckets: (g.buckets ?? []).map((b) => ({
          id: b.id,
          name: b.name,
          window: b.window,
          remainingFraction: typeof b.remaining_fraction === 'number' ? b.remaining_fraction : 1,
          resetTime: b.reset_time ?? null,
          description: b.description ?? null,
        })),
      }));

      const geminiGroup = groups.find((g) => /gemini/i.test(g.name));
      const geminiExhausted = Boolean(
        geminiGroup?.buckets.some((b) => b.remainingFraction <= exhaustedThreshold),
      );

      return { groups, geminiExhausted };
    })();

    this.usageInFlight = task;
    try {
      return await task;
    } finally {
      if (this.usageInFlight === task) {
        this.usageInFlight = null;
      }
    }
  }

  private execAgy(
    args: string[],
    cwd: string,
    timeoutMs: number,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const agy = this.config.getSettings().agy;
    const inheritSilentConhost =
      process.platform === 'win32' && process.env.BOT_SILENT_CONHOST === '1';
    return new Promise((resolve, reject) => {
      const child = spawn(agy.binPath, args, {
        cwd,
        shell: false,
        windowsHide: !inheritSilentConhost,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdin.end();

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGTERM');
          reject(new Error(`agy 调用超时 (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);

      child.stdout.setEncoding('utf-8');
      child.stderr.setEncoding('utf-8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });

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
        resolve({ code, stdout, stderr });
      });
    });
  }

  private parseJsonOutput(
    stdout: string,
    stderr: string,
    code: number | null,
  ): {
    conversation_id?: string;
    status?: string;
    response?: string;
    duration_seconds?: number;
    usage?: AgyUsage;
    error?: string;
  } {
    const combined = `${stdout}\n${stderr}`;
    if (QUOTA_EXHAUSTED_RE.test(combined) && code !== 0) {
      throw new QuotaExhaustedError(`agy 账户额度已用尽: ${combined.slice(0, 400)}`);
    }

    if (CONTEXT_LIMIT_RE.test(combined) && code !== 0) {
      throw new ContextLimitError(`agy 上下文已满: ${combined.slice(0, 400)}`);
    }

    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (line.startsWith('{') && line.endsWith('}')) {
        try {
          const obj = JSON.parse(line);
          if (obj.error && /context|token/i.test(String(obj.error))) {
            throw new ContextLimitError(String(obj.error));
          }
          if (code !== 0 && obj.status && obj.status !== 'SUCCESS') {
            throw new Error(`agy 返回异常状态 (${obj.status}): ${obj.error || obj.response || stderr}`);
          }
          return obj;
        } catch (err) {
          if (err instanceof ContextLimitError) throw err;
        }
      }
    }

    try {
      const obj = JSON.parse(stdout.trim());
      return obj;
    } catch {
      this.logger.warn(`agy 输出非标准 JSON (code=${code})`, { detail: combined.slice(0, 500) });
      throw new Error(`agy 执行失败 (code=${code}): ${(stderr || stdout).slice(0, 400)}`);
    }
  }
}

/**
 * 全局预热共享「快反副槽位池」：
 * 始终在后台保活 N 个零轮次热挂载 agy stream-json 子进程。
 * 当某会话主 AGY 正在生成且收到高优消息（@我 / 私聊）时，直接从池中秒取热槽位并发回复，
 * 用完立即销毁并在后台补齐新的预热槽位。
 */
export class AgyFastReplyPool {
  private readonly agy: AgyClient;
  private readonly config: ConfigManager;
  private readonly logger: BotLogger;
  private idleSlots: AgyHotSession[] = [];
  private busyCount = 0;
  private disposed = false;

  constructor(agy: AgyClient, config: ConfigManager, logger: BotLogger) {
    this.agy = agy;
    this.config = config;
    this.logger = logger;
  }

  getTargetSize(): number {
    const s = this.config.getSettings();
    if (s.agy.hotMount === false || s.concurrency?.enabled === false) return 0;
    const raw = Number(s.concurrency?.fastReplyPoolSize ?? 1);
    return Math.max(0, Math.min(4, Number.isFinite(raw) ? Math.floor(raw) : 1));
  }

  getStatus(): { targetSize: number; readyCount: number; busyCount: number } {
    this.pruneDead();
    return {
      targetSize: this.getTargetSize(),
      readyCount: this.idleSlots.filter((s) => s.isReady()).length,
      busyCount: this.busyCount,
    };
  }

  private pruneDead(): void {
    this.idleSlots = this.idleSlots.filter((s) => s.isAlive());
  }

  ensureWarmed(): void {
    if (this.disposed) return;
    this.pruneDead();
    const target = this.getTargetSize();
    const agy = this.config.getSettings().agy;
    const defaultModel = agy.model || 'gemini-helium-low';
    const defaultEffort = agy.effort || 'low';

    // 如果配置改了默认模型/思考强度，淘汰不匹配的闲置预热槽
    const keep: AgyHotSession[] = [];
    for (const s of this.idleSlots) {
      if (s.model === defaultModel && s.effort === defaultEffort) {
        keep.push(s);
      } else {
        s.dispose();
      }
    }
    this.idleSlots = keep;

    while (this.idleSlots.length > target) {
      const extra = this.idleSlots.pop();
      extra?.dispose();
    }

    while (this.idleSlots.length < target) {
      const slot = this.agy.createHotSession({
        conversationId: null,
        overrideModel: defaultModel,
        overrideEffort: defaultEffort,
      });
      this.idleSlots.push(slot);
      void slot.start().catch((err) => {
        this.idleSlots = this.idleSlots.filter((x) => x !== slot);
        slot.dispose();
        if (!this.disposed) {
          this.logger.warn(`预热快反副槽位失败: ${(err as Error).message}`);
        }
      });
    }
  }

  async runFastPrompt(opts: {
    prompt: string;
    overrideModel?: string;
    overrideEffort?: string;
    timeoutSeconds?: number;
  }): Promise<AgyPromptResult> {
    this.pruneDead();
    const agy = this.config.getSettings().agy;
    const model = opts.overrideModel?.trim() || agy.model || 'gemini-helium-low';
    const effort = opts.overrideEffort?.trim() || agy.effort || 'low';
    const timeoutSec = opts.timeoutSeconds ?? agy.printTimeoutSeconds ?? 90;

    // 优先取一个模型与思考强度完全匹配的已预热槽位
    let slotIdx = this.idleSlots.findIndex(
      (s) => s.isReady() && s.model === model && s.effort === effort,
    );
    if (slotIdx < 0) {
      slotIdx = this.idleSlots.findIndex(
        (s) => s.isAlive() && s.model === model && s.effort === effort,
      );
    }

    let slot: AgyHotSession;
    if (slotIdx >= 0) {
      slot = this.idleSlots.splice(slotIdx, 1)[0];
    } else {
      slot = this.agy.createHotSession({
        conversationId: null,
        overrideModel: model,
        overrideEffort: effort,
        timeoutSeconds: timeoutSec,
      });
    }

    // 后台立即补充新的预热槽位
    this.ensureWarmed();

    this.busyCount += 1;
    try {
      const res = await slot.sendTurn(opts.prompt, timeoutSec);
      return res;
    } finally {
      this.busyCount = Math.max(0, this.busyCount - 1);
      slot.dispose();
      this.ensureWarmed();
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const s of this.idleSlots) {
      s.dispose();
    }
    this.idleSlots = [];
  }
}
