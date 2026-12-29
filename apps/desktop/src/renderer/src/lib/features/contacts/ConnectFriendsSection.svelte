<script lang="ts">
  import { onDestroy } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { ImFriendRequest, ImUserSummary } from '@kepcup/chat-store';
  import { Check, Loader2, Search, UserPlus, X } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { Button } from '$lib/components/ui/button';
  import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
  import { UserSearchController } from '$lib/features/connect-im/connect-im-user-search.svelte';
  import {
    MAX_USER_SEARCH_LENGTH,
    MIN_USER_SEARCH_LENGTH,
    preventSearchSubmitOnEnter,
  } from '$lib/features/connect-im/connect-im-users';
  import { connectContacts } from './connect-contacts.svelte';
  import { connectFriendRequests } from './connect-friend-requests.svelte';

  /**
   * 通讯录「真人联系人」tab 顶部的搜索 / 添加好友与好友请求条目：
   * - 呈现结构复用 team-server 好友栏（搜索框 + 结果行「加好友」+ 待处理请求行
   *   同意 / 拒绝），协议换成 Connect `/api/v1/im/friend-requests` + `searchImUsers`；
   * - 搜索结果排除自己与已是联系人者（防抖、代次丢弃旧响应由 UserSearchController 负责）；
   * - 好友请求条目（收到的待处理 + 已发出的等待同意）放在真人联系人列表顶部；
   * - 发送时可附一句验证消息（≤200 字）；`createImFriendRequest` 返回 accepted
   *   表示双方互发自动同意，按已同意刷新联系人列表。
   */

  const search = new UserSearchController((q, cursor) => connectIm.searchUsers(q, cursor));
  onDestroy(() => search.dispose());

  $effect(() => {
    if (connectFriendRequests.status === 'idle') void connectFriendRequests.load();
  });

  const searchStatus = $derived(search.status);
  const excludedIds = $derived.by(() => {
    const ids = new SvelteSet<string>();
    for (const contact of connectContacts.contacts) ids.add(contact.userId);
    const selfId = connectIm.selfUserId ?? connectContacts.selfUserId;
    if (selfId !== null) ids.add(selfId);
    return ids;
  });
  const visibleUsers = $derived(search.items.filter((user) => !excludedIds.has(user.userId)));
  const sentTargetIds = $derived(
    new SvelteSet(connectFriendRequests.sent.map((request) => request.addressee.userId)),
  );

  let addTarget = $state<ImUserSummary | null>(null);
  let addMessage = $state('');
  const addMessageLength = $derived(Array.from(addMessage.trim()).length);
  const addMessageTooLong = $derived(addMessageLength > 200);
  const sendPending = $derived(
    addTarget !== null && connectFriendRequests.isPending(addTarget.userId, 'send'),
  );

  function handleInput(event: Event): void {
    search.setQuery((event.currentTarget as HTMLInputElement).value);
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!preventSearchSubmitOnEnter(event)) return;
    if (searchStatus === 'too-short' || searchStatus === 'too-long') return;
    search.retry();
  }

  function openAddDialog(user: ImUserSummary): void {
    if (sentTargetIds.has(user.userId)) return;
    addTarget = user;
    addMessage = '';
  }

  async function confirmAddFriend(): Promise<void> {
    const target = addTarget;
    if (target === null || addMessageTooLong || connectFriendRequests.isPending(target.userId)) {
      return;
    }
    const created = await connectFriendRequests.sendRequest(target.userId, addMessage);
    if (created === null) {
      toast.error(connectFriendRequests.lastError ?? t('contacts.errFriendRequestFailed'));
      return;
    }
    addTarget = null;
    addMessage = '';
    search.setQuery('');
    if (created.status === 'accepted') {
      toast.success(t('contacts.friendRequestAccepted', { name: target.displayName }));
      void connectContacts.load({ silent: true });
    } else {
      toast.success(t('contacts.friendRequestSentTo', { name: target.displayName }));
    }
  }

  async function acceptRequest(request: ImFriendRequest): Promise<void> {
    const ok = await connectFriendRequests.acceptRequest(request.id);
    if (!ok) {
      toast.error(connectFriendRequests.lastError ?? t('contacts.errFriendRequestFailed'));
      return;
    }
    toast.success(t('contacts.friendRequestAccepted', { name: request.requester.displayName }));
    void connectContacts.load({ silent: true });
  }

  async function rejectRequest(request: ImFriendRequest): Promise<void> {
    const ok = await connectFriendRequests.rejectRequest(request.id);
    if (!ok) {
      toast.error(connectFriendRequests.lastError ?? t('contacts.errFriendRequestFailed'));
      return;
    }
    toast.success(t('contacts.friendRequestRejected', { name: request.requester.displayName }));
  }

  function initialOf(name: string): string {
    const first = Array.from(name.trim())[0];
    return first === undefined ? '?' : first.toUpperCase();
  }

  function timeLabel(iso: string): string {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    return new Date(ms).toLocaleString();
  }
</script>

<div class="space-y-2" data-testid="connect-friends-panel">
  {#if connectFriendRequests.status === 'unavailable'}
    <p class="text-xs text-muted-foreground" data-testid="connect-friends-unavailable">
      {t('contacts.peopleUnavailable')}
    </p>
  {:else}
    <!-- 搜索 / 添加好友（复用 team-server 好友栏呈现结构：搜索框 + 结果行 + 加好友按钮）。 -->
    <div class="space-y-1.5" data-testid="connect-friends-search">
      <div class="relative">
        <Search
          class="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <input
          class="h-8 w-full rounded-md border border-input bg-background pr-2 pl-7 text-xs outline-none focus-visible:border-ring"
          type="search"
          autocomplete="off"
          spellcheck="false"
          value={search.query}
          oninput={handleInput}
          onkeydown={handleKeydown}
          placeholder={t('contacts.friendSearchPlaceholder')}
          aria-label={t('contacts.friendSearchLabel')}
          data-testid="connect-friends-search-input"
          data-status={searchStatus}
        />
      </div>

      {#if searchStatus === 'too-short'}
        <p class="px-1 text-[11px] text-muted-foreground" data-testid="connect-friends-search-hint">
          {t('connectIm.userSearchTooShort', { min: MIN_USER_SEARCH_LENGTH })}
        </p>
      {:else if searchStatus === 'too-long'}
        <p class="px-1 text-[11px] text-destructive" data-testid="connect-friends-search-hint">
          {t('connectIm.userSearchTooLong', { max: MAX_USER_SEARCH_LENGTH })}
        </p>
      {:else if searchStatus === 'searching'}
        <div
          class="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground"
          data-testid="connect-friends-search-searching"
        >
          <Loader2 class="size-3 animate-spin" aria-hidden="true" />
          {t('connectIm.userSearching')}
        </div>
      {:else if searchStatus === 'error'}
        <div
          class="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-[11px] text-destructive"
          data-testid="connect-friends-search-error"
        >
          <span class="min-w-0 truncate">{search.error ?? t('connectIm.userSearchFailed')}</span>
          <Button
            size="xs"
            variant="outline"
            onclick={() => search.retry()}
            data-testid="connect-friends-search-retry"
          >
            {t('connectIm.retry')}
          </Button>
        </div>
      {/if}

      {#if visibleUsers.length > 0}
        <ul class="space-y-1" data-testid="connect-friends-search-results">
          {#each visibleUsers as user (user.userId)}
            {@const alreadySent = sentTargetIds.has(user.userId)}
            <li class="flex items-center gap-3 rounded-lg border p-2">
              <span
                class="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground"
                aria-hidden="true">{initialOf(user.displayName)}</span
              >
              <div class="min-w-0 flex-1">
                <p class="truncate text-sm">{user.displayName}</p>
                {#if user.phoneMasked}
                  <p class="truncate text-xs text-muted-foreground">{user.phoneMasked}</p>
                {/if}
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={alreadySent || connectFriendRequests.isPending(user.userId)}
                onclick={() => openAddDialog(user)}
                data-testid={`connect-friend-add-${user.userId}`}
              >
                <UserPlus class="size-4" aria-hidden="true" />
                {alreadySent ? t('contacts.friendRequestAlreadySent') : t('friends.requestAction')}
              </Button>
            </li>
          {/each}
        </ul>
      {:else if (searchStatus === 'empty' || (searchStatus === 'results' && visibleUsers.length === 0)) && search.query.trim().length > 0}
        <p
          class="px-1 text-[11px] text-muted-foreground"
          data-testid="connect-friends-search-empty"
        >
          {t('contacts.friendSearchEmpty')}
        </p>
      {/if}
    </div>

    {#if connectFriendRequests.status === 'error'}
      <div
        class="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-xs text-destructive"
        data-testid="connect-friends-error"
      >
        <span class="min-w-0 truncate">
          {connectFriendRequests.error ?? t('contacts.friendRequestLoadFailed')}
        </span>
        <Button
          size="xs"
          variant="outline"
          onclick={() => void connectFriendRequests.load()}
          data-testid="connect-friends-retry"
        >
          {t('contacts.peopleRetry')}
        </Button>
      </div>
    {/if}

    <!-- 好友请求条目：放在真人联系人列表顶部（收到的待处理 + 已发出的等待同意）。 -->
    {#if connectFriendRequests.received.length > 0 || connectFriendRequests.sent.length > 0}
      <div class="space-y-1.5" data-testid="connect-friend-requests">
        {#each connectFriendRequests.received as request (request.id)}
          <div
            class="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-2"
            data-testid={`connect-friend-request-${request.id}`}
          >
            <span
              class="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground"
              aria-hidden="true">{initialOf(request.requester.displayName)}</span
            >
            <div class="min-w-0 flex-1">
              <div class="flex min-w-0 items-center gap-1.5">
                <p class="truncate text-sm font-medium">
                  {request.requester.displayName}
                </p>
                {#if timeLabel(request.createdAt) !== ''}
                  <span class="shrink-0 text-[11px] text-muted-foreground"
                    >{timeLabel(request.createdAt)}</span
                  >
                {/if}
              </div>
              {#if request.message.trim() !== ''}
                <p
                  class="truncate text-xs text-muted-foreground"
                  data-testid="connect-friend-request-message-text"
                >
                  {request.message}
                </p>
              {/if}
            </div>
            <Button
              size="sm"
              disabled={connectFriendRequests.isPending(request.id)}
              onclick={() => void acceptRequest(request)}
              data-testid={`connect-friend-request-accept-${request.id}`}
            >
              <Check class="size-4" aria-hidden="true" />
              {t('friends.accept')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={connectFriendRequests.isPending(request.id)}
              onclick={() => void rejectRequest(request)}
              data-testid={`connect-friend-request-reject-${request.id}`}
            >
              <X class="size-4" aria-hidden="true" />
              {t('friends.decline')}
            </Button>
          </div>
        {/each}
        {#each connectFriendRequests.sent as request (request.id)}
          <div
            class="flex items-center gap-2 rounded-lg border p-2 opacity-80"
            data-testid={`connect-friend-request-sent-${request.id}`}
          >
            <span
              class="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground"
              aria-hidden="true">{initialOf(request.addressee.displayName)}</span
            >
            <div class="min-w-0 flex-1">
              <p class="truncate text-sm text-muted-foreground">
                {t('contacts.friendRequestOutgoing', { name: request.addressee.displayName })}
              </p>
              {#if request.message.trim() !== ''}
                <p class="truncate text-xs text-muted-foreground">{request.message}</p>
              {/if}
            </div>
            <span class="shrink-0 text-[11px] text-muted-foreground">
              {t('contacts.friendRequestPending')}
            </span>
          </div>
        {/each}
      </div>
    {/if}
  {/if}

  <!-- 添加好友确认：可选验证消息（≤200 字）。 -->
  <Dialog
    open={addTarget !== null}
    onOpenChange={(open) => {
      if (!open && !sendPending) addTarget = null;
    }}
  >
    <DialogContent class="max-w-sm" data-testid="connect-friend-request-dialog">
      <DialogHeader>
        <DialogTitle>
          {t('contacts.friendRequestDialogTitle', { name: addTarget?.displayName ?? '' })}
        </DialogTitle>
      </DialogHeader>
      <textarea
        class="min-h-20 w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm outline-none focus-visible:border-ring"
        placeholder={t('friends.requestMessagePlaceholder')}
        value={addMessage}
        oninput={(event) => (addMessage = event.currentTarget.value)}
        disabled={sendPending}
        data-testid="connect-friend-request-message"></textarea>
      <p
        class="text-right text-[11px] {addMessageTooLong
          ? 'text-destructive'
          : 'text-muted-foreground'}"
        data-testid="connect-friend-request-count"
      >
        {addMessageLength}/200
      </p>
      <DialogFooter>
        <Button
          variant="outline"
          disabled={sendPending}
          onclick={() => (addTarget = null)}
          data-testid="connect-friend-request-cancel"
        >
          {t('contacts.cancel')}
        </Button>
        <Button
          disabled={sendPending || addMessageTooLong}
          onclick={() => void confirmAddFriend()}
          data-testid="connect-friend-request-send"
        >
          {#if sendPending}
            <Loader2 class="size-4 animate-spin" aria-hidden="true" />
          {/if}
          {t('friends.sendRequest')}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</div>
