<script lang="ts">
  import type { Component } from 'svelte';
  import { Copy, Expand, MoreHorizontal, Pin, Reply, type LucideIcon } from '@lucide/svelte';
  import * as Tooltip from '$lib/components/ui/tooltip/index.js';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
  import { toast } from 'svelte-sonner';
  import type { Message } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { getChatSession } from '$lib/features/chats/chat-session-context';
  import { getMessageViewerHost } from '$lib/features/chats/message-viewer-scope';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { NATIVE_SHELL } from '$lib/features/web-shell/shell';
  import { stickies } from '$lib/features/chats/stickies.svelte';
  import { reportViewer, type OpenReportDocument } from './report-viewer.svelte';
  import {
    buildReportCardModel,
    clampReportCardMenuPosition,
    runReportCardAction,
    type ReportCardActionContext,
    type ReportCardActionId,
    type ReportCardMenuPosition,
  } from './report-card-actions';

  /**
   * report 报告卡行的操作入口：
   * - 宽屏：与 ChatMessageRow 消息行同款 hover 工具栏（常驻 invisible 占位、
   *   group-hover / focus-within / 弹层打开时显示；垂直方向按报告卡行居中，消息行
   *   则是按气泡量高偏移）。复制（报告全文）、更多 → 引用 / 全屏查看 / 固定整条消息。
   * - 窄屏 / 原生壳（compact）：不渲染 hover 工具栏，改渲染一个轻量「更多」按钮，
   *   点击展开与右键相同的操作菜单（右键菜单在任意形态都可用，由行的
   *   oncontextmenu 打开，menuPos 经 bind 传入）。
   * - 引用走 session.startReply（与普通消息同一引用数据结构与发送链路）。
   * - 表情回应 / 隐藏 / 撤回按消息类型只适用于 Bot 消息，报告卡不提供。
   */
  let {
    message,
    alignEnd = false,
    menuPos = $bindable(null),
  }: {
    message: Message;
    /**
     * 行内右对齐（bot_direct 配对会话的 fromBotId 侧卡片）：按钮组与卡片同在
     * 镜像行（flex-row-reverse）里，外边距与顺序按右对齐镜像（mr-1，与消息行
     * 用户侧同一口径）。
     */
    alignEnd?: boolean;
    menuPos?: ReportCardMenuPosition | null;
  } = $props();

  const session = getChatSession();
  const viewerHost = getMessageViewerHost();
  const compact = $derived(narrowLayout.narrow || NATIVE_SHELL);
  const exchange = $derived(session.view?.conversation.type === 'bot_direct');
  const model = $derived(
    buildReportCardModel({
      message,
      exchange,
      labels: { untitled: t('present.untitled'), conclusion: t('present.report.conclusion') },
    }),
  );
  const actions = $derived(model.actions);
  const hasAnyAction = $derived(actions.quote || actions.copy || actions.fullscreen || actions.pin);

  function actionContext(): ReportCardActionContext {
    return {
      message,
      model,
      viewerConversationId: message.conversationId,
      pinConversationId: session.view?.conversation.id ?? null,
      session,
      host: viewerHost,
      untitled: t('present.untitled'),
      runtime: {
        startReply: (target) => session.startReply(target),
        writeClipboard: (text) => navigator.clipboard.writeText(text),
        pin: (text, conversationId) => stickies.pin(text, conversationId, 'conversation'),
        showReport: (document: OpenReportDocument) => reportViewer.show(document),
        onCopied: () => toast.success(t('messages.copied')),
        onCopyFailed: () => toast.error(t('messages.copyFailed')),
      },
    };
  }

  async function runAction(action: ReportCardActionId): Promise<void> {
    await runReportCardAction(action, actionContext());
  }

  /** 紧凑形态「更多」按钮：按按钮位置展开与右键相同的菜单。 */
  function openMenuFromControl(event: MouseEvent): void {
    event.preventDefault();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    menuPos = clampReportCardMenuPosition(
      rect.left,
      rect.bottom,
      window.innerWidth,
      window.innerHeight,
    );
  }
</script>

{#snippet menuRow(icon: LucideIcon, label: string, onclick: () => void, testid: string)}
  {@const Icon = icon as unknown as Component<{ class?: string }>}
  <button
    type="button"
    class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent"
    {onclick}
    data-testid={testid}
  >
    <Icon class="size-3.5" />
    {label}
  </button>
{/snippet}

{#if actions.visible && hasAnyAction && !compact}
  <div
    class="invisible relative {alignEnd
      ? 'mr-1 flex-row-reverse'
      : 'ml-1'} flex shrink-0 items-center gap-0.5 self-center group-focus-within:visible group-hover:visible group-has-[[data-state=open]]:visible"
    data-testid="message-actions"
  >
    {#if actions.copy}
      <Tooltip.Root>
        <Tooltip.Trigger
          class="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onclick={() => void runAction('copy')}
          aria-label={t('messages.copy')}
          data-testid="message-copy"
        >
          <Copy class="size-3.5" aria-hidden="true" />
        </Tooltip.Trigger>
        <Tooltip.Content>{t('messages.copy')}</Tooltip.Content>
      </Tooltip.Root>
    {/if}
    {#if actions.quote || actions.fullscreen || actions.pin}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger
          class="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          aria-label={t('messages.more')}
          title={t('messages.more')}
          data-testid="message-more"
        >
          <MoreHorizontal class="size-3.5" aria-hidden="true" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="start" class="w-44" data-testid="message-more-menu">
          {#if actions.quote}
            <DropdownMenu.Item
              onSelect={() => void runAction('quote')}
              data-testid="more-message-quote"
            >
              <Reply class="size-3.5" aria-hidden="true" />
              {t('messages.quote')}
            </DropdownMenu.Item>
          {/if}
          {#if actions.fullscreen}
            <DropdownMenu.Item
              onSelect={() => void runAction('fullscreen')}
              data-testid="more-message-fullscreen"
            >
              <Expand class="size-3.5" aria-hidden="true" />
              {t('messages.viewFullscreen')}
            </DropdownMenu.Item>
          {/if}
          {#if actions.pin}
            <DropdownMenu.Item
              onSelect={() => void runAction('pin')}
              data-testid="more-message-pin"
            >
              <Pin class="size-3.5" aria-hidden="true" />
              {t('messages.pinMessage')}
            </DropdownMenu.Item>
          {/if}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    {/if}
  </div>
{:else if actions.visible && hasAnyAction && compact}
  <button
    type="button"
    class="{alignEnd
      ? 'mr-1'
      : 'ml-1'} size-7 shrink-0 self-center rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
    aria-label={t('messages.more')}
    aria-haspopup="menu"
    data-testid="message-more"
    onclick={openMenuFromControl}
  >
    <MoreHorizontal class="size-3.5" aria-hidden="true" />
  </button>
{/if}

{#if menuPos !== null}
  <!-- 右键 / 紧凑「更多」共用的操作菜单：动作列表与宽屏工具栏同一份可用性判定。 -->
  <button
    type="button"
    class="fixed inset-0 z-40 cursor-default"
    aria-label={t('common.close')}
    data-testid="message-context-backdrop"
    onclick={() => (menuPos = null)}
    oncontextmenu={(event) => {
      event.preventDefault();
      menuPos = null;
    }}
  ></button>
  <div
    class="fixed z-50 w-40 rounded-xl border bg-popover p-1 shadow-xl"
    style="left: {menuPos.x}px; top: {menuPos.y}px;"
    data-testid="message-context-menu"
  >
    {#if actions.quote}
      {@render menuRow(
        Reply,
        t('messages.quote'),
        () => {
          menuPos = null;
          void runAction('quote');
        },
        'context-message-quote',
      )}
    {/if}
    {#if actions.copy}
      {@render menuRow(
        Copy,
        t('messages.copy'),
        () => {
          menuPos = null;
          void runAction('copy');
        },
        'context-message-copy',
      )}
    {/if}
    {#if actions.fullscreen}
      {@render menuRow(
        Expand,
        t('messages.viewFullscreen'),
        () => {
          menuPos = null;
          void runAction('fullscreen');
        },
        'context-message-fullscreen',
      )}
    {/if}
    {#if actions.pin}
      {@render menuRow(
        Pin,
        t('messages.pinMessage'),
        () => {
          menuPos = null;
          void runAction('pin');
        },
        'context-message-pin',
      )}
    {/if}
  </div>
{/if}
