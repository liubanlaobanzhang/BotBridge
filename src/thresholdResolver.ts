import type { MemberThresholdOverride, WatchChatConfig } from './types.js';

export type MemberThresholdField = keyof Omit<MemberThresholdOverride, 'displayName'>;

/**
 * 解析当前发言人批次的有效阈值：
 * - 若未配置群聊单成员覆写，返回 fallback（群级或全局默认）。
 * - 同一批次出现多位发言人时，取各发言人有效阈值中的最低值（最容易触发的那位）。
 * - 忽略 'self' 与机器人自身 wxid。
 */
export function resolveEffectiveThreshold(
  chatCfg: WatchChatConfig | undefined,
  senderIds: string[],
  field: MemberThresholdField,
  fallback: number,
  selfId?: string,
): number {
  const safeFallback = Number.isFinite(fallback) ? Math.max(0, Math.min(1, fallback)) : 0.6;
  const overrides = chatCfg?.memberThresholds;
  if (!overrides || typeof overrides !== 'object') {
    return safeFallback;
  }

  const uniqueIds = Array.from(
    new Set(
      senderIds
        .map((id) => String(id || '').trim())
        .filter((id) => id && id !== 'self' && (!selfId || id !== selfId)),
    ),
  );
  if (uniqueIds.length === 0) {
    return safeFallback;
  }

  const values: number[] = [];
  for (const sid of uniqueIds) {
    const raw = overrides[sid]?.[field];
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1) {
      values.push(raw);
    } else {
      values.push(safeFallback);
    }
  }

  return Math.min(...values);
}

/**
 * 同时解析长期/二级记忆阈值，确保有效 secondary <= longTerm。
 */
export function resolveEffectiveMemoryThresholds(
  chatCfg: WatchChatConfig | undefined,
  senderIds: string[],
  defaultLongTerm: number,
  defaultSecondary: number,
  selfId?: string,
): { memorizeThreshold: number; secondaryMemorizeThreshold: number } {
  const memorizeThreshold = resolveEffectiveThreshold(
    chatCfg,
    senderIds,
    'memorizeThreshold',
    defaultLongTerm,
    selfId,
  );
  const rawSecondary = resolveEffectiveThreshold(
    chatCfg,
    senderIds,
    'secondaryMemorizeThreshold',
    defaultSecondary,
    selfId,
  );
  return {
    memorizeThreshold,
    secondaryMemorizeThreshold: Math.min(rawSecondary, memorizeThreshold),
  };
}
