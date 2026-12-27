<script lang="ts">
  import {
    checkAskUserAnswer,
    type AskUserField,
    type AskUserMode,
    type Message,
  } from '@kepcup/shared';
  import { Check, MessageCircleQuestion } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t, errorText } from '$lib/i18n';
  import { chat } from '$lib/stores/chat.svelte';
  import { tasks } from '$lib/stores/tasks.svelte';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { getChatSession } from '$lib/features/chats/chat-session-context';
  import QuestionMarkdown from '$lib/features/chats/QuestionMarkdown.svelte';
  import { isActiveTask } from './task-view';

  /**
   * 任务提问卡（D75，docs/design/30-supervisor-and-tasks.md §2.4.6）：任务需要
   * 用户拍板时出现，绑定任务（message.taskId）。点选候选答案 → 答案直接注入
   * 该任务（tasks.answer，不经对话轮）；用户也可以在输入框里自由回答，由对话
   * 轮从 <tasks> 看到哪条任务在等并转交。回答后卡片收起为「问题 + 已答行」。
   *
   * `source`：任务所属连接。任务详情页在归属会话不是当前会话时会开后台
   * session 取数，但本卡可能被渲染在另一个上下文里——显式传入来源比依赖
   * `getChatSession()` 更可靠（团队任务的提问不能打到本机 core）。
   */
  let { message, source }: { message: Message; source?: SourceId } = $props();

  const session = getChatSession();
  const taskSource = $derived(source ?? session.viewSource);
  const content = $derived(
    message.kind === 'system_event'
      ? (message.content as {
          text?: string;
          options?: string[];
          answer?: string;
          questionMode?: AskUserMode;
          questionFields?: AskUserField[];
          taskBotId?: string;
        })
      : {},
  );
  /** D87 P4 L2：多选 / 表单（存量卡缺省单选）。 */
  const mode = $derived<AskUserMode>(content.questionMode ?? 'single');
  const fields = $derived(content.questionFields ?? []);
  let picked = $state<string[]>([]);
  let customText = $state<string>('');
  let formValues = $state<Record<string, string>>({});
  let formError = $state<string | null>(null);
  const taskId = $derived(message.taskId ?? '');
  $effect(() => {
    void tasks.ensure(taskId, taskSource);
  });
  const task = $derived(tasks.viewOf(taskId, taskSource));
  const answer = $derived(typeof content.answer === 'string' ? content.answer : null);
  /** The task stopped before an answer came: the question is void. */
  const expired = $derived(answer === null && task !== null && !isActiveTask(task));
  // 任务视图还没加载到（消息列表里第一次出现提问卡）时用卡上登记的 taskBotId
  // 兜底，否则标题只显示「的任务需要你决定」。
  const ownerName = $derived(
    task?.botId != null
      ? chat.botName(task.botId)
      : typeof content.taskBotId === 'string'
        ? chat.botName(content.taskBotId)
        : '',
  );
  let submitting = $state(false);

  /** 多选 / 表单的提交：先用与 core 相同的校验给即时提示，再提交结构化回答。 */
  async function submitStructured(): Promise<void> {
    if (submitting || answer !== null || expired) return;
    const values = mode === 'multi' ? picked : formValues;
    const checked = checkAskUserAnswer({ mode, options: content.options ?? [], fields }, values);
    if (!checked.ok) {
      formError = checked.message;
      return;
    }
    formError = null;
    submitting = true;
    try {
      await tasks.answer(message.id, checked.display, values, taskSource);
    } catch (error) {
      toast.error(
        errorText((error as { code?: string } | undefined)?.code, t('task.answerFailed')),
      );
    } finally {
      submitting = false;
    }
  }

  function toggle(option: string): void {
    picked = picked.includes(option) ? picked.filter((o) => o !== option) : [...picked, option];
  }

  /** 多选：把自定义输入加为一条选中的条目（与候选一样可勾选 / 取消）。 */
  function addCustom(): void {
    if (submitting || answer !== null || expired) return;
    const value = customText.trim();
    if (value === '') return;
    if (!picked.includes(value)) picked = [...picked, value];
    customText = '';
  }

  async function pick(option: string): Promise<void> {
    if (submitting || answer !== null || expired) return;
    submitting = true;
    try {
      await tasks.answer(message.id, option, undefined, taskSource);
    } catch (error) {
      toast.error(
        errorText((error as { code?: string } | undefined)?.code, t('task.answerFailed')),
      );
    } finally {
      submitting = false;
    }
  }
</script>

<div
  class="question-card-inverted chat-flow-width flex w-full flex-col gap-2 rounded-lg border bg-background p-3 text-sm text-foreground"
  data-testid="task-question-card"
  data-task-id={taskId}
  data-answered={answer === null ? 'false' : 'true'}
>
  <div class="flex items-center gap-2 text-xs text-muted-foreground">
    <MessageCircleQuestion
      class="size-3.5 shrink-0 text-sky-400 dark:text-sky-700"
      aria-hidden="true"
    />
    <span class="min-w-0 truncate"
      >{task !== null
        ? t('task.questionFrom', { title: task.title })
        : ownerName.length > 0
          ? t('task.questionFromBot', { name: ownerName })
          : t('task.questionFromUnknown')}</span
    >
  </div>
  <!-- 提问是 Bot 文案：按 markdown 渲染（行内代码 / 代码块 / 加粗 / 列表），
       长内容由容器横向滚动；选项与已答行仍是纯文本。 -->
  <div class="font-medium" data-testid="task-question-text" data-question-markdown>
    <QuestionMarkdown content={content.text ?? ''} />
  </div>
  {#if answer !== null}
    <div
      class="flex items-center justify-between gap-2 rounded-lg border border-primary/20 bg-background px-3 py-2"
      data-testid="task-question-answer"
    >
      <span class="min-w-0 wrap-anywhere whitespace-normal">{answer}</span>
      <Check class="size-4 shrink-0 text-primary" aria-hidden="true" />
    </div>
  {:else if expired}
    <p class="text-xs text-muted-foreground" data-testid="task-question-expired">
      {t('task.questionExpired')}
    </p>
  {:else if mode === 'multi'}
    <div class="flex flex-col gap-1.5" data-testid="task-question-multi">
      {#each content.options ?? [] as option, index (option)}
        <label
          class="flex cursor-pointer items-start gap-2 rounded-lg border bg-background px-3 py-2 hover:bg-accent"
        >
          <input
            class="mt-1"
            type="checkbox"
            checked={picked.includes(option)}
            disabled={submitting}
            onchange={() => toggle(option)}
            data-testid={`task-question-check-${index}`}
          />
          <span class="min-w-0 wrap-anywhere whitespace-normal">{option}</span>
        </label>
      {/each}
      {#each picked.filter((o) => !(content.options ?? []).includes(o)) as custom (custom)}
        <label
          class="flex cursor-pointer items-start gap-2 rounded-lg border border-dashed bg-background px-3 py-2 hover:bg-accent"
          data-testid="task-question-custom-entry"
        >
          <input
            class="mt-1"
            type="checkbox"
            checked={true}
            disabled={submitting}
            onchange={() => toggle(custom)}
          />
          <span class="min-w-0 wrap-anywhere whitespace-normal">{custom}</span>
          <span class="mt-0.5 ml-auto shrink-0 text-xs text-muted-foreground"
            >{t('task.questionCustomTag')}</span
          >
        </label>
      {/each}
      <div class="flex items-center gap-2">
        <input
          class="h-8 min-w-0 flex-1 rounded-md border bg-background px-2 text-sm"
          placeholder={t('task.questionCustomPlaceholder')}
          bind:value={customText}
          disabled={submitting}
          onkeydown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              addCustom();
            }
          }}
          data-testid="task-question-custom-input"
        />
        <button
          type="button"
          class="shrink-0 rounded-md border px-2 py-1 text-xs hover:bg-accent disabled:opacity-60"
          disabled={submitting || customText.trim() === ''}
          onclick={addCustom}
          data-testid="task-question-custom-add">{t('task.questionCustomAdd')}</button
        >
      </div>
    </div>
    {#if formError !== null}<p class="text-xs text-destructive" role="alert">{formError}</p>{/if}
    <div class="flex items-center justify-between gap-2">
      <p class="text-xs text-muted-foreground">{t('task.questionFreeText')}</p>
      <button
        type="button"
        class="rounded-md bg-primary px-3 py-1 text-xs text-primary-foreground disabled:opacity-60"
        disabled={submitting || picked.length === 0}
        onclick={() => void submitStructured()}
        data-testid="task-question-submit">{t('task.questionSubmit')}</button
      >
    </div>
  {:else if mode === 'form'}
    <form
      class="flex flex-col gap-2"
      onsubmit={(event) => {
        event.preventDefault();
        void submitStructured();
      }}
      data-testid="task-question-form"
    >
      {#each fields as field (field.name)}
        <label class="flex flex-col gap-1 text-xs">
          <span>{field.label}{field.required ? ' *' : ''}</span>
          {#if field.type === 'select'}
            <select
              class="h-8 rounded-md border bg-background px-2 text-sm"
              bind:value={formValues[field.name]}
              disabled={submitting}
              data-testid={`task-question-field-${field.name}`}
            >
              <option value="">—</option>
              {#each field.options ?? [] as option (option)}
                <option value={option}>{option}</option>
              {/each}
            </select>
          {:else}
            <input
              class="h-8 rounded-md border bg-background px-2 text-sm"
              type={field.type === 'date' ? 'date' : 'text'}
              inputmode={field.type === 'number' ? 'decimal' : undefined}
              bind:value={formValues[field.name]}
              disabled={submitting}
              data-testid={`task-question-field-${field.name}`}
            />
          {/if}
        </label>
      {/each}
      {#if formError !== null}<p class="text-xs text-destructive" role="alert">{formError}</p>{/if}
      <div class="flex items-center justify-between gap-2">
        <p class="text-xs text-muted-foreground">{t('task.questionFreeText')}</p>
        <button
          type="submit"
          class="rounded-md bg-primary px-3 py-1 text-xs text-primary-foreground disabled:opacity-60"
          disabled={submitting}
          data-testid="task-question-submit">{t('task.questionSubmit')}</button
        >
      </div>
    </form>
  {:else}
    <div class="flex flex-col gap-1.5">
      {#each content.options ?? [] as option, index (option)}
        <button
          type="button"
          class="flex items-center rounded-lg border bg-background px-3 py-2 text-left transition-colors hover:border-primary/40 hover:bg-accent disabled:opacity-60"
          disabled={submitting}
          onclick={() => void pick(option)}
          data-testid={`task-question-option-${index}`}
        >
          <span class="min-w-0 wrap-anywhere whitespace-normal">{option}</span>
        </button>
      {/each}
    </div>
    <p class="text-xs text-muted-foreground">{t('task.questionFreeText')}</p>
  {/if}
</div>

<style>
  /*
   * 明暗取反（只作用于本卡，不外溢）：亮色主题下卡片用深色底 + 浅色字，暗色
   * 主题下用浅色底 + 深色字，让「需要你拍板」的提问卡从对话流里跳出来。
   * 做法是在卡片根节点上局部换一套主题变量——卡内所有工具类（bg-background /
   * text-muted-foreground / hover:bg-accent / bg-primary / text-destructive /
   * border）都读这些变量，不必逐个改类名，也不会影响卡片外的气泡与卡片。
   * 与另一张提问卡（任务 / 对话）的样式块保持逐字一致，有测试守着。
   * 新建 Bot 初始化访谈用的是 SetupQuestionCard，不引本类，视觉不变。
   */
  .question-card-inverted {
    color-scheme: dark;
    --background: oklch(0.215 0 0);
    --foreground: oklch(0.95 0 0);
    --muted: oklch(0.28 0 0);
    --muted-foreground: oklch(0.74 0 0);
    --accent: oklch(0.3 0 0);
    --accent-foreground: oklch(0.97 0 0);
    --border: oklch(1 0 0 / 18%);
    --input: oklch(1 0 0 / 16%);
    --ring: oklch(0.62 0 0);
    --primary: oklch(0.93 0 0);
    --primary-foreground: oklch(0.215 0 0);
    --destructive: oklch(0.72 0.17 22);
  }
  :global(.dark) .question-card-inverted {
    color-scheme: light;
    --background: oklch(0.985 0 0);
    --foreground: oklch(0.235 0 0);
    --muted: oklch(0.945 0 0);
    --muted-foreground: oklch(0.47 0 0);
    --accent: oklch(0.945 0 0);
    --accent-foreground: oklch(0.205 0 0);
    --border: oklch(0 0 0 / 15%);
    --input: oklch(0 0 0 / 12%);
    --ring: oklch(0.6 0 0);
    --primary: oklch(0.235 0 0);
    --primary-foreground: oklch(0.985 0 0);
    --destructive: oklch(0.55 0.22 27.325);
  }
</style>
