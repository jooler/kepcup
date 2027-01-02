<script lang="ts">
  import {
    OKR_GOAL_TITLE_MAX_CHARS,
    OKR_KEY_RESULTS_MAX,
    OKR_KEY_RESULT_TITLE_MAX_CHARS,
  } from '@kepcup/shared';
  import { Loader2, Pencil, Plus, Trash2 } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { errorReasonText, t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Input } from '$lib/components/ui/input';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import DetailHeader from './DetailHeader.svelte';
  import { botOkr } from './bot-okr.svelte';
  import { okrProgress } from './bot-okr-model';

  /**
   * 一个 OKR 目标的关键结果二级页（docs/design/75-bot-okr.md）：
   *
   * - 从进行中目标进入（`editable=true`）：勾选 / 取消勾选关键结果（回调后端派生
   *   目标状态）、行内改关键结果标题、删除关键结果（行内二次确认）、添加关键
   *   结果（到 `OKR_KEY_RESULTS_MAX` 上限后不再显示输入框）、重命名目标、删除
   *   目标（行内二次确认，成功后返回主态）。
   * - 从「已完成目标」列表进入（`editable=false`）：只读展示关键结果（勾选框
   *   禁用、无编辑 / 删除 / 添加入口）。
   *
   * 目标状态（进行中 / 已完成）只认后端返回值：全部关键结果勾选后目标自动转
   * 已完成，本页继续显示该目标；返回时回到进入它的上一级。外层按 `goalId` 做
   * `{#key}`，换目标时本组件的编辑 / 确认等临时态自然重置。
   */
  let {
    goalId,
    editable,
    source = 'local',
    onBack,
    testid = 'bot-okr-goal',
  }: {
    goalId: string;
    editable: boolean;
    source?: SourceId;
    onBack: () => void;
    testid?: string;
  } = $props();

  const goal = $derived(botOkr.goalOf(goalId, source));
  const progress = $derived(goal === null ? { done: 0, total: 0 } : okrProgress(goal));

  let editingGoal = $state(false);
  let goalTitleDraft = $state('');
  let savingGoal = $state(false);
  let deletingGoal = $state(false);
  let deleting = $state(false);

  let editingKrId = $state<string | null>(null);
  let krTitleDraft = $state('');
  let savingKr = $state(false);
  let deletingKrId = $state<string | null>(null);
  let deletingKr = $state(false);
  /** 正在勾选 / 取消勾选的关键结果 id 集合（按 id 记录，不同行可以同时勾选）。 */
  let togglingIds = $state<string[]>([]);
  /**
   * 勾选 / 取消勾选的在途乐观值（按关键结果 id）：请求失败即撤掉，勾选框回到
   * 后端权威的 `kr.done`（否则 bits-ui 勾选框本地已翻过去，视觉会停在错误状态）；
   * 成功时 store 已用返回值更新 `kr.done`，撤掉后无缝衔接。
   */
  let optimisticDone = $state<Record<string, boolean>>({});

  let goalTitleEl = $state<HTMLInputElement | null>(null);
  let rootEl = $state<HTMLElement | null>(null);

  // 行内编辑 / 删除确认出现时把焦点移进对应控件（键盘与读屏用户不用再找）。
  $effect(() => {
    if (editingGoal) goalTitleEl?.focus();
  });
  $effect(() => {
    if (editingKrId === null) return;
    rootEl?.querySelector<HTMLInputElement>(`[data-testid="${testid}-kr-edit-input"]`)?.focus();
  });
  $effect(() => {
    if (deletingGoal) {
      rootEl
        ?.querySelector<HTMLButtonElement>(`[data-testid="${testid}-delete-goal-confirm-button"]`)
        ?.focus();
    }
  });
  $effect(() => {
    if (deletingKrId === null) return;
    rootEl
      ?.querySelector<HTMLButtonElement>(
        `[data-kr-id="${deletingKrId}"] [data-testid="${testid}-kr-delete-confirm-button"]`,
      )
      ?.focus();
  });

  function okrError(error: unknown, fallback: string): string {
    const code = (error as { code?: string } | undefined)?.code;
    const detail = (error as { message?: unknown } | undefined)?.message;
    return errorReasonText(
      code,
      typeof detail === 'string' && detail.length > 0 ? detail : fallback,
    );
  }

  function startEditGoal(): void {
    if (goal === null) return;
    editingGoal = true;
    goalTitleDraft = goal.title;
    deletingGoal = false;
  }

  function cancelEditGoal(): void {
    editingGoal = false;
    goalTitleDraft = '';
  }

  async function saveGoalTitle(): Promise<void> {
    if (goal === null || savingGoal) return;
    const title = goalTitleDraft.trim();
    if (title.length === 0) {
      toast.error(t('rightPanel.okrGoalTitleRequired'));
      return;
    }
    if (title === goal.title) {
      cancelEditGoal();
      return;
    }
    savingGoal = true;
    try {
      await botOkr.updateGoal(goal.id, title, source);
      editingGoal = false;
    } catch (error) {
      toast.error(okrError(error, t('rightPanel.okrUpdateFailed')));
    } finally {
      savingGoal = false;
    }
  }

  function onGoalTitleKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelEditGoal();
    }
  }

  async function deleteGoal(): Promise<void> {
    if (goal === null || deleting) return;
    deleting = true;
    try {
      await botOkr.deleteGoal(goal.id, source);
      deletingGoal = false;
      onBack();
    } catch (error) {
      toast.error(okrError(error, t('rightPanel.okrDeleteFailed')));
    } finally {
      deleting = false;
    }
  }

  async function toggleKr(keyResultId: string, done: boolean): Promise<void> {
    if (!editable || togglingIds.includes(keyResultId)) return;
    togglingIds = [...togglingIds, keyResultId];
    optimisticDone = { ...optimisticDone, [keyResultId]: done };
    try {
      await botOkr.updateKeyResult(keyResultId, { done }, source);
    } catch (error) {
      toast.error(okrError(error, t('rightPanel.okrToggleFailed')));
    } finally {
      const clear = { ...optimisticDone };
      delete clear[keyResultId];
      optimisticDone = clear;
      togglingIds = togglingIds.filter((id) => id !== keyResultId);
    }
  }

  /** 勾选框实际显示值：在途用乐观值，否则用后端权威的 `kr.done`。 */
  function shownDone(kr: { id: string; done: boolean }): boolean {
    return optimisticDone[kr.id] ?? kr.done;
  }

  function startEditKr(keyResultId: string, title: string): void {
    editingKrId = keyResultId;
    krTitleDraft = title;
    deletingKrId = null;
  }

  function cancelEditKr(): void {
    editingKrId = null;
    krTitleDraft = '';
  }

  async function saveKrTitle(keyResultId: string): Promise<void> {
    if (goal === null || savingKr) return;
    const title = krTitleDraft.trim();
    if (title.length === 0) {
      toast.error(t('rightPanel.okrKeyResultTitleRequired'));
      return;
    }
    const current = goal.keyResults.find((kr) => kr.id === keyResultId);
    if (current !== undefined && current.title === title) {
      cancelEditKr();
      return;
    }
    savingKr = true;
    try {
      await botOkr.updateKeyResult(keyResultId, { title }, source);
      cancelEditKr();
    } catch (error) {
      toast.error(okrError(error, t('rightPanel.okrUpdateFailed')));
    } finally {
      savingKr = false;
    }
  }

  function onKrTitleKeydown(event: KeyboardEvent, keyResultId: string): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelEditKr();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      void saveKrTitle(keyResultId);
    }
  }

  async function deleteKr(keyResultId: string): Promise<void> {
    if (deletingKr) return;
    deletingKr = true;
    try {
      await botOkr.deleteKeyResult(keyResultId, source);
      deletingKrId = null;
    } catch (error) {
      toast.error(okrError(error, t('rightPanel.okrDeleteKeyResultFailed')));
    } finally {
      deletingKr = false;
    }
  }

  let addKrTitle = $state('');
  let addingKr = $state(false);

  async function addKr(): Promise<void> {
    if (goal === null || addingKr) return;
    const title = addKrTitle.trim();
    if (title.length === 0) {
      toast.error(t('rightPanel.okrKeyResultTitleRequired'));
      return;
    }
    addingKr = true;
    try {
      await botOkr.addKeyResult(goal.id, title, source);
      addKrTitle = '';
    } catch (error) {
      toast.error(okrError(error, t('rightPanel.okrAddKeyResultFailed')));
    } finally {
      addingKr = false;
    }
  }
</script>

{#if goal === null}
  <div class="px-4" data-testid={`${testid}-header`}>
    <DetailHeader title={t('rightPanel.okrTitle')} {onBack} testid={`${testid}-back`} />
  </div>
  <p class="px-4 text-sm text-muted-foreground" data-testid={`${testid}-unavailable`}>
    {t('rightPanel.okrGoalUnavailable')}
  </p>
{:else}
  <div class="px-4" data-testid={`${testid}-header`}>
    <DetailHeader title={goal.title} {onBack} testid={`${testid}-back`} />
  </div>
  <div
    bind:this={rootEl}
    class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4"
    data-testid={testid}
  >
    {#if editingGoal}
      <form
        class="flex flex-col gap-1.5"
        onsubmit={(event) => {
          event.preventDefault();
          void saveGoalTitle();
        }}
        data-testid={`${testid}-edit-goal-form`}
      >
        <Input
          bind:ref={goalTitleEl}
          bind:value={goalTitleDraft}
          maxlength={OKR_GOAL_TITLE_MAX_CHARS}
          aria-label={t('rightPanel.okrEditGoal')}
          class="h-8 text-sm"
          disabled={savingGoal}
          onkeydown={onGoalTitleKeydown}
          data-testid={`${testid}-goal-title-input`}
        />
        <div class="flex items-center justify-end gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={savingGoal}
            onclick={cancelEditGoal}
            data-testid={`${testid}-edit-goal-cancel`}
          >
            {t('common.cancel')}
          </Button>
          <Button
            size="xs"
            type="submit"
            disabled={savingGoal}
            data-testid={`${testid}-edit-goal-save`}
          >
            {t('common.save')}
          </Button>
        </div>
      </form>
    {:else}
      <div class="flex items-start gap-1">
        <div class="min-w-0 flex-1">
          <p class="text-sm font-medium break-words" data-testid={`${testid}-title`}>
            {goal.title}
          </p>
          <p
            class="mt-0.5 flex flex-wrap items-center gap-1 text-xs text-muted-foreground"
            data-testid={`${testid}-progress`}
          >
            <span>
              {t('rightPanel.okrKeyResultsHeading', {
                done: progress.done,
                total: progress.total,
              })}
            </span>
            {#if goal.status === 'completed'}
              <span
                class="rounded-md bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-400"
                data-testid={`${testid}-completed`}
              >
                {t('rightPanel.okrGoalCompleted')}
              </span>
            {/if}
          </p>
        </div>
        {#if editable}
          <Button
            variant="ghost"
            size="icon-sm"
            title={t('rightPanel.okrEditGoal')}
            aria-label={t('rightPanel.okrEditGoal')}
            disabled={savingGoal || deleting}
            onclick={startEditGoal}
            data-testid={`${testid}-edit-goal`}
          >
            <Pencil class="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            class="text-destructive hover:text-destructive"
            title={t('rightPanel.okrDeleteGoal')}
            aria-label={t('rightPanel.okrDeleteGoal')}
            disabled={deleting}
            onclick={() => (deletingGoal = true)}
            data-testid={`${testid}-delete-goal`}
          >
            <Trash2 class="size-3.5" aria-hidden="true" />
          </Button>
        {/if}
      </div>
    {/if}

    {#if editable && deletingGoal}
      <div
        class="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 p-2 text-xs"
        role="alert"
        data-testid={`${testid}-delete-goal-confirm`}
      >
        <span class="min-w-0 flex-1">{t('rightPanel.okrDeleteGoalConfirm')}</span>
        <Button
          size="xs"
          variant="ghost"
          disabled={deleting}
          onclick={() => (deletingGoal = false)}
          data-testid={`${testid}-delete-goal-cancel`}
        >
          {t('common.cancel')}
        </Button>
        <Button
          size="xs"
          variant="destructive"
          disabled={deleting}
          onclick={() => void deleteGoal()}
          data-testid={`${testid}-delete-goal-confirm-button`}
        >
          {t('common.delete')}
        </Button>
      </div>
    {/if}

    {#if goal.keyResults.length === 0}
      <p class="text-xs text-muted-foreground" data-testid={`${testid}-no-key-results`}>
        {t('rightPanel.okrNoKeyResults')}
      </p>
    {/if}

    <ul class="space-y-1" data-testid={`${testid}-key-results`}>
      {#each goal.keyResults as kr (kr.id)}
        {@const toggling = togglingIds.includes(kr.id)}
        <li class="rounded-md border p-2" data-testid={`${testid}-kr`} data-kr-id={kr.id}>
          {#if editable && editingKrId === kr.id}
            <form
              class="flex items-center gap-1"
              onsubmit={(event) => {
                event.preventDefault();
                void saveKrTitle(kr.id);
              }}
            >
              <Input
                bind:value={krTitleDraft}
                maxlength={OKR_KEY_RESULT_TITLE_MAX_CHARS}
                aria-label={t('rightPanel.okrEditKeyResult')}
                class="h-7 text-sm"
                disabled={savingKr}
                onkeydown={(event) => onKrTitleKeydown(event, kr.id)}
                data-testid={`${testid}-kr-edit-input`}
              />
              <Button
                size="xs"
                variant="ghost"
                disabled={savingKr}
                onclick={cancelEditKr}
                data-testid={`${testid}-kr-edit-cancel`}
              >
                {t('common.cancel')}
              </Button>
              <Button
                size="xs"
                type="submit"
                disabled={savingKr}
                data-testid={`${testid}-kr-edit-save`}
              >
                {t('common.save')}
              </Button>
            </form>
          {:else}
            <div class="flex items-start gap-2">
              <Checkbox
                class="mt-0.5"
                checked={shownDone(kr)}
                disabled={!editable || toggling}
                onCheckedChange={(checked) => void toggleKr(kr.id, checked === true)}
                aria-label={kr.done
                  ? t('rightPanel.okrMarkOpen', { title: kr.title })
                  : t('rightPanel.okrMarkDone', { title: kr.title })}
                data-testid={`${testid}-kr-check`}
              />
              <span
                class="min-w-0 flex-1 text-sm break-words {kr.done
                  ? 'text-muted-foreground line-through'
                  : ''}"
                data-testid={`${testid}-kr-title`}
              >
                {kr.title}
              </span>
              {#if editable && deletingKrId !== kr.id}
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title={t('rightPanel.okrEditKeyResult')}
                  aria-label={t('rightPanel.okrEditKeyResult')}
                  disabled={toggling}
                  onclick={() => startEditKr(kr.id, kr.title)}
                  data-testid={`${testid}-kr-edit`}
                >
                  <Pencil class="size-3" aria-hidden="true" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  class="text-destructive hover:text-destructive"
                  title={t('rightPanel.okrDeleteKeyResult')}
                  aria-label={t('rightPanel.okrDeleteKeyResult')}
                  disabled={toggling}
                  onclick={() => (deletingKrId = kr.id)}
                  data-testid={`${testid}-kr-delete`}
                >
                  <Trash2 class="size-3" aria-hidden="true" />
                </Button>
              {/if}
            </div>
            {#if editable && deletingKrId === kr.id}
              <div
                class="mt-1.5 flex flex-wrap items-center gap-2 text-xs"
                role="alert"
                data-testid={`${testid}-kr-delete-confirm`}
              >
                <span class="min-w-0 flex-1">{t('rightPanel.okrDeleteKeyResultConfirm')}</span>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={deletingKr}
                  onclick={() => (deletingKrId = null)}
                  data-testid={`${testid}-kr-delete-cancel`}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  size="xs"
                  variant="destructive"
                  disabled={deletingKr}
                  onclick={() => void deleteKr(kr.id)}
                  data-testid={`${testid}-kr-delete-confirm-button`}
                >
                  {t('common.delete')}
                </Button>
              </div>
            {/if}
          {/if}
        </li>
      {/each}
    </ul>

    {#if editable && goal.keyResults.length < OKR_KEY_RESULTS_MAX}
      <form
        class="flex items-center gap-1"
        onsubmit={(event) => {
          event.preventDefault();
          void addKr();
        }}
      >
        <Input
          bind:value={addKrTitle}
          maxlength={OKR_KEY_RESULT_TITLE_MAX_CHARS}
          placeholder={t('rightPanel.okrAddKeyResultPlaceholder')}
          aria-label={t('rightPanel.okrAddKeyResultPlaceholder')}
          class="h-8 text-sm"
          disabled={addingKr}
          data-testid={`${testid}-add-kr-input`}
        />
        <Button
          size="sm"
          variant="outline"
          type="submit"
          disabled={addingKr}
          data-testid={`${testid}-add-kr-submit`}
        >
          {#if addingKr}
            <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
          {:else}
            <Plus class="size-3.5" aria-hidden="true" />
          {/if}
          {t('rightPanel.okrAdd')}
        </Button>
      </form>
    {/if}
  </div>
{/if}
