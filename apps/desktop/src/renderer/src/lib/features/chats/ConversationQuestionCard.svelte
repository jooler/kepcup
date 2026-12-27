<script lang="ts">
  import {
    checkAskUserAnswer,
    type AskUserField,
    type AskUserMode,
    type AskUserValues,
    type Message,
  } from '@kepcup/shared';
  import { Check, MessageCircleQuestion } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t, errorText } from '$lib/i18n';
  import { chat } from '$lib/stores/chat.svelte';
  import { getChatSession } from './chat-session-context';
  import { answerConversationQuestion } from './question-routing';
  import QuestionMarkdown from './QuestionMarkdown.svelte';

  /**
   * 对话提问卡（`ask_user` 的对话轮形态，event = conversation_question）：Bot
   * 需要用户拍板或收集结构化信息时发出。与初始化访谈的 SetupQuestionCard
   * 同一形态——它是**消息列表里的一条 Bot 侧消息条目**，不是弹层 / 模态框。
   * 点选 / 提交后卡片写回 `answer`，用户回答不渲染气泡（questionAnswer 标记），
   * 由卡片自己的已答行展示；回答同时唤醒发问的 Bot，下一轮继续。
   *
   * 用户忽略卡片直接在输入框里发消息时，卡片按「该卡之后的第一条用户文本」
   * 视为已答并收起（与初始化访谈卡同口径），避免一张过期卡片长期可点。
   */
  let {
    message,
    merge = { above: false, below: false },
  }: { message: Message; merge?: { above: boolean; below: boolean } } = $props();

  const session = getChatSession();
  const content = $derived(
    message.kind === 'system_event'
      ? (message.content as {
          text?: string;
          options?: string[];
          answer?: string;
          questionMode?: AskUserMode;
          questionFields?: AskUserField[];
          questionBotId?: string;
        })
      : {},
  );
  const mode = $derived<AskUserMode>(content.questionMode ?? 'single');
  const fields = $derived(content.questionFields ?? []);
  const questionBotId = $derived(
    typeof content.questionBotId === 'string' ? content.questionBotId : (message.senderBotId ?? ''),
  );
  const ownerName = $derived.by(() => {
    if (questionBotId.length === 0) return '';
    // 当前 session 自己的 Bot / 成员优先（团队 / 看板卡片对话里 chat.main 不是
    // 当前会话，本地 contacts 可能不认识团队 Bot）。
    const direct = session.view?.conversation.bot;
    if (direct !== null && direct !== undefined && direct.id === questionBotId) return direct.name;
    const member = session.view?.members.find((entry) => entry.bot.id === questionBotId);
    if (member !== undefined) return member.bot.name;
    const known = chat.botName(questionBotId);
    return known === questionBotId ? '' : known;
  });
  const answer = $derived(typeof content.answer === 'string' ? content.answer : null);
  /**
   * 已答行：core 写回的 answer 优先；兼容只带 replyTo 关联的旧回答消息。
   * **不能**把「卡片之后任意用户文本」当回答——项目组里其他人发一句话就会
   * 误关卡片，多张并发卡也会互相误关。自由文本回答由 core 自动关联并写回。
   */
  const answeredText = $derived.by(() => {
    if (answer !== null) return answer;
    for (const entry of session.view?.messages ?? []) {
      if (entry.seq <= message.seq || entry.senderType !== 'user' || entry.kind !== 'text')
        continue;
      if (entry.status === 'recalled' || entry.replyTo !== message.id) continue;
      return 'text' in entry.content ? entry.content.text : '';
    }
    return null;
  });
  const readOnly = $derived(session.view?.conversation.readOnly === true);
  /**
   * 提问的 Bot 已被删除 / 停用时，会话成员与 direct bot 都查不到它。此时卡片
   * 收起为失效提示，避免用户反复点击一个必然 NOT_FOUND 的旧卡。
   */
  const botMissing = $derived(
    questionBotId.length > 0 &&
      session.view !== null &&
      (session.view.conversation.type === 'direct' ||
        session.view.conversation.bot !== null ||
        session.view.members.length > 0) &&
      ownerName.length === 0,
  );
  const interactive = $derived(answeredText === null && !readOnly && !botMissing);

  let picked = $state<string[]>([]);
  let customText = $state<string>('');
  let formValues = $state<Record<string, string>>({});
  let formError = $state<string | null>(null);
  let submitting = $state(false);

  async function submit(text: string, values?: AskUserValues): Promise<void> {
    const trimmed = text.trim();
    if (trimmed.length === 0 || submitting || !interactive) return;
    submitting = true;
    formError = null;
    try {
      await answerConversationQuestion(session.source, message.id, trimmed, values);
    } catch (error) {
      toast.error(
        errorText((error as { code?: string } | undefined)?.code, t('chats.questionAnswerFailed')),
      );
    } finally {
      submitting = false;
    }
  }

  async function submitStructured(): Promise<void> {
    if (submitting || !interactive) return;
    const values = mode === 'multi' ? picked : formValues;
    const checked = checkAskUserAnswer({ mode, options: content.options ?? [], fields }, values);
    if (!checked.ok) {
      formError = checked.message;
      return;
    }
    formError = null;
    submitting = true;
    try {
      await answerConversationQuestion(session.source, message.id, checked.display, values);
    } catch (error) {
      toast.error(
        errorText((error as { code?: string } | undefined)?.code, t('chats.questionAnswerFailed')),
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
    if (submitting || !interactive) return;
    const value = customText.trim();
    if (value === '') return;
    if (!picked.includes(value)) picked = [...picked, value];
    customText = '';
  }
</script>

<div
  class="question-card-inverted chat-flow-width flex w-full flex-col gap-2 rounded-[22px] bg-background px-4 py-3 text-sm text-foreground
    {merge.above ? 'rounded-tl-[7px]' : ''} {merge.below ? 'rounded-bl-[7px]' : ''}"
  data-testid="conversation-question-card"
  data-answered={answeredText === null ? 'false' : 'true'}
>
  <div class="flex items-center gap-2 text-xs text-muted-foreground">
    <MessageCircleQuestion
      class="size-3.5 shrink-0 text-sky-400 dark:text-sky-700"
      aria-hidden="true"
    />
    <span class="min-w-0 truncate"
      >{ownerName.length > 0
        ? t('chats.questionFromBot', { name: ownerName })
        : t('chats.questionFromUnknown')}</span
    >
  </div>
  <!-- 提问是 Bot 文案：按 markdown 渲染（行内代码 / 代码块 / 加粗 / 列表），
       长内容由容器横向滚动；选项与已答行仍是纯文本。 -->
  <div class="font-medium" data-testid="conversation-question-text" data-question-markdown>
    <QuestionMarkdown content={content.text ?? ''} />
  </div>
  {#if answeredText !== null}
    <div
      class="flex items-center justify-between gap-2 rounded-lg border border-primary/20 bg-background px-3 py-2"
      data-testid="conversation-question-answer"
    >
      <span class="min-w-0 wrap-anywhere whitespace-normal">{answeredText}</span>
      <Check class="size-4 shrink-0 text-primary" aria-hidden="true" />
    </div>
  {:else if readOnly || botMissing}
    <p class="text-xs text-muted-foreground" data-testid="conversation-question-expired">
      {t('chats.questionExpired')}
    </p>
  {:else if mode === 'multi'}
    <div class="flex flex-col gap-1.5" data-testid="conversation-question-multi">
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
            data-testid={`conversation-question-check-${index}`}
          />
          <span class="min-w-0 wrap-anywhere whitespace-normal">{option}</span>
        </label>
      {/each}
      {#each picked.filter((o) => !(content.options ?? []).includes(o)) as custom (custom)}
        <label
          class="flex cursor-pointer items-start gap-2 rounded-lg border border-dashed bg-background px-3 py-2 hover:bg-accent"
          data-testid="conversation-question-custom-entry"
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
          data-testid="conversation-question-custom-input"
        />
        <button
          type="button"
          class="shrink-0 rounded-md border px-2 py-1 text-xs hover:bg-accent disabled:opacity-60"
          disabled={submitting || customText.trim() === ''}
          onclick={addCustom}
          data-testid="conversation-question-custom-add">{t('task.questionCustomAdd')}</button
        >
      </div>
    </div>
    {#if formError !== null}<p class="text-xs text-destructive" role="alert">{formError}</p>{/if}
    <button
      type="button"
      class="self-end rounded-md bg-primary px-3 py-1 text-xs text-primary-foreground disabled:opacity-60"
      disabled={submitting || picked.length === 0}
      onclick={() => void submitStructured()}
      data-testid="conversation-question-submit">{t('task.questionSubmit')}</button
    >
  {:else if mode === 'form'}
    <form
      class="flex flex-col gap-2"
      onsubmit={(event) => {
        event.preventDefault();
        void submitStructured();
      }}
      data-testid="conversation-question-form"
    >
      {#each fields as field (field.name)}
        <label class="flex flex-col gap-1 text-xs">
          <span>{field.label}{field.required ? ' *' : ''}</span>
          {#if field.type === 'select'}
            <select
              class="h-8 rounded-md border bg-background px-2 text-sm"
              bind:value={formValues[field.name]}
              disabled={submitting}
              data-testid={`conversation-question-field-${field.name}`}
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
              data-testid={`conversation-question-field-${field.name}`}
            />
          {/if}
        </label>
      {/each}
      {#if formError !== null}<p class="text-xs text-destructive" role="alert">{formError}</p>{/if}
      <button
        type="submit"
        class="self-end rounded-md bg-primary px-3 py-1 text-xs text-primary-foreground disabled:opacity-60"
        disabled={submitting}
        data-testid="conversation-question-submit">{t('task.questionSubmit')}</button
      >
    </form>
  {:else}
    <div class="flex flex-col gap-1.5">
      {#each content.options ?? [] as option, index (option)}
        <button
          type="button"
          class="flex items-center rounded-lg border bg-background px-3 py-2 text-left transition-colors hover:border-primary/40 hover:bg-accent disabled:opacity-60"
          disabled={submitting}
          onclick={() => void submit(option)}
          data-testid={`conversation-question-option-${index}`}
        >
          <span class="min-w-0 wrap-anywhere whitespace-normal">{option}</span>
        </button>
      {/each}
    </div>
    <div class="flex items-center gap-2">
      <input
        class="h-8 min-w-0 flex-1 rounded-md border bg-background px-2 text-sm"
        placeholder={t('task.questionCustomPlaceholder')}
        bind:value={customText}
        disabled={submitting}
        onkeydown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void submit(customText);
          }
        }}
        data-testid="conversation-question-custom-input"
      />
      <button
        type="button"
        class="shrink-0 rounded-md border px-2 py-1 text-xs hover:bg-accent disabled:opacity-60"
        disabled={submitting || customText.trim() === ''}
        onclick={() => void submit(customText)}
        data-testid="conversation-question-custom-submit">{t('task.questionSubmit')}</button
      >
    </div>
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
