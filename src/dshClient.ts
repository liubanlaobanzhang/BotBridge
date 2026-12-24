import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ConfigManager } from './config.js';
import type { BotLogger } from './logger.js';

export interface DshUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  workbuddyCredits?: number;
}

export interface DshPromptResult {
  sessionId: string;
  response: string;
  durationSeconds: number;
  usage: DshUsage;
}

export interface DshPromptOptions {
  prompt: string;
  sessionId?: string | null;
  timeoutSeconds?: number;
  overrideModel?: string;
  overrideEffort?: string;
}

export class DshClient {
  private readonly config: ConfigManager;
  private readonly logger: BotLogger;
  private unsupportedEffortKeys = new Set<string>();

  constructor(config: ConfigManager, logger: BotLogger) {
    this.config = config;
    this.logger = logger;
  }

  private ensureSandboxDir(): string {
    const agy = this.config.getSettings().agy;
    const dir = this.config.resolvePath(agy.sandboxDir || '.agy-sandbox');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private writePatchFiles(includeEffort: boolean, overrideModel?: string, overrideEffort?: string): string[] {
    const dshCfg = this.config.getSettings().dshFallback;
    if (!dshCfg) {
      throw new Error('settings.json 未配置 dshFallback');
    }

    const patchDir = path.join(this.config.rootDir, 'data', 'dsh-patches');
    fs.mkdirSync(patchDir, { recursive: true });

    const patches: string[] = [];

    if (dshCfg.workbuddyPluginPath && fs.existsSync(dshCfg.workbuddyPluginPath)) {
      const normalized = dshCfg.workbuddyPluginPath.replace(/\\/g, '/');
      const pluginUrl = normalized.startsWith('file://') ? normalized : `file:///${normalized}`;
      const insertPath = path.join(patchDir, 'workbuddy-insert.yml');
      fs.writeFileSync(
        insertPath,
        `- insert:\n    - id: dsh-connect-workbuddy\n      name: '${pluginUrl}'\n`,
        'utf-8',
      );
      patches.push(insertPath);
    }

    if (dshCfg.dshTuiPatchPath && fs.existsSync(dshCfg.dshTuiPatchPath)) {
      patches.push(dshCfg.dshTuiPatchPath);
    }

    const modelName = overrideModel?.trim() || dshCfg.model || 'deepseek-v4.1-flash';
    const effortName = overrideEffort?.trim() || dshCfg.effort || '';
    const modelLines = [
      '- id: agent-default-model',
      '  config:',
      `    provider: ${dshCfg.provider || 'workbuddy'}`,
      `    model: ${modelName}`,
    ];
    if (includeEffort && effortName) {
      modelLines.push(`    reasoningEffort: ${effortName}`);
    }
    const safeTag = `${modelName}_${includeEffort ? effortName : 'default'}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    const modelPatchPath = path.join(patchDir, `workbuddy-model-${safeTag}.yml`);
    fs.writeFileSync(modelPatchPath, modelLines.join('\n') + '\n', 'utf-8');
    patches.push(modelPatchPath);

    return patches;
  }

  async runPrompt(options: DshPromptOptions): Promise<DshPromptResult> {
    const dshCfg = this.config.getSettings().dshFallback;
    if (!dshCfg || !dshCfg.enabled) {
      throw new Error('dsh-tui 替班未启用');
    }

    const modelName = options.overrideModel?.trim() || dshCfg.model || 'deepseek-v4.1-flash';
    const effortName = options.overrideEffort?.trim() || dshCfg.effort || '';
    const effortKey = `${dshCfg.provider}:${modelName}:${effortName}`;
    const wantEffort = Boolean(effortName) && !this.unsupportedEffortKeys.has(effortKey);
    try {
      return await this.runPromptInternal(options, wantEffort);
    } catch (err) {
      const msg = (err as Error).message || '';
      if (wantEffort && /UNSUPPORTED_REASONING_EFFORT|does not support reasoning effort/i.test(msg)) {
        this.unsupportedEffortKeys.add(effortKey);
        this.logger.info(
          `检测到 dsh headless 暂不支持 ${modelName} 的 reasoningEffort="${effortName}"，后续调用将自动省略该参数`,
        );
        return await this.runPromptInternal(options, false);
      }
      throw err;
    }
  }

  private async runPromptInternal(
    options: DshPromptOptions,
    includeEffort: boolean,
  ): Promise<DshPromptResult> {
    const dshCfg = this.config.getSettings().dshFallback!;
    const sandboxDir = this.ensureSandboxDir();
    const patches = this.writePatchFiles(includeEffort, options.overrideModel, options.overrideEffort);
    const timeoutSec = options.timeoutSeconds ?? dshCfg.timeoutSeconds ?? 90;

    const args: string[] = ['--profile', dshCfg.profile || 'headless'];
    for (const p of patches) {
      args.push('--patch', p);
    }
    // 严格只读模式，不开启终端执行写操作
    args.push('--json', '--permission-mode', 'read-only', '--approval-policy', 'never');
    if (options.sessionId) {
      args.push('--session-id', options.sessionId);
    }
    // 使用 `-` 从 stdin 读取提示词，避免 Windows 命令行长度限制与转义问题
    args.push('-');

    const started = Date.now();
    const raw = await this.execDsh(
      dshCfg.dshBinPath || 'C:\\Users\\laobanzhang\\AppData\\Roaming\\npm\\dsh.cmd',
      args,
      sandboxDir,
      options.prompt,
      (timeoutSec + 15) * 1000,
    );
    const durationSeconds = (Date.now() - started) / 1000;

    let sessionId = options.sessionId || '';
    let finalText = '';
    const textChunks: string[] = [];
    let usage: DshUsage = {};
    let errorMessage = '';

    for (const rawLine of raw.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('{') || !line.endsWith('}')) continue;
      try {
        const ev = JSON.parse(line) as {
          type?: string;
          sessionId?: string;
          text?: string;
          usage?: DshUsage;
          reason?: { kind?: string; error?: { message?: string; code?: string } };
        };
        if (ev.sessionId) sessionId = ev.sessionId;
        if (ev.type === 'text' && typeof ev.text === 'string') {
          textChunks.push(ev.text);
        }
        if (ev.type === 'status' && ev.usage) {
          usage = {
            inputTokens: (usage.inputTokens ?? 0) + (ev.usage.inputTokens ?? 0),
            outputTokens: (usage.outputTokens ?? 0) + (ev.usage.outputTokens ?? 0),
            totalTokens: (usage.totalTokens ?? 0) + (ev.usage.totalTokens ?? 0),
            workbuddyCredits: (usage.workbuddyCredits ?? 0) + (ev.usage.workbuddyCredits ?? 0),
          };
        }
        if (ev.type === 'final') {
          if (typeof ev.text === 'string' && ev.text.trim()) {
            finalText = ev.text.trim();
          }
          if (ev.reason?.kind === 'error' && ev.reason.error) {
            errorMessage = `${ev.reason.error.code || 'ERROR'}: ${ev.reason.error.message || '未知错误'}`;
          }
        }
      } catch {
        // ignore non-JSON lines
      }
    }

    if (errorMessage) {
      throw new Error(errorMessage);
    }

    const response = (finalText || textChunks.join('')).trim();
    if (raw.code !== 0 && !response) {
      throw new Error(`dsh 执行失败 (code=${raw.code}): ${(raw.stderr || raw.stdout).slice(0, 400)}`);
    }

    return {
      sessionId,
      response,
      durationSeconds,
      usage,
    };
  }

  private execDsh(
    binPath: string,
    args: string[],
    cwd: string,
    stdinText: string,
    timeoutMs: number,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const isCmd = /\.(cmd|bat)$/i.test(binPath);
    const spawnBin = isCmd ? 'cmd.exe' : binPath;
    const spawnArgs = isCmd ? ['/d', '/s', '/c', binPath, ...args] : args;

    return new Promise((resolve, reject) => {
      const child = spawn(spawnBin, spawnArgs, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGTERM');
          reject(new Error(`dsh 调用超时 (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);

      child.stdout.setEncoding('utf-8');
      child.stderr.setEncoding('utf-8');
      child.stdout.on('data', (c: string) => {
        stdout += c;
      });
      child.stderr.on('data', (c: string) => {
        stderr += c;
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

      child.stdin.write(stdinText, 'utf-8');
      child.stdin.end();
    });
  }
}
