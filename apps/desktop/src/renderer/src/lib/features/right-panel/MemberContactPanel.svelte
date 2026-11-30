<script lang="ts">
  import { ChevronRight, ImagePlus, X } from '@lucide/svelte';
  import { untrack } from 'svelte';
  import type {
    Conversation,
    TeamMemberAnnotationPatch,
  } from '@kepcup/shared';
  import { TEAM_MEMBER_ANNOTATION_LIMITS } from '@kepcup/shared';
  import { toast } from 'svelte-sonner';
  import { errorText, t } from '$lib/i18n';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { memberProfiles } from '$lib/features/team/member-profiles.svelte';
  import MemberAvatar from '$lib/features/team/MemberAvatar.svelte';
  import ProfileSection from '$lib/features/settings/ProfileSection.svelte';
  import { connections, type SourceId } from '$lib/rpc/connections.svelte';
  import { Button } from '$lib/components/ui/button';
  import DetailHeader from './DetailHeader.svelte';
  import {
    annotationAlias,
    contactDisplayName,
    contactPhotoDataUrl,
    contactTagsText,
    formatContactDate,
    formatContactDateTime,
    parseContactTags,
  } from './member-contact';

  /**
   * 真人 dm 的右栏（2026-11，参考微信联系人页）：对端基础资料来自服务端
   * `team.members.profile`（成员卡 + username + 加入时间 + 好友起始时间），
   * 本用户可另外维护私有备注（别名 / 手机 / 标签 / 描述 / 照片）。权限、
   * 共同群聊、来源这类应用没有的数据不展示；「Moments / 消息 / 音视频通话」
   * 等本应用不具备的入口也不渲染。
   *
   * 备注只有当前登录成员可见（服务端按 owner 存），别名会即时反映到 dm
   * 会话标题与侧栏条目（teamContext / contacts 的 dmPeerView 读同一份缓存）。
   */
  let {
    source,
    conversation,
  }: {
    source: SourceId;
    conversation: Conversation;
  } = $props();

  /** 对端视图（self 会话时 peerId = null，标题 = 自己的显示名）。 */
  const peer = $derived(contacts.dmPeerViewOf(source, conversation.peerPrincipalIds));
  const self = $derived(contacts.teamSelfOf(source));
  const memberId = $derived(peer.peerId ?? (peer.self ? (self?.id ?? null) : null));
  const profile = $derived(memberId === null ? null : memberProfiles.profileOf(source, memberId));
  // 名册 / 好友切片是 presence 与头像的实时源；profile 的成员卡只在名册未到时
  // 兜底（否则面板打开后成员改了头像 / 上线状态不会跟着变）。
  const member = $derived(
    memberId === null
      ? null
      : (contacts.teamMemberById(source, memberId) ?? profile?.member ?? null),
  );
  const annotation = $derived(
    memberId === null ? null : memberProfiles.annotationOf(source, memberId),
  );
  const isSelf = $derived(peer.self);
  const alias = $derived(annotationAlias(annotation));
  const customAvatar = $derived(annotation?.avatar ?? null);
  const displayName = $derived(
    contactDisplayName(member, annotation) || peer.title || memberId || '',
  );
  const realName = $derived(
    alias.length > 0 && member !== null && member.displayName !== alias ? member.displayName : null,
  );
  const username = $derived(profile?.member.username ?? null);
  const presenceState = $derived(member?.state ?? peer.state);
  const addedAt = $derived(profile?.friendshipSince ?? profile?.joinedAt ?? null);
  const addedLabel = $derived(
    profile?.friendshipSince !== null && profile?.friendshipSince !== undefined
      ? t('memberProfile.addedAt')
      : t('memberProfile.memberSince'),
  );
  const stateText = $derived(
    presenceState === 'online'
      ? t('team.memberOnline')
      : presenceState === 'away'
        ? t('team.memberAway')
        : t('team.memberOffline'),
  );
  const lastSeenText = $derived(
    presenceState === 'offline' ? formatContactDateTime(member?.lastSeenAt ?? null) : null,
  );
  const tagsText = $derived((annotation?.tags ?? []).join('、'));

  let view = $state<'main' | 'profile'>('main');
  type EditField = 'alias' | 'mobile' | 'tags' | 'remark';
  let editing = $state<EditField | null>(null);
  let editDraft = $state('');
  let saving = $state(false);
  let photoSaving = $state(false);
  type ImageTarget = 'avatar' | 'photo';
  let imageTarget = $state<ImageTarget>('photo');
  let photoInput = $state<HTMLInputElement | null>(null);

  // dm 打开即拉一次资料：标题里的别名校验、右栏字段都依赖它；失败保留名册卡。
  // untrack：ensure 读写 store 状态，不能把 effect 自己变成 entries 的订阅者
  //（失败时 setEntry 会再次触发 effect，形成重试死循环）。
  $effect(() => {
    const id = memberId;
    const currentSource = source;
    const selfView = isSelf;
    // 连接状态变化（尤其重连）也要重跑 ensure：store 会把资料快照标为过期，
    // 先显示缓存、随后用服务端结果覆盖。
    void connections.get(currentSource).status;
    // 自聊右栏直接渲染设置里的个人资料（本地身份 + 画像），不需要拉成员资料。
    if (id !== null && !selfView) {
      untrack(() => void memberProfiles.ensure(currentSource, id));
    }
  });

  // 批量列表说明有照片备注、但这次只拿到了摘要（photo=null）：补拉完整资料。
  // 远端另一台设备刚改过备注时，面板不需要重新挂载就能把照片取回来；同一
  // updatedAt 只尝试一次，服务端失败时不会形成重试死循环。
  let photoFetchKey: string | null = null;
  $effect(() => {
    const id = memberId;
    if (id === null || isSelf) return;
    const annotation = memberProfiles.annotationOf(source, id);
    const missing = annotation?.hasPhoto === true && annotation.photo === null;
    if (!missing) {
      photoFetchKey = null;
      return;
    }
    const key = `${source}::${id}::${annotation.updatedAt}`;
    if (photoFetchKey === key) return;
    photoFetchKey = key;
    untrack(() => void memberProfiles.ensure(source, id));
  });

  function focusOnMount(node: HTMLElement): void {
    node.focus();
    if (node instanceof HTMLInputElement) node.select();
  }

  function startEdit(field: EditField): void {
    if (isSelf || saving) return;
    editing = field;
    editDraft =
      field === 'tags'
        ? contactTagsText(annotation)
        : field === 'alias'
          ? (annotation?.alias ?? '')
          : field === 'mobile'
            ? (annotation?.mobile ?? '')
            : (annotation?.remark ?? '');
  }

  function cancelEdit(): void {
    editing = null;
  }

  async function save(patch: TeamMemberAnnotationPatch): Promise<void> {
    const id = memberId;
    if (id === null || isSelf) return;
    saving = true;
    const code = await memberProfiles.update(source, id, patch);
    saving = false;
    if (code !== null) toast.error(errorText(code, t('memberProfile.saveFailed')));
  }

  async function commitEdit(field: EditField): Promise<void> {
    if (editing !== field) return;
    const raw = editDraft;
    editing = null;
    if (field === 'tags') {
      const parsed = parseContactTags(raw);
      if (parsed.invalid === 'count') {
        toast.error(t('memberProfile.tagsTooMany'));
        return;
      }
      if (parsed.invalid === 'length') {
        toast.error(t('memberProfile.tagsTooLong'));
        return;
      }
      const current = annotation?.tags ?? [];
      if (
        parsed.tags.length === current.length &&
        parsed.tags.every((tag, index) => tag === current[index])
      ) {
        return;
      }
      await save({ tags: parsed.tags });
      return;
    }
    const value = raw.trim();
    if (field === 'alias') {
      if (value === (annotation?.alias ?? '')) return;
      await save({ alias: value });
    } else if (field === 'mobile') {
      if (value === (annotation?.mobile ?? '')) return;
      await save({ mobile: value });
    } else {
      if (value === (annotation?.remark ?? '')) return;
      await save({ remark: value });
    }
  }

  function onFieldKeydown(event: KeyboardEvent, field: EditField, multiline: boolean): void {
    if (event.key === 'Escape') {
      // 消费 Esc：外层 Bot 详情覆盖层看到 defaultPrevented 就不再关自己。
      event.preventDefault();
      cancelEdit();
      return;
    }
    if (event.key === 'Enter' && (!multiline || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void commitEdit(field);
    }
  }

  function chooseImage(target: ImageTarget): void {
    if (isSelf || photoSaving) return;
    imageTarget = target;
    photoInput?.click();
  }

  async function onPhotoChanged(event: Event & { currentTarget: HTMLInputElement }): Promise<void> {
    const input = event.currentTarget;
    const file = input.files?.[0];
    const target = imageTarget;
    input.value = '';
    if (file === undefined) return;
    if (!file.type.startsWith('image/')) {
      toast.error(t('memberProfile.photoFailed'));
      return;
    }
    photoSaving = true;
    try {
      const image = await contactPhotoDataUrl(
        file,
        target === 'avatar'
          ? {
              maxSide: 192,
              maxChars: TEAM_MEMBER_ANNOTATION_LIMITS.avatar,
            }
          : {
              maxSide: 512,
              maxChars: TEAM_MEMBER_ANNOTATION_LIMITS.photo,
            },
      );
      await save(target === 'avatar' ? { avatar: image } : { photo: image });
    } catch {
      toast.error(t('memberProfile.photoFailed'));
    } finally {
      photoSaving = false;
    }
  }

  function openProfile(): void {
    editing = null;
    view = 'profile';
  }

  function backToMain(): void {
    editing = null;
    view = 'main';
  }
</script>

{#snippet editTextRow(
  field: EditField,
  label: string,
  value: string,
  maxlength: number,
  multiline: boolean,
)}
  <div class="px-3 py-2" data-testid={`member-profile-${field}`}>
    {#if editing === field}
      <div class="space-y-1.5">
        <p class="text-xs text-muted-foreground">{label}</p>
        {#if multiline}
          <textarea
            class="min-h-16 w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            bind:value={editDraft}
            maxlength={maxlength}
            rows={3}
            use:focusOnMount
            onkeydown={(event) => onFieldKeydown(event, field, true)}
            onblur={() => void commitEdit(field)}
            data-testid={`member-profile-${field}-input`}
          ></textarea>
        {:else}
          <input
            class="h-8 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            type={field === 'mobile' ? 'tel' : 'text'}
            bind:value={editDraft}
            maxlength={maxlength}
            use:focusOnMount
            onkeydown={(event) => onFieldKeydown(event, field, false)}
            onblur={() => void commitEdit(field)}
            data-testid={`member-profile-${field}-input`}
          />
        {/if}
        {#if field === 'tags'}
          <p class="text-[11px] text-muted-foreground">{t('memberProfile.tagsHint')}</p>
        {/if}
      </div>
    {:else}
      <button
        type="button"
        class="flex w-full items-center gap-3 rounded-md text-left transition-colors {isSelf
          ? ''
          : 'hover:bg-accent/60'}"
        onclick={() => startEdit(field)}
        disabled={isSelf}
        data-testid={`member-profile-${field}-row`}
      >
        <span class="min-w-0 flex-1 truncate text-sm">{label}</span>
        <span
          class="min-w-0 max-w-[60%] truncate text-sm {value.length > 0
            ? 'text-muted-foreground'
            : 'text-muted-foreground/60'}"
        >
          {value.length > 0 ? value : t('memberProfile.notSet')}
        </span>
        {#if !isSelf}
          <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        {/if}
      </button>
    {/if}
  </div>
{/snippet}

<div class="flex min-h-0 flex-1 flex-col" data-testid="dm-contact-panel">
  {#if isSelf}
    <!-- 自己对自己的会话：右栏直接复用「设置 → 个人资料」内容（身份卡 + 画像
         分类），打开即主动把本机身份与服务端比对补齐（ProfileSection onMount）。 -->
    <div class="min-h-0 flex-1 overflow-y-auto p-4" data-testid="dm-self-profile">
      <ProfileSection />
    </div>
  {:else if peer.pending && memberId === null}
    <!-- 身份 / 名册还没解析出来：不能把未解析的对端当成自我会话渲染个人资料。 -->
    <div class="flex flex-1 items-center justify-center p-6" data-testid="dm-contact-loading">
      <p class="text-sm text-muted-foreground">{t('common.loading')}</p>
    </div>
  {:else if view === 'main'}
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="flex flex-col items-center gap-1 px-4 pt-1 pb-4 text-center">
        <MemberAvatar
          name={displayName}
          avatar={customAvatar ?? member?.avatar ?? peer.avatar}
          state={presenceState}
          class="size-24 text-3xl"
          testId="dm-contact-avatar"
        />
        <p class="mt-2 max-w-full truncate text-xl font-semibold" data-testid="dm-contact-name">
          {displayName}
        </p>
        {#if realName !== null}
          <p class="max-w-full truncate text-sm text-muted-foreground" data-testid="dm-contact-real-name">
            {t('memberProfile.realName', { name: realName })}
          </p>
        {/if}
        {#if username !== null}
          <p class="max-w-full truncate text-sm text-muted-foreground" data-testid="dm-contact-username">
            {t('memberProfile.teamId', { id: username })}
          </p>
        {/if}
        <p class="text-sm text-muted-foreground" data-testid="dm-contact-state">
          {stateText}
          {#if presenceState === 'away' && peer.awayNote !== null && peer.awayNote !== undefined}
            <span class="text-amber-600 dark:text-amber-400">· {peer.awayNote}</span>
          {/if}
        </p>
        {#if lastSeenText !== null}
          <p class="text-xs text-muted-foreground/80" data-testid="dm-contact-last-seen">
            {t('memberProfile.lastSeen', { time: lastSeenText })}
          </p>
        {/if}
        {#if addedAt !== null}
          <p class="text-xs text-muted-foreground/80" data-testid="dm-contact-added">
            {addedLabel}: {formatContactDate(addedAt)}
          </p>
        {/if}
      </div>

      <div class="border-t">
        <button
          type="button"
          class="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-accent/60"
          onclick={openProfile}
          data-testid="dm-contact-profile-row"
        >
          <div class="min-w-0 flex-1">
            <p class="text-sm font-medium">{t('memberProfile.profile')}</p>
            <p class="mt-0.5 text-xs text-muted-foreground">
              {t('memberProfile.profileHint')}
            </p>
          </div>
          <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      </div>
    </div>
  {:else}
    <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
      <DetailHeader
        title={t('memberProfile.title')}
        onBack={backToMain}
        testid="member-profile-back"
      />

      <section class="overflow-hidden rounded-lg border" data-testid="member-profile-remarks">
        <p class="bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          {t('memberProfile.remarks')}
        </p>
        <div class="divide-y">
          {@render editTextRow(
            'alias',
            t('memberProfile.alias'),
            annotation?.alias ?? '',
            TEAM_MEMBER_ANNOTATION_LIMITS.alias,
            false,
          )}
          {@render editTextRow(
            'mobile',
            t('memberProfile.mobile'),
            annotation?.mobile ?? '',
            TEAM_MEMBER_ANNOTATION_LIMITS.mobile,
            false,
          )}
          {@render editTextRow(
            'tags',
            t('memberProfile.tags'),
            tagsText,
            TEAM_MEMBER_ANNOTATION_LIMITS.tagLength * TEAM_MEMBER_ANNOTATION_LIMITS.tags + 20,
            false,
          )}
          {@render editTextRow(
            'remark',
            t('memberProfile.remark'),
            annotation?.remark ?? '',
            TEAM_MEMBER_ANNOTATION_LIMITS.remark,
            true,
          )}
          <div class="flex items-center gap-3 px-3 py-2" data-testid="member-profile-avatar">
            <span class="min-w-0 flex-1 text-sm">{t('memberProfile.contactAvatar')}</span>
            <div class="flex min-w-0 items-center gap-1.5">
              {#if customAvatar !== null}
                <img
                  src={customAvatar}
                  alt=""
                  class="size-10 rounded-full border object-cover"
                  data-testid="member-profile-avatar-image"
                />
              {:else}
                <span class="text-sm text-muted-foreground/60">{t('memberProfile.notSet')}</span>
              {/if}
              <Button
                variant="ghost"
                size="icon"
                class="size-7"
                title={t('memberProfile.photoChoose')}
                aria-label={t('memberProfile.photoChoose')}
                disabled={photoSaving}
                onclick={() => chooseImage('avatar')}
                data-testid="member-profile-avatar-choose"
              >
                <ImagePlus class="size-4" aria-hidden="true" />
              </Button>
              {#if customAvatar !== null}
                <Button
                  variant="ghost"
                  size="icon"
                  class="size-7 text-destructive"
                  title={t('memberProfile.photoRemove')}
                  aria-label={t('memberProfile.photoRemove')}
                  disabled={photoSaving || saving}
                  onclick={() => void save({ avatar: null })}
                  data-testid="member-profile-avatar-remove"
                >
                  <X class="size-4" aria-hidden="true" />
                </Button>
              {/if}
            </div>
          </div>
          <div class="flex items-center gap-3 px-3 py-2" data-testid="member-profile-photo">
            <span class="min-w-0 flex-1 text-sm">{t('memberProfile.photoRemarks')}</span>
            <div class="flex min-w-0 items-center gap-1.5">
              {#if annotation?.photo !== null && annotation?.photo !== undefined}
                <img
                  src={annotation.photo}
                  alt=""
                  class="size-10 rounded-md border object-cover"
                  data-testid="member-profile-photo-image"
                />
              {:else}
                <span class="text-sm text-muted-foreground/60">{t('memberProfile.notSet')}</span>
              {/if}
              <Button
                variant="ghost"
                size="icon"
                class="size-7"
                title={t('memberProfile.photoChoose')}
                aria-label={t('memberProfile.photoChoose')}
                disabled={photoSaving}
                onclick={() => chooseImage('photo')}
                data-testid="member-profile-photo-choose"
              >
                <ImagePlus class="size-4" aria-hidden="true" />
              </Button>
              {#if annotation?.photo !== null && annotation?.photo !== undefined}
                <Button
                  variant="ghost"
                  size="icon"
                  class="size-7 text-destructive"
                  title={t('memberProfile.photoRemove')}
                  aria-label={t('memberProfile.photoRemove')}
                  disabled={photoSaving || saving}
                  onclick={() => void save({ photo: null })}
                  data-testid="member-profile-photo-remove"
                >
                  <X class="size-4" aria-hidden="true" />
                </Button>
              {/if}
            </div>
          </div>
        </div>
      </section>

      <section class="overflow-hidden rounded-lg border" data-testid="member-profile-more">
        <p class="bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          {t('memberProfile.more')}
        </p>
        <div class="flex items-center gap-3 px-3 py-2">
          <span class="min-w-0 flex-1 text-sm">{addedLabel}</span>
          <span class="text-sm text-muted-foreground">
            {formatContactDate(addedAt) ?? t('memberProfile.notSet')}
          </span>
        </div>
      </section>

      <input
        bind:this={photoInput}
        type="file"
        accept="image/*"
        class="hidden"
        onchange={onPhotoChanged}
        data-testid="member-profile-photo-input"
      />
    </div>
  {/if}
</div>
