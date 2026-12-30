import type { ConversationRecord, ImGroupMemberRole, ImUserSummary } from '@kepcup/chat-store';
import { t } from '$lib/i18n';
import { removeSelectedUser, toggleSelectedUser } from './connect-im-users';

export interface GroupPanelActions {
  updateGroupInfo(
    conversationId: string,
    patch: { title?: string; announcement?: string; avatarUrl?: string },
  ): Promise<void>;
  addGroupMembers(conversationId: string, userIds: readonly string[]): Promise<void>;
  removeGroupMember(conversationId: string, userId: string): Promise<void>;
  setMemberRole(conversationId: string, userId: string, role: ImGroupMemberRole): Promise<void>;
  transferGroupOwner(conversationId: string, userId: string): Promise<void>;
  leaveGroup(conversationId: string): Promise<void>;
}

export interface GroupPanelNotify {
  success(message: string): void;
  error(message: string): void;
}

export interface GroupPanelOptions {
  actions: GroupPanelActions;
  notify?: GroupPanelNotify;
  onClose?: () => void;
}

export type GroupConfirmKind = 'remove' | 'transfer' | 'leave';

export interface GroupConfirmAction {
  kind: GroupConfirmKind;
  userId?: string;
}

/**
 * 群管理面板（ConnectGroupPanel）状态与动作控制器：
 * - 草稿随远端同步：同一会话里未修改（非 dirty）的草稿跟随后端更新，已修改的保留；
 * - 动作串行（busy）、确认条状态、邀请选人；
 * - 代次号：切换会话或面板销毁后，在途动作的结果不再弹 toast / 改状态。
 */
export class GroupPanelController {
  conversationId = $state<string | null>(null);
  titleDraft = $state('');
  announcementDraft = $state('');
  inviteSelected = $state<ImUserSummary[]>([]);
  busy = $state<string | null>(null);
  confirmAction = $state<GroupConfirmAction | null>(null);

  #actions: GroupPanelActions;
  #notify: GroupPanelNotify | undefined;
  #onClose: (() => void) | undefined;
  #serverTitle = '';
  #serverAnnouncement = '';
  #generation = 0;
  #disposed = false;

  constructor(options: GroupPanelOptions) {
    this.#actions = options.actions;
    this.#notify = options.notify;
    this.#onClose = options.onClose;
  }

  /** 响应会话对象变化：切换会话重置草稿与确认态；同一会话的远端更新回填非 dirty 草稿。 */
  syncConversation(conversation: ConversationRecord): void {
    if (this.#disposed) return;
    const announcement = conversation.announcement ?? '';
    if (conversation.conversationId !== this.conversationId) {
      this.#generation += 1;
      this.conversationId = conversation.conversationId;
      this.titleDraft = conversation.title;
      this.announcementDraft = announcement;
      this.#serverTitle = conversation.title;
      this.#serverAnnouncement = announcement;
      this.inviteSelected = [];
      this.confirmAction = null;
      this.busy = null;
      return;
    }
    if (this.titleDraft === this.#serverTitle) this.titleDraft = conversation.title;
    if (this.announcementDraft === this.#serverAnnouncement) {
      this.announcementDraft = announcement;
    }
    this.#serverTitle = conversation.title;
    this.#serverAnnouncement = announcement;
  }

  /** 当前草稿相对会话现状的修改；没有变化返回 null。 */
  buildInfoPatch(
    conversation: ConversationRecord,
  ): { title?: string; announcement?: string } | null {
    const patch: { title?: string; announcement?: string } = {};
    const nextTitle = this.titleDraft.trim();
    const nextAnnouncement = this.announcementDraft.trim();
    if (nextTitle !== conversation.title) patch.title = nextTitle;
    if (nextAnnouncement !== (conversation.announcement ?? '')) {
      patch.announcement = nextAnnouncement;
    }
    return patch.title === undefined && patch.announcement === undefined ? null : patch;
  }

  async saveInfo(conversation: ConversationRecord): Promise<void> {
    if (this.#disposed || this.conversationId !== conversation.conversationId) return;
    const patch = this.buildInfoPatch(conversation);
    if (patch === null) return;
    await this.#run(
      'info',
      () => this.#actions.updateGroupInfo(conversation.conversationId, patch),
      t('connectIm.groupInfoSaved'),
    );
  }

  toggleInvite(user: ImUserSummary): void {
    this.inviteSelected = toggleSelectedUser(this.inviteSelected, user);
  }

  removeInvite(userId: string): void {
    this.inviteSelected = removeSelectedUser(this.inviteSelected, userId);
  }

  async submitInvite(): Promise<void> {
    const conversationId = this.conversationId;
    if (conversationId === null || this.inviteSelected.length === 0) return;
    const ids = this.inviteSelected.map((user) => user.userId);
    await this.#run(
      'invite',
      () => this.#actions.addGroupMembers(conversationId, ids),
      t('connectIm.groupInviteDone'),
      () => {
        this.inviteSelected = [];
      },
    );
  }

  toggleAdminRole(member: { userId: string; role: string }): void {
    const conversationId = this.conversationId;
    if (conversationId === null) return;
    const nextRole: ImGroupMemberRole = member.role === 'admin' ? 'member' : 'admin';
    void this.#run(
      `role:${member.userId}`,
      () => this.#actions.setMemberRole(conversationId, member.userId, nextRole),
      t('connectIm.groupRoleUpdated'),
    );
  }

  requestConfirm(kind: GroupConfirmKind, userId?: string): void {
    this.confirmAction = userId === undefined ? { kind } : { kind, userId };
  }

  cancelConfirm(): void {
    this.confirmAction = null;
  }

  confirmCurrentAction(): void {
    const action = this.confirmAction;
    const conversationId = this.conversationId;
    if (action === null || conversationId === null) return;
    if (action.kind === 'leave') {
      void this.#run(
        'leave',
        () => this.#actions.leaveGroup(conversationId),
        t('connectIm.groupLeft'),
        () => this.#onClose?.(),
      );
      return;
    }
    const userId = action.userId;
    if (userId === undefined) return;
    if (action.kind === 'transfer') {
      void this.#run(
        `transfer:${userId}`,
        () => this.#actions.transferGroupOwner(conversationId, userId),
        t('connectIm.groupOwnerTransferred'),
      );
      return;
    }
    void this.#run(
      `remove:${userId}`,
      () => this.#actions.removeGroupMember(conversationId, userId),
      t('connectIm.groupMemberRemoved'),
    );
  }

  dispose(): void {
    this.#disposed = true;
    this.#generation += 1;
  }

  async #run(
    key: string,
    action: () => Promise<void>,
    successMessage?: string,
    onSuccess?: () => void,
  ): Promise<void> {
    if (this.busy !== null || this.#disposed) return;
    const generation = this.#generation;
    this.busy = key;
    try {
      await action();
      if (generation !== this.#generation) return;
      this.confirmAction = null;
      onSuccess?.();
      if (successMessage !== undefined) this.#notify?.success(successMessage);
    } catch (error) {
      if (generation !== this.#generation) return;
      this.#notify?.error(error instanceof Error ? error.message : t('connectIm.actionFailed'));
    } finally {
      if (generation === this.#generation) this.busy = null;
    }
  }
}
