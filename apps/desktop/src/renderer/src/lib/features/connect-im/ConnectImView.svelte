<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import type { PaneAPI } from 'paneforge';
  import * as Resizable from '$lib/components/ui/resizable';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { shell } from '$lib/stores/shell.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { sidebarLayout } from '$lib/features/sidebar/sidebar-layout.svelte';
  import {
    loadRightPanelSize,
    PANEL_DRAWER_WIDTH,
    resolveWidthStorage,
    saveRightPanelSize,
    WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT,
    wideRightPanelDefaultResizePercent,
  } from '$lib/features/sidebar/sidebar-layout';
  import { motionMs, MOTION } from '$lib/motion';
  import {
    blurEditableTarget,
    ESCAPE_PRIORITY,
    registerEscapeLayer,
  } from '$lib/features/shell/escape-layers';
  import { connectIm } from './connect-im.svelte';
  import ConnectChatWindow from './ConnectChatWindow.svelte';
  import ConnectRightPanel from './ConnectRightPanel.svelte';

  onMount(() => {
    connectIm.setViewActive(true);
    void connectIm.init();
    // 重新进入聊天页（之前已选过会话、且这次没有新的待打开目标）时刷新并上报已读。
    if (shell.connectImConversationId === null) void connectIm.resumeViewing();
  });

  // Connect 状态是应用级常驻的（左栏混排也读它），离开聊天页不销毁。
  // 左栏点击某条 Connect 会话时经 shell.connectImConversationId 传一次性目标，
  // 状态就绪后消费并选中该会话。
  let openingTarget = $state(false);
  let unmounted = false;
  onDestroy(() => {
    unmounted = true;
    // 离开 Connect 聊天页：之后收到的消息不再自动标已读，保留左栏未读红点。
    connectIm.setViewActive(false);
  });
  $effect(() => {
    const status = connectIm.status;
    const target = shell.connectImConversationId;
    if (status !== 'ready' || target === null || openingTarget) return;
    openingTarget = true;
    const id = shell.takeConnectImConversation();
    if (id === null) {
      openingTarget = false;
      return;
    }
    void connectIm
      .selectConversation(id)
      .catch(() => undefined)
      .finally(() => {
        // 组件已卸载后不再写响应式状态（重新挂载会是新实例，openingTarget 重新初始化为 false）。
        if (!unmounted) openingTarget = false;
      });
  });

  /**
   * 右栏（真人资料 / 个人资料）布局：与 ChatsArea 的右栏同一套（宽屏并排 PaneGroup /
   * 中窄覆盖抽屉 / 同一个开合状态 shell.rightPanelCollapsed 与持久化宽度）。
   * 只有 1:1 与自我会话有右栏内容（群聊 / 官方 / 无会话不支持）；群聊仍沿用聊天窗内的
   * 群管理面板（ConnectGroupPanel）。
   */
  const conversation = $derived(connectIm.activeConversation);
  const panelSupported = $derived(
    conversation !== null && (conversation.type === 'direct' || conversation.type === 'self'),
  );
  const rightCollapsed = $derived(shell.rightPanelCollapsed || !panelSupported);
  const drawerMode = $derived(sidebarLayout.panelAsDrawer);
  const drawerOpen = $derived(drawerMode && !rightCollapsed);

  /** 用户上次拖拽记下的右栏宽度（paneforge 的百分比）；null = 无记录。 */
  const storedRightPanelSize = loadRightPanelSize(resolveWidthStorage());

  function persistRightPanelSize(): void {
    const pane = rightPane;
    if (pane === null || pane.isCollapsed()) return;
    saveRightPanelSize(resolveWidthStorage(), pane.getSize());
  }

  let rightPane = $state<PaneAPI | null>(null);
  let panelPresent = $state(false);
  let sizedPane: PaneAPI | null = null;
  let resizing = $state(false);
  let motionReady = $state(false);

  const panelFlyIn = $derived(
    drawerMode ? { x: 48, duration: motionMs(MOTION.enter) } : { x: 0, duration: 0 },
  );
  const panelFlyOut = $derived(
    drawerMode ? { x: 48, duration: motionMs(MOTION.exit) } : { x: 0, duration: 0 },
  );

  $effect(() => {
    if (!rightCollapsed) {
      panelPresent = true;
      return;
    }
    if (!panelPresent) return;
    const timer = setTimeout(() => (panelPresent = false), motionMs(MOTION.enter) + 40);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    const pane = rightPane;
    const collapsed = rightCollapsed;
    const drawer = drawerMode;
    if (pane === null || !motionReady) return;
    const frame = requestAnimationFrame(() => {
      if (drawer || collapsed) {
        if (!pane.isCollapsed()) pane.collapse();
        return;
      }
      if (sizedPane !== pane) {
        sizedPane = pane;
        // 群组宽 = 窗口宽 − 有效侧栏宽（与 sidebar-layout 的群组宽定义一致）。
        // untrack：只在首次摆位取一次当前值，之后窗口 / 侧栏变化不重摆（占比本身随群组缩放）。
        const groupWidth = untrack(() => narrowLayout.windowWidth - sidebarLayout.effectiveWidth);
        pane.resize(storedRightPanelSize ?? wideRightPanelDefaultResizePercent(groupWidth));
        return;
      }
      pane.expand();
    });
    return () => cancelAnimationFrame(frame);
  });

  function onHandleDraggingChange(dragging: boolean): void {
    resizing = dragging;
    if (dragging) return;
    persistRightPanelSize();
  }

  const KEYBOARD_RESIZE_KEYS = new Set([
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'End',
    'Home',
  ]);

  function onHandleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || !KEYBOARD_RESIZE_KEYS.has(event.key)) return;
    const pane = rightPane;
    if (pane === null) return;
    const before = pane.getSize();
    const wasCollapsed = pane.isCollapsed();
    queueMicrotask(() => {
      if (wasCollapsed && !pane.isCollapsed()) return;
      if (pane.getSize() !== before) persistRightPanelSize();
    });
  }

  $effect(() => {
    if (!drawerOpen) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.overlay,
      onEscape: (event) => {
        if (blurEditableTarget(event)) return;
        shell.rightPanelCollapsed = true;
      },
    });
  });

  onMount(() => {
    const frame = requestAnimationFrame(() => {
      requestAnimationFrame(() => (motionReady = true));
    });
    return () => cancelAnimationFrame(frame);
  });

  const paneTransition = $derived(
    motionReady && !resizing ? 'transition-[flex-grow] duration-200 ease-out' : '',
  );
</script>

<!-- 真人会话条目统一在应用左栏（从通讯录 / 全局搜索进入），主体只渲染当前会话的聊天窗口；
     顶部动作（给自己发消息 / 新建对话 / 同步 / 清除本地记录）已移除。 -->
<div
  class="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
  data-testid="connect-im-view"
>
  {#if connectIm.status === 'loading' || connectIm.status === 'idle'}
    <div
      class="flex flex-1 items-center justify-center text-sm text-muted-foreground"
      data-testid="connect-im-loading"
    >
      {t('connectIm.loading')}
    </div>
  {:else if connectIm.status === 'unauthenticated'}
    <div
      class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
      data-testid="connect-im-unauthenticated"
    >
      <h2 class="text-base font-medium">{t('connectIm.notLoggedInTitle')}</h2>
      <p class="max-w-sm text-sm text-muted-foreground">{t('connectIm.notLoggedInHint')}</p>
      <Button
        size="sm"
        onclick={() => shell.openSettings('connect')}
        data-testid="connect-im-go-settings"
      >
        {t('connectIm.goSettings')}
      </Button>
    </div>
  {:else if connectIm.status === 'error'}
    <div
      class="flex flex-1 flex-col items-center gap-3 p-6 text-center"
      data-testid="connect-im-error"
    >
      <p class="max-w-md text-sm text-destructive">{connectIm.error ?? t('common.actionFailed')}</p>
      <Button
        size="sm"
        variant="outline"
        onclick={() => void connectIm.init()}
        data-testid="connect-im-retry-init"
      >
        {t('connectIm.retry')}
      </Button>
    </div>
  {:else}
    <Resizable.PaneGroup direction="horizontal" class="min-h-0 flex-1">
      <Resizable.Pane defaultSize={65} minSize={40} class={paneTransition}>
        <div class="flex h-full min-h-0 flex-col" inert={drawerOpen}>
          <ConnectChatWindow />
        </div>
      </Resizable.Pane>
      {#if !rightCollapsed && !drawerMode}
        <Resizable.Handle
          label={t('chats.resizeHandleDrag')}
          onDraggingChange={onHandleDraggingChange}
          onkeydown={onHandleKeydown}
        />
      {/if}
      <Resizable.Pane
        bind:this={rightPane}
        defaultSize={0}
        minSize={WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT}
        collapsible
        collapsedSize={0}
        class={paneTransition}
      >
        {#if panelPresent && conversation !== null && panelSupported}
          <div
            class="h-full min-h-0 bg-background {drawerMode
              ? 'absolute inset-y-0 right-0 z-40 shadow-2xl'
              : ''}"
            style:width={drawerMode ? `${PANEL_DRAWER_WIDTH}px` : undefined}
            inert={rightCollapsed}
            in:fly={panelFlyIn}
            out:fly={panelFlyOut}
          >
            <ConnectRightPanel {conversation} />
          </div>
        {/if}
      </Resizable.Pane>
    </Resizable.PaneGroup>
    {#if drawerOpen}
      <button
        type="button"
        class="absolute inset-0 z-30 bg-black/30"
        onclick={() => (shell.rightPanelCollapsed = true)}
        transition:fade={{ duration: motionMs(MOTION.enter) }}
        aria-label={t('shell.rightPanelHide')}
        data-testid="connect-right-panel-backdrop"
      ></button>
    {/if}
  {/if}
</div>
