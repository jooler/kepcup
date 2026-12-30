import type { TaskView } from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';

/**
 * 模型额度 / 余额耗尽排队通知：任务因模型额度耗尽执行失败并进入失败自动重试
 * 的退避等待（`TaskView.queueCode === 'quota_exhausted'`）时，在右下角堆叠一条
 * 红色通知（渲染见 `lib/features/tasks/TaskQuotaNoticeStack.svelte`）——不自动
 * 关闭（没有计时器，只能用户手动关）、多条按任务独立叠加（不受通用 Toaster
 * 的 `visibleToasts` 切片限制）、同一任务只弹一次（重试期间反复进入退避排队
 * 不刷屏，用户关掉后也不会再弹）。
 */
export interface TaskQuotaNotice {
  taskId: string;
  /** 任务标题（空白时兜底为 taskId），用于通知正文。 */
  title: string;
}

class TaskQuotaNotices {
  #started = false;
  /** 已弹过通知的任务（同一任务重试期间反复进入退避排队不再重复打扰）。 */
  readonly #notified = new Set<string>();
  notices = $state<TaskQuotaNotice[]>([]);

  start(): void {
    if (this.#started) return;
    this.#started = true;
    core.onEvent('task.updated', (payload) => this.observe(payload as { task?: TaskView }));
  }

  observe(payload: { task?: TaskView }): void {
    const task = payload.task;
    if (task === undefined || task.queueCode !== 'quota_exhausted') return;
    if (this.#notified.has(task.taskId)) return;
    this.#notified.add(task.taskId);
    const title = task.title.trim().length > 0 ? task.title : task.taskId;
    this.notices.push({ taskId: task.taskId, title });
  }

  /** 用户手动关闭某条通知（已关闭的同一任务不会再弹）。 */
  dismiss(taskId: string): void {
    const index = this.notices.findIndex((notice) => notice.taskId === taskId);
    if (index === -1) return;
    this.notices.splice(index, 1);
  }
}

export const taskQuotaNotices = new TaskQuotaNotices();
