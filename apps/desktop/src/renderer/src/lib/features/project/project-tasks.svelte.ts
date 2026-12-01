import type { TaskView } from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';
import { compareTasksNewestFirst } from './project-tasks';

/**
 * 项目组「任务」页的数据源：`tasks.listByProject`（项目会话 + 其看板卡片子会话
 * 的全部任务，含终态，created_at 倒序）+ `task.updated` 增量续期（不轮询）。
 *
 * 一致性约定：`items` 只可能为空或属于当前 `projectId`（换项目先清空）；响应
 * 落地时与在途推送 upsert 合并（快照不覆盖期间到达的推送）；已有行原位替换，
 * 新行按 createdAt 插到正确位置。
 *
 * `task.updated` 只能给出任务自己的会话 id，判断不了「这张卡片是否属于本项目」：
 * 已知会话（项目会话 + 已见过的卡片会话）直接增量，未知会话做一次去抖重拉
 * （新卡片的第一条任务靠它出现）。
 */
class ProjectTasksState {
  /** 当前列表归属的项目会话；null = 尚未加载。 */
  projectId = $state<string | null>(null);
  items = $state<TaskView[]>([]);
  loading = $state(false);
  #started = false;
  /** Latest-wins：慢响应不得覆盖新一次 load。 */
  #seq = 0;
  /** 已确认属于本项目的会话 id（项目会话 + 见过的卡片子会话）。 */
  #conversations = new Set<string>();
  #reloadTimer: ReturnType<typeof setTimeout> | null = null;

  start(): void {
    if (this.#started) return;
    this.#started = true;
    core.onEvent('task.updated', (payload) => {
      const view = (payload as { task?: TaskView }).task;
      const projectId = this.projectId;
      if (view === undefined || projectId === null) return;
      const index = this.items.findIndex((entry) => entry.taskId === view.taskId);
      if (index >= 0) {
        // 已有行原位替换：结算 / 状态变化不打破倒序。
        const next = [...this.items];
        next[index] = view;
        this.items = next;
        return;
      }
      if (view.conversationId !== null && this.#conversations.has(view.conversationId)) {
        this.items = [...this.items, view].sort(compareTasksNewestFirst);
        return;
      }
      this.#scheduleReload();
    });
  }

  /** 去抖重拉：未知会话的推送（可能是别的主项目 / 新卡片）合批成一次请求。 */
  #scheduleReload(): void {
    if (this.#reloadTimer !== null) return;
    this.#reloadTimer = setTimeout(() => {
      this.#reloadTimer = null;
      const projectId = this.projectId;
      if (projectId !== null) void this.load(projectId);
    }, 1_000);
  }

  async load(projectId: string): Promise<void> {
    this.start();
    const seq = (this.#seq += 1);
    if (this.projectId !== projectId) {
      this.items = [];
      this.#conversations = new Set([projectId]);
    }
    this.projectId = projectId;
    this.loading = true;
    try {
      const result = (await core.call('tasks.listByProject', { projectId })) as {
        tasks: TaskView[];
      };
      if (seq !== this.#seq || this.projectId !== projectId) return;
      // upsert 合并：响应是请求时刻的快照，在途推送插入的行（较新）保留。
      // eslint-disable-next-line svelte/prefer-svelte-reactivity -- 合并用的临时台账，不进 UI 状态。
      const merged = new Map(this.items.map((entry) => [entry.taskId, entry]));
      for (const view of result.tasks) {
        merged.set(view.taskId, view);
        if (view.conversationId !== null) this.#conversations.add(view.conversationId);
      }
      this.items = [...merged.values()].sort(compareTasksNewestFirst);
    } catch {
      // 拉不到就保留当前列表（换项目场景已是空列表）；页面可重新进入。
    } finally {
      if (seq === this.#seq) this.loading = false;
    }
  }
}

export const projectTasks = new ProjectTasksState();
