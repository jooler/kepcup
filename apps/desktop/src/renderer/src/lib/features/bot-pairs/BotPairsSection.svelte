<script lang="ts">
  import type { Conversation } from '@kepcup/shared';
  import { ChevronDown, ChevronRight, Loader2 } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { delegations } from '$lib/stores/delegations.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { botPairs } from '$lib/stores/bot-pairs.svelte';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import * as Sidebar from '$lib/components/ui/sidebar';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import {
    SIDEBAR_ICON_ACTIVE_CLASS,
    SIDEBAR_ROW_ACTIVE_CLASS,
  } from '../sidebar/sidebar-active-class';
  import { stripMarkdown } from '$lib/strip-markdown';
  import { parseConversationPreview } from '$lib/conversation-preview';
  import { formatPairTime, isPairProcessing, pairParticipantIds } from './bot-pairs-view';

  /**
   * 左栏「Bot 对话」分组（D157）：列出当前用户可见的 Bot↔Bot 持久配对会话
   * （按最近活动倒序）。行内显示两个 Bot 的头像 / 名称、最近消息摘要与时间、
   * 有进行中的委托时显示处理中标记；点击在会话区打开只读的完整连续历史
   * （BotPairView，见 ChatsArea）。2026-12-27 起仅在设置 → 通用 →「显示数字员工
   * 之间的对话」打开时由 AppSidebar 挂载（默认关闭）。
   */
  let { collapsed = false }: { collapsed?: boolean } = $props();

  let sectionOpen = $state(true);
  const pairs = $derived(botPairs.pairs);
  // 左栏同一时刻只高亮一个条目：设置页 / Connect 聊天页 / 工作台占用主区时，
  // Bot 配对行不高亮（与 sidebar-selection.ts 的互斥口径一致）。
  const activeId = $derived(
    shell.workbenchShown || shell.imOpen || shell.settingsOpen ? null : botPairs.openConversationId,
  );

  function botOf(id: string) {
    return contacts.bots.find((bot) => bot.id === id) ?? null;
  }

  function nameOf(id: string): string {
    const bot = botOf(id);
    return bot?.name || id;
  }

  function pairTitle(conversation: Conversation): string {
    const ids = pairParticipantIds(conversation);
    if (ids === null) return conversation.id;
    return `${nameOf(ids[0])} ⇄ ${nameOf(ids[1])}`;
  }

  function previewOf(conversation: Conversation): string {
    const raw = conversation.lastMessageText ?? '';
    if (raw.length === 0) return t('sidebar.botPairsNoMessages');
    return parseConversationPreview(stripMarkdown(raw)).text;
  }

  function openPair(conversationId: string): void {
    delegations.closeDetail();
    shell.showChats();
    botPairs.open(conversationId);
  }
</script>

{#if pairs.length > 0}
  {#if collapsed}
    <Sidebar.Menu class="items-center">
      {#each pairs as item (item.conversation.id)}
        {@const ids = pairParticipantIds(item.conversation)}
        <Sidebar.MenuItem class="w-auto">
          <Tooltip.Root>
            <Tooltip.Trigger
              class="relative flex size-[52px] cursor-pointer items-center justify-center rounded-xl
                transition-colors hover:bg-sidebar-accent {SIDEBAR_ICON_ACTIVE_CLASS}"
              data-active={activeId === item.conversation.id ? 'true' : undefined}
              onclick={() => openPair(item.conversation.id)}
              aria-label={pairTitle(item.conversation)}
              data-testid={`bot-pair-item-${item.conversation.id}`}
            >
              {#if ids !== null}
                <span class="flex -space-x-2">
                  {#each ids as botId, index (botId)}
                    {@const bot = botOf(botId)}
                    <BotAvatar
                      {botId}
                      name={nameOf(botId)}
                      avatar={bot?.avatar ?? null}
                      accentColor={bot?.accentColor ?? null}
                      mask={bot?.avatarMask ?? null}
                      padding={bot?.avatarPadding ?? null}
                      class="size-7 {index === 0 ? 'z-10' : 'ring-2 ring-sidebar'}"
                      fallbackClass="text-[10px]"
                      animated={false}
                      testId="bot-pair-avatar"
                    />
                  {/each}
                </span>
              {:else}
                <BotAvatar
                  botId={item.conversation.id}
                  name="?"
                  class="size-8"
                  fallbackClass="text-sm"
                  animated={false}
                />
              {/if}
              {#if isPairProcessing(item)}
                <span
                  class="absolute right-1 bottom-1 size-2.5 animate-pulse rounded-full bg-sky-500 ring-2 ring-sidebar"
                  title={t('sidebar.botPairsActive')}
                  data-testid="bot-pair-processing"
                ></span>
              {/if}
            </Tooltip.Trigger>
            <Tooltip.Content side="right" class="sidebar-no-select flex max-w-64 flex-col items-stretch gap-0.5">
              <span class="truncate text-sm">{pairTitle(item.conversation)}</span>
              <span class="truncate text-xs opacity-80">{previewOf(item.conversation)}</span>
            </Tooltip.Content>
          </Tooltip.Root>
        </Sidebar.MenuItem>
      {/each}
    </Sidebar.Menu>
  {:else}
    <div class="mt-2" data-testid="bot-pairs-section">
      <button
        type="button"
        class="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 pb-1 text-left text-xs text-muted-foreground select-none"
        aria-expanded={sectionOpen}
        onclick={() => (sectionOpen = !sectionOpen)}
        data-testid="bot-pairs-toggle"
      >
        {#if sectionOpen}
          <ChevronDown size={12} aria-hidden="true" />
        {:else}
          <ChevronRight size={12} aria-hidden="true" />
        {/if}
        <span class="min-w-0 flex-1 truncate">{t('sidebar.botPairs')}</span>
        {#if !sectionOpen}
          <span class="sr-only">{t('sidebar.botPairsFoldedCount', { count: pairs.length })}</span>
          <span
            class="shrink-0 tabular-nums"
            title={t('sidebar.botPairsFoldedCount', { count: pairs.length })}
            aria-hidden="true"
            data-testid="bot-pairs-count">{pairs.length}</span
          >
        {/if}
      </button>
      {#if sectionOpen}
        <Sidebar.Menu class="mt-1">
          {#each pairs as item (item.conversation.id)}
            {@const ids = pairParticipantIds(item.conversation)}
            {@const processing = isPairProcessing(item)}
            {@const preview = previewOf(item.conversation)}
            <Sidebar.MenuItem>
              <div
                class="app-no-drag relative flex w-full items-center"
                data-testid={`bot-pair-row-${item.conversation.id}`}
              >
                <Sidebar.MenuButton
                  class="h-auto min-w-0 flex-1 cursor-pointer gap-2 rounded-lg p-1 {SIDEBAR_ROW_ACTIVE_CLASS} [&_svg]:size-auto"
                  isActive={activeId === item.conversation.id}
                  onclick={() => openPair(item.conversation.id)}
                  data-testid={`bot-pair-item-${item.conversation.id}`}
                >
                  <span class="flex size-12 shrink-0 items-center justify-center">
                    {#if ids !== null}
                      <span class="flex -space-x-2">
                        {#each ids as botId, index (botId)}
                          {@const bot = botOf(botId)}
                          <BotAvatar
                            {botId}
                            name={nameOf(botId)}
                            avatar={bot?.avatar ?? null}
                            accentColor={bot?.accentColor ?? null}
                            mask={bot?.avatarMask ?? null}
                            padding={bot?.avatarPadding ?? null}
                            class="size-8 {index === 0 ? 'z-10' : 'ring-2 ring-sidebar'}"
                            fallbackClass="text-[10px]"
                            animated={false}
                            testId="bot-pair-avatar"
                          />
                        {/each}
                      </span>
                    {:else}
                      <BotAvatar
                        botId={item.conversation.id}
                        name="?"
                        class="size-10"
                        fallbackClass="text-base"
                        animated={false}
                      />
                    {/if}
                  </span>
                  <span class="grid min-w-0 flex-1 gap-0.5 text-left leading-tight">
                    <span class="flex items-center justify-between gap-1">
                      <span class="min-w-0 flex-1 truncate text-sm" data-testid="bot-pair-name"
                        >{pairTitle(item.conversation)}</span
                      >
                      <span class="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                        {formatPairTime(
                          item.conversation.lastMessageAt ?? item.conversation.createdAt,
                        )}
                      </span>
                    </span>
                    <span
                      class="flex min-h-4 min-w-0 items-center gap-1 text-xs text-muted-foreground"
                    >
                      {#if processing}
                        <span
                          class="flex shrink-0 items-center gap-0.5 text-sky-600 dark:text-sky-400"
                          title={t('sidebar.botPairsActive')}
                          data-testid="bot-pair-processing"
                        >
                          <Loader2 size={12} class="shrink-0 animate-spin" aria-hidden="true" />
                          {#if item.activeDelegationCount > 0}
                            <span class="text-[10px]">
                              {t('sidebar.botPairsActiveCount', {
                                count: item.activeDelegationCount,
                              })}
                            </span>
                          {/if}
                        </span>
                      {/if}
                      <span class="min-w-0 flex-1 truncate" data-testid="bot-pair-preview"
                        >{preview}</span
                      >
                    </span>
                  </span>
                </Sidebar.MenuButton>
              </div>
            </Sidebar.MenuItem>
          {/each}
        </Sidebar.Menu>
      {/if}
    </div>
  {/if}
{/if}
