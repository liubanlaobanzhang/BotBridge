import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ConfigManager } from './config.js';
import type { BotLogger } from './logger.js';
import {
  assertRegularFileInSandbox,
  chownForSandboxUser,
  ensureIsolatedSandboxDir,
  ensureSecureDir,
  sanitizeSandboxTree,
} from './securityUtils.js';
import type { WxChatSummary, WxMe, WxMessage, WxWatchEvent } from './types.js';

export interface IncomingWxEvent {
  cursor?: string;
  kind?: string;
  change?: string;
  threadId: string;
  messageId: string;
  direction: string;
  origin?: string;
}

export interface DownloadedMedia {
  kind: 'sticker' | 'image' | 'voice' | 'file';
  absolutePath: string;
  relativePath: string; // relative to agy sandboxDir, e.g. "media/xxx.png"
  contentType: string;
  filename?: string;
  blockedExecutable?: boolean;
  blockedReason?: string;
}

const EXECUTABLE_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.msi', '.msp',
  '.vbs', '.vbe', '.js', '.jse', '.mjs', '.cjs', '.wsf', '.wsh', '.scr', '.com', '.pif',
  '.sh', '.bash', '.zsh', '.py', '.pyw', '.rb', '.pl', '.php',
  '.dll', '.sys', '.drv', '.ocx', '.cpl',
  '.reg', '.hta', '.jar', '.lnk', '.apk', '.ipa', '.appimage', '.elf', '.bin', '.run',
  '.svg', '.html', '.htm', '.xhtml', '.mhtml', '.url',
  '.iso', '.img', '.vhd', '.vhdx', '.dmg', '.pkg', '.deb', '.rpm',
  '.docm', '.xlsm', '.pptm', '.dotm', '.xltm', '.potm',
  '.chm', '.swf', '.command', '.workflow', '.scpt', '.action', '.gadget', '.inf', '.scf',
]);

export function detectExecutableFile(filePath: string, originalFilename?: string, contentType?: string): string | null {
  const nameToCheck = (originalFilename || path.basename(filePath)).trim().replace(/[. ]+$/, '').toLowerCase();
  const ext = path.extname(nameToCheck);
  if (ext && EXECUTABLE_EXTENSIONS.has(ext)) {
    return `禁止的可执行文件扩展名 (${ext})`;
  }
  const ct = (contentType || '').toLowerCase();
  if (
    ct.includes('x-msdownload') ||
    ct.includes('x-executable') ||
    ct.includes('x-dosexec') ||
    ct.includes('x-sh') ||
    ct.includes('x-bat') ||
    ct.includes('x-msi')
  ) {
    return `禁止的可执行 MIME 类型 (${ct})`;
  }
  try {
    const fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(32);
    const bytesRead = fs.readSync(fd, head, 0, 32, 0);
    fs.closeSync(fd);
    if (bytesRead >= 2) {
      // Windows PE (MZ)
      if (head[0] === 0x4d && head[1] === 0x5a) return '检测到 Windows PE 可执行文件头 (MZ)';
      // Linux ELF
      if (bytesRead >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
        return '检测到 Linux ELF 可执行文件头';
      }
      // Mach-O 32/64 & fat binaries
      if (bytesRead >= 4) {
        const magicBE = head.readUInt32BE(0);
        if (
          magicBE === 0xfeedface ||
          magicBE === 0xcefaedfe ||
          magicBE === 0xfeedfacf ||
          magicBE === 0xcffaedfe ||
          magicBE === 0xcafebabe ||
          magicBE === 0xbebafeca ||
          magicBE === 0xcafebabf ||
          magicBE === 0xbfbafeca
        ) {
          return '检测到 Mach-O 可执行文件头';
        }
        // Windows ShellLink (.lnk)
        if (head[0] === 0x4c && head[1] === 0x00 && head[2] === 0x00 && head[3] === 0x00) {
          return '检测到 Windows ShellLink (.lnk) 快捷方式文件头';
        }
      }
      // Unix shebang (#!) at offset 0 (排除 AMR 语音头 #!AMR)
      const isAmr =
        bytesRead >= 5 &&
        head[0] === 0x23 &&
        head[1] === 0x21 &&
        head[2] === 0x41 &&
        head[3] === 0x4d &&
        head[4] === 0x52;
      if (head[0] === 0x23 && head[1] === 0x21 && !isAmr) {
        return '检测到脚本 Shebang (#!) 可执行文件';
      }
      // UTF-8 BOM + #!
      if (
        bytesRead >= 5 &&
        head[0] === 0xef &&
        head[1] === 0xbb &&
        head[2] === 0xbf &&
        head[3] === 0x23 &&
        head[4] === 0x21
      ) {
        return '检测到带 UTF-8 BOM 的脚本 Shebang (#!) 可执行文件';
      }
      // UTF-16LE BOM + #!
      if (
        bytesRead >= 6 &&
        head[0] === 0xff &&
        head[1] === 0xfe &&
        head[2] === 0x23 &&
        head[3] === 0x00 &&
        head[4] === 0x21 &&
        head[5] === 0x00
      ) {
        return '检测到带 UTF-16LE BOM 的脚本 Shebang (#!) 可执行文件';
      }
      // UTF-16BE BOM + #!
      if (
        bytesRead >= 6 &&
        head[0] === 0xfe &&
        head[1] === 0xff &&
        head[2] === 0x00 &&
        head[3] === 0x23 &&
        head[4] === 0x00 &&
        head[5] === 0x21
      ) {
        return '检测到带 UTF-16BE BOM 的脚本 Shebang (#!) 可执行文件';
      }
    }
  } catch {
    // ignore read error
  }
  return null;
}

export class WxClient {
  private readonly config: ConfigManager;
  private readonly logger: BotLogger;
  private watchProc: ChildProcessWithoutNullStreams | null = null;
  private watchActive = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private memberCache = new Map<string, Map<string, string>>(); // chatId -> (userId -> displayName)
  private memberCacheTs = new Map<string, number>(); // chatId -> last refresh ms
  private contactCache = new Map<string, string>(); // userId -> displayName

  constructor(config: ConfigManager, logger: BotLogger) {
    this.config = config;
    this.logger = logger;
  }

  isWatcherRunning(): boolean {
    return this.watchProc !== null && !this.watchProc.killed;
  }

  private buildBaseArgs(): string[] {
    const wx = this.config.getSettings().wx;
    const args: string[] = ['--json'];
    if (wx.serverUrl) {
      args.push('--server', wx.serverUrl);
    }
    if (wx.account) {
      args.push('--account', wx.account);
    }
    return args;
  }

  private execWxJson<T>(subArgs: string[], timeoutMs = 30000): Promise<T> {
    const wx = this.config.getSettings().wx;
    const args = [...this.buildBaseArgs(), ...subArgs];

    return new Promise<T>((resolve, reject) => {
      const child = spawn(wx.binPath, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let finished = false;

      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          child.kill('SIGTERM');
          reject(new Error(`wx 命令超时 (${timeoutMs}ms): ${subArgs.join(' ')}`));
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
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on('close', (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);

        const combined = stdout.trim() || stderr.trim();
        if (code !== 0) {
          reject(new Error(`wx 执行失败 (code=${code}): ${combined.slice(0, 500)}`));
          return;
        }
        if (!stdout.trim()) {
          resolve({} as T);
          return;
        }
        try {
          resolve(JSON.parse(stdout) as T);
        } catch (err) {
          reject(new Error(`解析 wx JSON 失败: ${(err as Error).message}; raw=${stdout.slice(0, 300)}`));
        }
      });
    });
  }

  async getStatus(): Promise<Record<string, unknown>> {
    return this.execWxJson<Record<string, unknown>>(['status'], 10000);
  }

  private getLocalListenAddress(): string | null {
    const serverUrl = (this.config.getSettings().wx.serverUrl || 'http://127.0.0.1:6175').trim();
    try {
      const u = new URL(serverUrl);
      const host = u.hostname.toLowerCase();
      if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
        return null;
      }
      const port = u.port || '6175';
      return `${host === 'localhost' ? '127.0.0.1' : host}:${port}`;
    } catch {
      return '127.0.0.1:6175';
    }
  }

  async ensureServerRunning(): Promise<boolean> {
    try {
      await this.getStatus();
      return true;
    } catch {
      // 未运行，继续判断是否允许自动拉起
    }

    const wx = this.config.getSettings().wx;
    if (wx.autoStartDaemon !== true) {
      this.logger.info('未检测到已运行的 wx 守护进程，且 wx.autoStartDaemon 未启用，跳过自动调起 wx-cli');
      return false;
    }

    const listenAddr = this.getLocalListenAddress();
    if (!listenAddr) {
      return false;
    }

    this.logger.info(`检测到 wx 守护进程未在 ${listenAddr} 运行，正在自动拉起 wx-cli...`);

    // 方案 1：优先尝试官方后台守护命令 `wx daemon start --listen 127.0.0.1:6175`
    await new Promise<void>((resolve) => {
      const child = spawn(wx.binPath, ['daemon', 'start', '--listen', listenAddr], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        resolve();
      }, 15000);
      child.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
      child.on('error', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    try {
      await this.getStatus();
      this.logger.info(`已通过 wx daemon start 自动启动 wx-cli (${listenAddr})`);
      return true;
    } catch {
      // 方案 2：若 daemon 锁文件冲突，回退到后台独立静默运行 `wx serve --listen 127.0.0.1:6175`
    }

    try {
      // Windows 下不可传 detached: true（libuv 会使用 DETACHED_PROCESS 覆盖 CREATE_NO_WINDOW，触发 Win11 弹出 Windows Terminal）
      const serveProc = spawn(wx.binPath, ['serve', '--listen', listenAddr], {
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: 'ignore',
      });
      serveProc.unref();
    } catch (err) {
      this.logger.warn(`自动拉起 wx serve 失败: ${(err as Error).message}`);
      return false;
    }

    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 700));
      try {
        await this.getStatus();
        this.logger.info(`已通过后台 wx serve 自动启动 wx-cli (${listenAddr})`);
        return true;
      } catch {
        // wait
      }
    }

    this.logger.warn(`尝试自动启动 wx-cli (${listenAddr}) 超时，请检查微信客户端或 AgentWechat 登录状态`);
    return false;
  }

  async getMe(): Promise<WxMe> {
    return this.execWxJson<WxMe>(['me'], 10000);
  }

  async listChats(limit = 100): Promise<WxChatSummary[]> {
    const res = await this.execWxJson<{ items?: WxChatSummary[] }>(
      ['chats', 'list', '--limit', String(limit)],
      15000,
    );
    const items = res.items ?? [];
    for (const chat of items) {
      if (chat.kind === 'direct' && chat.id && chat.displayName) {
        this.contactCache.set(chat.id, chat.displayName);
      }
    }
    return items;
  }

  async getMessage(threadId: string, messageId: string): Promise<WxMessage> {
    return this.execWxJson<WxMessage>(['messages', 'get', threadId, messageId], 15000);
  }

  async listMessages(threadId: string, limit = 15): Promise<WxMessage[]> {
    const res = await this.execWxJson<{ items?: WxMessage[] }>(
      ['messages', 'list', threadId, '--limit', String(limit)],
      15000,
    );
    return res.items ?? [];
  }

  async refreshGroupMembers(groupId: string): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const args = ['groups', 'members', 'list', groupId];
        if (cursor) {
          args.push('--cursor', cursor);
        }
        const res = await this.execWxJson<{
          items?: Array<{
            id?: string;
            username?: string;
            roomDisplayName?: string | null;
            displayName?: string | null;
            nickname?: string | null;
            mentionName?: string | null;
          }>;
          nextCursor?: string | null;
        }>(args, 15000);

        const list = res.items ?? [];
        for (const m of list) {
          const uid = m.id || m.username;
          const name = m.roomDisplayName || m.displayName || m.nickname || m.mentionName;
          if (uid && name) {
            map.set(uid, name.trim());
          }
        }
        if (!res.nextCursor) break;
        cursor = res.nextCursor;
      }
      if (map.size > 0) {
        this.memberCache.set(groupId, map);
        this.memberCacheTs.set(groupId, Date.now());
      }
    } catch (err) {
      this.logger.warn(`拉取群成员昵称失败 (${groupId}): ${(err as Error).message}`);
    }
    return map;
  }

  async getGroupMembers(groupId: string, forceRefresh = false): Promise<Map<string, string>> {
    const cached = this.memberCache.get(groupId);
    const lastRefresh = this.memberCacheTs.get(groupId) || 0;
    const isStale = Date.now() - lastRefresh > 5 * 60 * 1000;
    if (!forceRefresh && cached && cached.size > 0 && !isStale) {
      return new Map(cached);
    }
    const fresh = await this.refreshGroupMembers(groupId);
    return new Map(fresh.size > 0 ? fresh : cached || new Map<string, string>());
  }

  async resolveSenderName(threadId: string, senderId: string, fallbackName?: string): Promise<string> {
    if (fallbackName && fallbackName.trim() && fallbackName.trim() !== senderId) {
      const clean = fallbackName.trim();
      const existingMap = this.memberCache.get(threadId);
      if (existingMap) {
        existingMap.set(senderId, clean);
      }
      return clean;
    }
    if (threadId.endsWith('@chatroom')) {
      let groupMap = this.memberCache.get(threadId);
      const lastRefresh = this.memberCacheTs.get(threadId) || 0;
      const isStale = Date.now() - lastRefresh > 5 * 60 * 1000;
      if (!groupMap || !groupMap.has(senderId) || isStale) {
        groupMap = await this.refreshGroupMembers(threadId);
      }
      const found = groupMap.get(senderId);
      if (found) return found;
    }
    const cached = this.contactCache.get(senderId);
    if (cached) return cached;

    // 兜底：通过 wx contacts get 查询联系人备注/昵称
    try {
      const contact = await this.execWxJson<{
        remark?: string | null;
        displayName?: string | null;
        nickname?: string | null;
      }>(['contacts', 'get', senderId], 10000);
      const name = (contact.remark || contact.displayName || contact.nickname || '').trim();
      if (name) {
        this.contactCache.set(senderId, name);
        return name;
      }
    } catch {
      // ignore lookup failure for non-friend group members
    }

    return senderId;
  }

  async sendText(threadId: string, text: string, options?: { quoteMessageId?: string }): Promise<unknown> {
    const wx = this.config.getSettings().wx;
    const args = ['messages', 'send', threadId, '--text', text, '--wait', String(wx.sendWaitSeconds || 30)];
    if (options?.quoteMessageId) {
      args.push('--quote-message-id', options.quoteMessageId);
    }
    return this.execWxJson<unknown>(args, (wx.sendWaitSeconds + 15) * 1000);
  }

  async sendFile(threadId: string, filePath: string): Promise<unknown> {
    const wx = this.config.getSettings().wx;
    const waitSec = Math.max(60, wx.sendWaitSeconds || 30);
    const args = ['messages', 'send', threadId, '--file', filePath, '--wait', String(waitSec)];
    return this.execWxJson<unknown>(args, (waitSec + 30) * 1000);
  }

  async sendImage(
    threadId: string,
    filePath: string,
    options?: { quality?: 'standard' | 'original'; quoteMessageId?: string },
  ): Promise<unknown> {
    const wx = this.config.getSettings().wx;
    const waitSec = Math.max(60, wx.sendWaitSeconds || 30);
    const quality = options?.quality === 'original' ? 'original' : 'standard';
    const args = [
      'messages',
      'send',
      threadId,
      '--image',
      filePath,
      '--image-quality',
      quality,
      '--wait',
      String(waitSec),
    ];
    if (options?.quoteMessageId) {
      args.push('--quote-message-id', options.quoteMessageId);
    }
    return this.execWxJson<unknown>(args, (waitSec + 30) * 1000);
  }

  async sendVoice(
    threadId: string,
    filePath: string,
    options?: { quoteMessageId?: string },
  ): Promise<unknown> {
    const wx = this.config.getSettings().wx;
    const waitSec = Math.max(60, wx.sendWaitSeconds || 30);
    const args = ['messages', 'send', threadId, '--voice', filePath, '--wait', String(waitSec)];
    if (options?.quoteMessageId) {
      args.push('--quote-message-id', options.quoteMessageId);
    }
    return this.execWxJson<unknown>(args, (waitSec + 30) * 1000);
  }

  async listSavedStickers(): Promise<Array<Record<string, unknown>>> {
    const res = await this.execWxJson<{ items?: Array<Record<string, unknown>> }>(
      ['stickers', 'list'],
      20000,
    );
    return Array.isArray(res?.items) ? res.items : [];
  }

  async syncSavedStickers(): Promise<Record<string, unknown>> {
    return this.execWxJson<Record<string, unknown>>(['stickers', 'sync'], 30000);
  }

  async addStickerFromFile(filePath: string): Promise<Record<string, unknown>> {
    return this.execWxJson<Record<string, unknown>>(
      ['stickers', 'add', '--fit', filePath, '--wait', '60'],
      75000,
    );
  }

  async downloadSavedSticker(stickerId: string, outputPath: string): Promise<Record<string, unknown>> {
    return this.execWxJson<Record<string, unknown>>(
      ['stickers', 'download', '--output', outputPath, stickerId, '--wait', '45'],
      60000,
    );
  }

  async removeSavedSticker(stickerId: string): Promise<Record<string, unknown>> {
    return this.execWxJson<Record<string, unknown>>(
      ['stickers', 'remove', stickerId, '--wait', '30'],
      45000,
    );
  }

  async sendSticker(
    threadId: string,
    stickerId: string,
    options?: { pack?: string; quoteMessageId?: string },
  ): Promise<unknown> {
    const wx = this.config.getSettings().wx;
    const waitSec = Math.max(30, wx.sendWaitSeconds || 30);
    const args = ['stickers', 'send', '--to', threadId, stickerId, '--wait', String(waitSec)];
    if (options?.pack) args.push('--pack', options.pack);
    if (options?.quoteMessageId) args.push('--quote-message-id', options.quoteMessageId);
    return this.execWxJson<unknown>(args, (waitSec + 20) * 1000);
  }

  private runFfmpeg(args: string[], timeoutMs = 20000): Promise<void> {
    const ffmpegPath =
      this.config.getSettings().media?.ffmpegPath || 'D:\\Program Files\\AgentWechat\\ffmpeg.exe';
    return new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          child.kill('SIGTERM');
          reject(new Error('ffmpeg 转码超时'));
        }
      }, timeoutMs);
      child.stderr.setEncoding('utf-8');
      child.stderr.on('data', (c: string) => {
        stderr += c;
      });
      child.on('error', (err) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      child.on('close', (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg 失败 (code=${code}): ${stderr.slice(0, 250)}`));
      });
    });
  }

  private pruneMediaCache(mediaDir: string, maxFiles: number): void {
    if (!Number.isFinite(maxFiles) || maxFiles <= 0) return;
    try {
      const entries = fs
        .readdirSync(mediaDir)
        .map((name) => {
          const full = path.join(mediaDir, name);
          const stat = fs.statSync(full);
          return { full, mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => a.mtimeMs - b.mtimeMs);
      const overflow = entries.length - maxFiles;
      for (let i = 0; i < overflow; i++) {
        try {
          fs.unlinkSync(entries[i].full);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  async downloadMedia(
    threadId: string,
    messageId: string,
    kind: 'sticker' | 'image' | 'voice' | 'file',
    targetSandboxDir?: string,
  ): Promise<DownloadedMedia | null> {
    const settings = this.config.getSettings();
    const mediaCfg = settings.media;
    const waitSec = mediaCfg?.downloadWaitSeconds ?? 20;
    // F-02: 所有媒体必须下载到当前会话专属沙箱目录，禁止混放至全局共享 .agy-sandbox/media
    const sandboxDir = targetSandboxDir || ensureIsolatedSandboxDir(this.config.rootDir, threadId);
    const mediaDir = path.join(sandboxDir, 'media');
    ensureSecureDir(mediaDir, 0o700);
    chownForSandboxUser(mediaDir, false);
    sanitizeSandboxTree(mediaDir, { removeUnsafe: true });

    const safeStem = `${kind}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const rawPath = path.join(mediaDir, `${safeStem}.raw`);

    try {
      const fetchMedia = () =>
        this.execWxJson<{
          state?: string;
          contentType?: string;
          filename?: string | null;
          output?: string;
        }>(
          ['messages', 'media', threadId, messageId, '--output', rawPath, '--wait', String(waitSec)],
          (waitSec + 15) * 1000,
        );

      let res: {
        state?: string;
        contentType?: string;
        filename?: string | null;
        output?: string;
      };
      try {
        res = await fetchMedia();
      } catch (firstErr) {
        const msg = (firstErr as Error).message || '';
        const shouldRetry =
          kind === 'file' || /media_source_changed|409 Conflict|retryable":true/i.test(msg);
        if (!shouldRetry) throw firstErr;
        if (fs.existsSync(rawPath)) {
          try {
            fs.unlinkSync(rawPath);
          } catch {
            // ignore
          }
        }
        await new Promise((r) => setTimeout(r, 1500));
        res = await fetchMedia();
      }

      if (!fs.existsSync(rawPath)) {
        return null;
      }

      const contentType = (res.contentType || '').toLowerCase();
      const origFilename = (res.filename || '').trim() || undefined;
      let finalPath = rawPath;
      let finalExt = '';

      if (kind === 'file') {
        const blockedReason = detectExecutableFile(rawPath, origFilename, contentType);
        if (blockedReason) {
          try {
            fs.unlinkSync(rawPath);
          } catch {
            // ignore
          }
          return {
            kind: 'file',
            absolutePath: '',
            relativePath: '',
            contentType: contentType || 'application/octet-stream',
            filename: origFilename,
            blockedExecutable: true,
            blockedReason,
          };
        }
        const safeOrigExt = origFilename ? path.extname(origFilename).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12) : '';
        finalExt = safeOrigExt || (contentType.includes('pdf') ? '.pdf' : contentType.includes('json') ? '.json' : contentType.includes('text') ? '.txt' : '.dat');
        finalPath = path.join(mediaDir, `${safeStem}${finalExt}`);
        fs.renameSync(rawPath, finalPath);
      } else if (kind === 'voice') {
        if (contentType.includes('wav')) finalExt = '.wav';
        else if (contentType.includes('mpeg') || contentType.includes('mp3')) finalExt = '.mp3';
        else if (contentType.includes('ogg')) finalExt = '.ogg';
        else if (contentType.includes('mp4') || contentType.includes('m4a')) finalExt = '.m4a';

        if (finalExt) {
          finalPath = path.join(mediaDir, `${safeStem}${finalExt}`);
          fs.renameSync(rawPath, finalPath);
        } else {
          // 微信语音可能是 silk/amr/未知格式，使用 ffmpeg 转成标准 16kHz 单声道 wav
          finalPath = path.join(mediaDir, `${safeStem}.wav`);
          await this.runFfmpeg(['-y', '-i', rawPath, '-ar', '16000', '-ac', '1', finalPath]);
          try {
            fs.unlinkSync(rawPath);
          } catch {
            // ignore
          }
        }
      } else {
        // sticker or image：先执行可执行文件头与扩展名检测，拦截伪装成图片的可执行载荷
        const blockedReason = detectExecutableFile(rawPath, origFilename, contentType);
        if (blockedReason) {
          try {
            fs.unlinkSync(rawPath);
          } catch {
            // ignore
          }
          return {
            kind,
            absolutePath: '',
            relativePath: '',
            contentType: contentType || 'application/octet-stream',
            filename: origFilename,
            blockedExecutable: true,
            blockedReason,
          };
        }
        if (contentType.includes('gif')) {
          // 动图表情包抽取首帧为 png，确保模型稳定识图
          finalPath = path.join(mediaDir, `${safeStem}.png`);
          try {
            await this.runFfmpeg(['-y', '-i', rawPath, '-vframes', '1', finalPath]);
            fs.unlinkSync(rawPath);
          } catch {
            finalPath = path.join(mediaDir, `${safeStem}.gif`);
            fs.renameSync(rawPath, finalPath);
          }
        } else {
          if (contentType.includes('png')) finalExt = '.png';
          else if (contentType.includes('webp')) finalExt = '.webp';
          else finalExt = '.jpg';
          finalPath = path.join(mediaDir, `${safeStem}${finalExt}`);
          fs.renameSync(rawPath, finalPath);
        }
      }

      this.pruneMediaCache(mediaDir, mediaCfg?.maxCacheFiles ?? 100);
      assertRegularFileInSandbox(sandboxDir, finalPath);
      chownForSandboxUser(finalPath, false);

      return {
        kind,
        absolutePath: finalPath,
        relativePath: `media/${path.basename(finalPath)}`,
        contentType: contentType || (kind === 'voice' ? 'audio/wav' : kind === 'file' ? 'application/octet-stream' : 'image/png'),
        filename: origFilename,
      };
    } catch (err) {
      if (fs.existsSync(rawPath)) {
        try {
          fs.unlinkSync(rawPath);
        } catch {
          // ignore
        }
      }
      this.logger.warn(`下载${kind === 'voice' ? '语音' : kind === 'sticker' ? '表情包' : kind === 'file' ? '附件' : '图片'}失败: ${(err as Error).message}`, {
        chatId: threadId,
      });
      return null;
    }
  }

  startWatch(onEvent: (evt: IncomingWxEvent) => void): void {
    this.watchActive = true;
    this.spawnWatcher(onEvent);
  }

  stopWatch(): void {
    this.watchActive = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.watchProc) {
      try {
        this.watchProc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.watchProc = null;
    }
  }

  private spawnWatcher(onEvent: (evt: IncomingWxEvent) => void): void {
    if (!this.watchActive) return;

    const wx = this.config.getSettings().wx;
    const cursorFile = this.config.resolvePath(wx.cursorFile || 'data/wx-cursor.txt');
    fs.mkdirSync(path.dirname(cursorFile), { recursive: true });

    let savedCursor = '';
    if (fs.existsSync(cursorFile)) {
      try {
        savedCursor = fs.readFileSync(cursorFile, 'utf-8').trim();
      } catch {
        savedCursor = '';
      }
    }

    const args = [...this.buildBaseArgs(), 'messages', 'watch'];
    if (savedCursor) {
      args.push('--after', savedCursor);
    }
    this.logger.info(
      `启动 wx 消息监听流: ${wx.serverUrl}${savedCursor ? ` (cursor=${savedCursor})` : ' (从最新消息开始)'}`,
    );

    const child = spawn(wx.binPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.watchProc = child;

    let buffer = '';
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');

    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const parsed = WxClient.parseWatchEventLine(rawLine);
        if (!parsed) continue;
        if (parsed.cursor) {
          try {
            fs.writeFileSync(cursorFile, parsed.cursor, 'utf-8');
          } catch {
            // ignore cursor write errors
          }
        }
        if (parsed.incoming) {
          onEvent(parsed.incoming);
        }
      }
    });

    child.stderr.on('data', (chunk: string) => {
      const text = chunk.trim();
      if (text) {
        this.logger.warn(`wx watch stderr: ${text.slice(0, 300)}`);
      }
    });

    child.on('error', (err) => {
      this.logger.error(`wx watch 进程错误: ${err.message}`);
    });

    child.on('close', (code) => {
      if (this.watchProc === child) {
        this.watchProc = null;
      }
      if (!this.watchActive) return;

      const delay = this.config.getSettings().wx.reconnectDelayMs || 3000;
      this.logger.warn(`wx watch 进程退出 (code=${code})，${delay}ms 后重连...`);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.spawnWatcher(onEvent);
      }, delay);
    });
  }

  static parseWatchEventLine(
    rawLine: string,
  ): { cursor?: string; incoming?: IncomingWxEvent } | null {
    const line = rawLine.trim();
    if (!line) return null;
    try {
      const parsed = JSON.parse(line) as WxWatchEvent;
      const ev = parsed.event ?? parsed;
      const cursor = ev.cursor ? String(ev.cursor) : undefined;
      const kind = ev.kind;
      const data = ev.data;
      const isCommitted = kind === 'message.committed';
      const isFileUploadCompleted =
        kind === 'message.updated' && data?.change === 'file_upload_completed';

      if ((isCommitted || isFileUploadCompleted) && data?.threadId && data?.messageId) {
        return {
          cursor,
          incoming: {
            cursor,
            kind,
            change: data.change,
            threadId: data.threadId,
            messageId: data.messageId,
            direction: data.direction ?? 'incoming',
            origin: data.origin,
          },
        };
      }
      return cursor ? { cursor } : null;
    } catch {
      // Ignore non-JSON heartbeat/progress lines
      return null;
    }
  }

  static isUploadingFilePlaceholder(msg: WxMessage): boolean {
    if (msg.type !== 49) return false;
    if (msg.appMessageType === 74) return true;
    const body = (msg.body ?? '').trim();
    return /^\[File uploading\]/i.test(body);
  }

  static formatMessageContent(msg: WxMessage, resolvedQuoteSenderName?: string): string {
    const parts: string[] = [];

    if (msg.quote) {
      const qSender = resolvedQuoteSenderName || msg.quote.senderName || msg.quote.senderId || '某人';
      const qBody = (msg.quote.body || msg.quote.text || msg.quote.embeddedText || '[非文本消息]').trim();
      parts.push(`[引用 ${qSender}: ${qBody.slice(0, 80)}]`);
    }

    const body = (msg.body ?? '').trim();
    if (body) {
      parts.push(body);
    } else if (msg.link?.title) {
      parts.push(`[链接: ${msg.link.title}]`);
    } else {
      switch (msg.type) {
        case 3:
          parts.push('[图片]');
          break;
        case 34:
          parts.push('[语音]');
          break;
        case 43:
          parts.push('[视频]');
          break;
        case 47:
          parts.push('[表情包]');
          break;
        case 49:
          parts.push(msg.appMessageType === 6 ? '[文件]' : '[卡片/文件消息]');
          break;
        case 10000:
          parts.push('[系统提示]');
          break;
        default:
          parts.push(`[非文本消息 type=${msg.type}]`);
      }
    }

    return parts.join(' ').trim();
  }
}
