import type { ConversationRecord, MemberRecord, MessageRecord } from '@kepcup/chat-store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '$lib/i18n';
import { groupPermissions } from './connect-im-users';

/**
 * ConnectImState 生命周期并发边界（阶段 D 复审 P3）：
 * - 并发 restart 时旧代次在 await 之后必须直接退出，不再重置状态或重新 init；
 * - 旧 init 的账号状态晚到也不得覆盖新一代状态。
 */
const mocks = vi.hoisted(() => {
  const chat = {
    open: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    realtimeStop: vi.fn(async () => {}),
    realtimeStart: vi.fn(async () => {}),
    onSyncHint: vi.fn(() => () => {}),
    onRealtimeStatus: vi.fn(() => () => {}),
    getConversations: vi.fn(async (): Promise<{ conversations: ConversationRecord[] }> => ({
      conversations: [],
    })),
    getMessages: vi.fn(
      async (_input: unknown): Promise<{ items: MessageRecord[]; hasMore: boolean }> => ({
        items: [],
        hasMore: false,
      }),
    ),
    getConversation: vi.fn(
      async (
        _input: unknown,
      ): Promise<{ conversation: ConversationRecord | null; members: MemberRecord[] }> => ({
        conversation: null,
        members: [],
      }),
    ),
    refreshConversation: vi.fn(
      async (_input: {
        conversationId: string;
      }): Promise<{
        conversation: ConversationRecord | null;
        members: MemberRecord[];
      }> => ({ conversation: null, members: [] }),
    ),
    usage: vi.fn(async () => ({
      dbBytes: 0,
      walBytes: 0,
      shmBytes: 0,
      attachmentBytes: 0,
      readyAttachmentBytes: 0,
      conversationCount: 0,
      messageCount: 0,
      attachmentCount: 0,
      pendingOutboxCount: 0,
    })),
    sync: vi.fn(async () => {}),
    flushPendingActions: vi.fn(async () => ({ done: 0, dropped: 0, retried: 0 })),
    flushOutbox: vi.fn(async () => ({ sent: 0, failed: 0, retried: 0 })),
    searchImUsers: vi.fn(
      async (_input: {
        q: string;
        limit?: number;
        cursor?: string;
      }): Promise<{
        items: Array<{
          userId: string;
          displayName: string;
          avatarUrl: string | null;
          phoneMasked?: string;
        }>;
        nextCursor: string | null;
      }> => ({ items: [], nextCursor: null }),
    ),
    getImUserProfile: vi.fn(async (input: { userId: string }) => ({
      user: {
        userId: input.userId,
        displayName: '用户',
        avatarUrl: null,
      },
    })),
    updateConversation: vi.fn(async () => ({ conversation: null, members: [] })),
    addConversationMembers: vi.fn(async () => ({ conversation: null, members: [] })),
    removeConversationMember: vi.fn(async () => ({ conversation: null, members: [] })),
    updateConversationMemberRole: vi.fn(async () => ({ conversation: null, members: [] })),
    leaveConversation: vi.fn(async () => ({ ok: true })),
  };
  type StatusResult = {
    authenticated: boolean;
    user: { userId: string; displayName: string } | null;
  };
  const accountApi = {
    status: vi.fn(async (): Promise<StatusResult> => ({
      authenticated: true,
      user: { userId: 'u1', displayName: '甲' },
    })),
  };
  return { chat, accountApi };
});

vi.mock('./platform-chat', () => ({
  getPlatformChatApi: () => mocks.chat,
  parseChatError: (error: unknown) => {
    const code =
      error !== null && typeof error === 'object' && 'code' in error
        ? ((error as { code?: unknown }).code ?? null)
        : null;
    return {
      code: typeof code === 'string' ? code : null,
      message: error instanceof Error ? error.message : String(error),
    };
  },
  readFileAsBase64: vi.fn(async () => ''),
}));

vi.mock('../connect-account/platform-connect-account', () => ({
  getConnectAccountApi: () => mocks.accountApi,
  parseConnectAccountError: (error: unknown) => ({
    code: null,
    message: error instanceof Error ? error.message : String(error),
  }),
}));

const { ConnectImState } = await import('./connect-im.svelte');

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.clearAllMocks();
  i18n.setLocale('zh-CN');
  mocks.accountApi.status.mockResolvedValue({
    authenticated: true,
    user: { userId: 'u1', displayName: '甲' },
  });
});

afterEach(async () => {
  // 停止本用例实例遗留的轮询定时器：未登录态 init 不会再注册定时器。
  mocks.accountApi.status.mockResolvedValue({ authenticated: false, user: null });
});

async function readyState(): Promise<InstanceType<typeof ConnectImState>> {
  mocks.accountApi.status.mockResolvedValue({
    authenticated: true,
    user: { userId: 'u1', displayName: '甲' },
  });
  const state = new ConnectImState();
  await state.init();
  expect(state.status).toBe('ready');
  return state;
}

async function cleanupState(state: InstanceType<typeof ConnectImState>): Promise<void> {
  mocks.accountApi.status.mockResolvedValue({ authenticated: false, user: null });
  await state.restart();
}

describe('ConnectImState 用户搜索与群管理', () => {
  it('searchUsers 去空白后调用 IPC，空查询不请求；getUserProfile 校验 userId', async () => {
    const state = await readyState();
    try {
      expect(await state.searchUsers('   ')).toEqual({ items: [], nextCursor: null });
      expect(mocks.chat.searchImUsers).not.toHaveBeenCalled();
      const searchResult = {
        items: [
          { userId: 'u2', displayName: '乙', avatarUrl: null, phoneMasked: '+86 138****0000' },
        ],
        nextCursor: 'c2',
      };
      mocks.chat.searchImUsers.mockResolvedValueOnce(searchResult);
      expect(await state.searchUsers(' 乙 ', 'c1')).toEqual(searchResult);
      expect(mocks.chat.searchImUsers).toHaveBeenCalledWith({
        q: '乙',
        limit: 20,
        cursor: 'c1',
      });
      mocks.chat.searchImUsers.mockRejectedValueOnce({ code: 'IM_RATE_LIMITED', message: 'slow' });
      await expect(state.searchUsers('乙')).rejects.toThrow('操作过于频繁，请稍后再试');

      await expect(state.getUserProfile('  ')).rejects.toThrow('请输入用户 ID');
      expect(mocks.chat.getImUserProfile).not.toHaveBeenCalled();
      const card = await state.getUserProfile(' u2 ');
      expect(card.userId).toBe('u2');
      expect(mocks.chat.getImUserProfile).toHaveBeenCalledWith({ userId: 'u2' });
    } finally {
      await cleanupState(state);
    }
  });

  it('updateGroupInfo 校验群名 / 公告长度并调用 IPC；错误码映射为中文', async () => {
    const state = await readyState();
    try {
      await expect(state.updateGroupInfo('conv-1', { title: '   ' })).rejects.toThrow(
        '群聊名称需为 1–64 个字符',
      );
      await expect(state.updateGroupInfo('conv-1', { title: 'a'.repeat(65) })).rejects.toThrow(
        '群聊名称需为 1–64 个字符',
      );
      await expect(
        state.updateGroupInfo('conv-1', { announcement: 'a'.repeat(501) }),
      ).rejects.toThrow('群公告不能超过 500 个字符');
      expect(mocks.chat.updateConversation).not.toHaveBeenCalled();
      await state.updateGroupInfo('conv-1', {});
      expect(mocks.chat.updateConversation).not.toHaveBeenCalled();

      await state.updateGroupInfo('conv-1', { title: ' 新群名 ', announcement: ' 公告 ' });
      expect(mocks.chat.updateConversation).toHaveBeenCalledWith({
        conversationId: 'conv-1',
        title: '新群名',
        announcement: '公告',
      });
      mocks.chat.updateConversation.mockRejectedValueOnce({
        code: 'NOT_GROUP_ADMIN',
        message: 'forbidden',
      });
      await expect(state.updateGroupInfo('conv-1', { title: '群名' })).rejects.toThrow(
        '需要群主或管理员权限',
      );
    } finally {
      await cleanupState(state);
    }
  });

  it('addGroupMembers 去重 trim 后邀请；removeGroupMember 移除自己走退群', async () => {
    const state = await readyState();
    try {
      await expect(state.addGroupMembers('conv-1', ['  ', ''])).rejects.toThrow(
        '请选择要邀请的成员',
      );
      await state.addGroupMembers('conv-1', [' u2 ', 'u2', 'u3']);
      expect(mocks.chat.addConversationMembers).toHaveBeenCalledWith({
        conversationId: 'conv-1',
        userIds: ['u2', 'u3'],
      });

      await state.removeGroupMember('conv-1', 'u2');
      expect(mocks.chat.removeConversationMember).toHaveBeenCalledWith({
        conversationId: 'conv-1',
        userId: 'u2',
      });

      state.selectedConversationId = 'conv-1';
      state.messages = [
        {
          localId: 'l1',
          messageId: null,
          clientMessageId: null,
          conversationId: 'conv-1',
          seq: null,
          senderType: 'user',
          senderUserId: 'u2',
          senderOfficialAccountId: null,
          messageType: 'text',
          body: 'hi',
          payloadJson: null,
          durationMs: null,
          replyToId: null,
          attachmentId: null,
          status: 'sent',
          errorCode: null,
          createdAtClient: 0,
          createdAtServer: 0,
          recalledAt: null,
          deletedAt: null,
          updatedAt: 0,
          attachment: null,
        },
      ];
      await state.removeGroupMember('conv-1', 'u1');
      expect(mocks.chat.leaveConversation).toHaveBeenCalledWith({ conversationId: 'conv-1' });
      expect(mocks.chat.removeConversationMember).toHaveBeenCalledTimes(1);
      expect(state.selectedConversationId).toBeNull();
      expect(state.messages).toEqual([]);
    } finally {
      await cleanupState(state);
    }
  });

  it('quota / 群聊禁用错误码映射为本地化文案', async () => {
    const state = await readyState();
    try {
      mocks.chat.updateConversation.mockRejectedValueOnce({
        code: 'IM_QUOTA_EXCEEDED',
        message: 'daily quota exceeded',
      });
      await expect(state.updateGroupInfo('conv-1', { title: '新群名' })).rejects.toThrow(
        '今日额度已用完，请稍后再试',
      );
      mocks.chat.updateConversation.mockRejectedValueOnce({
        code: 'ATTACHMENT_QUOTA_EXCEEDED',
        message: 'attachment quota exceeded',
      });
      await expect(state.updateGroupInfo('conv-1', { title: '新群名' })).rejects.toThrow(
        '附件额度已用完，请稍后再试',
      );
      mocks.chat.updateConversation.mockRejectedValueOnce({
        code: 'IM_GROUP_DISABLED',
        message: 'group disabled',
      });
      await expect(state.updateGroupInfo('conv-1', { title: '新群名' })).rejects.toThrow(
        '创建群聊功能已关闭',
      );
    } finally {
      await cleanupState(state);
    }
  });

  it('角色调整 / 转让群主 / 退群分别调用对应 IPC', async () => {
    const state = await readyState();
    try {
      await state.setMemberRole('conv-1', 'u2', 'admin');
      expect(mocks.chat.updateConversationMemberRole).toHaveBeenLastCalledWith({
        conversationId: 'conv-1',
        userId: 'u2',
        role: 'admin',
      });
      mocks.chat.updateConversationMemberRole.mockRejectedValueOnce({
        code: 'NOT_GROUP_OWNER',
        message: 'forbidden',
      });
      await expect(state.transferGroupOwner('conv-1', 'u2')).rejects.toThrow(
        '仅群主可以执行此操作',
      );
      mocks.chat.updateConversationMemberRole.mockClear();
      await state.transferGroupOwner('conv-1', 'u2');
      expect(mocks.chat.updateConversationMemberRole).toHaveBeenCalledWith({
        conversationId: 'conv-1',
        userId: 'u2',
        role: 'owner',
      });
      state.selectedConversationId = 'conv-1';
      await state.leaveGroup('conv-1');
      expect(mocks.chat.leaveConversation).toHaveBeenCalledWith({ conversationId: 'conv-1' });
      expect(state.selectedConversationId).toBeNull();
    } finally {
      await cleanupState(state);
    }
  });
});

function groupConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    conversationId: 'conv-g',
    type: 'group',
    title: '测试群',
    avatarUrl: null,
    ownerUserId: 'u-owner',
    announcement: null,
    status: 'active',
    lastSeq: 3,
    lastMessageAt: null,
    lastMessageId: null,
    lastReadSeq: 0,
    unreadCount: 0,
    mutedUntil: null,
    syncedSeq: 3,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function groupMember(userId: string, role = 'member', status = 'active'): MemberRecord {
  return {
    conversationId: 'conv-g',
    userId,
    role,
    status,
    displayName: `成员-${userId}`,
    avatarUrl: null,
    lastReadSeq: 0,
    joinedAt: null,
  };
}

function textPreview(localId: string, senderType = 'user'): MessageRecord {
  return {
    localId,
    messageId: null,
    clientMessageId: null,
    conversationId: 'conv-g',
    seq: 3,
    senderType,
    senderUserId: 'u-owner',
    senderOfficialAccountId: null,
    messageType: senderType === 'system' ? 'system' : 'text',
    body: '消息',
    payloadJson: null,
    durationMs: null,
    replyToId: null,
    attachmentId: null,
    status: 'sent',
    errorCode: null,
    createdAtClient: 0,
    createdAtServer: 0,
    recalledAt: null,
    deletedAt: null,
    updatedAt: 0,
    attachment: null,
  };
}

describe('ConnectImState 群成员水合（P1）', () => {
  it('本地无成员时 init 自动 refreshConversation 补齐群成员，普通成员可退出群聊', async () => {
    const conversation = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    let storedMembers: MemberRecord[] = [];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockImplementation(async () => ({
      conversation,
      members: storedMembers,
    }));
    mocks.chat.refreshConversation.mockImplementation(async () => {
      storedMembers = members;
      return { conversation, members: storedMembers };
    });
    const state = await readyState();
    try {
      expect(mocks.chat.refreshConversation).toHaveBeenCalledWith({ conversationId: 'conv-g' });
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
      expect(state.membersByConversation['conv-g']?.map((m) => m.userId)).toEqual([
        'u1',
        'u-owner',
      ]);
      const perms = groupPermissions(
        conversation,
        state.membersByConversation['conv-g'] ?? [],
        state.selfUserId,
      );
      expect(perms.canLeave).toBe(true);
      expect(perms.isOwner).toBe(false);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('refreshConversation 失败后不标记已尝试，下次 loadLocal 重试补齐', async () => {
    const conversation = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    let storedMembers: MemberRecord[] = [];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockImplementation(async () => ({
      conversation,
      members: storedMembers,
    }));
    mocks.chat.refreshConversation.mockRejectedValue(new Error('network'));
    const state = await readyState();
    try {
      // init 里的 loadLocal 与触发同步后的 loadLocal 各重试一次，均失败但都不标记已尝试。
      const attempts = mocks.chat.refreshConversation.mock.calls.length;
      expect(attempts).toBeGreaterThanOrEqual(1);
      expect(state.membersByConversation['conv-g']).toEqual([]);

      mocks.chat.refreshConversation.mockClear();
      mocks.chat.refreshConversation.mockImplementation(async () => {
        storedMembers = members;
        return { conversation, members: storedMembers };
      });
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
      expect(state.membersByConversation['conv-g']?.map((m) => m.userId)).toEqual([
        'u1',
        'u-owner',
      ]);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('已有成员时：最后一条变为新的系统消息才失效重拉，同一系统消息不重复拉', async () => {
    const conversation = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members });
    mocks.chat.getMessages.mockResolvedValueOnce({ items: [textPreview('msg-1')], hasMore: false });
    const state = await readyState();
    try {
      expect(mocks.chat.refreshConversation).not.toHaveBeenCalled();

      const withSys1 = { ...conversation, lastSeq: 4 };
      mocks.chat.getConversations.mockResolvedValue({ conversations: [withSys1] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: withSys1, members });
      mocks.chat.getMessages.mockResolvedValue({
        items: [textPreview('sys-1', 'system')],
        hasMore: false,
      });
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);

      const withSys2 = { ...conversation, lastSeq: 5 };
      mocks.chat.getConversations.mockResolvedValue({ conversations: [withSys2] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: withSys2, members });
      mocks.chat.getMessages.mockResolvedValue({
        items: [textPreview('sys-2', 'system')],
        hasMore: false,
      });
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(2);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('selectConversation / refreshConversationDetail 对群聊主动刷新成员', async () => {
    const conversation = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members });
    const state = await readyState();
    try {
      mocks.chat.refreshConversation.mockClear();
      mocks.chat.refreshConversation.mockResolvedValueOnce({
        conversation,
        members: [groupMember('u1', 'admin'), groupMember('u-owner', 'owner'), groupMember('u2')],
      });
      const syncConversation = vi.fn(async () => ({ fetched: 0 }));
      (mocks.chat as Record<string, unknown>).syncConversation = syncConversation;
      await state.selectConversation('conv-g');
      await tick();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledWith({ conversationId: 'conv-g' });
      expect(state.membersByConversation['conv-g']?.map((m) => m.userId)).toEqual([
        'u1',
        'u-owner',
        'u2',
      ]);
      expect(state.membersByConversation['conv-g']?.find((m) => m.userId === 'u1')?.role).toBe(
        'admin',
      );
    } finally {
      delete (mocks.chat as Record<string, unknown>).syncConversation;
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });
});

describe('ConnectImState 成员水合 P3 复审修复', () => {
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

  it('系统消息触发的刷新失败时不提交水位，下次 loadLocal 继续重试', async () => {
    const conversation = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members });
    const state = await readyState();
    try {
      mocks.chat.refreshConversation.mockClear();
      const withSys1 = { ...conversation, lastSeq: 4 };
      mocks.chat.getConversations.mockResolvedValue({ conversations: [withSys1] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: withSys1, members });
      mocks.chat.getMessages.mockResolvedValue({
        items: [textPreview('sys-1', 'system')],
        hasMore: false,
      });
      mocks.chat.refreshConversation.mockRejectedValue(new Error('network'));
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);

      mocks.chat.refreshConversation.mockResolvedValue({ conversation: withSys1, members });
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(2);

      // 成功后才提交水位：同一系统消息不再重复触发。
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(2);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('系统消息之后紧跟普通消息时仍能识别成员变更并重拉', async () => {
    const conversation = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members });
    const state = await readyState();
    try {
      mocks.chat.refreshConversation.mockClear();
      const withSys = { ...conversation, lastSeq: 5 };
      mocks.chat.getConversations.mockResolvedValue({ conversations: [withSys] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: withSys, members });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: withSys, members });
      mocks.chat.getMessages.mockResolvedValue({
        items: [textPreview('sys-1', 'system'), textPreview('msg-2')],
        hasMore: false,
      });
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
      expect(mocks.chat.getMessages).toHaveBeenLastCalledWith({
        conversationId: 'conv-g',
        limit: 20,
      });
      // lastSeq 未变时只取 1 条预览，不再重复拉窗口。
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
      expect(mocks.chat.getMessages).toHaveBeenLastCalledWith({
        conversationId: 'conv-g',
        limit: 1,
      });

      const withSys3 = { ...conversation, lastSeq: 6 };
      mocks.chat.getConversations.mockResolvedValue({ conversations: [withSys3] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: withSys3, members });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: withSys3, members });
      mocks.chat.getMessages.mockResolvedValue({
        items: [
          textPreview('sys-1', 'system'),
          textPreview('msg-2'),
          textPreview('sys-3', 'system'),
        ],
        hasMore: false,
      });
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(2);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('loadLocal 旧快照不覆盖期间 refreshConversationDetail 拉到的新成员与新群信息', async () => {
    const conversation = groupConversation();
    const oldMembers = [groupMember('u1'), groupMember('u-owner', 'owner')];
    const freshMembers = [groupMember('u1'), groupMember('u-owner', 'owner'), groupMember('u2')];
    const freshConversation = { ...conversation, title: '远端新名' };
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members: oldMembers });
    const state = await readyState();
    try {
      const gate = deferred<{ items: MessageRecord[]; hasMore: boolean }>();
      mocks.chat.getMessages.mockImplementationOnce(() => gate.promise);
      const loading = state.loadLocal();
      await tick();
      mocks.chat.refreshConversation.mockResolvedValueOnce({
        conversation: freshConversation,
        members: freshMembers,
      });
      expect(await state.refreshConversationDetail('conv-g')).toBe(true);
      gate.resolve({ items: [], hasMore: false });
      await loading;

      expect(state.membersByConversation['conv-g']?.map((m) => m.userId)).toEqual([
        'u1',
        'u-owner',
        'u2',
      ]);
      expect(state.conversations[0]?.title).toBe('远端新名');
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('已删除会话的补拉 / 系统消息水位簿记会被清理', async () => {
    const conversation = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members });
    mocks.chat.refreshConversation.mockResolvedValue({ conversation, members });
    const state = await readyState();
    try {
      mocks.chat.refreshConversation.mockClear();
      const withSys1 = { ...conversation, lastSeq: 4 };
      mocks.chat.getConversations.mockResolvedValue({ conversations: [withSys1] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: withSys1, members });
      mocks.chat.refreshConversation.mockResolvedValue({
        conversation: withSys1,
        members,
      });
      mocks.chat.getMessages.mockResolvedValue({
        items: [textPreview('sys-1', 'system')],
        hasMore: false,
      });
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);

      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      await state.loadLocal();
      expect(state.membersByConversation['conv-g']).toBeUndefined();

      mocks.chat.getConversations.mockResolvedValue({ conversations: [withSys1] });
      await state.loadLocal();
      // 水位与扫描簿记已被清理，同一系统消息重新触发补拉。
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(2);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('未发生过详情刷新的会话被删除后也会清理扫描水位', async () => {
    const conversation = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members });
    const state = await readyState();
    try {
      mocks.chat.refreshConversation.mockClear();
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      await state.loadLocal();

      mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
      mocks.chat.getMessages.mockResolvedValue({
        items: [textPreview('sys-1', 'system')],
        hasMore: false,
      });
      await state.loadLocal();
      expect(mocks.chat.getMessages).toHaveBeenLastCalledWith({
        conversationId: 'conv-g',
        limit: 20,
      });
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });
});

describe('ConnectImState 可选能力探测（P3-8）', () => {
  it('旧 preload 缺阶段 C 方法时只禁用相关能力，整体仍可用；调用给出重启提示', async () => {
    const state = new ConnectImState();
    const original = {
      searchImUsers: mocks.chat.searchImUsers,
      getImUserProfile: mocks.chat.getImUserProfile,
      updateConversation: mocks.chat.updateConversation,
      addConversationMembers: mocks.chat.addConversationMembers,
      removeConversationMember: mocks.chat.removeConversationMember,
      updateConversationMemberRole: mocks.chat.updateConversationMemberRole,
      leaveConversation: mocks.chat.leaveConversation,
    };
    const chat = mocks.chat as Record<string, unknown>;
    try {
      for (const name of Object.keys(original)) delete chat[name];
      await state.init();
      expect(state.status).toBe('ready');
      expect(state.searchUsersAvailable).toBe(false);
      expect(state.userProfileAvailable).toBe(false);
      expect(state.groupManagementAvailable).toBe(false);
      await expect(state.searchUsers('张三')).rejects.toThrow(
        '当前应用版本不支持该操作，请完全退出并重新打开应用后重试',
      );
      await expect(state.updateGroupInfo('conv-g', { title: '群名' })).rejects.toThrow(
        '当前应用版本不支持该操作，请完全退出并重新打开应用后重试',
      );
      await expect(state.leaveGroup('conv-g')).rejects.toThrow(
        '当前应用版本不支持该操作，请完全退出并重新打开应用后重试',
      );
    } finally {
      Object.assign(chat, original);
      await cleanupState(state);
    }
  });
});

describe('ConnectImState.restart 并发边界', () => {
  it('两次 restart 重叠：旧代次不再重置状态或重新 init，新代次正常就绪', async () => {
    const state = new ConnectImState();
    await state.init();
    expect(state.status).toBe('ready');
    expect(mocks.chat.open).toHaveBeenCalledTimes(1);

    let resolveStop!: () => void;
    mocks.chat.realtimeStop.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveStop = resolve;
        }),
    );
    const first = state.restart();
    const second = state.restart();
    // 先让代次推进：第二次 restart 等第一次清理完成后才会 init，这里放行第一次的停实时。
    await tick();
    resolveStop();
    await Promise.all([first, second]);
    expect(state.status).toBe('ready');
    expect(state.account?.userId).toBe('u1');
    // 只有初始 init + 最后一代 restart 各 open 一次；第一次 restart 没有重新 init。
    expect(mocks.chat.open).toHaveBeenCalledTimes(2);

    mocks.accountApi.status.mockResolvedValue({ authenticated: false, user: null });
    await state.restart();
    expect(state.status).toBe('unauthenticated');
  });

  it('旧 init 的账号状态晚到时不覆盖新一代状态', async () => {
    const state = new ConnectImState();
    let resolveOldStatus!: (value: {
      authenticated: boolean;
      user: { userId: string; displayName: string } | null;
    }) => void;
    mocks.accountApi.status.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOldStatus = resolve;
        }),
    );
    const oldInit = state.init();
    await tick();
    expect(state.status).toBe('loading');

    mocks.accountApi.status.mockResolvedValue({
      authenticated: true,
      user: { userId: 'u_new', displayName: '新' },
    });
    await state.restart();
    expect(state.status).toBe('ready');
    expect(state.account?.userId).toBe('u_new');

    // 旧 init 的账号状态（旧用户）此时才返回：代次已过期，必须忽略。
    resolveOldStatus({ authenticated: true, user: { userId: 'u_old', displayName: '旧' } });
    await oldInit;
    expect(state.account?.userId).toBe('u_new');
    expect(state.status).toBe('ready');

    mocks.accountApi.status.mockResolvedValue({ authenticated: false, user: null });
    await state.restart();
    expect(state.status).toBe('unauthenticated');
  });
});
