import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '$lib/i18n';
import type { ImContact, ImFriendRequest } from '@kepcup/chat-store';

/**
 * Connect 切号 / 退出登录时通讯录与好友请求的复位（3b4aa924 复审 I-1）：
 * - `connectIm.restart()` 统一触发账号级状态复位（connectContacts / connectFriendRequests）；
 * - 登出后真人联系人计数不显示旧账号数字、状态回到可预载的 idle；
 * - A 账号已就绪 → 切 B 账号：restart 复位后预载真正重拉，列表与计数换成 B 的数据；
 * - 启动 effect 与 ready/syncRevision effect 并发预载不会重复请求。
 */
const mocks = vi.hoisted(() => {
  type Account = {
    authenticated: boolean;
    user: {
      userId: string;
      displayName: string;
      avatarUrl?: string | null;
      bio?: string | null;
      phoneMasked?: string | null;
    } | null;
  };
  const server = {
    account: {
      authenticated: true,
      user: { userId: 'u-a', displayName: '甲' },
    } as Account,
    contacts: [] as ImContact[],
    friendRequests: [] as ImFriendRequest[],
  };
  const chat = {
    open: vi.fn(async () => ({})),
    logout: vi.fn(async () => ({ ok: true })),
    realtimeStop: vi.fn(async () => ({ ok: true })),
    realtimeStart: vi.fn(async () => ({ ok: true })),
    onSyncHint: vi.fn(() => () => {}),
    onRealtimeStatus: vi.fn(() => () => {}),
    getConversations: vi.fn(async () => ({ conversations: [] })),
    getMessages: vi.fn(async () => ({ items: [], hasMore: false })),
    getConversation: vi.fn(async () => ({ conversation: null, members: [] })),
    refreshConversation: vi.fn(async () => ({ conversation: null, members: [] })),
    updateSelfProfile: vi.fn(async () => ({ updated: 1 })),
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
    sync: vi.fn(async () => ({})),
    markRead: vi.fn(async (input: { conversationId: string; seq: number }) => ({
      lastReadSeq: input.seq,
    })),
    flushPendingActions: vi.fn(async () => ({ done: 0, dropped: 0, retried: 0 })),
    flushOutbox: vi.fn(async () => ({ sent: 0, failed: 0, retried: 0 })),
    listImContacts: vi.fn(async () => ({
      items: server.contacts,
      pendingRequestCount: 0,
    })),
    listImFriendRequests: vi.fn(async () => ({
      received: server.friendRequests,
      sent: [],
      pendingCount: server.friendRequests.length,
    })),
  };
  const accountApi = {
    status: vi.fn(async () => server.account),
  };
  return { server, chat, accountApi };
});

vi.mock('$lib/features/connect-im/platform-chat', () => ({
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

vi.mock('$lib/features/connect-account/platform-connect-account', () => ({
  getConnectAccountApi: () => mocks.accountApi,
  parseConnectAccountError: (error: unknown) => ({
    code: null,
    message: error instanceof Error ? error.message : String(error),
  }),
}));

const { connectIm } = await import('$lib/features/connect-im/connect-im.svelte');
const { connectContacts } = await import('./connect-contacts.svelte');
const { connectFriendRequests, refreshFriendRequestsAndContacts } =
  await import('./connect-friend-requests.svelte');
const { preloadContactGroups } = await import('./contacts-preload');
const { contactTabCount } = await import('./contacts-tabs');
const { registerConnectAccountReset, resetConnectAccountScopedState } =
  await import('$lib/features/connect-im/connect-account-reset');

function contact(
  userId: string,
  displayName: string,
  overrides: Partial<ImContact> = {},
): ImContact {
  return {
    userId,
    displayName,
    avatarUrl: null,
    remark: '',
    remarkAvatar: null,
    tags: [],
    blocked: false,
    isSelf: false,
    updatedAt: null,
    ...overrides,
  };
}

function friendRequest(id: string, requesterId: string): ImFriendRequest {
  return {
    id,
    requester: { userId: requesterId, displayName: requesterId, avatarUrl: null },
    addressee: { userId: 'me', displayName: 'me', avatarUrl: null },
    message: '',
    status: 'pending',
    createdAt: '2026-12-30T00:00:00Z',
    updatedAt: '2026-12-30T00:00:00Z',
    respondedAt: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  i18n.setLocale('zh-CN');
  mocks.server.account = {
    authenticated: true,
    user: { userId: 'u-a', displayName: '甲' },
  };
  mocks.server.contacts = [contact('u-a', '甲', { isSelf: true }), contact('u-peer-a', '张三')];
  mocks.server.friendRequests = [];
});

afterEach(async () => {
  // 停掉定时器并把共享单例复位回未登录态（避免测试间残留状态）。
  mocks.server.account = { authenticated: false, user: null };
  await connectIm.restart();
});

describe('Connect 切号 / 登出复位通讯录与好友请求', () => {
  it('启动 effect 与 ready/syncRevision effect 并发预载：不重复请求，列表与计数就绪', async () => {
    await connectIm.init();
    expect(connectIm.status).toBe('ready');

    await Promise.all([
      preloadContactGroups(),
      preloadContactGroups(),
      refreshFriendRequestsAndContacts(connectFriendRequests, connectContacts),
    ]);

    expect(mocks.chat.listImContacts).toHaveBeenCalledTimes(1);
    expect(mocks.chat.listImFriendRequests).toHaveBeenCalledTimes(1);
    expect(connectContacts.status).toBe('ready');
    expect(connectContacts.contacts.map((item) => item.userId)).toEqual(['u-a', 'u-peer-a']);
    expect(connectFriendRequests.status).toBe('ready');
  });

  it('登出：复位两个 store，真人联系人计数隐藏、旧账号数据不残留', async () => {
    await connectIm.init();
    await preloadContactGroups();
    expect(connectContacts.status).toBe('ready');
    expect(
      contactTabCount(connectContacts.status === 'ready', connectContacts.contacts.length),
    ).toBe(2);
    expect(connectFriendRequests.status).toBe('ready');

    mocks.server.account = { authenticated: false, user: null };
    await connectIm.restart();

    expect(connectIm.status).toBe('unauthenticated');
    expect(connectContacts.status).toBe('idle');
    expect(connectContacts.contacts).toEqual([]);
    expect(
      contactTabCount(connectContacts.status === 'ready', connectContacts.contacts.length),
    ).toBeUndefined();
    expect(connectFriendRequests.status).toBe('idle');
    expect(connectFriendRequests.received).toEqual([]);
    expect(connectFriendRequests.unseenCount).toBe(0);
    // 登出后不再为旧账号自动拉取。
    expect(mocks.chat.listImContacts).toHaveBeenCalledTimes(1);
  });

  it('A 账号就绪 → 切 B 账号：restart 复位旧数据，预载真正重拉并换成 B 的联系人与计数', async () => {
    await connectIm.init();
    await preloadContactGroups();
    expect(connectContacts.contacts.map((item) => item.userId)).toEqual(['u-a', 'u-peer-a']);
    expect(mocks.chat.listImContacts).toHaveBeenCalledTimes(1);

    mocks.server.account = {
      authenticated: true,
      user: { userId: 'u-b', displayName: '乙' },
    };
    mocks.server.contacts = [
      contact('u-b', '乙', { isSelf: true }),
      contact('u-peer-b1', '李四'),
      contact('u-peer-b2', '王五'),
    ];
    mocks.server.friendRequests = [friendRequest('fr-b', 'u-peer-b1')];

    await connectIm.restart();

    expect(connectIm.status).toBe('ready');
    expect(connectIm.selfUserId).toBe('u-b');
    // restart 已复位旧账号数据：预载前不显示 A 的数据。
    expect(connectContacts.status).toBe('idle');
    expect(connectContacts.contacts).toEqual([]);
    expect(connectFriendRequests.status).toBe('idle');
    expect(connectFriendRequests.received).toEqual([]);

    await preloadContactGroups();

    expect(mocks.chat.listImContacts).toHaveBeenCalledTimes(2);
    expect(connectContacts.status).toBe('ready');
    expect(connectContacts.contacts.map((item) => item.userId)).toEqual([
      'u-b',
      'u-peer-b1',
      'u-peer-b2',
    ]);
    expect(
      contactTabCount(connectContacts.status === 'ready', connectContacts.contacts.length),
    ).toBe(3);
    expect(mocks.chat.listImFriendRequests).toHaveBeenCalledTimes(2);
    expect(connectFriendRequests.status).toBe('ready');
    expect(connectFriendRequests.received.map((item) => item.id)).toEqual(['fr-b']);
    expect(connectFriendRequests.unseenCount).toBe(1);
  });

  it('复位登记处：单个回调抛错不阻断其它回调与账号重建', async () => {
    const good = vi.fn();
    const offBad = registerConnectAccountReset(() => {
      throw new Error('boom');
    });
    const offGood = registerConnectAccountReset(good);
    try {
      resetConnectAccountScopedState();
      expect(good).toHaveBeenCalledTimes(1);

      await connectIm.restart();
      expect(good).toHaveBeenCalledTimes(2);
    } finally {
      offBad();
      offGood();
    }
  });
});
