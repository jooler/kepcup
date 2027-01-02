<script lang="ts">
  import {
    OKR_GOAL_TITLE_MAX_CHARS,
    OKR_KEY_RESULTS_MAX,
    OKR_KEY_RESULT_TITLE_MAX_CHARS,
    type OkrGoal,
  } from '@kepcup/shared';
  import { ChevronRight, CircleCheck, Plus, RefreshCw, Target } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { errorReasonText, t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Textarea } from '$lib/components/ui/textarea';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { botOkr } from './bot-okr.svelte';
  import { okrProgress, parseKeyResultLines } from './bot-okr-model';

  /**
   * 右栏「任务」tab 顶部的 OKR 区（docs/design/75-bot-okr.md）：主态渲染在任务
   * 列表上方——标题行（`OKR` + 新建按钮）、进行中目标（一个目标一个条目：标题 +
   * 关键结果进度 `2/5` + 右侧箭头，点击由外层切到目标的关键结果二级页）、以及
   * 收敛已完成的「已完成目标」条目（右侧轻量总数 `doneCount`，为 0 时不占位）。
   * 没有任何 OKR 时只留一行标题 + 刷新 / 新建按钮，不喧宾夺主（任务列表保持可见）。
   *
   * 标题行的刷新按钮调 `botOkr.refresh` 手动重拉（不显示加载骨架，失败静默保留
   * 当前数据）；新建表单是标题行下展开的行内表单：目标标题 + 「每行一个关键结果」
   * 的多行文本（至少 1 个，一次填好；上限走 shared 常量）。创建成功即收起并清空。
   */
  let {
    botId,
    source = 'local',
    onOpenGoal,
    onOpenDone,
    testid = 'bot-okr',
  }: {
    botId: string;
    source?: SourceId;
    onOpenGoal: (goalId: string) => void;
    onOpenDone: () => void;
    testid?: string;
  } = $props();

  const slice = $derived(botOkr.sliceOf(source));
  const sameBot = $derived(slice.botId === botId);
  const goals = $derived(sameBot ? slice.goals : []);
  const doneCount = $derived(sameBot ? slice.doneCount : null);
  const loading = $derived(sameBot && slice.loading);
  const loaded = $derived(sameBot && slice.loaded);
  const loadFailed = $derived(sameBot && slice.loadFailed);

  let creating = $state(false);
  let newTitle = $state('');
  let newKeyResults = $state('');
  let saving = $state(false);
  let refreshing = $state(false);
  let titleEl = $state<HTMLInputElement | null>(null);
  let keyResultsEl = $state<HTMLTextAreaElement | null>(null);

  // 展开新建表单时把焦点移到目标标题输入框。
  $effect(() => {
    if (creating) titleEl?.focus();
  });

  async function refreshOkr(): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    try {
      await botOkr.refresh(source);
    } finally {
      refreshing = false;
    }
  }

  function startCreate(): void {
    creating = true;
    newTitle = '';
    newKeyResults = '';
  }

  function cancelCreate(): void {
    creating = false;
    newTitle = '';
    newKeyResults = '';
  }

  function okrError(error: unknown, fallback: string): string {
    const code = (error as { code?: string } | undefined)?.code;
    const detail = (error as { message?: unknown } | undefined)?.message;
    return errorReasonText(
      code,
      typeof detail === 'string' && detail.length > 0 ? detail : fallback,
    );
  }

  async function submitCreate(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const title = newTitle.trim();
    if (title.length === 0) {
      toast.error(t('rightPanel.okrGoalTitleRequired'));
      titleEl?.focus();
      return;
    }
    const lines = parseKeyResultLines(newKeyResults);
    // 新建目标至少要有 1 个关键结果：没有关键结果的目标永远不会完成、也不会
    // 触发空闲提醒，等于死目标（面板新建口径与 Bot 端一致）。
    if (lines.length === 0) {
      toast.error(t('rightPanel.okrKeyResultsRequired'));
      keyResultsEl?.focus();
      return;
    }
    if (lines.length > OKR_KEY_RESULTS_MAX) {
      toast.error(t('rightPanel.okrTooManyKeyResults', { max: OKR_KEY_RESULTS_MAX }));
      return;
    }
    if (lines.some((line) => line.length > OKR_KEY_RESULT_TITLE_MAX_CHARS)) {
      toast.error(t('rightPanel.okrKeyResultTooLong', { max: OKR_KEY_RESULT_TITLE_MAX_CHARS }));
      return;
    }
    saving = true;
    try {
      await botOkr.create(botId, { title, keyResults: lines }, source);
      cancelCreate();
    } catch (error) {
      toast.error(okrError(error, t('rightPanel.okrCreateFailed')));
    } finally {
      saving = false;
    }
  }

  function onTitleKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    // 提交进行中不可用 Esc 取消（输入框此刻已禁用，防万一仍拦掉）。
    if (event.key === 'Escape') {
      if (saving) return;
      event.preventDefault();
      cancelCreate();
    }
  }

  function progressText(goal: OkrGoal): string {
    const { done, total } = okrProgress(goal);
    return t('rightPanel.okrProgress', { done, total });
  }
</script>

<div class="flex shrink-0 flex-col gap-1.5 px-4" data-testid={testid}>
  <div class="flex items-center justify-between gap-2">
    <span class="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
      <Target class="size-3" aria-hidden="true" />
      {t('rightPanel.okrTitle')}
    </span>
    <div class="flex items-center gap-1">
      <Button
        variant="ghost"
        size="icon-xs"
        title={t('common.refresh')}
        aria-label={t('common.refresh')}
        disabled={loading || refreshing}
        onclick={() => void refreshOkr()}
        data-testid={`${testid}-refresh`}
      >
        <RefreshCw class="size-3.5 {refreshing ? 'animate-spin' : ''}" aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        title={t('rightPanel.okrNew')}
        aria-label={t('rightPanel.okrNew')}
        onclick={startCreate}
        data-testid={`${testid}-new`}
      >
        <Plus class="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  </div>

  {#if creating}
    <form
      class="flex flex-col gap-1.5 rounded-md border p-2"
      onsubmit={(event) => void submitCreate(event)}
      data-testid={`${testid}-create-form`}
    >
      <Input
        bind:ref={titleEl}
        bind:value={newTitle}
        maxlength={OKR_GOAL_TITLE_MAX_CHARS}
        placeholder={t('rightPanel.okrGoalTitlePlaceholder')}
        aria-label={t('rightPanel.okrGoalTitlePlaceholder')}
        class="h-8 text-sm"
        disabled={saving}
        onkeydown={onTitleKeydown}
        data-testid={`${testid}-new-title`}
      />
      <Textarea
        bind:ref={keyResultsEl}
        bind:value={newKeyResults}
        rows={2}
        placeholder={t('rightPanel.okrKeyResultsPlaceholder')}
        aria-label={t('rightPanel.okrKeyResultsPlaceholder')}
        class="max-h-32 min-h-12 resize-none text-xs"
        disabled={saving}
        data-testid={`${testid}-new-key-results`}
      ></Textarea>
      <div class="flex items-center justify-end gap-1">
        <Button
          size="xs"
          variant="ghost"
          disabled={saving}
          onclick={cancelCreate}
          data-testid={`${testid}-new-cancel`}
        >
          {t('common.cancel')}
        </Button>
        <Button size="xs" type="submit" disabled={saving} data-testid={`${testid}-new-submit`}>
          {t('rightPanel.okrCreate')}
        </Button>
      </div>
    </form>
  {/if}

  {#if loadFailed && !loaded}
    <button
      type="button"
      class="self-start text-left text-xs text-muted-foreground underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      onclick={() => void botOkr.load(botId, source)}
      data-testid={`${testid}-load-failed`}
    >
      {t('rightPanel.okrLoadFailed')}
    </button>
  {:else if loading && !loaded}
    <p class="text-xs text-muted-foreground" data-testid={`${testid}-loading`}>…</p>
  {/if}

  {#if goals.length > 0}
    <ul class="max-h-56 space-y-1 overflow-y-auto pr-1" data-testid={`${testid}-list`}>
      {#each goals as goal (goal.id)}
        <li>
          <button
            type="button"
            class="flex w-full items-center gap-1.5 rounded-md border p-2 text-left text-sm transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            onclick={() => onOpenGoal(goal.id)}
            data-testid={`bot-okr-item-${goal.id}`}
          >
            <span class="min-w-0 flex-1 truncate" data-testid="bot-okr-goal-title"
              >{goal.title}</span
            >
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
  {/if}

  <!-- 「已完成目标」条目只在有已完成目标时出现（与任务面板的「已完成」条目
       不同——那边始终渲染并在 0 项时置灰；OKR 区是附加区，没有已完成目标时
       不占位，避免空 OKR 区再多出一行置灰条目）。 -->
  {#if (doneCount ?? 0) > 0}
    <button
      type="button"
      class="flex w-full items-center gap-1.5 rounded-md border p-2 text-left text-sm transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      onclick={onOpenDone}
      data-testid={`${testid}-done-entry`}
    >
      <CircleCheck class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate">{t('rightPanel.okrDoneEntry')}</span>
      <span
        class="shrink-0 text-xs text-muted-foreground tabular-nums"
        data-testid={`${testid}-done-count`}
      >
        {t('rightPanel.okrDoneCount', { count: doneCount ?? 0 })}
      </span>
      <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
  {/if}
</div>
