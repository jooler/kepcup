<script lang="ts">
  import { errorText, t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { callSource, onSourceEvent } from '$lib/rpc/source-call';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { triggers } from '$lib/stores/triggers.svelte';
  import { Button } from '$lib/components/ui/button';
  import {
    firedLabel,
    triggerActions,
    triggerDisplayTitle,
    triggerWhen,
    triggerKindKey,
    type TriggerEntry,
  } from './trigger-view';

  /**
   * 触发器列表（D146 §8）：右栏与「定时任务」同层的独立入口（排在定时任务
   * 下方），项目详情页里并入定时任务卡片。随 `triggers.changed` 实时刷新；可暂停 / 恢复 / 删除
   * （删除两步确认）。列表行来自 core `triggers.list`。
   */
  let {
    conversationId = undefined,
    active = true,
    testid = 'triggers-panel',
    source = 'local',
  }: {
    /** Omitted = every trigger (settings overview). */
    conversationId?: string | undefined;
    /** bits-ui keeps inactive tab content mounted (hidden): fetch only when visible. */
    active?: boolean;
    testid?: string;
    /** 数据来源（'local' 或 team:<hash>）：调用与事件订阅都走该来源连接。 */
    source?: SourceId;
  } = $props();

  let entries = $state<TriggerEntry[]>([]);
  let loading = $state(false);
  let cancelTarget = $state<string | null>(null);
  let busy = $state(false);

  $effect(() => {
    if (active) void refresh();
  });
  $effect(() => {
    if (!active) return;
    const target = source;
    return onSourceEvent(target, 'triggers.changed', (payload) => {
      const { conversationId: changed } = payload as { conversationId?: unknown };
      // 别的对话的触发器变了不必刷新本列表；推送没带会话（启动评估批量改状态）
      // 时一律刷新。
      if (conversationId === undefined || changed === conversationId) void refresh();
    });
  });

  /**
   * Refresh sequence: 暂停 / 恢复 / 启动评估的多次刷新会重叠，只采用最新一次的
   * 结果，旧响应不覆盖新列表。
   */
  let refreshSeq = 0;

  async function refresh(): Promise<void> {
    const seq = ++refreshSeq;
    loading = true;
    try {
      // Plain object literal — $state Proxy values never cross postMessage.
      const input = conversationId === undefined ? {} : { conversationId };
      const result = await callSource<{ triggers: TriggerEntry[] }>(source, 'triggers.list', input);
      if (seq === refreshSeq) entries = result.triggers;
    } catch (error) {
      if (seq === refreshSeq) {
        toast.error(
          errorText((error as { code?: string } | undefined)?.code, t('triggers.actionFailed')),
        );
      }
    } finally {
      if (seq === refreshSeq) loading = false;
    }
  }

  async function act(id: string, action: 'pause' | 'resume' | 'cancel'): Promise<void> {
    busy = true;
    try {
      await triggers.act(id, action, source);
      toast.success(
        t(
          action === 'cancel'
            ? 'triggers.cancelled'
            : action === 'resume'
              ? 'triggers.resumed'
              : 'triggers.paused',
        ),
      );
      cancelTarget = null;
      await refresh();
    } catch (error) {
      toast.error(
        errorText((error as { code?: string } | undefined)?.code, t('triggers.actionFailed')),
      );
    } finally {
      busy = false;
    }
  }

  function firedText(entry: TriggerEntry): string {
    const label = firedLabel(entry, (at) => new Date(at).toLocaleString());
    return t(label.key, label.params);
  }
</script>

<div class="flex flex-col gap-2" data-testid={testid}>
  <p class="text-xs text-muted-foreground">{t('triggers.hint')}</p>
  {#if loading && entries.length === 0}
    <p class="text-sm text-muted-foreground" data-testid={`${testid}-loading`}>…</p>
  {:else if entries.length === 0}
    <p class="text-sm text-muted-foreground" data-testid={`${testid}-empty`}>
      {t('triggers.empty')}
    </p>
  {:else}
    <ul class="space-y-2" data-testid={`${testid}-list`}>
      {#each entries as entry (entry.id)}
        {@const actions = triggerActions(entry)}
        {@const when = triggerWhen(entry)}
        <li
          class="rounded-md border p-2 text-sm"
          data-testid={`trigger-item-${entry.id}`}
          data-trigger-status={entry.status}
        >
          <div class="flex items-center gap-2">
            <p
              class="min-w-0 flex-1 truncate font-medium"
              title={triggerDisplayTitle(entry)}
              data-testid="trigger-title"
            >
              {triggerDisplayTitle(entry)}
            </p>
            <span
              class="shrink-0 rounded-md px-1.5 py-0.5 text-xs {entry.status === 'active'
                ? 'bg-sky-500/10 text-sky-700 dark:text-sky-400'
                : 'bg-amber-500/10 text-amber-700 dark:text-amber-400'}"
              data-testid="trigger-status">{t(`triggers.status.${entry.status}`)}</span
            >
          </div>
          <p class="mt-0.5 text-xs text-muted-foreground" data-testid="trigger-when">
            {t(triggerKindKey(entry))}
            · {t(when.key)}
          </p>
          <p class="mt-0.5 text-xs text-muted-foreground">
            {entry.botName ?? entry.botId} · {firedText(entry)}
          </p>
          {#if entry.failures > 0}
            <p
              class="mt-1 rounded-md bg-amber-500/10 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400"
              data-testid="trigger-failing"
            >
              {t('triggers.failing', { count: entry.failures, error: entry.lastError ?? '' })}
            </p>
          {/if}
          <div class="mt-1 flex justify-end gap-1">
            {#if actions.pause}
              <Button
                size="sm"
                variant="ghost"
                class="h-6 px-2 text-xs"
                disabled={busy}
                onclick={() => void act(entry.id, 'pause')}
                data-testid={`trigger-pause-${entry.id}`}>{t('triggers.pause')}</Button
              >
            {/if}
            {#if actions.resume}
              <Button
                size="sm"
                variant="ghost"
                class="h-6 px-2 text-xs"
                disabled={busy}
                onclick={() => void act(entry.id, 'resume')}
                data-testid={`trigger-resume-${entry.id}`}>{t('triggers.resume')}</Button
              >
            {/if}
            {#if cancelTarget === entry.id}
              <Button
                size="sm"
                variant="ghost"
                class="h-6 px-2 text-xs"
                onclick={() => (cancelTarget = null)}>{t('common.cancel')}</Button
              >
              <Button
                size="sm"
                variant="ghost"
                class="h-6 px-2 text-xs"
                disabled={busy}
                onclick={() => void act(entry.id, 'cancel')}
                data-testid="trigger-cancel-confirm">{t('triggers.cancelConfirm')}</Button
              >
            {:else if actions.cancel}
              <Button
                size="sm"
                variant="ghost"
                class="h-6 px-2 text-xs text-destructive"
                onclick={() => (cancelTarget = entry.id)}
                data-testid={`trigger-cancel-${entry.id}`}>{t('triggers.cancel')}</Button
              >
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>
