<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { ImUserSummary } from '@kepcup/chat-store';
  import { Check, Loader2, Search } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { connectContacts } from '../contacts/connect-contacts.svelte';
  import { contactDisplayNameForUser, contactInitial } from '../contacts/contact-edit';
  import { connectIm } from './connect-im.svelte';
  import { UserSearchController } from './connect-im-user-search.svelte';
  import {
    MAX_USER_SEARCH_LENGTH,
    MIN_USER_SEARCH_LENGTH,
    preventSearchSubmitOnEnter,
  } from './connect-im-users';

  let {
    multiple = false,
    selected = [],
    excludeUserIds = [],
    onselect,
    testidPrefix = 'connect-im-user-search',
  }: {
    multiple?: boolean;
    selected?: ImUserSummary[];
    excludeUserIds?: string[];
    onselect: (user: ImUserSummary) => void;
    testidPrefix?: string;
  } = $props();

  const controller = new UserSearchController((q, cursor) => connectIm.searchUsers(q, cursor));
  onDestroy(() => controller.dispose());

  const status = $derived(controller.status);
  const items = $derived(controller.items);
  const selectedIds = $derived(new Set(selected.map((user) => user.userId)));
  const excludedIds = $derived(new Set(excludeUserIds));

  function handleInput(event: Event): void {
    controller.setQuery((event.currentTarget as HTMLInputElement).value);
  }

  function handleKeydown(event: KeyboardEvent): void {
    // 搜索框可能位于新建会话 <form> 内：Enter 不应触发表单提交（误建群 / 误开聊）。
    preventSearchSubmitOnEnter(event);
  }

  function userName(user: ImUserSummary): string {
    return contactDisplayNameForUser(
      connectContacts.contacts,
      user.userId,
      user.displayName,
      connectIm.selfUserId,
    );
  }

  function userInitial(user: ImUserSummary): string {
    return contactInitial(userName(user));
  }
</script>

<div class="space-y-1.5" data-testid={testidPrefix}>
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
      value={controller.query}
      oninput={handleInput}
      onkeydown={handleKeydown}
      placeholder={t('connectIm.userSearchPlaceholder')}
      aria-label={t('connectIm.userSearchLabel')}
      data-testid={`${testidPrefix}-input`}
      data-status={status}
    />
  </div>

  {#if status === 'too-short'}
    <p class="px-1 text-[11px] text-muted-foreground" data-testid={`${testidPrefix}-hint`}>
      {t('connectIm.userSearchTooShort', { min: MIN_USER_SEARCH_LENGTH })}
    </p>
  {:else if status === 'too-long'}
    <p class="px-1 text-[11px] text-destructive" data-testid={`${testidPrefix}-hint`}>
      {t('connectIm.userSearchTooLong', { max: MAX_USER_SEARCH_LENGTH })}
    </p>
  {/if}

  {#if status === 'searching'}
    <div
      class="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground"
      data-testid={`${testidPrefix}-searching`}
    >
      <Loader2 class="size-3 animate-spin" aria-hidden="true" />
      {t('connectIm.userSearching')}
    </div>
  {/if}

  {#if status === 'error'}
    <div
      class="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-[11px] text-destructive"
      data-testid={`${testidPrefix}-error`}
    >
      <span class="min-w-0 truncate">{controller.error ?? t('connectIm.userSearchFailed')}</span>
      <Button
        size="xs"
        variant="outline"
        onclick={() => controller.retry()}
        data-testid={`${testidPrefix}-retry`}
      >
        {t('connectIm.retry')}
      </Button>
    </div>
  {:else if status === 'empty'}
    <p class="px-1 py-1 text-[11px] text-muted-foreground" data-testid={`${testidPrefix}-empty`}>
      {t('connectIm.userSearchEmpty')}
    </p>
  {/if}

  {#if items.length > 0}
    <ul
      class="max-h-48 space-y-0.5 overflow-y-auto rounded-md border bg-background p-1"
      data-testid={`${testidPrefix}-results`}
    >
      {#each items as user (user.userId)}
        {@const alreadyIn = excludedIds.has(user.userId)}
        {@const isSelected = selectedIds.has(user.userId)}
        <li>
          <button
            type="button"
            class={[
              'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors',
              alreadyIn ? 'cursor-not-allowed opacity-60' : 'hover:bg-accent',
              isSelected ? 'bg-accent/60' : '',
            ]}
            disabled={alreadyIn}
            aria-pressed={multiple ? isSelected : undefined}
            onclick={() => {
              if (alreadyIn) return;
              onselect(user);
            }}
            data-testid={`${testidPrefix}-item`}
            data-user-id={user.userId}
            data-selected={isSelected ? 'true' : 'false'}
          >
            <span
              class="flex size-7 shrink-0 items-center justify-center rounded-full bg-foreground text-[11px] font-medium text-background"
              aria-hidden="true"
            >
              {userInitial(user)}
            </span>
            <span class="flex min-w-0 flex-1 flex-col">
              <span class="truncate font-medium">{userName(user)}</span>
              {#if user.phoneMasked}
                <span class="truncate text-[10px] text-muted-foreground">{user.phoneMasked}</span>
              {/if}
            </span>
            {#if alreadyIn}
              <span class="shrink-0 text-[10px] text-muted-foreground">
                {t('connectIm.userAlreadyInGroup')}
              </span>
            {:else if isSelected}
              <Check class="size-3.5 shrink-0 text-primary" aria-hidden="true" />
            {/if}
          </button>
        </li>
      {/each}
    </ul>
    {#if controller.nextCursor !== null}
      <div class="flex justify-center">
        <Button
          size="xs"
          variant="ghost"
          disabled={controller.searching}
          onclick={() => void controller.loadMore()}
          data-testid={`${testidPrefix}-load-more`}
        >
          {controller.searching ? t('connectIm.userSearching') : t('connectIm.userSearchLoadMore')}
        </Button>
      </div>
    {/if}
  {/if}
</div>
