<script lang="ts">
  import { ChevronDown, ChevronRight } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { chat, type ActiveRunView } from '$lib/stores/chat.svelte';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { workdirs } from '$lib/stores/workdirs.svelte';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { toolVerb } from '../chats/tool-labels';
  import { getChatSession } from '../chats/chat-session-context';
  import { EXCHANGE_ROW_GAP_CLASS } from '../chats/exchange-message';
  import { leftAvatarSpacerClass } from '../chats/message-avatar-column';
  import LeaseWaitingText from '../workdirs/LeaseWaitingText.svelte';
  import { statusTextClass } from '../workdirs/lease-waiting';
  import { taskStatusLineVisible, taskStatusSummary, type TaskActivity } from './task-view';

  /**
   * 执行状态行（D55 → D75，docs/design/30-supervisor-and-tasks.md §6.3）：
   * 显示本对话**进行中任务**的活动——多条任务时是条数与最近活动，点击展开
   * 逐条列表。与对话轮的状态行同处消息流末尾、同样只有绿点与文字；任务的
   * 消息落库时整行让位，下一个活动再出现。
   *
   * 2026-12 去重（用户要求）：任务卡已自带同一口径的流光进度行（D148），
   * 单任务时底部再写一遍就是重复——门控见 taskStatusLineVisible()，只有
   * 多任务摘要或租约等待才渲染。租约等待仍附「停止该任务的写入」（D140-1
   * 共享租约：只停挡路的那个持有者，同目录其他任务继续）；取消始终在任务卡上。
   */
  let { entries, source = 'local' }: { entries: ActiveRunView[]; source?: SourceId } = $props();

  const session = getChatSession();
  /** 状态行也要让出左侧头像列（bot_direct 40px / 项目组 28px），与上方气泡左缘对齐。 */
  const avatarSpacerClass = $derived(leftAvatarSpacerClass(session.view?.conversation));

  let expanded = $state(false);

  function activityOf(entry: ActiveRunView): string {
    const view = tasks.viewOf(entry.run.id, source);
    if (entry.run.status === 'queued') {
      const reason = view?.queueReason ?? '';
      return reason.length > 0 ? t('task.queued', { reason }) : t('runStatus.queued');
    }
    if (view?.awaitingInput === true) return t('task.awaitingInput');
    if (entry.progress.length > 0) return entry.progress;
    if (view?.lastProgress) return view.lastProgress;
    const verb = toolVerb(entry.toolName);
    if (verb !== null) return t('runStatus.callingVerb', { verb });
    if (entry.toolName.length > 0) return t('runStatus.callingTool', { tool: entry.toolName });
    return t('task.working');
  }

  const activities = $derived(
    entries.map((entry): TaskActivity => ({
      taskId: entry.run.id,
      title: entry.run.taskTitle ?? tasks.viewOf(entry.run.id, source)?.title ?? '',
      activity: activityOf(entry),
      queued: entry.run.status === 'queued',
      at: entry.at,
    })),
  );
  const summary = $derived(taskStatusSummary(activities));
  /** Every task's latest message landed and nothing happened since: yield the spot. */
  const muted = $derived(entries.length > 0 && entries.every((entry) => entry.muted));
  const leaseEntry = $derived(
    entries.find(
      (entry) =>
        (entry.run.status === 'waiting_lease' || entry.run.status === 'queued') &&
        workdirs.leaseWaiting[entry.run.id] !== undefined,
    ) ?? null,
  );
  const lease = $derived(
    leaseEntry !== null ? workdirs.leaseWaiting[leaseEntry.run.id] : undefined,
  );
  /** 单任务且不等租约时整行让位给任务卡的流光进度（见 taskStatusLineVisible）。 */
  const visible = $derived(
    taskStatusLineVisible({ count: summary.count, hasLease: lease !== undefined }),
  );
  const holderName = $derived(
    lease !== undefined
      ? (chat.conversations.find((c) => c.id === lease.holderConversationId)?.bot?.name ??
          lease.holderBotId ??
          '')
      : '',
  );

  async function revokeLease(): Promise<void> {
    const conversationId = leaseEntry?.run.conversationId ?? null;
    if (conversationId === null) return;
    const revoked = await workdirs.revokeLease(conversationId);
    if (revoked) toast.success(t('workdirs.leaseRevoked'));
    else toast.info(t('workdirs.leaseNothing'));
  }
</script>

{#if visible && summary.latest !== null && !muted}
  {@const latest = summary.latest}
  <div class="chat-flow-width flex {EXCHANGE_ROW_GAP_CLASS} py-1 text-sm text-muted-foreground">
    {#if avatarSpacerClass !== null}
      <div class={avatarSpacerClass} aria-hidden="true"></div>
    {/if}
    <div class="flex min-w-0 flex-1 flex-col">
      <div
        class="flex items-center gap-2"
        data-testid="task-status"
        data-run-id={latest.taskId}
        data-task-count={summary.count}
      >
        <span class="relative flex size-2.5 shrink-0">
          <span
            class="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60"
          ></span>
          <span class="relative inline-flex size-2.5 rounded-full bg-emerald-500"></span>
        </span>
        {#if summary.count > 1}
          <button
            type="button"
            class="flex min-w-0 items-center gap-1 truncate text-left"
            onclick={() => (expanded = !expanded)}
            aria-expanded={expanded}
            data-testid="task-status-toggle"
          >
            {#if expanded}
              <ChevronDown class="size-3.5 shrink-0" aria-hidden="true" />
            {:else}
              <ChevronRight class="size-3.5 shrink-0" aria-hidden="true" />
            {/if}
            <span class="min-w-0 truncate" data-testid="task-status-text"
              >{t('task.statusMany', {
                count: summary.count,
                title: latest.title,
                activity: latest.activity,
              })}</span
            >
          </button>
        {:else}
          <!-- 单任务只剩租约等待一种（门控见 taskStatusLineVisible）：要展示完整的
             持有者原因，换行、不打省略号（审查 S3）。 -->
          <span class={statusTextClass(lease !== undefined)} data-testid="task-status-text">
            {#if lease !== undefined}
              <LeaseWaitingText name={holderName} reason={lease.holderReason} />
            {/if}
          </span>
        {/if}
        {#if lease !== undefined}
          <Button
            variant="outline"
            size="sm"
            class="h-7 shrink-0 gap-1 px-2"
            onclick={() => void revokeLease()}
            data-testid="lease-revoke"
          >
            {t('workdirs.leaseRevoke')}
          </Button>
        {/if}
      </div>
      {#if expanded && summary.count > 1}
        <ul class="mt-1 ml-4 space-y-0.5 text-xs" data-testid="task-status-list">
          {#each activities as item (item.taskId)}
            <li class="truncate" data-testid="task-status-item" data-run-id={item.taskId}>
              {t('task.statusOne', { title: item.title, activity: item.activity })}
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  </div>
{/if}
