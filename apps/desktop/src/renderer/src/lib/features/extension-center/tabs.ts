import type { PluginSummary } from '@kepcup/shared';

/**
 * 扩展中心（原技能市场）的分组：市场 / 待安装 / 已安装（插件）/ 更新 / 本机技能 / 我的 / 设置。
 * 纯函数，便于单测；shell store、各入口（`openExtensionCenter(tab)`）与设置页共用。
 *
 * D105 P4 收敛：技能 / 连接 / MCP / 邮件由插件贡献、安装后自动确认类别
 * （`PluginSummary.counts` + `instanceCounts`），是「已安装」列表顶部的筛选条件；
 * 本机应用协作（InkCop）与本机自建连接不是插件，以「系统卡」进已安装网格
 * （系统能力不占页签，旧 `localCollab` 页名保留为深链别名 → 已安装 + 滚动到系统卡）。
 *
 * 「待安装」页签（2026-12）：市场包下载完成、用户确认安装前的暂存区；侧栏扩展中心
 * 按钮的角标与页签计数同口径（`plugins.pendingCount`），点击入口直达本页签。
 *
 * 「更新」页签（2026-12）：已安装且有 `updateAvailable` 的插件聚合页；顶部右侧提供
 * 全部更新 / 检查更新，有更新数量角标。页签紧跟「已安装」——从已安装（看全部）进到
 * 更新（看可更新项）最顺，也不打断市场 / 待安装的既有顺序。
 *
 * 「我的」页签（设计 72 §7 第 2 条）：展示本人投稿 / 已上架 / 被拒绝 / 已下架插件
 * （托管到期时间）、投稿入口、编辑、撤回投稿、自主下架、投稿新版本（Connect 用户
 * 端点 Bearer）。
 *
 * 「设置」页签（设置并页后新增）：原设置「插件」分区（供应链与更新设置）并入
 * 扩展中心；旧设置深链 `plugins` 由 shell 改开本页签。
 *
 * 「我的」「设置」在 tab 条上作为一组靠右端相邻展示（`EXTENSION_CENTER_RIGHT_GROUP_TABS`）；
 * 它们在 DOM 与方向键循环里仍按本数组顺序（… → local → mine → settings）。
 */
export type ExtensionCenterTab =
  'market' | 'pending' | 'installed' | 'updates' | 'local' | 'mine' | 'settings';

// prettier-ignore
// settings-ui-scan.ts parses the array below with a regex; keep it a single-line literal.
export const EXTENSION_CENTER_TABS: readonly ExtensionCenterTab[] = ['market', 'pending', 'installed', 'updates', 'local', 'mine', 'settings'];

/**
 * 页签条右端的管理组（「我的」+「设置」）：视觉上靠右相邻成一组，与左侧内容分组隔开。
 * 仅组首（`mine`）渲染时加 `ml-auto` 推到行右端；组尾（`settings`）紧跟其后。
 * 两条都加 `ml-auto` 会平分左侧空隙，把组内间距也撑开，两者不再相邻。
 */
export const EXTENSION_CENTER_RIGHT_GROUP_TABS: readonly ExtensionCenterTab[] = [
  'mine',
  'settings',
];

/** 该页签是否为右侧管理组的组首（页签条里唯一加 `ml-auto` 的页签）。 */
export function isExtensionCenterRightGroupLead(tab: ExtensionCenterTab): boolean {
  return tab === EXTENSION_CENTER_RIGHT_GROUP_TABS[0];
}

/**
 * 插件贡献的五个内容 kind（市场类别 / 贡献计数以此为准）。`PluginMarketEntry.categories`
 * 的类型就是贡献 kind 联合，所以市场类别不能混入实例 kind（如 `ssh-host`）。
 */
export const EXTENSION_CENTER_KIND_FILTERS = ['skill', 'connector', 'mcp', 'mail', 'im'] as const;

/**
 * 「已安装」列表的筛选：贡献五类 + D152 的「SSH 主机」。SSH 是纯实例能力
 * （`instanceCounts.ssh` / `providesInstances: ['ssh-host']`），没有贡献计数，
 * 因此只进已安装筛选与深链锚点（`plugins-filter-ssh`），不进市场类别。
 */
export const EXTENSION_CENTER_INSTALLED_FILTERS = [
  ...EXTENSION_CENTER_KIND_FILTERS,
  'ssh',
] as const;

export type ExtensionCenterKindFilter = (typeof EXTENSION_CENTER_INSTALLED_FILTERS)[number];

export type ExtensionCenterFilter = 'all' | ExtensionCenterKindFilter;

/**
 * 筛选 id → `PluginSummary.counts` 的键（安装后由贡献自动推导）。`null` = 该筛选没有
 * 贡献计数（SSH 只按实例数 / 实例供给判定，见 `pluginMatchesExtensionFilter`）。
 */
export const FILTER_COUNT_KEYS: Readonly<
  Record<ExtensionCenterKindFilter, 'skills' | 'connectors' | 'mcp' | 'mail' | 'im' | null>
> = {
  skill: 'skills',
  connector: 'connectors',
  mcp: 'mcp',
  mail: 'mail',
  im: 'im',
  ssh: null,
} as const;

/** 判定筛选命中需要的插件摘要字段（组件与单测共用；不依赖整份 PluginSummary）。 */
export type PluginFilterFacts = Pick<
  PluginSummary,
  'counts' | 'instanceCounts' | 'providesInstances'
>;

/**
 * 「插件是否命中某个已安装筛选」的唯一口径（纯函数，组件里不再散落分支）：
 *
 * 1. 贡献计数 > 0 命中（技能 / 连接 / 工具 / 邮件 / 即时通讯）；
 * 2. 实例型能力（邮件 / 工具 / 即时通讯 / SSH 主机）再加两条：已有实例
 *    （`instanceCounts`）或声明了实例供给（`providesInstances`，0 实例也命中——
 *    否则模板插件装完在类别筛选下不可见，无法进入「管理」添加第一个实例）。
 *
 * `connector` 只认贡献计数（与 D105 P4 一致）；`all` 恒命中。
 */
export function pluginMatchesExtensionFilter(
  plugin: PluginFilterFacts,
  filter: ExtensionCenterFilter,
): boolean {
  if (filter === 'all') return true;
  const countKey = FILTER_COUNT_KEYS[filter];
  if (countKey !== null && plugin.counts[countKey] > 0) return true;
  switch (filter) {
    case 'mail':
      return plugin.instanceCounts.mail > 0 || plugin.providesInstances.includes('mail');
    case 'mcp':
      return plugin.instanceCounts.mcp > 0 || plugin.providesInstances.includes('mcp');
    case 'im':
      return plugin.instanceCounts.im > 0 || plugin.providesInstances.includes('im');
    case 'ssh':
      // SSH 是 `ssh-host` instance kind：没有贡献计数，只看实例数 / 实例供给。
      return plugin.instanceCounts.ssh > 0 || plugin.providesInstances.includes('ssh-host');
    default:
      return false;
  }
}

/**
 * 旧分组页名（tab 收缩前的独立页签）→ 已安装筛选。`localCollab` 同法登记：
 * 落到「已安装 / 全部」并滚动到系统卡（`resolveExtensionCenterTarget` 的 `systemCard`）。
 */
export const LEGACY_TAB_FILTERS: Readonly<
  Record<'skills' | 'connections' | 'mcp' | 'mail' | 'localCollab', ExtensionCenterFilter>
> = {
  skills: 'skill',
  connections: 'connector',
  mcp: 'mcp',
  mail: 'mail',
  localCollab: 'all',
} as const;

/** `openExtensionCenter` 接受的完整入参：现行页签 + 旧分组深链别名。 */
export type ExtensionCenterTarget = ExtensionCenterTab | keyof typeof LEGACY_TAB_FILTERS;

/** 深链锚点前缀（目录条目 `plugins-filter-*`）：落到「已安装」并选中对应筛选。 */
export const FILTER_ANCHOR_PREFIX = 'plugins-filter-';

/** 纯函数：openExtensionCenter 的入参 + 可选锚点 → 页签、筛选与系统卡聚焦。 */
export function resolveExtensionCenterTarget(
  tab: ExtensionCenterTarget,
  anchor?: string,
): { tab: ExtensionCenterTab; filter: ExtensionCenterFilter; systemCard: boolean } {
  if (anchor !== undefined && anchor.startsWith(FILTER_ANCHOR_PREFIX)) {
    const filter = anchor.slice(FILTER_ANCHOR_PREFIX.length);
    if (filter === 'all' || filter in FILTER_COUNT_KEYS) {
      return { tab: 'installed', filter: filter as ExtensionCenterFilter, systemCard: false };
    }
  }
  const legacy = (LEGACY_TAB_FILTERS as Record<string, ExtensionCenterFilter>)[tab];
  if (legacy !== undefined) {
    return { tab: 'installed', filter: legacy, systemCard: tab === 'localCollab' };
  }
  return { tab: tab as ExtensionCenterTab, filter: 'all', systemCard: false };
}

/** WAI-ARIA tabs 的键盘导航：左右方向键循环，Home / End 到两端；其他键返回 null（不处理）。 */
export function extensionTabForKey(
  current: ExtensionCenterTab,
  key: string,
): ExtensionCenterTab | null {
  const last = EXTENSION_CENTER_TABS.length - 1;
  const index = Math.max(0, EXTENSION_CENTER_TABS.indexOf(current));
  switch (key) {
    case 'ArrowRight':
      return EXTENSION_CENTER_TABS[index >= last ? 0 : index + 1]!;
    case 'ArrowLeft':
      return EXTENSION_CENTER_TABS[index <= 0 ? last : index - 1]!;
    case 'Home':
      return EXTENSION_CENTER_TABS[0]!;
    case 'End':
      return EXTENSION_CENTER_TABS[last]!;
    default:
      return null;
  }
}

/**
 * D124 插件详情深链（`shell.extensionCenterPluginFocus`）的消费判定（纯函数）：
 * 返回要落的内容管理视图；null = 本次不消费（focus 保持挂起，等清单拉到后由
 * effect 重跑再判定）。清单尚未拉到（`loaded === false`，冷启动直达深链）不能
 * 立即消费——立即判「不在已装清单」会把 focus 吞掉，深链落回网格而不是详情。
 */
export function pluginFocusContentView(
  focus: string | null,
  loaded: boolean,
  installedIds: readonly string[],
): { kind: 'capability-model'; pluginId: string } | null {
  if (focus === null || !loaded) return null;
  return installedIds.includes(focus) ? { kind: 'capability-model', pluginId: focus } : null;
}
