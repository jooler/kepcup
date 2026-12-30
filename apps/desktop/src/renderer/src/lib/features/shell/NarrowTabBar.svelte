<script lang="ts">
  import type { Component } from 'svelte';
  import { Blocks, BookUser, MessagesSquare, UserRound, type LucideIcon } from '@lucide/svelte';
  import { t, type MessageKey } from '$lib/i18n';
  import { plugins } from '$lib/features/plugins/plugins.svelte';
  import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
  import { connectFriendRequests } from '$lib/features/contacts/connect-friend-requests.svelte';
  import { pendingCardCountLabel } from '$lib/features/sidebar/pending-card-badge';
  import { shell } from '$lib/stores/shell.svelte';
  import { untrack } from 'svelte';
  import { narrowLayout } from './narrow-layout.svelte';
  import { narrowTabsFor, type NarrowTab } from './narrow-layout';
  import { teamContext } from '$lib/features/team/team-context.svelte';

  /**
   * 窄屏底部全局 tab（33-narrow-layout）：对话 / 通讯录 / 扩展 / 我，移动应用的
   * 第一层导航。图标与文案取自既有入口（侧栏对话列表、设置「通讯录」、扩展中心、
   * 用户），当前项高亮；进入详情层（对话详情 / Bot 覆盖层）时整个 tab 栏由
   * NarrowShell 收起。
   *
   * 「扩展」图标上叠待安装数量角标（与宽屏侧栏扩展中心按钮同口径）：从别的 tab
   * 进入扩展时若有待安装，直接落到「待安装」页签（已在扩展页时点击不改子页签）。
   */
  const TAB_META: Record<NarrowTab, { icon: LucideIcon; labelKey: MessageKey }> = {
    chats: { icon: MessagesSquare, labelKey: 'narrow.tabChats' },
    contacts: { icon: BookUser, labelKey: 'narrow.tabContacts' },
    extensions: { icon: Blocks, labelKey: 'narrow.tabExtensions' },
    me: { icon: UserRound, labelKey: 'narrow.tabMe' },
  };

  // 团队服务器模式下底部不渲染「扩展」（用户端没有配置扩展的能力）；个人版
  // / 无团队上下文保持原 4 个 tab。
  const tabs = $derived(narrowTabsFor(teamContext.endpointIsTeam));

  function select(tab: NarrowTab): void {
    const entering = narrowLayout.tab !== tab;
    narrowLayout.selectTab(tab);
    if (tab === 'contacts') connectFriendRequests.markSeen();
    if (tab === 'extensions' && entering && plugins.pendingCount > 0) {
      shell.extensionCenterTab = 'pending';
    }
  }

  const friendRequestBadge = $derived(pendingCardCountLabel(connectFriendRequests.unseenCount));
  const friendRequestBadgeLabel = $derived(
    t('contacts.friendRequestsBadge', { count: connectFriendRequests.unseenCount }),
  );
  // 好友请求在 Connect 就绪与每次同步成功后刷新（与宽屏左栏同口径）。
  $effect(() => {
    if (connectIm.status !== 'ready') return;
    const revision = connectIm.syncRevision;
    void revision;
    void untrack(() => connectFriendRequests.refresh());
  });

  // 窄屏没有侧栏，启动时在这里拉一次已安装清单对待安装记录对账（角标跨重启保留）。
  // 只服务于「扩展」tab 角标：团队模式下该 tab 已隐藏，不拉插件清单。
  $effect(() => {
    if (teamContext.endpointIsTeam) return;
    plugins.start();
    void plugins.load();
  });
</script>

<nav
  class="flex h-14 shrink-0 items-stretch border-t bg-sidebar text-sidebar-foreground"
  aria-label={t('narrow.tabBarLabel')}
  data-testid="narrow-tab-bar"
>
  <div class="mx-auto flex h-full w-full max-w-3xl items-stretch">
    {#each tabs as tab (tab)}
      {@const meta = TAB_META[tab]}
      {@const Icon = meta.icon as unknown as Component<{ class?: string }>}
      <button
        type="button"
        class="relative flex flex-1 cursor-pointer flex-col items-center justify-center gap-0.5
        transition-colors {narrowLayout.tab === tab
          ? 'text-foreground'
          : 'text-muted-foreground hover:text-foreground'}"
        aria-current={narrowLayout.tab === tab ? 'page' : undefined}
        onclick={() => select(tab)}
        data-testid={`narrow-tab-${tab}`}
      >
        {#if narrowLayout.tab === tab}
          <!-- 当前项指示条（顶部短横线）：仅靠文字色差在 11px 字号下不够醒目 -->
          <span class="absolute top-0 h-0.5 w-8 rounded-full bg-foreground" aria-hidden="true"
          ></span>
        {/if}
        <!-- 图标纯装饰：tab 文案即可达性标签；扩展图标右上角叠待安装数量角标。 -->
        <span class="relative">
          <Icon class="size-5" />
          {#if tab === 'extensions' && plugins.pendingCount > 0}
            <span
              class="absolute -top-1 -right-2 flex h-4 min-w-4 items-center justify-center rounded-full
              bg-primary px-1 text-[10px] leading-none font-medium text-primary-foreground"
              data-testid="narrow-tab-pending-badge"
            >
              {plugins.pendingCount}
            </span>
          {:else if tab === 'contacts' && friendRequestBadge !== ''}
            <span
              class="absolute -top-1 -right-2 flex h-4 min-w-4 items-center justify-center rounded-full
              bg-primary px-1 text-[10px] leading-none font-medium text-primary-foreground"
              aria-label={friendRequestBadgeLabel}
              title={friendRequestBadgeLabel}
              data-testid="narrow-tab-friend-request-badge"
            >
              {friendRequestBadge}
            </span>
          {/if}
        </span>
        <span class="text-[11px] leading-none {narrowLayout.tab === tab ? 'font-medium' : ''}">
          {t(meta.labelKey)}
        </span>
      </button>
    {/each}
  </div>
</nav>
