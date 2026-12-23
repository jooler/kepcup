import type { TaskView } from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';
import {
  applyTaskUpdate,
  countsByBot,
  mergeSnapshot,
  type ActiveTaskLedger,
  type SnapshotDelta,
} from './bot-active-tasks';

/**
 * 左栏 Bot 条目的「进行中任务数」徽标：`tasks.activeByBot` 建一次台账
 * （跨对话，只含进行中任务的 id 归属），之后由 `task.updated` 增量维护；
 * 窗口重新聚焦时轻量重拉一次兜底（进度推送非常频繁，不为每条事件重拉）。
 *
 * 拉取失败时保持当前计数（首次为空）：不拿旧数据错配到别的 Bot 头上。
 */
export class BotActiveTasksState {
  /** botId → 进行中任务数；没有任务的 Bot 不出现。 */
  counts = $state<Record<string, number>>({});
  // Plain Map: bookkeeping, not UI state.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  #ledger: ActiveTaskLedger = new Map();
  #started = false;
  /** 在途拉取期间的事件，响应落地时再叠上去（只认最新一次，seq 兜底）。 */
  #inflight: SnapshotDelta | null = null;
  /** 单飞：并发触发（聚焦 / 切 Bot / 挂载）共享同一次在途拉取，不重叠堆积。 */
  #pulling: Promise<void> | null = null;
  #seq = 0;

  start(): void {
    if (this.#started) return;
    this.#started = true;
    core.onEvent('task.updated', (payload) => {
      const view = (payload as { task?: TaskView }).task;
      if (view === undefined) return;
      // TaskView 的 background 一并交给纯逻辑：后台事务的增量直接忽略（D153）。
      const changed = applyTaskUpdate(this.#ledger, view);
      if (changed.length === 0) return;
      if (this.#inflight !== null) {
        for (const taskId of changed) {
          if (this.#ledger.has(taskId)) this.#inflight.added.add(taskId);
          else this.#inflight.removed.add(taskId);
        }
      }
      this.counts = countsByBot(this.#ledger);
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', () => void this.refresh());
    }
    void this.refresh();
  }

  countFor(botId: string): number {
    return this.counts[botId] ?? 0;
  }

  refresh(): Promise<void> {
    if (this.#pulling !== null) return this.#pulling;
    const pulling = this.#pull().finally(() => {
      if (this.#pulling === pulling) this.#pulling = null;
    });
    this.#pulling = pulling;
    return pulling;
  }

  async #pull(): Promise<void> {
    const seq = (this.#seq += 1);
    // Plain Sets: bookkeeping, not UI state.
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const inflight: SnapshotDelta = { added: new Set(), removed: new Set() };
    this.#inflight = inflight;
    try {
      // 契约是 z.void()：无参调用（传 `{}` 会被 schema 拒绝 INVALID_INPUT）。
      const result = (await core.call('tasks.activeByBot')) as {
        tasks: Array<{ taskId: string; botId: string; background?: boolean }>;
      };
      if (seq !== this.#seq) return;
      this.#ledger = mergeSnapshot(result.tasks, this.#ledger, inflight);
      this.counts = countsByBot(this.#ledger);
    } catch {
      // 拉不到就保持当前计数（首次为空）；聚焦时的下一次重拉会再试。
    } finally {
      if (this.#inflight === inflight) this.#inflight = null;
    }
  }
}

export const botActiveTasks = new BotActiveTasksState();
