<script lang="ts">
  /**
   * 「KepCup Connect」设置分区（设置页顶层条目，位于「个人资料」下方）：
   * 左右两栏布局，左栏是条目列表（图标 + 名称 + 选中态），右栏是对应内容。
   *
   * 条目集合是可扩展的注册表（connect-settings-entries.ts）：
   * - 账户（第一项，默认）：Connect 手机验证码 / OAuth 登录、账号资料展示与修改
   *   （复用 ConnectAccountPanel，沿用既有 RPC）；
   * - 我的插件（第二项）：原扩展中心「我的」页签内容（复用 ExtensionMine：已上架 /
   *   审核中 / 待投稿 / 失败四个页签、本地预审、投稿流程）；该页签已从扩展中心移除，
   *   此处为唯一入口。
   *
   * 纵向空间与「模型」「智能体」分区一致：两栏卡撑满剩余高度，滚动归右栏内容自己。
   */
  import { Package, UserRound, type LucideIcon } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import ConnectAccountPanel from './ConnectAccountPanel.svelte';
  import ExtensionMine from '$lib/features/extension-center/ExtensionMine.svelte';
  import {
    CONNECT_SETTINGS_DEFAULT_ENTRY,
    CONNECT_SETTINGS_ENTRIES,
    connectSettingsEntryLabelKey,
    type ConnectSettingsEntryId,
  } from './connect-settings-entries';

  const ENTRY_ICONS: Record<ConnectSettingsEntryId, LucideIcon> = {
    account: UserRound,
    'my-plugins': Package,
  };

  let selected = $state<ConnectSettingsEntryId>(CONNECT_SETTINGS_DEFAULT_ENTRY);
</script>

<div class="flex min-h-0 flex-1 flex-col" data-testid="settings-connect">
  <!-- 两栏卡以剩余高度为最大高度：右栏内容超出时由栏内自己滚（账户面板滚动 /
       我的插件列表滚动），卡外（整个设置页）不出现滚动条。 -->
  <div
    class="flex min-h-0 flex-1 flex-col gap-0 overflow-hidden rounded-xl border sm:flex-row"
    data-testid="connect-two-pane"
  >
    <!-- 左栏：窄屏横向滚动条，宽屏纵向导航 -->
    <aside
      class="shrink-0 border-b p-2 sm:flex sm:min-h-0 sm:w-56 sm:flex-col sm:border-r sm:border-b-0"
    >
      <nav
        class="flex gap-1 overflow-x-auto sm:min-h-0 sm:flex-1 sm:flex-col sm:overflow-y-auto"
        data-testid="connect-settings-nav"
      >
        {#each CONNECT_SETTINGS_ENTRIES as entry (entry.id)}
          {@const Icon = ENTRY_ICONS[entry.id]}
          <button
            type="button"
            class="flex shrink-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors {selected ===
            entry.id
              ? 'bg-accent font-medium text-accent-foreground'
              : 'hover:bg-accent/50'}"
            aria-current={selected === entry.id ? 'true' : undefined}
            onclick={() => (selected = entry.id)}
            data-testid={`connect-settings-nav-${entry.id}`}
          >
            <Icon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="truncate">{t(connectSettingsEntryLabelKey(entry.id))}</span>
          </button>
        {/each}
      </nav>
    </aside>

    <!-- 右栏内容：按当前条目渲染对应面板 -->
    <div
      class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      data-testid="connect-settings-detail"
    >
      {#if selected === 'account'}
        <div
          class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-4 sm:p-5"
          data-testid="connect-settings-account"
        >
          <ConnectAccountPanel />
        </div>
      {:else}
        <!-- 外层不给 padding：ExtensionMine 的根节点就是滚动容器并自带内边距
             （px-4 pb-4 sm:px-5 sm:pb-5），铺满整栏后滚动条贴住卡片右边框；
             外层再加 padding 会把滚动容器整体内缩，滚动条与边框之间出现空隙。 -->
        <div
          class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          data-testid="connect-settings-my-plugins"
        >
          <ExtensionMine />
        </div>
      {/if}
    </div>
  </div>
</div>
