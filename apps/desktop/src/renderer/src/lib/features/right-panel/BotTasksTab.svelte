<script lang="ts">
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import BotTasksPanel from './BotTasksPanel.svelte';
  import BotOkrSection from './BotOkrSection.svelte';
  import BotOkrPages from './BotOkrPages.svelte';
  import { botOkr } from './bot-okr.svelte';
  import { BotOkrViewState } from './bot-okr-view.svelte';

  /**
   * 右栏 Bot 面板「任务」tab 的根组件（docs/design/56 §2 + docs/design/75）：
   *
   * - 主态：顶部 OKR 区（`BotOkrSection`，进行中目标 + 已完成目标条目）+ 任务
   *   列表（`BotTasksPanel`，含它自己的「已完成」条目与二级列表）；
   * - OKR 二级页（`BotOkrPages`）：进入某个目标的关键结果页 / 已完成目标列表
   *   时顶替整个 tab 内容（同「产物」分类的二级页习惯）；回到主态后任务列表
   *   仍从共享的 `botTasks` store 渲染，已加载的分页不丢。
   *
   * `botOkr.load` 在挂载 / 换 Bot / 换来源时拉进行中目标与已完成总数（同 Bot
   * 重拉保留旧列表）；已完成目标列表等进入二级页才 `loadDone`（懒加载）。
   * `okrView.sync()` 在换 Bot / 换来源时把 OKR 视图复位回主态。
   */
  let { botId, source = 'local' }: { botId: string; source?: SourceId } = $props();

  const okrView = new BotOkrViewState({
    botId: () => botId,
    source: () => source,
  });
  $effect(() => okrView.sync());
  $effect(() => {
    const id = botId;
    const src = source;
    void botOkr.load(id, src);
  });

  /** 点 OKR 区的「已完成目标」条目：进入二级列表，才按需拉取已完成目标。 */
  function openDone(): void {
    okrView.openDone();
    void botOkr.loadDone(source);
  }
</script>

<div class="flex min-h-0 flex-1 flex-col gap-3" data-testid="bot-tasks-tab">
  {#if okrView.view === 'main'}
    <BotOkrSection
      {botId}
      {source}
      onOpenGoal={(goalId) => okrView.openGoal(goalId)}
      onOpenDone={openDone}
    />
    <BotTasksPanel {botId} {source} />
  {:else}
    <BotOkrPages {botId} {source} {okrView} />
  {/if}
</div>
