<script lang="ts">
  import { ArrowLeft, Ban, Ellipsis, MessageSquareText, Trash2, UserCheck } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import type { ImContact } from '@kepcup/chat-store';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import AvatarEditButton from '$lib/avatars/AvatarEditButton.svelte';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import { connectContacts } from './connect-contacts.svelte';
  import {
    CONTACT_REMARK_AVATAR_MAX_BYTES,
    contactAvatarUrl,
    contactDisplayName,
    contactMetaDraftOf,
    formatContactTagsInput,
    parseContactRemarkInput,
    resolveContactTagsDraft,
  } from './contact-edit';

  /**
   * 真人联系人编辑页（通讯录「真人联系人」tab 点条目进入，原地替换列表，带返回）：
   * - 自己条目：只展示自己的资料与提示；不能加备注 / 标签、不能删除 / 拉黑（按钮不渲染）；
   * - 其他联系人：可编辑备注名（只改当前用户视角的别称，不改对方资料）与标签，
   *   可拉黑 / 解除拉黑（已拉黑显示状态并支持解除）；删除联系人收进右上角「更多」
   *   下拉菜单（菜单项 → 二次确认 → 删除后从通讯录移除，由父组件回到列表）。
   * 所有写操作走 Connect 通讯录 API（connectContacts → platform.chat IPC）：在途时禁用
   * 按钮防重复点击；失败弹错误 toast；成功后列表原地刷新（由状态驱动）。
   */
  let {
    contact,
    onBack,
    onDeleted,
    onSelfMessage,
    selfMessagePending = false,
    onSendMessage,
    sendMessagePending = false,
  }: {
    contact: ImContact;
    onBack: () => void;
    onDeleted?: () => void;
    onSelfMessage?: () => void;
    /** 顶部卡片右侧「发送消息」图标按钮触发自我会话（自己条目），在途时禁用防连点。 */
    selfMessagePending?: boolean;
    /** 顶部卡片右侧「发送消息」图标按钮（非自己条目）；自己条目走 onSelfMessage。 */
    onSendMessage?: () => void;
    sendMessagePending?: boolean;
  } = $props();

  // isSelf 标记缺失时按登录用户 userId 兜底（不给自己的条目开备注 / 删除 / 拉黑入口）。
  const isSelf = $derived(connectContacts.isSelfContact(contact));
  // 顶部卡片右侧「发送消息」图标按钮：非自己条目 → 建 / 开 1:1；自己条目 → 打开自我会话。
  const showSendMessage = $derived(
    isSelf ? onSelfMessage !== undefined : onSendMessage !== undefined,
  );
  const sendMessageBusy = $derived(isSelf ? selfMessagePending : sendMessagePending);
  function triggerSendMessage(): void {
    if (isSelf) onSelfMessage?.();
    else onSendMessage?.();
  }
  const shownName = $derived(contactDisplayName(contact) || contact.userId);
  const avatarSrc = $derived(contactAvatarUrl(contact));
  const remarkShown = $derived(contact.remark.trim());
  const realName = $derived(
    remarkShown.length > 0 && contact.displayName.trim().length > 0 ? contact.displayName : null,
  );

  let remarkDraft = $state('');
  let tagsDraft = $state('');
  let draftContactId: string | null = null;
  /** 草稿基线：标签文本没改就保留服务端原标签（可能含逗号），见 resolveContactTagsDraft。 */
  let tagsBaselineDraft = $state('');
  let tagsBaseline: string[] = [];

  // 切换联系人时（或首次）重置草稿；同一联系人的远端更新不覆盖正在编辑的草稿。
  $effect(() => {
    const id = contact.userId;
    if (id === draftContactId) return;
    draftContactId = id;
    const draft = contactMetaDraftOf(contact);
    remarkDraft = draft.remark;
    tagsDraft = draft.tags;
    tagsBaselineDraft = draft.tags;
    tagsBaseline = [...contact.tags];
  });

  function resetDraftBaseline(nextRemark: string, nextTags: readonly string[]): void {
    remarkDraft = nextRemark;
    tagsDraft = formatContactTagsInput(nextTags);
    tagsBaselineDraft = tagsDraft;
    tagsBaseline = [...nextTags];
  }

  type ConfirmAction = 'delete' | 'block' | 'unblock';
  let confirmAction = $state<ConfirmAction | null>(null);

  const savingMeta = $derived(connectContacts.isPending(contact.userId, 'meta'));
  const deleting = $derived(connectContacts.isPending(contact.userId, 'delete'));
  const blocking = $derived(connectContacts.isPending(contact.userId, 'block'));
  const unblocking = $derived(connectContacts.isPending(contact.userId, 'unblock'));
  const busy = $derived(savingMeta || deleting || blocking || unblocking);

  /** 头像占位字：显示名首字符。 */
  function initialOfContact(name: string): string {
    const first = Array.from(name.trim())[0];
    return first === undefined ? '?' : first.toUpperCase();
  }

  async function saveMeta(): Promise<void> {
    if (isSelf || busy) return;
    const remark = parseContactRemarkInput(remarkDraft);
    if (remark.error === 'tooLong') {
      toast.error(t('contacts.remarkTooLong'));
      return;
    }
    const parsed = resolveContactTagsDraft(tagsDraft, tagsBaselineDraft, tagsBaseline);
    if (parsed.error === 'tooLong') {
      toast.error(t('contacts.tagsTooLong'));
      return;
    }
    if (parsed.error === 'tooMany') {
      toast.error(t('contacts.tagsTooMany'));
      return;
    }
    const ok = await connectContacts.saveMeta(contact.userId, {
      remark: remark.remark,
      tags: parsed.tags,
      remarkAvatar: contact.remarkAvatar ?? null,
    });
    if (!ok) {
      toast.error(connectContacts.lastError ?? t('contacts.errSaveMetaFailed'));
      return;
    }
    const updated = connectContacts.contactOf(contact.userId);
    if (updated !== null) resetDraftBaseline(updated.remark, updated.tags);
    toast.success(t('contacts.saved'));
  }

  /**
   * 裁切确认后立即上传备注头像（与个人资料头像同一套交互）；PUT 是全量替换，
   * 由 connectContacts.saveRemarkAvatar 用已保存的备注名 / 标签拼齐其余字段，
   * 不带上未保存的输入框草稿。
   */
  async function saveRemarkAvatar(dataUrl: string): Promise<boolean> {
    if (isSelf || busy) return false;
    const ok = await connectContacts.saveRemarkAvatar(contact.userId, dataUrl);
    if (!ok) {
      toast.error(connectContacts.lastError ?? t('contacts.errSaveMetaFailed'));
      return false;
    }
    toast.success(t('contacts.remarkAvatarSaved'));
    return true;
  }

  async function removeRemarkAvatar(): Promise<void> {
    if (isSelf || busy) return;
    const ok = await connectContacts.saveRemarkAvatar(contact.userId, null);
    if (!ok) {
      toast.error(connectContacts.lastError ?? t('contacts.errSaveMetaFailed'));
      return;
    }
    toast.success(t('contacts.remarkAvatarRemoved'));
  }

  async function runConfirm(): Promise<void> {
    const action = confirmAction;
    const userId = contact.userId;
    if (action === null || isSelf || busy) return;
    const name = shownName;
    if (action === 'delete') {
      const ok = await connectContacts.deleteContact(userId);
      confirmAction = null;
      if (!ok) {
        toast.error(connectContacts.lastError ?? t('contacts.errDeleteFailed'));
        return;
      }
      toast.success(t('contacts.deleted', { name }));
      onDeleted?.();
      return;
    }
    if (action === 'block') {
      const ok = await connectContacts.blockContact(userId);
      confirmAction = null;
      if (!ok) {
        toast.error(connectContacts.lastError ?? t('contacts.errBlockFailed'));
        return;
      }
      toast.success(t('contacts.blocked', { name }));
      return;
    }
    const ok = await connectContacts.unblockContact(userId);
    confirmAction = null;
    if (!ok) {
      toast.error(connectContacts.lastError ?? t('contacts.errUnblockFailed'));
      return;
    }
    toast.success(t('contacts.unblocked', { name }));
  }

  const confirmTitle = $derived(
    confirmAction === 'delete'
      ? t('contacts.deleteContactTitle', { name: shownName })
      : confirmAction === 'block'
        ? t('contacts.blockContactTitle', { name: shownName })
        : t('contacts.unblockContactTitle', { name: shownName }),
  );
  const confirmBody = $derived(
    confirmAction === 'delete'
      ? t('contacts.deleteContactBody')
      : confirmAction === 'block'
        ? t('contacts.blockContactBody')
        : t('contacts.unblockContactBody'),
  );
  const confirmLabel = $derived(
    confirmAction === 'delete'
      ? t('contacts.deleteContactConfirm')
      : confirmAction === 'block'
        ? t('contacts.blockContactConfirm')
        : t('contacts.unblockContactConfirm'),
  );
</script>

<div class="space-y-4" data-testid="contact-edit-view" data-contact-id={contact.userId}>
  <div class="flex items-center gap-2">
    <Button
      variant="ghost"
      size="icon"
      class="size-8 shrink-0"
      onclick={onBack}
      aria-label={t('contacts.back')}
      title={t('contacts.back')}
      data-testid="contact-edit-back"
    >
      <ArrowLeft class="size-4" aria-hidden="true" />
    </Button>
    <h3 class="min-w-0 flex-1 truncate text-sm font-medium">
      {t('contacts.editContactTitle')}
    </h3>
    {#if !isSelf}
      <!-- 右上角「更多」下拉菜单（bits-ui：键盘可操作，Esc / 外点关闭）。
           自己条目没有可做的操作，不渲染菜单。 -->
      <DropdownMenu.Root>
        <DropdownMenu.Trigger
          class="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-background text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          aria-label={t('contacts.moreActions')}
          title={t('contacts.moreActions')}
          data-testid="contact-edit-more"
        >
          <Ellipsis class="size-4" aria-hidden="true" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" class="w-44" aria-label={t('contacts.moreActions')}>
          <DropdownMenu.Item
            variant="destructive"
            class="gap-2 px-2 py-1.5"
            disabled={busy}
            onSelect={() => (confirmAction = 'delete')}
            data-testid="contact-edit-delete"
          >
            <Trash2 class="size-4" aria-hidden="true" />
            {t('contacts.deleteContact')}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    {/if}
  </div>

  <div class="flex items-center gap-3 rounded-xl border p-4">
    {#if isSelf}
      <div
        class="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-full border bg-foreground text-base font-medium text-background"
        aria-hidden="true"
        data-testid="contact-edit-avatar"
      >
        {#if avatarSrc !== null}
          <img src={avatarSrc} alt="" class="size-full object-cover" draggable="false" />
        {:else}
          {initialOfContact(contact.displayName)}
        {/if}
      </div>
    {:else}
      <AvatarEditButton
        src={avatarSrc}
        name={shownName}
        class="size-12"
        textClass="text-base"
        {busy}
        maxBytes={CONTACT_REMARK_AVATAR_MAX_BYTES}
        onsaved={(payload) => saveRemarkAvatar(payload.dataUrl)}
        testId="contact-edit-avatar"
        pickTestId="contact-edit-avatar-pick"
        inputTestId="contact-edit-avatar-input"
        ariaLabel={t('contacts.remarkAvatarChange')}
        title={t('contacts.remarkAvatarChange')}
      />
    {/if}
    <div class="min-w-0 flex-1">
      <p class="flex min-w-0 items-center gap-1.5">
        <span class="truncate text-base font-semibold" data-testid="contact-edit-name"
          >{shownName}</span
        >
        {#if isSelf}
          <span
            class="shrink-0 rounded-full bg-primary/10 px-1.5 text-[10px] text-primary"
            data-testid="contact-edit-self-badge">{t('contacts.selfBadge')}</span
          >
        {/if}
        {#if contact.blocked}
          <span
            class="shrink-0 rounded-full bg-muted px-1.5 text-[10px] text-muted-foreground"
            data-testid="contact-edit-blocked-badge">{t('contacts.blockedBadge')}</span
          >
        {/if}
      </p>
      {#if realName !== null}
        <p class="truncate text-xs text-muted-foreground" data-testid="contact-edit-real-name">
          {realName}
        </p>
      {/if}
    </div>
    {#if showSendMessage}
      <Button
        variant="outline"
        size="icon"
        class="size-8 shrink-0"
        disabled={sendMessageBusy}
        onclick={triggerSendMessage}
        aria-label={t('contacts.sendMessage')}
        title={t('contacts.sendMessage')}
        data-testid="contact-edit-send-message"
      >
        <MessageSquareText class="size-4" aria-hidden="true" />
      </Button>
    {/if}
  </div>

  {#if isSelf}
    <!-- 自己：不适用「给联系人加备注 / 标签」，也不提供删除 / 拉黑自己。 -->
    <p
      class="rounded-lg border border-dashed p-3 text-xs text-muted-foreground"
      data-testid="contact-edit-self-hint"
    >
      {t('contacts.selfContactHint')}
    </p>
  {:else}
    <section class="space-y-3 rounded-xl border p-4" data-testid="contact-edit-meta">
      <div class="flex items-start justify-between gap-2">
        <p class="text-[11px] text-muted-foreground" data-testid="contact-edit-remark-avatar-hint">
          {t('contacts.remarkAvatarHint')}
        </p>
        {#if contact.remarkAvatar !== null}
          <button
            type="button"
            class="shrink-0 cursor-pointer text-xs text-destructive hover:text-destructive/80 hover:underline disabled:cursor-wait disabled:opacity-60"
            disabled={busy}
            onclick={() => void removeRemarkAvatar()}
            data-testid="contact-edit-remark-avatar-remove"
          >
            {t('contacts.remarkAvatarRemove')}
          </button>
        {/if}
      </div>
      <label class="block space-y-1">
        <span class="text-xs text-muted-foreground">{t('contacts.remarkLabel')}</span>
        <input
          class="h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          type="text"
          placeholder={t('contacts.remarkPlaceholder')}
          disabled={busy}
          bind:value={remarkDraft}
          data-testid="contact-edit-remark-input"
        />
      </label>
      <label class="block space-y-1">
        <span class="text-xs text-muted-foreground">{t('contacts.tagsLabel')}</span>
        <input
          class="h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          type="text"
          placeholder={t('contacts.tagsPlaceholder')}
          disabled={busy}
          bind:value={tagsDraft}
          data-testid="contact-edit-tags-input"
        />
        <span class="block text-[11px] text-muted-foreground">{t('contacts.tagsHint')}</span>
      </label>
      <div class="flex justify-end">
        <Button
          size="sm"
          disabled={busy}
          onclick={() => void saveMeta()}
          data-testid="contact-edit-save-meta"
        >
          {savingMeta ? t('contacts.working') : t('contacts.save')}
        </Button>
      </div>
    </section>

    <section class="space-y-2 rounded-xl border p-4" data-testid="contact-edit-actions">
      {#if contact.blocked}
        <Button
          variant="outline"
          class="w-full justify-start gap-2"
          disabled={busy}
          onclick={() => (confirmAction = 'unblock')}
          data-testid="contact-edit-unblock"
        >
          <UserCheck class="size-4" aria-hidden="true" />
          {unblocking ? t('contacts.working') : t('contacts.unblockContact')}
        </Button>
      {:else}
        <Button
          variant="outline"
          class="w-full justify-start gap-2"
          disabled={busy}
          onclick={() => (confirmAction = 'block')}
          data-testid="contact-edit-block"
        >
          <Ban class="size-4" aria-hidden="true" />
          {blocking ? t('contacts.working') : t('contacts.blockContact')}
        </Button>
      {/if}
    </section>
  {/if}

  <!-- 二次确认（删除 / 拉黑 / 解除拉黑）：确认后调用服务端，期间按钮 loading 禁用。 -->
  <Dialog
    open={confirmAction !== null}
    onOpenChange={(open) => (confirmAction = open ? confirmAction : null)}
  >
    <DialogContent class="max-w-md" data-testid="contact-confirm-dialog">
      <DialogHeader>
        <DialogTitle>{confirmTitle}</DialogTitle>
      </DialogHeader>
      <p class="text-sm text-muted-foreground" data-testid="contact-confirm-body">{confirmBody}</p>
      <DialogFooter>
        <Button
          variant="outline"
          disabled={busy}
          onclick={() => (confirmAction = null)}
          data-testid="contact-confirm-cancel"
        >
          {t('contacts.cancel')}
        </Button>
        <Button
          variant={confirmAction === 'delete' ? 'destructive' : 'default'}
          disabled={busy}
          onclick={() => void runConfirm()}
          data-testid="contact-confirm-submit"
        >
          {busy ? t('contacts.working') : confirmLabel}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</div>
