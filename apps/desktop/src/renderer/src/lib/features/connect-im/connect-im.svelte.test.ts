import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
    getConversations: vi.fn(async () => ({ conversations: [] })),
    getMessages: vi.fn(async () => ({ items: [], hasMore: false })),
    getConversation: vi.fn(async () => ({ conversation: null, members: [] })),
    refreshConversation: vi.fn(async () => ({ conversation: null, members: [] })),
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
