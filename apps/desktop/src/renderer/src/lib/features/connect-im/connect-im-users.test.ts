import { describe, expect, it } from 'vitest';
import type { ConversationRecord, ImUserSummary, MemberRecord } from '@kepcup/chat-store';
import {
  MAX_USER_SEARCH_LENGTH,
  MIN_USER_SEARCH_LENGTH,
  groupPermissions,
  memberActionsFor,
  mergeSelectedUserIds,
  normalizeSearchQuery,
  parseUserIdsInput,
  preventSearchSubmitOnEnter,
  removeSelectedUser,
  searchQueryLength,
  searchQueryState,
  toggleSelectedUser,
} from './connect-im-users';

function user(userId: string, displayName = `用户-${userId}`): ImUserSummary {
  return { userId, displayName, avatarUrl: null };
}

function conversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    conversationId: 'c1',
    type: 'group',
    title: '测试群',
    avatarUrl: null,
    ownerUserId: 'u-owner',
    announcement: null,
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

function member(userId: string, role: string, status = 'active'): MemberRecord {
  return {
    conversationId: 'c1',
    userId,
    role,
    status,
    displayName: null,
    avatarUrl: null,
    lastReadSeq: 0,
    joinedAt: null,
  };
}

describe('connect-im 用户搜索辅助', () => {
  it('搜索词长度按 Unicode 码点计，trim 后校验 2–32', () => {
    expect(normalizeSearchQuery('  abc  ')).toBe('abc');
    expect(searchQueryLength(' 张三 ')).toBe(2);
    expect(searchQueryLength('😀😀')).toBe(2);
    expect(searchQueryState('')).toBe('empty');
    expect(searchQueryState('   ')).toBe('empty');
    expect(searchQueryState('a')).toBe('too-short');
    expect(searchQueryState('  张  ')).toBe('too-short');
    expect(searchQueryState('张三')).toBe('valid');
    expect(searchQueryState('a'.repeat(MAX_USER_SEARCH_LENGTH))).toBe('valid');
    expect(searchQueryState('a'.repeat(MAX_USER_SEARCH_LENGTH + 1))).toBe('too-long');
    expect(MIN_USER_SEARCH_LENGTH).toBe(2);
  });

  it('解析手动输入的 UUID 列表（空格 / 逗号 / 分号 / 换行分隔）并去重保序', () => {
    expect(parseUserIdsInput('u-1, u-2; u-1\n u-3，u-2')).toEqual(['u-1', 'u-2', 'u-3']);
    expect(parseUserIdsInput('   ')).toEqual([]);
  });

  it('合并已选用户与手动输入的 UUID（去重保序）', () => {
    const selected = [user('u-2'), user('u-1')];
    expect(mergeSelectedUserIds(selected, 'u-1 u-3')).toEqual(['u-2', 'u-1', 'u-3']);
    expect(mergeSelectedUserIds(selected, '  ')).toEqual(['u-2', 'u-1']);
  });

  it('多选切换 / 移除用户', () => {
    const a = user('u-a');
    const b = user('u-b');
    let selected = toggleSelectedUser([], a);
    expect(selected).toEqual([a]);
    selected = toggleSelectedUser(selected, b);
    expect(selected).toEqual([a, b]);
    selected = toggleSelectedUser(selected, a);
    expect(selected).toEqual([b]);
    expect(removeSelectedUser(selected, 'u-missing')).toEqual([b]);
    expect(removeSelectedUser(selected, 'u-b')).toEqual([]);
  });
});

describe('connect-im 群管理权限', () => {
  const members = [
    member('u-owner', 'owner'),
    member('u-admin', 'admin'),
    member('u-admin2', 'admin'),
    member('u-member', 'member'),
    member('u-left', 'member', 'left'),
  ];

  it('群主可改群信息 / 邀请 / 调整角色 / 转让 / 移除；管理员与本人不可被操作', () => {
    const perms = groupPermissions(conversation(), members, 'u-owner');
    expect(perms).toMatchObject({
      isGroup: true,
      isOwner: true,
      isAdmin: false,
      canEditInfo: true,
      canInvite: true,
      canLeave: true,
      canManageRoles: true,
    });
    const admin = members[1]!;
    const admin2 = members[2]!;
    const regular = members[3]!;
    const left = members[4]!;
    expect(perms.canChangeRole(admin)).toBe(true);
    expect(perms.canChangeRole(admin2)).toBe(true);
    expect(perms.canChangeRole(regular)).toBe(true);
    expect(perms.canTransferOwner(regular)).toBe(true);
    expect(perms.canRemove(regular)).toBe(true);
    expect(perms.canRemove(admin)).toBe(true);
    expect(perms.canRemove(admin2)).toBe(true);
    expect(perms.canRemove(left)).toBe(false);
    expect(perms.canRemove(members[0]!)).toBe(false);
    expect(perms.canChangeRole(members[0]!)).toBe(false);
    expect(perms.canTransferOwner(members[0]!)).toBe(false);
  });

  it('管理员可改群信息 / 邀请 / 移除普通成员，不能调角色或动管理员与群主', () => {
    const perms = groupPermissions(conversation(), members, 'u-admin');
    expect(perms.isOwner).toBe(false);
    expect(perms.isAdmin).toBe(true);
    expect(perms.canEditInfo).toBe(true);
    expect(perms.canInvite).toBe(true);
    expect(perms.canManageRoles).toBe(false);
    expect(perms.canChangeRole(members[3]!)).toBe(false);
    expect(perms.canTransferOwner(members[3]!)).toBe(false);
    expect(perms.canRemove(members[3]!)).toBe(true);
    expect(perms.canRemove(members[2]!)).toBe(false);
    expect(perms.canRemove(members[0]!)).toBe(false);
    expect(perms.canRemove(members[1]!)).toBe(false);
    expect(perms.canLeave).toBe(true);
  });

  it('普通成员无管理权限，仅可退群', () => {
    const perms = groupPermissions(conversation(), members, 'u-member');
    expect(perms.isOwner).toBe(false);
    expect(perms.isAdmin).toBe(false);
    expect(perms.canEditInfo).toBe(false);
    expect(perms.canInvite).toBe(false);
    expect(perms.canManageRoles).toBe(false);
    expect(perms.canRemove(members[1]!)).toBe(false);
    expect(perms.canLeave).toBe(true);
  });

  it('非群聊、非 active 或成员列表缺失本人时无群管理权限', () => {
    const direct = groupPermissions(conversation({ type: 'direct' }), members, 'u-owner');
    expect(direct.isGroup).toBe(false);
    expect(direct.isOwner).toBe(false);
    expect(direct.canEditInfo).toBe(false);
    expect(direct.canLeave).toBe(false);

    const dissolved = groupPermissions(conversation({ status: 'dissolved' }), members, 'u-owner');
    expect(dissolved.isGroup).toBe(false);
    expect(dissolved.canEditInfo).toBe(false);

    const noSelf = groupPermissions(conversation(), members, null);
    expect(noSelf.isOwner).toBe(false);
    expect(noSelf.canEditInfo).toBe(false);
    expect(noSelf.canLeave).toBe(false);

    const leftSelf = groupPermissions(
      conversation(),
      [member('u-owner', 'owner', 'left')],
      'u-owner',
    );
    expect(leftSelf.canEditInfo).toBe(true);
    expect(leftSelf.canLeave).toBe(true);
  });

  it('普通成员在成员水合后能看到退出群聊入口（canLeave）', () => {
    const hydrated = [member('u-owner', 'owner'), member('u-member', 'member')];
    const perms = groupPermissions(conversation(), hydrated, 'u-member');
    expect(perms.isGroup).toBe(true);
    expect(perms.isOwner).toBe(false);
    expect(perms.isAdmin).toBe(false);
    expect(perms.canLeave).toBe(true);
    expect(perms.canEditInfo).toBe(false);
  });

  it('成员行操作按钮可见性：群主可调角色 / 转让 / 移除，管理员仅可移除普通成员，本人只显示自身标签', () => {
    const permsOwner = groupPermissions(conversation(), members, 'u-owner');
    expect(memberActionsFor(permsOwner, members[3]!, 'u-owner')).toEqual({
      canChangeRole: true,
      canTransferOwner: true,
      canRemove: true,
      showSelfLabel: false,
    });
    expect(memberActionsFor(permsOwner, members[0]!, 'u-owner')).toEqual({
      canChangeRole: false,
      canTransferOwner: false,
      canRemove: false,
      showSelfLabel: true,
    });

    const permsAdmin = groupPermissions(conversation(), members, 'u-admin');
    expect(memberActionsFor(permsAdmin, members[3]!, 'u-admin')).toEqual({
      canChangeRole: false,
      canTransferOwner: false,
      canRemove: true,
      showSelfLabel: false,
    });
    expect(memberActionsFor(permsAdmin, members[0]!, 'u-admin')).toEqual({
      canChangeRole: false,
      canTransferOwner: false,
      canRemove: false,
      showSelfLabel: false,
    });
    expect(memberActionsFor(permsAdmin, members[1]!, 'u-admin').showSelfLabel).toBe(true);

    const permsMember = groupPermissions(conversation(), members, 'u-member');
    expect(memberActionsFor(permsMember, members[1]!, 'u-member')).toEqual({
      canChangeRole: false,
      canTransferOwner: false,
      canRemove: false,
      showSelfLabel: false,
    });
  });
});

describe('搜索框 Enter 不提交外层新建会话表单', () => {
  function fakeEvent(
    key: string,
    isComposing = false,
  ): {
    key: string;
    isComposing: boolean;
    prevented: boolean;
    stopped: boolean;
    preventDefault: () => void;
    stopPropagation: () => void;
  } {
    const event = {
      key,
      isComposing,
      prevented: false,
      stopped: false,
      preventDefault: () => {
        event.prevented = true;
      },
      stopPropagation: () => {
        event.stopped = true;
      },
    };
    return event;
  }

  it('Enter 阻止默认提交与冒泡；输入法组合中 / 其他按键不拦截', () => {
    const enter = fakeEvent('Enter');
    expect(preventSearchSubmitOnEnter(enter)).toBe(true);
    expect(enter.prevented).toBe(true);
    expect(enter.stopped).toBe(true);

    const composing = fakeEvent('Enter', true);
    expect(preventSearchSubmitOnEnter(composing)).toBe(false);
    expect(composing.prevented).toBe(false);

    const letter = fakeEvent('a');
    expect(preventSearchSubmitOnEnter(letter)).toBe(false);
    expect(letter.prevented).toBe(false);
  });
});
