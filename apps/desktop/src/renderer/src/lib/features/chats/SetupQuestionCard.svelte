<script lang="ts">
  import type { Message } from '@kepcup/shared';
  import { Check } from '@lucide/svelte';
  import { t, listSeparator } from '$lib/i18n';
  import { Input } from '$lib/components/ui/input';
  import { Button } from '$lib/components/ui/button';
  import { getChatSession } from './chat-session-context';
  import { answerSetupInterview } from './interview-routing';
  import { toast } from 'svelte-sonner';

  const session = getChatSession();

  /**
   * 初始化访谈的问题卡片（参考 Grok）：问题文本 + 预置候选答案行 + 常驻的
   * 自定义回答输入框。点选候选或提交自定义回答后，卡片收起为「问题 + 单条
   * 已答行（✓）」，回答不再以用户消息气泡出现（走 bots.interview.answer，
   * 落一条 setupAnswer 标记消息，MessageList 不渲染）。
   * 卡片与 bot 气泡同形（MessageList 视其参与 bot 侧连排）：圆角取单行
   * 高度一半（py-3 + 行高 20px → 22px），merge 标记相邻 bot 侧条目时把
   * 左侧角缩到 1/3。
   */
  let {
    message,
    merge = { above: false, below: false },
  }: { message: Message; merge?: { above: boolean; below: boolean } } = $props();

  const question = $derived(
    message.kind === 'system_event' && 'text' in message.content ? message.content.text : '',
  );
  const options = $derived(
    message.kind === 'system_event' && 'options' in message.content
      ? (message.content.options ?? [])
      : [],
  );
  /** 多选卡（questionMode = 'multi'）：勾选多项 + 自定义输入也成一条，提交合并成一句。 */
  const multi = $derived(
    message.kind === 'system_event' &&
      'questionMode' in message.content &&
      message.content.questionMode === 'multi',
  );

  // 已答判定：访谈一问一答，本条之后的第一条用户文本消息即本次回答
  //（setupAnswer 标记消息 / 用户在输入框自由输入的普通消息都算）。
  const answeredText = $derived.by(() => {
    for (const m of session.view?.messages ?? []) {
      if (m.seq <= message.seq || m.senderType !== 'user' || m.kind !== 'text') continue;
      if (m.status === 'recalled') continue;
      return 'text' in m.content ? m.content.text : '';
    }
    return null;
  });
  const interactive = $derived(
    answeredText === null && session.view?.conversation.bot?.setupState === 'interviewing',
  );

  let customText = $state('');
  let picked = $state<string[]>([]);
  let submitting = $state(false);

  async function submit(text: string): Promise<void> {
    const answer = text.trim();
    const conversationId = session.view?.conversation.id;
    if (answer.length === 0 || submitting || !interactive || conversationId === undefined) return;
    submitting = true;
    try {
      // 按会话来源路由（member-bots B4）：local 经 connections.get('local') 即
      // core 单例，本机行为不变；团队来源走该来源连接（服务端 owner 判定）。
      await answerSetupInterview(session.source, conversationId, answer);
    } catch (error) {
      toast.error(t('chats.setupAnswerFailed'), {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      submitting = false;
    }
  }

  function toggle(option: string): void {
    picked = picked.includes(option) ? picked.filter((o) => o !== option) : [...picked, option];
  }

  /** 多选：自定义输入也加为一条选中的条目（与候选一样可勾选 / 取消）。 */
  function addCustom(): void {
    const value = customText.trim();
    if (value === '' || submitting || !interactive) return;
    if (!picked.includes(value)) picked = [...picked, value];
    customText = '';
  }

  function submitCustom(): void {
    if (multi) {
      addCustom();
      return;
    }
    void submit(customText);
  }

  function submitMulti(): Promise<void> {
    const ordered = [
      ...options.filter((o) => picked.includes(o)),
      ...picked.filter((o) => !options.includes(o)),
    ];
    return submit(ordered.join(listSeparator()));
  }
</script>

<div
  class="chat-flow-width flex w-full flex-col gap-2 rounded-[22px] bg-muted px-4 py-3
    {merge.above ? 'rounded-tl-[7px]' : ''} {merge.below ? 'rounded-bl-[7px]' : ''}"
  data-testid="setup-question-card"
  data-answered={answeredText === null ? 'false' : 'true'}
>
  <!-- 访谈提问是 Bot 文案，可能内嵌长 token：放不下时横向滚动，不撑破气泡 -->
  <div class="overflow-x-auto text-sm font-medium" data-testid="setup-question-text">
    {question}
  </div>
  {#if answeredText !== null}
    <!-- 已答态：答案列表与输入框收起，只留最终回答这一条 -->
    <div
      class="flex items-center justify-between gap-2 rounded-lg border border-primary/20 bg-background px-3 py-2 text-sm"
      data-testid="setup-answer"
    >
      <span class="min-w-0 wrap-anywhere whitespace-normal">{answeredText}</span>
      <Check class="size-4 shrink-0 text-primary" aria-hidden="true" />
    </div>
  {:else if multi}
    <div class="flex flex-col gap-1.5" data-testid="setup-question-multi">
      {#each options as option, index (option)}
        <label
          class="flex cursor-pointer items-start gap-2 rounded-lg border bg-background px-3 py-2 text-sm hover:bg-accent"
        >
          <input
            class="mt-1"
            type="checkbox"
            checked={picked.includes(option)}
            disabled={submitting}
            onchange={() => toggle(option)}
            data-testid={`setup-question-check-${index}`}
          />
          <span class="min-w-0 wrap-anywhere whitespace-normal">{option}</span>
        </label>
      {/each}
      {#each picked.filter((o) => !options.includes(o)) as custom (custom)}
        <label
          class="flex cursor-pointer items-start gap-2 rounded-lg border border-dashed bg-background px-3 py-2 text-sm hover:bg-accent"
          data-testid="setup-question-custom-entry"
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
            >{t('chats.setupCustomTag')}</span
          >
        </label>
      {/each}
    </div>
    <div class="flex items-center gap-2">
      <Input
        bind:value={customText}
        placeholder={t('chats.setupCustomPlaceholder')}
        disabled={submitting}
        class="h-9 bg-background"
        data-testid="setup-custom-input"
        onkeydown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            addCustom();
          }
        }}
      />
      <Button
        variant="ghost"
        size="icon"
        class="size-9 shrink-0"
        disabled={submitting || customText.trim().length === 0}
        onclick={addCustom}
        aria-label={t('chats.setupCustomAdd')}
        data-testid="setup-custom-add"
      >
        <Check class="size-4" aria-hidden="true" />
      </Button>
    </div>
    <Button
      class="h-9 shrink-0"
      disabled={submitting || picked.length === 0}
      onclick={() => void submitMulti()}
      data-testid="setup-question-submit">{t('chats.setupMultiSubmit')}</Button
    >
  {:else}
    <div class="flex flex-col gap-1.5">
      {#each options as option, index (option)}
        <button
          type="button"
          class="flex items-center rounded-lg border bg-background px-3 py-2 text-left text-sm transition-colors hover:border-primary/40 hover:bg-accent"
          disabled={submitting}
          onclick={() => void submit(option)}
          data-testid={`setup-option-${index}`}
        >
          <span class="min-w-0 wrap-anywhere whitespace-normal">{option}</span>
        </button>
      {/each}
    </div>
    <div class="flex items-center gap-2">
      <Input
        bind:value={customText}
        placeholder={t('chats.setupCustomPlaceholder')}
        disabled={submitting}
        class="h-9 bg-background"
        data-testid="setup-custom-input"
        onkeydown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            submitCustom();
          }
        }}
      />
      <Button
        variant="ghost"
        size="icon"
        class="size-9 shrink-0"
        disabled={submitting || customText.trim().length === 0}
        onclick={submitCustom}
        aria-label={t('chats.setupCustomSubmit')}
        data-testid="setup-custom-submit"
      >
        <Check class="size-4" aria-hidden="true" />
      </Button>
    </div>
  {/if}
</div>
