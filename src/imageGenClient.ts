import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DisallowedToolCallError, QuotaExhaustedError, type AgyClient } from './agyClient.js';
import type { ConfigManager } from './config.js';
import type { BotLogger } from './logger.js';
import { isConfiguredAdmin } from './memoryStore.js';
import {
  assertPathInsideRoot,
  assertRegularFileInSandbox,
  chownForSandboxUser,
  createTempImageGenSandboxDir,
  ensureIsolatedSandboxDir,
  ensurePrivateAgyHomeDir,
  ensureSecureDir,
  validateOutboundAttachment,
} from './securityUtils.js';
import type { StateStore } from './stateStore.js';
import type {
  HistoryRecord,
  ImageGenSettings,
  SecurityAlertKind,
  WatchChatConfig,
  WxMe,
} from './types.js';
import type { WxClient } from './wxClient.js';

export interface ImageGenRequest {
  prompt: string;
  aspectRatio?: string;
  useReferenceImages: boolean;
}

export interface ImageGenAvailability {
  status: 'allowed' | 'disabled' | 'busy' | 'quota_exceeded';
  used: number;
  limit: number;
  exempt: boolean;
}

export interface ImageGenSubmitInput {
  chatId: string;
  chatCfg: WatchChatConfig;
  senderId: string;
  prompt: string;
  aspectRatio?: string;
  useReferenceImages: boolean;
  referenceImagePaths?: string[];
  quoteMessageId?: string;
  modelOverride?: string;
  effortOverride?: string;
}

export interface ImageGenSubmitResult {
  accepted: boolean;
  reason?: 'disabled' | 'busy' | 'quota_exceeded';
  taskId?: string;
  used: number;
  limit: number;
  exempt: boolean;
  queued?: boolean;
}

const IMAGE_GEN_TOKEN_RE = /\[\s*gen_image\s*\]([\s\S]*?)\[\s*\/\s*gen_image\s*\]/gi;
const SUPPORTED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_GENERATED_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_REFERENCE_IMAGES = 3;

function normalizeImageMimeFromExt(ext: string): string {
  const lower = ext.toLowerCase();
  if (lower === '.jpg' || lower === '.jpeg') return 'image/jpeg';
  if (lower === '.webp') return 'image/webp';
  return 'image/png';
}

/**
 * 解析并剥离主模型回复中的所有 `[gen_image]{...}[/gen_image]` 标记。
 * 仅保留首个包含非空 `prompt` 的合法 JSON 块；其余一律静默剥离。
 */
export function extractImageGenToken(text: string): {
  cleanedText: string;
  request: ImageGenRequest | null;
} {
  if (!text) return { cleanedText: '', request: null };
  let firstValid: ImageGenRequest | null = null;

  const stripped = text.replace(IMAGE_GEN_TOKEN_RE, (_match, rawJson: string) => {
    if (firstValid) return '';
    const trimmed = String(rawJson || '').trim();
    const cleanedJson = trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    if (!cleanedJson) return '';
    try {
      const parsed = JSON.parse(cleanedJson) as Record<string, unknown>;
      const prompt = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : '';
      if (!prompt) return '';
      const rawAspect = typeof parsed.aspect_ratio === 'string' ? parsed.aspect_ratio.trim() : '';
      const aspectRatio = /^[0-9]+:[0-9]+$/.test(rawAspect) ? rawAspect : undefined;
      firstValid = {
        prompt: prompt.slice(0, 1800),
        aspectRatio,
        useReferenceImages: parsed.use_reference_images === true,
      };
    } catch {
      // ignore invalid JSON block
    }
    return '';
  });

  const cleanedText = stripped
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanedText, request: firstValid };
}

export function resolveChatImageGenDailyLimit(
  chatCfg: WatchChatConfig,
  settings: ImageGenSettings,
): number {
  if (
    typeof chatCfg.imageGenDailyLimit === 'number' &&
    Number.isFinite(chatCfg.imageGenDailyLimit) &&
    chatCfg.imageGenDailyLimit >= 0
  ) {
    return Math.floor(chatCfg.imageGenDailyLimit);
  }
  return chatCfg.type === 'group'
    ? Math.max(0, Math.floor(settings.defaultGroupDailyLimit ?? 5))
    : Math.max(0, Math.floor(settings.defaultDirectDailyLimit ?? 0));
}

function isCandidateGeneratedImage(filePath: string): { ok: boolean; mtimeMs: number } {
  try {
    const ext = path.extname(filePath).toLowerCase();
    if (!SUPPORTED_IMAGE_EXTS.has(ext)) return { ok: false, mtimeMs: 0 };
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, mtimeMs: 0 };
    if (lst.size <= 0 || lst.size > MAX_GENERATED_IMAGE_BYTES) return { ok: false, mtimeMs: 0 };
    return { ok: true, mtimeMs: lst.mtimeMs };
  } catch {
    return { ok: false, mtimeMs: 0 };
  }
}

function mapCandidatePathToHost(
  rawPath: string,
  sandboxDir: string,
  privateHomeDir: string,
  isolatedWorkspaceMount: string | null,
): { root: string; hostPath: string } | null {
  const clean = rawPath.trim().replace(/^['"`]+|['"`]+$/g, '');
  if (!clean || clean.includes('\0')) return null;

  const normPosix = clean.replace(/\\/g, '/');
  if (isolatedWorkspaceMount) {
    const wsMount = path.posix.normalize(isolatedWorkspaceMount);
    if (normPosix.startsWith(wsMount + '/')) {
      const rel = normPosix.slice(wsMount.length + 1);
      if (rel.startsWith('refs/')) return null;
      try {
        const verified = assertRegularFileInSandbox(sandboxDir, rel);
        return { root: sandboxDir, hostPath: verified };
      } catch {
        return null;
      }
    }
    const homeMount = path.posix.join(path.posix.dirname(wsMount), 'home');
    if (normPosix.startsWith(homeMount + '/')) {
      const rel = normPosix.slice(homeMount.length + 1);
      try {
        const verified = assertRegularFileInSandbox(privateHomeDir, rel);
        return { root: privateHomeDir, hostPath: verified };
      } catch {
        return null;
      }
    }
  }

  // Try sandboxDir directly (relative or absolute inside sandboxDir)
  try {
    const verified = assertRegularFileInSandbox(sandboxDir, clean);
    const rel = path.relative(sandboxDir, verified).replace(/\\/g, '/');
    if (rel.startsWith('refs/')) return null;
    return { root: sandboxDir, hostPath: verified };
  } catch {
    // ignore
  }

  // Try privateHomeDir directly
  try {
    const verified = assertRegularFileInSandbox(privateHomeDir, clean);
    return { root: privateHomeDir, hostPath: verified };
  } catch {
    return null;
  }
}

/**
 * 定位 `generate_image` 生成的图片文件：
 * 1) 优先从 toolOutputs / responseText 中提取路径并严格校验在沙箱或私有 HOME 内（拒绝软链与 refs/）
 * 2) 兜底递归扫描 sandboxDir（跳过 refs/）与 privateHomeDir/.gemini/antigravity/brain/，取最新合规图片
 */
export function locateGeneratedImageFile(opts: {
  sandboxDir: string;
  privateHomeDir: string;
  isolatedWorkspaceMount: string | null;
  toolOutputs: string[];
  responseText: string;
  excludeDirNames?: string[];
}): string | null {
  const excluded = new Set(['refs', ...(opts.excludeDirNames || [])]);
  const combinedText = [...(opts.toolOutputs || []), opts.responseText || ''].join('\n');
  const pathPattern = /(?:[A-Za-z]:\\|\/)?[^\s"'`<>|*?()\[\]{}]+\.(?:png|jpe?g|webp)/gi;
  const matches = combinedText.match(pathPattern) || [];

  for (const raw of matches) {
    const mapped = mapCandidatePathToHost(
      raw,
      opts.sandboxDir,
      opts.privateHomeDir,
      opts.isolatedWorkspaceMount,
    );
    if (!mapped) continue;
    const chk = isCandidateGeneratedImage(mapped.hostPath);
    if (chk.ok) return mapped.hostPath;
  }

  const scanRoot = (rootDir: string, skipDirs: Set<string>): Array<{ path: string; mtimeMs: number }> => {
    const found: Array<{ path: string; mtimeMs: number }> = [];
    if (!rootDir || !fs.existsSync(rootDir)) return found;
    const walk = (dir: string, depth: number) => {
      if (depth > 8) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (skipDirs.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        let lst: fs.Stats;
        try {
          lst = fs.lstatSync(full);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) continue;
        if (lst.isDirectory()) {
          walk(full, depth + 1);
        } else if (lst.isFile()) {
          const chk = isCandidateGeneratedImage(full);
          if (chk.ok) {
            found.push({ path: full, mtimeMs: chk.mtimeMs });
          }
        }
      }
    };
    walk(rootDir, 0);
    return found;
  };

  const sandboxCandidates = scanRoot(opts.sandboxDir, excluded);
  const brainDir = path.join(opts.privateHomeDir, '.gemini', 'antigravity', 'brain');
  const brainCandidates = scanRoot(brainDir, new Set<string>());
  const all = [...sandboxCandidates, ...brainCandidates].sort((a, b) => b.mtimeMs - a.mtimeMs);
  return all.length > 0 ? all[0].path : null;
}

interface QueuedImageGenJob {
  taskId: string;
  input: ImageGenSubmitInput;
  charged: boolean;
  exempt: boolean;
  usedAfterReserve: number;
  limit: number;
  sandboxDir: string;
  privateHomeDir: string;
}

export class ImageGenCoordinator {
  private readonly config: ConfigManager;
  private readonly store: StateStore;
  private readonly agy: AgyClient;
  private readonly wx: WxClient;
  private readonly logger: BotLogger;
  private readonly callbacks: {
    getMe: () => WxMe | null;
    emitState: () => void;
    emitSecurityAlert: (
      kind: SecurityAlertKind,
      message: string,
      extra?: { chatId?: string; chatName?: string; detail?: string },
    ) => void;
    onGeneratedImageHistory: (chatId: string, record: HistoryRecord) => void;
  };

  private readonly activeChats = new Set<string>();
  private readonly queue: QueuedImageGenJob[] = [];
  private runningCount = 0;

  constructor(opts: {
    config: ConfigManager;
    store: StateStore;
    agy: AgyClient;
    wx: WxClient;
    logger: BotLogger;
    getMe: () => WxMe | null;
    emitState: () => void;
    emitSecurityAlert: (
      kind: SecurityAlertKind,
      message: string,
      extra?: { chatId?: string; chatName?: string; detail?: string },
    ) => void;
    onGeneratedImageHistory: (chatId: string, record: HistoryRecord) => void;
  }) {
    this.config = opts.config;
    this.store = opts.store;
    this.agy = opts.agy;
    this.wx = opts.wx;
    this.logger = opts.logger;
    this.callbacks = {
      getMe: opts.getMe,
      emitState: opts.emitState,
      emitSecurityAlert: opts.emitSecurityAlert,
      onGeneratedImageHistory: opts.onGeneratedImageHistory,
    };
  }

  isChatBusy(chatId: string): boolean {
    return this.activeChats.has(chatId);
  }

  checkAvailability(chatId: string, chatCfg: WatchChatConfig, senderId?: string): ImageGenAvailability {
    const igCfg = this.config.getImageGenSettings();
    const limit = resolveChatImageGenDailyLimit(chatCfg, igCfg);
    const used = this.store.getChatImageGenCountToday(chatId);
    const adminIds = this.config.getSettings().security?.adminIds;
    const exempt = chatCfg.type === 'group' && Boolean(senderId) && isConfiguredAdmin(senderId, adminIds);

    if (!igCfg.enabled || chatCfg.imageGenEnabled === false) {
      return { status: 'disabled', used, limit, exempt };
    }
    if (this.activeChats.has(chatId)) {
      return { status: 'busy', used, limit, exempt };
    }
    if (!exempt && limit > 0 && used >= limit) {
      return { status: 'quota_exceeded', used, limit, exempt };
    }
    return { status: 'allowed', used, limit, exempt };
  }

  submitTask(input: ImageGenSubmitInput): ImageGenSubmitResult {
    const igCfg = this.config.getImageGenSettings();
    const limit = resolveChatImageGenDailyLimit(input.chatCfg, igCfg);
    const adminIds = this.config.getSettings().security?.adminIds;
    const exempt =
      input.chatCfg.type === 'group' &&
      Boolean(input.senderId) &&
      isConfiguredAdmin(input.senderId, adminIds);

    if (!igCfg.enabled || input.chatCfg.imageGenEnabled === false) {
      return {
        accepted: false,
        reason: 'disabled',
        used: this.store.getChatImageGenCountToday(input.chatId),
        limit,
        exempt,
      };
    }

    if (this.activeChats.has(input.chatId)) {
      return {
        accepted: false,
        reason: 'busy',
        used: this.store.getChatImageGenCountToday(input.chatId),
        limit,
        exempt,
      };
    }

    const reserved = this.store.reserveImageGenQuota(input.chatId, limit, exempt);
    if (!reserved.ok) {
      return {
        accepted: false,
        reason: 'quota_exceeded',
        used: reserved.used,
        limit: reserved.limit,
        exempt,
      };
    }

    const taskId = `ig_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const sandboxDir = createTempImageGenSandboxDir(this.config.rootDir, taskId);
    const privateHomeDir = ensurePrivateAgyHomeDir(this.config.rootDir, taskId, 'image_gen');

    this.activeChats.add(input.chatId);
    this.callbacks.emitState();

    const job: QueuedImageGenJob = {
      taskId,
      input,
      charged: reserved.charged,
      exempt,
      usedAfterReserve: reserved.used,
      limit: reserved.limit,
      sandboxDir,
      privateHomeDir,
    };

    const queued = this.runningCount >= igCfg.maxConcurrent;
    this.queue.push(job);
    this.drainQueue();

    return {
      accepted: true,
      taskId,
      used: reserved.used,
      limit: reserved.limit,
      exempt,
      queued,
    };
  }

  private drainQueue(): void {
    const maxConcurrent = this.config.getImageGenSettings().maxConcurrent;
    while (this.runningCount < maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.runningCount += 1;
      void this.executeJob(next).finally(() => {
        this.runningCount -= 1;
        this.drainQueue();
      });
    }
  }

  private async executeJob(job: QueuedImageGenJob): Promise<void> {
    const { input, taskId, sandboxDir, privateHomeDir } = job;
    const chatName = input.chatCfg.name || input.chatId;
    const igCfg = this.config.getImageGenSettings();
    const chatSandboxDir = ensureIsolatedSandboxDir(this.config.rootDir, input.chatId);

    try {
      // 复制最多 3 张参考图到临时沙箱 refs/
      const refRelativePaths: string[] = [];
      if (input.useReferenceImages && Array.isArray(input.referenceImagePaths) && input.referenceImagePaths.length > 0) {
        const refsDir = path.join(sandboxDir, 'refs');
        ensureSecureDir(refsDir, 0o700);
        for (const rawRef of input.referenceImagePaths) {
          if (refRelativePaths.length >= MAX_REFERENCE_IMAGES) break;
          try {
            const verifiedRef = assertRegularFileInSandbox(chatSandboxDir, rawRef);
            const ext = path.extname(verifiedRef).toLowerCase();
            if (!SUPPORTED_IMAGE_EXTS.has(ext)) continue;
            const st = fs.lstatSync(verifiedRef);
            if (!st.isFile() || st.size <= 0 || st.size > MAX_GENERATED_IMAGE_BYTES) continue;
            const dstName = `ref_${refRelativePaths.length + 1}${ext}`;
            const dstPath = path.join(refsDir, dstName);
            fs.copyFileSync(verifiedRef, dstPath);
            refRelativePaths.push(`refs/${dstName}`);
          } catch {
            // 忽略非法或越界参考图路径
          }
        }
        chownForSandboxUser(refsDir, true);
      }

      const hasRefImages = refRelativePaths.length > 0;
      const model =
        igCfg.modelOverride?.trim() ||
        input.modelOverride?.trim() ||
        this.config.getSettings().agy.model ||
        'gemini-helium-low';
      const effort =
        igCfg.effortOverride ||
        input.effortOverride ||
        this.config.getSettings().agy.effort ||
        'low';

      const promptLines = [
        '请只调用一次 `generate_image` 工具完成下面的图片生成任务。',
        '严禁调用终端、浏览器、网络搜索或修改其他文件，完成后只简短输出生成结果路径即可。',
        '',
        `【画面描述】${input.prompt}`,
      ];
      if (input.aspectRatio) {
        promptLines.push(`【期望宽高比】${input.aspectRatio}`);
      }
      if (hasRefImages) {
        promptLines.push(
          `【参考图片】请先读取以下当前工作区内的参考图再结合描述进行生成/改图：${refRelativePaths.join(', ')}`,
        );
      }

      this.logger.info(
        `[生图任务:${taskId}] 开始执行 (model=${model}, refs=${refRelativePaths.length}, 配额=${job.usedAfterReserve}/${job.limit || '无限'}${job.exempt ? ', 管理员豁免' : ''})`,
        { chatId: input.chatId, chatName },
      );

      const agyRes = await this.agy.runImageGenPrompt({
        prompt: promptLines.join('\n'),
        sandboxDir,
        privateHomeDir,
        model,
        effort,
        hasRefImages,
        timeoutSeconds: igCfg.timeoutSeconds,
      });

      const generatedPath = locateGeneratedImageFile({
        sandboxDir,
        privateHomeDir,
        isolatedWorkspaceMount: agyRes.isolatedWorkspaceMount,
        toolOutputs: agyRes.toolOutputs,
        responseText: agyRes.response,
      });

      if (!generatedPath) {
        throw new Error('未能定位到 generate_image 生成的图片文件');
      }

      // 复制到目标会话沙箱 media/ 并执行安全校验
      const mediaDir = path.join(chatSandboxDir, 'media');
      ensureSecureDir(mediaDir, 0o700);
      chownForSandboxUser(mediaDir, false);
      const ext = path.extname(generatedPath).toLowerCase() || '.png';
      const safeExt = SUPPORTED_IMAGE_EXTS.has(ext) ? ext : '.png';
      const stagedName = `imggen_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${safeExt}`;
      const stagedPath = path.join(mediaDir, stagedName);
      fs.copyFileSync(generatedPath, stagedPath);
      const verifiedStaged = assertRegularFileInSandbox(chatSandboxDir, stagedPath);
      const check = validateOutboundAttachment(verifiedStaged, stagedName);
      if (!check.allowed) {
        try {
          fs.unlinkSync(verifiedStaged);
        } catch {
          // ignore
        }
        throw new Error(`生成图片未通过安全校验: ${check.reason || '非法文件'}`);
      }
      chownForSandboxUser(verifiedStaged, false);

      await this.wx.sendImage(input.chatId, verifiedStaged, {
        quality: igCfg.imageQuality,
        quoteMessageId: input.quoteMessageId,
      });

      this.store.recordImageGenCall();
      this.store.recordAgyUsage(
        agyRes.usage?.input_tokens ?? 0,
        agyRes.usage?.output_tokens ?? 0,
        agyRes.usage?.total_tokens ?? 0,
      );

      const me = this.callbacks.getMe();
      const historyRec: HistoryRecord = {
        id: `out-img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        chatId: input.chatId,
        senderId: me?.username || 'self',
        senderName: me?.nickname || '猫猫',
        direction: 'outgoing',
        text: `[已生成并发送图片] ${input.prompt.slice(0, 120)}`,
        timestamp: Date.now(),
        mediaKind: 'image',
        mediaRelativePath: `media/${stagedName}`,
        mediaAbsolutePath: verifiedStaged,
        mediaMimeType: normalizeImageMimeFromExt(safeExt),
        mediaFilename: stagedName,
      };
      this.callbacks.onGeneratedImageHistory(input.chatId, historyRec);

      this.logger.info(
        `[生图任务:${taskId}] 已完成并发送图片 (${agyRes.durationSeconds.toFixed(1)}s, quality=${igCfg.imageQuality})`,
        { chatId: input.chatId, chatName },
      );
    } catch (err) {
      const msg = (err as Error)?.message || String(err);
      this.store.refundImageGenQuota(input.chatId, job.charged);

      if (err instanceof DisallowedToolCallError) {
        this.callbacks.emitSecurityAlert(
          'disallowed_tool_blocked',
          `生图临时沙箱已拦截越权工具调用: ${msg}`,
          { chatId: input.chatId, chatName },
        );
      }

      this.logger.warn(`[生图任务:${taskId}] 失败并已退还配额: ${msg}`, {
        chatId: input.chatId,
        chatName,
      });

      const fallbackText =
        err instanceof QuotaExhaustedError
          ? '呜呜额度暂时用完啦，这张图先没法画出来，等额度恢复再找我喵～'
          : '呜呜刚刚画到一半画笔打滑了，这张图没画出来，待会再试试吧喵～';
      try {
        await this.wx.sendText(input.chatId, fallbackText, {
          quoteMessageId: input.quoteMessageId,
        });
      } catch {
        // ignore fallback text send error
      }
    } finally {
      try {
        fs.rmSync(sandboxDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      try {
        fs.rmSync(privateHomeDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      this.activeChats.delete(input.chatId);
      this.callbacks.emitState();
    }
  }
}

/**
 * 校验相对/绝对路径是否在会话隔离目录内（供测试或外部工具复用）。
 */
export function resolveSafeChatRefPath(chatSandboxDir: string, targetPath: string): string {
  return assertPathInsideRoot(chatSandboxDir, targetPath, { allowEqualRoot: false });
}
