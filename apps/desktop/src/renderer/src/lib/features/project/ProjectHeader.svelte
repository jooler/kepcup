<script lang="ts">
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { untrack } from 'svelte';
  import { ChevronLeft, Settings } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { chat } from '$lib/stores/chat.svelte';
  import { episodes } from '$lib/stores/episodes.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { Button } from '$lib/components/ui/button';
  import { board } from '$lib/features/board/board.svelte';
  import { chatTabBadge } from './project-chat-badge';
  import { boardTabBadge } from './project-board-badge';
  import { chatDisplay } from '$lib/features/chats/chat-display.svelte';
  import ProjectMembersMenu from './ProjectMembersMenu.svelte';
  import ProjectTabs from './ProjectTabs.svelte';
  import PermissionModeMenu from '$lib/features/approvals/PermissionModeMenu.svelte';

  /**
   * 项目组单行实心顶栏（WP6 §4 步骤 4）：左侧（窄屏返回 + 模块 tab），右侧
   * （成员头像堆叠 + 设置按钮）。header 整块是拖拽区，交互子元素各自 no-drag
   * （header 矩形先于子元素收集，子元素矩形胜出），剩余空间仍是拖拽区。
   */
  const current = $derived(chat.current);
  const narrow = $derived(narrowLayout.narrow);
  const isMac = IS_MAC_DESKTOP;
  const settingsActive = $derived(shell.projectView === 'settings');

  /**
   * 沟通 tab 的「已看到」游标（视图层概念，不动 conversations.markRead——当前会话
   * 的新消息仍照旧立刻已读）。在沟通视图时随用户所见推进；会话切换时重置为新会话
   * 的 lastSeq（chat.select() 已把视图收回 'chat'，这里按会话兜底）。
   */
  let seenSeq = $state(0);
  let seenConversationId: string | null = null;

  $effect(() => {
    const chatState = current;
    if (!chatState) return;
    if (chatState.conversation.id !== seenConversationId) {
      seenConversationId = chatState.conversation.id;
      seenSeq = untrack(() => chatState.conversation.lastSeq);
    }
    if (shell.projectView !== 'chat') return;
    // 用户正在看沟通：游标推进到已加载消息的最大 seq（新消息经事件实时进入列表）。
    let last = untrack(() => chatState.conversation.lastSeq);
    for (const message of chatState.messages) {
      if (message.seq > last) last = message.seq;
    }
    if (last > seenSeq) seenSeq = last;
  });

  // The board tab badge stays live on the chat and wiki tabs. ProjectView
  // keeps this header mounted for the whole visit.
  $effect(() => {
    const id = current?.conversation.type === 'project' ? current.conversation.id : null;
    if (id === null) return;
    return board.watchSummary(id);
  });

  const boardBadge = $derived(boardTabBadge(board.summary));

  const badge = $derived(
    chatTabBadge({
      messages: current?.messages ?? [],
      seenSeq,
      // 暂停中的协作回合也需要用户处理（WP8）：与待审批一起计入沟通徽标。
      pendingApprovals:
        permissions.pendingOf(current?.conversation.id).length +
        episodes.pausedCount(current?.conversation.id),
      // 对话信息展示设置（设置 → 通用）：30 天窗口只约束未勾选类目，
      // 勾选了的常驻类目照常计（与消息列表同一份勾选状态）。
      prefs: chatDisplay.prefs,
    }),
  );

  function toggleSettings(): void {
    if (shell.projectView === 'settings') shell.projectView = 'chat';
    else shell.openProjectSettings();
  }
</script>

<header
  class="app-drag wco-inset-end flex h-10 shrink-0 items-center justify-between gap-3 border-b bg-background {narrow
    ? isMac
      ? 'pr-3 pl-20'
      : 'px-3'
    : 'px-4'}"
  data-testid="project-header"
>
  {#if narrow}
    <Button
      variant="ghost"
      size="icon"
      class="app-no-drag size-8 shrink-0 cursor-pointer rounded-full text-muted-foreground hover:text-foreground"
      onclick={() => chat.leaveCurrent()}
      aria-label={t('narrow.back')}
      title={t('narrow.back')}
      data-testid="narrow-back-button"
    >
      <ChevronLeft class="size-5" aria-hidden="true" />
    </Button>
  {/if}
  <!-- tab 行：min-w-0 收缩，窄屏时如需横向滚动在 ProjectTabs 根上。 -->
  <ProjectTabs {badge} {boardBadge} />
  <div class="app-no-drag flex shrink-0 items-center gap-2">
    {#if current}
      <PermissionModeMenu
        conversationId={current.conversation.id}
        source={chat.currentViewSource}
        projectLeadBotId={current.conversation.leadBotId ?? null}
      />
    {/if}
    <ProjectMembersMenu />
    <Button
      variant="ghost"
      size="icon"
      class="size-8 cursor-pointer {settingsActive ? 'bg-accent' : ''}"
      onclick={toggleSettings}
      aria-pressed={settingsActive}
      title={t('project.header.settings')}
      data-testid="project-settings-button"
    >
      <Settings class="size-4" aria-hidden="true" />
    </Button>
  </div>
</header>
