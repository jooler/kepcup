import { COMPACTION_ABANDONED_ROUND_MS } from '@kepcup/shared';

/**
 * P0-B 钉住上限（审查 I-1 / I-4）：未收尾任务链的来源轮 / 根用户消息不能在压缩
 * 与尾窗口裁剪里被永久钉死——长任务（尤其长期排队）期间会话会因此无法压缩，
 * 上下文线性膨胀直到超窗。钉住只在一段有限范围内生效：超过时间或轮数上限后
 * 释放，任务来源仍由常驻 `<task_chain>` 段与终态条目的 `<task_origin>` 兜底。
 *
 * 被钉住消息的单行渲染另有 token 硬顶：超长根用户消息（粘贴的大段全文）即使
 * 整轮被保留也不会把上下文顶出模型窗口；行头（含消息 id）保留，完整原文可用
 * `get_messages_around` 回查。
 */

/** 钉住最长时间：与压缩「放弃轮」阈值同口径（24 小时）。 */
export const TASK_PIN_MAX_AGE_MS = COMPACTION_ABANDONED_ROUND_MS;
/** 钉住轮之后最多再容 TASK_PIN_MAX_ROUNDS 轮（快照内已有更多轮即释放）。 */
export const TASK_PIN_MAX_ROUNDS = 20;
/** 被钉住消息单行的 token 硬顶（超过即裁剪该行，保留行头与消息 id）。 */
export const TASK_PIN_LINE_MAX_TOKENS = 600;

/**
 * 钉住到期判定的上下文。全部可缺省：不传 = 不过期（直接调用方 / 单测的纯函数口径）。
 */
export interface TaskPinLimits {
  /** 当前时间（ms）；与 `startedAt` 比较得出已钉住时长。 */
  now?: number | undefined;
  /** 钉住轮之后快照里已有的轮数。 */
  roundsAfter?: number | undefined;
  /** 时间上限（缺省 `TASK_PIN_MAX_AGE_MS`）。 */
  maxAgeMs?: number | undefined;
  /** 轮数上限（缺省 `TASK_PIN_MAX_ROUNDS`）。 */
  maxRounds?: number | undefined;
}

/** 该钉住是否已到期（超过时间或轮数上限）。`startedAt` = 被钉住轮 / 消息的时间。 */
export function isTaskPinExpired(startedAt: number, limits?: TaskPinLimits): boolean {
  if (limits === undefined) return false;
  const maxAgeMs = limits.maxAgeMs ?? TASK_PIN_MAX_AGE_MS;
  if (limits.now !== undefined && limits.now - startedAt >= maxAgeMs) return true;
  const maxRounds = limits.maxRounds ?? TASK_PIN_MAX_ROUNDS;
  if (limits.roundsAfter !== undefined && limits.roundsAfter > maxRounds) return true;
  return false;
}
