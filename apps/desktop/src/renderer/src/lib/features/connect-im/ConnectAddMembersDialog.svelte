<script lang="ts">
  import type { ImUserSummary } from '@kepcup/chat-store';
  import { Loader2, X } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { connectContacts } from '../contacts/connect-contacts.svelte';
  import { contactDisplayNameForUser } from '../contacts/contact-edit';
  import { connectIm } from './connect-im.svelte';
  import ConnectUserSearch from './ConnectUserSearch.svelte';
  import { registerConnectOverlayEscape } from './connect-im-escape';

  let {
    mode,
    excludeUserIds,
    onclose,
    onconfirm,
  }: {
    mode: 'create-group' | 'add-members';
    excludeUserIds: string[];
    onclose: () => void;
    onconfirm: (users: ImUserSummary[]) => Promise<void>;
  } = $props();

  let selected = $state<ImUserSummary[]>([]);
  let submitting = $state(false);

  const title = $derived(
    mode === 'create-group'
      ? t('connectIm.selectGroupMembersTitle')
      : t('connectIm.addMembersTitle'),
  );
  const confirmLabel = $derived(
    mode === 'create-group' ? t('connectIm.create') : t('connectIm.inviteMembers'),
  );

  function userName(user: ImUserSummary): string {
    return contactDisplayNameForUser(
      connectContacts.contacts,
      user.userId,
      user.displayName,
      connectIm.selfUserId,
    );
  }

  function toggle(user: ImUserSummary): void {
    if (selected.some((item) => item.userId === user.userId)) {
      selected = selected.filter((item) => item.userId !== user.userId);
    } else {
      selected = [...selected, user];
    }
  }

  function remove(userId: string): void {
    selected = selected.filter((item) => item.userId !== userId);
  }

  async function confirm(): Promise<void> {
    if (submitting || selected.length === 0) return;
    submitting = true;
    try {
      await onconfirm(selected);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('common.actionFailed'));
    } finally {
      submitting = false;
    }
  }

  // 与群管理面板 / 灯箱同套 Esc 仲裁：Esc 关闭对话框（提交在途时不关闭）。
  $effect(() => {
    return registerConnectOverlayEscape(() => {
      if (!submitting) onclose();
    });
  });
</script>

<div
  class="absolute inset-0 z-40 flex items-center justify-center p-4"
  role="dialog"
  aria-modal="true"
  aria-label={title}
  data-testid="connect-im-add-members-dialog"
  data-mode={mode}
>
  <button
    type="button"
    class="absolute inset-0 cursor-default bg-background/60"
    tabindex="-1"
    aria-hidden="true"
    onclick={() => {
      if (!submitting) onclose();
    }}
    data-testid="connect-im-add-members-backdrop"
  ></button>
  <div
    class="relative flex max-h-full w-full max-w-sm flex-col gap-3 rounded-lg border bg-popover p-3 shadow-lg"
  >
    <div class="flex items-center justify-between gap-2">
      <h3 class="min-w-0 truncate text-sm font-medium">{title}</h3>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t('connectIm.close')}
        title={t('connectIm.close')}
        disabled={submitting}
        onclick={() => {
          if (!submitting) onclose();
        }}
        data-testid="connect-im-add-members-close"
      >
        <X class="size-4" aria-hidden="true" />
      </Button>
    </div>

    <p class="text-[11px] text-muted-foreground" data-testid="connect-im-add-members-hint">
      {t('connectIm.memberPickHint')}
    </p>

    {#if connectIm.searchUsersAvailable}
      <div class="space-y-1 text-xs">
        <span class="text-muted-foreground">{t('connectIm.findUserLabel')}</span>
        <ConnectUserSearch
          multiple
          {selected}
          {excludeUserIds}
          onselect={toggle}
          testidPrefix="connect-im-add-members-search"
        />
      </div>
    {:else}
      <p class="text-[11px] text-muted-foreground" data-testid="connect-im-add-members-unavailable">
        {t('connectIm.searchUnavailableRestart')}
      </p>
    {/if}

    {#if selected.length > 0}
      <div
        class="flex max-h-24 flex-wrap gap-1 overflow-y-auto"
        data-testid="connect-im-add-members-selected"
      >
        {#each selected as user (user.userId)}
          <span
            class="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px]"
            data-testid="connect-im-add-members-selected-item"
            data-user-id={user.userId}
          >
            {userName(user)}
            <button
              type="button"
              class="rounded-full p-0.5 hover:bg-accent"
              aria-label={t('connectIm.removeSelectedUser', { name: userName(user) })}
              onclick={() => remove(user.userId)}
              data-testid="connect-im-add-members-selected-remove"
            >
              <X class="size-3" aria-hidden="true" />
            </button>
          </span>
        {/each}
      </div>
    {/if}

    <div class="flex items-center justify-end gap-1.5">
      <Button size="xs" type="button" variant="ghost" disabled={submitting} onclick={onclose}>
        {t('connectIm.cancel')}
      </Button>
      <Button
        size="xs"
        type="button"
        disabled={selected.length === 0 || submitting}
        onclick={() => void confirm()}
        data-testid="connect-im-add-members-confirm"
      >
        {#if submitting}
          <Loader2 class="size-3 animate-spin" aria-hidden="true" />
        {/if}
        {confirmLabel}
      </Button>
    </div>
  </div>
</div>
