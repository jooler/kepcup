<script lang="ts">
  import type { CollabPresenceEntry } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { contacts } from '$lib/stores/contacts.svelte';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import {
    presenceActionKey,
    presenceDisplayName,
    sortPresenceEntries,
  } from '$lib/features/collab/presence-display';

  /**
   * 输入区上方的多端状态列表（2026-12）：当前 Bot 对话里连着哪些客户端、
   * 各自在做什么。条目 = 头像 + 「用户显示名 - 设备名」+ 正在输入 / 正在查看。
   * 团队条目优先用成员真实头像，名册未到时回落 clientId 派生色的首字母。
   * 不再提供「接管」按钮：在这里继续输入即自动取得编辑权。
   */
  let { entries, source }: { entries: CollabPresenceEntry[]; source: SourceId } = $props();

  const sorted = $derived(sortPresenceEntries(entries));

  function avatarOf(entry: CollabPresenceEntry): string | null {
    if (entry.principalId === undefined) return null;
    return contacts.teamMemberById(source, entry.principalId)?.avatar ?? null;
  }
</script>

<div class="mb-1 space-y-0.5 px-2 text-[11px] leading-4" data-testid="composer-presence">
  {#each sorted as entry (entry.clientId)}
    {@const avatar = avatarOf(entry)}
    <div
      class="flex min-w-0 items-center gap-1.5"
      data-testid="composer-presence-entry"
      data-state={entry.state}
    >
      {#if avatar !== null && avatar.length > 0}
        <img
          src={avatar}
          alt=""
          class="size-4 shrink-0 rounded-full object-cover"
          draggable="false"
        />
      {:else}
        <span
          class="flex size-4 shrink-0 items-center justify-center rounded-full text-[9px] font-medium text-white"
          style:background-color={entry.color}
          aria-hidden="true"
        >
          {entry.clientName.slice(0, 1).toUpperCase()}
        </span>
      {/if}
      <span
        class="min-w-0 truncate {entry.state === 'typing'
          ? 'text-foreground/80'
          : 'text-muted-foreground'}"
      >
        {t(presenceActionKey(entry), { name: presenceDisplayName(entry) })}
      </span>
    </div>
  {/each}
</div>
