<script lang="ts">
  import { t } from '$lib/i18n';
  import { shell } from '$lib/stores/shell.svelte';
  import { plugins } from '../plugins/plugins.svelte';
  import ExtensionInstalled from './ExtensionInstalled.svelte';
  import ExtensionLocalSkills from './ExtensionLocalSkills.svelte';
  import ExtensionMine from './ExtensionMine.svelte';
  import ExtensionMarket from './ExtensionMarket.svelte';
  import ExtensionPending from './ExtensionPending.svelte';
  import ExtensionUpdates from './ExtensionUpdates.svelte';
  import PluginsSection from '../settings/PluginsSection.svelte';
  import {
    EXTENSION_CENTER_TABS,
    extensionTabForKey,
    isExtensionCenterRightGroupLead,
    type ExtensionCenterTab,
  } from './tabs';
  import { updatablePlugins } from './updates-view';

  /**
   * 扩展中心的分组 tab 条 + 内容（市场 / 待安装 / 已安装 / 更新 / 本机技能 / 我的 / 设置）：
   * 宽屏设置页（设置 → 扩展中心分类）与窄屏「扩展」tab 页共用，当前分组都在
   * shell store 里，两边切换状态互通。
   *
   * D105 P4：技能 / 连接 / MCP / 邮件由插件贡献、安装后自动归类，作为
   * 「已安装」列表顶部的筛选条件呈现；本机应用协作收编为已安装页的系统卡，旧
   * `localCollab` 深链由 shell 落到已安装页并滚动到该卡。旧技能目录死代码
   * （ExtensionSkills / skillMarket / skills.presets）已随本阶段删除。
   *
   * 「待安装」页签（2026-12）：市场插件下载完成后、用户确认安装前的暂存区。
   * 页签上的数字是待安装数量（侧栏扩展中心按钮同口径）；下载中的条目也在这里
   * 显示进度，但只在下载完成后才计入数量。
   *
   * 「更新」页签（2026-12）：有更新的已安装插件聚合页——页签角标是有更新插件数
   * （与已安装页的更新徽标同口径 `updateAvailable !== null`），页内顶部右侧提供
   * 检查更新 / 全部更新。
   *
   * 「设置」页签：原设置「插件」分区（插件供应链与更新设置）并入扩展中心后的落点，
   * 渲染与设置分区同一份 PluginsSection。
   *
   * `bleed`：宽屏设置页用——外层不再给横向留白，扩展中心自己把滚动区铺满整行
   * （滚动条贴到应用右缘），留白改由各分组滚动容器内边距提供；窄屏「扩展」tab
   * 页由外层容器给留白，保持默认 false。
   */

  let { bleed = false }: { bleed?: boolean } = $props();

  const TAB_LABEL_KEYS = {
    market: 'extensionCenter.tabs.market',
    pending: 'extensionCenter.tabs.pending',
    installed: 'extensionCenter.tabs.installed',
    updates: 'extensionCenter.tabs.updates',
    local: 'extensionCenter.tabs.local',
    mine: 'extensionCenter.tabs.mine',
    settings: 'extensionCenter.tabs.settings',
  } as const;

  const tab = $derived(shell.extensionCenterTab);
  /** 「更新」页签角标：已安装且有新版本的插件数（> 0 才显示）。 */
  const updateCount = $derived(updatablePlugins(plugins.plugins).length);

  let tablist = $state<HTMLDivElement | null>(null);

  function select(next: ExtensionCenterTab): void {
    shell.extensionCenterTab = next;
    if (next !== 'installed') shell.extensionCenterFilter = 'all';
  }

  function tabId(item: ExtensionCenterTab): string {
    return `extension-center-tab-${item}`;
  }

  function panelId(item: ExtensionCenterTab): string {
    return `extension-center-tabpanel-${item}`;
  }

  /** WAI-ARIA tabs：左右方向键 / Home / End 切换分组并把焦点移到新页签上。 */
  function onTablistKeydown(event: KeyboardEvent): void {
    const next = extensionTabForKey(tab, event.key);
    if (next === null) return;
    event.preventDefault();
    select(next);
    tablist?.querySelector<HTMLElement>(`#${tabId(next)}`)?.focus();
  }
</script>

<!-- 页签按钮的 -mb-px 让选中下划线压住分隔线，代价是内容比容器高 1px；
     overflow-x-auto 会把另一轴的 visible 计算成 auto，那 1px 就变成常驻的纵向
     滚动条。overflow-y-hidden 必须保留（裁掉的正是下划线外溢的那 1px）。
     mobile-hide-scrollbar：手机端隐藏横向滚动条、保留触摸横滑（见 app.css）。 -->
<div
  class="mobile-hide-scrollbar flex shrink-0 items-center gap-1 overflow-x-auto overflow-y-hidden border-b {bleed
    ? 'px-6 pt-4 sm:px-16 sm:pt-6'
    : ''}"
  role="tablist"
  bind:this={tablist}
  data-testid="extension-center-tabs"
>
  {#each EXTENSION_CENTER_TABS as item (item)}
    <!-- 「我的」「设置」是右侧管理组：组首（我的）加自适应左边距推到行右端，
         「设置」紧跟其后成一组；组内不能两条都加，否则会平分左侧空隙而被撑开。
         窄屏横向溢出（ml-auto 失效）时组首的 pl-4 保留与左侧内容的分隔。
         （DOM 顺序不变，方向键按 market → pending → installed → updates → local → mine → settings 循环）。 -->
    <button
      type="button"
      role="tab"
      id={tabId(item)}
      aria-selected={tab === item}
      aria-controls={panelId(item)}
      tabindex={tab === item ? 0 : -1}
      class="-mb-px shrink-0 border-b-2 px-3 py-1.5 text-sm whitespace-nowrap transition-colors
        {isExtensionCenterRightGroupLead(item) ? 'ml-auto pl-4' : ''}
        {tab === item
        ? 'border-foreground font-medium text-foreground'
        : 'border-transparent text-muted-foreground hover:text-foreground'}"
      onclick={() => select(item)}
      onkeydown={onTablistKeydown}
      data-testid={`extension-center-tab-${item}`}
    >
      {t(TAB_LABEL_KEYS[item])}
      {#if item === 'pending' && plugins.pendingCount > 0}
        <span
          class="ml-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1
            text-[10px] leading-none font-medium text-primary-foreground"
          data-testid="extension-center-pending-count"
        >
          {plugins.pendingCount}
        </span>
      {:else if item === 'updates' && updateCount > 0}
        <span
          class="ml-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1
            text-[10px] leading-none font-medium text-primary-foreground"
          data-testid="extension-center-updates-count"
        >
          {updateCount}
        </span>
      {/if}
    </button>
  {/each}
</div>

<div
  role="tabpanel"
  id={panelId(tab)}
  aria-labelledby={tabId(tab)}
  class="@container flex min-h-0 flex-1 flex-col"
>
  {#if tab === 'market'}
    <ExtensionMarket {bleed} />
  {:else if tab === 'pending'}
    <ExtensionPending {bleed} />
  {:else if tab === 'updates'}
    <ExtensionUpdates {bleed} />
  {:else if tab === 'local'}
    <!-- 本机技能：~/.agents/skills 等的静态扫描结果（启用后才物化进技能库）。 -->
    <ExtensionLocalSkills {bleed} />
  {:else if tab === 'mine'}
    <!-- 我的插件（设计 72 §7）：投稿 / 编辑 / 撤回投稿 / 自主下架 / 投稿新版本。 -->
    <ExtensionMine {bleed} />
  {:else if tab === 'settings'}
    <!-- 与市场 / 已安装同构：内容自己滚动。宽屏设置页里扩展中心撑满剩余高度后
         在此收敛出内层滚动；高度不受限的嵌入场景（如窄屏设置详情页）自然撑开，
         由外层容器滚动。 -->
    <div
      class="min-h-0 w-full flex-1 overflow-x-hidden overflow-y-auto pt-3 {bleed
        ? 'px-6 pb-4 sm:px-16 sm:pb-6'
        : 'pr-0.5 pb-4'}"
      data-testid="extension-center-settings"
    >
      <PluginsSection />
    </div>
  {:else}
    <ExtensionInstalled {bleed} />
  {/if}
</div>
