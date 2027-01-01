<script lang="ts">
  import type { OkrGoal } from '@kepcup/shared';
  import { ChevronRight, CircleCheck } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import DetailHeader from './DetailHeader.svelte';
  import BotOkrGoalDetail from './BotOkrGoalDetail.svelte';
  import { botOkr } from './bot-okr.svelte';
  import { okrProgress } from './bot-okr-model';
  import type { BotOkrViewState } from './bot-okr-view.svelte';

  /**
   * 右栏「任务」tab 里 OKR 区的二级页（docs/design/75-bot-okr.md，2027-01-02）：
   * 主态（OKR 区 + 任务列表）在外层 `BotTasksTab`，`okrView.view` 不是 `main` 时
   * 本组件顶替整个 tab 内容：
   *
   * - `done`：已完成目标二级列表（`DetailHeader` 返回主态）；进入时才懒加载
   *   （`botOkr.loadDone`），行点击进该目标的关键结果只读页；
   * - `goal` / `doneGoal`：交给 `BotOkrGoalDetail`（`{#key}` 按目标 id 重挂，
   *   换目标时编辑 / 删除确认等临时态自然重置）；`goal` 可编辑、`doneGoal` 只读。
   */
  let {
    botId,
    source = 'local',
    okrView,
    testid = 'bot-okr',
  }: {
    botId: string;
    source?: SourceId;
    okrView: BotOkrViewState;
    testid?: string;
  } = $props();

  const slice = $derived(botOkr.sliceOf(source));
  const sameBot = $derived(slice.botId === botId);
  const doneGoals = $derived(sameBot ? slice.doneGoals : []);
  const doneCount = $derived(sameBot ? slice.doneCount : null);
  const doneLoaded = $derived(sameBot && slice.doneLoaded);
  const doneLoading = $derived(sameBot && slice.doneLoading);
  const doneLoadFailed = $derived(sameBot && slice.doneLoadFailed);

  function progressText(goal: OkrGoal): string {
    const { done, total } = okrProgress(goal);
    return t('rightPanel.okrProgress', { done, total });
  }
</script>

<div class="flex min-h-0 flex-1 flex-col gap-3" data-testid={`${testid}-pages`}>
  {#if okrView.view === 'done'}
    <div class="px-4" data-testid={`${testid}-done-header`}>
      <DetailHeader
        title={t('rightPanel.okrDoneGroup', { count: doneCount ?? doneGoals.length })}
        onBack={() => okrView.back()}
        testid={`${testid}-done-back`}
      />
    </div>
    {#if doneLoaded && doneGoals.length > 0}
      <ul class="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1" data-testid={`${testid}-done-list`}>
        {#each doneGoals as goal (goal.id)}
          <li class="px-4">
            <button
              type="button"
              class="flex w-full items-center gap-1.5 rounded-md border p-2 text-left text-sm transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              onclick={() => okrView.openDoneGoal(goal.id)}
              data-testid={`bot-okr-done-item-${goal.id}`}
            >
              <CircleCheck
                class="size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
              <span class="min-w-0 flex-1 truncate" data-testid="bot-okr-goal-title">
                {goal.title}
              </span>
              <span
                class="shrink-0 text-xs text-muted-foreground tabular-nums"
                data-testid="bot-okr-progress"
              >
                {progressText(goal)}
              </span>
              <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>
          </li>
        {/each}
      </ul>
    {:else if doneLoadFailed && !doneLoading}
      <button
        type="button"
        class="self-start px-4 text-left text-xs text-muted-foreground underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onclick={() => void botOkr.loadDone(source)}
        data-testid={`${testid}-done-load-failed`}
      >
        {t('rightPanel.okrLoadFailed')}
      </button>
    {:else if doneLoaded}
      <p class="px-4 text-sm text-muted-foreground" data-testid={`${testid}-done-empty`}>
        {t('rightPanel.okrDoneEmpty')}
      </p>
    {:else}
      <p class="px-4 text-sm text-muted-foreground" data-testid={`${testid}-done-loading`}>…</p>
    {/if}
  {:else}
    {#key `${okrView.view}:${okrView.goalId ?? ''}`}
      <BotOkrGoalDetail
        goalId={okrView.goalId ?? ''}
        editable={okrView.view === 'goal'}
        {source}
        onBack={() => okrView.back()}
        {testid}
      />
    {/key}
  {/if}
</div>
