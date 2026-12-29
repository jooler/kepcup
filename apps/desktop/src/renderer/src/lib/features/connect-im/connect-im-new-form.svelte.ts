import type { ImUserSummary } from '@kepcup/chat-store';
import { mergeSelectedUserIds, removeSelectedUser, toggleSelectedUser } from './connect-im-users';

export type NewConversationMode = 'direct' | 'group';

/**
 * 新建会话表单（ConnectImView）状态机：
 * - direct / group 模式切换与关闭重置；
 * - 单聊搜索选人与手动 UUID 互斥（选人清手动输入；展开 / 输入手动 UUID 清已选人）；
 * - 群聊搜索多选 + 手动 UUID 合并去重；
 * - 提交校验 canSubmit。抽成控制器便于在无 DOM 环境测行为。
 */
export class NewConversationForm {
  mode = $state<NewConversationMode | null>(null);
  directUser = $state<ImUserSummary | null>(null);
  directUserId = $state('');
  directManualOpen = $state(false);
  groupTitle = $state('');
  groupSelected = $state<ImUserSummary[]>([]);
  groupMembers = $state('');
  groupManualOpen = $state(false);
  creating = $state(false);

  get directTargetId(): string {
    return this.directUser?.userId ?? this.directUserId.trim();
  }

  get groupMemberIds(): string[] {
    return mergeSelectedUserIds(this.groupSelected, this.groupMembers);
  }

  get canSubmit(): boolean {
    if (this.creating || this.mode === null) return false;
    return this.mode === 'direct' ? this.directTargetId !== '' : this.groupTitle.trim() !== '';
  }

  open(mode: NewConversationMode): void {
    this.mode = this.mode === mode ? null : mode;
    this.#resetFields();
  }

  close(): void {
    this.mode = null;
    this.#resetFields();
  }

  pickDirectUser(user: ImUserSummary): void {
    this.directUser = user;
    this.directUserId = '';
  }

  clearDirectUser(): void {
    this.directUser = null;
  }

  setDirectUserId(value: string): void {
    this.directUserId = value;
    if (value.trim() !== '') this.directUser = null;
  }

  toggleDirectManual(): void {
    this.directManualOpen = !this.directManualOpen;
    if (this.directManualOpen) this.directUser = null;
  }

  toggleGroupManual(): void {
    this.groupManualOpen = !this.groupManualOpen;
  }

  toggleGroupUser(user: ImUserSummary): void {
    this.groupSelected = toggleSelectedUser(this.groupSelected, user);
  }

  removeGroupUser(userId: string): void {
    this.groupSelected = removeSelectedUser(this.groupSelected, userId);
  }

  #resetFields(): void {
    this.directUser = null;
    this.directUserId = '';
    this.directManualOpen = false;
    this.groupTitle = '';
    this.groupSelected = [];
    this.groupMembers = '';
    this.groupManualOpen = false;
  }
}
