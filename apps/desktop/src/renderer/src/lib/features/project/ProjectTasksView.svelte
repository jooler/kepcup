<script lang="ts">
  import { CircleCheck, CircleSlash, CircleX, Clock, ListTodo, Loader2 } from '@lucide/svelte';
  import type { TaskView } from '@kepcup/shared';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import { t } from '$lib/i18n';
  import {
    botAccentColorOf,
    botAvatarOf,
    botMaskOf,
    botNameColor,
    botPaddingOf,
  } from '$lib/features/board/bot-face';
  import { isBackgroundTask } from '../tasks/task-view';
  import { chat } from '$lib/stores/chat.svelte';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { groupProjectTasks, taskAge, type ProjectTaskGroup } from './project-tasks';
  import { projectTasks } from './project-tasks.svelte';

  /**
   * 项目组「任务」页：按成员（任务的发起者 Bot）分组，列出本项目组会话与其看板
   * 卡片子会话里拉起的所有任务（进行中 + 已结束），组内时间越近越前（分组 / 排序
   * 规则见 project-tasks.ts）。只读页——没有注入 / 取消入口，点行进任务详情页
   * 复用既有的任务执行视图（tasks.openDetail）。
   *
   * 数据：挂载时拉一次 `tasks.listByProject`，之后靠 store 订阅 `task.updated`
   * 增量续期（不轮询）。
   */
  let { conversationId }: { conversationId: string } = $props();

  const items = $derived(projectTasks.projectId === conversationId ? projectTasks.items : []);
  const loading = $derived(projectTasks.loading);

  /** 成员名册按入群顺序；分组顺序由任务时间决定，名册只用来取名字。 */
  const members = $derived(
    chat.main.members.map((member) => ({
      botId: member.bot.id,
      name: member.bot.name || member.bot.id,
    })),
  );
  const groups = $derived(groupProjectTasks(items, members));

  $effect(() => {
    if (conversationId.length > 0) void projectTasks.load(conversationId);
  });

  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

  function displayName(group: ProjectTaskGroup): string {
    if (group.name !== null) return group.name;
    if (group.botId !== null) return chat.botName(group.botId);
    return t('project.tasks.unknownMember');
  }

  /** 行内时间：1 分钟内「刚刚」，7 天内相对时间，更早显示日期。 */
  function ageText(task: TaskView): string {
    const age = taskAge(task.createdAt, Date.now());
    if (age.kind === 'now') return t('project.tasks.justNow');
    if (age.kind === 'date') {
      return new Date(task.createdAt).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
      });
    }
    return relative.format(-age.value, age.unit);
  }

  /** 进行中行内联的状态提示（与 Bot 详情任务 tab 同口径）。 */
  function hintOf(task: TaskView): string {
    if (task.queueReason !== null) {
      return task.queueReason.length > 0
        ? t('task.queued', { reason: task.queueReason })
        : t('task.waitingStart');
    }
    if (task.awaitingInput) return t('task.awaitingInput');
    return '';
  }

  function open(task: TaskView, event: MouseEvent): void {
    const trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    // 台账记项目组会话：切回这个项目组时任务页原位恢复。
    tasks.openDetail(task.taskId, trigger, conversationId);
  }
</script>

<div
  class="flex h-full min-h-0 min-w-0 flex-col overflow-y-auto"
  data-testid="project-tasks-view"
>
  <div class="mx-auto w-full max-w-3xl px-6 pt-8 pb-12">
    <p class="mb-4 text-xs text-muted-foreground">{t('project.tasks.hint')}</p>

    {#if loading && items.length === 0}
      <p class="text-sm text-muted-foreground" data-testid="project-tasks-loading">
        {t('project.tasks.loading')}
      </p>
    {:else if groups.length === 0}
      <div
        class="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-6 py-12 text-center"
        data-testid="project-tasks-empty"
      >
        <ListTodo class="size-7 text-muted-foreground/60" aria-hidden="true" />
        <p class="text-sm text-muted-foreground">{t('project.tasks.empty')}</p>
      </div>
    {:else}
      <div class="space-y-6">
        {#each groups as group (group.botId ?? 'unknown')}
          <section data-testid={`project-tasks-group-${group.botId ?? 'unknown'}`}>
            <header class="mb-2 flex min-w-0 items-center gap-2">
              <BotAvatar
                botId={group.botId ?? 'unknown'}
                name={displayName(group)}
                avatar={group.botId === null ? null : botAvatarOf(group.botId)}
                accentColor={group.botId === null ? undefined : botAccentColorOf(group.botId)}
                mask={group.botId === null ? null : botMaskOf(group.botId)}
                padding={group.botId === null ? null : botPaddingOf(group.botId)}
                class="size-6 shrink-0"
                animated={false}
              />
              <span
                class="min-w-0 truncate text-sm font-medium"
                style:color={group.botId === null ? undefined : botNameColor(group.botId)}
              >
                {displayName(group)}
              </span>
              <span class="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                {t('project.tasks.count', { count: group.tasks.length })}
              </span>
              {#if group.activeCount > 0}
                <span
                  class="shrink-0 rounded-full bg-amber-500/15 px-1.5 text-[10px] text-amber-700 dark:text-amber-400"
                >
                  {t('project.tasks.activeCount', { count: group.activeCount })}
                </span>
              {/if}
            </header>
            <ul class="space-y-1.5">
              {#each group.tasks as task (task.taskId)}
                <li>
                  <button
                    type="button"
                    class="w-full rounded-md border p-2 text-left transition-colors hover:bg-accent/50"
                    onclick={(event) => open(task, event)}
                    data-testid={`project-task-item-${task.taskId}`}
                  >
                    <div class="flex min-w-0 items-center gap-1.5">
                      {#if task.state === 'running'}
                        <Loader2
                          class="size-3.5 shrink-0 animate-spin text-muted-foreground"
                          aria-hidden="true"
                        />
                      {:else if task.state === 'completed'}
                        <CircleCheck
                          class="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                          aria-hidden="true"
                        />
                      {:else if task.state === 'failed' || task.state === 'interrupted'}
                        <CircleX class="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
                      {:else if task.state === 'cancelled'}
                        <CircleSlash
                          class="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                      {:else}
                        <Clock class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      {/if}
                      <span class="min-w-0 flex-1 truncate text-sm">
                        {task.title.length > 0
                          ? task.title
                          : t('task.run.taskId', { id: task.taskId })}
                      </span>
                      {#if isBackgroundTask(task)}
                        <!-- D153：后台事务照常列在任务页，行内标明来源并悬停解释。 -->
                        <span
                          class="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
                          title={t('task.backgroundHint')}
                          data-testid="project-task-background">{t('task.backgroundBadge')}</span
                        >
                      {/if}
                      {#if task.writes}
                        <span
                          class="shrink-0 rounded-md bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-700 dark:text-sky-400"
                        >
                          {t('task.run.writes')}
                        </span>
                      {/if}
                    </div>
                    <p class="mt-0.5 truncate text-xs text-muted-foreground">
                      {t(`task.state.${task.state}`)} · {ageText(task)}{#if hintOf(task).length > 0}
                        · <span class="text-amber-700 dark:text-amber-400">{hintOf(task)}</span>{/if}
                    </p>
                  </button>
                </li>
              {/each}
            </ul>
          </section>
        {/each}
      </div>
    {/if}
  </div>
</div>
