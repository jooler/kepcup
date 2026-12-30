import { connectContacts } from './connect-contacts.svelte';
import { connectFriendRequests } from './connect-friend-requests.svelte';

/**
 * 通讯录「真人联系人」与好友请求的启动预载（2026-12-30）：
 * 这两组数据原先只在进入通讯录并选中「真人联系人」tab 时才拉取（好友请求另由左栏
 * 在 Connect 就绪后刷新），导致设置 → 通讯录的 tab 栏首次打开时「真人联系人」计数
 * 是 0，点了该 tab 才变成正确值。改为应用启动 / Connect 就绪后立即并行预载，
 * tab 栏计数与列表一进来就是正确数据，用户点开也更快。
 *
 * 员工（本机 Bot）/ 项目组由 App 启动后的 `contacts.refresh()` 拉取，团队端点
 * 分组由 connections / friends / contacts.start 的连接接线预载，不在此列。
 */

export interface ContactPreloadGroup {
  readonly status: string;
  refresh(): Promise<void>;
}

export interface ContactPreloadTargets {
  people: ContactPreloadGroup;
  requests: ContactPreloadGroup;
}

/**
 * 需要预载的分组状态：`idle`（从未拉取，或 Connect 登出 / 切账号后复位）或
 * `unauthenticated`（启动时未登录，用户之后登录 Connect 应自动补齐）。加载中 /
 * 已就绪 / 不可用不重复打扰；`error` 不在每次同步事件时自动重试（由界面重试按钮
 * 或切 tab 重拉；Connect 登录 / 登出 / 切账号时 `connectIm.restart()` 会复位回
 * `idle`，届时重新预载）。
 */
const PRELOADABLE_STATUSES: ReadonlySet<string> = new Set(['idle', 'unauthenticated']);

export function contactGroupNeedsPreload(status: string): boolean {
  return PRELOADABLE_STATUSES.has(status);
}

export function defaultContactPreloadTargets(): ContactPreloadTargets {
  return { people: connectContacts, requests: connectFriendRequests };
}

/**
 * 并行触发需要预载的分组；只调用各分组自己的 `refresh()`（好友请求侧对并发刷新
 * 有合并，通讯录侧有自己的请求序号保护）。单个分组失败不影响另一个，也不抛出
 * 异常（错误落在各组自己的状态机上，由 UI 显示 / 重试）。
 */
export async function preloadContactGroups(
  targets: ContactPreloadTargets = defaultContactPreloadTargets(),
): Promise<void> {
  const jobs: Array<Promise<void>> = [];
  if (contactGroupNeedsPreload(targets.people.status)) jobs.push(targets.people.refresh());
  if (contactGroupNeedsPreload(targets.requests.status)) jobs.push(targets.requests.refresh());
  if (jobs.length === 0) return;
  await Promise.allSettled(jobs);
}
