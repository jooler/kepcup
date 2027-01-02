import type { PluginContributionKind, PluginMarketEntry } from '@kepcup/shared';

/**
 * 扩展中心 →「市场」页的视图状态与数据整形（纯函数，组件与单测共用）。
 *
 * 首页按贡献类别分区（对齐 Edge 扩展市场首页）：每个类别展示最新上架的若干插件 +
 * 「查看全部」入口；类别页展示该类别全部插件；「全部插件」可见所有条目；搜索结果
 * 独立成一个视图。导航用简单的栈（`MarketNav`）保存来路，详情页返回时回到进入前
 * 的视图（类别页 / 全部 / 搜索结果 / 首页）。
 *
 * 类别集合 = `pluginContributionKindSchema` 的六个贡献 kind（含 `capability-model`：
 * 它不在已安装筛选 `EXTENSION_CENTER_KIND_FILTERS` 里，但市场条目可以携带）；没有
 * 任何已知类别的条目归入 `other`（「其他」），空类别不展示。
 */

export const MARKET_CATEGORIES = [
  'skill',
  'connector',
  'mcp',
  'mail',
  'im',
  'capability-model',
] as const satisfies readonly PluginContributionKind[];

export type MarketCategory = (typeof MARKET_CATEGORIES)[number];
/** 类别区块键：已知贡献类别 + 无类别条目的兜底「其他」。 */
export type MarketCategoryKey = MarketCategory | 'other';

/** 首页每个类别区块展示的最新插件数（对齐 Edge 首页一行 4–5 张卡）。 */
export const MARKET_HOME_CATEGORY_LIMIT = 5;

/** 详情页描述的折叠阈值（字符数，超出才显示「显示更多」）。 */
export const MARKET_DESCRIPTION_PREVIEW_CHARS = 240;

export type MarketView =
  | { kind: 'home' }
  | { kind: 'category'; category: MarketCategoryKey }
  | { kind: 'all' }
  | { kind: 'search'; query: string }
  | { kind: 'detail'; pluginId: string };

export interface MarketNav {
  current: MarketView;
  /** 来路栈（不含 current），栈顶是返回目标。 */
  stack: MarketView[];
}

export function createMarketNav(): MarketNav {
  return { current: { kind: 'home' }, stack: [] };
}

/** 进入下一个视图（当前视图压栈）。 */
export function marketNavPush(nav: MarketNav, view: MarketView): MarketNav {
  return { current: view, stack: [...nav.stack, nav.current] };
}

/** 返回上一视图；已在首页（栈空）时原样返回。 */
export function marketNavBack(nav: MarketNav): MarketNav {
  if (nav.stack.length === 0) return nav;
  return { current: nav.stack[nav.stack.length - 1]!, stack: nav.stack.slice(0, -1) };
}

/** 首页 → 当前视图的面包屑路径（首项恒为首页）。 */
export function marketNavTrail(nav: MarketNav): MarketView[] {
  return [...nav.stack, nav.current];
}

/** 跳到面包屑第 index 项（越界或指向当前项时原样返回）。 */
export function marketNavGo(nav: MarketNav, index: number): MarketNav {
  const trail = marketNavTrail(nav);
  if (!Number.isInteger(index) || index < 0 || index >= trail.length - 1) return nav;
  return { current: trail[index]!, stack: trail.slice(0, index) };
}

/**
 * 切换浏览视图（类别 / 全部插件，来自类别 chip、首页「查看全部」或「全部插件」入口）：
 * - 首页 / 详情 → 目标：压栈（返回能回到首页 / 详情）；
 * - 已在类别 / 全部 / 搜索视图：替换当前视图、保留来路栈（同层切换不堆栈，返回仍回首页）。
 */
export function marketNavSelectBrowse(
  nav: MarketNav,
  view: Extract<MarketView, { kind: 'category' } | { kind: 'all' }>,
): MarketNav {
  if (nav.current.kind === 'home' || nav.current.kind === 'detail') {
    return marketNavPush(nav, view);
  }
  return { current: view, stack: nav.stack };
}

/**
 * 搜索输入驱动导航：空查询 → 从搜索视图退回上一视图（不在搜索视图则不动）；
 * 已在搜索视图 → 原地替换查询词；其它视图 → 压入搜索视图。
 */
export function marketNavSearch(nav: MarketNav, rawQuery: string): MarketNav {
  const query = rawQuery.trim();
  if (query === '') {
    return nav.current.kind === 'search' ? marketNavBack(nav) : nav;
  }
  if (nav.current.kind === 'search') {
    return { current: { kind: 'search', query }, stack: nav.stack };
  }
  return marketNavPush(nav, { kind: 'search', query });
}

function compareText(left: string, right: string): number {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 「最新上架」排序：`updatedAt` 降序，同时间按名称、id 升序（稳定可测）；不改动入参。 */
export function sortMarketLatest(entries: readonly PluginMarketEntry[]): PluginMarketEntry[] {
  return [...entries].sort(
    (left, right) =>
      right.updatedAt - left.updatedAt ||
      compareText(left.name, right.name) ||
      compareText(left.id, right.id),
  );
}

/** 条目所属的类别键（多类别都返回；没有任何已知类别 → `['other']`）。 */
export function categoryKeysOf(entry: Pick<PluginMarketEntry, 'categories'>): MarketCategoryKey[] {
  const known = MARKET_CATEGORIES.filter((category) => entry.categories.includes(category));
  return known.length > 0 ? known : ['other'];
}

export interface MarketCategoryGroup {
  category: MarketCategoryKey;
  entries: PluginMarketEntry[];
}

/** 按类别分组（已知类别固定顺序 + 其他殿后，空类别省略；组内按最新排序；多类别条目进多个组）。 */
export function groupMarketByCategory(
  entries: readonly PluginMarketEntry[],
): MarketCategoryGroup[] {
  const sorted = sortMarketLatest(entries);
  const buckets = new Map<MarketCategoryKey, PluginMarketEntry[]>();
  for (const entry of sorted) {
    for (const category of categoryKeysOf(entry)) {
      const bucket = buckets.get(category);
      if (bucket === undefined) buckets.set(category, [entry]);
      else bucket.push(entry);
    }
  }
  const order: MarketCategoryKey[] = [...MARKET_CATEGORIES, 'other'];
  const groups: MarketCategoryGroup[] = [];
  for (const category of order) {
    const bucket = buckets.get(category);
    if (bucket !== undefined && bucket.length > 0) groups.push({ category, entries: bucket });
  }
  return groups;
}

export interface MarketHomeSection {
  category: MarketCategoryKey;
  /** 该类别最新上架的前 N 个。 */
  entries: PluginMarketEntry[];
  /** 该类别条目总数（含未展示的）。 */
  total: number;
  /** 是否还有未展示的条目（决定是否强调「查看全部」）。 */
  hasMore: boolean;
}

/** 首页类别区块：每类取最新 `limit` 个，空类别不返回。 */
export function homeMarketSections(
  entries: readonly PluginMarketEntry[],
  limit: number = MARKET_HOME_CATEGORY_LIMIT,
): MarketHomeSection[] {
  const size = Math.max(0, Math.floor(limit));
  return groupMarketByCategory(entries).map((group) => ({
    category: group.category,
    entries: group.entries.slice(0, size),
    total: group.entries.length,
    hasMore: group.entries.length > size,
  }));
}

/** 某个类别下的全部条目（最新在前）。 */
export function categoryMarketEntries(
  entries: readonly PluginMarketEntry[],
  category: MarketCategoryKey,
): PluginMarketEntry[] {
  return sortMarketLatest(entries.filter((entry) => categoryKeysOf(entry).includes(category)));
}

/** 认证 / 社区可见性：默认展示全部已上架插件（含社区）；`showCommunity=false`（收起社区）时只看认证插件；不改动入参。 */
export function visibleMarketEntries(
  entries: readonly PluginMarketEntry[],
  showCommunity: boolean,
): PluginMarketEntry[] {
  return showCommunity ? [...entries] : entries.filter((entry) => entry.tier === 'verified');
}

/** 关键字搜索：空白分词后的每个词都要命中（id / 名称 / 描述 / 作者 / 能力摘要），空白查询返回 []。 */
export function searchMarketEntries(
  entries: readonly PluginMarketEntry[],
  rawQuery: string,
): PluginMarketEntry[] {
  const terms = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  if (terms.length === 0) return [];
  const matched = entries.filter((entry) => {
    const haystack = [
      entry.id,
      entry.name,
      entry.description,
      entry.author ?? '',
      entry.capabilitySummary,
    ]
      .join('\n')
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
  return sortMarketLatest(matched);
}

/** 描述展开 / 折叠：超过 `maxChars` 且未展开时截断并标记 `truncated`。 */
export function descriptionPreview(
  text: string,
  expanded: boolean,
  maxChars: number = MARKET_DESCRIPTION_PREVIEW_CHARS,
): { text: string; truncated: boolean } {
  if (expanded || text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true };
}
