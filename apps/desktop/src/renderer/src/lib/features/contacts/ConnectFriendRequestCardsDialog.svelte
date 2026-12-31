<script lang="ts">
  import type { ImFriendRequest } from '@kepcup/chat-store';
  import { Check, Loader2, X } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { Dialog, DialogContent, DialogHeader, DialogTitle } from '$lib/components/ui/dialog';
  import MemberAvatar from '$lib/features/team/MemberAvatar.svelte';
  import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
  import { connectContacts } from './connect-contacts.svelte';
  import { connectFriendRequests } from './connect-friend-requests.svelte';
  import {
    friendRequestDialogShouldAutoClose,
    friendRequestRequesterView,
    friendRequestStackSnapshot,
  } from './connect-friend-request-stack';

  /**
   * 「收到好友请求」叠加卡片弹框（左栏顶部入口打开）：收到的待处理好友请求按卡片
   * 堆叠展示，最上面一张可操作（请求者头像 / 名称 / 验证消息 + 接受 / 拒绝）。
   * 处理一个（成功后从 `connectFriendRequests.received` 移除）就换下一张，全部处理完
   * 自动关闭；在途时按钮禁用防重复点击，失败保留卡片并弹错误提示可重试。
   */
  let { open = $bindable(false) }: { open?: boolean } = $props();

  const stack = $derived(
    friendRequestStackSnapshot(connectFriendRequests.received, (id) =>
      connectFriendRequests.isPending(id),
    ),
  );
  const pending = $derived(stack.pending);
  const current = $derived(stack.current);
  const stackLayers = $derived(stack.layers);

  const requesterView = $derived(
    current === null
      ? null
      : friendRequestRequesterView(
          connectContacts.contacts,
          current.requester,
          connectIm.selfUserId ?? connectContacts.selfUserId,
        ),
  );
  const actionPending = $derived(stack.actionPending);

  // 全部处理完（列表清空）自动关闭弹框；没有待处理请求时也不会停留空弹框。
  $effect(() => {
    if (friendRequestDialogShouldAutoClose(open, stack.pending)) open = false;
  });

  function nameOf(request: ImFriendRequest): string {
    return friendRequestRequesterView(
      connectContacts.contacts,
      request.requester,
      connectIm.selfUserId ?? connectContacts.selfUserId,
    ).name;
  }

  async function acceptCurrent(): Promise<void> {
    const request = current;
    if (request === null || actionPending) return;
    const name = nameOf(request);
    const ok = await connectFriendRequests.acceptRequest(request.id);
    if (!ok) {
      toast.error(connectFriendRequests.lastError ?? t('contacts.errFriendRequestFailed'));
      return;
    }
    toast.success(t('contacts.friendRequestAccepted', { name }));
    void connectContacts.load({ silent: true });
  }

  async function rejectCurrent(): Promise<void> {
    const request = current;
    if (request === null || actionPending) return;
    const name = nameOf(request);
    const ok = await connectFriendRequests.rejectRequest(request.id);
    if (!ok) {
      toast.error(connectFriendRequests.lastError ?? t('contacts.errFriendRequestFailed'));
      return;
    }
    toast.success(t('contacts.friendRequestRejected', { name }));
  }
</script>

<Dialog bind:open>
  <DialogContent class="max-w-sm" data-testid="connect-friend-requests-dialog">
    <DialogHeader>
      <DialogTitle>{t('contacts.friendRequestsDialogTitle')}</DialogTitle>
      <p class="text-xs text-muted-foreground" data-testid="connect-friend-requests-progress">
        {t('contacts.friendRequestsBadge', { count: pending.length })}
      </p>
    </DialogHeader>
    {#if current !== null && requesterView !== null}
      <div class="relative px-1 pt-3 pb-1" data-testid="connect-friend-request-stack">
        {#if stackLayers >= 2}
          <div
            class="pointer-events-none absolute inset-x-6 top-0 h-full rounded-xl border bg-muted/50"
            aria-hidden="true"
            data-testid="connect-friend-request-stack-layer"
          ></div>
        {/if}
        {#if stackLayers >= 1}
          <div
            class="pointer-events-none absolute inset-x-3 top-1.5 h-full rounded-xl border bg-card shadow-sm"
            aria-hidden="true"
            data-testid="connect-friend-request-stack-layer"
          ></div>
        {/if}
        <div
          class="relative rounded-xl border bg-background p-4 shadow-md"
          data-testid={`connect-friend-request-card-${current.id}`}
        >
          <div class="flex min-w-0 items-center gap-3">
            <MemberAvatar
              name={requesterView.name}
              avatar={requesterView.avatar}
              class="size-10"
              testId="connect-friend-request-avatar"
            />
            <p
              class="min-w-0 flex-1 truncate text-sm font-medium"
              data-testid="connect-friend-request-name"
            >
              {requesterView.name}
            </p>
          </div>
          {#if current.message.trim() !== ''}
            <p
              class="mt-3 rounded-lg bg-muted/50 px-3 py-2 text-sm break-words whitespace-pre-wrap"
              data-testid="connect-friend-request-message"
            >
              {current.message}
            </p>
          {:else}
            <p
              class="mt-3 text-xs text-muted-foreground"
              data-testid="connect-friend-request-no-message"
            >
              {t('contacts.friendRequestNoMessage')}
            </p>
          {/if}
          <div class="mt-4 flex items-center justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={actionPending}
              onclick={() => void rejectCurrent()}
              data-testid={`connect-friend-request-reject-${current.id}`}
            >
              <X class="size-4" aria-hidden="true" />
              {t('friends.decline')}
            </Button>
            <Button
              size="sm"
              disabled={actionPending}
              onclick={() => void acceptCurrent()}
              data-testid={`connect-friend-request-accept-${current.id}`}
            >
              {#if actionPending}
                <Loader2 class="size-4 animate-spin" aria-hidden="true" />
              {:else}
                <Check class="size-4" aria-hidden="true" />
              {/if}
              {t('friends.accept')}
            </Button>
          </div>
        </div>
      </div>
    {/if}
  </DialogContent>
</Dialog>
