import type { ImContact, ImFriendRequest, ImUserSummary } from '@kepcup/chat-store';
import { SvelteSet } from 'svelte/reactivity';
import { t } from '$lib/i18n';
import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
import { UserSearchController } from '$lib/features/connect-im/connect-im-user-search.svelte';
import { connectContacts } from './connect-contacts.svelte';
import { contactDisplayNameForUser } from './contact-edit';
import { connectFriendRequests, type ConnectFriendAction } from './connect-friend-requests.svelte';

/**
 * 通讯录「真人联系人」tab 顶部「搜索 / 添加好友 + 好友请求」的交互逻辑（从
 * ConnectFriendsSection.svelte 抽出的可测控制器）：
 * - 搜索结果过滤：排除自己与已是联系人者；已发出请求的目标置灰；
 * - 添加好友对话框：验证消息按码点计 ≤200；发送返回 accepted 按互发自动同意处理并
 *   静默刷新通讯录；失败弹 toast 且不关闭对话框；
 * - 同意 / 拒绝：成功后 toast、同意后静默刷新通讯录；失败弹 toast。
 *
 * 组件只负责 DOM 与呈现；入口 `ConnectFriendsController` 注入依赖，测试用假
 * search / contacts / toast 直接驱动真实状态机。
 */

export const FRIEND_REQUEST_MESSAGE_MAX_LENGTH = 200;

export interface ConnectFriendsContactsLike {
  readonly contacts: readonly ImContact[];
  load(options?: { silent?: boolean }): Promise<void>;
}

export interface ConnectFriendsRequestsLike {
  readonly received: readonly ImFriendRequest[];
  readonly sent: readonly ImFriendRequest[];
  readonly lastError: string | null;
  isPending(id: string, action?: ConnectFriendAction): boolean;
  sendRequest(targetUserId: string, message?: string): Promise<ImFriendRequest | null>;
  acceptRequest(requestId: string): Promise<boolean>;
  rejectRequest(requestId: string): Promise<boolean>;
}

export interface ConnectFriendsToast {
  success(message: string): void;
  error(message: string): void;
}

export interface ConnectFriendsDeps {
  search: UserSearchController;
  contacts: ConnectFriendsContactsLike;
  requests: ConnectFriendsRequestsLike;
  /** 当前登录用户 userId（搜索结果需排除自己；未知时 null）。 */
  selfUserId(): string | null;
  toast: ConnectFriendsToast;
}

export class ConnectFriendsController {
  /** 搜索注册用户对话框是否打开（由列表顶部右侧「+」圆形按钮打开）。 */
  searchOpen = $state(false);
  addTarget = $state<ImUserSummary | null>(null);
  addMessage = $state('');

  readonly #deps: ConnectFriendsDeps;

  constructor(deps: ConnectFriendsDeps) {
    this.#deps = deps;
  }

  get search(): UserSearchController {
    return this.#deps.search;
  }

  /**
   * 搜索对话框实际可见：添加好友申请对话框打开时先让位（同一时刻只开一个浮层，避免
   * 嵌套 modal 的焦点 / Esc 冲突），取消或关闭申请对话框后自动回到搜索结果。
   */
  get searchDialogOpen(): boolean {
    return this.searchOpen && this.addTarget === null;
  }

  openSearch(): void {
    this.searchOpen = true;
  }

  closeSearch(): void {
    this.searchOpen = false;
    if (!this.sendPending) {
      this.addTarget = null;
      this.addMessage = '';
    }
    this.#deps.search.setQuery('');
  }

  /** 排除集合：已是联系人 + 自己（服务端通讯录第一项 isSelf）。 */
  get excludedIds(): SvelteSet<string> {
    const ids = new SvelteSet<string>();
    for (const contact of this.#deps.contacts.contacts) ids.add(contact.userId);
    const selfId = this.#deps.selfUserId();
    if (selfId !== null) ids.add(selfId);
    return ids;
  }

  get visibleUsers(): ImUserSummary[] {
    const excluded = this.excludedIds;
    return this.#deps.search.items.filter((user) => !excluded.has(user.userId));
  }

  get sentTargetIds(): SvelteSet<string> {
    return new SvelteSet(this.#deps.requests.sent.map((request) => request.addressee.userId));
  }

  get addMessageLength(): number {
    return Array.from(this.addMessage.trim()).length;
  }

  get addMessageTooLong(): boolean {
    return this.addMessageLength > FRIEND_REQUEST_MESSAGE_MAX_LENGTH;
  }

  /** 展示名：备注名优先（当前用户可见），否则用户公开显示名。 */
  displayNameOf(user: { userId: string; displayName: string }): string {
    return contactDisplayNameForUser(
      this.#deps.contacts.contacts,
      user.userId,
      user.displayName,
      this.#deps.selfUserId(),
    );
  }

  get sendPending(): boolean {
    const target = this.addTarget;
    return target !== null && this.#deps.requests.isPending(target.userId, 'send');
  }

  openAddDialog(user: ImUserSummary): void {
    if (this.sentTargetIds.has(user.userId)) return;
    this.addTarget = user;
    this.addMessage = '';
  }

  async confirmAddFriend(): Promise<void> {
    const target = this.addTarget;
    if (target === null || this.addMessageTooLong) return;
    if (this.#deps.requests.isPending(target.userId)) return;
    const created = await this.#deps.requests.sendRequest(target.userId, this.addMessage);
    if (created === null) {
      this.#deps.toast.error(this.#deps.requests.lastError ?? t('contacts.errFriendRequestFailed'));
      return;
    }
    this.addTarget = null;
    this.addMessage = '';
    // 发送成功即关闭搜索对话框（结果已清空）；下次点「+」重新搜索。
    this.searchOpen = false;
    this.#deps.search.setQuery('');
    const targetName = this.displayNameOf(target);
    if (created.status === 'accepted') {
      this.#deps.toast.success(t('contacts.friendRequestAccepted', { name: targetName }));
      void this.#deps.contacts.load({ silent: true });
    } else {
      this.#deps.toast.success(t('contacts.friendRequestSentTo', { name: targetName }));
    }
  }

  async acceptRequest(request: ImFriendRequest): Promise<void> {
    const ok = await this.#deps.requests.acceptRequest(request.id);
    if (!ok) {
      this.#deps.toast.error(this.#deps.requests.lastError ?? t('contacts.errFriendRequestFailed'));
      return;
    }
    this.#deps.toast.success(
      t('contacts.friendRequestAccepted', { name: this.displayNameOf(request.requester) }),
    );
    void this.#deps.contacts.load({ silent: true });
  }

  async rejectRequest(request: ImFriendRequest): Promise<void> {
    const ok = await this.#deps.requests.rejectRequest(request.id);
    if (!ok) {
      this.#deps.toast.error(this.#deps.requests.lastError ?? t('contacts.errFriendRequestFailed'));
      return;
    }
    this.#deps.toast.success(
      t('contacts.friendRequestRejected', { name: this.displayNameOf(request.requester) }),
    );
  }
}

export function defaultConnectFriendsDeps(toastApi: ConnectFriendsToast): ConnectFriendsDeps {
  return {
    search: new UserSearchController((q, cursor) => connectIm.searchUsers(q, cursor)),
    contacts: connectContacts,
    requests: connectFriendRequests,
    selfUserId: () => connectIm.selfUserId ?? connectContacts.selfUserId,
    toast: toastApi,
  };
}
