<script lang="ts">
  import { X } from '@lucide/svelte';
  import type { StreamdownControlsConfig } from 'streamdown-svelte';
  import { t } from '$lib/i18n';
  import { chat } from '$lib/stores/chat.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { ESCAPE_PRIORITY, registerEscapeLayer } from '$lib/features/shell/escape-layers';
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import Markdown from './Markdown.svelte';
  import { lazyMarkdown } from './markdown-lazy.svelte';
  import { tableViewer, tableViewerRequestStale } from './table-viewer.svelte';
  import { setMentionTargets } from './mention-targets-context';
  import {
    buildLocalPathMentionTargets,
    buildMentionTargets,
    type MentionTarget,
  } from './composer-text';

  /**
   * 表格全屏查看浮层：像消息全屏查看 / 报告阅读 / 任务详情一样，是宿主 pane 内的
   * 覆盖层（ChatsArea 对话区 / CardChat 对话列），只覆盖对话 pane，左栏与右栏保持
   * 可见可操作。正文是表格原始 markdown，走与消息气泡同一条 Markdown 管线重新渲染
   * （行内格式与外链确认保留）；控件关掉全屏按钮，复制菜单保留，避免浮层里再套浮层。
   */
  const TABLE_VIEWER_CONTROLS: StreamdownControlsConfig = {
    table: { download: false, fullscreen: false },
  };

  const current = $derived(tableViewer.current);
  // 用户消息表格里的 @ 提及注册表：与 MessageBody / MessageViewer 同口径（全部 Bot /
  // 项目组 / 团队成员 + 来源消息的本地路径提及），供 MentionLink 还原胶囊。
  const mentionTargets = $derived.by((): MentionTarget[] => {
    const document = current;
    if (document === null || !document.userMessage) return [];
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
  // 窄屏时本浮层在会话详情层内占满整窗，mac 红绿灯叠在 header 左上角，
  // 关闭按钮要右移让位（与消息全屏查看 / 报告阅读同口径）。
  const isMac = IS_MAC_DESKTOP;

  let closeButton = $state<HTMLButtonElement | null>(null);

  $effect(() => {
    if (tableViewer.open) lazyMarkdown.start();
  });

  // 切换会话时该表格属于旧对话：直接关闭，语义与消息全屏查看一致（按打开时
  // 所属会话判断）。
  $effect(() => {
    if (tableViewerRequestStale(tableViewer.current)) tableViewer.close();
  });

  // 打开时把焦点移到关闭按钮，关闭时还给原来的元素。
  $effect(() => {
    if (!tableViewer.open) return;
    const previous = document.activeElement as HTMLElement | null;
    queueMicrotask(() => closeButton?.focus());
    return () => previous?.focus?.();
  });

  $effect(() => {
    if (!tableViewer.open) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.overlay,
      onEscape: () => tableViewer.close(),
    });
  });

  function close(event?: MouseEvent): void {
    event?.stopPropagation();
    tableViewer.close();
  }
</script>

{#if current !== null}
  <div
    class="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background"
    role="dialog"
    aria-label={t('table.title')}
    data-testid="table-viewer"
  >
    <!-- 顶部即工具栏高度：header 自身是拖拽区，空白处拖窗口；文本与按钮挂
         app-no-drag 不被拖拽占用（与消息全屏查看 / 报告阅读同口径）。 -->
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
        data-testid="table-viewer-close"
      >
        <X class="size-5" aria-hidden="true" />
      </button>
      <div class="app-no-drag min-w-0 px-24 text-center">
        <div class="truncate text-sm font-medium" data-testid="table-viewer-title">
          {t('table.title')}
        </div>
        <div class="truncate text-[11px] text-muted-foreground">{t('table.subtitle')}</div>
      </div>
    </header>

    <div class="relative min-h-0 flex-1 overflow-hidden">
      <div class="h-full overflow-auto" data-testid="table-viewer-content">
        <div class="mx-auto w-full max-w-6xl {narrowLayout.narrow ? 'px-4 py-6' : 'px-8 py-8'}">
          <div class="streamdown-wrap text-sm">
            <Markdown
              content={current.markdown}
              fallback={current.markdown}
              controls={TABLE_VIEWER_CONTROLS}
              userMessage={current.userMessage}
              session={current.session}
              mentions={current.mentions}
            />
          </div>
        </div>
      </div>
    </div>
  </div>
{/if}
