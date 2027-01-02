<script lang="ts">
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import MemoPane from './MemoPane.svelte';
  import ChecklistPane from './ChecklistPane.svelte';
  import TodoDrawer from './TodoDrawer.svelte';
  import TodoPane from './TodoPane.svelte';
  import { useWorkbenchData, workbench } from './workbench.svelte';

  /**
   * 工作台（D90，docs/design/39-workbench.md §4）：宽屏主区的第二个视图，不进任何对话也能
   * 统筹全局。双栏——左栏顶部 tab「备忘｜待办」（当前 tab 记在 store），右栏事项（按成员分道）；
   * 窄于阈值时折成「事项 / 备忘 / 待办」三个 tab。
   * 事项详情以居中弹框打开。数据由 `workbench` store 拉取并订阅
   * todos / memos / schedules / checklist 的 changed 事件，只在本视图挂载期间有效。
   */
  /** 本视图宽度低于此值时折成 tab（双栏各留 ≥ 320px 才不挤）。 */
  const TABS_BELOW = 760;

  let width = $state(1200);
  let tab = $state<'todos' | 'memos' | 'checklist'>('todos');
  // E2E seam（仅真 e2e 生效：TEST_HOOKS 产物 + window.kepcup.isE2e，dev 下不生效）：
  // CI runner 的显示空间可能小于默认窗口（mac runner 只有 1024×677），双栏里
  // memo 侧收不进而走 tab。工作台挂载时刻读一次并贯穿生命周期，断言与显示空间
  // 解耦；真实产品行为（按宽度取舍）仍由 narrow-layout / workbench 布局用例覆盖。
  // 布局用例要验证 tab 形态：它先撤 seam、把窗口缩到阈值下、再「退回对话 →
  // 重新打开工作台」（本质一次 remount），挂载逻辑会按新状态重新起形态。
  const forcedWide =
    __KEPCUP_TEST_HOOKS__ === true &&
    window.kepcup.isE2e === true &&
    window.localStorage.getItem('kepcup.e2e.workbenchWide') === '1';
  const tabbed = $derived(!forcedWide && width < TABS_BELOW);

  useWorkbenchData();

  type LeftTab = 'memos' | 'checklist';

  /** 宽屏左栏 tab 的方向键切换（roving tabindex：只有激活项可 Tab 聚焦）。 */
  function onLeftTabKeydown(event: KeyboardEvent, current: LeftTab): void {
    let next: LeftTab | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      next = current === 'memos' ? 'checklist' : 'memos';
    } else if (event.key === 'Home') {
      next = 'memos';
    } else if (event.key === 'End') {
      next = 'checklist';
    }
    if (next === null) return;
    event.preventDefault();
    workbench.leftTab = next;
    const tablist =
      event.currentTarget instanceof HTMLElement ? event.currentTarget.parentElement : null;
    tablist?.querySelector<HTMLElement>(`[data-testid="workbench-left-tab-${next}"]`)?.focus();
  }
</script>

<div
  class="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background"
  bind:clientWidth={width}
  data-testid="workbench-view"
>
  <!-- 详情弹框是模态：打开时弹框之外的工作台内容不可聚焦（inert）。 -->
  <div class="flex min-h-0 flex-1 flex-col" inert={workbench.drawer !== null}>
    <!-- 顶部带：窗口拖拽区（与聊天区顶部一致），标题与 tab 自身 no-drag。 -->
    <header class="app-drag wco-inset-end flex h-14 shrink-0 items-center gap-3 px-5">
      <h1 class="text-base font-semibold">{t('workbench.title')}</h1>
      {#if tabbed}
        <div
          class="app-no-drag ml-auto inline-flex rounded-lg border bg-muted/40 p-0.5"
          role="tablist"
        >
          {#each ['todos', 'memos', 'checklist'] as const as id (id)}
            <button
              type="button"
              role="tab"
              aria-selected={tab === id}
              class="cursor-pointer rounded-md px-3 py-1 text-xs transition-colors {tab === id
                ? 'bg-background font-medium shadow-sm'
                : 'text-muted-foreground hover:text-foreground'}"
              onclick={() => (tab = id)}
              data-testid={`workbench-tab-${id}`}
            >
              {#if id === 'todos'}
                {t('workbench.tabTodos')}
              {:else if id === 'memos'}
                {t('workbench.tabMemos')}
              {:else}
                {t('workbench.tabChecklist')}
              {/if}
            </button>
          {/each}
        </div>
      {/if}
    </header>

    {#if workbench.loadState === 'error'}
      <div
        class="mx-5 mb-3 flex items-center gap-3 rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400"
        role="alert"
        data-testid="workbench-error"
      >
        <span class="flex-1">{t('workbench.loadFailed')}</span>
        <Button size="xs" variant="outline" onclick={() => void workbench.refreshAll()}>
          {t('workbench.retry')}
        </Button>
      </div>
    {/if}

    <div class="flex min-h-0 flex-1 gap-8 px-5 pb-4">
      {#if !tabbed || tab === 'memos' || tab === 'checklist'}
        <section
          class="flex min-h-0 min-w-0 flex-[3] flex-col gap-3"
          aria-label={t('workbench.left.label')}
        >
          {#if !tabbed}
            <!-- 宽屏左栏顶部 tab：备忘｜待办（默认停在备忘）；窄屏由页头的 tab 组切换。
                 简易下划线 tab（与 ModelsAgentsSection / 扩展中心同款）：激活项无背景，
                 文字更亮（text-foreground），底部 2px 指示器用 -mb-px 正好压住容器下边框，
                 指示器颜色与激活文字同 token（border-foreground）。 -->
            <div
              class="mx-auto flex w-full max-w-4xl shrink-0 items-center gap-1 border-b border-border"
              role="tablist"
              aria-label={t('workbench.left.label')}
            >
              {#each ['memos', 'checklist'] as const as id (id)}
                <button
                  id={`workbench-left-tab-${id}`}
                  type="button"
                  role="tab"
                  aria-selected={workbench.leftTab === id}
                  aria-controls={`workbench-left-panel-${id}`}
                  tabindex={workbench.leftTab === id ? 0 : -1}
                  class="-mb-px shrink-0 cursor-pointer border-b-2 px-2.5 py-1.5 text-sm whitespace-nowrap transition-colors {workbench.leftTab ===
                  id
                    ? 'border-foreground font-medium text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground'}"
                  onclick={() => (workbench.leftTab = id)}
                  onkeydown={(event) => onLeftTabKeydown(event, id)}
                  data-testid={`workbench-left-tab-${id}`}
                >
                  {id === 'memos' ? t('workbench.tabMemos') : t('workbench.tabChecklist')}
                </button>
              {/each}
            </div>
          {/if}
          {#if (!tabbed && workbench.leftTab === 'checklist') || (tabbed && tab === 'checklist')}
            <div
              id="workbench-left-panel-checklist"
              role="tabpanel"
              aria-labelledby={tabbed ? undefined : 'workbench-left-tab-checklist'}
              class="flex min-h-0 flex-1 flex-col"
              data-testid="workbench-left-panel-checklist"
            >
              <ChecklistPane />
            </div>
          {:else}
            <div
              id="workbench-left-panel-memos"
              role="tabpanel"
              aria-labelledby={tabbed ? undefined : 'workbench-left-tab-memos'}
              class="flex min-h-0 flex-1 flex-col"
              data-testid="workbench-left-panel-memos"
            >
              <MemoPane />
            </div>
          {/if}
        </section>
      {/if}
      {#if !tabbed || tab === 'todos'}
        <section
          class="flex min-h-0 min-w-0 flex-[2] flex-col gap-3"
          aria-label={t('workbench.todos.title')}
        >
          <!-- 标题与「更多」菜单在 TodoPane 的栏头里：宽屏双栏与窄屏 tab 共用一份，不重复渲染。 -->
          <TodoPane />
        </section>
      {/if}
    </div>
  </div>

  <TodoDrawer />
</div>
