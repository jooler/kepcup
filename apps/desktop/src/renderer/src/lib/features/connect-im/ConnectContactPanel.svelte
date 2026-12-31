<script lang="ts">
  import type { ConversationRecord, MemberRecord } from '@kepcup/chat-store';
  import { untrack } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { shell } from '$lib/stores/shell.svelte';
  import ConnectAccountPanel from '$lib/features/settings/ConnectAccountPanel.svelte';
  import AvatarEditButton from '$lib/avatars/AvatarEditButton.svelte';
  import MemberAvatar from '../team/MemberAvatar.svelte';
  import { connectContacts } from '../contacts/connect-contacts.svelte';
  import {
    CONTACT_REMARK_AVATAR_MAX_BYTES,
    contactAvatarUrl,
    contactDisplayName,
    formatContactTagsInput,
    parseContactRemarkInput,
    resolveContactTagsDraft,
  } from '../contacts/contact-edit';
  import { connectIm } from './connect-im.svelte';
  import { directPeerOf } from './connect-im-format';

  /**
   * Connect 真人对话右栏内容（与数字员工对话的 MemberContactPanel 对应）：
   * - 1:1 会话：对端基础资料（备注头像优先的头像 / 备注名优先的显示名 / 原显示名 /
   *   标签 / 拉黑标记）+ 当前用户私有的备注名、备注头像与标签编辑（走 Connect 通讯录
   *   API `PUT /api/v1/im/contacts/{userId}/meta`，仅自己可见，`connectContacts.saveMeta`
   *   / `saveRemarkAvatar`）；点圆形头像即选图 → 裁切弹框 → 确认后立即保存备注头像
   *   （压到 128 KiB 以内），不影响对方公开头像；
   * - 自我会话：复用「设置 → 个人资料 → KepCup Connect」的 ConnectAccountPanel，展示并编辑
   *   自己在 KepCup Connect 上的账号资料（头像 / 昵称 / 简介，走 connectAccount 接口，
   *   保存后 connectIm.applyAccountProfile 同步左栏 / 头部药丸与成员快照）。
   * 备注头像（remarkAvatar）是仅当前用户可见的私有别名头像，优先于对方公开头像展示，
   * 清除后回落公开头像（契约见设计 71 §11.34）。
   */
  let {
    conversation,
    members,
  }: {
    conversation: ConversationRecord;
    members: readonly MemberRecord[];
  } = $props();

  const isSelf = $derived(conversation.type === 'self');
  const peer = $derived(directPeerOf(conversation, members, connectIm.selfUserId));
  const peerId = $derived(peer?.userId ?? null);
  const contact = $derived(peerId === null ? null : connectContacts.contactOf(peerId));

  // 打开面板即确保通讯录已拉取（备注 / 标签的来源）；同步版本变化时静默刷新，
  // 其它设备改了备注也能跟上。只读状态用 untrack，避免 load 写状态后再次触发。
  let lastSyncRevision = -1;
  $effect(() => {
    if (isSelf || peerId === null) return;
    const revision = connectIm.syncRevision;
    untrack(() => {
      if (connectContacts.status === 'idle') {
        void connectContacts.load();
        return;
      }
      if (connectContacts.status === 'ready' && revision !== lastSyncRevision) {
        lastSyncRevision = revision;
        void connectContacts.load({ silent: true });
      }
    });
  });

  const displayName = $derived(
    contact !== null
      ? contactDisplayName(contact)
      : (peer?.displayName ?? '').trim() || (peerId ?? '').slice(0, 8),
  );
  const avatar = $derived(contactAvatarUrl(contact, peer?.avatarUrl ?? null));
  const remark = $derived((contact?.remark ?? '').trim());
  const realName = $derived(
    remark.length > 0 && (contact?.displayName ?? '').trim().length > 0
      ? contact!.displayName.trim()
      : null,
  );
  const tags = $derived(contact?.tags ?? []);
  const blocked = $derived(contact?.blocked === true);
  const loading = $derived(
    peerId === null ||
      (contact === null &&
        (connectContacts.status === 'idle' || connectContacts.status === 'loading')),
  );
  const loadFailed = $derived(
    peerId !== null &&
      contact === null &&
      (connectContacts.status === 'error' || connectContacts.status === 'unavailable'),
  );
  const notInContacts = $derived(
    peerId !== null && contact === null && connectContacts.status === 'ready',
  );
  const unauthenticated = $derived(
    peerId !== null && contact === null && connectContacts.status === 'unauthenticated',
  );

  let remarkDraft = $state('');
  let tagsDraft = $state('');
  let tagsBaselineDraft = $state('');
  let tagsBaseline: string[] = [];
  /**
   * 草稿基线键（联系人 + 服务端备注名 / 标签）：切换联系人、保存成功或服务端同步到
   * 新备注 / 标签时重置；只上传备注头像（updatedAt 变化，备注 / 标签未变）不重置，
   * 不抹掉正在输入的草稿。
   */
  let draftKey = '';

  $effect(() => {
    const key = `${peerId ?? ''}::${contact?.remark ?? ''}::${(contact?.tags ?? []).join('\u0000')}`;
    if (key === draftKey) return;
    draftKey = key;
    remarkDraft = contact && !contact.isSelf ? (contact.remark ?? '') : '';
    tagsDraft = contact && !contact.isSelf ? formatContactTagsInput(contact.tags ?? []) : '';
    tagsBaselineDraft = tagsDraft;
    tagsBaseline = [...(contact?.tags ?? [])];
  });

  const saving = $derived(peerId !== null && connectContacts.isPending(peerId, 'meta'));

  async function saveMeta(): Promise<void> {
    const id = peerId;
    if (id === null || saving) return;
    // canAct 不成立（不在联系人 / 有动作在途）时直接返回，不弹上一次残留的 lastError。
    if (!connectContacts.canAct(id)) return;
    const remarkParsed = parseContactRemarkInput(remarkDraft);
    if (remarkParsed.error === 'tooLong') {
      toast.error(t('contacts.remarkTooLong'));
      return;
    }
    const tagsParsed = resolveContactTagsDraft(tagsDraft, tagsBaselineDraft, tagsBaseline);
    if (tagsParsed.error === 'tooLong') {
      toast.error(t('contacts.tagsTooLong'));
      return;
    }
    if (tagsParsed.error === 'tooMany') {
      toast.error(t('contacts.tagsTooMany'));
      return;
    }
    const ok = await connectContacts.saveMeta(id, {
      remark: remarkParsed.remark,
      tags: tagsParsed.tags,
      remarkAvatar: contact?.remarkAvatar ?? null,
    });
    if (!ok) {
      toast.error(connectContacts.lastError ?? t('contacts.errSaveMetaFailed'));
      return;
    }
    const updated = connectContacts.contactOf(id);
    if (updated !== null) {
      remarkDraft = updated.remark ?? '';
      tagsDraft = formatContactTagsInput(updated.tags ?? []);
      tagsBaselineDraft = tagsDraft;
      tagsBaseline = [...(updated.tags ?? [])];
    }
    toast.success(t('contacts.saved'));
  }

  /** 裁切确认后立即上传备注头像（只改当前用户可见的备注头像，不动对方公开资料）。 */
  async function saveRemarkAvatar(dataUrl: string): Promise<boolean> {
    const id = peerId;
    if (id === null || saving) return false;
    if (!connectContacts.canAct(id)) return false;
    const ok = await connectContacts.saveRemarkAvatar(id, dataUrl);
    if (!ok) {
      toast.error(connectContacts.lastError ?? t('contacts.errSaveMetaFailed'));
      return false;
    }
    toast.success(t('contacts.remarkAvatarSaved'));
    return true;
  }

  async function removeRemarkAvatar(): Promise<void> {
    const id = peerId;
    if (id === null || saving) return;
    if (!connectContacts.canAct(id)) return;
    const ok = await connectContacts.saveRemarkAvatar(id, null);
    if (!ok) {
      toast.error(connectContacts.lastError ?? t('contacts.errSaveMetaFailed'));
      return;
    }
    toast.success(t('contacts.remarkAvatarRemoved'));
  }
</script>

<div class="flex min-h-0 flex-1 flex-col" data-testid="connect-contact-panel">
  {#if isSelf}
    <!-- 自己对自己的会话：右栏展示自己在 KepCup Connect 上的账号资料（不是 KepCup 应用里给
         Bot 用的个人资料）；复用设置 → 个人资料 → KepCup Connect 的同一组件（含头像裁切上传 /
         昵称 / 简介编辑）。 -->
    <div class="min-h-0 flex-1 overflow-y-auto p-4" data-testid="connect-contact-self-profile">
      <ConnectAccountPanel />
    </div>
  {:else if loading}
    <div
      class="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground"
      data-testid="connect-contact-loading"
    >
      {t('common.loading')}
    </div>
  {:else}
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="flex flex-col items-center gap-1 px-4 pt-1 pb-4 text-center">
        {#if contact !== null}
          <AvatarEditButton
            src={avatar}
            name={displayName}
            class="size-24"
            textClass="text-3xl"
            busy={saving}
            maxBytes={CONTACT_REMARK_AVATAR_MAX_BYTES}
            onsaved={(payload) => saveRemarkAvatar(payload.dataUrl)}
            testId="connect-contact-avatar"
            pickTestId="connect-contact-avatar-pick"
            inputTestId="connect-contact-avatar-input"
            ariaLabel={t('contacts.remarkAvatarChange')}
            title={t('contacts.remarkAvatarChange')}
          />
        {:else}
          <MemberAvatar
            name={displayName}
            {avatar}
            class="size-24 text-3xl"
            testId="connect-contact-avatar"
          />
        {/if}
        <p
          class="mt-2 max-w-full truncate text-xl font-semibold"
          data-testid="connect-contact-name"
        >
          {displayName}
        </p>
        {#if realName !== null}
          <p
            class="max-w-full truncate text-sm text-muted-foreground"
            data-testid="connect-contact-real-name"
          >
            {realName}
          </p>
        {/if}
        {#if blocked}
          <span
            class="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
            data-testid="connect-contact-blocked"
          >
            {t('contacts.blockedBadge')}
          </span>
        {/if}
        {#if tags.length > 0}
          <div
            class="mt-1 flex max-w-full flex-wrap justify-center gap-1"
            data-testid="connect-contact-tags"
          >
            {#each tags as tag (tag)}
              <span class="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
                >{tag}</span
              >
            {/each}
          </div>
        {/if}
      </div>

      {#if loadFailed}
        <div
          class="flex flex-col items-center gap-2 border-t px-4 py-4"
          data-testid="connect-contact-error"
        >
          <p class="text-xs text-muted-foreground">
            {connectContacts.error ?? t('contacts.peopleLoadFailed')}
          </p>
          <Button
            size="xs"
            variant="outline"
            onclick={() => void connectContacts.load()}
            data-testid="connect-contact-retry"
          >
            {t('contacts.peopleRetry')}
          </Button>
        </div>
      {:else if unauthenticated}
        <div
          class="flex flex-col items-center gap-2 border-t px-4 py-4 text-center"
          data-testid="connect-contact-unauthenticated"
        >
          <p class="text-xs text-muted-foreground">{t('connectIm.notLoggedInHint')}</p>
          <Button
            size="xs"
            variant="outline"
            onclick={() => shell.openSettings('profile')}
            data-testid="connect-contact-go-settings"
          >
            {t('connectIm.goSettings')}
          </Button>
        </div>
      {:else if notInContacts}
        <p
          class="border-t px-4 py-4 text-xs text-muted-foreground"
          data-testid="connect-contact-not-in-contacts"
        >
          {t('connectIm.contactNotInContacts')}
        </p>
      {:else if contact !== null}
        <section class="border-t px-3 py-2" data-testid="connect-contact-remarks">
          <div class="flex items-start justify-between gap-2 px-1 pb-1">
            <p class="text-xs text-muted-foreground">{t('memberProfile.remarks')}</p>
            <span
              class="text-right text-[11px] text-muted-foreground"
              data-testid="connect-contact-remark-avatar-hint"
              >{t('contacts.remarkAvatarHint')}</span
            >
          </div>
          {#if contact.remarkAvatar !== null}
            <div class="flex justify-end px-1 pb-1">
              <button
                type="button"
                class="cursor-pointer text-xs text-destructive hover:text-destructive/80 hover:underline disabled:cursor-wait disabled:opacity-60"
                disabled={saving}
                onclick={() => void removeRemarkAvatar()}
                data-testid="connect-contact-remark-avatar-remove"
              >
                {t('contacts.remarkAvatarRemove')}
              </button>
            </div>
          {/if}
          <div class="space-y-2 px-1 py-1">
            <label class="block space-y-1">
              <span class="text-xs text-muted-foreground">{t('contacts.remarkLabel')}</span>
              <input
                class="h-8 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                type="text"
                placeholder={t('contacts.remarkPlaceholder')}
                disabled={saving}
                bind:value={remarkDraft}
                data-testid="connect-contact-remark-input"
              />
            </label>
            <label class="block space-y-1">
              <span class="text-xs text-muted-foreground">{t('contacts.tagsLabel')}</span>
              <input
                class="h-8 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                type="text"
                placeholder={t('contacts.tagsPlaceholder')}
                disabled={saving}
                bind:value={tagsDraft}
                data-testid="connect-contact-tags-input"
              />
              <span class="block text-[11px] text-muted-foreground">{t('contacts.tagsHint')}</span>
            </label>
            <div class="flex justify-end">
              <Button
                size="sm"
                disabled={saving}
                onclick={() => void saveMeta()}
                data-testid="connect-contact-save"
              >
                {saving ? t('contacts.working') : t('contacts.save')}
              </Button>
            </div>
          </div>
        </section>
      {/if}
    </div>
  {/if}
</div>
