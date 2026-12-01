<script lang="ts">
  import { Zap } from '@lucide/svelte';
  import type { Message } from '@kepcup/shared';
  import { toast } from 'svelte-sonner';
  import { t, errorText } from '$lib/i18n';
  import { chat } from '$lib/stores/chat.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { triggers } from '$lib/stores/triggers.svelte';
  import { Button } from '$lib/components/ui/button';
  import {
    firedLabel,
    triggerActions,
    triggerDisplayTitle,
    triggerWhen,
    type TriggerEntry,
  } from './trigger-view';

  /**
   * 对话内的触发器卡（D146 §8，cardType `trigger`）：创建（created）、
   * 触发（fired）、状态变更（status，暂停 / 恢复 / 一次性完成）。
   * 都按触发器行实时重绘（`triggers.changed`）。「全部触发器」打开右栏的
   * 定时任务标签（与定时任务 / 监看同一入口）。
   */
  let { message }: { message: Message } = $props();

  const content = $derived(message.content as { triggerId?: string; triggerEvent?: string });
  const triggerId = $derived(String(content.triggerId ?? ''));
  const triggerEvent = $derived(String(content.triggerEvent ?? 'created'));

  $effect(() => {
    if (triggerId.length > 0) void triggers.ensure(triggerId);
  });

  const trigger = $derived(triggers.byId[triggerId] ?? null);
  const removed = $derived(triggers.removed[triggerId] === true);
  const actions = $derived(trigger !== null && !removed ? triggerActions(trigger) : null);
  const when = $derived(trigger === null ? null : triggerWhen(trigger));
  let busy = $state(false);
  let confirmingCancel = $state(false);

  const title = $derived(
    triggerEvent === 'fired'
      ? t('triggers.card.fired')
      : triggerEvent === 'status'
        ? t('triggers.card.status')
        : t('triggers.card.created'),
  );

  async function act(action: 'pause' | 'resume' | 'cancel'): Promise<void> {
    busy = true;
    try {
      await triggers.act(triggerId, action);
      toast.success(
        t(
          action === 'cancel'
            ? 'triggers.cancelled'
            : action === 'resume'
              ? 'triggers.resumed'
              : 'triggers.paused',
        ),
      );
      confirmingCancel = false;
    } catch (error) {
      toast.error(errorText((error as { code?: string }).code, t('triggers.actionFailed')));
    } finally {
      busy = false;
    }
  }

  function firedText(entry: TriggerEntry): string {
    const label = firedLabel(entry, (at) => new Date(at).toLocaleString());
    return t(label.key, label.params);
  }
</script>

{#if trigger === null}
  <span class="rounded-full bg-muted px-3 py-0.5 text-xs text-muted-foreground"
    >{removed ? t('triggers.card.removed') : t('triggers.card.loading')}</span
  >
{:else}
  <div
    class="w-full max-w-[85%] rounded-lg border bg-background/80 p-3 text-sm"
    data-testid={`trigger-card-${triggerEvent}-${triggerId}`}
    data-trigger-status={removed ? 'removed' : trigger.status}
  >
    <div class="flex items-start gap-2">
      <Zap
        class="mt-0.5 size-4 shrink-0 {trigger.status === 'active' && !removed
          ? 'text-sky-600'
          : 'text-muted-foreground'}"
        aria-hidden="true"
      />
      <div class="min-w-0 flex-1">
        <p class="font-medium">{title}</p>
        <p class="truncate" title={triggerDisplayTitle(trigger)} data-testid="trigger-card-title">
          {triggerDisplayTitle(trigger)}
        </p>
        <p class="text-xs text-muted-foreground" data-testid="trigger-card-when">
          {#if when !== null}
            {t(when.key)}
            {#if when.cooldown !== null}
              · {t('triggers.cooldown', { sec: when.cooldown })}{/if}
            · {t(`triggers.status.${trigger.status}`)} · {chat.botName(trigger.botId)}
          {/if}
        </p>
        <p class="text-xs text-muted-foreground" data-testid="trigger-card-fired">
          {removed ? t('triggers.status.cancelled') : firedText(trigger)}
        </p>
        {#if trigger.failures > 0 && !removed}
          <p
            class="mt-1 rounded-md bg-amber-500/10 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400"
            data-testid="trigger-card-failing"
          >
            {t('triggers.failing', { count: trigger.failures, error: trigger.lastError ?? '' })}
          </p>
        {/if}
      </div>
    </div>
    <div class="mt-2 flex flex-wrap justify-end gap-1">
      <Button
        size="sm"
        variant="ghost"
        class="h-6 px-2 text-xs"
        onclick={() => shell.openSchedules()}
        data-testid="trigger-card-all">{t('triggers.viewAll')}</Button
      >
      {#if actions?.pause && !removed}
        <Button
          size="sm"
          variant="ghost"
          class="h-6 px-2 text-xs text-destructive"
          disabled={busy}
          onclick={() => void act('pause')}
          data-testid="trigger-card-disable">{t('triggers.disable')}</Button
        >
      {/if}
      {#if actions?.resume && !removed}
        <Button
          size="sm"
          class="h-6 px-2 text-xs"
          disabled={busy}
          onclick={() => void act('resume')}
          data-testid="trigger-card-resume">{t('triggers.resume')}</Button
        >
      {/if}
      {#if actions?.cancel && !removed}
        {#if confirmingCancel}
          <Button
            size="sm"
            variant="ghost"
            class="h-6 px-2 text-xs"
            onclick={() => (confirmingCancel = false)}>{t('common.cancel')}</Button
          >
          <Button
            size="sm"
            variant="ghost"
            class="h-6 px-2 text-xs"
            disabled={busy}
            onclick={() => void act('cancel')}
            data-testid="trigger-card-cancel-confirm">{t('triggers.cancelConfirm')}</Button
          >
        {:else}
          <Button
            size="sm"
            variant="ghost"
            class="h-6 px-2 text-xs text-destructive"
            onclick={() => (confirmingCancel = true)}
            data-testid="trigger-card-cancel">{t('triggers.cancel')}</Button
          >
        {/if}
      {/if}
    </div>
  </div>
{/if}
