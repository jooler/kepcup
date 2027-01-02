import type { AppNoticePayload } from '@kepcup/shared';

/**
 * 记忆整理（memory_consolidation）模型不可用的失败策略（2027-01-02）：
 * 后台任务模型被 Provider 以不可恢复的错误拒绝（典型：403 RegionError
 * 「This model is not available in your country」）时，重试不会成功——
 * - 错误文案带模型名与设置指引；
 * - 以 app.notice 通知用户一次（彻底失败为 error，回退到主对话模型成功为
 *   warning）；
 * - 在 Bot 的 memory meta 里记下失败（当天 + 同一模型不再重复入队，改模型
 *   或次日自动重试）。
 */

/** Bot 的 memory meta 键：记录最近一次永久性模型失败（JSON）。 */
export const CONSOLIDATION_FAILURE_META = 'consolidation_failure';

/**
 * 提示用户的设置指引：实际 UI 为 设置 → 模型与智能体 → 后台任务模型
 * （设置目录 `models.background-model`），Bot 级条目是「这个员工的后台任务
 * 模型」（`bot.background-model`）。
 */
export const CONSOLIDATION_MODEL_HINT =
  '请在 设置 → 模型与智能体 → 后台任务模型（或该员工的「这个员工的后台任务模型」）切换为当前地区可用的模型';

/** 同一模型的通知去重窗口（多 Bot 同时失败时只弹一条，避免系统通知刷屏）。 */
export const CONSOLIDATION_NOTICE_WINDOW_MS = 10 * 60 * 1000;

export const CONSOLIDATION_MODEL_NOTICE_KEY_PREFIX = 'background-model-unavailable';

export interface ConsolidationFailureMeta {
  /** 后台任务模型（主路由）的模型 ref：入队时据此判断配置是否已变化。 */
  model: string;
  /** 实际失败的模型 ref（回退到主模型后仍失败时是主模型）。 */
  failedModel: string;
  /** 失败时间（epoch ms）。 */
  at: number;
  /** 失败当天的本地日期（YYYY-MM-DD）；跨天后允许重试。 */
  day: string;
  /** 失败原因（已截断）。 */
  reason: string;
  /** 回退成功后实际完成本次整理的主对话模型 ref（仅回退成功时有值）。 */
  fallbackModel?: string;
}

export function parseConsolidationFailure(raw: string | null): ConsolidationFailureMeta | null {
  if (raw === null || raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed['model'] !== 'string' ||
      parsed['model'].length === 0 ||
      typeof parsed['at'] !== 'number'
    ) {
      return null;
    }
    const fallbackModel =
      typeof parsed['fallbackModel'] === 'string' && parsed['fallbackModel'].length > 0
        ? parsed['fallbackModel']
        : undefined;
    return {
      model: parsed['model'],
      failedModel:
        typeof parsed['failedModel'] === 'string' ? parsed['failedModel'] : parsed['model'],
      at: parsed['at'],
      day: typeof parsed['day'] === 'string' ? parsed['day'] : '',
      reason: typeof parsed['reason'] === 'string' ? parsed['reason'] : '',
      ...(fallbackModel !== undefined ? { fallbackModel } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 是否跳过该 Bot 当天的记忆整理入队：同一本地日 + 后台任务模型仍与失败时
 * 相同才跳过；改了模型设置或到了第二天都会重新尝试。
 */
export function shouldSkipConsolidationForFailure(
  meta: ConsolidationFailureMeta | null,
  input: { today: string; modelRef: string },
): boolean {
  return (
    meta !== null &&
    meta.day === input.today &&
    input.modelRef.length > 0 &&
    meta.model === input.modelRef
  );
}

/** 失败文案：带模型名 + 原始原因 + 设置指引。 */
export function consolidationModelUnavailableMessage(input: {
  model: string;
  reason: string;
}): string {
  const reason = input.reason.replace(/\s+/g, ' ').trim().slice(0, 300);
  return `后台任务模型「${input.model}」不可用：${reason}。${CONSOLIDATION_MODEL_HINT}`;
}

function botSuffix(botName: string | null | undefined): string {
  return botName !== null && botName !== undefined && botName.trim().length > 0
    ? `（Bot「${botName.trim()}」）`
    : '';
}

export function consolidationModelUnavailableNotice(input: {
  model: string;
  botName?: string | null;
  reason: string;
}): AppNoticePayload {
  const reason = input.reason.replace(/\s+/g, ' ').trim().slice(0, 160);
  return {
    key: `${CONSOLIDATION_MODEL_NOTICE_KEY_PREFIX}:${input.model}`,
    level: 'error',
    text: `后台任务模型「${input.model}」不可用${botSuffix(input.botName)}：${reason}。记忆整理等后台任务已停止自动重试；${CONSOLIDATION_MODEL_HINT}`,
  };
}

/**
 * 后台任务模型永久失败、本次已回退到主对话模型并成功：仍要通知用户（同 10 分钟
 * 节流），告知原模型不可用、这次是用主模型完成的，以及去哪里换模型。
 */
export function consolidationModelFallbackNotice(input: {
  model: string;
  fallbackModel: string;
  botName?: string | null;
  reason: string;
}): AppNoticePayload {
  const reason = input.reason.replace(/\s+/g, ' ').trim().slice(0, 160);
  return {
    key: `${CONSOLIDATION_MODEL_NOTICE_KEY_PREFIX}:${input.model}`,
    level: 'warning',
    text: `后台任务模型「${input.model}」不可用${botSuffix(input.botName)}：${reason}。本次记忆整理已临时改用主对话模型「${input.fallbackModel}」完成（未改动你的模型设置），当天不再重复运行；${CONSOLIDATION_MODEL_HINT}`,
  };
}
