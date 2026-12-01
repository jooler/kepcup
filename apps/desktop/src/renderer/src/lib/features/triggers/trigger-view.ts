/**
 * 触发器（D146，todo/bot-triggers.md §8）的纯展示逻辑：状态动作、触发源 /
 * 触发时机的文案键与「触发过几次」。返回 i18n 键与参数，由组件 `t` 翻译，
 * 便于单测。
 *
 * 类型与标题口径都直接取自 `@kepcup/shared`（`TriggerEntry` / `triggerDisplayTitle`），
 * 不在这里另存一份声明，契约改动时编译期就会对不上。
 *
 * 不复用 `schedule-view`：触发器有 `paused` 状态，且没有「到期时间」概念
 * （只有应用启动这一评估时机），语义与定时任务不同（§附）。
 */
import type { TriggerEntry, TriggerKind, TriggerStatus } from '@kepcup/shared';

export type { TriggerEntry, TriggerKind, TriggerStatus };
export { triggerDisplayTitle } from '@kepcup/shared';

/** A trigger's actionable buttons: 暂停 (active) / 恢复 (paused) / 删除 (not cancelled). */
export function triggerActions(trigger: Pick<TriggerEntry, 'status'>): {
  pause: boolean;
  resume: boolean;
  cancel: boolean;
} {
  return {
    pause: trigger.status === 'active',
    resume: trigger.status === 'paused',
    cancel: trigger.status !== 'cancelled',
  };
}

/**
 * 触发源文案键。MVP 只有应用启动；后端先落地了新源、渲染端还没升级时，
 * 未知源显示「其他触发源」而不是错标成应用启动。
 */
export function triggerKindKey(
  trigger: Pick<TriggerEntry, 'kind'>,
): 'triggers.kind.appStart' | 'triggers.kind.other' {
  return trigger.kind === 'app_start' ? 'triggers.kind.appStart' : 'triggers.kind.other';
}

/**
 * 触发时机：`once` 触发一次后转 `done`，否则每次启动都评估。
 * `cooldown` 为 `null` 表示不冷却（`cooldownSec === 0` / 非法值）。
 */
export function triggerWhen(trigger: Pick<TriggerEntry, 'once' | 'cooldownSec'>): {
  key: 'triggers.when.appStart' | 'triggers.when.appStartOnce';
  cooldown: number | null;
} {
  const cooldown =
    Number.isFinite(trigger.cooldownSec) && trigger.cooldownSec > 0
      ? Math.round(trigger.cooldownSec)
      : null;
  return {
    key: trigger.once ? 'triggers.when.appStartOnce' : 'triggers.when.appStart',
    cooldown,
  };
}

/** 「已触发 N 次 / 上次触发 …」：时间格式由调用方给（组件用 toLocaleString）。 */
export function firedLabel(
  trigger: Pick<TriggerEntry, 'fireCount' | 'lastFiredAt'>,
  formatTime: (at: number) => string,
): {
  key: 'triggers.neverFired' | 'triggers.lastFired' | 'triggers.fired';
  params: Record<string, string | number>;
} {
  if (trigger.fireCount > 0) {
    return { key: 'triggers.fired', params: { count: trigger.fireCount } };
  }
  if (trigger.lastFiredAt === null) return { key: 'triggers.neverFired', params: {} };
  return { key: 'triggers.lastFired', params: { time: formatTime(trigger.lastFiredAt) } };
}
