import type { WxMessage } from './types.js';

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeNames(selfNames?: string[]): string[] {
  if (!Array.isArray(selfNames) || selfNames.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of selfNames) {
    const trimmed = String(name ?? '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out.sort((a, b) => b.length - a.length);
}

/**
 * 判定消息是否 @ 了机器人自身。
 * 注意：文本兜底仅检查 msg.body，不检查 formattedText，避免引用旧消息中的 @ 造成误判。
 */
export function isMentioningSelf(
  msg: WxMessage,
  selfUserId?: string,
  selfNames: string[] = [],
): boolean {
  if (msg.mentions?.self === true) return true;
  if (selfUserId && msg.mentions?.userIds?.includes(selfUserId)) return true;

  const body = msg.body ?? '';
  if (!body) return false;

  const names = normalizeNames(selfNames);
  for (const nick of names) {
    if (body.includes(`@${nick}`) || body.includes(`@${nick}\u2005`)) {
      return true;
    }
  }
  return false;
}

/**
 * 从消息正文 msg.body 中剥离 @ 提及标签与不可见空白字符，返回剩余实质文本。
 */
export function stripMentionTagsFromBody(
  msg: WxMessage,
  selfNames: string[] = [],
  selfUserId?: string,
): string {
  const raw = msg.body ?? '';
  if (!raw) return '';

  // 1. 移除微信标准 @ 标签（以专用分隔符 U+2005 结尾，不会误删邮箱）
  let cleaned = raw.replace(/@[^\r\n@\u2005]+\u2005/g, ' ');

  // 2. 移除已知自身昵称/别名/群昵称对应的 @ 标签（兼容无 U+2005 的情况）
  const names = normalizeNames(selfNames);
  let matchedKnownName = false;
  for (const name of names) {
    const pattern = new RegExp(
      `@${escapeRegExp(name)}(?=[\\s\\u2005\\u200b-\\u200f\\u2060\\ufeff]|$)`,
      'gi',
    );
    const next = cleaned.replace(pattern, ' ');
    if (next !== cleaned) {
      matchedKnownName = true;
      cleaned = next;
    } else if (new RegExp(`@${escapeRegExp(name)}`, 'i').test(raw)) {
      // 正文包含已知昵称且后面紧跟非空白内容（如 "@哈基米？"），说明不是未知群昵称
      matchedKnownName = true;
    }
  }

  // 3. 清理空白与零宽/格式字符
  cleaned = cleaned.replace(/[\s\u2005\u200b-\u200f\u2060\ufeff]+/g, ' ').trim();
  if (!cleaned) return '';

  // 4. 兜底：若 wx 明确标记 @ 了自己、未命中已知昵称，且原正文仅为孤立单个 @token（如刚改群昵称缓存未刷新）
  const explicitlyMentionsSelf =
    msg.mentions?.self === true || Boolean(selfUserId && msg.mentions?.userIds?.includes(selfUserId));
  if (!matchedKnownName && explicitlyMentionsSelf) {
    const compactRaw = raw.replace(/[\u200b-\u200f\u2060\ufeff]/g, '').trim();
    if (/^@[^\s@]+$/.test(compactRaw)) {
      return '';
    }
  }

  return cleaned;
}

/**
 * 判定一条被 @ 的消息是否属于「消息内没有内容（空 @）」。
 */
export function isEmptyMentionMessage(
  msg: WxMessage,
  selfNames: string[] = [],
  selfUserId?: string,
): boolean {
  if (msg.quote) return false;
  if (msg.link?.url || msg.link?.title) return false;
  if (Array.isArray(msg.media) && msg.media.length > 0) return false;
  if (typeof msg.type === 'number' && msg.type !== 1) return false;

  return stripMentionTagsFromBody(msg, selfNames, selfUserId).length === 0;
}
