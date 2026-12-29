<script lang="ts">
  import type { ConversationRecord, ImUserSummary, MemberRecord } from '@kepcup/chat-store';
  import { LogOut, UserPlus, X } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { connectIm } from './connect-im.svelte';
  import ConnectUserSearch from './ConnectUserSearch.svelte';
  import { groupPermissions, removeSelectedUser, toggleSelectedUser } from './connect-im-users';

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

  const perms = $derived(groupPermissions(conversation, members, selfUserId));
  const activeMembers = $derived(members.filter((member) => member.status === 'active'));
  const activeMemberIds = $derived(activeMembers.map((member) => member.userId));

  let titleDraft = $state('');
  let announcementDraft = $state('');
  let initializedFor = '';
  let busy = $state<string | null>(null);
  let inviteSelected = $state<ImUserSummary[]>([]);
  let confirmAction = $state<{ kind: 'remove' | 'transfer' | 'leave'; userId?: string } | null>(
    null,
  );

  $effect(() => {
    const id = conversation.conversationId;
    if (id === initializedFor) return;
    initializedFor = id;
    titleDraft = conversation.title;
    announcementDraft = conversation.announcement ?? '';
    inviteSelected = [];
    confirmAction = null;
    busy = null;
  });

  function memberName(member: MemberRecord): string {
    if (member.displayName !== null && member.displayName.trim() !== '') return member.displayName;
    if (selfUserId !== null && member.userId === selfUserId) return t('connectIm.selfLabel');
    return member.userId;
  }

  function roleLabel(role: string): string {
    if (role === 'owner') return t('connectIm.roleOwner');
    if (role === 'admin') return t('connectIm.roleAdmin');
    return t('connectIm.roleMember');
  }

  function confirmTarget(): MemberRecord | null {
    const userId = confirmAction?.userId;
    if (userId === undefined) return null;
    return activeMembers.find((member) => member.userId === userId) ?? null;
  }

  const confirmMessage = $derived.by(() => {
    if (confirmAction === null) return '';
    if (confirmAction.kind === 'leave') {
      return perms.isOwner && activeMembers.length > 1
        ? t('connectIm.groupConfirmLeaveOwner')
        : t('connectIm.groupConfirmLeave');
    }
    const target = confirmTarget();
    if (target === null) return '';
    const name = memberName(target);
    return confirmAction.kind === 'transfer'
      ? t('connectIm.groupConfirmTransfer', { name })
      : t('connectIm.groupConfirmRemove', { name });
  });

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : t('connectIm.actionFailed');
  }

  async function runAction(
    key: string,
    action: () => Promise<void>,
    successMessage?: string,
  ): Promise<void> {
    if (busy !== null) return;
    busy = key;
    try {
      await action();
      confirmAction = null;
      if (successMessage !== undefined) toast.success(successMessage);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      busy = null;
    }
  }

  function saveInfo(): void {
    const patch: { title?: string; announcement?: string } = {};
    const nextTitle = titleDraft.trim();
    const nextAnnouncement = announcementDraft.trim();
    if (nextTitle !== conversation.title) patch.title = nextTitle;
    if (nextAnnouncement !== (conversation.announcement ?? '')) {
      patch.announcement = nextAnnouncement;
    }
    if (patch.title === undefined && patch.announcement === undefined) return;
    void runAction(
      'info',
      () => connectIm.updateGroupInfo(conversation.conversationId, patch),
      t('connectIm.groupInfoSaved'),
    );
  }

  function toggleInvite(user: ImUserSummary): void {
    inviteSelected = toggleSelectedUser(inviteSelected, user);
  }

  function removeInvite(userId: string): void {
    inviteSelected = removeSelectedUser(inviteSelected, userId);
  }

  function submitInvite(): void {
    const ids = inviteSelected.map((user) => user.userId);
    if (ids.length === 0) return;
    void runAction(
      'invite',
      async () => {
        await connectIm.addGroupMembers(conversation.conversationId, ids);
        inviteSelected = [];
      },
      t('connectIm.groupInviteDone'),
    );
  }

  function toggleAdminRole(member: MemberRecord): void {
    const nextRole = member.role === 'admin' ? 'member' : 'admin';
    void runAction(
      `role:${member.userId}`,
      () => connectIm.setMemberRole(conversation.conversationId, member.userId, nextRole),
      t('connectIm.groupRoleUpdated'),
    );
  }

  function confirmCurrentAction(): void {
    const action = confirmAction;
    if (action === null) return;
    if (action.kind === 'leave') {
      void runAction(
        'leave',
        async () => {
          await connectIm.leaveGroup(conversation.conversationId);
          onclose();
        },
        t('connectIm.groupLeft'),
      );
      return;
    }
    const userId = action.userId;
    if (userId === undefined) return;
    if (action.kind === 'transfer') {
      void runAction(
        `transfer:${userId}`,
        () => connectIm.transferGroupOwner(conversation.conversationId, userId),
        t('connectIm.groupOwnerTransferred'),
      );
      return;
    }
    void runAction(
      `remove:${userId}`,
      () => connectIm.removeGroupMember(conversation.conversationId, userId),
      t('connectIm.groupMemberRemoved'),
    );
  }
</script>

<aside
  class="absolute inset-y-0 right-0 z-40 flex w-80 max-w-full flex-col border-l bg-background shadow-lg"
  data-testid="connect-im-group-panel"
  aria-label={t('connectIm.groupManage')}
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
          bind:value={titleDraft}
          disabled={!perms.canEditInfo || busy !== null}
          maxlength="64"
          data-testid="connect-im-group-info-title"
        />
      </label>
      <label class="block space-y-1 text-xs">
        <span class="text-muted-foreground">{t('connectIm.groupAnnouncementLabel')}</span>
        <textarea
          class="min-h-16 w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-xs outline-none focus-visible:border-ring disabled:opacity-60"
          bind:value={announcementDraft}
          disabled={!perms.canEditInfo || busy !== null}
          maxlength="500"
          placeholder={t('connectIm.groupAnnouncementPlaceholder')}
          data-testid="connect-im-group-info-announcement"></textarea>
      </label>
      {#if perms.canEditInfo}
        <div class="flex justify-end">
          <Button
            size="xs"
            disabled={busy !== null}
            onclick={saveInfo}
            data-testid="connect-im-group-info-save"
          >
            {busy === 'info' ? t('connectIm.saving') : t('connectIm.save')}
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
          <li
            class="rounded-md border px-2 py-1.5"
            data-testid="connect-im-group-member"
            data-user-id={member.userId}
            data-role={member.role}
          >
            <div class="flex items-center gap-2">
              <span
                class="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-medium text-muted-foreground"
                aria-hidden="true"
              >
                {memberName(member).slice(0, 1).toUpperCase()}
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
              {#if perms.canChangeRole(member)}
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy !== null}
                  onclick={() => toggleAdminRole(member)}
                  data-testid="connect-im-group-member-role-toggle"
                >
                  {member.role === 'admin' ? t('connectIm.revokeAdmin') : t('connectIm.makeAdmin')}
                </Button>
              {/if}
              {#if perms.canTransferOwner(member)}
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy !== null}
                  onclick={() => (confirmAction = { kind: 'transfer', userId: member.userId })}
                  data-testid="connect-im-group-member-transfer"
                >
                  {t('connectIm.transferOwner')}
                </Button>
              {/if}
              {#if perms.canRemove(member)}
                <Button
                  size="xs"
                  variant="ghost"
                  class="text-destructive"
                  disabled={busy !== null}
                  onclick={() => (confirmAction = { kind: 'remove', userId: member.userId })}
                  data-testid="connect-im-group-member-remove"
                >
                  {t('connectIm.removeMember')}
                </Button>
              {/if}
              {#if isSelf && !perms.canChangeRole(member) && !perms.canRemove(member)}
                <span class="text-[10px] text-muted-foreground">{t('connectIm.selfLabel')}</span>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    </section>

    {#if perms.canInvite}
      <section class="space-y-2">
        <h3 class="text-xs font-medium text-muted-foreground">
          {t('connectIm.groupInviteSection')}
        </h3>
        <ConnectUserSearch
          multiple
          selected={inviteSelected}
          excludeUserIds={activeMemberIds}
          onselect={toggleInvite}
          testidPrefix="connect-im-group-invite-search"
        />
        {#if inviteSelected.length > 0}
          <div class="flex flex-wrap gap-1" data-testid="connect-im-group-invite-selected">
            {#each inviteSelected as user (user.userId)}
              <span
                class="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px]"
              >
                {user.displayName}
                <button
                  type="button"
                  class="rounded-full p-0.5 hover:bg-accent"
                  aria-label={t('connectIm.removeSelectedUser', { name: user.displayName })}
                  onclick={() => removeInvite(user.userId)}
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
            disabled={busy !== null || inviteSelected.length === 0}
            onclick={submitInvite}
            data-testid="connect-im-group-invite-submit"
          >
            <UserPlus class="size-3.5" aria-hidden="true" />
            {busy === 'invite' ? t('connectIm.saving') : t('connectIm.inviteMembers')}
          </Button>
        </div>
      </section>
    {/if}

    {#if confirmAction !== null}
      <div
        class="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs"
        data-testid="connect-im-group-confirm"
      >
        <p class="text-muted-foreground">{confirmMessage}</p>
        <div class="flex justify-end gap-1.5">
          <Button
            size="xs"
            variant="ghost"
            disabled={busy !== null}
            onclick={() => (confirmAction = null)}
            data-testid="connect-im-group-confirm-cancel"
          >
            {t('connectIm.cancel')}
          </Button>
          <Button
            size="xs"
            variant="destructive"
            disabled={busy !== null}
            onclick={confirmCurrentAction}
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
          disabled={busy !== null}
          onclick={() => (confirmAction = { kind: 'leave' })}
          data-testid="connect-im-group-leave"
        >
          <LogOut class="size-3.5" aria-hidden="true" />
          {t('connectIm.leaveGroup')}
        </Button>
      </section>
    {/if}
  </div>
</aside>
