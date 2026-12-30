<script lang="ts">
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { onDestroy } from 'svelte';
  import { ArrowLeft } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { ChatSession } from '$lib/stores/chat-session.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { delegations } from '$lib/stores/delegations.svelte';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { setChatSession } from '$lib/features/chats/chat-session-context';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { connections } from '$lib/rpc/connections.svelte';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import { resolveAccentColor } from '$lib/avatars/presets';
  import MessageList from '$lib/features/chats/MessageList.svelte';
  import { lazyMarkdown } from '$lib/features/chats/markdown-lazy.svelte';
  import Markdown from '$lib/features/chats/Markdown.svelte';
  import { Button } from '$lib/components/ui/button';
  import ApprovalDock from '$lib/features/approvals/ApprovalDock.svelte';
  import {
    delegationPartyLocalBot,
    delegationPartyName,
    delegationServerLabel,
    isRemoteParty,
  } from './delegation-party';
  import { delegationStatusMessageKey, detailViewState } from './delegation-detail-view';

  /**
   * 委派交换会话详情视图（D71 v2 / D113，docs/design/27-butler-and-delegation.md
   * §3.2）：A ⇄ B 的直连对话，消息 UI 与普通对话一致（复用 MessageList 的
   * 后台会话模式，同看板卡片对话），底部没有输入框——交换会话由宿主写入，
   * 用户不可发言。由 ChatsArea 在 `delegations.openDetailId` 非空时整区替换
   * 对话区（任务执行过程页范式），关闭后返回原对话。
   */
  let { delegationId }: { delegationId: string } = $props();

  const session = new ChatSession(undefined, { foreground: false });
  setChatSession(session);
  // 交换会话里的任务卡点击 → 全局任务详情页（ChatsArea 里任务页压上时本视图
  // 只是隐藏，关闭任务页后回到这里）。
  session.openTask = (id: string) => {
    tasks.openDetail(id);
  };

  onDestroy(() => session.dispose());

  const delegation = $derived(delegations.byId[delegationId] ?? null);
  // 跨实例委派：远端一侧优先 remotePeerName（远端 Bot id 可能与本地同 id
  // Bot 撞），本地一侧沿用 chat.botName；远端侧不借用本地同 id Bot 的头像。
  const fromName = $derived(
    delegation !== null
      ? delegationPartyName(delegation, 'from', (id) => chat.botName(id) || id)
      : '',
  );
  const toName = $derived(
    delegation !== null
      ? delegationPartyName(delegation, 'to', (id) => chat.botName(id) || id)
      : '',
  );
  const serverLabel = $derived(
    delegation !== null
      ? delegationServerLabel(delegation, (hash) => connections.serverOf(hash)?.name)
      : null,
  );
  /** 远端发起侧（反向入站）：本地没有对应会话，药丸不可点击。 */
  const fromIsRemote = $derived(delegation !== null && isRemoteParty(delegation, 'from'));
  const statusText = $derived(
    delegation === null
      ? ''
      : delegation.intent === 'fyi' && delegation.status === 'completed'
        ? t('delegation.fyiDelivered')
        : t(delegationStatusMessageKey(delegation.status)),
  );
  // BotAvatar 的头像（预置 / 上传）取自 bot 记录的 avatar 字段，只传 botId 会
  // 落到首字母占位——这里从通讯录解析出两个 Bot 对象，把头像字段一并传入。
  const fromBot = $derived(
    delegation !== null ? delegationPartyLocalBot(delegation, 'from', contacts.bots) : null,
  );
  const toBot = $derived(
    delegation !== null ? delegationPartyLocalBot(delegation, 'to', contacts.bots) : null,
  );
  // 标题药丸里的名称文字取 Bot 自己的强调色，与 @提及（--mention-color）同一
  // 回退链：显式 accent_color → 预置头像内嵌色 → 默认黑白（随主题翻转）。
  const fromAccentHex = $derived(
    resolveAccentColor(fromBot?.accentColor ?? null, fromBot?.avatar ?? null).hex,
  );
  const toAccentHex = $derived(
    resolveAccentColor(toBot?.accentColor ?? null, toBot?.avatar ?? null).hex,
  );
  const narrow = $derived(narrowLayout.narrow);
  const isMac = IS_MAC_DESKTOP;

  /**
   * 标题药丸点击 → 对应 Bot 的用户私聊（from 恒有；to 在委派投递前可能尚未
   * 解析出来，此时按钮禁用）。`chat.select` 会顺带退出本详情视图（临时层）。
   */
  async function openBotChat(conversationId: string | null | undefined): Promise<void> {
    if (conversationId === null || conversationId === undefined) return;
    try {
      await chat.select(conversationId);
    } catch {
      toast.error(t('delegation.conversationGone'));
    }
  }

  /** 打开中的会话 id：委派状态翻转密集时防止同一会话并发重复 open。 */
  let openingId: string | null = null;
  /** 交换会话已不存在（委派在、会话被清理）：正文退到不可用文案。 */
  let openFailed = $state(false);
  let openSettled = $state(false);

  $effect(() => {
    const id = delegation?.exchangeConversationId;
    if (id === null || id === undefined) return;
    if (openingId === id || session.conversation?.id === id) return;
    openingId = id;
    openFailed = false;
    openSettled = false;
    void session.open(id, { markOnOpen: true }).then((ok) => {
      if (openingId !== id) return;
      openSettled = true;
      if (ok === false) openFailed = true;
    });
  });

  const exchangeConversationId = $derived(delegation?.exchangeConversationId ?? null);
  // 正向跨实例委派没有本地交换会话：远端执行的审批投影按发起会话 id 同步到发起方，
  // 详情里用同一发起会话 id 挂 ApprovalDock（与发起方对话共用同一行审批）。
  const remoteOutboundFromConversationId = $derived(
    delegation?.remoteDirection === 'outbound' && (delegation?.fromConversationId ?? '').length > 0
      ? delegation.fromConversationId
      : null,
  );
  const detailView = $derived(
    detailViewState({
      hasDelegation: delegation !== null,
      remoteOutbound: delegation?.remoteDirection === 'outbound',
      exchangeConversationId: delegation?.exchangeConversationId ?? null,
      openSettled,
      openFailed,
      messageCount: session.view?.messages.length ?? 0,
    }),
  );
  // 正向跨实例委派的结果摘要（markdown 源文本）与结果卡共用懒加载管线。
  $effect(() => {
    if (detailView === 'remote' && delegation?.status === 'completed') lazyMarkdown.start();
  });
</script>

<div
  class="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background"
  data-testid="delegation-detail-view"
>
  <header
    class="app-drag flex h-14 shrink-0 items-center gap-2 border-b px-3 {narrow && isMac
      ? 'pl-20'
      : ''}"
    data-testid="delegation-detail-header"
  >
    <!-- 左侧圆形返回（样式同任务详情页左上角的返回按钮）：关掉详情回到原对话。 -->
    <Button
      variant="ghost"
      size="icon"
      class="app-no-drag size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
      onclick={() => delegations.closeDetail({ restoreFocus: true })}
      aria-label={t('delegation.backToChat')}
      title={t('delegation.backToChat')}
      data-testid="delegation-detail-back"
    >
      <ArrowLeft class="size-4" aria-hidden="true" />
    </Button>
    <span class="min-w-0 flex-1"></span>
    <!-- 标题药丸：与 Bot 消息顶部的药丸按钮同一外形（rounded-full + 描边 +
         阴影 + 毛玻璃）。两侧 Bot 各自是可点药丸——hover 显示子药丸背景，
         点击跳到对应 Bot 的对话；⇄ 与状态徽标保持纯展示。 -->
    <div
      class="app-no-drag flex h-10 min-w-0 items-center gap-1.5 rounded-full border border-border/25 bg-background py-0 pr-2.5 pl-1.5 text-sm font-medium shadow-xl backdrop-blur dark:border-input/25 dark:bg-background"
      data-testid="delegation-detail-title"
    >
      <button
        type="button"
        class="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full px-1.5 py-0.5 transition-colors hover:bg-accent/40 disabled:pointer-events-none"
        disabled={fromIsRemote || (delegation?.fromConversationId ?? '') === ''}
        onclick={() => void openBotChat(delegation?.fromConversationId)}
        title={fromIsRemote ? fromName : t('delegation.openBotChat', { name: fromName })}
        aria-label={fromIsRemote ? fromName : t('delegation.openBotChat', { name: fromName })}
        data-testid="delegation-detail-open-from"
      >
        <BotAvatar
          botId={delegation?.fromBotId ?? ''}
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
        class="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full px-1.5 py-0.5 transition-colors hover:bg-accent/40 disabled:pointer-events-none"
        disabled={(delegation?.toConversationId ?? null) === null}
        onclick={() => void openBotChat(delegation?.toConversationId)}
        title={t('delegation.openBotChat', { name: toName })}
        aria-label={t('delegation.openBotChat', { name: toName })}
        data-testid="delegation-detail-open-to"
      >
        <BotAvatar
          botId={delegation?.toBotId ?? ''}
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
      {#if serverLabel !== null}
        <span
          class="max-w-40 shrink-0 truncate px-1 text-xs font-normal text-muted-foreground"
          data-testid="delegation-detail-server"
          title={t('delegation.remoteServerLabel', { server: serverLabel })}
        >
          {serverLabel}
        </span>
      {/if}
    </div>
    <span class="min-w-0 flex-1"></span>
    <!-- 与左侧返回按钮对称的占位：标题药丸居中不被长名称挤偏。 -->
    <span class="size-8 shrink-0" aria-hidden="true"></span>
  </header>
  <div class="relative min-h-0 flex-1">
    {#if detailView === 'remote'}
      <!-- 正向跨实例委派（remoteDirection === 'outbound'）没有本地交换会话：
           详情展示任务文本、状态与结果摘要 / 错误信息。 -->
      <div
        class="mx-auto flex h-full w-full max-w-3xl flex-col gap-5 overflow-y-auto p-6"
        data-testid="delegation-remote-detail"
      >
        <section>
          <h3 class="mb-1.5 text-xs font-medium text-muted-foreground">
            {t('delegation.remoteTaskTitle')}
          </h3>
          <p class="text-sm break-words whitespace-pre-wrap" data-testid="delegation-remote-task">
            {delegation?.taskText ?? ''}
          </p>
        </section>
        <section>
          <h3 class="mb-1.5 text-xs font-medium text-muted-foreground">
            {t('delegation.remoteStatusTitle')}
          </h3>
          <div class="flex flex-wrap items-center gap-2 text-sm">
            <span data-testid="delegation-remote-status">{statusText}</span>
            {#if serverLabel !== null}
              <span class="text-xs text-muted-foreground" data-testid="delegation-remote-server">
                {t('delegation.remoteServerLabel', { server: serverLabel })}
              </span>
            {/if}
          </div>
        </section>
        {#if delegation?.status === 'completed'}
          <section>
            <h3 class="mb-1.5 text-xs font-medium text-muted-foreground">
              {t('delegation.remoteResultTitle')}
            </h3>
            <div
              class="streamdown-wrap min-w-0 text-sm [&_pre]:rounded-md"
              data-testid="delegation-remote-result"
            >
              <Markdown content={delegation.resultExcerpt ?? ''} tableFullscreen="pane" />
            </div>
          </section>
        {:else if delegation?.status === 'failed' || delegation?.status === 'cancelled'}
          <section>
            <h3 class="mb-1.5 text-xs font-medium text-muted-foreground">
              {t('delegation.remoteErrorTitle')}
            </h3>
            <p
              class="text-sm break-words whitespace-pre-wrap text-destructive"
              data-testid="delegation-remote-error"
            >
              {delegation.errorText ?? ''}
            </p>
          </section>
        {/if}
      </div>
    {:else if detailView === 'unavailable'}
      <div class="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        {t('delegation.detailUnavailable')}
      </div>
    {:else if detailView === 'loading'}
      <div class="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        {t('delegation.detailLoading')}
      </div>
    {:else if detailView === 'empty'}
      <!-- 免打扰 parked 的委派尚未投递：交换会话还没有任何消息。 -->
      <div class="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        {t('delegation.detailEmpty')}
      </div>
    {:else}
      <MessageList topInset={4} showAllNotices composerInsertable={false} />
    {/if}
  </div>
  <!-- 配对会话里产生的审批卡：与双方各自与用户的对话共用同一行、同一个 decide。 -->
  {#if exchangeConversationId !== null}
    <ApprovalDock conversationId={exchangeConversationId} />
  {:else if remoteOutboundFromConversationId !== null}
    <ApprovalDock conversationId={remoteOutboundFromConversationId} />
  {/if}
  <!-- 底部关闭按钮：交换会话不可发言（无 composer），关闭即退出详情层——
       原对话组件保活，从哪个 Bot 的对话打开就回到哪个。 -->
  <div
    class="flex shrink-0 items-center justify-center pb-3"
    data-testid="delegation-detail-footer"
  >
    <button
      type="button"
      class="cursor-pointer rounded-full border border-border/25 bg-background px-5 py-2 text-sm font-medium shadow-xl backdrop-blur transition-colors hover:bg-accent/40 dark:border-input/25 dark:bg-background"
      onclick={() => delegations.closeDetail({ restoreFocus: true })}
      data-testid="delegation-detail-close"
    >
      {t('delegation.closeExchange')}
    </button>
  </div>
</div>
