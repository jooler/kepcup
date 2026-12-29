<script lang="ts">
  import type { ImUserSummary } from '@kepcup/chat-store';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { Check, MessageSquareText, Plus, RefreshCw, Trash2, Users, X } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { shell } from '$lib/stores/shell.svelte';
  import { connectIm } from './connect-im.svelte';
  import ConnectChatWindow from './ConnectChatWindow.svelte';
  import ConnectUserSearch from './ConnectUserSearch.svelte';
  import { NewConversationForm } from './connect-im-new-form.svelte';
  import { UserProfileLookup } from './connect-im-user-search.svelte';
  import {
    conversationTitle,
    formatClock,
    lastMessageTime,
    messageSummary,
  } from './connect-im-format';

  onMount(() => {
    void connectIm.init();
  });

  // Connect 状态是应用级常驻的（左栏混排也读它），离开聊天页不销毁。
  // 左栏点击某条 Connect 会话时经 shell.connectImConversationId 传一次性目标，
  // 状态就绪后消费并选中该会话。
  const form = new NewConversationForm();
  const profileLookup = new UserProfileLookup((userId) => connectIm.getUserProfile(userId));
  let openingTarget = $state(false);
  let unmounted = false;
  onDestroy(() => {
    unmounted = true;
    profileLookup.dispose();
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

  let confirmClear = $state(false);
  let clearing = $state(false);
  let openingSelf = $state(false);

  // 手动输入 UUID 时预览公开名片（防抖；仅在手动输入展开且能力可用时查询）。
  $effect(() => {
    const id =
      form.directManualOpen && connectIm.userProfileAvailable && form.mode === 'direct'
        ? form.directUserId
        : '';
    untrack(() => profileLookup.setUserId(id));
  });

  /** 打开「给自己发消息」（自我会话，Saved Messages）：已存在则复用，失败弹提示。 */
  async function openSelfChat(): Promise<void> {
    if (openingSelf) return;
    // 旧 preload 不支持自我会话：入口已隐藏，兜底（搜索 / 手动输入命中自己）也直接提示。
    if (!connectIm.selfConversationAvailable) {
      toast.error(t('connectIm.featureUnavailableRestart'));
      return;
    }
    openingSelf = true;
    try {
      await connectIm.openSelfConversation();
      form.close();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('connectIm.actionFailed'));
    } finally {
      openingSelf = false;
    }
  }

  function pickDirectUser(user: ImUserSummary): void {
    // 选中自己（isSelf / 同名用户）：走自我会话，不创建普通 1:1。
    if (connectIm.selfUserId !== null && user.userId === connectIm.selfUserId) {
      void openSelfChat();
      return;
    }
    form.pickDirectUser(user);
  }

  function toggleGroupUser(user: ImUserSummary): void {
    form.toggleGroupUser(user);
  }

  function removeGroupUser(userId: string): void {
    form.removeGroupUser(userId);
  }

  async function submitNew(): Promise<void> {
    if (!form.canSubmit || form.mode === null) return;
    const mode = form.mode;
    form.creating = true;
    try {
      if (mode === 'direct') {
        if (connectIm.selfUserId !== null && form.directTargetId === connectIm.selfUserId) {
          await connectIm.openSelfConversation();
        } else {
          await connectIm.createDirect(form.directTargetId);
        }
      } else {
        await connectIm.createGroup(form.groupTitle, form.groupMemberIds);
      }
      form.close();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('common.actionFailed'));
    } finally {
      form.creating = false;
    }
  }

  async function clearLocal(): Promise<void> {
    if (clearing) return;
    clearing = true;
    try {
      await connectIm.clearLocalData();
      confirmClear = false;
      toast.success(t('connectIm.clearLocalDone'));
    } catch (error) {
      toast.error(
        t('connectIm.clearLocalFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      clearing = false;
    }
  }

  async function selectConversation(id: string): Promise<void> {
    await connectIm.selectConversation(id);
  }

  function previewText(conversationId: string): string {
    return messageSummary(connectIm.previews[conversationId] ?? null);
  }

  function previewTime(conversationId: string): string {
    return formatClock(lastMessageTime(connectIm.previews[conversationId] ?? null));
  }

  function titleOf(conversation: (typeof connectIm.conversations)[number]): string {
    return conversationTitle(
      conversation,
      connectIm.membersByConversation[conversation.conversationId] ?? [],
      connectIm.selfUserId,
    );
  }
</script>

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
        onclick={() => shell.openSettings('profile')}
        data-testid="connect-im-go-settings"
      >
        {t('connectIm.goSettings')}
      </Button>
    </div>
  {:else if connectIm.status === 'error'}
    <div
      class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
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
    <aside
      class="flex w-72 shrink-0 flex-col overflow-hidden border-r"
      data-testid="connect-im-conversation-list"
    >
      <header class="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-3">
        <h1 class="min-w-0 truncate text-sm font-medium">{t('connectIm.title')}</h1>
        <div class="flex shrink-0 items-center gap-1">
          {#if connectIm.selfConversationAvailable}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t('connectIm.selfChatEntry')}
              title={t('connectIm.selfChatEntry')}
              disabled={openingSelf}
              onclick={() => void openSelfChat()}
              data-testid="connect-im-self-chat"
            >
              <MessageSquareText class="size-4" aria-hidden="true" />
            </Button>
          {/if}
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('connectIm.newDirect')}
            title={t('connectIm.newDirect')}
            onclick={() => form.open('direct')}
            data-testid="connect-im-new-direct"
          >
            <Plus class="size-4" aria-hidden="true" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('connectIm.newGroup')}
            title={t('connectIm.newGroup')}
            onclick={() => form.open('group')}
            data-testid="connect-im-new-group"
          >
            <Users class="size-4" aria-hidden="true" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('connectIm.retry')}
            title={t('connectIm.retry')}
            onclick={() => void connectIm.triggerSync()}
            data-testid="connect-im-refresh"
          >
            <RefreshCw class="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </header>

      {#if form.mode !== null}
        <form
          class="space-y-2 border-b bg-muted/20 p-3"
          onsubmit={(event) => {
            event.preventDefault();
            void submitNew();
          }}
          data-testid="connect-im-new-form"
          data-mode={form.mode}
        >
          {#if form.mode === 'direct'}
            {#if connectIm.selfConversationAvailable}
              <button
                type="button"
                class="flex w-full items-center gap-2 rounded-md border border-dashed px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/40"
                disabled={openingSelf}
                onclick={() => void openSelfChat()}
                data-testid="connect-im-direct-self"
              >
                <MessageSquareText class="size-3.5 shrink-0" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">{t('connectIm.selfChatEntry')}</span>
              </button>
            {/if}
            {#if connectIm.searchUsersAvailable}
              <div class="space-y-1 text-xs">
                <span class="text-muted-foreground">{t('connectIm.findUserLabel')}</span>
                <ConnectUserSearch
                  multiple={false}
                  selected={form.directUser === null ? [] : [form.directUser]}
                  onselect={pickDirectUser}
                  testidPrefix="connect-im-direct-user-search"
                />
              </div>
            {:else}
              <p
                class="text-[11px] text-muted-foreground"
                data-testid="connect-im-search-unavailable"
              >
                {t('connectIm.searchUnavailableRestart')}
              </p>
            {/if}
            {#if form.directUser !== null}
              <div
                class="flex items-center gap-2 rounded-md border bg-muted/30 px-2 py-1.5 text-xs"
                data-testid="connect-im-direct-selected"
              >
                <Check class="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate font-medium">
                  {form.directUser.displayName}
                </span>
                {#if form.directUser.phoneMasked}
                  <span class="shrink-0 text-[10px] text-muted-foreground">
                    {form.directUser.phoneMasked}
                  </span>
                {/if}
                <button
                  type="button"
                  class="shrink-0 rounded p-0.5 hover:bg-accent"
                  aria-label={t('connectIm.removeSelectedUser', {
                    name: form.directUser.displayName,
                  })}
                  onclick={() => form.clearDirectUser()}
                >
                  <X class="size-3.5" aria-hidden="true" />
                </button>
              </div>
            {/if}
            {#if connectIm.searchUsersAvailable}
              <button
                type="button"
                class="text-[11px] text-muted-foreground underline-offset-2 hover:underline"
                onclick={() => form.toggleDirectManual()}
                data-testid="connect-im-direct-manual-toggle"
              >
                {t('connectIm.manualUserIdToggle')}
              </button>
            {/if}
            {#if !connectIm.searchUsersAvailable || form.directManualOpen}
              <label class="block space-y-1 text-xs">
                <span class="text-muted-foreground">{t('connectIm.targetUserIdLabel')}</span>
                <input
                  class="h-8 w-full rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:border-ring"
                  placeholder={t('connectIm.targetUserIdPlaceholder')}
                  value={form.directUserId}
                  oninput={(event) => form.setDirectUserId(event.currentTarget.value)}
                  spellcheck="false"
                  data-testid="connect-im-direct-user-id"
                />
              </label>
              {#if connectIm.userProfileAvailable && form.directManualOpen && form.directUserId.trim() !== ''}
                {#if profileLookup.status === 'loading'}
                  <p
                    class="text-[11px] text-muted-foreground"
                    data-testid="connect-im-direct-profile-loading"
                  >
                    {t('connectIm.userProfileLoading')}
                  </p>
                {:else if profileLookup.status === 'found' && profileLookup.user !== null}
                  <div
                    class="flex items-center gap-2 rounded-md border bg-muted/30 px-2 py-1.5 text-xs"
                    data-testid="connect-im-direct-profile"
                  >
                    <span
                      class="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-medium text-muted-foreground"
                      aria-hidden="true"
                    >
                      {(Array.from(profileLookup.user.displayName.trim())[0] ?? '?').toUpperCase()}
                    </span>
                    <span class="min-w-0 flex-1 truncate font-medium">
                      {profileLookup.user.displayName}
                    </span>
                    {#if profileLookup.user.phoneMasked}
                      <span class="shrink-0 text-[10px] text-muted-foreground">
                        {profileLookup.user.phoneMasked}
                      </span>
                    {/if}
                  </div>
                {:else if profileLookup.status === 'error'}
                  <p
                    class="text-[11px] text-destructive"
                    data-testid="connect-im-direct-profile-error"
                  >
                    {profileLookup.error ?? t('connectIm.userSearchFailed')}
                  </p>
                {/if}
              {/if}
            {/if}
          {:else}
            <label class="block space-y-1 text-xs">
              <span class="text-muted-foreground">{t('connectIm.groupTitleLabel')}</span>
              <input
                class="h-8 w-full rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:border-ring"
                value={form.groupTitle}
                oninput={(event) => (form.groupTitle = event.currentTarget.value)}
                data-testid="connect-im-group-title"
              />
            </label>
            {#if connectIm.searchUsersAvailable}
              <div class="space-y-1 text-xs">
                <span class="text-muted-foreground">{t('connectIm.groupMembersSearchLabel')}</span>
                <ConnectUserSearch
                  multiple
                  selected={form.groupSelected}
                  onselect={toggleGroupUser}
                  testidPrefix="connect-im-group-member-search"
                />
              </div>
            {:else}
              <p
                class="text-[11px] text-muted-foreground"
                data-testid="connect-im-search-unavailable"
              >
                {t('connectIm.searchUnavailableRestart')}
              </p>
            {/if}
            {#if form.groupSelected.length > 0}
              <div class="flex flex-wrap gap-1" data-testid="connect-im-group-selected">
                {#each form.groupSelected as user (user.userId)}
                  <span
                    class="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px]"
                    data-testid="connect-im-group-selected-item"
                    data-user-id={user.userId}
                  >
                    {user.displayName}
                    <button
                      type="button"
                      class="rounded-full p-0.5 hover:bg-accent"
                      aria-label={t('connectIm.removeSelectedUser', { name: user.displayName })}
                      onclick={() => removeGroupUser(user.userId)}
                      data-testid="connect-im-group-selected-remove"
                    >
                      <X class="size-3" aria-hidden="true" />
                    </button>
                  </span>
                {/each}
              </div>
            {/if}
            {#if connectIm.searchUsersAvailable}
              <button
                type="button"
                class="text-[11px] text-muted-foreground underline-offset-2 hover:underline"
                onclick={() => form.toggleGroupManual()}
                data-testid="connect-im-group-manual-toggle"
              >
                {t('connectIm.manualUserIdToggle')}
              </button>
            {/if}
            {#if !connectIm.searchUsersAvailable || form.groupManualOpen}
              <label class="block space-y-1 text-xs">
                <span class="text-muted-foreground">{t('connectIm.groupMembersLabel')}</span>
                <textarea
                  class="min-h-14 w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-xs outline-none focus-visible:border-ring"
                  value={form.groupMembers}
                  oninput={(event) => (form.groupMembers = event.currentTarget.value)}
                  spellcheck="false"
                  data-testid="connect-im-group-manual-members"></textarea>
              </label>
            {/if}
          {/if}
          <div class="flex items-center justify-end gap-1.5">
            <Button size="xs" type="button" variant="ghost" onclick={() => form.close()}>
              {t('connectIm.cancel')}
            </Button>
            <Button
              size="xs"
              type="submit"
              disabled={!form.canSubmit}
              data-testid="connect-im-create-submit"
            >
              {t('connectIm.create')}
            </Button>
          </div>
        </form>
      {/if}

      <div class="min-h-0 flex-1 overflow-y-auto p-1.5" data-testid="connect-im-conversations">
        {#if connectIm.conversations.length === 0}
          <p
            class="px-3 py-6 text-center text-xs text-muted-foreground"
            data-testid="connect-im-conversations-empty"
          >
            {t('connectIm.conversationsEmpty')}
          </p>
        {:else}
          {#each connectIm.conversations as conversation (conversation.conversationId)}
            {@const active = connectIm.selectedConversationId === conversation.conversationId}
            <button
              type="button"
              class={[
                'flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors',
                active ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/50',
              ]}
              onclick={() => void selectConversation(conversation.conversationId)}
              data-testid="connect-im-conversation"
              data-conversation-id={conversation.conversationId}
              data-active={active ? 'true' : 'false'}
            >
              <span
                class="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground"
                aria-hidden="true"
              >
                {titleOf(conversation).slice(0, 1).toUpperCase()}
              </span>
              <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                <span class="flex items-center gap-1">
                  <span
                    class="min-w-0 flex-1 truncate text-sm font-medium"
                    data-testid="connect-im-conversation-title"
                  >
                    {titleOf(conversation)}
                  </span>
                  <span class="shrink-0 text-[10px] text-muted-foreground">
                    {previewTime(conversation.conversationId)}
                  </span>
                </span>
                <span class="flex items-center gap-1">
                  <span
                    class="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                    data-testid="connect-im-preview"
                  >
                    {previewText(conversation.conversationId)}
                  </span>
                  {#if conversation.unreadCount > 0}
                    <span
                      class="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-none font-medium text-primary-foreground"
                      data-testid="connect-im-unread"
                    >
                      {conversation.unreadCount > 99 ? '99+' : conversation.unreadCount}
                    </span>
                  {/if}
                </span>
              </span>
            </button>
          {/each}
        {/if}
      </div>

      <footer class="shrink-0 border-t p-2">
        {#if confirmClear}
          <div
            class="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-2"
            data-testid="connect-im-clear-confirm-panel"
          >
            <p class="text-[11px] text-muted-foreground">{t('connectIm.clearLocalWarning')}</p>
            <div class="flex items-center justify-end gap-1.5">
              <Button
                size="xs"
                variant="ghost"
                disabled={clearing}
                onclick={() => (confirmClear = false)}
                data-testid="connect-im-clear-cancel"
              >
                {t('connectIm.cancel')}
              </Button>
              <Button
                size="xs"
                variant="destructive"
                disabled={clearing}
                onclick={() => void clearLocal()}
                data-testid="connect-im-clear-confirm"
              >
                {t('connectIm.clearLocalConfirm')}
              </Button>
            </div>
          </div>
        {:else}
          <Button
            size="xs"
            variant="ghost"
            class="w-full justify-start text-muted-foreground"
            onclick={() => (confirmClear = true)}
            data-testid="connect-im-clear-local"
          >
            <Trash2 class="size-3.5" aria-hidden="true" />
            {t('connectIm.clearLocal')}
          </Button>
        {/if}
      </footer>
    </aside>

    <ConnectChatWindow />
  {/if}
</div>
