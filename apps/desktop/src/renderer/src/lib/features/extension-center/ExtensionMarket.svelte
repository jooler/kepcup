<script lang="ts">
  import type { PluginMarketDetail, PluginMarketEntry } from '@kepcup/shared';
  import { ChevronRight } from '@lucide/svelte';
  import { errorText, i18n, t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { core } from '$lib/rpc/client.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import Markdown from '../chats/Markdown.svelte';
  import { plugins } from '../plugins/plugins.svelte';
  import PluginIcon from '../plugins/PluginIcon.svelte';
  import PluginInstallDialog from '../plugins/PluginInstallDialog.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import { Input } from '$lib/components/ui/input';
  import { formatBytes } from '../settings/mcpb-install';
  import {
    MARKET_CATEGORIES,
    categoryKeysOf,
    categoryMarketEntries,
    createMarketNav,
    descriptionPreview,
    homeMarketSections,
    marketNavBack,
    marketNavGo,
    marketNavPush,
    marketNavSearch,
    marketNavSelectBrowse,
    marketNavTrail,
    searchMarketEntries,
    sortMarketLatest,
    visibleMarketEntries,
    type MarketCategoryKey,
    type MarketNav,
    type MarketView,
  } from './market-view';
  import { createDebouncedSearch } from './market-search';

  /**
   * 扩展中心 →「市场」分组（D104 P1-3；2026-12 按类别首页 + 插件详情页改版）：
   *
   * - 首页按贡献类别分区（对齐 Edge 扩展市场首页）：每个类别展示最新上架的若干插件
   *   （`homeMarketSections`，updatedAt 降序），类别标题右侧「查看全部」进入类别页；
   *   顶部还有「全部插件」总入口与类别 chip。
   * - 类别页展示该类别全部插件；「全部插件」可见所有条目；搜索独立成视图。
   * - 详情页（应用内视图，非弹窗）展示图标、名称、tier、作者、类别、描述 / 能力摘要
   *   与元数据（版本、更新时间、大小、来源、ID、兼容性、安装状态、撤销状态）。设计
   *   72 起：市场卡片不再直接安装，安装 / 更新统一在详情页操作；详情页经
   *   `plugins.marketplace.detail` 展示 README markdown（现有 Markdown 管线渲染）与
   *   截图媒体（服务端返回带临时令牌的 URL，直接加载）。
   * - 加密插件（`entry.encrypted`）：详情页显示解锁密码输入框，输入 8–128 字节密码
   *   后点安装 / 更新；core 先 unlock 拿短时效下载地址，再下载容器、worker 解密、
   *   走现有 .kepcup 校验与安装（设计 72 §5）。
   * - 认证 / 社区区分保留：市场默认展示全部已上架插件（含社区投稿审核通过的条目）；
   *   顶部开关可「收起社区插件」只看认证（首页 / 类别 / 全部 / 搜索同口径）；条目 tier
   *   徽标恒显示。
   * - 搜索同时请求服务端（设计 72 §3.1）：输入防抖后调 `plugins.searchMarket`，服务端
   *   命中而本地没有的条目由 core 与渲染层并入本地市场列表（`plugins.market`）。
   *
   * 市场未启用（自建市场缺公钥）时只显示状态横幅，不发任何请求；卡片图标来自索引
   * 内联的 `summary.icon`（不发起远程图片请求），索引 / 包里没有可用图标时回落宿主
   * 默认图标。
   *
   * `bleed`：宽屏设置页里滚动区铺满整行（滚动条贴应用右缘），留白由滚动容器的
   * 内边距提供；窄屏由外层容器给留白，默认 false。
   */

  let { bleed = false }: { bleed?: boolean } = $props();

  $effect(() => {
    plugins.start();
    // 每次挂载都强制拉一次：用户可能刚在「已安装」页切换了市场端点（关闭 ↔ 官方 ↔
    // 自建），缓存里的 status / 条目已经不代表当前端点；disabled 时刷新按钮也不可点。
    void plugins.loadMarket(true);
  });

  let nav = $state<MarketNav>(createMarketNav());
  let query = $state('');
  // 默认展示全部已上架插件（含审核通过后发布的社区条目），点顶部开关可收起社区只看认证。
  let showCommunity = $state(true);
  /** 服务端搜索输入防抖（ms）：输入停顿后才请求后端，避免每次按键都打请求。 */
  const REMOTE_SEARCH_DEBOUNCE_MS = 250;
  const remoteSearch = createDebouncedSearch({
    debounceMs: REMOTE_SEARCH_DEBOUNCE_MS,
    onSearch: (term) => {
      void plugins.searchMarket(term);
    },
  });

  $effect(() => {
    return () => remoteSearch.cancel();
  });
  let installOpen = $state(false);
  let target = $state<
    { id: string; version?: string; encrypted?: boolean; password?: string } | undefined
  >(undefined);
  /** 详情页描述是否展开（切换到别的视图时复位）。 */
  let expanded = $state(false);
  let scroller = $state<HTMLDivElement | null>(null);
  /** 详情接口（README / 截图 / 版本）；null = 无详情或加载失败，退回索引字段。 */
  let detailInfo = $state<PluginMarketDetail | null>(null);
  let detailLoading = $state(false);
  /** 加密插件的解锁密码（仅内存，切换详情 / 关闭市场即清空）。 */
  let unlockPassword = $state('');

  const status = $derived(plugins.marketStatus);
  const current = $derived(nav.current);
  const trail = $derived(marketNavTrail(nav));

  /** 当前可见条目（社区未展开时不含社区插件）。 */
  const visibleEntries = $derived(visibleMarketEntries(plugins.market, showCommunity));
  const homeSections = $derived(homeMarketSections(visibleEntries));
  const allEntries = $derived(sortMarketLatest(visibleEntries));
  const categoryEntries = $derived(
    current.kind === 'category' ? categoryMarketEntries(visibleEntries, current.category) : [],
  );
  const searchResults = $derived(
    current.kind === 'search' ? searchMarketEntries(visibleEntries, current.query) : [],
  );
  const detailEntry = $derived(
    current.kind === 'detail'
      ? (plugins.market.find((entry) => entry.id === current.pluginId) ?? null)
      : null,
  );
  const detailPluginId = $derived(current.kind === 'detail' ? current.pluginId : null);
  const unlockPasswordValid = $derived.by(() => {
    const bytes = new TextEncoder().encode(unlockPassword).length;
    return bytes >= 8 && bytes <= 128;
  });

  $effect(() => {
    const id = detailPluginId;
    detailInfo = null;
    unlockPassword = '';
    if (id === null) return;
    void loadDetail(id);
  });

  async function loadDetail(id: string): Promise<void> {
    detailLoading = true;
    try {
      const result = (await core.call('plugins.marketplace.detail', { id })) as {
        detail: PluginMarketDetail | null;
      };
      if (detailPluginId === id) detailInfo = result.detail;
    } catch {
      if (detailPluginId === id) detailInfo = null;
    } finally {
      if (detailPluginId === id) detailLoading = false;
    }
  }
  const categoryViewKey = $derived(current.kind === 'category' ? current.category : null);
  const searchViewQuery = $derived(current.kind === 'search' ? current.query : '');

  type CategoryChip = 'all' | MarketCategoryKey;
  /** 类别 chip 只列出市场里实际有条目的类别（空类别不展示）；`other` 有兜底条目时才有。 */
  const presentCategories = $derived.by((): MarketCategoryKey[] => {
    const present: MarketCategoryKey[] = [];
    for (const entry of plugins.market) {
      for (const category of categoryKeysOf(entry)) {
        if (!present.includes(category)) present.push(category);
      }
    }
    return present;
  });
  const chipCategories = $derived.by((): CategoryChip[] => [
    'all',
    ...MARKET_CATEGORIES.filter((category) => presentCategories.includes(category)),
    ...(presentCategories.includes('other') ? (['other'] as CategoryChip[]) : []),
  ]);
  const activeChip = $derived<CategoryChip | null>(
    current.kind === 'all' ? 'all' : current.kind === 'category' ? current.category : null,
  );

  const browseEmpty = $derived.by(() => {
    switch (current.kind) {
      case 'home':
        return homeSections.length === 0;
      case 'category':
        return categoryEntries.length === 0;
      case 'all':
        return allEntries.length === 0;
      case 'search':
        return searchResults.length === 0;
      default:
        return false;
    }
  });
  /**
   * 同步不可用（失败 degraded / 从未成功过 stale）且从未加载到任何条目：横幅已经解释了
   * 原因，不再渲染「市场里暂时没有可用的插件」的误导性空态（真的同步成功但市场为空
   * 是 `ok` 状态，空态照常显示；有缓存条目或搜索无结果也照常显示）。
   */
  const syncFailedWithoutEntries = $derived(
    plugins.marketStatus !== null &&
      (plugins.marketStatus.state === 'degraded' || plugins.marketStatus.state === 'stale') &&
      plugins.market.length === 0,
  );
  const nothingToShow = $derived(
    current.kind !== 'detail' && (plugins.market.length === 0 || browseEmpty),
  );

  function resetScroll(): void {
    requestAnimationFrame(() => scroller?.scrollTo({ top: 0 }));
  }

  /** 切换到新导航状态：同步搜索框（离开搜索视图清空待发的服务端搜索）并复位滚动 / 展开状态。 */
  function navigate(next: MarketNav): void {
    // 离开搜索视图 / 切换视图：取消待发的服务端搜索，不再发请求。
    remoteSearch.cancel();
    nav = next;
    query = next.current.kind === 'search' ? next.current.query : '';
    expanded = false;
    resetScroll();
  }

  function goBack(): void {
    navigate(marketNavBack(nav));
  }

  function goToTrail(index: number): void {
    navigate(marketNavGo(nav, index));
  }

  function openDetail(entry: PluginMarketEntry): void {
    if (current.kind === 'detail' && current.pluginId === entry.id) return;
    navigate(marketNavPush(nav, { kind: 'detail', pluginId: entry.id }));
  }

  function openCategory(category: MarketCategoryKey): void {
    navigate(marketNavSelectBrowse(nav, { kind: 'category', category }));
  }

  function openAll(): void {
    navigate(marketNavSelectBrowse(nav, { kind: 'all' }));
  }

  function selectChip(chip: CategoryChip): void {
    if (chip === 'all') openAll();
    else openCategory(chip);
  }

  function onSearchInput(value: string): void {
    const wasSearch = current.kind === 'search';
    query = value;
    nav = marketNavSearch(nav, value);
    if (!wasSearch) {
      expanded = false;
      resetScroll();
    }
    // 输入防抖后请求服务端搜索（清空输入时只取消待发请求；失败由 store 记日志，本地结果照常显示）。
    remoteSearch.schedule(value);
  }

  function viewLabel(view: MarketView): string {
    switch (view.kind) {
      case 'home':
        return t('plugins.market.nav.home');
      case 'all':
        return t('plugins.market.all');
      case 'category':
        return categoryLabel(view.category);
      case 'search':
        return t('plugins.market.searchBreadcrumb', { query: view.query });
      case 'detail':
        return plugins.market.find((entry) => entry.id === view.pluginId)?.name ?? view.pluginId;
    }
  }

  function categoryLabel(category: MarketCategoryKey): string {
    return t(`plugins.market.category.${category}`);
  }

  function categoriesText(entry: PluginMarketEntry): string {
    return categoryKeysOf(entry).map(categoryLabel).join(' · ');
  }

  function formatDate(timestamp: number): string {
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return '—';
    try {
      return new Intl.DateTimeFormat(i18n.locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }).format(date);
    } catch {
      return date.toLocaleDateString();
    }
  }

  function openInstall(entry: PluginMarketEntry): void {
    target = {
      id: entry.id,
      version: entry.version,
      encrypted: entry.encrypted,
      ...(entry.encrypted ? { password: unlockPassword } : {}),
    };
    installOpen = true;
  }

  function detailActionDisabled(entry: PluginMarketEntry): boolean {
    if (!canAct(entry)) return true;
    if (entry.encrypted && !unlockPasswordValid) return true;
    return false;
  }

  function detailActionLabel(entry: PluginMarketEntry): string {
    if (entry.installed === null) {
      return entry.encrypted
        ? t('plugins.market.detail.unlockInstall')
        : t('plugins.market.install');
    }
    if (entry.installed.updateAvailable) {
      return t('plugins.market.updateTo', { version: entry.version });
    }
    return t('plugins.market.installed', { version: entry.installed.version });
  }

  function manageInInstalled(): void {
    shell.openExtensionCenter('installed');
  }

  function actionLabel(entry: PluginMarketEntry): string {
    if (entry.installed === null) return t('plugins.market.install');
    if (entry.installed.updateAvailable) {
      return t('plugins.market.updateTo', { version: entry.version });
    }
    return t('plugins.market.installed', { version: entry.installed.version });
  }

  function canAct(entry: PluginMarketEntry): boolean {
    if (entry.revoked !== null) return false;
    if (!entry.compatible) return false;
    return entry.installed === null || entry.installed.updateAvailable;
  }

  /** 按钮 testid 跟随三种状态：未装 → install；已装有更新 → update；已装无更新 → installed（禁用）。 */
  function actionTestId(entry: PluginMarketEntry): string {
    if (entry.installed === null) return `plugins-market-install-${entry.id}`;
    if (entry.installed.updateAvailable) return `plugins-market-update-${entry.id}`;
    return `plugins-market-installed-${entry.id}`;
  }

  async function refresh(): Promise<void> {
    try {
      await plugins.refreshMarket();
    } catch (caught) {
      const code = (caught as { code?: string } | undefined)?.code;
      const message = caught instanceof Error ? caught.message : String(caught);
      toast.error(t('plugins.toast.failed', { reason: errorText(code, message) }));
    }
  }
</script>

<div
  class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-3 {bleed
    ? 'px-6 pb-4 sm:px-16 sm:pb-6'
    : 'pr-0.5'}"
  bind:this={scroller}
  data-testid="extension-market"
>
  <div class="mb-3 flex items-start justify-between gap-2 px-0.5">
    {#if current.kind === 'home'}
      <div class="min-w-0">
        <h2 class="text-sm font-medium">{t('plugins.market.title')}</h2>
      </div>
    {:else}
      <div class="flex min-w-0 flex-1 items-center gap-1">
        <nav
          class="flex min-w-0 items-center gap-1 text-sm"
          aria-label={t('plugins.market.title')}
          data-testid="plugins-market-breadcrumb"
        >
          {#each trail as item, index (index)}
            {#if index > 0}
              <ChevronRight class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            {/if}
            {#if index < trail.length - 1}
              <button
                type="button"
                class="max-w-48 min-w-0 truncate rounded-sm text-muted-foreground transition-colors hover:text-foreground"
                onclick={() => goToTrail(index)}
                data-testid={`plugins-market-crumb-${index}`}
              >
                {viewLabel(item)}
              </button>
            {:else}
              <span
                class="max-w-56 min-w-0 truncate font-medium"
                aria-current="page"
                data-testid="plugins-market-crumb-current"
              >
                {viewLabel(item)}
              </span>
            {/if}
          {/each}
        </nav>
      </div>
    {/if}
    <div class="flex shrink-0 items-center gap-1.5">
      {#if current.kind === 'home'}
        <Button
          size="sm"
          variant="ghost"
          class="h-7 shrink-0 gap-0.5 px-2"
          onclick={openAll}
          data-testid="plugins-market-all"
        >
          {t('plugins.market.all')}
          <ChevronRight class="size-3.5" aria-hidden="true" />
        </Button>
      {/if}
      <Button
        size="sm"
        variant="secondary"
        class="shrink-0"
        disabled={plugins.marketLoading || status?.state === 'disabled'}
        onclick={() => void refresh()}
        data-testid="plugins-market-refresh"
      >
        {plugins.marketLoading ? t('plugins.market.refreshing') : t('plugins.market.refresh')}
      </Button>
    </div>
  </div>

  {#if status !== null}
    {#if status.state === 'disabled'}
      <p class="mb-3 px-0.5 text-xs text-muted-foreground" data-testid="plugins-market-status">
        {status.disabledReason === 'no_custom_key'
          ? t('plugins.market.status.disabled.no_custom_key')
          : t('plugins.market.status.disabled.no_keys')}
      </p>
    {:else}
      <div class="mb-3 px-0.5 text-xs text-muted-foreground" data-testid="plugins-market-status">
        {#if status.state === 'degraded'}
          <p class="text-amber-600 dark:text-amber-500">
            {t('plugins.market.status.degraded', { error: status.error ?? '' })}
          </p>
        {:else if status.state === 'stale'}
          <p class="text-amber-600 dark:text-amber-500">{t('plugins.market.status.stale')}</p>
        {/if}
        {#if status.endpoint === 'custom'}
          <p>{t('plugins.market.status.custom')}</p>
        {/if}
      </div>
    {/if}
  {/if}

  {#if current.kind !== 'detail'}
    <div class="mb-3 flex flex-wrap items-center gap-2 px-0.5">
      <Input
        class="h-8 w-56 text-sm"
        placeholder={t('plugins.market.search')}
        aria-label={t('plugins.market.search')}
        value={query}
        oninput={(event) => onSearchInput(event.currentTarget.value)}
        onkeydown={(event) => {
          if (event.key === 'Escape' && query.length > 0) {
            event.preventDefault();
            onSearchInput('');
          }
        }}
        data-testid="plugins-market-search"
      />
      <div class="flex flex-wrap items-center gap-1" data-testid="plugins-market-cats">
        {#each chipCategories as chip (chip)}
          <Button
            size="sm"
            variant={activeChip === chip ? 'secondary' : 'ghost'}
            class="h-7 px-2 text-xs"
            aria-pressed={activeChip === chip}
            onclick={() => selectChip(chip)}
            data-testid={`plugins-market-cat-${chip}`}
          >
            {chip === 'all' ? t('plugins.market.category.all') : categoryLabel(chip)}
          </Button>
        {/each}
      </div>
      <Button
        size="sm"
        variant="ghost"
        class="h-7 shrink-0 px-2 text-xs"
        aria-pressed={showCommunity}
        onclick={() => (showCommunity = !showCommunity)}
        data-testid="plugins-market-community-toggle"
      >
        {showCommunity ? t('plugins.market.communityHide') : t('plugins.market.communityShow')}
      </Button>
    </div>
  {/if}

  {#if status?.state === 'disabled'}
    <!-- 未启用：只显示上面的横幅，不渲染列表与空态（避免「市场里没有插件」的误导）。 -->
  {:else if plugins.marketError !== null}
    <p class="px-0.5 text-xs text-destructive" role="alert" data-testid="plugins-market-error">
      {t('plugins.loadFailed', { reason: plugins.marketError })}
    </p>
  {:else if current.kind === 'detail'}
    <!-- 详情页按长文档阅读：限宽 + 居中（与设置「模型」「智能体」分区同宽 max-w-5xl），
         窗口继续变宽时不再把描述 / 元数据拉长；滚动容器仍全宽，滚动条贴应用右缘。 -->
    <!-- 顶部大号留白（pt-10 = 40px，加上顶栏下方 mb-3 共 52px）：详情页像独立阅读页，
         头部与面包屑之间拉开呼吸感；首页 / 类别 / 搜索不受影响。 -->
    <div class="mx-auto w-full max-w-5xl pt-10" data-testid="plugins-market-detail-frame">
      {#if detailEntry !== null}
        {@render detail(detailEntry)}
      {:else}
        {@render detailMissing()}
      {/if}
    </div>
  {:else if nothingToShow && !syncFailedWithoutEntries && !plugins.marketLoading}
    <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-market-empty">
      {plugins.market.length === 0 ? t('plugins.market.empty') : t('plugins.market.noMatch')}
    </p>
  {:else if current.kind === 'home'}
    {@render home()}
  {:else if categoryViewKey !== null}
    {@render categoryView(categoryViewKey)}
  {:else if current.kind === 'all'}
    {@render allView()}
  {:else if current.kind === 'search'}
    {@render searchView(searchViewQuery)}
  {/if}
</div>

{#snippet home()}
  <div class="flex flex-col gap-5" data-testid="plugins-market-home">
    {#each homeSections as section (section.category)}
      <section
        class="flex flex-col gap-2"
        data-testid={`plugins-market-section-${section.category}`}
      >
        <div class="flex items-center justify-between gap-2 px-0.5">
          <div class="flex min-w-0 items-baseline gap-2">
            <h3 class="truncate text-sm font-semibold">{categoryLabel(section.category)}</h3>
            <span class="shrink-0 text-xs text-muted-foreground">
              {t('plugins.market.categoryCount', { count: section.total })}
            </span>
          </div>
          <Button
            size="sm"
            variant="ghost"
            class="h-7 shrink-0 gap-0.5 px-2 text-xs"
            onclick={() => openCategory(section.category)}
            data-testid={`plugins-market-category-all-${section.category}`}
          >
            {t('plugins.market.viewAll')}
            <ChevronRight class="size-3.5" aria-hidden="true" />
          </Button>
        </div>
        <div class="market-cards">
          {#each section.entries as entry (entry.id)}
            {@render card(entry)}
          {/each}
        </div>
      </section>
    {/each}
  </div>
{/snippet}

{#snippet categoryView(category: MarketCategoryKey)}
  <section class="flex flex-col gap-2" data-testid={`plugins-market-category-${category}`}>
    <div class="flex items-center justify-between gap-2 px-0.5">
      <h3 class="text-sm font-semibold">{categoryLabel(category)}</h3>
      <span class="text-xs text-muted-foreground">
        {t('plugins.market.categoryCount', { count: categoryEntries.length })}
      </span>
    </div>
    <div class="market-cards">
      {#each categoryEntries as entry (entry.id)}
        {@render card(entry)}
      {/each}
    </div>
  </section>
{/snippet}

{#snippet allView()}
  <section class="flex flex-col gap-2" data-testid="plugins-market-all">
    <div class="flex items-center justify-between gap-2 px-0.5">
      <h3 class="text-sm font-semibold">{t('plugins.market.all')}</h3>
      <span class="text-xs text-muted-foreground">
        {t('plugins.market.categoryCount', { count: allEntries.length })}
      </span>
    </div>
    <div class="market-cards">
      {#each allEntries as entry (entry.id)}
        {@render card(entry)}
      {/each}
    </div>
  </section>
{/snippet}

{#snippet searchView(searchTerm: string)}
  <section class="flex flex-col gap-2" data-testid="plugins-market-search-results">
    <div class="flex items-center justify-between gap-2 px-0.5">
      <h3 class="truncate text-sm font-semibold">
        {t('plugins.market.searchBreadcrumb', { query: searchTerm })}
      </h3>
      <span class="shrink-0 text-xs text-muted-foreground">
        {t('plugins.market.searchCount', { count: searchResults.length })}
      </span>
    </div>
    <div class="market-cards">
      {#each searchResults as entry (entry.id)}
        {@render card(entry)}
      {/each}
    </div>
  </section>
{/snippet}

{#snippet card(entry: PluginMarketEntry)}
  <div
    class="flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-3 transition-colors hover:border-ring/50"
    data-testid={`plugins-market-card-${entry.id}`}
  >
    <button
      type="button"
      class="flex min-w-0 flex-1 flex-col gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      onclick={() => openDetail(entry)}
      data-testid={`plugins-market-open-${entry.id}`}
    >
      <span class="flex min-w-0 items-start gap-2.5">
        <PluginIcon src={entry.iconDataUri} label={entry.name} class="size-10" />
        <span class="min-w-0 flex-1">
          <span class="block truncate text-sm font-medium" title={entry.name}>{entry.name}</span>
          <span
            class="mt-1 flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground"
          >
            <Badge variant={entry.tier === 'verified' ? 'secondary' : 'outline'}>
              {t(`plugins.tier.${entry.tier}`)}
            </Badge>
            {#if entry.encrypted}
              <Badge variant="outline">{t('plugins.market.encryptedBadge')}</Badge>
            {/if}
            <span class="shrink-0">v{entry.version}</span>
            {#if entry.author !== null && entry.author.length > 0}
              <span class="min-w-0 truncate">{entry.author}</span>
            {/if}
          </span>
        </span>
      </span>
      {#if entry.description.length > 0}
        <span class="line-clamp-2 text-xs break-words text-muted-foreground">
          {entry.description}
        </span>
      {/if}
      {#if entry.capabilitySummary.length > 0}
        <span
          class="line-clamp-2 text-xs break-words"
          data-testid={`plugins-market-summary-${entry.id}`}
        >
          {entry.capabilitySummary}
        </span>
      {/if}
    </button>
    {#if entry.revoked !== null || !entry.compatible}
      <div class="flex flex-wrap items-center gap-1">
        {#if entry.revoked !== null}
          <Badge variant="destructive">
            {entry.revoked === 'disable'
              ? t('plugins.market.revokedDisable')
              : t('plugins.market.revokedWarn')}
          </Badge>
        {/if}
        {#if !entry.compatible}
          <span class="text-xs text-destructive">
            {t('plugins.market.incompatible', { reason: entry.incompatibleReason ?? '' })}
          </span>
        {/if}
      </div>
    {/if}
    <div class="mt-auto flex items-end justify-between gap-2 pt-0.5">
      <div class="flex min-w-0 flex-wrap items-center gap-1">
        {#each categoryKeysOf(entry) as category (category)}
          <Badge variant="outline" class="text-[11px]">{categoryLabel(category)}</Badge>
        {/each}
        {#if entry.encrypted}
          <Badge
            variant="outline"
            class="text-[11px]"
            data-testid={`plugins-market-encrypted-${entry.id}`}
          >
            {t('plugins.market.encryptedBadge')}
          </Badge>
        {/if}
      </div>
      {#if entry.installed !== null}
        <span class="shrink-0 text-xs text-muted-foreground">{actionLabel(entry)}</span>
      {/if}
    </div>
  </div>
{/snippet}

{#snippet detail(entry: PluginMarketEntry)}
  {@const preview = descriptionPreview(entry.description, expanded)}
  <article class="flex flex-col gap-5" data-testid={`plugins-market-detail-${entry.id}`}>
    <header class="flex flex-wrap items-center gap-4">
      <PluginIcon src={entry.iconDataUri} label={entry.name} class="size-20" />
      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <h1
            class="min-w-0 text-2xl leading-tight font-semibold break-words"
            data-testid="plugins-market-detail-title"
          >
            {entry.name}
          </h1>
          <Badge variant={entry.tier === 'verified' ? 'secondary' : 'outline'}>
            {t(`plugins.tier.${entry.tier}`)}
          </Badge>
          {#if entry.revoked !== null}
            <Badge variant="destructive">
              {entry.revoked === 'disable'
                ? t('plugins.market.revokedDisable')
                : t('plugins.market.revokedWarn')}
            </Badge>
          {/if}
        </div>
        <div class="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>v{entry.version}</span>
          {#if entry.author !== null && entry.author.length > 0}
            <span aria-hidden="true">·</span>
            <span class="break-words">{entry.author}</span>
          {/if}
          <span aria-hidden="true">·</span>
          {#each categoryKeysOf(entry) as category (category)}
            <Badge variant="outline" class="text-[11px]">{categoryLabel(category)}</Badge>
          {/each}
        </div>
      </div>
      <div class="ml-auto flex shrink-0 flex-col items-end gap-1.5">
        <Button
          class="h-12 min-w-48 rounded-full bg-foreground px-8 text-base font-semibold text-background hover:bg-foreground/90 disabled:opacity-50"
          disabled={detailActionDisabled(entry)}
          onclick={() => openInstall(entry)}
          data-testid={actionTestId(entry)}
        >
          {detailActionLabel(entry)}
        </Button>
        {#if entry.installed !== null}
          <Button
            size="sm"
            variant="ghost"
            class="h-7 px-2 text-xs"
            onclick={manageInInstalled}
            data-testid={`plugins-market-manage-${entry.id}`}
          >
            {t('plugins.market.detail.manage')}
          </Button>
        {/if}
      </div>
    </header>

    {#if entry.encrypted}
      <section
        class="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3"
        data-testid={`plugins-market-unlock-${entry.id}`}
      >
        <p class="text-xs text-amber-700 dark:text-amber-400">
          {t('plugins.market.detail.encrypted')}
        </p>
        <div class="flex max-w-md flex-col gap-1.5">
          <label class="text-xs font-medium" for="plugins-market-unlock-password">
            {t('plugins.market.detail.password')}
          </label>
          <Input
            id="plugins-market-unlock-password"
            type="password"
            class="h-9"
            bind:value={unlockPassword}
            placeholder={t('plugins.market.detail.passwordPlaceholder')}
            data-testid="plugins-market-unlock-password"
          />
          {#if unlockPassword.length > 0 && !unlockPasswordValid}
            <p class="text-xs text-destructive">{t('plugins.market.detail.passwordRequired')}</p>
          {/if}
        </div>
      </section>
    {/if}

    {#if !entry.compatible}
      <p
        class="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
      >
        {t('plugins.market.incompatible', { reason: entry.incompatibleReason ?? '' })}
      </p>
    {/if}

    <div class="grid grid-cols-1 gap-5 @2xl:grid-cols-[minmax(0,1fr)_16rem]">
      <section class="flex min-w-0 flex-col gap-2">
        <h2 class="text-sm font-semibold">{t('plugins.market.detail.description')}</h2>
        <div class="flex flex-col gap-3 rounded-lg border bg-card p-4 text-sm">
          {#if entry.description.length > 0}
            <div>
              <p class="break-words whitespace-pre-wrap">
                {preview.text}{#if preview.truncated}…{/if}
              </p>
              {#if preview.truncated || expanded}
                <button
                  type="button"
                  class="mt-1.5 text-xs font-medium text-primary hover:underline"
                  onclick={() => (expanded = !expanded)}
                  data-testid="plugins-market-detail-toggle"
                >
                  {expanded
                    ? t('plugins.market.detail.showLess')
                    : t('plugins.market.detail.showMore')}
                </button>
              {/if}
            </div>
          {:else}
            <p class="text-muted-foreground">{t('plugins.market.detail.noDescription')}</p>
          {/if}
          {#if entry.capabilitySummary.length > 0}
            <div class="border-t pt-3">
              <h3 class="text-xs font-medium text-muted-foreground">
                {t('plugins.market.detail.capabilities')}
              </h3>
              <p class="mt-1 break-words">{entry.capabilitySummary}</p>
            </div>
          {/if}
        </div>
        {#if detailLoading}
          <p class="text-xs text-muted-foreground" data-testid="plugins-market-detail-loading">
            {t('plugins.market.detail.detailLoading')}
          </p>
        {/if}
        {#if detailInfo !== null}
          {#if detailInfo.media.some((item) => item.kind === 'screenshot')}
            <h2 class="text-sm font-semibold">{t('plugins.market.detail.screenshots')}</h2>
            <div class="flex flex-wrap gap-2" data-testid="plugins-market-detail-media">
              {#each detailInfo.media.filter((item) => item.kind === 'screenshot') as shot (shot.key)}
                <img
                  src={shot.url}
                  alt={shot.key}
                  class="max-h-64 max-w-full rounded-lg border object-contain"
                  loading="lazy"
                  width={shot.width ?? undefined}
                  height={shot.height ?? undefined}
                />
              {/each}
            </div>
          {/if}
          <h2 class="text-sm font-semibold">{t('plugins.market.detail.readme')}</h2>
          <div
            class="min-w-0 rounded-lg border bg-card p-4 text-sm break-words"
            data-testid="plugins-market-detail-readme"
          >
            {#if detailInfo.readmeMarkdown.trim().length > 0}
              <Markdown content={detailInfo.readmeMarkdown} tableFullscreen="app" />
            {:else}
              <p class="text-muted-foreground">{t('plugins.market.detail.noReadme')}</p>
            {/if}
          </div>
          {#if detailInfo.versions.length > 0}
            <h2 class="text-sm font-semibold">{t('plugins.market.detail.versions')}</h2>
            <ul class="flex flex-col gap-1.5 rounded-lg border bg-card p-3 text-xs">
              {#each detailInfo.versions as version (version.version)}
                <li class="flex flex-wrap items-baseline gap-2">
                  <span class="font-medium">v{version.version}</span>
                  {#if version.encrypted}
                    <Badge variant="outline">{t('plugins.market.encryptedBadge')}</Badge>
                  {/if}
                  <span class="text-muted-foreground">
                    {formatDate(version.publishedAt)}
                  </span>
                  {#if version.releaseNotes}
                    <span class="text-muted-foreground">{version.releaseNotes}</span>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        {/if}
      </section>

      <aside class="flex min-w-0 flex-col gap-2" data-testid="plugins-market-detail-meta">
        <h2 class="text-sm font-semibold">{t('plugins.market.detail.meta')}</h2>
        <dl class="flex flex-col gap-2.5 rounded-lg border bg-card p-4 text-xs">
          <div>
            <dt class="text-muted-foreground">{t('plugins.market.detail.version')}</dt>
            <dd class="mt-0.5 font-medium">{entry.version}</dd>
          </div>
          {#if entry.installed !== null}
            <div>
              <dt class="text-muted-foreground">{t('plugins.market.detail.installedVersion')}</dt>
              <dd class="mt-0.5 font-medium">v{entry.installed.version}</dd>
              {#if entry.installed.updateAvailable}
                <dd class="mt-0.5 text-primary">
                  {t('plugins.market.detail.updateAvailable', { version: entry.version })}
                </dd>
              {/if}
            </div>
          {/if}
          <div>
            <dt class="text-muted-foreground">{t('plugins.market.detail.updatedAt')}</dt>
            <dd class="mt-0.5 font-medium">{formatDate(entry.updatedAt)}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground">{t('plugins.market.detail.size')}</dt>
            <dd class="mt-0.5 font-medium">{formatBytes(entry.size)}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground">{t('plugins.market.detail.source')}</dt>
            <dd class="mt-0.5 font-medium">{t(`plugins.tier.${entry.tier}`)}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground">{t('plugins.market.detail.categories')}</dt>
            <dd class="mt-0.5 font-medium">{categoriesText(entry)}</dd>
          </div>
          {#if entry.author !== null && entry.author.length > 0}
            <div>
              <dt class="text-muted-foreground">{t('plugins.market.detail.developer')}</dt>
              <dd class="mt-0.5 font-medium break-words">{entry.author}</dd>
            </div>
          {/if}
          <div>
            <dt class="text-muted-foreground">{t('plugins.market.detail.id')}</dt>
            <dd class="mt-0.5 font-mono break-all">{entry.id}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground">{t('plugins.market.detail.compatibility')}</dt>
            <dd class="mt-0.5 font-medium {entry.compatible ? '' : 'text-destructive'}">
              {entry.compatible
                ? t('plugins.market.detail.compatible')
                : t('plugins.market.incompatible', { reason: entry.incompatibleReason ?? '' })}
            </dd>
          </div>
        </dl>
      </aside>
    </div>
  </article>
{/snippet}

{#snippet detailMissing()}
  <div class="flex flex-col items-start gap-3 px-0.5" data-testid="plugins-market-detail-missing">
    <p class="text-sm text-muted-foreground">{t('plugins.market.detail.notFound')}</p>
    <Button size="sm" variant="secondary" onclick={goBack} data-testid="plugins-market-detail-back">
      {t('plugins.market.back')}
    </Button>
  </div>
{/snippet}

<PluginInstallDialog bind:open={installOpen} mode="marketplace" marketplace={target} />

<style>
  /*
   * 市场条目按面板可用宽度自适应列数：auto-fill 保持卡片最小可读宽度（17rem），
   * min(17rem, 100%) 兜底比一张卡还窄的容器（窄屏单列不横向溢出）。
   */
  .market-cards {
    display: grid;
    gap: 0.5rem;
    grid-template-columns: repeat(auto-fill, minmax(min(17rem, 100%), 1fr));
  }
</style>
