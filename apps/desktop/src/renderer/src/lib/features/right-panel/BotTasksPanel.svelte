<script lang="ts">
  import { CircleCheck, CircleSlash, CircleX, Clock, Loader2, ListTodo } from '@lucide/svelte';
  import type { TaskView } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { isActiveTask, isBackgroundTask } from '$lib/features/tasks/task-view';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { sidebarLayout } from '$lib/features/sidebar/sidebar-layout.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { Button } from '$lib/components/ui/button';
  import { botTasks } from './bot-tasks.svelte';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { shouldLoadMore } from './bot-tasks-pagination';

  /**
   * D116 Bot 详情「任务」tab（docs/design/56 §2）：该 Bot 拉起的全部任务（跨
   * 对话全集），进行中 / 已完成分组；行点击在主区打开任务详情页（右栏不动）。
   * 数据来自共享的 botTasks store（RightPanel 的 tab 徽标读同一份），面板内只
   * 提供手动刷新；实时续期由 store 的 `task.updated` 订阅承担。
   */
  let {
    botId,
    testid = 'bot-tasks-panel',
    source = 'local',
  }: {
    botId: string;
    testid?: string;
    /** 数据来源（'local' 或 team:<hash>）：列表与 task.updated 都走该来源连接。 */
    source?: SourceId;
  } = $props();

  const slice = $derived(botTasks.sliceOf(source));
  const items = $derived(slice.botId === botId ? slice.items : []);
  const loading = $derived(slice.loading);
  const activeItems = $derived(items.filter((entry) => isActiveTask(entry)));
  const doneItems = $derived(items.filter((entry) => !isActiveTask(entry)));

  const loadingMore = $derived(slice.botId === botId ? slice.loadingMore : false);
  const hasMore = $derived(slice.botId === botId ? slice.hasMore : false);
  const loadMoreFailed = $derived(slice.botId === botId ? slice.loadMoreFailed : false);

  /** 列表滚动容器与末尾哨兵（IntersectionObserver 的 root / target）。 */
  let listEl = $state<HTMLUListElement | null>(null);
  let sentinelEl = $state<HTMLLIElement | null>(null);
  let sentinelVisible = $state(false);

  // 触底加载：root 是列表自己的滚动容器，提前 200px 开始拉下一页。切换 Bot /
  // 列表卸载时 listEl / sentinelEl 置空，effect cleanup 会 disconnect。
  $effect(() => {
    const targetBot = botId;
    const root = listEl;
    const target = sentinelEl;
    if (root === null || target === null || typeof IntersectionObserver === 'undefined') return;
    if (botTasks.sliceOf(source).botId !== targetBot) return;
    const observer = new IntersectionObserver(
      (entries) => {
        sentinelVisible = entries.some((entry) => entry.isIntersecting);
      },
      { root, rootMargin: '200px 0px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  });

  // 哨兵在视野内就继续拉：内容不足一屏、或追加后哨兵仍在视野内时，靠
  // loadingMore 抖动再放行下一页（shouldLoadMore 挡住重复请求与失败重试）。
  $effect(() => {
    if (!sentinelVisible) {
      // 上一次追加失败：离开底部后才允许重试（避免断网时 effect 死循环）。
      botTasks.clearLoadMoreFailure(source);
      return;
    }
    if (
      shouldLoadMore({
        botLoaded: slice.botId === botId,
        hasMore: slice.hasMore,
        loading: slice.loading,
        loadingMore: slice.loadingMore,
        failed: slice.loadMoreFailed,
      })
    ) {
      void botTasks.loadMore(source);
    }
  });

  // 换 Bot / 列表卸载（items 归零 → ul 卸载）：可见性与失败标记一起作废，避免
  // 旧面板的哨兵把新 Bot 的第一页续拉下去。
  $effect(() => {
    if (listEl !== null) return;
    sentinelVisible = false;
    botTasks.clearLoadMoreFailure(source);
  });

  function open(task: TaskView, event: Event): void {
    // 覆盖层 / 抽屉形态下任务详情页都在右栏背后——先收层再打开，否则点击
    //「没有任何可见反馈」：窄屏全屏覆盖层收 botDetailOpen，宽屏中窄的覆盖
    // 抽屉收 rightPanelCollapsed（并排形态不需要，右栏与任务详情同屏）。
    if (sidebarLayout.panelAsOverlay) narrowLayout.closeBotDetail();
    else if (sidebarLayout.panelAsDrawer) shell.rightPanelCollapsed = true;
    const trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    // 台账记任务自己的会话：切回该会话时任务页原位恢复（与任务卡打开同语义）。
    tasks.openDetail(task.taskId, trigger, task.conversationId, source);
  }

  function whenText(task: TaskView): string {
    return new Date(task.startedAt ?? task.createdAt).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  /** 进行中行内联的状态提示：排队原因 / 等待用户输入（与详情页 hint 行同口径）。 */
  function hintOf(task: TaskView): string {
    if (task.queueReason !== null)
      return task.queueReason.length > 0
        ? t('task.queued', { reason: task.queueReason })
        : t('task.waitingStart');
    if (task.awaitingInput) return t('task.awaitingInput');
    return '';
  }
</script>

<div class="flex min-h-0 flex-1 flex-col gap-3" data-testid={testid}>
  <!-- 水平留白（px-4）下沉到本面板各子元素：滚动列表横向贴满右栏，
       滚动条贴最右缘，条目左右视觉边距保持不变。 -->
  <div class="flex items-center justify-between gap-2 px-4">
    <p class="text-xs text-muted-foreground">{t('rightPanel.tasksHint')}</p>
    <Button
      size="sm"
      variant="outline"
      disabled={loading}
      onclick={() => void botTasks.load(botId, source)}
      data-testid={`${testid}-refresh`}
    >
      {t('common.refresh')}
    </Button>
  </div>

  {#if loading && items.length === 0}
    <p class="px-4 text-sm text-muted-foreground" data-testid={`${testid}-loading`}>…</p>
  {:else if items.length === 0}
    <p class="px-4 text-sm text-muted-foreground" data-testid={`${testid}-empty`}>
      {t('rightPanel.tasksEmpty')}
    </p>
  {:else}
    <ul
      bind:this={listEl}
      class="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1"
      data-testid={`${testid}-list`}
    >
      {#if activeItems.length > 0}
        <li
          class="flex items-center gap-1 px-5 pt-1 text-[11px] font-medium text-muted-foreground"
          data-testid={`${testid}-active-label`}
        >
          <ListTodo class="size-3" aria-hidden="true" />
          {t('rightPanel.tasksActiveGroup', { count: activeItems.length })}
        </li>
      {/if}
      {#each activeItems as task (task.taskId)}
        <li class="px-4">
          <button
            type="button"
            class="w-full rounded-md border p-2 text-left transition-colors hover:bg-accent/50"
            onclick={(event) => open(task, event)}
            data-testid={`bot-task-item-${task.taskId}`}
          >
            <div class="flex min-w-0 items-center gap-1.5">
              {#if task.state === 'running'}
                <Loader2
                  class="size-3.5 shrink-0 animate-spin text-muted-foreground"
                  aria-hidden="true"
                />
              {:else}
                <Clock class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              {/if}
              <span class="min-w-0 flex-1 truncate text-sm" data-testid="bot-task-title">
                {task.title.length > 0 ? task.title : t('task.run.taskId', { id: task.taskId })}
              </span>
              {#if isBackgroundTask(task)}
                <!-- D153：后台事务照常列在任务 tab（过程不进对话），行内标明来源。 -->
                <span
                  class="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
                  data-testid="bot-task-background">{t('task.backgroundBadge')}</span
                >
              {/if}
              {#if task.writes}
                <span
                  class="shrink-0 rounded-md bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-700 dark:text-sky-400"
                  >{t('task.run.writes')}</span
                >
              {/if}
            </div>
            <p class="mt-0.5 truncate text-xs text-muted-foreground" data-testid="bot-task-meta">
              {t(`task.state.${task.state}`)}
              · {whenText(task)}{#if hintOf(task).length > 0}
                · <span class="text-amber-700 dark:text-amber-400">{hintOf(task)}</span>{/if}
            </p>
          </button>
        </li>
      {/each}
      {#if doneItems.length > 0}
        <li
          class="flex items-center gap-1 px-5 pt-2 text-[11px] font-medium text-muted-foreground"
          data-testid={`${testid}-done-label`}
        >
          {t('rightPanel.tasksDoneGroup', { count: doneItems.length })}
        </li>
      {/if}
      {#each doneItems as task (task.taskId)}
        <li class="px-4">
          <button
            type="button"
            class="w-full rounded-md border p-2 text-left transition-colors hover:bg-accent/50"
            onclick={(event) => open(task, event)}
            data-testid={`bot-task-item-${task.taskId}`}
          >
            <div class="flex min-w-0 items-center gap-1.5">
              {#if task.state === 'completed'}
                <CircleCheck
                  class="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                  aria-hidden="true"
                />
              {:else if task.state === 'failed' || task.state === 'interrupted'}
                <CircleX class="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
              {:else}
                <CircleSlash class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              {/if}
              <span class="min-w-0 flex-1 truncate text-sm" data-testid="bot-task-title">
                {task.title.length > 0 ? task.title : t('task.run.taskId', { id: task.taskId })}
              </span>
              {#if isBackgroundTask(task)}
                <!-- D153：后台事务照常列在任务 tab（过程不进对话），行内标明来源。 -->
                <span
                  class="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
                  data-testid="bot-task-background">{t('task.backgroundBadge')}</span
                >
              {/if}
              {#if task.writes}
                <span
                  class="shrink-0 rounded-md bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-700 dark:text-sky-400"
                  >{t('task.run.writes')}</span
                >
              {/if}
            </div>
            <p class="mt-0.5 truncate text-xs text-muted-foreground" data-testid="bot-task-meta">
              {t(`task.state.${task.state}`)}
              · {whenText(task)}
            </p>
          </button>
        </li>
      {/each}
      <!-- 滚动哨兵：进视野即加载下一页（hasMore=false 后保留但不再触发）。 -->
      <li
        bind:this={sentinelEl}
        class="h-px"
        aria-hidden="true"
        data-testid={`${testid}-sentinel`}
      ></li>
    </ul>
    {#if loadingMore}
      <p
        class="px-4 text-center text-xs text-muted-foreground"
        data-testid={`${testid}-loading-more`}
      >
        {t('rightPanel.tasksLoadingMore')}
      </p>
    {:else if loadMoreFailed}
      <p
        class="px-4 text-center text-xs text-muted-foreground"
        data-testid={`${testid}-load-more-failed`}
      >
        {t('rightPanel.tasksLoadMoreFailed')}
      </p>
    {:else if !hasMore && items.length > 0}
      <p class="px-4 text-center text-xs text-muted-foreground" data-testid={`${testid}-no-more`}>
        {t('rightPanel.tasksNoMore')}
      </p>
    {/if}
  {/if}
</div>
