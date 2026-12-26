<script lang="ts">
  import { X } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { chat } from '$lib/stores/chat.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { ESCAPE_PRIORITY, registerEscapeLayer } from '$lib/features/shell/escape-layers';
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import Markdown from './Markdown.svelte';
  import { lazyMarkdown } from './markdown-lazy.svelte';
  import {
    messageViewer,
    messageViewerMarkdown,
    messageViewerRequestStale,
  } from './message-viewer.svelte';
  import { setMentionTargets } from './mention-targets-context';
  import {
    buildLocalPathMentionTargets,
    buildMentionTargets,
    type MentionTarget,
  } from './composer-text';

  /**
   * 消息全屏查看浮层：像任务详情等会话内二级页一样，是宿主 pane 内的覆盖层
   * （ChatsArea 对话区 / CardChat 对话列），只覆盖消息列表区域，右栏保持可见。
   * 正文走与消息气泡同一条 Markdown 管线（含用户消息的 @ 提及胶囊），宽页面
   * 下表格等富内容不再被气泡宽度挤压。状态挂在全局 store，宿主按 scope 只
   * 渲染属于自己的一条；会话归属守卫跟随打开它的消息行所属会话。
   */
  const current = $derived(messageViewer.current);
  // 窄屏时本浮层在会话详情层内占满整窗，mac 红绿灯叠在 header 左上角，
  // 关闭按钮要右移让位（与任务详情返回键同口径）。
  const isMac = IS_MAC_DESKTOP;

  // 用户消息的 @ 提及注册表：与 MessageBody 同口径（全部 Bot / 项目组 / 团队成员
  // + 本条消息的本地路径提及），供 MentionLink 还原胶囊。
  const mentionTargets = $derived.by((): MentionTarget[] => {
    const document = current;
    if (document === null || document.role !== 'user') return [];
    return [
      ...buildMentionTargets({
        memberBots: [],
        allBots: contacts.bots,
        projects: chat.conversations
          .filter((conversation) => conversation.type === 'project')
          .map((conversation) => ({ id: conversation.id, title: conversation.title })),
        members: contacts.members,
      }),
      ...buildLocalPathMentionTargets(document.mentions),
    ];
  });
  setMentionTargets(() => mentionTargets);

  const userMarkdown = $derived(
    current !== null && current.role === 'user'
      ? messageViewerMarkdown(current, mentionTargets)
      : '',
  );

  let closeButton = $state<HTMLButtonElement | null>(null);

  $effect(() => {
    if (messageViewer.open) lazyMarkdown.start();
  });

  // 切换会话时该消息属于旧对话：直接关闭，语义与 FileViewer 一致（按打开时
  // 所属会话判断，而不是 App 根取不到的 chat.main）。
  $effect(() => {
    if (messageViewerRequestStale(messageViewer.current)) messageViewer.close();
  });

  // 打开时把焦点移到关闭按钮，关闭时还给原来的元素。
  $effect(() => {
    if (!messageViewer.open) return;
    const previous = document.activeElement as HTMLElement | null;
    queueMicrotask(() => closeButton?.focus());
    return () => previous?.focus?.();
  });

  $effect(() => {
    if (!messageViewer.open) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.overlay,
      onEscape: () => messageViewer.close(),
    });
  });

  function close(event?: MouseEvent): void {
    event?.stopPropagation();
    messageViewer.close();
  }
</script>

{#if current !== null}
  <div
    class="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background"
    role="dialog"
    aria-label={current.title}
    data-testid="message-viewer"
    data-role={current.role}
  >
    <!-- 顶部即工具栏高度：header 自身是拖拽区，空白处拖窗口；文本与按钮挂
         app-no-drag 不被拖拽占用（与任务详情 / FileViewer 同口径）。 -->
    <header
      class="app-drag relative flex h-14 shrink-0 items-center justify-center border-b bg-background px-20"
    >
      <button
        bind:this={closeButton}
        type="button"
        class="app-no-drag absolute top-1/2 flex size-9 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-none transition-colors hover:text-foreground
          {narrowLayout.narrow && isMac ? 'left-20' : 'left-4'}"
        onclick={close}
        aria-label={t('files.close')}
        title={t('files.close')}
        data-testid="message-viewer-close"
      >
        <X class="size-5" aria-hidden="true" />
      </button>
      <div class="app-no-drag min-w-0 px-24 text-center">
        <div class="truncate text-sm font-medium" data-testid="message-viewer-title">
          {current.title}
        </div>
        <div class="truncate text-[11px] text-muted-foreground">
          {t('messages.fullscreen.subtitle')}
        </div>
      </div>
    </header>

    <div class="relative min-h-0 flex-1 overflow-hidden">
      <div class="h-full overflow-auto" data-testid="message-viewer-content">
        <div class="mx-auto max-w-4xl px-8 py-8">
          <div class="streamdown-wrap text-sm">
            {#if current.role === 'user'}
              <Markdown
                content={userMarkdown}
                fallback={current.content}
                userMessage
                tableFullscreen="pane"
                session={current.session}
                mentions={current.mentions}
              />
            {:else}
              <Markdown
                content={current.content}
                tableFullscreen="pane"
                session={current.session}
              />
            {/if}
          </div>
        </div>
      </div>
    </div>
  </div>
{/if}
