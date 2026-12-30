<script lang="ts">
  import type { ConversationRecord, ImUserSummary, MemberRecord } from '@kepcup/chat-store';
  import { LogOut, UserPlus, X } from '@lucide/svelte';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { connectContacts } from '../contacts/connect-contacts.svelte';
  import { contactDisplayNameForUser, contactInitial } from '../contacts/contact-edit';
  import { connectIm } from './connect-im.svelte';
  import ConnectUserSearch from './ConnectUserSearch.svelte';
  import { GroupPanelController } from './connect-im-group-panel.svelte';
  import { groupPermissions, memberActionsFor } from './connect-im-users';
  import { registerConnectGroupPanelEscape } from './connect-im-escape';

  let {
    conversation,
    members,
    selfUserId,
    onclose,
  }: {
    conversation: ConversationRecord;
    members: MemberRecord[];
    selfUserId: string | null;
    onclose: () => void;
  } = $props();

  let panelEl = $state<HTMLElement | null>(null);
  let previouslyFocused: HTMLElement | null = null;

  const controller = new GroupPanelController({
    actions: {
      updateGroupInfo: (conversationId, patch) => connectIm.updateGroupInfo(conversationId, patch),
      addGroupMembers: (conversationId, userIds) =>
        connectIm.addGroupMembers(conversationId, userIds),
      removeGroupMember: (conversationId, userId) =>
        connectIm.removeGroupMember(conversationId, userId),
      setMemberRole: (conversationId, userId, role) =>
        connectIm.setMemberRole(conversationId, userId, role),
      transferGroupOwner: (conversationId, userId) =>
        connectIm.transferGroupOwner(conversationId, userId),
      leaveGroup: (conversationId) => connectIm.leaveGroup(conversationId),
    },
    notify: {
      success: (message) => toast.success(message),
      error: (message) => toast.error(message),
    },
    onClose: () => onclose(),
  });

  const perms = $derived(groupPermissions(conversation, members, selfUserId));
  const activeMembers = $derived(members.filter((member) => member.status === 'active'));
  const activeMemberIds = $derived(activeMembers.map((member) => member.userId));

  // 同一会话的远端更新同步未修改的草稿；切换会话重置。
  $effect(() => {
    const current = conversation;
    untrack(() => controller.syncConversation(current));
  });

  onMount(() => {
    if (typeof document !== 'undefined') {
      const active = document.activeElement;
      previouslyFocused = active instanceof HTMLElement ? active : null;
    }
    panelEl?.focus();
  });

  onDestroy(() => {
    controller.dispose();
    if (previouslyFocused !== null && previouslyFocused.isConnected) {
      previouslyFocused.focus();
    }
  });

  // 群管理面板在 z-40 层：Esc 走全局仲裁，只关最上层（如更上层的图片灯箱）；有确认条先取消确认条。
  $effect(() => {
    return registerConnectGroupPanelEscape({
      hasConfirm: () => controller.confirmAction !== null,
      cancelConfirm: () => controller.cancelConfirm(),
      close: () => onclose(),
    });
  });

  function memberName(member: MemberRecord): string {
    if (selfUserId !== null && member.userId === selfUserId) {
      if (member.displayName !== null && member.displayName.trim() !== '')
        return member.displayName;
      return t('connectIm.selfLabel');
    }
    const fallback =
      member.displayName !== null && member.displayName.trim() !== ''
        ? member.displayName
        : member.userId;
    return contactDisplayNameForUser(connectContacts.contacts, member.userId, fallback, selfUserId);
  }

  function roleLabel(role: string): string {
    if (role === 'owner') return t('connectIm.roleOwner');
    if (role === 'admin') return t('connectIm.roleAdmin');
    return t('connectIm.roleMember');
  }

  function confirmTarget(): MemberRecord | null {
    const userId = controller.confirmAction?.userId;
    if (userId === undefined) return null;
    return activeMembers.find((member) => member.userId === userId) ?? null;
  }

  const confirmMessage = $derived.by(() => {
    const action = controller.confirmAction;
    if (action === null) return '';
    if (action.kind === 'leave') {
      return perms.isOwner && activeMembers.length > 1
        ? t('connectIm.groupConfirmLeaveOwner')
        : t('connectIm.groupConfirmLeave');
    }
    const target = confirmTarget();
    if (target === null) return '';
    const name = memberName(target);
    return action.kind === 'transfer'
      ? t('connectIm.groupConfirmTransfer', { name })
      : t('connectIm.groupConfirmRemove', { name });
  });

  function toggleInvite(user: ImUserSummary): void {
    controller.toggleInvite(user);
  }
</script>

<div
  bind:this={panelEl}
  role="dialog"
  aria-label={t('connectIm.groupManage')}
  tabindex="-1"
  class="absolute inset-y-0 right-0 z-40 flex w-80 max-w-full flex-col border-l bg-background shadow-lg outline-none"
  data-testid="connect-im-group-panel"
>
  <header class="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-3">
    <h2 class="min-w-0 truncate text-sm font-medium">{t('connectIm.groupManage')}</h2>
    <Button
      size="icon-sm"
      variant="ghost"
      aria-label={t('connectIm.close')}
      title={t('connectIm.close')}
      onclick={onclose}
      data-testid="connect-im-group-close"
    >
      <X class="size-4" aria-hidden="true" />
    </Button>
  </header>

  <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
    <section class="space-y-2">
      <h3 class="text-xs font-medium text-muted-foreground">{t('connectIm.groupInfoSection')}</h3>
      <label class="block space-y-1 text-xs">
        <span class="text-muted-foreground">{t('connectIm.groupTitleLabel')}</span>
        <input
          class="h-8 w-full rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:border-ring disabled:opacity-60"
          value={controller.titleDraft}
          oninput={(event) => (controller.titleDraft = event.currentTarget.value)}
          disabled={!perms.canEditInfo || controller.busy !== null}
          maxlength="64"
          data-testid="connect-im-group-info-title"
        />
      </label>
      <label class="block space-y-1 text-xs">
        <span class="text-muted-foreground">{t('connectIm.groupAnnouncementLabel')}</span>
        <textarea
          class="min-h-16 w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-xs outline-none focus-visible:border-ring disabled:opacity-60"
          value={controller.announcementDraft}
          oninput={(event) => (controller.announcementDraft = event.currentTarget.value)}
          disabled={!perms.canEditInfo || controller.busy !== null}
          maxlength="500"
          placeholder={t('connectIm.groupAnnouncementPlaceholder')}
          data-testid="connect-im-group-info-announcement"></textarea>
      </label>
      {#if perms.canEditInfo}
        <div class="flex justify-end">
          <Button
            size="xs"
            disabled={controller.busy !== null}
            onclick={() => void controller.saveInfo(conversation)}
            data-testid="connect-im-group-info-save"
          >
            {controller.busy === 'info' ? t('connectIm.saving') : t('connectIm.save')}
          </Button>
        </div>
      {/if}
    </section>

    <section class="space-y-2">
      <h3 class="text-xs font-medium text-muted-foreground">
        {t('connectIm.groupMembersSection', { count: activeMembers.length })}
      </h3>
      <ul class="space-y-1" data-testid="connect-im-group-members">
        {#each activeMembers as member (member.userId)}
          {@const isSelf = selfUserId !== null && member.userId === selfUserId}
          {@const actions = memberActionsFor(perms, member, selfUserId)}
          <li
            class="rounded-md border px-2 py-1.5"
            data-testid="connect-im-group-member"
            data-user-id={member.userId}
            data-role={member.role}
          >
            <div class="flex items-center gap-2">
              <span
                class="flex size-7 shrink-0 items-center justify-center rounded-full bg-foreground text-[11px] font-medium text-background"
                aria-hidden="true"
              >
                {contactInitial(memberName(member))}
              </span>
              <span class="min-w-0 flex-1 truncate text-xs font-medium">
                {memberName(member)}
              </span>
              <span
                class={[
                  'shrink-0 rounded px-1.5 py-0.5 text-[10px]',
                  member.role === 'owner'
                    ? 'bg-primary/10 text-primary'
                    : member.role === 'admin'
                      ? 'bg-accent text-accent-foreground'
                      : 'bg-muted text-muted-foreground',
                ]}
                data-testid="connect-im-group-member-role"
              >
                {roleLabel(member.role)}
              </span>
            </div>
            <div class="mt-1.5 flex flex-wrap items-center justify-end gap-1">
              {#if actions.canChangeRole}
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={controller.busy !== null}
                  onclick={() => controller.toggleAdminRole(member)}
                  data-testid="connect-im-group-member-role-toggle"
                >
                  {member.role === 'admin' ? t('connectIm.revokeAdmin') : t('connectIm.makeAdmin')}
                </Button>
              {/if}
              {#if actions.canTransferOwner}
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={controller.busy !== null}
                  onclick={() => controller.requestConfirm('transfer', member.userId)}
                  data-testid="connect-im-group-member-transfer"
                >
                  {t('connectIm.transferOwner')}
                </Button>
              {/if}
              {#if actions.canRemove}
                <Button
                  size="xs"
                  variant="ghost"
                  class="text-destructive"
                  disabled={controller.busy !== null}
                  onclick={() => controller.requestConfirm('remove', member.userId)}
                  data-testid="connect-im-group-member-remove"
                >
                  {t('connectIm.removeMember')}
                </Button>
              {/if}
              {#if actions.showSelfLabel && isSelf}
                <span class="text-[10px] text-muted-foreground">{t('connectIm.selfLabel')}</span>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    </section>

    {#if perms.canInvite && connectIm.searchUsersAvailable}
      <section class="space-y-2">
        <h3 class="text-xs font-medium text-muted-foreground">
          {t('connectIm.groupInviteSection')}
        </h3>
        <ConnectUserSearch
          multiple
          selected={controller.inviteSelected}
          excludeUserIds={activeMemberIds}
          onselect={toggleInvite}
          testidPrefix="connect-im-group-invite-search"
        />
        {#if controller.inviteSelected.length > 0}
          <div class="flex flex-wrap gap-1" data-testid="connect-im-group-invite-selected">
            {#each controller.inviteSelected as user (user.userId)}
              <span
                class="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px]"
              >
                {contactDisplayNameForUser(
                  connectContacts.contacts,
                  user.userId,
                  user.displayName,
                  selfUserId,
                )}
                <button
                  type="button"
                  class="rounded-full p-0.5 hover:bg-accent"
                  aria-label={t('connectIm.removeSelectedUser', {
                    name: contactDisplayNameForUser(
                      connectContacts.contacts,
                      user.userId,
                      user.displayName,
                      selfUserId,
                    ),
                  })}
                  onclick={() => controller.removeInvite(user.userId)}
                >
                  <X class="size-3" aria-hidden="true" />
                </button>
              </span>
            {/each}
          </div>
        {/if}
        <div class="flex justify-end">
          <Button
            size="xs"
            disabled={controller.busy !== null || controller.inviteSelected.length === 0}
            onclick={() => void controller.submitInvite()}
            data-testid="connect-im-group-invite-submit"
          >
            <UserPlus class="size-3.5" aria-hidden="true" />
            {controller.busy === 'invite' ? t('connectIm.saving') : t('connectIm.inviteMembers')}
          </Button>
        </div>
      </section>
    {:else if perms.canInvite}
      <section class="space-y-2">
        <h3 class="text-xs font-medium text-muted-foreground">
          {t('connectIm.groupInviteSection')}
        </h3>
        <p
          class="text-[11px] text-muted-foreground"
          data-testid="connect-im-group-invite-unavailable"
        >
          {t('connectIm.searchUnavailableRestart')}
        </p>
      </section>
    {/if}

    {#if controller.confirmAction !== null}
      <div
        class="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs"
        data-testid="connect-im-group-confirm"
      >
        <p class="text-muted-foreground">{confirmMessage}</p>
        <div class="flex justify-end gap-1.5">
          <Button
            size="xs"
            variant="ghost"
            disabled={controller.busy !== null}
            onclick={() => controller.cancelConfirm()}
            data-testid="connect-im-group-confirm-cancel"
          >
            {t('connectIm.cancel')}
          </Button>
          <Button
            size="xs"
            variant="destructive"
            disabled={controller.busy !== null}
            onclick={() => controller.confirmCurrentAction()}
            data-testid="connect-im-group-confirm-submit"
          >
            {t('connectIm.confirm')}
          </Button>
        </div>
      </div>
    {/if}

    {#if perms.canLeave}
      <section class="border-t pt-3">
        <Button
          size="xs"
          variant="ghost"
          class="w-full justify-start text-destructive"
          disabled={controller.busy !== null}
          onclick={() => controller.requestConfirm('leave')}
          data-testid="connect-im-group-leave"
        >
          <LogOut class="size-3.5" aria-hidden="true" />
          {t('connectIm.leaveGroup')}
        </Button>
      </section>
    {/if}
  </div>
</div>
