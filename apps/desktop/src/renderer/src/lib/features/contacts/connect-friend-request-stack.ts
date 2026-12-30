import type { ImContact, ImFriendRequest, ImFriendRequestUser } from '@kepcup/chat-store';
import { contactAvatarUrl, contactDisplayNameForUser } from './contact-edit';

/**
 * 左栏「收到好友请求」入口与叠加卡片弹框的纯逻辑（可在 node 环境单测）：
 * - `pendingReceivedRequests`：收到的待处理请求（只保留 pending；卡片堆叠顶层 = 第一条）；
 * - `shouldShowFriendRequestsEntry` / `friendRequestEntryCount`：左栏入口只由待处理请求数决定，
 *   与「看过角标」`markSeen()` / `unseenCount` 无关（点过通讯录仍显示，处理完才消失）；
 * - `friendRequestStackLayers`：顶层卡片背后露出的装饰层数（最多 2 层，视觉上最多 3 张叠放）；
 * - `friendRequestStackSnapshot`：弹框渲染状态（待处理列表 / 顶层卡 / 装饰层数 / 当前卡是否在途）；
 * - `friendRequestDialogShouldAutoClose`：全部处理完（待处理为空）时弹框自动关闭；
 * - `friendRequestRequesterView`：卡片上的请求者名称 / 头像（备注名 / 备注头像优先）。
 */

export function pendingReceivedRequests(
  received: readonly ImFriendRequest[] | null | undefined,
): ImFriendRequest[] {
  if (!Array.isArray(received)) return [];
  return received.filter(
    (item) => item !== null && typeof item === 'object' && item.status === 'pending',
  );
}

export function friendRequestEntryCount(
  received: readonly ImFriendRequest[] | null | undefined,
): number {
  return pendingReceivedRequests(received).length;
}

export function shouldShowFriendRequestsEntry(
  received: readonly ImFriendRequest[] | null | undefined,
): boolean {
  return friendRequestEntryCount(received) > 0;
}

export function friendRequestStackLayers(count: number): number {
  if (!Number.isFinite(count) || count <= 1) return 0;
  return Math.min(2, Math.floor(count) - 1);
}

export interface FriendRequestStackSnapshot {
  /** 待处理的收到请求（按原顺序；顶层卡 = `pending[0]`）。 */
  pending: ImFriendRequest[];
  current: ImFriendRequest | null;
  /** 顶层卡背后的装饰层数（`<div>` 渲染层数）。 */
  layers: number;
  /** 顶层卡是否有在途操作（接受 / 拒绝按钮禁用防重复点击）。 */
  actionPending: boolean;
}

/** 弹框渲染状态：处理一张后列表移除该条 → `current` 自动换下一张；全部处理完 `current` 为 null。 */
export function friendRequestStackSnapshot(
  received: readonly ImFriendRequest[] | null | undefined,
  isPending: (id: string) => boolean = () => false,
): FriendRequestStackSnapshot {
  const pending = pendingReceivedRequests(received);
  const current = pending[0] ?? null;
  return {
    pending,
    current,
    layers: friendRequestStackLayers(pending.length),
    actionPending: current !== null && isPending(current.id),
  };
}

/** 弹框打开且待处理请求已全部处理完时自动关闭（不留空弹框）。 */
export function friendRequestDialogShouldAutoClose(
  open: boolean,
  pending: readonly ImFriendRequest[] | null | undefined,
): boolean {
  return open && pendingReceivedRequests(pending).length === 0;
}

export interface FriendRequestRequesterView {
  name: string;
  avatar: string | null;
}

/** 请求者展示信息：备注名优先、备注头像优先（与通讯录 / 消息发送者同一套回落规则）。 */
export function friendRequestRequesterView(
  contacts: readonly ImContact[] | null | undefined,
  requester: Pick<ImFriendRequestUser, 'userId' | 'displayName' | 'avatarUrl'>,
  selfUserId: string | null = null,
): FriendRequestRequesterView {
  const contact =
    contacts?.find((item) => item.userId === requester.userId && !item.isSelf) ?? null;
  return {
    name: contactDisplayNameForUser(contacts, requester.userId, requester.displayName, selfUserId),
    avatar: contactAvatarUrl(contact, requester.avatarUrl),
  };
}
