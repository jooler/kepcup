<script lang="ts">
  import {
    ChevronRight,
    CircleCheck,
    CircleSlash,
    CircleX,
    Clock,
    Loader2,
    ListTodo,
  } from '@lucide/svelte';
  import type { TaskView } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { isBackgroundTask } from '$lib/features/tasks/task-view';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { sidebarLayout } from '$lib/features/sidebar/sidebar-layout.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { Button } from '$lib/components/ui/button';
  import { botTasks } from './bot-tasks.svelte';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { shouldLoadMore } from './bot-tasks-pagination';
  import DetailHeader from './DetailHeader.svelte';
  import {
    BotTasksViewState,
    shouldAutoLoadMore,
    shouldClearLoadMoreFailure,
  } from './bot-tasks-view.svelte';

  /**
   * D116 Bot 详情「任务」tab（docs/design/56 §2）：该 Bot 拉起的任务（跨对话
   * 全集）。主列表只列进行中任务（无条件全部加载），已完成任务不预取——底部
   * 「已完成」条目右侧只显示轻量的已完成总数（`doneCount`）；点击进入面板内
   * 二级列表（同「产物」分类的二级页习惯，不做折叠展开），此时才按需拉取已完成
   * 列表并按 keyset 分页加载。行点击在主区打开任务详情页（右栏不动）。
   * 数据来自共享的 botTasks store（RightPanel 的 tab 徽标读同一份），面板内只
   * 提供手动刷新；实时续期由 store 的 `task.updated` 订阅承担。主 / 二级视图
   * 状态在 BotTasksViewState（换 Bot / 换来源复位回主列表）。
   *
   * 加载策略：主列表（进行中）无条件续拉所有页，不显示「没有更多了」；二级列表
   * （已完成）进入才 loadDone 拉第一页、滚动触底续拉，到底才显示「没有更多已完成
   * 任务了」。追加失败两视图都停自动续拉，点提示重试。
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
  const sameBot = $derived(slice.botId === botId);
  /** 进行中任务（主列表）：store 主列表只含 scope=active 的条目。 */
  const activeItems = $derived(sameBot ? slice.items : []);
  const loading = $derived(slice.loading);
  /** 「已完成」条目右侧的轻量总数（不拉全量条目）；null = 未知（老 core）。 */
  const doneCount = $derived(sameBot ? slice.doneCount : null);
  /** 已完成二级列表（懒加载，进入才拉）。 */
  const doneItems = $derived(sameBot ? slice.doneItems : []);
  const doneLoaded = $derived(sameBot && slice.doneLoaded);

  const viewState = new BotTasksViewState({
    botId: () => botId,
    source: () => source,
  });
  $effect(() => viewState.sync());

  const loadingMore = $derived(
    viewState.view === 'done' ? sameBot && slice.doneLoadingMore : sameBot && slice.loadingMore,
  );
  const loadMoreFailed = $derived(
    viewState.view === 'done'
      ? sameBot && slice.doneLoadMoreFailed
      : sameBot && slice.loadMoreFailed,
  );
  const hasMore = $derived(
    viewState.view === 'done'
      ? sameBot && doneLoaded && slice.doneHasMore
      : sameBot && slice.hasMore,
  );

  const doneEntryVisible = $derived((doneCount ?? 0) > 0);
  /** 主列表是否显示列表（进行中任务或可进入的已完成条目）。 */
  const mainShowList = $derived(activeItems.length > 0 || doneEntryVisible);
  const doneShowList = $derived(doneLoaded && doneItems.length > 0);

  /** 列表滚动容器与末尾哨兵（IntersectionObserver 的 root / target）。 */
  let listEl = $state<HTMLUListElement | null>(null);
  let sentinelEl = $state<HTMLLIElement | null>(null);
  let sentinelVisible = $state(false);

  // 主列表 / 二级列表共用同一个滚动容器：切换视图时滚回顶部并清掉哨兵可见性。
  let renderedView = viewState.view;
  $effect(() => {
    const current = viewState.view;
    if (current === renderedView) return;
    renderedView = current;
    sentinelVisible = false;
    if (listEl !== null) listEl.scrollTop = 0;
  });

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

  // 主列表（进行中）续拉：无条件顺序拉满全部页（不等哨兵进视野 / 滚动）。
  // shouldLoadMore 挡住重复请求与失败后的自动重试（失败时提示可点击重试）。
  $effect(() => {
    if (viewState.view !== 'main') return;
    const ready = shouldLoadMore({
      botLoaded: sameBot,
      hasMore: slice.hasMore,
      loading: slice.loading,
      loadingMore: slice.loadingMore,
      failed: slice.loadMoreFailed,
    });
    if (!shouldAutoLoadMore({ view: viewState.view, sentinelVisible, ready })) return;
    void botTasks.loadMore(source);
  });

  // 二级列表（已完成）续拉：滚动触底（哨兵进视野）拉下一页；首屏被团队端可见性
  // 滤成空页但还有下一页时列表与哨兵都不渲染，改为无条件继续拉（否则无任何出口）。
  $effect(() => {
    if (viewState.view !== 'done') return;
    const ready = shouldLoadMore({
      botLoaded: sameBot && doneLoaded,
      hasMore: slice.doneHasMore,
      loading: slice.doneLoading,
      loadingMore: slice.doneLoadingMore,
      failed: slice.doneLoadMoreFailed,
    });
    const emptyDoneList = doneLoaded && doneItems.length === 0 && slice.doneHasMore;
    if (!shouldAutoLoadMore({ view: viewState.view, sentinelVisible, ready, emptyDoneList })) {
      return;
    }
    void botTasks.loadMoreDone(source);
  });

  // 二级列表：哨兵滚出底部后清掉追加失败标记，下次触底重试同一页（避免断网时
  // effect 死循环）。主列表无条件续拉，自动清标记会立刻重试成环，改由用户点
  //「加载失败」提示手动重试；空首屏自动续拉时没有哨兵（doneShowList=false），
  // 同样不能自动清，失败后显示重试按钮。
  $effect(() => {
    if (shouldClearLoadMoreFailure(viewState.view, sentinelVisible, doneShowList)) {
      botTasks.clearDoneLoadMoreFailure(source);
    }
  });

  // 换 Bot / 列表卸载（列表收起 → ul 卸载）：可见性与失败标记一起作废，避免
  // 旧面板的哨兵把新 Bot 的第一页续拉下去。
  $effect(() => {
    if (listEl !== null) return;
    sentinelVisible = false;
    botTasks.clearLoadMoreFailure(source);
    botTasks.clearDoneLoadMoreFailure(source);
  });

  /** 点击「已完成」条目：进入二级列表，才按需拉取第一页（不预取）。 */
  function openDone(): void {
    viewState.openDone();
    void botTasks.loadDone(source);
  }

  /** 追加失败后手动重试当前页（两视图各走自己的列表；loadMore 自带守卫）。 */
  function retryLoadMore(): void {
    if (viewState.view === 'done') {
      botTasks.clearDoneLoadMoreFailure(source);
      void botTasks.loadMoreDone(source);
    } else {
      botTasks.clearLoadMoreFailure(source);
      void botTasks.loadMore(source);
    }
  }

  /** 已完成二级列表首屏加载失败后手动重试。 */
  function retryDoneLoad(): void {
    void botTasks.loadDone(source);
  }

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
  {#if viewState.view === 'done'}
    <!-- 二级列表（已完成）：返回主列表；标题显示已完成总数。 -->
    <div class="px-4" data-testid={`${testid}-done-header`}>
      <DetailHeader
        title={t('rightPanel.tasksDoneGroup', { count: doneCount ?? doneItems.length })}
        onBack={() => viewState.backToMain()}
        testid={`${testid}-done-back`}
      />
    </div>
  {:else}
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
  {/if}

  {#if viewState.view === 'done'}
    {#if doneShowList}
      <ul
        bind:this={listEl}
        class="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1"
        data-testid={`${testid}-list`}
      >
        {#each doneItems as task (task.taskId)}
          <li class="px-4">
            <button
              type="button"
              class="w-full rounded-md border p-2 text-left transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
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
    {:else if loadMoreFailed && !doneLoaded}
      <!-- 首屏加载失败：点提示重试 loadDone。 -->
      <button
        type="button"
        class="self-start px-4 text-left text-xs text-muted-foreground underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onclick={retryDoneLoad}
        data-testid={`${testid}-done-load-failed`}
      >
        {t('rightPanel.tasksLoadMoreFailed')}
      </button>
    {:else if loadMoreFailed}
      <!-- 空首屏续拉失败（团队端可见性把整页滤空但还有下一页）：点提示重试下一页。 -->
      <button
        type="button"
        class="self-start px-4 text-left text-xs text-muted-foreground underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onclick={retryLoadMore}
        data-testid={`${testid}-load-more-failed`}
      >
        {t('rightPanel.tasksLoadMoreFailed')}
      </button>
    {:else if doneLoaded && hasMore}
      <!-- 空首屏但还有下一页：自动续拉中（列表与哨兵要等有条目才渲染）。 -->
      <p class="px-4 text-sm text-muted-foreground" data-testid={`${testid}-done-loading`}>…</p>
    {:else if doneLoaded}
      <p class="px-4 text-sm text-muted-foreground" data-testid={`${testid}-done-empty`}>
        {t('rightPanel.tasksDoneEmpty')}
      </p>
    {:else}
      <p class="px-4 text-sm text-muted-foreground" data-testid={`${testid}-done-loading`}>…</p>
    {/if}
  {:else if mainShowList}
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
            class="w-full rounded-md border p-2 text-left transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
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
      <!-- 「已完成」条目：右侧显示轻量统计的已完成总数（不加载全部条目）；
           点击进入二级列表才按需分页加载。没有任何已完成任务时仍显示但置灰不可点。 -->
      <li class="px-4">
        <button
          type="button"
          class="flex w-full items-center gap-1.5 rounded-md border p-2 text-left text-sm transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
          disabled={(doneCount ?? 0) === 0}
          onclick={openDone}
          data-testid={`${testid}-done-entry`}
        >
          <CircleCheck class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate">{t('rightPanel.tasksDoneEntry')}</span>
          {#if doneCount !== null}
            <span
              class="shrink-0 text-xs text-muted-foreground tabular-nums"
              data-testid={`${testid}-done-count`}
            >
              {t('rightPanel.tasksDoneCount', { count: doneCount })}
            </span>
          {/if}
          <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      </li>
      <!-- 滚动哨兵：进视野即加载下一页（hasMore=false 后保留但不再触发）。 -->
      <li
        bind:this={sentinelEl}
        class="h-px"
        aria-hidden="true"
        data-testid={`${testid}-sentinel`}
      ></li>
    </ul>
  {:else if loading}
    <p class="px-4 text-sm text-muted-foreground" data-testid={`${testid}-loading`}>…</p>
  {:else}
    <p class="px-4 text-sm text-muted-foreground" data-testid={`${testid}-empty`}>
      {t('rightPanel.tasksEmpty')}
    </p>
  {/if}

  {#if (viewState.view === 'done' && doneShowList) || (viewState.view === 'main' && mainShowList)}
    {#if loadingMore}
      <p
        class="px-4 text-center text-xs text-muted-foreground"
        data-testid={`${testid}-loading-more`}
      >
        {t('rightPanel.tasksLoadingMore')}
      </p>
    {:else if loadMoreFailed}
      <button
        type="button"
        class="px-4 text-center text-xs text-muted-foreground underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onclick={retryLoadMore}
        data-testid={`${testid}-load-more-failed`}
      >
        {t('rightPanel.tasksLoadMoreFailed')}
      </button>
    {:else if viewState.view === 'done' && doneLoaded && !hasMore && doneItems.length > 0}
      <!-- 「没有更多了」只提醒已完成条目已到底；主列表（进行中）不显示该提示。 -->
      <p class="px-4 text-center text-xs text-muted-foreground" data-testid={`${testid}-no-more`}>
        {t('rightPanel.tasksDoneNoMore')}
      </p>
    {/if}
  {/if}
</div>
