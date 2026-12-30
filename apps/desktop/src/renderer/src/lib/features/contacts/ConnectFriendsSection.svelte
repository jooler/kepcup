<script lang="ts">
  import { onDestroy } from 'svelte';
  import { Check, Loader2, Plus, Search, UserPlus, X } from '@lucide/svelte';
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
  import {
    MAX_USER_SEARCH_LENGTH,
    MIN_USER_SEARCH_LENGTH,
    preventSearchSubmitOnEnter,
  } from '$lib/features/connect-im/connect-im-users';
  import { connectContacts } from './connect-contacts.svelte';
  import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
  import { contactDisplayNameForUser, contactInitial } from './contact-edit';
  import { connectFriendRequests } from './connect-friend-requests.svelte';
  import { ConnectFriendsController, defaultConnectFriendsDeps } from './connect-friends.svelte';

  /**
   * 通讯录「真人联系人」tab 的添加好友入口与好友请求条目：
   * - 列表顶部右侧圆形「+」按钮打开搜索注册用户对话框（输入用户名或手机号 →
   *   `searchImUsers`）；结果行右侧「加好友」按钮弹出好友申请对话框（可选验证消息
   *   ≤200 字）→ `createImFriendRequest`；
   * - 搜索对话框与好友申请对话框同一时刻只开一个（申请对话框打开时搜索让位，取消 /
   *   Esc 后回到搜索结果），避免嵌套 modal 的焦点 / Esc 冲突；
   * - 交互逻辑（排除自己 / 已有联系人、发送 / 同意 / 拒绝流程与 toast）在
   *   `ConnectFriendsController`（connect-friends.svelte.ts）里，方便行为单测；
   * - 好友请求条目（收到的待处理 + 已发出的等待同意）放在真人联系人列表顶部；
   * - 发送返回 accepted 表示双方互发自动同意，按已同意刷新联系人列表。
   */

  const controller = new ConnectFriendsController(
    defaultConnectFriendsDeps({
      success: (message) => toast.success(message),
      error: (message) => toast.error(message),
    }),
  );
  const search = controller.search;
  onDestroy(() => search.dispose());

  $effect(() => {
    if (connectFriendRequests.status === 'idle') void connectFriendRequests.load();
  });

  const searchStatus = $derived(search.status);
  const visibleUsers = $derived(controller.visibleUsers);
  const sentTargetIds = $derived(controller.sentTargetIds);

  function handleInput(event: Event): void {
    search.setQuery((event.currentTarget as HTMLInputElement).value);
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!preventSearchSubmitOnEnter(event)) return;
    if (searchStatus === 'too-short' || searchStatus === 'too-long') return;
    search.retry();
  }

  function displayNameOf(user: { userId: string; displayName: string }): string {
    return contactDisplayNameForUser(
      connectContacts.contacts,
      user.userId,
      user.displayName,
      connectIm.selfUserId,
    );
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
    <!-- 列表顶部右侧圆形「+」：打开搜索注册用户对话框（用户名 / 手机号）。 -->
    <div class="flex items-center justify-end" data-testid="connect-friends-toolbar">
      <Button
        variant="outline"
        size="icon-sm"
        class="rounded-full"
        aria-label={t('friends.addFriend')}
        title={t('friends.addFriend')}
        onclick={() => controller.openSearch()}
        data-testid="connect-friends-search-open"
      >
        <Plus class="size-4" aria-hidden="true" />
      </Button>
    </div>

    {#if connectFriendRequests.status === 'loading'}
      <div
        class="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground"
        data-testid="connect-friends-loading"
      >
        <Loader2 class="size-3 animate-spin" aria-hidden="true" />
        {t('contacts.friendRequestsLoading')}
      </div>
    {/if}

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
              class="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-xs font-medium text-background"
              aria-hidden="true">{contactInitial(displayNameOf(request.requester))}</span
            >
            <div class="min-w-0 flex-1">
              <div class="flex min-w-0 items-center gap-1.5">
                <p class="truncate text-sm font-medium">
                  {displayNameOf(request.requester)}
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
              onclick={() => void controller.acceptRequest(request)}
              data-testid={`connect-friend-request-accept-${request.id}`}
            >
              <Check class="size-4" aria-hidden="true" />
              {t('friends.accept')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={connectFriendRequests.isPending(request.id)}
              onclick={() => void controller.rejectRequest(request)}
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
              class="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-xs font-medium text-background"
              aria-hidden="true">{contactInitial(displayNameOf(request.addressee))}</span
            >
            <div class="min-w-0 flex-1">
              <p class="truncate text-sm text-muted-foreground">
                {t('contacts.friendRequestOutgoing', { name: displayNameOf(request.addressee) })}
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

  <!-- 搜索注册用户（点击「+」打开）：输入用户名或手机号，结果行右侧「加好友」。 -->
  <Dialog
    open={controller.searchDialogOpen}
    onOpenChange={(open) => {
      if (!open) controller.closeSearch();
    }}
  >
    <DialogContent class="max-w-sm" data-testid="connect-friends-search-dialog">
      <DialogHeader>
        <DialogTitle>{t('friends.addFriend')}</DialogTitle>
      </DialogHeader>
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
          <p
            class="px-1 text-[11px] text-muted-foreground"
            data-testid="connect-friends-search-hint"
          >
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
          <ul
            class="max-h-64 space-y-1 overflow-y-auto"
            data-testid="connect-friends-search-results"
          >
            {#each visibleUsers as user (user.userId)}
              {@const alreadySent = sentTargetIds.has(user.userId)}
              <li class="flex items-center gap-3 rounded-lg border p-2">
                <span
                  class="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-xs font-medium text-background"
                  aria-hidden="true">{contactInitial(displayNameOf(user))}</span
                >
                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm">{displayNameOf(user)}</p>
                  {#if user.phoneMasked}
                    <p class="truncate text-xs text-muted-foreground">{user.phoneMasked}</p>
                  {/if}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={alreadySent || connectFriendRequests.isPending(user.userId)}
                  onclick={() => controller.openAddDialog(user)}
                  data-testid={`connect-friend-add-${user.userId}`}
                >
                  <UserPlus class="size-4" aria-hidden="true" />
                  {alreadySent
                    ? t('contacts.friendRequestAlreadySent')
                    : t('friends.requestAction')}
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
    </DialogContent>
  </Dialog>

  <!-- 添加好友确认：可选验证消息（≤200 字）。 -->
  <Dialog
    open={controller.addTarget !== null}
    onOpenChange={(open) => {
      if (!open && !controller.sendPending) controller.addTarget = null;
    }}
  >
    <DialogContent class="max-w-sm" data-testid="connect-friend-request-dialog">
      <DialogHeader>
        <DialogTitle>
          {t('contacts.friendRequestDialogTitle', {
            name: controller.addTarget === null ? '' : displayNameOf(controller.addTarget),
          })}
        </DialogTitle>
      </DialogHeader>
      <textarea
        class="min-h-20 w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm outline-none focus-visible:border-ring"
        placeholder={t('friends.requestMessagePlaceholder')}
        value={controller.addMessage}
        oninput={(event) => (controller.addMessage = event.currentTarget.value)}
        disabled={controller.sendPending}
        data-testid="connect-friend-request-message"></textarea>
      <p
        class="text-right text-[11px] {controller.addMessageTooLong
          ? 'text-destructive'
          : 'text-muted-foreground'}"
        data-testid="connect-friend-request-count"
      >
        {controller.addMessageLength}/200
      </p>
      <DialogFooter>
        <Button
          variant="outline"
          disabled={controller.sendPending}
          onclick={() => (controller.addTarget = null)}
          data-testid="connect-friend-request-cancel"
        >
          {t('contacts.cancel')}
        </Button>
        <Button
          disabled={controller.sendPending || controller.addMessageTooLong}
          onclick={() => void controller.confirmAddFriend()}
          data-testid="connect-friend-request-send"
        >
          {#if controller.sendPending}
            <Loader2 class="size-4 animate-spin" aria-hidden="true" />
          {/if}
          {t('friends.sendRequest')}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</div>
