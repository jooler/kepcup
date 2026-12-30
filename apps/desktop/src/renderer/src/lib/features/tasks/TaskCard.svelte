<script lang="ts">
  import {
    ChevronRight,
    CircleCheck,
    CircleSlash,
    CircleX,
    Clock,
    CornerDownRight,
    ListChecks,
    Loader2,
    MessageCircleQuestion,
  } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t, errorText, listSeparator } from '$lib/i18n';
  import { chat } from '$lib/stores/chat.svelte';
  import { getChatSession } from '$lib/features/chats/chat-session-context';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { Button } from '$lib/components/ui/button';
  import * as Tooltip from '$lib/components/ui/tooltip/index.js';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { isBackgroundTask, taskCardModel } from './task-view';
  import TaskEffectsReview from './TaskEffectsReview.svelte';
  import FilePathButton from '$lib/features/files/FilePathButton.svelte';

  /**
   * 任务卡（D75，docs/design/30-supervisor-and-tasks.md §4.3）：对话轮
   * start_task 时出现，随 `task.updated` 重绘——标题、状态、排队原因、最近
   * 进度、追加的指令（含之后降级为未送达；注入附件不在卡上渲染，纯附件
   * 注入无行）、取消按钮；结算后转终态，
   * 失败卡可重试（新任务接续它）。结果本身由对话轮转述，不在卡上。
   * 改动摘要 / diff / 整次回退已退役（磁盘上的代码改动保留）。
   * 列表形态与消息气泡同宽同圆角：宽屏 chat-flow-width（窄屏 calc(100%-32px)），
   * rounded-[22px]，对齐 ChatMessageRow / MessageBody 的 Bot 气泡。
   * W3（D78）：中断卡也可重试；中断前留下外部副作用（已完成 / 结果未知）的，
   * 按钮是「检查后重试」，展开台账清单、勾「我已核实」后才能重试。
   * 点击卡面（按钮以外）或卡底入口打开任务详情页（docs/design/42-task-run-view.md）：
   * 已完成的任务入口写「任务已完成，点击查看执行报告」——执行报告只在详情页看，
   * 对话里不再转发原文（design 30 §6.1 2026-11 修订）。键盘入口是同一个按钮。
   * 进度行在卡片上仍是两行截断（model.progress）；完整文本比卡面长时
   * （model.progressTooltip 非空），悬停或键盘聚焦时用 tooltip 展示（限宽、
   * 允许换行并可纵向滚动）；短文本与卡面一致时不挂 tooltip，避免悬停闪现同文。
   */
  let { taskId }: { taskId: string } = $props();
  const session = getChatSession();

  function openRun(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (target !== null && target.closest('button, a, input, select, textarea, label') !== null) {
      return;
    }
    // 拖选文字后的松手也是 click：不打断选择，也不误开执行过程页。
    if (window.getSelection()?.isCollapsed === false) return;
    const card = event.currentTarget as HTMLElement;
    session.openTask(taskId, card.querySelector<HTMLElement>('[data-testid="task-open-run"]'));
  }

  $effect(() => {
    // 团队会话的任务不在本机 core：任务卡必须走会话来源，否则会一直停在
    // 「任务记录加载中」（tasks.get 打到本机返回 null）。
    void tasks.ensure(taskId, session.viewSource);
  });

  const task = $derived(tasks.viewOf(taskId, session.viewSource));
  // 单任务不再渲染底部状态行：没有状态句时，把 run.progress 的工具自报接到卡片。
  const liveProgress = $derived(
    session.activeRuns.find((entry) => entry.run.id === taskId)?.progress ?? '',
  );
  const model = $derived(task !== null ? taskCardModel(task, { progress: liveProgress }) : null);
  const pendingApprovals = $derived(
    Object.values(permissions.approvals)
      .filter((approval) => approval.runId === taskId && approval.status === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt),
  );
  const ownerName = $derived(
    task?.botId != null && session.view?.conversation.type === 'project'
      ? chat.botName(task.botId)
      : '',
  );
  let busy = $state(false);
  let reviewing = $state(false);

  function codeOf(error: unknown): string | undefined {
    return (error as { code?: string } | undefined)?.code;
  }

  async function cancel(): Promise<void> {
    busy = true;
    try {
      await tasks.cancel(taskId, session.viewSource);
    } catch (error) {
      toast.error(errorText(codeOf(error), t('chats.errorCode.INTERNAL')));
    } finally {
      busy = false;
    }
  }

  async function retry(reviewed = false): Promise<void> {
    busy = true;
    try {
      await tasks.retry(taskId, reviewed, session.viewSource);
      reviewing = false;
    } catch (error) {
      // The server's gate disagrees with the cached view (effects appeared):
      // open the review instead of a bare error.
      if (codeOf(error) === 'REVIEW_REQUIRED') {
        reviewing = true;
        return;
      }
      toast.error(errorText(codeOf(error), t('chats.errorCode.INTERNAL')));
    } finally {
      busy = false;
    }
  }
</script>

<!-- 任务卡进度行：卡面是 120 字两行截断。有 tooltip 时经 Tooltip.Trigger 的
     child snippet 透传触发属性（仍渲染成 p 而不是 button，点击走卡面打开详情，
     拖选文字也不受影响）；没有 tooltip 时直接渲染同一个 p。 -->
{#snippet progressLine(triggerProps: Record<string, unknown>)}
  <p
    {...triggerProps}
    class="mt-1.5 line-clamp-2 text-xs {model?.progressShimmer
      ? 'text-shimmer'
      : 'text-muted-foreground'}"
    data-testid="task-progress"
    data-shimmer={model?.progressShimmer ? 'true' : undefined}
  >
    {model?.progress}
  </p>
{/snippet}

{#if task === null || model === null}
  <span class="rounded-full bg-muted px-3 py-0.5 text-xs text-muted-foreground"
    >{t('task.loading')}</span
  >
{:else}
  <!-- 卡面点击是鼠标便利；键盘入口是卡底的「查看执行过程」按钮（避免在 role=button
       里嵌套重试 / 取消按钮）。 -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="w-full cursor-pointer border p-3 text-sm transition-colors hover:bg-accent/25 {narrowLayout.narrow
      ? 'max-w-[calc(100%-32px)]'
      : 'chat-flow-width'} rounded-[22px] {model.tone === 'error'
      ? 'border-destructive/40 bg-destructive/5'
      : 'bg-background/80'}"
    data-testid={`task-card-${taskId}`}
    data-task-state={task.state}
    onclick={openRun}
  >
    <div class="flex items-center gap-2 font-medium">
      <ListChecks class="size-4 shrink-0 text-sky-600" aria-hidden="true" />
      <span class="min-w-0 truncate" data-testid="task-title"
        >{ownerName.length > 0
          ? t('task.titleWithOwner', { name: ownerName, title: task.title })
          : t('task.title', { title: task.title })}</span
      >
      {#if isBackgroundTask(task)}
        <!-- 防御性标记：后台任务不生成卡片；旧对话里残留的卡片也要能看出它是后台。 -->
        <span
          class="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground"
          data-testid="task-background-badge">{t('task.backgroundBadge')}</span
        >
      {/if}
      <span
        class="ml-auto flex shrink-0 items-center gap-1 text-xs font-normal text-muted-foreground"
        data-testid="task-state"
      >
        {#if task.state === 'running'}
          <Loader2 class="size-3 animate-spin" aria-hidden="true" />
        {:else if task.state === 'submitted'}
          <Clock class="size-3" aria-hidden="true" />
        {:else if task.state === 'completed'}
          <CircleCheck class="size-3 text-emerald-600" aria-hidden="true" />
        {:else if task.state === 'cancelled'}
          <CircleSlash class="size-3" aria-hidden="true" />
        {:else}
          <CircleX class="size-3 text-destructive" aria-hidden="true" />
        {/if}
        {t(`task.state.${task.state}`)}
      </span>
    </div>

    {#if model.capabilities.length > 0}
      <p class="mt-1 truncate text-xs text-muted-foreground" data-testid="task-capabilities">
        {t('task.capabilities', { list: model.capabilities.join(listSeparator()) })}
      </p>
    {/if}
    {#if task.worktreePath != null}
      <!-- D140-4：worktree 隔离任务的执行根与「应用到工作目录」状态 -->
      <p class="mt-1 truncate text-xs text-muted-foreground" data-testid="task-worktree">
        {t('task.run.worktreePathLabel')}
        <FilePathButton path={task.worktreePath} kind="directory" class="font-mono" />
        {#if task.applyState !== undefined && task.applyState !== 'none'}
          <span class="ml-1">· {t(`task.applyState.${task.applyState}`)}</span>
        {/if}
      </p>
    {/if}
    {#if model.queueReason !== null}
      <p class="mt-1.5 text-xs text-amber-700 dark:text-amber-400" data-testid="task-queue-reason">
        {model.queueReason.length > 0
          ? t('task.queued', { reason: model.queueReason })
          : t('task.waitingStart')}
      </p>
    {/if}
    {#if task.awaitingInput}
      <p class="mt-1.5 flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
        <MessageCircleQuestion class="size-3.5" aria-hidden="true" />
        {t('task.awaitingInput')}
      </p>
    {/if}
    {#if pendingApprovals.length > 0 && model.canCancel}
      <!-- 中途权限卡只在输入区上方的停靠区渲染（12-ui-layout 焦点三），卡上只留提示。
           已结束的任务没有「继续」一说：结算后的应用卡由 applyState 行与停靠区呈现。 -->
      <p
        class="mt-2 text-xs text-amber-700 dark:text-amber-400"
        data-testid="task-pending-approvals"
      >
        {t('task.waitingApproval')}
      </p>
    {/if}
    {#if model.progress !== null}
      <!-- D148 对齐：正文就是对话轮那条状态（已去 Markdown / 脱敏 / 截断），不再加
           「最近：」前缀；仍在跑时套同一套流光，取消 / 失败后保留的行静止。
           卡片上是 120 字截断的两行（line-clamp-2）；只有完整文本（core 保留至
           INTERIM_TEXT_MAX_CHARS）比卡面长时才挂 tooltip，悬停 / 聚焦展示全文。
           Content 追加 block 顶掉基类 Tooltip.Content 的 inline-flex（twMerge 的
           display 组），否则 items-center 会把超长正文垂直居中、顶部溢出区滚不到；
           wrap-anywhere（overflow-wrap:anywhere）让长 URL / token 参与 min-content
           计算并断行，不横向撑出；max-h-64 + overflow-y-auto 保证长文可滚到顶。 -->
      {#if model.progressTooltip !== null}
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              {@render progressLine(props)}
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Content
            side="bottom"
            class="block max-h-64 max-w-md overflow-y-auto text-left leading-relaxed wrap-anywhere whitespace-normal"
          >
            {model.progressTooltip}
          </Tooltip.Content>
        </Tooltip.Root>
      {:else}
        {@render progressLine({})}
      {/if}
    {/if}

    {#each task.injects as inject (inject.messageId)}
      {#if inject.text.length > 0}
        <p
          class="mt-1.5 flex items-start gap-1 text-xs text-muted-foreground"
          data-testid="task-inject"
          data-delivery={inject.delivery}
        >
          <CornerDownRight class="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          <span class="min-w-0">
            {t('task.injected', { text: model.clip(inject.text) })}
            {#if inject.delivery === 'queued'}
              <span class="text-amber-700 dark:text-amber-400">{t('task.injectNotDelivered')}</span>
            {/if}
          </span>
        </p>
      {/if}
    {/each}

    {#if model.cancelReason !== null}
      <p class="mt-1.5 text-xs text-muted-foreground" data-testid="task-cancel-reason">
        {model.cancelReason.length > 0
          ? t('task.cancelledBecause', { reason: model.cancelReason })
          : t('task.cancelledPlain')}
      </p>
    {/if}
    {#if model.revoked}
      <p
        class="mt-1.5 text-xs text-muted-foreground"
        data-testid="task-error"
        data-reason={model.interruptReason}
      >
        {model.interruptReason === 'browser_profile_changed'
          ? t('task.interruptedBrowserProfile')
          : model.interruptReason === 'ssh_revoked'
            ? t('task.interruptedSshRevoked')
            : t('task.interruptedRevoked')}
      </p>
    {:else if model.errorLine !== null}
      <p class="mt-1.5 text-xs text-muted-foreground" data-testid="task-error">{model.errorLine}</p>
    {/if}

    {#if model.setupHint}
      <p class="mt-1.5 text-xs text-muted-foreground">{t('task.setupHint')}</p>
    {/if}
    {#if task.continuedByTaskId !== null}
      <p class="mt-1.5 text-xs text-muted-foreground" data-testid="task-retried">
        {t('task.retried')}
      </p>
    {/if}

    <div class="mt-2 flex items-center justify-between gap-2">
      <button
        type="button"
        class="inline-flex items-center gap-0.5 text-xs transition-colors {task.state ===
        'completed'
          ? 'text-orange-600 hover:text-orange-700 dark:text-orange-400 dark:hover:text-orange-300'
          : 'text-muted-foreground hover:text-foreground'}"
        title={task.state === 'completed' ? t('task.run.openCompleted') : t('task.run.open')}
        onclick={(event) => {
          event.stopPropagation();
          session.openTask(taskId, event.currentTarget);
        }}
        data-testid="task-open-run"
        data-completed={task.state === 'completed' ? 'true' : undefined}
      >
        {task.state === 'completed' ? t('task.run.openCompleted') : t('task.run.open')}
        <ChevronRight class="size-3.5" aria-hidden="true" />
      </button>
      {#if model.canCancel || model.canRetry}
        <div class="flex gap-2">
          {#if model.canRetry && model.needsReview}
            <Button
              size="sm"
              variant="outline"
              class="h-7"
              disabled={busy || reviewing}
              onclick={() => (reviewing = true)}
              data-testid="task-review-open">{t('task.reviewRetry')}</Button
            >
          {:else if model.canRetry}
            <Button
              size="sm"
              variant="outline"
              class="h-7"
              disabled={busy}
              onclick={() => void retry()}
              data-testid="task-retry">{t('task.retry')}</Button
            >
          {/if}
          {#if model.canCancel}
            <Button
              size="sm"
              variant="outline"
              class="h-7"
              disabled={busy}
              onclick={() => void cancel()}
              data-testid="task-cancel">{t('task.cancel')}</Button
            >
          {/if}
        </div>
      {/if}
    </div>
    {#if reviewing && model.canRetry}
      <TaskEffectsReview
        {taskId}
        {busy}
        onRetry={() => void retry(true)}
        onClose={() => (reviewing = false)}
      />
    {/if}
  </div>
{/if}
