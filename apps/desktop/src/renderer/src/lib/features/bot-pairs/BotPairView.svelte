<script lang="ts">
  import { onDestroy } from 'svelte';
  import { ArrowLeft } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import type { Conversation } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { ChatSession } from '$lib/stores/chat-session.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { botPairs } from '$lib/stores/bot-pairs.svelte';
  import { delegations } from '$lib/stores/delegations.svelte';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { setChatSession } from '$lib/features/chats/chat-session-context';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import { resolveAccentColor } from '$lib/avatars/presets';
  import MessageList from '$lib/features/chats/MessageList.svelte';
  import { Button } from '$lib/components/ui/button';
  import ApprovalDock from '$lib/features/approvals/ApprovalDock.svelte';
  import { pairParticipantIds, pairViewState } from './bot-pairs-view';
  import { exchangeRemotePeerOf } from '$lib/features/chats/exchange-message';

  /**
   * Bot↔Bot 持久配对会话的只读详情视图（D157）：与委派详情同一范式（复用
   * MessageList 的后台会话模式，无输入框）——用户只能查看两个 Bot 的完整
   * 连续历史，由宿主（Bot 的委托 / 自由对话）写入。左右两侧由每条消息的
   * `senderBotId` 决定：`fromBotId`（字典序较前）在右、`toBotId` 在左，
   * 各自带 Bot 头像与名称（见 ChatMessageRow / exchangeMessageShape）。
   */
  let { conversationId }: { conversationId: string } = $props();

  const session = new ChatSession(undefined, { foreground: false });
  setChatSession(session);
  // 配对会话里的任务卡点击 → 全局任务详情页（同委派详情）。预置类卡任务
  // 归属映射在 core 已落定，这里只负责打开。
  session.openTask = (id: string) => {
    tasks.openDetail(id);
  };

  onDestroy(() => session.dispose());

  const pairItem = $derived(
    botPairs.pairs.find((item) => item.conversation.id === conversationId) ?? null,
  );
  const conversation = $derived<Conversation | null>(
    session.view?.conversation ?? pairItem?.conversation ?? null,
  );
  const ids = $derived(conversation === null ? null : pairParticipantIds(conversation));
  // 反向跨实例委派（团队 Bot → 本机 Bot）的隐藏配对会话：远端发起 Bot 不在
  // 本地通讯录（id 也可能与本地同 id Bot 撞），名字 / 头像由委派行
  // remotePeerName 兜底（同 exchange-message 的消息发送方解析）。
  const remotePeer = $derived(
    exchangeRemotePeerOf(Object.values(delegations.byId), conversationId),
  );
  const fromId = $derived(remotePeer !== null ? remotePeer.botId : (ids?.[0] ?? ''));
  const toId = $derived(remotePeer !== null ? remotePeer.localBotId : (ids?.[1] ?? ''));
  const fromBot = $derived(
    remotePeer !== null || fromId.length === 0
      ? null
      : (contacts.bots.find((bot) => bot.id === fromId) ?? null),
  );
  const toBot = $derived(
    toId.length === 0 ? null : (contacts.bots.find((bot) => bot.id === toId) ?? null),
  );
  const fromName = $derived(remotePeer !== null ? remotePeer.name : fromBot?.name || fromId);
  const toName = $derived(toBot?.name || toId);
  const fromAccentHex = $derived(
    resolveAccentColor(fromBot?.accentColor ?? null, fromBot?.avatar ?? null).hex,
  );
  const toAccentHex = $derived(
    resolveAccentColor(toBot?.accentColor ?? null, toBot?.avatar ?? null).hex,
  );
  const narrow = $derived(narrowLayout.narrow);
  const isMac = IS_MAC_DESKTOP;

  async function openBotChat(botId: string): Promise<void> {
    if (botId.length === 0) return;
    botPairs.close();
    try {
      await chat.openDirect(botId);
    } catch {
      toast.error(t('delegation.conversationGone'));
    }
  }

  let openFailed = $state(false);
  let openSettled = $state(false);
  let openingId: string | null = null;

  $effect(() => {
    if (openingId === conversationId || session.conversation?.id === conversationId) return;
    openingId = conversationId;
    openFailed = false;
    openSettled = false;
    void session.open(conversationId, { markOnOpen: true }).then((ok) => {
      if (openingId !== conversationId) return;
      openSettled = true;
      if (ok === false) openFailed = true;
    });
  });

  const detailView = $derived(
    pairViewState({
      hasConversation: conversation !== null,
      openSettled,
      openFailed,
      messageCount: session.view?.messages.length ?? 0,
    }),
  );
</script>

<div class="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background" data-testid="bot-pair-view">
  <header
    class="app-drag flex h-14 shrink-0 items-center gap-2 border-b px-3 {narrow && isMac
      ? 'pl-20'
      : ''}"
    data-testid="bot-pair-header"
  >
    <Button
      variant="ghost"
      size="icon"
      class="app-no-drag size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
      onclick={() => botPairs.close({ restoreFocus: true })}
      aria-label={t('botPair.backToChat')}
      title={t('botPair.backToChat')}
      data-testid="bot-pair-back"
    >
      <ArrowLeft class="size-4" aria-hidden="true" />
    </Button>
    <span class="min-w-0 flex-1"></span>
    <div
      class="app-no-drag flex h-10 min-w-0 items-center gap-1.5 rounded-full border border-border/25 bg-background py-0 pr-2.5 pl-1.5 text-sm font-medium shadow-xl backdrop-blur dark:border-input/25 dark:bg-background"
      data-testid="bot-pair-title"
    >
      <button
        type="button"
        class="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full px-1.5 py-0.5 transition-colors hover:bg-accent/40 disabled:pointer-events-none"
        disabled={remotePeer !== null}
        onclick={() => void openBotChat(fromId)}
        title={remotePeer !== null ? fromName : t('delegation.openBotChat', { name: fromName })}
        aria-label={remotePeer !== null
          ? fromName
          : t('delegation.openBotChat', { name: fromName })}
        data-testid="bot-pair-open-from"
      >
        <BotAvatar
          botId={fromId}
          name={fromName}
          avatar={fromBot?.avatar ?? null}
          accentColor={fromBot?.accentColor ?? null}
          mask={fromBot?.avatarMask ?? null}
          padding={fromBot?.avatarPadding ?? null}
          class="size-7"
          fallbackClass="text-[10px]"
        />
        <span class="max-w-36 truncate" style:color={fromAccentHex}>{fromName}</span>
      </button>
      <span class="shrink-0 text-xs text-muted-foreground" aria-hidden="true">⇄</span>
      <button
        type="button"
        class="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full px-1.5 py-0.5 transition-colors hover:bg-accent/40"
        onclick={() => void openBotChat(toId)}
        title={t('delegation.openBotChat', { name: toName })}
        aria-label={t('delegation.openBotChat', { name: toName })}
        data-testid="bot-pair-open-to"
      >
        <BotAvatar
          botId={toId}
          name={toName}
          avatar={toBot?.avatar ?? null}
          accentColor={toBot?.accentColor ?? null}
          mask={toBot?.avatarMask ?? null}
          padding={toBot?.avatarPadding ?? null}
          class="size-7"
          fallbackClass="text-[10px]"
        />
        <span class="max-w-36 truncate" style:color={toAccentHex}>{toName}</span>
      </button>
    </div>
    <span class="min-w-0 flex-1"></span>
    <span class="size-8 shrink-0" aria-hidden="true"></span>
  </header>
  <div class="relative min-h-0 flex-1">
    {#if detailView === 'unavailable'}
      <div class="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        {t('botPair.detailUnavailable')}
      </div>
    {:else if detailView === 'loading'}
      <div class="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        {t('botPair.detailLoading')}
      </div>
    {:else if detailView === 'empty'}
      <div class="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        {t('botPair.detailEmpty')}
      </div>
    {:else}
      <MessageList topInset={4} showAllNotices composerInsertable={false} />
    {/if}
  </div>
  <!-- 配对会话里产生的审批卡：同一行、同一个 decide 入口，与双方各自与用户的
       对话里看到的是同一张卡（approvalAudienceOf 把配对会话纳入可见集）。 -->
  <ApprovalDock {conversationId} />
  <div class="flex shrink-0 items-center justify-center pb-3" data-testid="bot-pair-footer">
    <button
      type="button"
      class="cursor-pointer rounded-full border border-border/25 bg-background px-5 py-2 text-sm font-medium shadow-xl backdrop-blur transition-colors hover:bg-accent/40 dark:border-input/25 dark:bg-background"
      onclick={() => botPairs.close({ restoreFocus: true })}
      data-testid="bot-pair-close"
    >
      {t('botPair.close')}
    </button>
  </div>
</div>
