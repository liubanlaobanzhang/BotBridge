import fs from 'node:fs';
import path from 'node:path';
import type { AiStudioClient } from './aiStudioClient.js';
import {
  assertPathInsideRoot,
  ensureSecureDir,
  writeFileSecureAtomic,
} from './securityUtils.js';

export type StickerSource = 'wx_saved' | 'uploaded';

export interface StickerEntry {
  id: string;
  pack?: string;
  source: StickerSource;
  description: string;
  tags: string[];
  mood?: string;
  previewFile?: string; // relative to data/stickers-cache
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  usedCount: number;
}

export interface StickerAutoTagResult {
  description: string;
  mood: string;
  tags: string[];
}

const STICKER_TOKEN_RE = /\[\s*sticker\s*:\s*([a-zA-Z0-9._:/-]+)\s*\]/gi;

export function detectImageMimeFromMagic(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: '.png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { mime: 'image/gif', ext: '.gif' };
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }
  return null;
}

/**
 * 提取并剥离回复正文中的所有 `[sticker:<id>]` 标记。
 * 仅保留位于启用白名单 `validIds` 内、去重且不超过 `maxCount` 个的 ID。
 */
export function extractStickerTokens(
  text: string,
  validIds: Set<string>,
  maxCount = 1,
): { cleanedText: string; stickerIds: string[] } {
  if (!text) return { cleanedText: '', stickerIds: [] };
  const limit = Math.max(1, Math.min(3, Math.floor(maxCount || 1)));
  const found: string[] = [];
  const seen = new Set<string>();

  const stripped = text.replace(STICKER_TOKEN_RE, (_match, rawId: string) => {
    const id = String(rawId || '').trim();
    if (id && validIds.has(id) && !seen.has(id) && found.length < limit) {
      seen.add(id);
      found.push(id);
    }
    return '';
  });

  const cleanedText = stripped
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { cleanedText, stickerIds: found };
}

export async function autoTagStickerImage(
  imagePath: string,
  mimeType: string,
  aiStudio?: AiStudioClient | null,
): Promise<StickerAutoTagResult | null> {
  if (!aiStudio || !aiStudio.isReady()) return null;
  if (!imagePath || !fs.existsSync(imagePath)) return null;
  try {
    const stat = fs.statSync(imagePath);
    if (stat.size === 0 || stat.size > 8 * 1024 * 1024) return null;
    const res = await aiStudio.runPrompt({
      prompt: [
        '请识别这张微信表情包的画面、文字、梗和情绪，用于机器人选图索引。',
        '严格只输出一段合法 JSON，不要 markdown 代码块或额外解释：',
        '{"description":"简短中文说明(<=25字)","mood":"情绪词(如开心/无语/委屈/比心/吃瓜/晚安)","tags":["标签1","标签2","标签3"]}',
      ].join('\n'),
      images: [{ absolutePath: imagePath, mimeType: mimeType || 'image/png' }],
      timeoutSeconds: 30,
    });
    const raw = (res.response || '').trim();
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]) as {
      description?: unknown;
      mood?: unknown;
      tags?: unknown;
    };
    const description = String(parsed.description || '').trim().slice(0, 60);
    const mood = String(parsed.mood || '').trim().slice(0, 20);
    const tags = Array.isArray(parsed.tags)
      ? parsed.tags.map((t) => String(t || '').trim().slice(0, 16)).filter(Boolean).slice(0, 6)
      : [];
    if (!description && tags.length === 0) return null;
    return { description: description || '微信表情包', mood, tags };
  } catch {
    return null;
  }
}

export class StickerStore {
  private readonly filePath: string;
  readonly cacheDir: string;
  private items: StickerEntry[] = [];
  private loadedMtimeMs = -1;

  constructor(rootDir: string) {
    this.filePath = path.join(rootDir, 'data', 'stickers.json');
    this.cacheDir = path.join(rootDir, 'data', 'stickers-cache');
    this.load(true);
  }

  private load(force = false): void {
    if (!fs.existsSync(this.filePath)) {
      this.items = [];
      this.loadedMtimeMs = -1;
      return;
    }
    try {
      const st = fs.statSync(this.filePath);
      if (!force && st.mtimeMs === this.loadedMtimeMs) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as {
        items?: StickerEntry[];
      };
      this.items = Array.isArray(raw?.items)
        ? raw.items.filter((x) => x && typeof x.id === 'string' && x.id.trim().length > 0)
        : [];
      this.loadedMtimeMs = st.mtimeMs;
    } catch {
      this.items = [];
    }
  }

  private save(): void {
    ensureSecureDir(path.dirname(this.filePath), 0o700);
    writeFileSecureAtomic(
      this.filePath,
      JSON.stringify({ version: 1, items: this.items }, null, 2) + '\n',
      0o600,
    );
    try {
      this.loadedMtimeMs = fs.statSync(this.filePath).mtimeMs;
    } catch {
      this.loadedMtimeMs = -1;
    }
  }

  list(): StickerEntry[] {
    this.load(false);
    return this.items.map((x) => ({ ...x, tags: [...(x.tags || [])] }));
  }

  get(id: string): StickerEntry | null {
    this.load(false);
    const hit = this.items.find((x) => x.id === id);
    return hit ? { ...hit, tags: [...(hit.tags || [])] } : null;
  }

  getEnabledIds(): Set<string> {
    this.load(false);
    return new Set(this.items.filter((x) => x.enabled !== false).map((x) => x.id));
  }

  upsert(entry: {
    id: string;
    pack?: string;
    source: StickerSource;
    description?: string;
    tags?: string[];
    mood?: string;
    previewFile?: string;
    enabled?: boolean;
  }): StickerEntry {
    this.load(false);
    const id = entry.id.trim();
    if (!id) throw new Error('表情包 ID 不能为空');
    const now = Date.now();
    const idx = this.items.findIndex((x) => x.id === id);
    if (idx >= 0) {
      const prev = this.items[idx];
      const next: StickerEntry = {
        ...prev,
        pack: entry.pack !== undefined ? entry.pack : prev.pack,
        source: entry.source || prev.source,
        description:
          entry.description !== undefined && entry.description.trim()
            ? entry.description.trim().slice(0, 80)
            : prev.description,
        tags: entry.tags !== undefined ? entry.tags.map((t) => t.trim()).filter(Boolean).slice(0, 8) : prev.tags,
        mood: entry.mood !== undefined ? entry.mood.trim().slice(0, 24) : prev.mood,
        previewFile: entry.previewFile !== undefined ? entry.previewFile : prev.previewFile,
        enabled: entry.enabled !== undefined ? entry.enabled : prev.enabled,
        updatedAt: now,
      };
      this.items[idx] = next;
      this.save();
      return { ...next, tags: [...next.tags] };
    }
    const created: StickerEntry = {
      id,
      pack: entry.pack,
      source: entry.source,
      description: (entry.description || '').trim().slice(0, 80) || '微信表情包',
      tags: (entry.tags || []).map((t) => t.trim()).filter(Boolean).slice(0, 8),
      mood: (entry.mood || '').trim().slice(0, 24) || undefined,
      previewFile: entry.previewFile,
      enabled: entry.enabled !== false,
      createdAt: now,
      updatedAt: now,
      usedCount: 0,
    };
    this.items.unshift(created);
    this.save();
    return { ...created, tags: [...created.tags] };
  }

  updateMeta(
    id: string,
    patch: { description?: string; tags?: string[]; mood?: string; enabled?: boolean },
  ): StickerEntry {
    this.load(false);
    const hit = this.items.find((x) => x.id === id);
    if (!hit) throw new Error('未找到该表情包');
    if (typeof patch.description === 'string') hit.description = patch.description.trim().slice(0, 80);
    if (typeof patch.mood === 'string') hit.mood = patch.mood.trim().slice(0, 24);
    if (Array.isArray(patch.tags)) {
      hit.tags = patch.tags.map((t) => String(t).trim().slice(0, 20)).filter(Boolean).slice(0, 8);
    }
    if (typeof patch.enabled === 'boolean') hit.enabled = patch.enabled;
    hit.updatedAt = Date.now();
    this.save();
    return { ...hit, tags: [...hit.tags] };
  }

  incrementUsed(id: string): void {
    this.load(false);
    const hit = this.items.find((x) => x.id === id);
    if (!hit) return;
    hit.usedCount = (hit.usedCount || 0) + 1;
    hit.updatedAt = Date.now();
    this.save();
  }

  remove(id: string): StickerEntry | null {
    this.load(false);
    const idx = this.items.findIndex((x) => x.id === id);
    if (idx < 0) return null;
    const [removed] = this.items.splice(idx, 1);
    this.save();
    if (removed.previewFile) {
      try {
        const full = this.resolvePreviewPath(removed.previewFile);
        if (full && fs.existsSync(full)) fs.unlinkSync(full);
      } catch {
        // ignore
      }
    }
    return removed;
  }

  savePreviewFile(stickerId: string, buf: Buffer, ext: string): string {
    ensureSecureDir(this.cacheDir, 0o700);
    const safeId = stickerId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    const safeExt = ['.png', '.jpg', '.gif', '.webp'].includes(ext.toLowerCase()) ? ext.toLowerCase() : '.png';
    const fileName = `${safeId}${safeExt}`;
    const full = assertPathInsideRoot(this.cacheDir, fileName);
    fs.writeFileSync(full, buf);
    return fileName;
  }

  resolvePreviewPath(previewFile: string | undefined): string | null {
    if (!previewFile) return null;
    try {
      const full = assertPathInsideRoot(this.cacheDir, previewFile);
      return fs.existsSync(full) ? full : null;
    } catch {
      return null;
    }
  }

  buildPromptBlock(maxItems = 40): string {
    this.load(false);
    const enabled = this.items.filter((x) => x.enabled !== false);
    if (enabled.length === 0) return '';
    const sample = enabled.slice(0, maxItems);
    const lines = sample.map((s) => {
      const tags = (s.tags || []).join('/');
      const mood = s.mood ? `情绪:${s.mood}` : '';
      const meta = [mood, tags ? `标签:${tags}` : ''].filter(Boolean).join(', ');
      return `- [sticker:${s.id}] ${s.description}${meta ? ` (${meta})` : ''}`;
    });
    return [
      '【可用表情包（克制使用，仅在情绪/语境特别契合时附带）】',
      ...lines,
      '如需发表情包，请在回复末尾单独附加标记 `[sticker:对应ID]`（例如 `[sticker:abc123]`）；不要每条回复都发，绝不要编造不存在的 ID。',
    ].join('\n');
  }
}
