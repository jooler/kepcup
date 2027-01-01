import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 右栏「任务」tab 的模板接线守卫（2027-01-02）——只守行为测试覆盖不到的「模板 / 样式接线」：
 * - BotTasksPanel 用 BotTasksViewState 管主列表 / 「已完成」二级列表；
 * - 主列表只渲染进行中任务（slice.items，scope=active）+ 「已完成」条目；条目右侧
 *   显示轻量总数字段 slice.doneCount（不是已加载条目数），0 条时置灰不可点；
 * - 「已完成」条目点击才调用 loadDone（懒加载，不在挂载时预取已完成列表）；
 *   二级列表用 slice.doneItems 分页渲染，标题显示总数；
 * - 主列表进行中任务无条件全部加载（shouldAutoLoadMore 主列表不看哨兵）；
 *   「没有更多了」只在已完成二级列表到底时显示（主列表不显示）。
 *
 * 行为（轻量计数、懒加载分页、状态变化刷新总数）见 bot-tasks.svelte.test.ts。
 */
const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('任务 tab：轻量总数 + 「已完成」二级列表（模板接线）', () => {
  const panel = read('./BotTasksPanel.svelte');

  it('用控制器管理视图；主列表 / 二级列表直接读 store 的拆分字段', () => {
    expect(panel).toContain('BotTasksViewState,');
    expect(panel).toContain("} from './bot-tasks-view.svelte';");
    expect(panel).toContain('shouldAutoLoadMore,');
    expect(panel).toContain('shouldClearLoadMoreFailure,');
    expect(panel).toContain('const activeItems = $derived(sameBot ? slice.items : []);');
    expect(panel).toContain('const doneCount = $derived(sameBot ? slice.doneCount : null);');
    expect(panel).toContain('const doneItems = $derived(sameBot ? slice.doneItems : []);');
    expect(panel).toContain('const doneLoaded = $derived(sameBot && slice.doneLoaded);');
    expect(panel).toContain('const viewState = new BotTasksViewState({');
    expect(panel).toContain('$effect(() => viewState.sync());');
  });

  it('主列表只渲染进行中任务；已完成任务行只在二级列表分支里', () => {
    const doneBranchStart = panel.indexOf(
      "  {#if viewState.view === 'done'}\n    {#if doneShowList}",
    );
    const mainBranchStart = panel.indexOf('  {:else if mainShowList}');
    const endOfMain = panel.indexOf('  {:else if loading}');
    expect(doneBranchStart).toBeGreaterThan(-1);
    expect(mainBranchStart).toBeGreaterThan(doneBranchStart);
    expect(endOfMain).toBeGreaterThan(mainBranchStart);

    const doneBranch = panel.slice(doneBranchStart, mainBranchStart);
    const mainBranch = panel.slice(mainBranchStart, endOfMain);
    // 二级列表：已完成任务行 + 空态。
    expect(doneBranch).toContain('{#each doneItems as task (task.taskId)}');
    expect(doneBranch).toContain("t('rightPanel.tasksDoneEmpty')");
    expect(doneBranch).not.toContain('{#each activeItems');
    // 主列表：进行中行 + 「已完成」条目，不含已完成任务行循环。
    expect(mainBranch).toContain('{#each activeItems as task (task.taskId)}');
    expect(mainBranch).not.toContain('{#each doneItems');
    expect(mainBranch).toContain('onclick={openDone}');
  });

  it('「已完成」条目：右侧显示轻量总数（不是已加载条数）、右侧 chevron、总数为 0 时置灰不可点', () => {
    expect(panel).toContain('data-testid={`${testid}-done-entry`}');
    expect(panel).toContain('disabled={(doneCount ?? 0) === 0}');
    expect(panel).toContain("t('rightPanel.tasksDoneEntry')");
    expect(panel).toContain('{#if doneCount !== null}');
    expect(panel).toContain("t('rightPanel.tasksDoneCount', { count: doneCount })");
    expect(panel).not.toContain("t('rightPanel.tasksDoneCount', { count: doneItems.length })");
    expect(panel).toContain('<ChevronRight class="size-4 shrink-0 text-muted-foreground"');
    expect(panel).toContain('disabled:pointer-events-none disabled:opacity-50');
  });

  it('懒加载：完成列表只在点击「已完成」/首屏失败重试时请求，不在挂载或根层 load 时预取', () => {
    expect(panel).toContain('function openDone(): void {');
    expect(panel).toContain('viewState.openDone();\n    void botTasks.loadDone(source);');
    expect(panel).toContain('function retryDoneLoad(): void {');
    expect(panel).toContain('botTasks.loadDone(source);');
    expect(panel).not.toContain('loadDonePage');
    // 面板挂载 / 换 Bot 只 load(scope=active 由 store 决定)，不在这里主动拉 done。
    const loadCalls = panel.match(/botTasks\.loadDone\(source\)/g) ?? [];
    expect(loadCalls).toHaveLength(2);
  });

  it('二级列表：DetailHeader 返回 + 「已完成」标题（总数），返回回到主列表', () => {
    expect(panel).toContain("import DetailHeader from './DetailHeader.svelte';");
    expect(panel).toContain("{#if viewState.view === 'done'}");
    expect(panel).toContain(
      "title={t('rightPanel.tasksDoneGroup', { count: doneCount ?? doneItems.length })}",
    );
    expect(panel).toContain('onBack={() => viewState.backToMain()}');
    expect(panel).toContain('testid={`${testid}-done-back`}');
  });

  it('分页哨兵与加载态在主 / 二级列表各自接线；切换视图滚回顶部', () => {
    expect(panel.split('bind:this={listEl}').length - 1).toBe(2);
    expect(panel.split('bind:this={sentinelEl}').length - 1).toBe(2);
    expect(panel).toContain('class="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1"');
    expect(panel).toContain("t('rightPanel.tasksLoadingMore')");
    expect(panel).toContain("t('rightPanel.tasksLoadMoreFailed')");
    expect(panel).toContain('listEl.scrollTop = 0');
  });

  it('主列表（进行中）无条件续拉全部加载；二级列表触底才续拉（loadMoreDone）', () => {
    expect(panel).toContain("if (viewState.view !== 'main') return;");
    expect(panel).toContain("if (viewState.view !== 'done') return;");
    expect(panel).toContain('shouldAutoLoadMore({ view: viewState.view, sentinelVisible, ready })');
    expect(panel).toContain('void botTasks.loadMore(source);');
    expect(panel).toContain('void botTasks.loadMoreDone(source);');
    expect(panel).toContain('botTasks.clearDoneLoadMoreFailure(source);');
  });

  it('二级列表空首屏 + 还有下一页：自动续拉，且失败后不自动清标记（无哨兵，改手动重试）', () => {
    // M2：团队端可见性把首屏整页滤空时，列表与哨兵都不渲染，必须无条件续拉下一页。
    expect(panel).toContain(
      'const emptyDoneList = doneLoaded && doneItems.length === 0 && slice.doneHasMore;',
    );
    expect(panel).toContain(
      '!shouldAutoLoadMore({ view: viewState.view, sentinelVisible, ready, emptyDoneList })',
    );
    // 空首屏分支：续拉中显示加载态、失败给可点重试（不是「还没有已完成的任务」）。
    expect(panel).toContain('{:else if loadMoreFailed && !doneLoaded}');
    expect(panel).toContain('{:else if loadMoreFailed}');
    expect(panel).toContain('{:else if doneLoaded && hasMore}');
    // 自动清失败标记只在列表已渲染（有哨兵）时进行。
    expect(panel).toContain(
      'shouldClearLoadMoreFailure(viewState.view, sentinelVisible, doneShowList)',
    );
  });

  it('「没有更多了」只在「已完成」二级列表到底时显示；主列表不显示该提示', () => {
    expect(panel).not.toContain('rightPanel.tasksNoMore');
    expect(panel).toContain(
      "{:else if viewState.view === 'done' && doneLoaded && !hasMore && doneItems.length > 0}",
    );
    expect(panel).toContain("t('rightPanel.tasksDoneNoMore')");
    const noMoreIdx = panel.indexOf('rightPanel.tasksDoneNoMore');
    const doneBranchIdx = panel.indexOf('{#each doneItems as task (task.taskId)}');
    expect(noMoreIdx).toBeGreaterThan(doneBranchIdx);
  });

  it('追加失败提示可点击重试（两视图各走自己的列表）', () => {
    expect(panel).toContain('function retryLoadMore(): void {');
    expect(panel).toContain('onclick={retryLoadMore}');
    expect(panel).toContain('data-testid={`${testid}-load-more-failed`}');
    expect(panel).toContain('botTasks.clearLoadMoreFailure(source);');
    expect(panel).toContain('botTasks.clearDoneLoadMoreFailure(source);');
  });

  it('i18n：总数键中英成对且占位符一致', () => {
    const zh = read('../../i18n/locales/zh-CN.ts');
    const en = read('../../i18n/locales/en-US.ts');
    for (const key of [
      'rightPanel.tasksDoneEntry',
      'rightPanel.tasksDoneCount',
      'rightPanel.tasksDoneEmpty',
      'rightPanel.tasksDoneNoMore',
    ]) {
      expect(zh).toContain(`'${key}':`);
      expect(en).toContain(`'${key}':`);
    }
    expect(zh).toContain("'rightPanel.tasksDoneCount': '共 {count} 项'");
    expect(en).toContain("'rightPanel.tasksDoneCount': '{count} total'");
    expect(zh).toContain("'rightPanel.tasksDoneGroup': '已完成（{count}）'");
    expect(en).toContain("'rightPanel.tasksDoneGroup': 'Finished ({count})'");
    expect(zh).not.toContain("'rightPanel.tasksNoMore'");
    expect(en).not.toContain("'rightPanel.tasksNoMore'");
  });
});
