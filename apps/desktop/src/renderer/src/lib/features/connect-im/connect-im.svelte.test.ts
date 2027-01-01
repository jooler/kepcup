import type {
  AttachmentRecord,
  ConversationRecord,
  MemberRecord,
  MessageRecord,
} from '@kepcup/chat-store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '$lib/i18n';
import { groupPermissions } from './connect-im-users';
import { buildConnectSidebarViews, connectUnreadCountFor } from '../sidebar/sidebar-connect';
import { sidebarHidden } from '../sidebar/sidebar-hidden.svelte';
import { connectEntryKey } from '../sidebar/sidebar-hidden';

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
    createConversation: vi.fn(
      async (_input: {
        type: string;
        targetUserId?: string;
        title?: string;
        memberUserIds?: string[];
      }): Promise<{ created: boolean; conversation: ConversationRecord }> => ({
        created: true,
        conversation: {
          conversationId: 'conv-created',
          type: 'group',
          title: '测试群',
          avatarUrl: null,
          ownerUserId: null,
          announcement: null,
          status: 'active',
          lastSeq: 0,
          lastMessageAt: null,
          lastMessageId: null,
          lastReadSeq: 0,
          unreadCount: 0,
          mutedUntil: null,
          syncedSeq: 0,
          createdAt: 0,
          updatedAt: 0,
        },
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
    updateSelfProfile: vi.fn(
      async (_input: {
        displayName?: string;
        avatarUrl?: string | null;
      }): Promise<{ updated: number }> => ({ updated: 1 }),
    ),
    pruneMessages: vi.fn(
      async (_input: {
        conversationId: string;
        maxSeq: number;
      }): Promise<{ removedMessages: number; removedAttachments: number }> => ({
        removedMessages: 0,
        removedAttachments: 0,
      }),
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
    sync: vi.fn(
      async (): Promise<
        | {
            appliedEvents: number;
            resynced: boolean;
            cursor: number;
            messages?: MessageRecord[];
            metadataChanged?: boolean;
          }
        | undefined
      > => undefined,
    ),
    markRead: vi.fn(async (input: { conversationId: string; seq: number }) => ({
      lastReadSeq: input.seq,
    })),
    flushPendingActions: vi.fn(
      async (): Promise<{
        done: number;
        dropped: number;
        retried: number;
        messages?: MessageRecord[];
      }> => ({ done: 0, dropped: 0, retried: 0 }),
    ),
    flushOutbox: vi.fn(
      async (): Promise<{
        sent: number;
        failed: number;
        retried: number;
        messages?: MessageRecord[];
      }> => ({ sent: 0, failed: 0, retried: 0 }),
    ),
    sendText: vi.fn(async (_input: unknown): Promise<{ message: MessageRecord }> => {
      throw new Error('sendText not stubbed');
    }),
    sendAttachment: vi.fn(
      async (_input: unknown): Promise<{ message: MessageRecord; attachment: unknown }> => {
        throw new Error('sendAttachment not stubbed');
      },
    ),
    retryMessage: vi.fn(async (_input: { localId: string }) => ({ ok: true })),
    queuePendingAction: vi.fn(async (_input: unknown) => ({ id: 'pending-action-1' })),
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
    searchImMessages: vi.fn(
      async (_input: {
        q: string;
        limit?: number;
        cursor?: string;
      }): Promise<{
        items: Array<{
          conversationId: string;
          conversationType: 'direct' | 'group' | 'official' | 'self';
          conversationTitle: string;
          messageId: string;
          seq: number;
          snippet: string;
          senderUserId: string | null;
          senderDisplayName: string | null;
          createdAt: string;
        }>;
        nextCursor: string | null;
      }> => ({ items: [], nextCursor: null }),
    ),
    getMessagesAround: vi.fn(
      async (_input: {
        conversationId: string;
        seq: number;
        limit?: number;
      }): Promise<{ items: MessageRecord[]; hasMore: boolean }> => ({
        items: [],
        hasMore: false,
      }),
    ),
    loadOlderMessages: vi.fn(
      async (_input: {
        conversationId: string;
        beforeSeq?: number;
        limit?: number;
      }): Promise<{ items: MessageRecord[]; hasMore: boolean }> => ({
        items: [],
        hasMore: false,
      }),
    ),
    getOrCreateSelfConversation: vi.fn(async (): Promise<{ conversation: ConversationRecord }> => ({
      conversation: selfConversation(),
    })),
    updateConversation: vi.fn(async () => ({ conversation: null, members: [] })),
    addConversationMembers: vi.fn(async () => ({ conversation: null, members: [] })),
    removeConversationMember: vi.fn(async () => ({ conversation: null, members: [] })),
    updateConversationMemberRole: vi.fn(async () => ({ conversation: null, members: [] })),
    leaveConversation: vi.fn(async () => ({ ok: true })),
  };
  type StatusResult = {
    authenticated: boolean;
    user: {
      userId: string;
      displayName: string;
      avatarUrl?: string | null;
      bio?: string | null;
      phoneMasked?: string | null;
    } | null;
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

// 官方审核通过通知触发的副作用（市场重拉 / 「我的插件」审核轮询）：mock 掉真实 store，只验接线。
const pluginNoticeMocks = vi.hoisted(() => ({
  loadMarket: vi.fn(async (_force?: boolean) => {}),
  searchMarket: vi.fn(async (_query: string) => {}),
  kick: vi.fn(),
  market: [] as Array<{ id: string }>,
}));

vi.mock('../plugins/plugins.svelte', () => ({
  plugins: {
    get market() {
      return pluginNoticeMocks.market;
    },
    loadMarket: pluginNoticeMocks.loadMarket,
    searchMarket: pluginNoticeMocks.searchMarket,
  },
}));

vi.mock('../extension-center/submission-review-poller', () => ({
  submissionReviewPoller: { kick: pluginNoticeMocks.kick },
}));

const { ConnectImState } = await import('./connect-im.svelte');

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** 纯 node 测试环境下的最小事件目标：用来实测 window / document 监听注册、派发与解绑。 */
class FakeEventTarget {
  listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, fn: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  count(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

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

function selfConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    conversationId: 'conv-self',
    type: 'self',
    title: '',
    avatarUrl: null,
    ownerUserId: 'u1',
    announcement: null,
    status: 'active',
    lastSeq: 0,
    lastMessageAt: null,
    lastMessageId: null,
    lastReadSeq: 0,
    unreadCount: 0,
    mutedUntil: null,
    syncedSeq: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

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
  it('searchUsers 去空白后调用 IPC，空查询不请求', async () => {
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

function groupMember(
  userId: string,
  role = 'member',
  status = 'active',
  joinedSeq: number | null = null,
): MemberRecord {
  return {
    conversationId: 'conv-g',
    userId,
    role,
    status,
    displayName: `成员-${userId}`,
    avatarUrl: null,
    lastReadSeq: 0,
    joinedAt: null,
    joinedSeq,
  };
}

function textPreview(localId: string, senderType = 'user', seq = 3): MessageRecord {
  return {
    localId,
    messageId: null,
    clientMessageId: null,
    conversationId: 'conv-g',
    seq,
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
        items: [textPreview('sys-1', 'system', 4)],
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
        items: [textPreview('sys-2', 'system', 5)],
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
        items: [textPreview('sys-1', 'system', 4)],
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
        items: [textPreview('sys-1', 'system', 4), textPreview('msg-2', 'user', 5)],
        hasMore: false,
      });
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
      expect(mocks.chat.getMessages).toHaveBeenLastCalledWith({
        conversationId: 'conv-g',
        afterSeq: 3,
        limit: 100,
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
          textPreview('sys-1', 'system', 4),
          textPreview('msg-2', 'user', 5),
          textPreview('sys-3', 'system', 6),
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
        items: [textPreview('sys-1', 'system', 4)],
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
      searchImMessages: mocks.chat.searchImMessages,
      getMessagesAround: mocks.chat.getMessagesAround,
      updateConversation: mocks.chat.updateConversation,
      addConversationMembers: mocks.chat.addConversationMembers,
      removeConversationMember: mocks.chat.removeConversationMember,
      updateConversationMemberRole: mocks.chat.updateConversationMemberRole,
      leaveConversation: mocks.chat.leaveConversation,
      getOrCreateSelfConversation: mocks.chat.getOrCreateSelfConversation,
    };
    const chat = mocks.chat as Record<string, unknown>;
    try {
      for (const name of Object.keys(original)) delete chat[name];
      await state.init();
      expect(state.status).toBe('ready');
      expect(state.searchUsersAvailable).toBe(false);
      expect(state.searchMessagesAvailable).toBe(false);
      expect(state.groupManagementAvailable).toBe(false);
      expect(state.selfConversationAvailable).toBe(false);
      await expect(state.searchUsers('张三')).rejects.toThrow(
        '当前应用版本不支持该操作，请完全退出并重新打开应用后重试',
      );
      await expect(state.searchMessages('你好')).rejects.toThrow(
        '当前应用版本不支持该操作，请完全退出并重新打开应用后重试',
      );
      await expect(state.jumpToMessage('conv-g', 'm-1', 1)).rejects.toThrow(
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

describe('ConnectImState 真人消息搜索与跳转定位', () => {
  const searchHit = {
    conversationId: 'conv-1',
    conversationType: 'group' as const,
    conversationTitle: '测试群',
    messageId: 'm-2',
    seq: 2,
    snippet: '…你好…',
    senderUserId: 'u2',
    senderDisplayName: '乙',
    createdAt: '2026-12-29T00:00:00.000Z',
  };

  it('searchMessages 空查询不请求；trim 后调用 IPC；限流错误映射为可读文案', async () => {
    const state = await readyState();
    try {
      expect(state.searchMessagesAvailable).toBe(true);
      expect(await state.searchMessages('   ')).toEqual({ items: [], nextCursor: null });
      expect(mocks.chat.searchImMessages).not.toHaveBeenCalled();
      mocks.chat.searchImMessages.mockResolvedValueOnce({
        items: [searchHit],
        nextCursor: 'c2',
      });
      expect(await state.searchMessages(' 你好 ', { limit: 5, cursor: 'c1' })).toEqual({
        items: [searchHit],
        nextCursor: 'c2',
      });
      expect(mocks.chat.searchImMessages).toHaveBeenCalledWith({
        q: '你好',
        limit: 5,
        cursor: 'c1',
      });
      mocks.chat.searchImMessages.mockRejectedValueOnce({
        code: 'IM_RATE_LIMITED',
        message: 'slow',
      });
      await expect(state.searchMessages('你好')).rejects.toThrow('操作过于频繁，请稍后再试');
    } finally {
      await cleanupState(state);
    }
  });

  it('jumpToMessage 加载包含 seq 的窗口、选中会话并短暂高亮；目标不存在返回 not-found', async () => {
    const state = await readyState();
    try {
      const conversation = selfConversation({
        conversationId: 'conv-1',
        type: 'group',
        title: '测试群',
        lastSeq: 5,
        lastReadSeq: 5,
      });
      state.conversations = [conversation];
      const messages = [
        { ...textPreview('l-1'), conversationId: 'conv-1', messageId: 'm-1', seq: 1, body: '一' },
        { ...textPreview('l-2'), conversationId: 'conv-1', messageId: 'm-2', seq: 2, body: '二' },
        { ...textPreview('l-3'), conversationId: 'conv-1', messageId: 'm-3', seq: 3, body: '三' },
      ];
      vi.useFakeTimers();
      try {
        mocks.chat.getMessagesAround.mockResolvedValueOnce({ items: messages, hasMore: true });
        await expect(state.jumpToMessage('conv-1', 'm-2', 2)).resolves.toBe('ok');
        expect(mocks.chat.getMessagesAround).toHaveBeenCalledWith({
          conversationId: 'conv-1',
          seq: 2,
          limit: 30,
        });
        expect(state.selectedConversationId).toBe('conv-1');
        expect(state.messages.map((message) => message.messageId)).toEqual(['m-1', 'm-2', 'm-3']);
        expect(state.highlightMessageId).toBe('m-2');
        expect(state.messagesHasMore).toBe(true);

        // 高亮 4s 后自动淡出。
        await vi.advanceTimersByTimeAsync(4_000);
        expect(state.highlightMessageId).toBeNull();
      } finally {
        vi.useRealTimers();
      }

      // 目标不在窗口内（已撤回 / 删除 / 入群前）：not-found 且不高亮。
      mocks.chat.getMessagesAround.mockResolvedValueOnce({
        items: messages.filter((message) => message.messageId !== 'm-2'),
        hasMore: false,
      });
      await expect(state.jumpToMessage('conv-1', 'm-2', 2)).resolves.toBe('not-found');
      expect(state.highlightMessageId).toBeNull();
    } finally {
      await cleanupState(state);
    }
  });

  it('jumpToMessage 非有限或非正 seq 直接返回 not-found，不置游离位也不请求窗口', async () => {
    const state = await readyState();
    try {
      const conversation = selfConversation({
        conversationId: 'conv-1',
        type: 'group',
        title: '测试群',
        lastSeq: 5,
        lastReadSeq: 5,
      });
      state.conversations = [conversation];
      mocks.chat.getMessagesAround.mockClear();
      await expect(state.jumpToMessage('conv-1', 'm-1', Number.NaN)).resolves.toBe('not-found');
      await expect(state.jumpToMessage('conv-1', 'm-1', Number.POSITIVE_INFINITY)).resolves.toBe(
        'not-found',
      );
      await expect(state.jumpToMessage('conv-1', 'm-1', 0)).resolves.toBe('not-found');
      await expect(state.jumpToMessage('conv-1', 'm-1', -5)).resolves.toBe('not-found');
      expect(mocks.chat.getMessagesAround).not.toHaveBeenCalled();
      expect(state.jumpWindowSeq).toBeNull();
      expect(state.messagesDetached).toBe(false);
    } finally {
      await cleanupState(state);
    }
  });

  it('jumpToMessage 会话不在本地时先拉详情并重整列表；被更新的跳转取代返回 stale', async () => {
    const state = await readyState();
    try {
      const conversation = selfConversation({
        conversationId: 'conv-new',
        type: 'group',
        title: '新群',
        lastSeq: 4,
        lastReadSeq: 4,
      });
      state.conversations = [];
      mocks.chat.refreshConversation.mockResolvedValueOnce({ conversation, members: [] });
      mocks.chat.getConversations.mockResolvedValueOnce({ conversations: [conversation] });
      const message = {
        ...textPreview('l-4'),
        conversationId: 'conv-new',
        messageId: 'm-4',
        seq: 4,
      };
      mocks.chat.getMessagesAround.mockResolvedValueOnce({ items: [message], hasMore: false });
      await expect(state.jumpToMessage('conv-new', 'm-4', 4)).resolves.toBe('ok');
      expect(mocks.chat.refreshConversation).toHaveBeenCalledWith({ conversationId: 'conv-new' });
      expect(state.conversations.map((item) => item.conversationId)).toContain('conv-new');
      expect(state.selectedConversationId).toBe('conv-new');

      // 并发跳转：先发的请求晚回来返回 stale，不覆盖新窗口。
      let resolveFirst!: (value: { items: MessageRecord[]; hasMore: boolean }) => void;
      mocks.chat.getMessagesAround
        .mockImplementationOnce(
          () =>
            new Promise<{ items: MessageRecord[]; hasMore: boolean }>((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockResolvedValueOnce({
          items: [{ ...message, localId: 'l-4b' }],
          hasMore: false,
        });
      const first = state.jumpToMessage('conv-new', 'm-2', 2);
      await tick();
      await expect(state.jumpToMessage('conv-new', 'm-4', 4)).resolves.toBe('ok');
      resolveFirst({ items: [message], hasMore: false });
      await expect(first).resolves.toBe('stale');
      expect(state.messages.map((item) => item.messageId)).toEqual(['m-4']);
    } finally {
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      await cleanupState(state);
    }
  });

  it('跳转游离窗口：sync 不覆盖窗口与高亮、加载更早向前补页、回到最新与切会话恢复常规', async () => {
    const state = await readyState();
    try {
      const conversation = selfConversation({
        conversationId: 'conv-1',
        type: 'group',
        title: '测试群',
        lastSeq: 500,
        lastReadSeq: 500,
      });
      state.conversations = [conversation];
      const msg = (seq: number): MessageRecord => ({
        ...textPreview(`l-${seq}`, 'user', seq),
        conversationId: 'conv-1',
        messageId: `m-${seq}`,
        seq,
        body: `消息${seq}`,
      });
      vi.useFakeTimers();
      try {
        mocks.chat.getMessagesAround.mockResolvedValueOnce({
          items: [msg(299), msg(300), msg(301)],
          hasMore: true,
        });
        await expect(state.jumpToMessage('conv-1', 'm-300', 300)).resolves.toBe('ok');
        expect(state.jumpWindowSeq).toBe(300);
        expect(state.messagesDetached).toBe(true);
        expect(state.messages.map((message) => message.seq)).toEqual([299, 300, 301]);
        expect(state.highlightMessageId).toBe('m-300');

        // 同步（轮询 / 实时提示共用 triggerSync）：不覆盖当前游离窗口与高亮。
        mocks.chat.getMessages.mockClear();
        await state.triggerSync();
        expect(state.messages.map((message) => message.seq)).toEqual([299, 300, 301]);
        expect(state.highlightMessageId).toBe('m-300');
        expect(state.jumpWindowSeq).toBe(300);
        expect(mocks.chat.getMessages).not.toHaveBeenCalled();

        // 游离态点「加载更早消息」：向前补页拼到窗口前，不回到最新。
        // mock 与真实 IPC 契约对齐：返回 seq < beforeSeq 的前一页（最多 limit 条），
        // hasMore 与 store 修复后的口径一致（该页之外仍有更早的可见消息，按页边界与
        // joinedSeq 下界判断，而不是简单拿全量历史比较）。
        const allMessages = Array.from({ length: 500 }, (_, index) => msg(index + 1));
        const loadOlderContract = (input: {
          conversationId: string;
          beforeSeq?: number;
          limit?: number;
        }): { items: MessageRecord[]; hasMore: boolean } => {
          const limit = input.limit ?? 50;
          const beforeSeq = input.beforeSeq ?? Number.POSITIVE_INFINITY;
          const older = allMessages
            .filter((message) => message.seq !== null && message.seq < beforeSeq)
            .sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
          const page = older.slice(Math.max(0, older.length - limit));
          const oldestSeq = page[0]?.seq ?? null;
          return {
            items: page,
            hasMore: page.length === limit && oldestSeq !== null && oldestSeq > 1,
          };
        };
        mocks.chat.loadOlderMessages.mockImplementationOnce(async (input) =>
          loadOlderContract(input),
        );
        mocks.chat.getMessages.mockClear();
        await state.loadOlderMessages();
        expect(mocks.chat.loadOlderMessages).toHaveBeenCalledWith({
          conversationId: 'conv-1',
          beforeSeq: 299,
          limit: 50,
        });
        expect(state.messages.map((message) => message.seq)).toEqual([
          ...Array.from({ length: 50 }, (_, index) => 249 + index),
          299,
          300,
          301,
        ]);
        expect(state.messagesHasMore).toBe(true);
        expect(mocks.chat.getMessages).not.toHaveBeenCalled();
        expect(state.highlightMessageId).toBe('m-300');

        // 连续补第二页：hasMore 仍为 true（按钮不能被本地缓存口径误判隐藏）。
        mocks.chat.loadOlderMessages.mockImplementationOnce(async (input) =>
          loadOlderContract(input),
        );
        await state.loadOlderMessages();
        expect(mocks.chat.loadOlderMessages).toHaveBeenLastCalledWith({
          conversationId: 'conv-1',
          beforeSeq: 249,
          limit: 50,
        });
        expect(state.messages.map((message) => message.seq)).toEqual(
          Array.from({ length: 103 }, (_, index) => 199 + index),
        );
        expect(state.messagesHasMore).toBe(true);

        // 「回到最新消息」：清位并加载最新。
        mocks.chat.getMessages.mockResolvedValueOnce({
          items: [msg(499), msg(500)],
          hasMore: false,
        });
        await state.returnToLatest();
        expect(state.jumpWindowSeq).toBeNull();
        expect(state.messagesDetached).toBe(false);
        expect(state.messages.map((message) => message.seq)).toEqual([499, 500]);
        expect(state.highlightMessageId).toBeNull();

        // 再次跳转进入游离态后切换会话：清位并恢复正常最新加载。
        const other = selfConversation({ conversationId: 'conv-2', type: 'self', lastSeq: 1 });
        state.conversations = [conversation, other];
        mocks.chat.getMessagesAround.mockResolvedValueOnce({
          items: [msg(299), msg(300), msg(301)],
          hasMore: true,
        });
        await expect(state.jumpToMessage('conv-1', 'm-300', 300)).resolves.toBe('ok');
        expect(state.messagesDetached).toBe(true);
        mocks.chat.getMessages.mockResolvedValueOnce({ items: [msg(1)], hasMore: false });
        await state.selectConversation('conv-2');
        expect(state.jumpWindowSeq).toBeNull();
        expect(state.selectedConversationId).toBe('conv-2');
        expect(state.messages.map((message) => message.seq)).toEqual([1]);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      mocks.chat.loadOlderMessages.mockResolvedValue({ items: [], hasMore: false });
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

describe('ConnectImState 系统消息增量扫描（阶段 C 复审 P3）', () => {
  function messageStore(conversation: ConversationRecord, members: MemberRecord[]) {
    const all: MessageRecord[] = [];
    const push = (...items: MessageRecord[]): void => {
      all.push(...items);
    };
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockImplementation(async () => ({ conversation, members }));
    mocks.chat.refreshConversation.mockImplementation(async () => ({ conversation, members }));
    mocks.chat.getMessages.mockImplementation(
      async (rawInput: unknown): Promise<{ items: MessageRecord[]; hasMore: boolean }> => {
        const input = rawInput as {
          conversationId: string;
          limit?: number;
          afterSeq?: number;
        };
        if (input.afterSeq !== undefined) {
          const eligible = all.filter(
            (item) => item.seq !== null && item.seq > (input.afterSeq as number),
          );
          const limit = input.limit ?? 50;
          return { items: eligible.slice(0, limit), hasMore: eligible.length > limit };
        }
        const limit = input.limit ?? 50;
        return { items: all.slice(-limit), hasMore: all.length > limit };
      },
    );
    return { all, push };
  }

  function restoreMocks(): void {
    mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
    mocks.chat.refreshConversation.mockResolvedValue({ conversation: null, members: [] });
    mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
  }

  it('新增超过 20 条消息时增量扫描仍能识别最近的系统消息并重拉详情', async () => {
    const base = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    const store = messageStore(base, members);
    const state = await readyState();
    try {
      mocks.chat.refreshConversation.mockClear();

      const messages: MessageRecord[] = [textPreview('sys-4', 'system', 4)];
      for (let seq = 5; seq <= 28; seq += 1) {
        messages.push(textPreview(`msg-${seq}`, 'user', seq));
      }
      store.push(...messages);
      const updated = { ...base, lastSeq: 28 };
      mocks.chat.getConversations.mockResolvedValue({ conversations: [updated] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: updated, members });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: updated, members });

      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
      expect(mocks.chat.getMessages).toHaveBeenCalledWith({
        conversationId: 'conv-g',
        afterSeq: 3,
        limit: 100,
      });
      // 水位推进到 28：后续无新消息不再扫描窗口。
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
      expect(mocks.chat.getMessages).toHaveBeenLastCalledWith({
        conversationId: 'conv-g',
        limit: 1,
      });
    } finally {
      restoreMocks();
      await cleanupState(state);
    }
  });

  it('水位之后的增量超过一页时分页扫完，不遗漏更早的系统消息', async () => {
    const base = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    const store = messageStore(base, members);
    const state = await readyState();
    try {
      mocks.chat.refreshConversation.mockClear();
      store.push(textPreview('sys-5', 'system', 5));
      for (let seq = 4; seq <= 133; seq += 1) {
        if (seq === 5) continue;
        store.push(textPreview(`msg-${seq}`, 'user', seq));
      }
      const updated = { ...base, lastSeq: 133 };
      mocks.chat.getConversations.mockResolvedValue({ conversations: [updated] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: updated, members });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: updated, members });

      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
      const scanCalls = mocks.chat.getMessages.mock.calls
        .map(([input]) => input as { afterSeq?: number })
        .filter((input) => input.afterSeq !== undefined);
      expect(scanCalls.map((input) => input.afterSeq)).toEqual([3, 103]);
    } finally {
      restoreMocks();
      await cleanupState(state);
    }
  });

  it('增量超过单次页数上限时保留部分水位，下次 loadLocal 续扫不跳过未扫段', async () => {
    const base = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    const store = messageStore(base, members);
    const state = await readyState();
    try {
      mocks.chat.refreshConversation.mockClear();
      for (let seq = 4; seq <= 1220; seq += 1) {
        store.push(
          seq === 1100
            ? textPreview('sys-1100', 'system', seq)
            : textPreview(`msg-${seq}`, 'user', seq),
        );
      }
      const updated = { ...base, lastSeq: 1220 };
      mocks.chat.getConversations.mockResolvedValue({ conversations: [updated] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: updated, members });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: updated, members });

      // 第一轮只扫 10 页（水位推进到 1003），系统消息在 1100 还没扫到。
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).not.toHaveBeenCalled();
      expect(mocks.chat.getMessages).toHaveBeenLastCalledWith({
        conversationId: 'conv-g',
        afterSeq: 903,
        limit: 100,
      });

      // 第二轮从部分水位 1003 继续，扫到系统消息并重拉详情。
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
      expect(mocks.chat.getMessages).toHaveBeenCalledWith({
        conversationId: 'conv-g',
        afterSeq: 1003,
        limit: 100,
      });

      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
    } finally {
      restoreMocks();
      await cleanupState(state);
    }
  });

  it('非活跃会话出现新系统消息时不推进水位，恢复 active 后无新消息也能补拉', async () => {
    const base = groupConversation();
    const members = [groupMember('u1'), groupMember('u-owner', 'owner')];
    const store = messageStore(base, members);
    const state = await readyState();
    try {
      mocks.chat.refreshConversation.mockClear();
      store.push(textPreview('sys-4', 'system', 4));
      const left = { ...base, status: 'left', lastSeq: 4 };
      mocks.chat.getConversations.mockResolvedValue({ conversations: [left] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: left, members });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: left, members });

      await state.loadLocal();
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).not.toHaveBeenCalled();

      const active = { ...base, lastSeq: 4 };
      mocks.chat.getConversations.mockResolvedValue({ conversations: [active] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: active, members });
      mocks.chat.refreshConversation.mockResolvedValue({ conversation: active, members });
      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);

      await state.loadLocal();
      expect(mocks.chat.refreshConversation).toHaveBeenCalledTimes(1);
    } finally {
      restoreMocks();
      await cleanupState(state);
    }
  });
});

describe('ConnectImState 代次校验与 restart / init 串行（阶段 D 复审 P3）', () => {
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

  it('restart 清理期间并发 init 等待完成：由 restart 统一重新 init，不卡在 idle', async () => {
    const state = await readyState();
    try {
      mocks.chat.open.mockClear();
      const stopGate = deferred<void>();
      mocks.chat.realtimeStop.mockImplementationOnce(() => stopGate.promise);
      const restarting = state.restart();
      await tick();
      const concurrentInit = state.init();
      stopGate.resolve();
      await Promise.all([restarting, concurrentInit]);
      expect(state.status).toBe('ready');
      expect(state.account?.userId).toBe('u1');
      expect(mocks.chat.open).toHaveBeenCalledTimes(1);
    } finally {
      await cleanupState(state);
    }
  });

  it('旧代次 chat.open 未落地时 restart 先等它完成再 logout，避免 open 晚到重新开库', async () => {
    const state = new ConnectImState();
    const openGate = deferred<void>();
    mocks.chat.open.mockImplementationOnce(() => openGate.promise);
    const initializing = state.init();
    await tick();
    expect(mocks.chat.open).toHaveBeenCalledTimes(1);
    expect(state.status).toBe('loading');

    const restarting = state.restart();
    await tick();
    expect(mocks.chat.realtimeStop).not.toHaveBeenCalled();
    expect(mocks.chat.logout).not.toHaveBeenCalled();

    openGate.resolve();
    await initializing;
    await restarting;
    expect(mocks.chat.logout).toHaveBeenCalledTimes(1);
    expect(mocks.chat.open).toHaveBeenCalledTimes(2);
    expect(state.status).toBe('ready');
    await cleanupState(state);
  });

  it('旧代次 chat.open 失败时 restart 仍能清理并重新 init', async () => {
    const state = new ConnectImState();
    const openGate = deferred<void>();
    mocks.chat.open.mockImplementationOnce(() => openGate.promise);
    const initializing = state.init();
    await tick();
    const restarting = state.restart();
    await tick();
    openGate.reject(new Error('open failed'));
    await initializing;
    await restarting;
    expect(mocks.chat.logout).toHaveBeenCalledTimes(1);
    expect(state.status).toBe('ready');
    await cleanupState(state);
  });

  it('旧代次的 loadCurrentMessages 结果不覆盖新代次的消息', async () => {
    const conversation = { ...groupConversation(), type: 'direct', status: 'active' };
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-g';
      const gate = deferred<{ items: MessageRecord[]; hasMore: boolean }>();
      mocks.chat.getMessages.mockImplementationOnce(() => gate.promise);
      const loading = state.loadCurrentMessages();
      await tick();

      mocks.accountApi.status.mockResolvedValue({
        authenticated: true,
        user: { userId: 'u2', displayName: '乙' },
      });
      mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
      await state.restart();
      state.selectedConversationId = 'conv-g';

      gate.resolve({ items: [textPreview('old-msg', 'user', 1)], hasMore: false });
      await loading;
      expect(state.messages).toEqual([]);
      expect(state.loadingMessages).toBe(false);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('旧代次的 markSelectedRead 结果不修改新代次的会话未读', async () => {
    const conversation = groupConversation({ lastReadSeq: 0, unreadCount: 3 });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members: [] });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-g';
      state.setViewActive(true);
      const gate = deferred<{ lastReadSeq: number }>();
      mocks.chat.markRead.mockImplementationOnce(() => gate.promise);
      const marking = state.markSelectedRead();
      await tick();

      mocks.accountApi.status.mockResolvedValue({
        authenticated: true,
        user: { userId: 'u2', displayName: '乙' },
      });
      mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
      await state.restart();

      gate.resolve({ lastReadSeq: 3 });
      await marking;
      expect(state.conversations[0]?.lastReadSeq).toBe(0);
      expect(state.conversations[0]?.unreadCount).toBe(3);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.markRead.mockClear();
      await cleanupState(state);
    }
  });

  it('不在查看（离开 Connect 页 / 未挂载）时同步不标已读，未读计数保留；正在查看时清零', async () => {
    const conversation = groupConversation({ lastReadSeq: 1, lastSeq: 3, unreadCount: 2 });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members: [] });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-g';
      mocks.chat.markRead.mockClear();
      await state.triggerSync();
      expect(mocks.chat.markRead).not.toHaveBeenCalled();
      expect(state.conversations[0]?.unreadCount).toBe(2);
      expect(state.isViewingConversation('conv-g')).toBe(false);

      state.setViewActive(true);
      expect(state.isViewingConversation('conv-g')).toBe(true);
      await state.triggerSync();
      expect(mocks.chat.markRead).toHaveBeenCalledWith({ conversationId: 'conv-g', seq: 3 });
      expect(state.conversations[0]?.unreadCount).toBe(0);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.markRead.mockClear();
      await cleanupState(state);
    }
  });

  it('未打开的会话收到消息不标已读且未读累积；打开该会话才标已读清零；查看中的其它会话不受影响', async () => {
    const convA = groupConversation({
      conversationId: 'conv-a',
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
    });
    const convB = groupConversation({
      conversationId: 'conv-b',
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
    });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [convA, convB] });
    mocks.chat.getConversation.mockImplementation(async (input) => {
      const id = (input as { conversationId: string }).conversationId;
      return { conversation: id === 'conv-b' ? convB : convA, members: [] };
    });
    const incoming = (seq: number): MessageRecord => ({
      localId: `l-in-${seq}`,
      messageId: `m-in-${seq}`,
      clientMessageId: null,
      conversationId: 'conv-b',
      seq,
      senderType: 'user',
      senderUserId: 'u-peer',
      senderOfficialAccountId: null,
      messageType: 'text',
      body: `新消息 ${seq}`,
      payloadJson: null,
      durationMs: null,
      replyToId: null,
      attachmentId: null,
      status: 'sent',
      errorCode: null,
      createdAtClient: 10_000 + seq,
      createdAtServer: 10_000 + seq,
      recalledAt: null,
      deletedAt: null,
      updatedAt: 10_000 + seq,
    });
    const state = await readyState();
    try {
      // 应用不在 Connect 页（viewActive=false）：收到别的会话消息不标已读，未读显示在左栏。
      state.selectedConversationId = 'conv-a';
      mocks.chat.markRead.mockClear();
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 12,
        messages: [incoming(2)],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(mocks.chat.markRead).not.toHaveBeenCalled();
      expect(state.viewingConversationId).toBeNull();
      expect(
        state.conversations.find((item) => item.conversationId === 'conv-b')?.unreadCount,
      ).toBe(1);

      // 回到 Connect 页正在看 A：B 的新消息照常累积未读，A 不被误标。
      state.setViewActive(true);
      expect(state.viewingConversationId).toBe('conv-a');
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 13,
        messages: [incoming(3)],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(mocks.chat.markRead).not.toHaveBeenCalled();
      const bUnread = state.conversations.find((item) => item.conversationId === 'conv-b');
      expect(bUnread?.unreadCount).toBe(2);
      expect(
        connectUnreadCountFor(
          { conversationId: 'conv-b', unreadCount: bUnread?.unreadCount ?? 0 },
          state.viewingConversationId,
        ),
      ).toBe(2);

      // 切到 B（真正打开）：标已读并清零未读。
      mocks.chat.markRead.mockClear();
      await state.selectConversation('conv-b');
      expect(mocks.chat.markRead).toHaveBeenCalledWith({
        conversationId: 'conv-b',
        seq: 3,
      });
      expect(
        state.conversations.find((item) => item.conversationId === 'conv-b')?.unreadCount,
      ).toBe(0);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.markRead.mockClear();
      await cleanupState(state);
    }
  });

  it('窗口失焦 / 文档隐藏时收到消息不标已读，未读累积；回到前台后才标已读清零', async () => {
    const conversation = groupConversation({ lastReadSeq: 1, lastSeq: 2, unreadCount: 1 });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members: [] });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-g';
      state.setViewActive(true);
      state.windowFocused = false;
      mocks.chat.markRead.mockClear();
      await state.triggerSync();
      expect(state.isViewingConversation('conv-g')).toBe(false);
      expect(state.viewingConversationId).toBeNull();
      expect(mocks.chat.markRead).not.toHaveBeenCalled();
      expect(state.conversations[0]?.unreadCount).toBe(1);

      // 失焦期间收到新消息：不标已读，未读继续累积。
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 14,
        messages: [
          {
            localId: 'l-bg',
            messageId: 'm-bg',
            clientMessageId: null,
            conversationId: 'conv-g',
            seq: 3,
            senderType: 'user',
            senderUserId: 'u-peer',
            senderOfficialAccountId: null,
            messageType: 'text',
            body: '后台消息',
            payloadJson: null,
            durationMs: null,
            replyToId: null,
            attachmentId: null,
            status: 'sent',
            errorCode: null,
            createdAtClient: 11_000,
            createdAtServer: 11_000,
            recalledAt: null,
            deletedAt: null,
            updatedAt: 11_000,
          },
        ],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(mocks.chat.markRead).not.toHaveBeenCalled();
      expect(state.conversations[0]?.unreadCount).toBe(2);

      // 文档隐藏时同样不算在查看。
      state.windowFocused = true;
      state.documentVisible = false;
      expect(state.isViewingConversation('conv-g')).toBe(false);
      expect(state.viewingConversationId).toBeNull();
      await state.markSelectedRead();
      expect(mocks.chat.markRead).not.toHaveBeenCalled();

      // 回到前台（可见 + 聚焦）后当前会话标已读并清零。
      state.documentVisible = true;
      expect(state.isViewingConversation('conv-g')).toBe(true);
      await state.markSelectedRead();
      expect(mocks.chat.markRead).toHaveBeenCalledWith({
        conversationId: 'conv-g',
        seq: 3,
      });
      expect(state.viewingConversationId).toBe('conv-g');
      expect(state.conversations[0]?.unreadCount).toBe(0);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.markRead.mockClear();
      await cleanupState(state);
    }
  });

  it('未读事件链：监听注册 / blur 失焦 / focus 回前台标已读 / visibilitychange 隐藏与恢复 / restart 成对解绑', async () => {
    const fakeWindow = new FakeEventTarget();
    const fakeDocument: FakeEventTarget & {
      visibilityState: 'visible' | 'hidden';
      hasFocus: () => boolean;
    } = Object.assign(new FakeEventTarget(), {
      visibilityState: 'visible' as 'visible' | 'hidden',
      hasFocus: (): boolean => true,
    });
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', fakeDocument);
    const conversation = groupConversation({ lastReadSeq: 1, lastSeq: 2, unreadCount: 1 });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members: [] });
    // 增量 sync：focus 里触发的 resume 只做最小合并，不整表重读覆盖测试中的本地会话。
    mocks.chat.sync.mockResolvedValue({
      appliedEvents: 0,
      resynced: false,
      cursor: 0,
      messages: [],
      metadataChanged: false,
    });
    const state = await readyState();
    try {
      // 注册时按 document.hasFocus() 初始化聚焦态，window / document 监听成对挂上。
      expect(state.windowFocused).toBe(true);
      expect(state.documentVisible).toBe(true);
      expect(fakeWindow.count('focus')).toBe(1);
      expect(fakeWindow.count('blur')).toBe(1);
      expect(fakeWindow.count('online')).toBe(1);
      expect(fakeWindow.count('offline')).toBe(1);
      expect(fakeDocument.count('visibilitychange')).toBe(1);

      state.selectedConversationId = 'conv-g';
      state.setViewActive(true);
      expect(state.viewingConversationId).toBe('conv-g');

      // blur 失焦：状态字段立即更新，不再算正在查看，也不上报已读。
      mocks.chat.markRead.mockClear();
      fakeWindow.dispatch('blur');
      expect(state.windowFocused).toBe(false);
      expect(state.isViewingConversation('conv-g')).toBe(false);
      expect(state.viewingConversationId).toBeNull();
      await state.markSelectedRead();
      expect(mocks.chat.markRead).not.toHaveBeenCalled();

      // focus 回前台：恢复聚焦并立即标已读（事件回调异步触发）。
      fakeDocument.hasFocus = () => true;
      fakeWindow.dispatch('focus');
      expect(state.windowFocused).toBe(true);
      expect(state.isViewingConversation('conv-g')).toBe(true);
      await vi.waitFor(() => {
        expect(mocks.chat.markRead).toHaveBeenCalledWith({ conversationId: 'conv-g', seq: 2 });
      });

      // 文档隐藏（visibilitychange）：失焦定位不再算查看；可见后回到前台并重新标已读。
      mocks.chat.markRead.mockClear();
      state.conversations = state.conversations.map((item) =>
        item.conversationId === 'conv-g'
          ? { ...item, lastSeq: item.lastSeq + 1, unreadCount: item.unreadCount + 1 }
          : item,
      );
      fakeDocument.visibilityState = 'hidden';
      fakeDocument.hasFocus = () => false;
      fakeDocument.dispatch('visibilitychange');
      expect(state.documentVisible).toBe(false);
      expect(state.windowFocused).toBe(false);
      expect(state.viewingConversationId).toBeNull();
      expect(mocks.chat.markRead).not.toHaveBeenCalled();

      fakeDocument.visibilityState = 'visible';
      fakeDocument.hasFocus = () => true;
      fakeDocument.dispatch('visibilitychange');
      expect(state.documentVisible).toBe(true);
      expect(state.windowFocused).toBe(true);
      await vi.waitFor(() => {
        expect(mocks.chat.markRead).toHaveBeenCalledWith({ conversationId: 'conv-g', seq: 3 });
      });

      // restart（卸载 / 切账号）：window / document 监听成对解绑，无残留。
      await cleanupState(state);
      expect(fakeWindow.count('focus')).toBe(0);
      expect(fakeWindow.count('blur')).toBe(0);
      expect(fakeWindow.count('online')).toBe(0);
      expect(fakeWindow.count('offline')).toBe(0);
      expect(fakeDocument.count('visibilitychange')).toBe(0);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.sync.mockResolvedValue(undefined);
      mocks.chat.markRead.mockClear();
      vi.unstubAllGlobals();
      await cleanupState(state);
    }
  });

  it('旧代次的 flushPendingActions 完成后不再重载新代次数据', async () => {
    const state = await readyState();
    try {
      const gate = deferred<{ done: number; dropped: number; retried: number }>();
      mocks.chat.flushPendingActions.mockImplementationOnce(() => gate.promise);
      const flushing = state.flushPendingActions();
      await tick();

      mocks.accountApi.status.mockResolvedValue({
        authenticated: true,
        user: { userId: 'u2', displayName: '乙' },
      });
      await state.restart();
      mocks.chat.getConversations.mockClear();

      gate.resolve({ done: 1, dropped: 0, retried: 0 });
      await flushing;
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();
    } finally {
      await cleanupState(state);
    }
  });
});

describe('ConnectImState 自我会话', () => {
  it('openSelfConversation 幂等获取自我会话并写回列表、选中会话', async () => {
    const self = selfConversation();
    mocks.chat.getConversations.mockResolvedValue({ conversations: [self] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: self, members: [] });
    const state = await readyState();
    try {
      expect(state.selfConversationAvailable).toBe(true);
      const id = await state.openSelfConversation();
      expect(id).toBe('conv-self');
      expect(mocks.chat.getOrCreateSelfConversation).toHaveBeenCalledTimes(1);
      expect(mocks.chat.refreshConversation).toHaveBeenCalledWith({ conversationId: 'conv-self' });
      expect(state.selectedConversationId).toBe('conv-self');
      expect(state.conversations.map((item) => item.conversationId)).toContain('conv-self');
      // 已存在时再次打开复用同一会话，不重复创建。
      await state.openSelfConversation();
      expect(mocks.chat.getOrCreateSelfConversation).toHaveBeenCalledTimes(2);
      expect(state.selectedConversationId).toBe('conv-self');
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('旧 preload 缺自我会话方法时提示重启', async () => {
    const original = mocks.chat.getOrCreateSelfConversation;
    (mocks.chat as unknown as Record<string, unknown>).getOrCreateSelfConversation = undefined;
    const state = new ConnectImState();
    try {
      mocks.accountApi.status.mockResolvedValue({
        authenticated: true,
        user: { userId: 'u1', displayName: '甲' },
      });
      await state.init();
      expect(state.status).toBe('ready');
      expect(state.selfConversationAvailable).toBe(false);
      await expect(state.openSelfConversation()).rejects.toThrow('重新打开应用');
    } finally {
      (mocks.chat as unknown as Record<string, unknown>).getOrCreateSelfConversation = original;
      await cleanupState(state);
    }
  });
});

describe('ConnectImState 建群与入群历史过滤', () => {
  it('createGroup 以对端 + 所选真人建新群并选中，原 1:1 会话保留、新群无历史', async () => {
    const direct = {
      ...groupConversation({ lastSeq: 5 }),
      conversationId: 'conv-d',
      type: 'direct',
      title: '',
      ownerUserId: null,
    };
    const created = groupConversation({ conversationId: 'conv-new', title: '乙、丙', lastSeq: 0 });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [direct, created] });
    mocks.chat.getConversation.mockImplementation(async (input) =>
      (input as { conversationId: string }).conversationId === 'conv-new'
        ? { conversation: created, members: [] }
        : { conversation: direct, members: [] },
    );
    mocks.chat.createConversation.mockResolvedValue({ created: true, conversation: created });
    mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
    const state = await readyState();
    try {
      const newId = await state.createGroup('乙、丙', ['u2', 'u3']);
      expect(newId).toBe('conv-new');
      expect(mocks.chat.createConversation).toHaveBeenCalledWith({
        type: 'group',
        title: '乙、丙',
        memberUserIds: ['u2', 'u3'],
      });
      expect(state.selectedConversationId).toBe('conv-new');
      expect(state.conversations.map((item) => item.conversationId).sort()).toEqual([
        'conv-d',
        'conv-new',
      ]);
      expect(state.messages).toEqual([]);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('loadCurrentMessages 按当前成员 joinedSeq 过滤入群前历史', async () => {
    const conv = groupConversation({ lastSeq: 5 });
    const members = [groupMember('u1', 'member', 'active', 3), groupMember('u-owner', 'owner')];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: conv, members });
    mocks.chat.getMessages.mockResolvedValue({
      items: [
        textPreview('m1', 'user', 1),
        textPreview('m2', 'user', 3),
        textPreview('m3', 'user', 4),
        textPreview('m4', 'user', 5),
      ],
      hasMore: true,
    });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-g';
      await state.loadCurrentMessages();
      expect(state.messages.map((item) => item.localId)).toEqual(['m3', 'm4']);
      // 最早可见 seq=4 = joinedSeq+1：已无更早可见消息，不再显示加载更早入口。
      expect(state.messagesHasMore).toBe(false);

      // 更早的可见消息仍存在时（minSeq > joinedSeq+1）允许继续加载。
      mocks.chat.getMessages.mockResolvedValueOnce({
        items: [textPreview('m5', 'user', 5), textPreview('m6', 'user', 6)],
        hasMore: true,
      });
      await state.loadCurrentMessages();
      expect(state.messages.map((item) => item.localId)).toEqual(['m5', 'm6']);
      expect(state.messagesHasMore).toBe(true);
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });
});

describe('ConnectImState 入群隔离清理与刷新重载（I-1 / I-2）', () => {
  function deferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
  } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function resetChatMocks(): void {
    mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
    mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
    mocks.chat.refreshConversation.mockResolvedValue({ conversation: null, members: [] });
    mocks.chat.pruneMessages.mockResolvedValue({ removedMessages: 0, removedAttachments: 0 });
  }

  it('refreshConversationDetail 成员集合与本人 joinedSeq 未变时不重载；成员变化时按已加载条数重载', async () => {
    const conversation = groupConversation({ lastSeq: 80 });
    const members = [
      groupMember('u1', 'member', 'active', 0),
      groupMember('u-owner', 'owner', 'active', 0),
    ];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-g';
      const loaded = Array.from({ length: 80 }, (_, index) =>
        textPreview(`m-${index + 1}`, 'user', index + 1),
      );
      mocks.chat.getMessages.mockResolvedValueOnce({ items: loaded, hasMore: true });
      await state.loadCurrentMessages(120);
      expect(state.messages).toHaveLength(80);

      mocks.chat.getMessages.mockClear();
      mocks.chat.pruneMessages.mockClear();
      mocks.chat.refreshConversation.mockResolvedValueOnce({ conversation, members });
      expect(await state.refreshConversationDetail('conv-g')).toBe(true);
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
      expect(state.messages).toHaveLength(80);
      expect(mocks.chat.pruneMessages).not.toHaveBeenCalled();

      const withThird = [...members, groupMember('u3', 'member', 'active', 0)];
      mocks.chat.getMessages.mockResolvedValueOnce({ items: loaded, hasMore: true });
      mocks.chat.refreshConversation.mockResolvedValueOnce({ conversation, members: withThird });
      expect(await state.refreshConversationDetail('conv-g')).toBe(true);
      expect(mocks.chat.getMessages).toHaveBeenCalledWith({ conversationId: 'conv-g', limit: 80 });
      expect(state.messages).toHaveLength(80);
      expect(mocks.chat.pruneMessages).not.toHaveBeenCalled();
    } finally {
      resetChatMocks();
      await cleanupState(state);
    }
  });

  it('refreshConversationDetail 本人 joinedSeq 增大时剪裁旧缓存并重载可见消息', async () => {
    const conversation = groupConversation({ lastSeq: 6 });
    const owner = groupMember('u-owner', 'owner', 'active', 0);
    const oldMembers = [groupMember('u1', 'member', 'active', 0), owner];
    const newMembers = [groupMember('u1', 'member', 'active', 4), owner];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members: oldMembers });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-g';
      const before = [1, 2, 3, 4, 5, 6].map((seq) => textPreview(`m-${seq}`, 'user', seq));
      mocks.chat.getMessages.mockResolvedValueOnce({ items: before, hasMore: false });
      await state.loadCurrentMessages();
      expect(state.messages.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5, 6]);

      mocks.chat.getMessages.mockClear();
      mocks.chat.pruneMessages.mockClear();
      mocks.chat.pruneMessages.mockResolvedValueOnce({ removedMessages: 4, removedAttachments: 1 });
      const after = [5, 6].map((seq) => textPreview(`m-${seq}`, 'user', seq));
      mocks.chat.getMessages.mockResolvedValueOnce({ items: after, hasMore: false });
      mocks.chat.refreshConversation.mockResolvedValueOnce({ conversation, members: newMembers });
      await state.refreshConversationDetail('conv-g');

      expect(mocks.chat.pruneMessages).toHaveBeenCalledWith({
        conversationId: 'conv-g',
        maxSeq: 4,
      });
      expect(mocks.chat.getMessages).toHaveBeenCalledWith({ conversationId: 'conv-g', limit: 60 });
      expect(state.messages.map((item) => item.seq)).toEqual([5, 6]);
    } finally {
      resetChatMocks();
      await cleanupState(state);
    }
  });

  it('loadLocal 检测到本人 joinedSeq 增大时剪裁旧缓存、重取预览并重载选中会话', async () => {
    let joinedSeqNow = 0;
    let all = [1, 2, 3, 4, 5, 6].map((seq) => textPreview(`m-${seq}`, 'user', seq));
    const conversationV1 = groupConversation({ lastSeq: 6 });
    const conversationV2 = groupConversation({ lastSeq: 7 });
    const owner = groupMember('u-owner', 'owner', 'active', 0);
    const oldMembers = [groupMember('u1', 'member', 'active', 0), owner];
    const newMembers = [groupMember('u1', 'member', 'active', 4), owner];
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversationV1] });
    mocks.chat.getConversation.mockImplementation(async () => ({
      conversation: joinedSeqNow > 0 ? conversationV2 : conversationV1,
      members: joinedSeqNow > 0 ? newMembers : oldMembers,
    }));
    mocks.chat.getMessages.mockImplementation(async (raw: unknown) => {
      const input = raw as { conversationId: string; limit?: number; afterSeq?: number };
      const limit = input.limit ?? 50;
      const visible = all.filter((item) => (item.seq ?? 0) > joinedSeqNow);
      if (input.afterSeq !== undefined) {
        const rest = visible.filter((item) => (item.seq ?? 0) > input.afterSeq!);
        return { items: rest.slice(0, limit), hasMore: false };
      }
      return { items: visible.slice(-limit), hasMore: visible.length > limit };
    });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-g';
      await state.loadCurrentMessages();
      expect(state.messages.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5, 6]);

      mocks.chat.pruneMessages.mockClear();
      all = [...all, textPreview('sys-7', 'system', 7)];
      joinedSeqNow = 4;
      mocks.chat.getConversations.mockResolvedValue({ conversations: [conversationV2] });
      mocks.chat.refreshConversation.mockResolvedValueOnce({
        conversation: conversationV2,
        members: newMembers,
      });
      await state.loadLocal();

      expect(mocks.chat.pruneMessages).toHaveBeenCalledWith({
        conversationId: 'conv-g',
        maxSeq: 4,
      });
      expect(
        state.membersByConversation['conv-g']?.find((item) => item.userId === 'u1')?.joinedSeq,
      ).toBe(4);
      expect(state.messages.map((item) => item.seq)).toEqual([5, 6, 7]);
      expect(state.previews['conv-g']?.seq).toBe(7);

      // 再次 loadLocal 时 joinedSeq 未再增大：不重复裁剪。
      mocks.chat.pruneMessages.mockClear();
      await state.loadLocal();
      expect(mocks.chat.pruneMessages).not.toHaveBeenCalled();
    } finally {
      resetChatMocks();
      await cleanupState(state);
    }
  });

  it('loadCurrentMessages 并发时只写回最新一次请求的结果', async () => {
    const conversation = groupConversation({ lastSeq: 3 });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members: [] });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-g';
      const firstGate = deferred<{ items: MessageRecord[]; hasMore: boolean }>();
      const secondGate = deferred<{ items: MessageRecord[]; hasMore: boolean }>();
      mocks.chat.getMessages.mockImplementationOnce(() => firstGate.promise);
      mocks.chat.getMessages.mockImplementationOnce(() => secondGate.promise);
      const first = state.loadCurrentMessages();
      await tick();
      const second = state.loadCurrentMessages();
      await tick();
      secondGate.resolve({ items: [textPreview('new-1', 'user', 3)], hasMore: false });
      await second;
      expect(state.messages.map((item) => item.localId)).toEqual(['new-1']);
      expect(state.loadingMessages).toBe(false);

      firstGate.resolve({ items: [textPreview('old-1', 'user', 2)], hasMore: true });
      await first;
      expect(state.messages.map((item) => item.localId)).toEqual(['new-1']);
      expect(state.loadingMessages).toBe(false);
    } finally {
      resetChatMocks();
      await cleanupState(state);
    }
  });
});

describe('ConnectImState 账号资料更新同步', () => {
  function selfMember(
    conversationId: string,
    displayName: string,
    avatarUrl: string | null,
  ): MemberRecord {
    return {
      conversationId,
      userId: 'u1',
      role: 'owner',
      status: 'active',
      displayName,
      avatarUrl,
      lastReadSeq: 0,
      joinedAt: null,
      joinedSeq: 0,
    };
  }

  it('applyAccountProfile 立即更新账号、成员快照、左栏自我条目并回写本地库', async () => {
    const selfConversationRecord = selfConversation();
    const group = groupConversation();
    const oldSelf = selfMember('conv-self', '旧名字', 'https://cdn/old.png');
    const oldGroupSelf = selfMember('conv-g', '旧名字', 'https://cdn/old.png');
    const other = groupMember('u2');
    mocks.chat.getConversations.mockResolvedValue({
      conversations: [selfConversationRecord, group],
    });
    mocks.chat.getConversation.mockImplementation(async (input: unknown) => {
      const conversationId = (input as { conversationId?: unknown }).conversationId;
      return conversationId === 'conv-self'
        ? { conversation: selfConversationRecord, members: [oldSelf] }
        : { conversation: group, members: [oldGroupSelf, other] };
    });
    const state = await readyState();
    try {
      mocks.chat.updateSelfProfile.mockClear();
      const revisionBefore = state.profileRevision;
      const updated = {
        userId: 'u1',
        displayName: '改后名字',
        avatarUrl: 'https://cdn/new.png',
        bio: '新简介',
        phoneMasked: null,
      };
      state.applyAccountProfile(updated);

      expect(state.account?.displayName).toBe('改后名字');
      expect(state.account?.avatarUrl).toBe('https://cdn/new.png');
      expect(state.profileRevision).toBe(revisionBefore + 1);
      expect(mocks.chat.updateSelfProfile).toHaveBeenCalledWith({
        displayName: '改后名字',
        avatarUrl: 'https://cdn/new.png',
      });
      expect(state.membersByConversation['conv-self']?.[0]).toMatchObject({
        userId: 'u1',
        displayName: '改后名字',
        avatarUrl: 'https://cdn/new.png',
      });
      const groupSelf = state.membersByConversation['conv-g']?.find((m) => m.userId === 'u1');
      expect(groupSelf).toMatchObject({
        displayName: '改后名字',
        avatarUrl: 'https://cdn/new.png',
      });
      // 其他成员不受影响。
      expect(state.membersByConversation['conv-g']?.find((m) => m.userId === 'u2')).toEqual(other);

      // 左栏自我会话条目（标题与头像）随新资料刷新。
      const views = buildConnectSidebarViews(
        { sections: [], connectItems: [] } as unknown as Parameters<
          typeof buildConnectSidebarViews
        >[0],
        state.conversations,
        state.previews,
        state.membersByConversation,
        state.selfUserId,
        state.account?.displayName ?? null,
        state.account?.avatarUrl ?? null,
      );
      const selfView = views.find((view) => view.conversationId === 'conv-self');
      expect(selfView?.title).toBe('改后名字');
      expect(selfView?.avatarUrl).toBe('https://cdn/new.png');
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockReset();
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('init 用 /me 资料校准旧本地成员快照（重启 / 换终端后丢弃旧昵称头像）', async () => {
    const stale = selfMember('conv-self', '旧名字', 'https://cdn/old.png');
    const conv = selfConversation();
    mocks.accountApi.status.mockResolvedValue({
      authenticated: true,
      user: {
        userId: 'u1',
        displayName: '新名字',
        avatarUrl: 'https://cdn/new.png',
        bio: null,
        phoneMasked: null,
      },
    });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: conv, members: [stale] });
    const state = new ConnectImState();
    try {
      await state.init();
      expect(state.status).toBe('ready');
      expect(mocks.chat.updateSelfProfile).toHaveBeenCalledWith({
        displayName: '新名字',
        avatarUrl: 'https://cdn/new.png',
      });
      expect(state.membersByConversation['conv-self']?.[0]).toMatchObject({
        displayName: '新名字',
        avatarUrl: 'https://cdn/new.png',
      });
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockReset();
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('applyAccountProfile 忽略不同账号的资料；昵称头像未变时不重复刷新', async () => {
    mocks.accountApi.status.mockResolvedValue({
      authenticated: true,
      user: {
        userId: 'u1',
        displayName: '甲',
        avatarUrl: 'https://cdn/a.png',
        bio: null,
        phoneMasked: null,
      },
    });
    const state = new ConnectImState();
    try {
      await state.init();
      mocks.chat.updateSelfProfile.mockClear();
      const revision = state.profileRevision;
      // 不同账号的过期响应不覆盖当前账号。
      state.applyAccountProfile({
        userId: 'u-other',
        displayName: '别人',
        avatarUrl: null,
        bio: null,
        phoneMasked: null,
      });
      expect(state.account?.userId).toBe('u1');
      expect(state.account?.displayName).toBe('甲');
      expect(state.profileRevision).toBe(revision);
      expect(mocks.chat.updateSelfProfile).not.toHaveBeenCalled();

      // 只改简介（昵称 / 头像未变）不触发成员快照刷新与本地回写。
      state.applyAccountProfile({
        userId: 'u1',
        displayName: '甲',
        avatarUrl: 'https://cdn/a.png',
        bio: '只改简介',
        phoneMasked: null,
      });
      expect(state.account?.bio).toBe('只改简介');
      expect(state.profileRevision).toBe(revision);
      expect(mocks.chat.updateSelfProfile).not.toHaveBeenCalled();
    } finally {
      await cleanupState(state);
    }
  });
});

describe('ConnectImState 发送乐观更新与增量合并', () => {
  function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function directConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
    return selfConversation({
      conversationId: 'conv-1',
      type: 'direct',
      lastSeq: 2,
      lastReadSeq: 2,
      lastMessageId: 'm-1',
      lastMessageAt: 1000,
      updatedAt: 1000,
      syncedSeq: 2,
      ...overrides,
    });
  }

  function chatMessage(overrides: Partial<MessageRecord> = {}): MessageRecord {
    return {
      localId: 'l-1',
      messageId: 'm-1',
      clientMessageId: 'c-1',
      conversationId: 'conv-1',
      seq: 2,
      senderType: 'user',
      senderUserId: 'u2',
      senderOfficialAccountId: null,
      messageType: 'text',
      body: '旧消息',
      payloadJson: null,
      durationMs: null,
      replyToId: null,
      attachmentId: null,
      status: 'sent',
      errorCode: null,
      createdAtClient: 1000,
      createdAtServer: 1000,
      recalledAt: null,
      deletedAt: null,
      updatedAt: 1000,
      attachment: null,
      ...overrides,
    };
  }

  function resetChatMocks(): void {
    mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
    mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
    mocks.chat.sync.mockResolvedValue(undefined);
    mocks.chat.flushOutbox.mockResolvedValue({ sent: 0, failed: 0, retried: 0 });
    mocks.chat.flushPendingActions.mockResolvedValue({ done: 0, dropped: 0, retried: 0 });
    mocks.chat.sendText.mockReset();
    mocks.chat.sendText.mockRejectedValue(new Error('sendText not stubbed'));
    mocks.chat.sendAttachment.mockReset();
    mocks.chat.sendAttachment.mockRejectedValue(new Error('sendAttachment not stubbed'));
    mocks.chat.retryMessage.mockReset();
    mocks.chat.retryMessage.mockResolvedValue({ ok: true });
    mocks.chat.queuePendingAction.mockReset();
    mocks.chat.queuePendingAction.mockResolvedValue({ id: 'pending-action-1' });
  }

  async function selectedState(
    conv: ConversationRecord,
    items: MessageRecord[],
  ): Promise<InstanceType<typeof ConnectImState>> {
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: conv, members: [] });
    mocks.chat.getMessages.mockResolvedValue({ items, hasMore: false });
    const state = await readyState();
    state.selectedConversationId = conv.conversationId;
    await state.loadCurrentMessages();
    return state;
  }

  afterEach(() => {
    resetChatMocks();
  });

  it('发送文本：本地落库即乐观上屏（发送中），outbox 确认回执原地替换，不整表重取', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      const firstBeforeSend = state.messages[0];
      mocks.chat.getMessages.mockClear();
      mocks.chat.getConversations.mockClear();
      mocks.chat.getConversation.mockClear();

      const pending = chatMessage({
        localId: 'l-2',
        messageId: null,
        clientMessageId: 'c-2',
        seq: null,
        senderUserId: 'u1',
        body: '第一次发',
        status: 'pending',
        createdAtClient: 1100,
        createdAtServer: null,
        updatedAt: 1100,
      });
      mocks.chat.sendText.mockResolvedValueOnce({ message: pending });
      const flush = deferred<{
        sent: number;
        failed: number;
        retried: number;
        messages: MessageRecord[];
      }>();
      mocks.chat.flushOutbox.mockImplementationOnce(() => flush.promise);

      await state.sendText('第一次发');

      // 落库即上屏：只追加这一条，状态为发送中；没有整表重取消息 / 会话。
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();
      expect(mocks.chat.getConversation).not.toHaveBeenCalled();
      expect(state.messages.map((message) => message.localId)).toEqual(['l-1', 'l-2']);
      expect(state.messages[0]).toBe(firstBeforeSend);
      expect(state.messages[1]?.status).toBe('sending');
      expect(state.messages[1]?.body).toBe('第一次发');
      expect(state.previews['conv-1']?.localId).toBe('l-2');

      const confirmed = {
        ...pending,
        messageId: 'm-3',
        seq: 3,
        status: 'sent' as const,
        createdAtServer: 5000,
        updatedAt: 5000,
      };
      flush.resolve({ sent: 1, failed: 0, retried: 0, messages: [confirmed] });
      await vi.waitFor(() => {
        expect(state.messages[1]?.status).toBe('sent');
      });

      // 确认只原地替换该条：位置不变、旧消息对象引用不变、仍不重取。
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();
      expect(state.messages.map((message) => message.localId)).toEqual(['l-1', 'l-2']);
      expect(state.messages[0]).toBe(firstBeforeSend);
      expect(state.messages[1]?.messageId).toBe('m-3');
      expect(state.messages[1]?.seq).toBe(3);
      expect(state.previews['conv-1']?.status).toBe('sent');
      expect(state.conversations[0]?.lastSeq).toBe(3);
      expect(state.conversations[0]?.lastReadSeq).toBe(3);
      expect(state.conversations[0]?.unreadCount).toBe(0);
    } finally {
      await cleanupState(state);
    }
  });

  it('发送失败回执原地标记失败，重试先乐观置发送中再按回执确认（不整表重取）', async () => {
    const conv = directConversation({
      lastSeq: 1,
      lastReadSeq: 1,
      lastMessageId: 'm-1',
      syncedSeq: 1,
    });
    const existing = chatMessage({ seq: 1 });
    const state = await selectedState(conv, [existing]);
    try {
      mocks.chat.getMessages.mockClear();
      mocks.chat.getConversations.mockClear();

      const pending = chatMessage({
        localId: 'l-2',
        messageId: null,
        clientMessageId: 'c-2',
        seq: null,
        senderUserId: 'u1',
        body: '失败重试',
        status: 'pending',
        createdAtClient: 1100,
        createdAtServer: null,
        updatedAt: 1100,
      });
      mocks.chat.sendText.mockResolvedValueOnce({ message: pending });
      const firstFlush = deferred<{
        sent: number;
        failed: number;
        retried: number;
        messages: MessageRecord[];
      }>();
      mocks.chat.flushOutbox.mockImplementationOnce(() => firstFlush.promise);
      await state.sendText('失败重试');

      const failed = {
        ...pending,
        status: 'failed' as const,
        errorCode: 'IM_RATE_LIMITED',
        updatedAt: 1200,
      };
      firstFlush.resolve({ sent: 0, failed: 1, retried: 0, messages: [failed] });
      await vi.waitFor(() => {
        expect(state.messages[1]?.status).toBe('failed');
      });
      expect(state.messages[1]?.errorCode).toBe('IM_RATE_LIMITED');
      expect(state.previews['conv-1']?.status).toBe('failed');
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();

      const secondFlush = deferred<{
        sent: number;
        failed: number;
        retried: number;
        messages: MessageRecord[];
      }>();
      mocks.chat.retryMessage.mockResolvedValueOnce({ ok: true });
      mocks.chat.flushOutbox.mockImplementationOnce(() => secondFlush.promise);
      await state.retryMessage('l-2');
      // 重试：不整表重载，先原地恢复发送中并清错误码（左栏预览同步）。
      expect(state.messages[1]?.status).toBe('sending');
      expect(state.messages[1]?.errorCode).toBeNull();
      expect(state.previews['conv-1']?.status).toBe('sending');
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();

      const confirmed = {
        ...pending,
        messageId: 'm-3',
        seq: 2,
        status: 'sent' as const,
        createdAtServer: 6000,
        updatedAt: 6000,
      };
      secondFlush.resolve({ sent: 1, failed: 0, retried: 0, messages: [confirmed] });
      await vi.waitFor(() => {
        expect(state.messages[1]?.status).toBe('sent');
      });
      expect(state.messages[1]?.messageId).toBe('m-3');
      expect(state.conversations[0]?.lastSeq).toBe(2);
      expect(state.conversations[0]?.lastReadSeq).toBe(2);
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
    } finally {
      await cleanupState(state);
    }
  });

  it('收到新消息：sync 增量回执只 append 这一条，不整表重取消息列表', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      const firstBeforeSync = state.messages[0];
      mocks.chat.getMessages.mockClear();
      mocks.chat.getConversations.mockClear();
      mocks.chat.getMessages.mockResolvedValue({ items: [existing], hasMore: false });

      const incoming = chatMessage({
        localId: 'l-2',
        messageId: 'm-2',
        clientMessageId: 'c-2',
        seq: 3,
        senderUserId: 'u2',
        body: '新收到的消息',
        status: 'sent',
        createdAtServer: 6000,
        updatedAt: 6000,
      });
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 9,
        messages: [incoming],
      });

      await state.triggerSync();

      expect(state.messages.map((message) => message.localId)).toEqual(['l-1', 'l-2']);
      expect(state.messages[0]).toBe(firstBeforeSync);
      expect(state.messages[1]?.body).toBe('新收到的消息');
      expect(state.previews['conv-1']?.localId).toBe('l-2');
      expect(state.conversations[0]?.lastSeq).toBe(3);
      expect(state.conversations[0]?.unreadCount).toBe(1);
      // 增量同步不再整表 loadLocal：不拉会话列表、不重取预览 / 消息窗口。
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('resynced 全量重建 / 旧主进程无增量回执时仍退回整表加载', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      mocks.chat.getMessages.mockClear();
      mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
      const replacement = chatMessage({
        localId: 'l-resync',
        messageId: 'm-resync',
        clientMessageId: 'c-resync',
        seq: 7,
        body: '重建后',
      });
      mocks.chat.getMessages.mockImplementation(async (input) => {
        const limit = (input as { limit?: number }).limit;
        return limit === 1
          ? { items: [replacement], hasMore: false }
          : { items: [replacement], hasMore: false };
      });
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 0,
        resynced: true,
        cursor: 1,
        messages: [],
      });

      await state.triggerSync();

      expect(state.messages.map((message) => message.localId)).toEqual(['l-resync']);
      const limits = mocks.chat.getMessages.mock.calls.map(
        ([input]) => (input as { limit?: number }).limit,
      );
      expect(limits.some((limit) => limit !== undefined && limit > 1)).toBe(true);
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('撤回回执只原地标记已撤回（消息与左栏预览同步），不整表重取', async () => {
    const conv = directConversation();
    const existing = chatMessage({
      localId: 'l-2',
      messageId: 'm-2',
      clientMessageId: 'c-2',
      seq: 2,
      senderUserId: 'u1',
      body: '要撤回的内容',
    });
    const state = await selectedState(conv, [existing]);
    try {
      mocks.chat.getMessages.mockClear();
      mocks.chat.getConversations.mockClear();
      const recalled = { ...existing, body: '', recalledAt: 9000, updatedAt: 9000 };
      mocks.chat.queuePendingAction.mockResolvedValueOnce({ id: 'pa-1' });
      mocks.chat.flushPendingActions.mockResolvedValueOnce({
        done: 1,
        retried: 0,
        dropped: 0,
        messages: [recalled],
      });

      const result = await state.recallMessage(existing);

      expect(result).toEqual({ dropped: 0, retried: 0 });
      expect(state.messages[0]?.recalledAt).toBe(9000);
      expect(state.messages[0]?.body).toBe('');
      expect(state.previews['conv-1']?.recalledAt).toBe(9000);
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();
    } finally {
      mocks.chat.flushPendingActions.mockResolvedValue({ done: 0, dropped: 0, retried: 0 });
      await cleanupState(state);
    }
  });

  it('发送附件：本地落库即插入列表并保留本地附件，确认回执原地更新，不整表重取', async () => {
    const conv = directConversation({
      lastSeq: 0,
      lastReadSeq: 0,
      lastMessageId: null,
      lastMessageAt: null,
      syncedSeq: 0,
      updatedAt: 0,
    });
    const state = await selectedState(conv, []);
    try {
      mocks.chat.getMessages.mockClear();
      mocks.chat.getConversations.mockClear();
      const emptyVariant = {
        localStatus: 'none' as const,
        localRelPath: null,
        downloadedBytes: 0,
        lastAccessAt: null,
        localError: null,
        mime: null,
        sizeBytes: null,
        width: null,
        height: null,
      };
      const attachment: AttachmentRecord = {
        attachmentId: 'att-1',
        conversationId: 'conv-1',
        messageId: null,
        fileName: 'note.txt',
        mime: 'text/plain',
        sizeBytes: 5,
        width: null,
        height: null,
        sha256: 'abc',
        remoteStatus: 'none',
        localStatus: 'ready',
        localRelPath: 'attachments/note.txt',
        downloadedBytes: 5,
        lastAccessAt: 1200,
        localError: null,
        createdAt: 1200,
        mediaType: 'file',
        variantStatus: 'none',
        originalExpiresAt: null,
        originalDeletedAt: null,
        thumb: null,
        preview: null,
        variantCache: { thumb: emptyVariant, preview: emptyVariant },
      };
      const pending = chatMessage({
        localId: 'l-3',
        messageId: null,
        clientMessageId: 'c-3',
        seq: null,
        senderUserId: 'u1',
        messageType: 'file',
        body: '',
        attachmentId: 'att-1',
        status: 'pending',
        createdAtClient: 1200,
        createdAtServer: null,
        updatedAt: 1200,
        attachment,
      });
      mocks.chat.sendAttachment.mockResolvedValueOnce({ message: pending, attachment });
      const flush = deferred<{
        sent: number;
        failed: number;
        retried: number;
        messages: MessageRecord[];
      }>();
      mocks.chat.flushOutbox.mockImplementationOnce(() => flush.promise);

      const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
      await state.sendAttachment(file);

      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();
      expect(state.messages.map((message) => message.localId)).toEqual(['l-3']);
      expect(state.messages[0]?.status).toBe('sending');
      expect(state.messages[0]?.attachment?.attachmentId).toBe('att-1');
      expect(state.findAttachment('att-1')?.localStatus).toBe('ready');

      const confirmed = {
        ...pending,
        messageId: 'm-3',
        seq: 1,
        status: 'sent' as const,
        createdAtServer: 7000,
        updatedAt: 7000,
      };
      flush.resolve({ sent: 1, failed: 0, retried: 0, messages: [confirmed] });
      await vi.waitFor(() => {
        expect(state.messages[0]?.status).toBe('sent');
      });
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
      expect(state.messages[0]?.messageId).toBe('m-3');
    } finally {
      await cleanupState(state);
    }
  });

  it('搜索跳转游离窗口中发送文本：退出游离并回到最新窗口，新消息可见', async () => {
    const conv = directConversation({ lastSeq: 3, lastReadSeq: 3, syncedSeq: 3 });
    const oldWindow = chatMessage({
      localId: 'l-1',
      messageId: 'm-1',
      clientMessageId: 'c-1',
      seq: 1,
    });
    const latest = chatMessage({
      localId: 'l-3',
      messageId: 'm-3',
      clientMessageId: 'c-3',
      seq: 3,
      body: '最新消息',
      senderUserId: 'u2',
    });
    const state = await selectedState(conv, [oldWindow]);
    try {
      state.jumpWindowSeq = 1;
      mocks.chat.getMessages.mockClear();
      mocks.chat.getConversations.mockClear();
      mocks.chat.getMessages.mockResolvedValueOnce({ items: [latest], hasMore: false });

      const pending = chatMessage({
        localId: 'l-4',
        messageId: null,
        clientMessageId: 'c-4',
        seq: null,
        senderUserId: 'u1',
        body: '游离窗口里发的',
        status: 'pending',
        createdAtClient: 1100,
        createdAtServer: null,
        updatedAt: 1100,
      });
      mocks.chat.sendText.mockResolvedValueOnce({ message: pending });
      const flush = deferred<{
        sent: number;
        failed: number;
        retried: number;
        messages: MessageRecord[];
      }>();
      mocks.chat.flushOutbox.mockImplementationOnce(() => flush.promise);

      await state.sendText('游离窗口里发的');

      expect(state.jumpWindowSeq).toBeNull();
      expect(state.messagesDetached).toBe(false);
      expect(mocks.chat.getMessages).toHaveBeenCalledTimes(1);
      expect(state.messages.map((item) => item.localId)).toEqual(['l-3', 'l-4']);
      expect(state.messages[1]?.status).toBe('sending');
      expect(state.previews['conv-1']?.localId).toBe('l-4');

      const confirmed = {
        ...pending,
        messageId: 'm-4',
        seq: 4,
        status: 'sent' as const,
        createdAtServer: 8000,
        updatedAt: 8000,
      };
      flush.resolve({ sent: 1, failed: 0, retried: 0, messages: [confirmed] });
      await vi.waitFor(() => {
        expect(state.messages[1]?.status).toBe('sent');
      });
      expect(state.messages.map((item) => item.localId)).toEqual(['l-3', 'l-4']);
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('在途 loadCurrentMessages 不覆盖期间的乐观插入与增量消息', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      const pending = chatMessage({
        localId: 'l-2',
        messageId: null,
        clientMessageId: 'c-2',
        seq: null,
        senderUserId: 'u1',
        body: '在途发送',
        status: 'pending',
        createdAtClient: 1100,
        createdAtServer: null,
        updatedAt: 1100,
      });
      mocks.chat.sendText.mockResolvedValueOnce({ message: pending });
      mocks.chat.flushOutbox.mockResolvedValueOnce({
        sent: 0,
        failed: 0,
        retried: 0,
        messages: [],
      });
      let resolveLoad!: (page: { items: MessageRecord[]; hasMore: boolean }) => void;
      mocks.chat.getMessages.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLoad = resolve;
          }),
      );
      const loading = state.loadCurrentMessages();
      await state.sendText('在途发送');
      expect(state.messages.map((item) => item.localId)).toEqual(['l-1', 'l-2']);

      // 在途读取期间又收到一条新消息（增量回执）。
      const incoming = chatMessage({
        localId: 'l-3',
        messageId: 'm-3',
        clientMessageId: 'c-3',
        seq: 3,
        senderUserId: 'u2',
        body: '在途收到',
        createdAtServer: 1200,
        updatedAt: 1200,
      });
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 10,
        messages: [incoming],
        metadataChanged: false,
      });
      await state.triggerSync();
      // 服务端消息按 seq 插在本地待发（seq=null，末尾）之前。
      expect(state.messages.map((item) => item.localId)).toEqual(['l-1', 'l-3', 'l-2']);

      // 旧页面（不含在途写入）迟到返回：合并而非覆盖，乐观插入与新消息都保留。
      resolveLoad({ items: [existing], hasMore: false });
      await loading;
      expect(state.loadingMessages).toBe(false);
      expect(state.messages.map((item) => item.localId)).toEqual(['l-1', 'l-3', 'l-2']);
      expect(state.messages.find((item) => item.localId === 'l-2')?.status).toBe('sending');
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('旧主进程缺 messages 字段：sync / flushOutbox / flushPendingActions 都回退整表加载', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      const reloaded = chatMessage({
        localId: 'l-reload',
        messageId: 'm-reload',
        clientMessageId: 'c-reload',
        seq: 2,
        body: '重载后的消息',
      });
      mocks.chat.getMessages.mockReset();
      mocks.chat.getMessages.mockImplementation(async (input) => {
        const limit = (input as { limit?: number }).limit;
        return limit === 1
          ? { items: [reloaded], hasMore: false }
          : { items: [reloaded], hasMore: false };
      });
      mocks.chat.getConversations.mockClear();
      mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: conv, members: [] });

      // sync 返回对象没有 messages 字段（旧主进程）。
      mocks.chat.sync.mockResolvedValueOnce({ appliedEvents: 0, resynced: false, cursor: 1 });
      await state.triggerSync();
      expect(mocks.chat.getConversations).toHaveBeenCalled();
      expect(state.messages.map((item) => item.localId)).toEqual(['l-reload']);

      mocks.chat.getConversations.mockClear();
      mocks.chat.getMessages.mockClear();
      mocks.chat.flushOutbox.mockResolvedValueOnce({ sent: 1, failed: 0, retried: 0 });
      await state.flushOutbox();
      expect(mocks.chat.getConversations).toHaveBeenCalled();
      const limits = mocks.chat.getMessages.mock.calls.map(
        ([input]) => (input as { limit?: number }).limit,
      );
      expect(limits.some((limit) => limit !== undefined && limit > 1)).toBe(true);

      mocks.chat.getConversations.mockClear();
      mocks.chat.getMessages.mockClear();
      mocks.chat.flushPendingActions.mockResolvedValueOnce({ done: 1, retried: 0, dropped: 0 });
      await state.flushPendingActions();
      expect(mocks.chat.getConversations).toHaveBeenCalled();
      expect(mocks.chat.getMessages).toHaveBeenCalled();
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('发送语音：本地落库即插入（voice），确认回执原地更新，不整表重取', async () => {
    const conv = directConversation({
      lastSeq: 0,
      lastReadSeq: 0,
      lastMessageId: null,
      lastMessageAt: null,
      syncedSeq: 0,
      updatedAt: 0,
    });
    const state = await selectedState(conv, []);
    try {
      mocks.chat.getMessages.mockClear();
      mocks.chat.getConversations.mockClear();
      const pending = chatMessage({
        localId: 'l-voice',
        messageId: null,
        clientMessageId: 'c-voice',
        seq: null,
        senderUserId: 'u1',
        messageType: 'voice',
        body: '',
        durationMs: 1200,
        status: 'pending',
        createdAtClient: 1300,
        createdAtServer: null,
        updatedAt: 1300,
      });
      mocks.chat.sendAttachment.mockResolvedValueOnce({ message: pending, attachment: null });
      const flush = deferred<{
        sent: number;
        failed: number;
        retried: number;
        messages: MessageRecord[];
      }>();
      mocks.chat.flushOutbox.mockImplementationOnce(() => flush.promise);

      const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' });
      await state.sendVoice(blob, 1200);

      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();
      expect(state.messages.map((item) => item.localId)).toEqual(['l-voice']);
      expect(state.messages[0]?.status).toBe('sending');
      expect(state.messages[0]?.messageType).toBe('voice');
      expect(state.sendingVoice).toBe(false);

      const confirmed = {
        ...pending,
        messageId: 'm-voice',
        seq: 1,
        status: 'sent' as const,
        createdAtServer: 9000,
        updatedAt: 9000,
      };
      flush.resolve({ sent: 1, failed: 0, retried: 0, messages: [confirmed] });
      await vi.waitFor(() => {
        expect(state.messages[0]?.status).toBe('sent');
      });
      expect(state.messages[0]?.messageId).toBe('m-voice');
      expect(state.previews['conv-1']?.localId).toBe('l-voice');
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
    } finally {
      await cleanupState(state);
    }
  });

  it('outbox 可重试失败回执（status=pending）原地覆盖乐观 sending，不整表重取', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      mocks.chat.getMessages.mockClear();
      mocks.chat.getConversations.mockClear();
      const pending = chatMessage({
        localId: 'l-2',
        messageId: null,
        clientMessageId: 'c-2',
        seq: null,
        senderUserId: 'u1',
        body: '稍后重试',
        status: 'pending',
        createdAtClient: 1100,
        createdAtServer: null,
        updatedAt: 1100,
      });
      mocks.chat.sendText.mockResolvedValueOnce({ message: pending });
      const flush = deferred<{
        sent: number;
        failed: number;
        retried: number;
        messages: MessageRecord[];
      }>();
      mocks.chat.flushOutbox.mockImplementationOnce(() => flush.promise);
      await state.sendText('稍后重试');
      expect(state.messages[1]?.status).toBe('sending');

      flush.resolve({
        sent: 0,
        failed: 0,
        retried: 1,
        messages: [{ ...pending, status: 'pending', updatedAt: 1300 }],
      });
      await vi.waitFor(() => {
        expect(state.messages[1]?.status).toBe('pending');
      });
      expect(state.messages[1]?.localId).toBe('l-2');
      expect(state.messages[1]?.errorCode).toBeNull();
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();
    } finally {
      await cleanupState(state);
    }
  });

  it('官方会话只读：sendText / sendAttachment / sendVoice / retryMessage 直接拒绝，不调发送 IPC、不写本地消息', async () => {
    const official = directConversation({ conversationId: 'conv-official', type: 'official' });
    const failedInOfficial = chatMessage({
      localId: 'l-official-failed',
      messageId: null,
      clientMessageId: 'c-official',
      conversationId: 'conv-official',
      seq: null,
      senderUserId: 'u1',
      body: '历史失败',
      status: 'failed',
      errorCode: 'NETWORK_ERROR',
      createdAtClient: 1100,
      createdAtServer: null,
      updatedAt: 1100,
    });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [official] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: official, members: [] });
    mocks.chat.getMessages.mockResolvedValue({ items: [failedInOfficial], hasMore: false });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-official';
      await state.loadCurrentMessages();
      mocks.chat.sendText.mockClear();
      mocks.chat.retryMessage.mockClear();
      await expect(state.sendText('回复官方')).rejects.toThrow('官方消息暂不支持回复');
      expect(mocks.chat.sendText).not.toHaveBeenCalled();
      const file = new File(['x'], 'a.txt', { type: 'text/plain' });
      await expect(state.sendAttachment(file)).rejects.toThrow('官方消息暂不支持回复');
      expect(mocks.chat.sendAttachment).not.toHaveBeenCalled();
      const blob = new Blob(['x'], { type: 'audio/wav' });
      await expect(state.sendVoice(blob, 100)).rejects.toThrow('官方消息暂不支持回复');
      expect(mocks.chat.sendAttachment).not.toHaveBeenCalled();
      // 历史失败消息的重试同样拒绝：不调 retryMessage IPC，状态保持失败。
      await expect(state.retryMessage('l-official-failed')).rejects.toThrow('官方消息暂不支持回复');
      expect(mocks.chat.retryMessage).not.toHaveBeenCalled();
      expect(state.messages[0]?.status).toBe('failed');
    } finally {
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('未知会话无法确认可写性：发送 fail-closed 拒绝，不调发送 IPC', async () => {
    // 本地会话列表尚未加载 / 不含该会话：无法判断是否官方只读，不能放行。
    mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
    mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-missing';
      mocks.chat.sendText.mockClear();
      await expect(state.sendText('发给未知会话')).rejects.toThrow('会话不存在');
      expect(mocks.chat.sendText).not.toHaveBeenCalled();
      await expect(state.retryMessage('l-unknown')).rejects.toThrow('会话不存在');
      expect(mocks.chat.retryMessage).not.toHaveBeenCalled();
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('非选中会话的增量消息只更新左栏预览与未读，不动当前消息列表', async () => {
    const conv1 = directConversation();
    const conv2 = directConversation({
      conversationId: 'conv-2',
      lastSeq: 1,
      lastReadSeq: 1,
      lastMessageId: 'm-1',
      lastMessageAt: 1000,
      updatedAt: 1000,
      syncedSeq: 1,
    });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conv1, conv2] });
    mocks.chat.getConversation.mockImplementation(async (input) => {
      const id = (input as { conversationId: string }).conversationId;
      return { conversation: id === 'conv-2' ? conv2 : conv1, members: [] };
    });
    mocks.chat.getMessages.mockImplementation(async (input) => {
      const obj = input as { conversationId: string; limit?: number };
      if (obj.conversationId === 'conv-2') {
        return {
          items: [
            chatMessage({
              localId: 'l-c2',
              messageId: 'm1',
              clientMessageId: 'cc2',
              conversationId: 'conv-2',
              seq: 1,
            }),
          ],
          hasMore: false,
        };
      }
      return { items: [chatMessage()], hasMore: false };
    });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-1';
      await state.loadCurrentMessages();
      const selectedMessages = state.messages;
      const conv1Before = state.conversations.find((item) => item.conversationId === 'conv-1');
      mocks.chat.getMessages.mockClear();
      mocks.chat.getConversations.mockClear();

      const incoming = chatMessage({
        localId: 'l-c2-new',
        messageId: 'm2',
        clientMessageId: 'cc2-new',
        conversationId: 'conv-2',
        seq: 2,
        senderUserId: 'u2',
        body: '别的会话的消息',
        createdAtServer: 5000,
        updatedAt: 5000,
      });
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 11,
        messages: [incoming],
        metadataChanged: false,
      });
      await state.triggerSync();

      expect(state.messages).toBe(selectedMessages);
      expect(state.previews['conv-2']?.localId).toBe('l-c2-new');
      const conv2After = state.conversations.find((item) => item.conversationId === 'conv-2');
      expect(conv2After?.lastSeq).toBe(2);
      expect(conv2After?.unreadCount).toBe(1);
      expect(state.conversations.find((item) => item.conversationId === 'conv-1')).toBe(
        conv1Before,
      );
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('sync 与 outbox 同一条确认消息并发到达：合并成一条、不重复', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      const first = state.messages[0];
      mocks.chat.getMessages.mockClear();
      const pending = chatMessage({
        localId: 'l-2',
        messageId: null,
        clientMessageId: 'c-2',
        seq: null,
        senderUserId: 'u1',
        body: '并发确认',
        status: 'pending',
        createdAtClient: 1100,
        createdAtServer: null,
        updatedAt: 1100,
      });
      const confirmed = {
        ...pending,
        messageId: 'm-3',
        seq: 3,
        status: 'sent' as const,
        createdAtServer: 5000,
        updatedAt: 5000,
      };
      mocks.chat.sendText.mockResolvedValueOnce({ message: pending });
      const flush = deferred<{
        sent: number;
        failed: number;
        retried: number;
        messages: MessageRecord[];
      }>();
      mocks.chat.flushOutbox.mockImplementationOnce(() => flush.promise);
      await state.sendText('并发确认');

      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 12,
        messages: [confirmed],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(state.messages.map((item) => item.localId)).toEqual(['l-1', 'l-2']);
      expect(state.messages[1]?.status).toBe('sent');

      flush.resolve({ sent: 1, failed: 0, retried: 0, messages: [confirmed] });
      await Promise.resolve();
      await Promise.resolve();
      expect(state.messages.map((item) => item.localId)).toEqual(['l-1', 'l-2']);
      expect(state.messages[0]).toBe(first);
      expect(state.messages[1]?.status).toBe('sent');
      expect(state.messages[1]?.seq).toBe(3);
      expect(mocks.chat.getMessages).not.toHaveBeenCalled();
    } finally {
      await cleanupState(state);
    }
  });

  it('发送中切到别的会话再切回：回执只更新原会话预览，不污染当前会话', async () => {
    const conv1 = directConversation();
    const conv2 = directConversation({
      conversationId: 'conv-2',
      lastSeq: 1,
      lastReadSeq: 1,
      lastMessageId: 'm-c2',
      lastMessageAt: 1000,
      updatedAt: 1000,
      syncedSeq: 1,
    });
    const existing = chatMessage();
    const otherMsg = chatMessage({
      localId: 'l-c2',
      messageId: 'm-c2',
      clientMessageId: 'c-c2',
      conversationId: 'conv-2',
      seq: 1,
      body: '另一个会话',
    });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conv1, conv2] });
    mocks.chat.getConversation.mockImplementation(async (input) => {
      const id = (input as { conversationId: string }).conversationId;
      return { conversation: id === 'conv-2' ? conv2 : conv1, members: [] };
    });
    mocks.chat.getMessages.mockImplementation(async (input) => {
      const obj = input as { conversationId: string; limit?: number };
      if (obj.limit === 1) return { items: [existing], hasMore: false };
      return { items: obj.conversationId === 'conv-2' ? [otherMsg] : [existing], hasMore: false };
    });
    const state = await readyState();
    try {
      state.selectedConversationId = 'conv-1';
      await state.loadCurrentMessages();

      const pending = chatMessage({
        localId: 'l-2',
        messageId: null,
        clientMessageId: 'c-2',
        seq: null,
        senderUserId: 'u1',
        body: '发送中切走',
        status: 'pending',
        createdAtClient: 1100,
        createdAtServer: null,
        updatedAt: 1100,
      });
      mocks.chat.sendText.mockResolvedValueOnce({ message: pending });
      const flush = deferred<{
        sent: number;
        failed: number;
        retried: number;
        messages: MessageRecord[];
      }>();
      mocks.chat.flushOutbox.mockImplementationOnce(() => flush.promise);
      await state.sendText('发送中切走');

      await state.selectConversation('conv-2');
      expect(state.selectedConversationId).toBe('conv-2');
      expect(state.messages.map((item) => item.localId)).toEqual(['l-c2']);

      const confirmed = {
        ...pending,
        messageId: 'm-2',
        seq: 3,
        status: 'sent' as const,
        createdAtServer: 6000,
        updatedAt: 6000,
      };
      mocks.chat.getMessages.mockImplementation(async (input) => {
        const obj = input as { conversationId: string; limit?: number };
        if (obj.limit === 1) return { items: [confirmed], hasMore: false };
        return {
          items: obj.conversationId === 'conv-2' ? [otherMsg] : [existing, confirmed],
          hasMore: false,
        };
      });
      flush.resolve({ sent: 1, failed: 0, retried: 0, messages: [confirmed] });
      await vi.waitFor(() => {
        expect(state.previews['conv-1']?.status).toBe('sent');
      });
      // 当前停留在 conv-2：未被原会话回执污染。
      expect(state.messages.map((item) => item.localId)).toEqual(['l-c2']);

      await state.selectConversation('conv-1');
      expect(state.messages.map((item) => item.localId)).toEqual(['l-1', 'l-2']);
      expect(state.messages[1]?.status).toBe('sent');
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('flushOutbox 单飞期间再次触发会续跑，不丢失本次触发', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      const pending = chatMessage({
        localId: 'l-2',
        messageId: null,
        clientMessageId: 'c-2',
        seq: null,
        senderUserId: 'u1',
        body: '续跑',
        status: 'pending',
        createdAtClient: 1100,
        createdAtServer: null,
        updatedAt: 1100,
      });
      mocks.chat.sendText.mockResolvedValueOnce({ message: pending });
      const firstFlush = deferred<{
        sent: number;
        failed: number;
        retried: number;
        messages: MessageRecord[];
      }>();
      const confirmed = {
        ...pending,
        messageId: 'm-3',
        seq: 3,
        status: 'sent' as const,
        createdAtServer: 5000,
        updatedAt: 5000,
      };
      mocks.chat.flushOutbox
        .mockImplementationOnce(() => firstFlush.promise)
        .mockResolvedValueOnce({ sent: 1, failed: 0, retried: 0, messages: [confirmed] });
      await state.sendText('续跑');

      // 第一轮仍在进行时再次触发：被记为待续跑，结束后自动补跑一次。
      await state.flushOutbox();
      expect(mocks.chat.flushOutbox).toHaveBeenCalledTimes(1);
      firstFlush.resolve({ sent: 0, failed: 0, retried: 1, messages: [] });
      await vi.waitFor(() => {
        expect(state.messages[1]?.status).toBe('sent');
      });
      expect(mocks.chat.flushOutbox).toHaveBeenCalledTimes(2);
      expect(state.messages[1]?.messageId).toBe('m-3');
    } finally {
      await cleanupState(state);
    }
  });

  it('增量同步：metadataChanged / 未知会话 / 系统消息才补会话级刷新', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      mocks.chat.getConversations.mockClear();
      mocks.chat.getMessages.mockClear();
      const incoming = chatMessage({
        localId: 'l-2',
        messageId: 'm-3',
        clientMessageId: 'c-3',
        seq: 3,
        senderUserId: 'u2',
        body: '普通消息',
        createdAtServer: 5000,
        updatedAt: 5000,
      });
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 13,
        messages: [incoming],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();

      // metadataChanged=true（如已读 / 群信息 / 成员变更事件）。
      mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
      mocks.chat.getMessages.mockResolvedValue({ items: [existing], hasMore: false });
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 14,
        messages: [],
        metadataChanged: true,
      });
      await state.triggerSync();
      expect(mocks.chat.getConversations).toHaveBeenCalled();

      // 未知会话的新消息（别处新建的会话）。
      mocks.chat.getConversations.mockClear();
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 15,
        messages: [
          chatMessage({
            localId: 'l-x',
            messageId: 'm-x',
            clientMessageId: 'c-x',
            conversationId: 'conv-new',
            seq: 1,
            senderUserId: 'u2',
            body: '新会话',
            createdAtServer: 6000,
            updatedAt: 6000,
          }),
        ],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(mocks.chat.getConversations).toHaveBeenCalled();

      // 系统消息（成员 / 群名变更需刷新会话详情）。
      mocks.chat.getConversations.mockClear();
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 16,
        messages: [
          chatMessage({
            localId: 'l-sys',
            messageId: 'm-sys',
            clientMessageId: 'c-sys',
            seq: 4,
            senderType: 'system',
            messageType: 'system',
            body: '群成员变更',
            createdAtServer: 7000,
            updatedAt: 7000,
          }),
        ],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(mocks.chat.getConversations).toHaveBeenCalled();
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('loadLocal 对未变化的会话 / 预览 / 成员复用引用', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: conv, members: [] });
    mocks.chat.getMessages.mockResolvedValue({ items: [existing], hasMore: false });
    const state = await readyState();
    try {
      await state.loadLocal();
      const conversations1 = state.conversations;
      const previews1 = state.previews;
      const members1 = state.membersByConversation;

      // 第二次返回等值的新对象：应复用旧引用。
      mocks.chat.getConversations.mockResolvedValue({ conversations: [{ ...conv }] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: { ...conv }, members: [] });
      mocks.chat.getMessages.mockResolvedValue({ items: [{ ...existing }], hasMore: false });
      await state.loadLocal();
      expect(state.conversations).toBe(conversations1);
      expect(state.previews).toBe(previews1);
      expect(state.membersByConversation).toBe(members1);

      // 有实际变化时只替换变化项。
      mocks.chat.getConversations.mockResolvedValue({
        conversations: [{ ...conv, unreadCount: 2 }],
      });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      await state.loadLocal();
      expect(state.conversations).not.toBe(conversations1);
      expect(state.conversations[0]?.unreadCount).toBe(2);
      expect(state.previews).toBe(previews1);
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      await cleanupState(state);
    }
  });

  it('陈旧 pending 快照不把已确认消息降级，左栏预览也不回退', async () => {
    const conv = directConversation({
      lastSeq: 3,
      lastReadSeq: 3,
      syncedSeq: 3,
      lastMessageId: 'm-3',
      lastMessageAt: 5000,
      updatedAt: 5000,
    });
    const confirmed = chatMessage({
      localId: 'l-3',
      messageId: 'm-3',
      clientMessageId: 'c-3',
      seq: 3,
      senderUserId: 'u1',
      body: '已确认',
      status: 'sent',
      createdAtServer: 5000,
      updatedAt: 5000,
    });
    const state = await selectedState(conv, [confirmed]);
    try {
      const before = state.messages[0];
      mocks.chat.getConversations.mockClear();
      const stalePending = chatMessage({
        localId: 'l-3',
        messageId: null,
        clientMessageId: 'c-3',
        seq: null,
        senderUserId: 'u1',
        body: '已确认',
        status: 'pending',
        createdAtServer: null,
        updatedAt: 1100,
      });
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 20,
        messages: [stalePending],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(state.messages[0]).toBe(before);
      expect(state.messages[0]?.status).toBe('sent');
      expect(state.messages[0]?.seq).toBe(3);
      expect(state.previews['conv-1']?.status).toBe('sent');
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();
    } finally {
      await cleanupState(state);
    }
  });

  it('游离窗口中发送但回最新加载失败：保留游离窗口与当前列表', async () => {
    const conv = directConversation({ lastSeq: 3, lastReadSeq: 3, syncedSeq: 3 });
    const oldWindow = chatMessage({
      localId: 'l-1',
      messageId: 'm-1',
      clientMessageId: 'c-1',
      seq: 1,
    });
    const state = await selectedState(conv, [oldWindow]);
    try {
      state.jumpWindowSeq = 1;
      mocks.chat.getMessages.mockRejectedValueOnce(new Error('offline'));
      const pending = chatMessage({
        localId: 'l-4',
        messageId: null,
        clientMessageId: 'c-4',
        seq: null,
        senderUserId: 'u1',
        body: '游离中发',
        status: 'pending',
        createdAtClient: 1100,
        createdAtServer: null,
        updatedAt: 1100,
      });
      mocks.chat.sendText.mockResolvedValueOnce({ message: pending });
      mocks.chat.flushOutbox.mockResolvedValueOnce({
        sent: 0,
        failed: 0,
        retried: 0,
        messages: [],
      });
      await state.sendText('游离中发');
      expect(state.jumpWindowSeq).toBe(1);
      expect(state.messagesDetached).toBe(true);
      expect(state.messages.map((item) => item.localId)).toEqual(['l-1']);
      expect(state.lastSyncError).toBeTruthy();
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('loadCurrentMessages 空页只保留待发消息，不复活旧服务端消息', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      expect(state.messages.map((item) => item.localId)).toEqual(['l-1']);
      mocks.chat.getMessages.mockResolvedValueOnce({ items: [], hasMore: false });
      await state.loadCurrentMessages();
      expect(state.messages).toEqual([]);
    } finally {
      mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
      await cleanupState(state);
    }
  });

  it('flushOutbox 失败后复位单飞状态；restart 重置续跑标记与在途状态', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      mocks.chat.flushOutbox.mockRejectedValueOnce(new Error('offline'));
      await state.flushOutbox();
      expect(state.lastSyncError).toBeTruthy();
      mocks.chat.flushOutbox.mockResolvedValueOnce({
        sent: 0,
        failed: 0,
        retried: 0,
        messages: [],
      });
      await state.flushOutbox();
      expect(mocks.chat.flushOutbox).toHaveBeenCalledTimes(2);

      const inFlight = deferred<{
        sent: number;
        failed: number;
        retried: number;
        messages: MessageRecord[];
      }>();
      mocks.chat.flushOutbox.mockClear();
      mocks.chat.flushOutbox.mockImplementationOnce(() => inFlight.promise);
      const firstRun = state.flushOutbox();
      const queuedRun = state.flushOutbox();
      expect(mocks.chat.flushOutbox).toHaveBeenCalledTimes(1);
      mocks.accountApi.status.mockResolvedValue({
        authenticated: true,
        user: { userId: 'u1', displayName: '甲' },
      });
      const restarting = state.restart();
      inFlight.resolve({ sent: 0, failed: 0, retried: 0, messages: [] });
      await Promise.all([firstRun, queuedRun, restarting]);
      expect(state.status).toBe('ready');
      expect(mocks.chat.flushOutbox).toHaveBeenCalledTimes(1);
      mocks.chat.flushOutbox.mockResolvedValueOnce({
        sent: 0,
        failed: 0,
        retried: 0,
        messages: [],
      });
      await state.flushOutbox();
      expect(mocks.chat.flushOutbox).toHaveBeenCalledTimes(2);
    } finally {
      await cleanupState(state);
    }
  });

  it('增量同步分支仍刷新 usage（不走 loadLocal）', async () => {
    const conv = directConversation();
    const existing = chatMessage();
    const state = await selectedState(conv, [existing]);
    try {
      mocks.chat.usage.mockClear();
      mocks.chat.getConversations.mockClear();
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 0,
        resynced: false,
        cursor: 21,
        messages: [],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(mocks.chat.getConversations).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(mocks.chat.usage).toHaveBeenCalled();
      });
    } finally {
      await cleanupState(state);
    }
  });
});

describe('Connect 隐藏会话收到新消息自动恢复', () => {
  it('收到别人新消息清除隐藏键；本人/系统/旧消息与普通刷新不恢复', async () => {
    const conversation = groupConversation({
      conversationId: 'conv-hidden',
      lastSeq: 3,
      lastReadSeq: 3,
      unreadCount: 0,
      syncedSeq: 3,
    });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conversation] });
    mocks.chat.getConversation.mockResolvedValue({ conversation, members: [] });
    const key = connectEntryKey('conv-hidden');
    const state = await readyState();
    try {
      sidebarHidden.hide(key);
      expect(sidebarHidden.isHidden(key)).toBe(true);
      // 普通刷新 / 无新消息的重连不恢复隐藏条目。
      await state.triggerSync();
      expect(sidebarHidden.isHidden(key)).toBe(true);

      // 本人消息、系统消息不触发恢复。
      const own = { ...textPreview('own-1', 'user', 4), conversationId: 'conv-hidden', senderUserId: 'u1' };
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 20,
        messages: [own],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(sidebarHidden.isHidden(key)).toBe(true);

      const system = {
        ...textPreview('sys-1', 'system', 5),
        conversationId: 'conv-hidden',
        senderUserId: null,
        messageType: 'system',
      };
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 21,
        messages: [system],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(sidebarHidden.isHidden(key)).toBe(true);

      // 收到别人的新消息（seq 大于当前 lastSeq）→ 自动回左栏。
      const incoming = {
        ...textPreview('in-1', 'user', 6),
        conversationId: 'conv-hidden',
        senderUserId: 'u-peer',
      };
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 22,
        messages: [incoming],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(sidebarHidden.isHidden(key)).toBe(false);

      // 再次移除后，重放旧 seq（不大于当前 lastSeq）不恢复。
      sidebarHidden.hide(key);
      const old = {
        ...textPreview('in-old', 'user', 5),
        conversationId: 'conv-hidden',
        senderUserId: 'u-peer',
      };
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 23,
        messages: [old],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(sidebarHidden.isHidden(key)).toBe(true);

      // 撤回的消息不恢复。
      const recalled = {
        ...textPreview('in-recalled', 'user', 7),
        conversationId: 'conv-hidden',
        senderUserId: 'u-peer',
        recalledAt: 123,
      };
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 24,
        messages: [recalled],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(sidebarHidden.isHidden(key)).toBe(true);
    } finally {
      mocks.chat.sync.mockResolvedValue(undefined);
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      sidebarHidden.show(key);
      await cleanupState(state);
    }
  });

  it('列表里还没有该会话（previousLastSeq 未知）时保守不恢复', async () => {
    mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
    const key = connectEntryKey('conv-unknown');
    const state = await readyState();
    try {
      sidebarHidden.hide(key);
      const incoming = {
        ...textPreview('in-unknown', 'user', 9),
        conversationId: 'conv-unknown',
        senderUserId: 'u-peer',
      };
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 30,
        messages: [incoming],
        metadataChanged: false,
      });
      await state.triggerSync();
      expect(sidebarHidden.isHidden(key)).toBe(true);
    } finally {
      mocks.chat.sync.mockResolvedValue(undefined);
      mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
      mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
      sidebarHidden.show(key);
      await cleanupState(state);
    }
  });
});

describe('ConnectImState 官方插件审核通过通知刷新市场', () => {
  function officialConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
    return selfConversation({
      conversationId: 'conv-official',
      type: 'official',
      title: 'KepCup 官方',
      lastSeq: 5,
      lastReadSeq: 5,
      lastMessageId: 'm-old',
      lastMessageAt: 1000,
      syncedSeq: 5,
      ...overrides,
    });
  }

  function approvalMessage(overrides: Partial<MessageRecord> = {}): MessageRecord {
    return {
      ...textPreview('l-approval', 'official', 6),
      conversationId: 'conv-official',
      messageId: 'm-approval',
      senderOfficialAccountId: 'official-1',
      body: '你提交的插件 示例插件 v0.1.0 已通过审核并上架',
      payloadJson: JSON.stringify({
        event: 'plugin_review_approved',
        pluginId: 'io.kepcup/demo-plugin',
        pluginName: '示例插件',
        version: '0.1.0',
        reviewId: 'rev-1',
        approvedAt: '2027-01-01T15:39:00Z',
      }),
      ...overrides,
    };
  }

  afterEach(() => {
    pluginNoticeMocks.market = [];
    mocks.chat.sync.mockResolvedValue(undefined);
    mocks.chat.getConversations.mockResolvedValue({ conversations: [] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: null, members: [] });
    mocks.chat.getMessages.mockResolvedValue({ items: [], hasMore: false });
    delete (mocks.chat as Record<string, unknown>).syncConversation;
  });

  it('增量同步收到官方审核通过消息：loadMarket(true) + kick，市场仍缺条目时 searchMarket 兜底', async () => {
    const conv = officialConversation();
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: conv, members: [] });
    const state = await readyState();
    try {
      pluginNoticeMocks.loadMarket.mockClear();
      pluginNoticeMocks.kick.mockClear();
      pluginNoticeMocks.searchMarket.mockClear();
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 9,
        messages: [approvalMessage()],
        metadataChanged: false,
      });
      await state.triggerSync();
      await tick();
      expect(pluginNoticeMocks.loadMarket).toHaveBeenCalledTimes(1);
      expect(pluginNoticeMocks.loadMarket).toHaveBeenCalledWith(true);
      expect(pluginNoticeMocks.kick).toHaveBeenCalledTimes(1);
      expect(pluginNoticeMocks.searchMarket).toHaveBeenCalledTimes(1);
      expect(pluginNoticeMocks.searchMarket).toHaveBeenCalledWith('io.kepcup/demo-plugin');
    } finally {
      await cleanupState(state);
    }
  });

  it('loadMarket(true) 后市场已有该插件：不再调用 searchMarket', async () => {
    const conv = officialConversation();
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: conv, members: [] });
    const state = await readyState();
    try {
      pluginNoticeMocks.loadMarket.mockClear();
      pluginNoticeMocks.kick.mockClear();
      pluginNoticeMocks.searchMarket.mockClear();
      pluginNoticeMocks.loadMarket.mockImplementationOnce(async () => {
        pluginNoticeMocks.market = [{ id: 'io.kepcup/demo-plugin' }];
      });
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 1,
        resynced: false,
        cursor: 9,
        messages: [approvalMessage()],
        metadataChanged: false,
      });
      await state.triggerSync();
      await tick();
      expect(pluginNoticeMocks.loadMarket).toHaveBeenCalledWith(true);
      expect(pluginNoticeMocks.kick).toHaveBeenCalledTimes(1);
      expect(pluginNoticeMocks.searchMarket).not.toHaveBeenCalled();
    } finally {
      await cleanupState(state);
    }
  });

  it('同一官方消息在后续同步重放时只触发一次刷新', async () => {
    const conv = officialConversation();
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: conv, members: [] });
    const state = await readyState();
    try {
      pluginNoticeMocks.loadMarket.mockClear();
      const approval = approvalMessage();
      const syncPayload = {
        appliedEvents: 1,
        resynced: false,
        cursor: 9,
        messages: [approval],
        metadataChanged: false,
      };
      mocks.chat.sync.mockResolvedValueOnce(syncPayload);
      await state.triggerSync();
      await tick();
      mocks.chat.sync.mockResolvedValueOnce({ ...syncPayload, cursor: 10 });
      await state.triggerSync();
      await tick();
      expect(pluginNoticeMocks.loadMarket).toHaveBeenCalledTimes(1);
      expect(pluginNoticeMocks.kick).toHaveBeenCalledTimes(1);
    } finally {
      await cleanupState(state);
    }
  });

  it('resync 全量重建后补扫官方会话本次新增的消息并触发刷新', async () => {
    let conversations = [officialConversation({ lastSeq: 5 })];
    mocks.chat.getConversations.mockImplementation(async () => ({ conversations }));
    mocks.chat.getConversation.mockImplementation(async () => ({
      conversation: conversations[0] ?? null,
      members: [],
    }));
    const state = await readyState();
    try {
      pluginNoticeMocks.loadMarket.mockClear();
      pluginNoticeMocks.kick.mockClear();
      conversations = [officialConversation({ lastSeq: 6, lastMessageId: 'm-approval' })];
      const approval = approvalMessage();
      mocks.chat.getMessages.mockImplementation(async (input) => {
        const { afterSeq } = input as { afterSeq?: number };
        if (afterSeq !== undefined) return { items: [approval], hasMore: false };
        return { items: [], hasMore: false };
      });
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 0,
        resynced: true,
        cursor: 11,
        messages: [],
        metadataChanged: true,
      });
      await state.triggerSync();
      await tick();
      expect(mocks.chat.getMessages).toHaveBeenCalledWith({
        conversationId: 'conv-official',
        afterSeq: 5,
        limit: 100,
      });
      expect(pluginNoticeMocks.loadMarket).toHaveBeenCalledTimes(1);
      expect(pluginNoticeMocks.loadMarket).toHaveBeenCalledWith(true);
      expect(pluginNoticeMocks.kick).toHaveBeenCalledTimes(1);
    } finally {
      await cleanupState(state);
    }
  });

  it('resync 后官方会话 lastSeq 未变（历史旧消息）：不扫描也不触发刷新', async () => {
    const conv = officialConversation({ lastSeq: 5 });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: conv, members: [] });
    mocks.chat.getMessages.mockResolvedValue({
      items: [approvalMessage({ seq: 5, messageId: 'm-old-approval' })],
      hasMore: false,
    });
    const state = await readyState();
    try {
      pluginNoticeMocks.loadMarket.mockClear();
      pluginNoticeMocks.kick.mockClear();
      mocks.chat.getMessages.mockClear();
      mocks.chat.sync.mockResolvedValueOnce({
        appliedEvents: 0,
        resynced: true,
        cursor: 11,
        messages: [],
        metadataChanged: true,
      });
      await state.triggerSync();
      await tick();
      const scannedAfterSeq = mocks.chat.getMessages.mock.calls.some(
        ([input]) => (input as { afterSeq?: number }).afterSeq !== undefined,
      );
      expect(scannedAfterSeq).toBe(false);
      expect(pluginNoticeMocks.loadMarket).not.toHaveBeenCalled();
      expect(pluginNoticeMocks.kick).not.toHaveBeenCalled();
    } finally {
      await cleanupState(state);
    }
  });

  it('打开官方会话拉到的新增审核通过消息触发刷新，历史旧消息不重复触发', async () => {
    const conv = officialConversation({ lastSeq: 5 });
    mocks.chat.getConversations.mockResolvedValue({ conversations: [conv] });
    mocks.chat.getConversation.mockResolvedValue({ conversation: conv, members: [] });
    const state = await readyState();
    try {
      pluginNoticeMocks.loadMarket.mockClear();
      pluginNoticeMocks.kick.mockClear();
      const syncConversation = vi.fn(async () => ({ fetched: 1 }));
      (mocks.chat as Record<string, unknown>).syncConversation = syncConversation;
      const old = approvalMessage({ seq: 5, messageId: 'm-old-approval', localId: 'l-old' });
      const fresh = approvalMessage({ seq: 6 });
      mocks.chat.getMessages.mockResolvedValue({ items: [old, fresh], hasMore: false });
      await state.selectConversation('conv-official');
      await tick();
      expect(syncConversation).toHaveBeenCalledWith({ conversationId: 'conv-official' });
      expect(pluginNoticeMocks.loadMarket).toHaveBeenCalledTimes(1);
      expect(pluginNoticeMocks.loadMarket).toHaveBeenCalledWith(true);
      expect(pluginNoticeMocks.kick).toHaveBeenCalledTimes(1);
    } finally {
      await cleanupState(state);
    }
  });
});
