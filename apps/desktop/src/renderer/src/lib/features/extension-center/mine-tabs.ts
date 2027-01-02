import type { PluginSubmissionDraft } from '@kepcup/shared';
import type { MyPlugin } from '../connect-account/platform-connect-plugins';

/**
 * 「设置 → KepCup Connect → 我的插件」的分组页签与条目归桶（纯函数，便于单测；原扩展中心「我的」）。
 *
 * 三个子页签（用户 2027-01-01 需求）：已上架 / 审核中 / 待投稿 / 失败。
 * - 已上架：服务端已接受的插件（`published`、`unpublished`；`unpublished` 仍在此页签，
 *   带「已下架」状态徽标，可继续投稿新版本）。已上架插件的新版本在审时仍留在本页签
 *   （带「新版本审核中」徽标，保留下架 / 投稿能力）。
 * - 审核中：服务端有待审内容的条目——`pending_review`（新投稿 / 已下架插件的新版本），
 *   以及 `published`/`unpublished` 但带 `pendingVersion`（已上架插件的新版本在审，
 *   与「已上架」双列展示）。
 * - 待投稿：本地待投稿条目（`PluginSubmissionDraft`，core 落盘 + 后台预审），新的在前；
 *   另有已撤回的新投稿（服务端置为 `rejected` 且 `rejectReason` 为撤回原因）——
 *   撤回不是审核未通过，放回本页签供用户重新选择文件提交。
 * - 失败：服务端审核被拒绝（`rejected`）的插件；在详情里可重新选择文件再提交。
 *
 * `destroyed`（管理员销毁，终态）不进入任何页签。
 */
export type MineTab = 'listed' | 'reviewing' | 'drafts' | 'failed';

/**
 * Connect 撤回新投稿时写入 `rejectReason` 的固定文案（`apps/connect/internal/pluginmarket/
 * submission.go` 的 `withdrawnSubmissionReason`）：服务端把撤回的新投稿置为 `rejected`，
 * 客户端据此区分「撤回」与「审核未通过」。
 */
export const WITHDRAWN_REJECT_REASON = '投稿已撤回';

/** 是否是被投稿人撤回的新投稿（服务端状态为 rejected 但原因不是审核拒绝）。 */
export function isWithdrawnSubmission(plugin: Pick<MyPlugin, 'status' | 'rejectReason'>): boolean {
  return plugin.status === 'rejected' && plugin.rejectReason === WITHDRAWN_REJECT_REASON;
}

export const MINE_TABS: readonly MineTab[] = ['listed', 'reviewing', 'drafts', 'failed'];

export function mineTabLabelKey(tab: MineTab): `plugins.mine.tab.${MineTab}` {
  return `plugins.mine.tab.${tab}`;
}

export function mineTabEmptyKey(tab: MineTab): `plugins.mine.empty${Capitalize<MineTab>}` {
  const names: Record<MineTab, `plugins.mine.empty${Capitalize<MineTab>}`> = {
    listed: 'plugins.mine.emptyListed',
    reviewing: 'plugins.mine.emptyReviewing',
    drafts: 'plugins.mine.emptyDrafts',
    failed: 'plugins.mine.emptyFailed',
  };
  return names[tab];
}

/**
 * 是否处于「审查中」：插件本身待审，或已上架 / 已下架插件带着待审的新版本。
 * 所有展示「审查中 / 审核中」状态的组件都按这一口径统计并触发轮询。
 */
export function isPendingReview(plugin: Pick<MyPlugin, 'status' | 'pendingVersion'>): boolean {
  if (plugin.status === 'pending_review') return true;
  return typeof plugin.pendingVersion === 'string' && plugin.pendingVersion.length > 0;
}

/** 服务端插件归入哪个子页签；`destroyed` 不进任何页签（返回 null）。 */
/** 服务端插件归入哪些子页签（已上架插件的新版本在审时同时出现在「已上架」与「审核中」）。 */
export function remoteTabsOf(plugin: MyPlugin): MineTab[] {
  if (plugin.status === 'destroyed') return [];
  if (plugin.status === 'pending_review') return ['reviewing'];
  if (plugin.status === 'published' || plugin.status === 'unpublished') {
    return isPendingReview(plugin) ? ['listed', 'reviewing'] : ['listed'];
  }
  if (plugin.status === 'rejected') {
    // 撤回的新投稿不是「审核未通过」：回到待投稿页签，等用户重新选择文件再提交。
    return isWithdrawnSubmission(plugin) ? ['drafts'] : ['failed'];
  }
  return [];
}

/** 服务端插件的主页签（`destroyed` 不进任何页签，返回 null）。 */
export function remoteTabOf(plugin: MyPlugin): MineTab | null {
  return remoteTabsOf(plugin)[0] ?? null;
}

export interface MineBuckets {
  listed: MyPlugin[];
  reviewing: MyPlugin[];
  failed: MyPlugin[];
  drafts: PluginSubmissionDraft[];
  /** 已撤回的新投稿（服务端 rejected + 撤回原因），在「待投稿」页签显示。 */
  withdrawn: MyPlugin[];
}

function timeOf(value: string): number {
  const time = Date.parse(value);
  return Number.isNaN(time) ? 0 : time;
}

function remoteTimeDesc(left: MyPlugin, right: MyPlugin): number {
  return timeOf(right.updatedAt) - timeOf(left.updatedAt);
}

export function sortDrafts(drafts: readonly PluginSubmissionDraft[]): PluginSubmissionDraft[] {
  return [...drafts].sort((left, right) => {
    if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt;
    return right.updatedAt - left.updatedAt;
  });
}

/**
 * 把服务端插件列表与本地待投稿条目分到四个页签并排序：
 * - 已上架：`published` 在前、`unpublished` 在后，再按 updatedAt 倒序；
 * - 审核中：按 updatedAt 倒序；`pinnedReviewId`（刚提交的插件）固定排第一；
 * - 失败：按 updatedAt 倒序；
 * - 待投稿：按 createdAt（最近一次发起 / 重新选择文件的时间）倒序，新的在前。
 */
export function bucketMine(
  remote: readonly MyPlugin[],
  drafts: readonly PluginSubmissionDraft[],
  pinnedReviewId: string | null = null,
): MineBuckets {
  const listed: MyPlugin[] = [];
  const reviewing: MyPlugin[] = [];
  const failed: MyPlugin[] = [];
  const withdrawn: MyPlugin[] = [];
  for (const plugin of remote) {
    for (const tab of remoteTabsOf(plugin)) {
      switch (tab) {
        case 'listed':
          listed.push(plugin);
          break;
        case 'reviewing':
          reviewing.push(plugin);
          break;
        case 'failed':
          failed.push(plugin);
          break;
        case 'drafts':
          withdrawn.push(plugin);
          break;
        default:
          break;
      }
    }
  }
  listed.sort((left, right) => {
    const rank = (left.status === 'published' ? 0 : 1) - (right.status === 'published' ? 0 : 1);
    if (rank !== 0) return rank;
    return remoteTimeDesc(left, right);
  });
  reviewing.sort(remoteTimeDesc);
  if (pinnedReviewId !== null) {
    const index = reviewing.findIndex((plugin) => plugin.id === pinnedReviewId);
    if (index > 0) {
      const [pinned] = reviewing.splice(index, 1);
      if (pinned !== undefined) reviewing.unshift(pinned);
    }
  }
  failed.sort(remoteTimeDesc);
  withdrawn.sort(remoteTimeDesc);
  return { listed, reviewing, failed, drafts: sortDrafts(drafts), withdrawn };
}

/** 当前处于审查中（需要轮询）的插件数。 */
export function pendingReviewCount(remote: readonly MyPlugin[]): number {
  let count = 0;
  for (const plugin of remote) {
    if (isPendingReview(plugin)) count += 1;
  }
  return count;
}

/** 刚提交后的置顶等待宽限：服务端列表尚未含新投稿时仍视为待审（继续轮询），超过后放弃。 */
export const PINNED_REVIEW_GRACE_MS = 60_000;

/** 置顶条目是否尚未出现在服务端列表中（刚提交，列表可能还没读到）。 */
export function isPinnedAwaitingRemote(
  pinnedId: string | null,
  remote: readonly Pick<MyPlugin, 'id'>[],
): boolean {
  return pinnedId !== null && !remote.some((plugin) => plugin.id === pinnedId);
}

/**
 * 刷新列表后决定置顶条目是否继续保留：
 * - 列表已含该插件：仍在待审 -> 保留；已出结果（通过 / 被拒）-> 结束置顶；
 * - 列表还没有该插件：在宽限期内保留（避免刚提交的首次刷新不含它就把置顶和轮询一起清掉），
 *   超过宽限期则清除。
 */
export function nextPinnedReviewId(
  pinnedId: string | null,
  pinnedAt: number,
  remote: readonly MyPlugin[],
  now: number,
): string | null {
  if (pinnedId === null) return null;
  const pinned = remote.find((plugin) => plugin.id === pinnedId);
  if (pinned !== undefined) return isPendingReview(pinned) ? pinnedId : null;
  return now - pinnedAt > PINNED_REVIEW_GRACE_MS ? null : pinnedId;
}

/**
 * 卡片 / 详情上的状态徽标 key：
 * - 待审的新投稿（pending_review）-> 「审核中」；
 * - 已上架 / 已下架但带 pendingVersion -> 「新版本审核中」；
 * - 其余按服务端状态标签。
 */
export function pluginBadgeKey(
  plugin: Pick<MyPlugin, 'status' | 'pendingVersion'>,
):
  | `plugins.mine.status.${MyPlugin['status']}`
  | 'plugins.mine.tab.reviewing'
  | 'plugins.mine.newVersionReviewing' {
  if (plugin.status === 'pending_review') return 'plugins.mine.tab.reviewing';
  if (typeof plugin.pendingVersion === 'string' && plugin.pendingVersion.length > 0) {
    return 'plugins.mine.newVersionReviewing';
  }
  return `plugins.mine.status.${plugin.status}`;
}

export function hasPendingReview(remote: readonly MyPlugin[]): boolean {
  return pendingReviewCount(remote) > 0;
}

/**
 * 审查中条目的变化键（id + 待审版本）：只有待审集合 / 版本变化时才需要重新调度轮询，
 * 普通列表刷新（同一批待审条目）不会触发额外的立即轮询。
 */
export function pendingReviewKey(remote: readonly MyPlugin[]): string {
  return remote
    .filter(isPendingReview)
    .map((plugin) => `${plugin.id}@${plugin.pendingVersion ?? ''}`)
    .sort()
    .join('|');
}

export type ReviewTransition =
  'approved-new' | 'rejected-new' | 'approved-version' | 'rejected-version';

/**
 * 比较同一插件的「上次仍待审」与「本次刷新后的状态」，判断审核结果迁移（用于提示）：
 * - 新投稿：`pending_review` → `published`（通过）/ `rejected`（未通过）；
 * - 新版本：此前已有 latestVersion 且带 pendingVersion → 通过看 latestVersion 是否推进；
 *   未通过时服务端对 published 插件保留原状态（只清 pendingVersion），对非 published
 *   插件置 rejected。仍在审核中（或条目消失）返回 null。
 */
export interface ReviewTransitionEvent {
  plugin: MyPlugin;
  transition: ReviewTransition;
}

/**
 * 比较刷新前后的完整列表，找出本轮审核结果迁移（待审 → 通过 / 未通过），供组件弹提示。
 * 新出现的插件（此前不在待审里）不产生事件；仍在审 / 条目消失返回空。
 */
export function collectReviewTransitions(
  prev: readonly MyPlugin[],
  next: readonly MyPlugin[],
): ReviewTransitionEvent[] {
  const previous = new Map(prev.map((plugin) => [plugin.id, plugin]));
  const events: ReviewTransitionEvent[] = [];
  for (const plugin of next) {
    const before = previous.get(plugin.id);
    if (before === undefined) continue;
    const transition = classifyReviewTransition(before, plugin);
    if (transition !== null) events.push({ plugin, transition });
  }
  return events;
}

export function classifyReviewTransition(
  prev: MyPlugin,
  next: MyPlugin | null,
): ReviewTransition | null {
  if (!isPendingReview(prev)) return null;
  if (next === null || isPendingReview(next)) return null;
  // 撤回：服务端把新投稿置为 rejected（reject_reason=投稿已撤回）；不是审核未通过，不弹提示。
  if (isWithdrawnSubmission(next)) return null;
  const isVersion = prev.latestVersion !== null && prev.pendingVersion != null;
  if (!isVersion) {
    if (next.status === 'published') return 'approved-new';
    if (next.status === 'rejected') return 'rejected-new';
    return null;
  }
  if (next.status === 'published' && next.latestVersion !== prev.latestVersion) {
    return 'approved-version';
  }
  if (next.status === 'rejected' || next.pendingVersion == null) return 'rejected-version';
  return null;
}
