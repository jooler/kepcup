import { z } from 'zod';
import {
  TRIGGER_COOLDOWN_MAX_SEC,
  TRIGGER_DEFAULT_COOLDOWN_SEC,
  TRIGGER_NOTE_MAX_CHARS,
  TRIGGER_TITLE_MAX_CHARS,
} from '../constants.js';

/**
 * Bot 条件触发器（D146，todo/bot-triggers.md）：Bot 自己设的「条件到了就叫醒我」。
 * 与定时任务（时间点）和网页监看（页面轮询）并列的第三种唤醒源；MVP 只有
 * `app_start`（应用重启后做一次的事）。
 *
 * 触发本身走 `trigger_fire` 持久作业（去重键 `trigger_fire:{id}:boot:{bootId}`），
 * 唤醒消息是内部系统消息（触发原因 `trigger`）。
 */

/** 触发源类型。MVP 只允许创建 `app_start`（CREATABLE_TRIGGER_KINDS）。 */
export const triggerKindSchema = z.enum(['app_start', 'event', 'condition', 'webhook']);
export type TriggerKind = z.infer<typeof triggerKindSchema>;

/** MVP 可创建的触发源（工具与 RPC 都按它校验）。 */
export const CREATABLE_TRIGGER_KINDS = ['app_start'] as const;
export type CreatableTriggerKind = (typeof CREATABLE_TRIGGER_KINDS)[number];

export const triggerStatusSchema = z.enum(['active', 'paused', 'done', 'cancelled']);
export type TriggerStatus = z.infer<typeof triggerStatusSchema>;

/**
 * 判定参数。`app_start` 不带参数（每次启动评估一次）；后期源的结构各自扩展
 * （event: 事件名 + 过滤，condition: 内置信号 + 谓词，webhook: token hash）。
 */
export const triggerSourceSchema = z.object({ kind: z.literal('app_start') });
export type TriggerSource = z.infer<typeof triggerSourceSchema>;

export const triggerTitleSchema = z.string().trim().max(TRIGGER_TITLE_MAX_CHARS);
export const triggerNoteSchema = z.string().trim().min(1).max(TRIGGER_NOTE_MAX_CHARS);

/** One row of main.db `triggers` (docs/dev/03-data-model.md「triggers」). */
export const triggerSchema = z.object({
  id: z.string(),
  botId: z.string(),
  conversationId: z.string(),
  kind: triggerKindSchema,
  source: triggerSourceSchema,
  title: z.string(),
  note: z.string(),
  /** 1 = 首次触发后置 done（「重启后自检一次」就是这种用法）。 */
  once: z.boolean(),
  cooldownSec: z.number().int().min(0).max(TRIGGER_COOLDOWN_MAX_SEC),
  /** 过期后不再触发（null = 长期有效）。 */
  expiresAt: z.number().nullable(),
  status: triggerStatusSchema,
  fireCount: z.number().int(),
  lastFiredAt: z.number().nullable(),
  nextEligibleAt: z.number().nullable(),
  /** 连续失败次数（成功归零；到 TRIGGER_PAUSE_AFTER_FAILURES 自动暂停）。 */
  failures: z.number().int(),
  lastError: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Trigger = z.infer<typeof triggerSchema>;

/** triggers.list / triggers.get row: the trigger plus what the panel renders alongside. */
export const triggerEntrySchema = triggerSchema.extend({
  botName: z.string().nullable(),
});
export type TriggerEntry = z.infer<typeof triggerEntrySchema>;

/** In-conversation trigger cards (`cardType: 'trigger'`, `triggerEvent`). */
export const triggerCardEventSchema = z.enum(['created', 'fired', 'status']);
export type TriggerCardEvent = z.infer<typeof triggerCardEventSchema>;

export const TRIGGER_CARD_TYPE = 'trigger';

/** Display name: the short title, else the note's first line clipped. */
export function triggerDisplayTitle(row: Pick<Trigger, 'title' | 'note'>): string {
  const title = row.title.trim();
  if (title.length > 0) return title;
  const flat = row.note.replace(/\s+/g, ' ').trim();
  return flat.length > 24 ? `${flat.slice(0, 24)}…` : flat;
}

/** Default cooldown for a new app_start trigger (seconds). */
export function defaultTriggerCooldownSec(): number {
  return TRIGGER_DEFAULT_COOLDOWN_SEC;
}
