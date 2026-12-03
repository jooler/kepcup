/**
 * 左栏 Bot 条目的「进行中任务数」徽标（纯逻辑，可单测）。
 *
 * 数据口径：`tasks.activeByBot` 给一份跨对话的进行中任务归属快照，之后由
 * `task.updated` 增量维护（进度推送很频繁，不能每条事件都重拉全量）。台账是
 * taskId → botId 的 Map——只有落在进行中的任务才在里面，计数从台账现算，
 * 不会因为重复事件重复累加，也不会扣成负数。
 */
export interface ActiveTaskRef {
  taskId: string;
  botId: string;
}

/** 进行中口径与 `isActiveTask` 一致：submitted（queued）/ running（含等待态）。 */
export function isActiveTaskState(state: string): boolean {
  return state === 'submitted' || state === 'running';
}

/** taskId → botId；只收有归属的任务（botId 为空的事件不参与徽标）。 */
export type ActiveTaskLedger = Map<string, string>;

export function ledgerFromSnapshot(tasks: readonly ActiveTaskRef[]): ActiveTaskLedger {
  const ledger: ActiveTaskLedger = new Map();
  for (const task of tasks) {
    if (task.taskId.length > 0 && task.botId.length > 0) ledger.set(task.taskId, task.botId);
  }
  return ledger;
}

export interface ActiveTaskUpdate {
  taskId: string;
  botId: string | null;
  state: string;
}

/**
 * 把一条 `task.updated` 应用到台账，返回改动的任务 id（空数组 = 无变化）。
 *
 * - 进入进行中：记入台账（已有同归任务不重复记）；
 * - 离开进行中：台账里有的才移除——未知任务的终态事件直接忽略，不扣别人的数；
 * - botId 为空且是进行中：忽略（会话级 run 不属于任何 Bot 徽标）。
 */
export function applyTaskUpdate(
  ledger: ActiveTaskLedger,
  update: ActiveTaskUpdate,
): string[] {
  const known = ledger.get(update.taskId);
  if (isActiveTaskState(update.state)) {
    if (update.botId === null || known === update.botId) return [];
    ledger.set(update.taskId, update.botId);
    return [update.taskId];
  }
  if (known === undefined) return [];
  ledger.delete(update.taskId);
  return [update.taskId];
}

/** 台账 → 每 Bot 的进行中任务数（没有任务的 Bot 不出现）。 */
export function countsByBot(ledger: ActiveTaskLedger): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const botId of ledger.values()) counts[botId] = (counts[botId] ?? 0) + 1;
  return counts;
}

/** 拉取期间到达的事件（快照可能早于/晚于它们）。 */
export interface SnapshotDelta {
  added: Set<string>;
  removed: Set<string>;
}

/**
 * 用快照重建台账，再叠上拉取期间的事件：新增的任务保留当前归属，已结束的
 * 任务从快照里删掉——避免慢响应把期间的变化盖回去。
 */
export function mergeSnapshot(
  snapshot: readonly ActiveTaskRef[],
  current: ActiveTaskLedger,
  delta: SnapshotDelta,
): ActiveTaskLedger {
  const next = ledgerFromSnapshot(snapshot);
  for (const taskId of delta.added) {
    const botId = current.get(taskId);
    if (botId !== undefined) next.set(taskId, botId);
  }
  for (const taskId of delta.removed) next.delete(taskId);
  return next;
}
