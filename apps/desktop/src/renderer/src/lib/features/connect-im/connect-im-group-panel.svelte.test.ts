import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationRecord, ImUserSummary } from '@kepcup/chat-store';
import { i18n } from '$lib/i18n';
import {
  GroupPanelController,
  type GroupPanelActions,
  type GroupPanelNotify,
} from './connect-im-group-panel.svelte';

function conversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    conversationId: 'conv-g',
    type: 'group',
    title: '测试群',
    avatarUrl: null,
    ownerUserId: 'u-owner',
    announcement: '旧公告',
    status: 'active',
    lastSeq: 1,
    lastMessageAt: null,
    lastMessageId: null,
    lastReadSeq: 0,
    unreadCount: 0,
    mutedUntil: null,
    syncedSeq: 1,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function user(userId: string): ImUserSummary {
  return { userId, displayName: `用户-${userId}`, avatarUrl: null };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const actions: GroupPanelActions = {
    updateGroupInfo: vi.fn(async () => undefined),
    addGroupMembers: vi.fn(async () => undefined),
    removeGroupMember: vi.fn(async () => undefined),
    setMemberRole: vi.fn(async () => undefined),
    transferGroupOwner: vi.fn(async () => undefined),
    leaveGroup: vi.fn(async () => undefined),
  };
  const notify: GroupPanelNotify = {
    success: vi.fn(),
    error: vi.fn(),
  };
  const onClose = vi.fn();
  const controller = new GroupPanelController({ actions, notify, onClose });
  controller.syncConversation(conversation());
  return { actions, notify, onClose, controller };
}

beforeEach(() => {
  i18n.setLocale('zh-CN');
  vi.clearAllMocks();
});

describe('GroupPanelController', () => {
  it('同一会话远端更新只回填未修改的草稿，已修改（dirty）草稿保留', () => {
    const { controller } = setup();
    expect(controller.titleDraft).toBe('测试群');
    expect(controller.announcementDraft).toBe('旧公告');

    // 未修改：随远端更新。
    controller.syncConversation(conversation({ title: '远端改名', announcement: '远端公告' }));
    expect(controller.titleDraft).toBe('远端改名');
    expect(controller.announcementDraft).toBe('远端公告');

    // 只改群名：群名草稿保留，公告草稿继续跟随远端。
    controller.titleDraft = '我改的群名';
    controller.syncConversation(conversation({ title: '远端再次改名', announcement: '新公告' }));
    expect(controller.titleDraft).toBe('我改的群名');
    expect(controller.announcementDraft).toBe('新公告');

    // 全部保存后基线更新，后续远端更新又能回填。
    controller.syncConversation(conversation({ title: '我改的群名', announcement: '新公告' }));
    controller.confirmAction = null;
    controller.syncConversation(conversation({ title: '另一端改名', announcement: '新公告' }));
    expect(controller.titleDraft).toBe('另一端改名');
  });

  it('切换会话重置草稿、邀请选人与确认态，并使在途动作失效', async () => {
    const { controller, actions, notify } = setup();
    controller.titleDraft = '草稿';
    controller.toggleInvite(user('u-1'));
    controller.requestConfirm('remove', 'u-2');
    const pending = deferred<void>();
    vi.mocked(actions.updateGroupInfo).mockImplementationOnce(() => pending.promise);
    const saving = controller.saveInfo(conversation());
    expect(controller.busy).toBe('info');

    controller.syncConversation(conversation({ conversationId: 'conv-other', title: '另一个群' }));
    expect(controller.conversationId).toBe('conv-other');
    expect(controller.titleDraft).toBe('另一个群');
    expect(controller.inviteSelected).toEqual([]);
    expect(controller.confirmAction).toBeNull();
    expect(controller.busy).toBeNull();

    pending.resolve();
    await saving;
    expect(notify.success).not.toHaveBeenCalled();
    expect(controller.busy).toBeNull();
  });

  it('保存群信息：无改动不发请求；有改动发送 patch 并提示成功；失败提示错误', async () => {
    const { controller, actions, notify } = setup();
    await controller.saveInfo(conversation());
    expect(actions.updateGroupInfo).not.toHaveBeenCalled();

    controller.titleDraft = ' 新群名 ';
    controller.announcementDraft = ' 新公告 ';
    await controller.saveInfo(conversation());
    expect(actions.updateGroupInfo).toHaveBeenCalledWith('conv-g', {
      title: '新群名',
      announcement: '新公告',
    });
    expect(notify.success).toHaveBeenCalledWith('群聊信息已保存');

    vi.mocked(actions.updateGroupInfo).mockRejectedValueOnce(new Error('需要群主或管理员权限'));
    controller.titleDraft = '再改一次';
    await controller.saveInfo(conversation());
    expect(notify.error).toHaveBeenCalledWith('需要群主或管理员权限');
    expect(controller.busy).toBeNull();
  });

  it('邀请成员：切换选中、提交调用 addGroupMembers 并在成功后清空已选', async () => {
    const { controller, actions, notify } = setup();
    controller.toggleInvite(user('u-1'));
    controller.toggleInvite(user('u-2'));
    controller.toggleInvite(user('u-1'));
    controller.toggleInvite(user('u-1'));
    expect(controller.inviteSelected.map((item) => item.userId)).toEqual(['u-2', 'u-1']);
    controller.removeInvite('u-2');
    await controller.submitInvite();
    expect(actions.addGroupMembers).toHaveBeenCalledWith('conv-g', ['u-1']);
    expect(controller.inviteSelected).toEqual([]);
    expect(notify.success).toHaveBeenCalledWith('已邀请成员加入群聊');

    await controller.submitInvite();
    expect(actions.addGroupMembers).toHaveBeenCalledTimes(1);
  });

  it('角色切换与管理员按钮、移除 / 转让 / 退群确认流', async () => {
    const { controller, actions, notify, onClose } = setup();
    controller.toggleAdminRole({ userId: 'u-2', role: 'member' });
    await tick();
    expect(actions.setMemberRole).toHaveBeenCalledWith('conv-g', 'u-2', 'admin');

    controller.toggleAdminRole({ userId: 'u-2', role: 'admin' });
    await tick();
    expect(actions.setMemberRole).toHaveBeenLastCalledWith('conv-g', 'u-2', 'member');

    controller.requestConfirm('remove', 'u-3');
    expect(controller.confirmAction).toEqual({ kind: 'remove', userId: 'u-3' });
    controller.cancelConfirm();
    expect(controller.confirmAction).toBeNull();
    expect(actions.removeGroupMember).not.toHaveBeenCalled();

    controller.requestConfirm('remove', 'u-3');
    controller.confirmCurrentAction();
    await tick();
    expect(actions.removeGroupMember).toHaveBeenCalledWith('conv-g', 'u-3');
    expect(controller.confirmAction).toBeNull();
    expect(notify.success).toHaveBeenCalledWith('已移除该成员');

    controller.requestConfirm('transfer', 'u-4');
    controller.confirmCurrentAction();
    await tick();
    expect(actions.transferGroupOwner).toHaveBeenCalledWith('conv-g', 'u-4');
    expect(notify.success).toHaveBeenCalledWith('群主已转让');

    controller.requestConfirm('leave');
    controller.confirmCurrentAction();
    await tick();
    expect(actions.leaveGroup).toHaveBeenCalledWith('conv-g');
    expect(notify.success).toHaveBeenCalledWith('已退出群聊');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('动作进行中忽略重复提交（busy 串行）', async () => {
    const { controller, actions } = setup();
    const pending = deferred<void>();
    vi.mocked(actions.setMemberRole).mockImplementationOnce(() => pending.promise);
    controller.toggleAdminRole({ userId: 'u-2', role: 'member' });
    controller.toggleAdminRole({ userId: 'u-3', role: 'member' });
    expect(actions.setMemberRole).toHaveBeenCalledTimes(1);
    pending.resolve();
    await tick();
    expect(controller.busy).toBeNull();
  });

  it('dispose 后迟到结果不再提示 toast 或修改状态', async () => {
    const { controller, actions, notify, onClose } = setup();
    const pending = deferred<void>();
    vi.mocked(actions.leaveGroup).mockImplementationOnce(() => pending.promise);
    controller.requestConfirm('leave');
    controller.confirmCurrentAction();
    controller.dispose();
    pending.resolve();
    await tick();
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('动作失败提示错误并在同一会话可重试', async () => {
    const { controller, actions, notify } = setup();
    vi.mocked(actions.addGroupMembers).mockRejectedValueOnce(new Error('群成员已达上限'));
    controller.toggleInvite(user('u-1'));
    await controller.submitInvite();
    expect(notify.error).toHaveBeenCalledWith('群成员已达上限');
    expect(controller.inviteSelected.map((item) => item.userId)).toEqual(['u-1']);
    expect(controller.busy).toBeNull();
  });
});
