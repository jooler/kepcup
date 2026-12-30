import type { EffectStatus, Run, TaskChanges, TaskView } from '@kepcup/shared';

/**
 * 任务卡与状态行的纯展示逻辑（D75，docs/design/30-supervisor-and-tasks.md
 * §4.3 / §6.3）：从任务视图推出卡片该显示什么、能做什么。不依赖 Svelte，
 * 便于单测。
 */

/** Inject / progress lines on the card are clipped (the full text is in the conversation). */
export const TASK_CARD_LINE_MAX = 160;

export function clipLine(text: string, max: number = TASK_CARD_LINE_MAX): string {
  const flat = text.trim().replace(/\s+/g, ' ');
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** What the cancel / failure card says about the files the task touched. */
export type TaskCardChanges = TaskChanges | { kind: 'none' };

export interface TaskCardModel {
  tone: 'normal' | 'error';
  /** Why a submitted task waits ('' = no reason known yet); null once it runs. */
  queueReason: string | null;
  /** Latest progress line while the task runs (card body, clipped to 120 by core). */
  progress: string | null;
  /**
   * Full progress text (core keeps up to INTERIM_TEXT_MAX_CHARS in
   * `lastProgressFull`; falls back to `progress` for older cores / legacy
   * rows / live tool progress).
   */
  progressFull: string | null;
  /**
   * Text for the hover / focus tooltip: only set when `progressFull` differs
   * from the clipped card line (`progress`). Short lines and older cores
   * where both are equal get no tooltip — hovering would otherwise pop up a
   * copy of the card text and just flicker.
   */
  progressTooltip: string | null;
  /**
   * D148 对齐：只有任务**真的在跑**（running）时进度行才流光——与对话轮状态行
   * 同一套「文字仍在变化」的暗示。取消 / 失败 / 中断保留的最后一行是静止说明，
   * 不加流光。
   */
  progressShimmer: boolean;
  /** Why it was cancelled ('' = no reason recorded); null unless cancelled. */
  cancelReason: string | null;
  /** Failure / interruption error; null otherwise (and when `revoked` says it). */
  errorLine: string | null;
  /**
   * W3: interrupted because the user revoked a permission (error_json.reason
   * `permission_revoked`) — or, W8, switched the bot's browser profile
   * (`browser_profile_changed`), or, D152, lost the SSH capability the task
   * depended on (`ssh_revoked`); the card shows the fixed localized reason.
   */
  revoked: boolean;
  /** Which host interruption `revoked` stands for (null when not revoked). */
  interruptReason: 'permission_revoked' | 'browser_profile_changed' | 'ssh_revoked' | null;
  /**
   * Retired: change summary / revert on the task card is no longer shown.
   * Always null.
   */
  changes: TaskCardChanges | null;
  /** The failure needs a setup first (the in-chat setup card retries it). */
  setupHint: boolean;
  canCancel: boolean;
  canRetry: boolean;
  /**
   * W3（D78）: the retry is 「检查后重试」 — the interrupted task left external
   * effects (completed / unknown outcome); the review panel must be ticked first.
   */
  needsReview: boolean;
  /** Retired with the change summary — always false. */
  canRevert: boolean;
  /** D91：任务声明要用的能力 id（`app:github` / `mcp:notes`）；没声明 = 空。 */
  capabilities: string[];
  clip(text: string): string;
}

export function isActiveTask(task: Pick<TaskView, 'state'>): boolean {
  return task.state === 'submitted' || task.state === 'running';
}

/**
 * D153：后台事务（Bot 自己发起的 run / 任务）。它们照常执行，但过程与产物
 * 不进用户面对的对话流；只有显式升级（提问 / 审批 / send_message）才浮现。
 * 缺省字段按前台处理——旧数据、旧推送与前台行为完全不变。
 */
export function isBackgroundTask(task: { background?: boolean }): boolean {
  return task.background === true;
}

/**
 * 对话流只渲染前台 run 的状态行（D153 §4.10）：MessageList / VoiceModeBar
 * 在 chat-session 的 `visibleActiveRuns` 上取数，`activeRuns` 保持完整给
 * 安全控制类消费方（WorkdirSelector / BotMenu）。纯函数便于单测。
 */
export function visibleActiveRunsOf<T extends { run: { background?: boolean } }>(
  entries: readonly T[],
): T[] {
  return entries.filter((entry) => entry.run.background !== true);
}

export function taskCardModel(task: TaskView, live: { progress?: string } = {}): TaskCardModel {
  const active = isActiveTask(task);
  const endedEarly =
    task.state === 'cancelled' || task.state === 'failed' || task.state === 'interrupted';
  const cancelReason =
    task.state === 'cancelled' ? (task.cancelReason ?? task.error ?? '').trim() : null;
  const interruptReason =
    task.state === 'interrupted' &&
    (task.errorReason === 'permission_revoked' ||
      task.errorReason === 'browser_profile_changed' ||
      task.errorReason === 'ssh_revoked')
      ? task.errorReason
      : null;
  const revoked = interruptReason !== null;
  const errorLine =
    (task.state === 'failed' || task.state === 'interrupted') && !revoked ? task.error : null;
  const canRetry =
    (task.state === 'failed' || task.state === 'interrupted') &&
    task.setup === null &&
    task.continuedByTaskId === null;
  // 卡片进度以 D148 状态句（lastProgress）为准。运行中若还没有状态句，再
  // 回退到直播的工具自报（run.progress，如「正在执行命令 …」）——单任务已
  // 不再渲染底部状态行，不能把这条丢掉。终态只保留 lastProgress。
  const liveProgress = (live.progress ?? '').trim();
  const persisted =
    (task.state === 'running' || endedEarly) && task.lastProgress !== null
      ? task.lastProgress
      : null;
  const progress =
    persisted ?? (task.state === 'running' && liveProgress.length > 0 ? liveProgress : null);
  const fullPersisted = (task.lastProgressFull ?? '').trim();
  const progressFull =
    progress === null
      ? null
      : persisted !== null && fullPersisted.length > 0
        ? fullPersisted
        : progress;
  const progressTooltip =
    progressFull !== null && progress !== null && progressFull !== progress ? progressFull : null;
  return {
    tone: task.state === 'failed' || task.state === 'interrupted' ? 'error' : 'normal',
    queueReason: task.state === 'submitted' ? (task.queueReason ?? '') : null,
    progress,
    progressFull,
    progressTooltip,
    progressShimmer: task.state === 'running' && progress !== null,
    cancelReason,
    errorLine,
    revoked,
    interruptReason,
    // Change summary / file list / whole-run revert retired.
    changes: null,
    setupHint: task.state === 'failed' && task.setup !== null,
    canCancel: active,
    canRetry,
    needsReview: canRetry && task.state === 'interrupted' && task.reviewRequired === true,
    canRevert: false,
    capabilities: task.capabilities ?? [],
    clip: (text) => clipLine(text),
  };
}

/** Status badge of a ledger row on the review panel (W3): its i18n key suffix. */
export type EffectBadge = 'completed' | 'uncertain' | 'failed' | 'denied' | 'pending';

/**
 * 已完成 / 结果未知 / 失败 / 已拒绝 / 等待审批. `executing` left behind (the run
 * is gone) is shown as unknown — never as done or not done. W4 `intended`
 * (waiting on its approval) never ran: 等待审批（未执行）, never 结果未知.
 */
export function effectBadge(status: EffectStatus): EffectBadge {
  switch (status) {
    case 'completed':
    case 'failed':
    case 'denied':
      return status;
    case 'intended':
      return 'pending';
    default:
      return 'uncertain';
  }
}

/** One task line of the status line (D55 → D75: task activity). */
export interface TaskActivity {
  taskId: string;
  title: string;
  /** Latest tool / progress activity, or the queue reason. */
  activity: string;
  queued: boolean;
  /** Ms timestamp of the last activity (most recent first). */
  at: number;
}

/**
 * The status line over the conversation's in-flight tasks (§6.3): one task →
 * its title and activity; several → the count and the most recent activity
 * (expandable into the list).
 */
export function taskStatusSummary(activities: TaskActivity[]): {
  count: number;
  latest: TaskActivity | null;
} {
  const sorted = [...activities].sort((a, b) => b.at - a.at);
  return { count: activities.length, latest: sorted[0] ?? null };
}

/**
 * 底部执行状态行（TaskStatusLine）是否渲染（2026-12 用户要求去重）：任务卡
 * 已内置同一口径的流光进度行（D148：最近一条有文字且带工具调用的 assistant
 * 消息），单任务时下面再写一遍它的活动就是重复显示。只剩两种情况需要它——
 *
 * - 多任务：卡片各写各的进度，没有「几条 + 最近活动」的汇总与展开列表；
 * - 租约等待：持有者原因与「停止该任务的写入」（D140-1）只有这一个入口。
 *
 * 单任务且不等待租约 → 不渲染，状态全由任务卡承载。
 */
export function taskStatusLineVisible(input: {
  /** In-flight tasks of this conversation. */
  count: number;
  /** The single task waits for a shared workdir lease. */
  hasLease: boolean;
}): boolean {
  return input.count > 1 || input.hasLease;
}

/**
 * Applies views fetched over RPC (tasks.get / tasks.active) to the cache
 * (D75 审查 L2): a task whose `task.updated` push arrived after the fetch
 * started keeps the pushed view — it is newer. Returns the same object when
 * nothing changed.
 */
export function applyFetchedViews(
  byId: Record<string, TaskView>,
  fetched: TaskView[],
  pushedSinceFetch: (taskId: string) => boolean,
): Record<string, TaskView> {
  let next: Record<string, TaskView> | null = null;
  for (const view of fetched) {
    if (pushedSinceFetch(view.taskId)) continue;
    next ??= { ...byId };
    next[view.taskId] = view;
  }
  return next ?? byId;
}

/**
 * Bounds the cache (D75 审查 L3): keeps the open conversation's views and
 * every in-flight task; settled tasks of other conversations are dropped
 * (their cards reload them when they mount again).
 */
export function pruneTaskViews(
  byId: Record<string, TaskView>,
  keepConversationId: string,
): Record<string, TaskView> {
  return pruneTaskViewsMany(byId, new Set([keepConversationId]));
}

/**
 * Drop settled views whose conversation no session still has open. In-flight
 * tasks of any conversation stay (the status line can outlive the switch).
 */
export function pruneTaskViewsMany(
  byId: Record<string, TaskView>,
  keepConversationIds: ReadonlySet<string>,
): Record<string, TaskView> {
  const next: Record<string, TaskView> = {};
  let dropped = false;
  for (const [taskId, view] of Object.entries(byId)) {
    if (
      (view.conversationId !== null && keepConversationIds.has(view.conversationId)) ||
      isActiveTask(view)
    ) {
      next[taskId] = view;
    } else dropped = true;
  }
  return dropped ? next : byId;
}

/**
 * The runs the status line starts from on conversation open (D75 审查 L3):
 * the active ones among the latest runs (their order) plus every other active
 * run of the conversation (tasks may be older than the latest page).
 */
export function activeRunsOf(
  latest: Run[],
  allActive: Run[],
  isActive: (run: Run) => boolean,
): Run[] {
  const result = latest.filter(isActive);
  const seen = new Set(result.map((run) => run.id));
  for (const run of allActive) {
    if (isActive(run) && !seen.has(run.id)) {
      seen.add(run.id);
      result.push(run);
    }
  }
  return result;
}
