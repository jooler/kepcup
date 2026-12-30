import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type {
  ConversationRecord,
  ImContact,
  ImMessageSearchHit,
  ImMessageSearchResult,
  ImUserSummary,
  MemberRecord,
} from '@kepcup/chat-store';
import {
  CONNECT_MEMBER_CAP,
  CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS,
  CONNECT_MESSAGE_SEARCH_MAX_LENGTH,
  CONNECT_USER_SEARCH_DEBOUNCE_MS,
  CONNECT_USER_SEARCH_MAX_LENGTH,
  ConnectMessageSearchController,
  ConnectUserSearchController,
  buildDirectConversationMap,
  classifyConnectMessageSearchError,
  connectErrorCode,
  connectMessageHitTitle,
  connectMessageSearchGate,
  connectMessageSearchRequest,
  connectSearchQueryLength,
  matchConnectLocals,
  mergeConnectUserHits,
  type ConnectMessageSearchResultState,
} from './connect-search';

function convo(
  conversationId: string,
  overrides: Partial<ConversationRecord> = {},
): ConversationRecord {
  return {
    conversationId,
    type: 'direct',
    title: '',
    avatarUrl: null,
    ownerUserId: null,
    announcement: null,
    status: 'active',
    lastSeq: 1,
    lastMessageAt: 1_000,
    lastMessageId: null,
    lastReadSeq: 0,
    unreadCount: 0,
    mutedUntil: null,
    syncedSeq: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function member(
  conversationId: string,
  userId: string,
  displayName: string | null,
  overrides: Partial<MemberRecord> = {},
): MemberRecord {
  return {
    conversationId,
    userId,
    role: 'member',
    status: 'active',
    displayName,
    avatarUrl: null,
    lastReadSeq: 0,
    joinedAt: 1_000,
    ...overrides,
  };
}

function user(userId: string, displayName: string, avatarUrl: string | null = null): ImUserSummary {
  return { userId, displayName, avatarUrl };
}

describe('matchConnectLocals：真人成员 + 群聊名称', () => {
  const conversations = [
    convo('c_direct', { type: 'direct' }),
    convo('c_group', { type: 'group', title: '家庭群' }),
    convo('c_self', { type: 'self' }),
    convo('c_other', { type: 'group', title: '工作群' }),
  ];
  const membersByConversation = {
    c_direct: [member('c_direct', 'u_me', '彭飞'), member('c_direct', 'u_peer', '张三')],
    c_group: [member('c_group', 'u_me', '彭飞'), member('c_group', 'u_peer', '张三')],
    c_self: [member('c_self', 'u_me', '彭飞')],
    c_other: [member('c_other', 'u_me', '彭飞'), member('c_other', 'u_other', '李四')],
  };
  const base = {
    conversations,
    membersByConversation,
    selfUserId: 'u_me',
    selfDisplayName: '彭飞',
  };

  test('成员命中：去重并按成员所在 1:1 会话回填 conversationId', () => {
    const result = matchConnectLocals({ ...base, query: '张' });
    expect(result.members).toEqual([
      {
        userId: 'u_peer',
        displayName: '张三',
        avatarUrl: null,
        conversationId: 'c_direct',
        isSelf: false,
      },
    ]);
    expect(result.groups).toEqual([]);
    // 大小写不敏感（拉丁字母）。
    const lower = matchConnectLocals({ ...base, query: 'zhang' });
    expect(lower.members).toEqual([]);
  });

  test('自己命中：isSelf=true、conversationId 指向自我会话；displayName 用自己名字', () => {
    const result = matchConnectLocals({ ...base, query: '彭飞' });
    expect(result.members).toEqual([
      {
        userId: 'u_me',
        displayName: '彭飞',
        avatarUrl: null,
        conversationId: 'c_self',
        isSelf: true,
      },
    ]);
    expect(result.groups).toEqual([]);
  });

  test('群聊名称命中：只匹配群聊标题，忽略单聊 / 自我会话标题', () => {
    const result = matchConnectLocals({ ...base, query: '家庭' });
    expect(result.groups).toEqual([
      { conversationId: 'c_group', title: '家庭群', avatarUrl: null },
    ]);
    expect(result.members).toEqual([]);
    // 空查询不给结果。
    expect(matchConnectLocals({ ...base, query: '   ' })).toEqual({ members: [], groups: [] });
  });

  test('成员快照 displayName 为空但有通讯录备注名：按备注名匹配并展示备注名；两者都空才跳过', () => {
    const contacts: ImContact[] = [
      {
        userId: 'u_blank',
        displayName: '',
        avatarUrl: null,
        remark: '老备注',
        remarkAvatar: null,
        tags: [],
        blocked: false,
        isSelf: false,
        updatedAt: null,
      },
      {
        userId: 'u_empty',
        displayName: '',
        avatarUrl: null,
        remark: '',
        remarkAvatar: null,
        tags: [],
        blocked: false,
        isSelf: false,
        updatedAt: null,
      },
    ];
    const result = matchConnectLocals({
      conversations: [convo('c_direct')],
      membersByConversation: {
        c_direct: [
          member('c_direct', 'u_me', '彭飞'),
          member('c_direct', 'u_blank', ''),
          member('c_direct', 'u_empty', ''),
        ],
      },
      selfUserId: 'u_me',
      selfDisplayName: '彭飞',
      contacts,
      query: '老备',
    });
    expect(result.members).toEqual([
      {
        userId: 'u_blank',
        displayName: '老备注',
        avatarUrl: null,
        conversationId: 'c_direct',
        isSelf: false,
      },
    ]);
    const nothing = matchConnectLocals({
      conversations: [convo('c_direct')],
      membersByConversation: {
        c_direct: [member('c_direct', 'u_me', '彭飞'), member('c_direct', 'u_empty', '')],
      },
      selfUserId: 'u_me',
      selfDisplayName: '彭飞',
      contacts,
      query: 'u_empty',
    });
    expect(nothing.members).toEqual([]);
  });

  test('成员表缺自己名字时回落到账号 displayName', () => {
    const result = matchConnectLocals({
      conversations: [convo('c_self', { type: 'self' })],
      membersByConversation: {},
      selfUserId: 'u_me',
      selfDisplayName: '账号名',
      query: '账号',
    });
    expect(result.members).toEqual([
      {
        userId: 'u_me',
        displayName: '账号名',
        avatarUrl: null,
        conversationId: 'c_self',
        isSelf: true,
      },
    ]);
  });
});

describe('mergeConnectUserHits：本地 + 服务端结果合并', () => {
  test('远程命中已有 1:1 时按 directByUser 回填 conversationId；本地命中仍在前', () => {
    const conversations = [convo('c_direct'), convo('c_group', { type: 'group', title: '家庭群' })];
    const membersByConversation = {
      c_direct: [member('c_direct', 'u_me', '彭飞'), member('c_direct', 'u_peer', '张三')],
    };
    const directByUser = buildDirectConversationMap(conversations, membersByConversation, 'u_me');
    expect(directByUser.get('u_peer')).toBe('c_direct');
    const local = [
      {
        userId: 'u_peer',
        displayName: '张三',
        avatarUrl: null,
        conversationId: 'c_direct',
        isSelf: false,
      },
    ];
    const merged = mergeConnectUserHits(
      local,
      [user('u_peer', '张三'), user('u_new', '新人'), user('u_self', '彭飞')],
      directByUser,
    );
    expect(merged.map((item) => [item.userId, item.conversationId])).toEqual([
      ['u_peer', 'c_direct'],
      ['u_new', null],
      ['u_self', null],
    ]);
  });

  test('远程命中套用通讯录备注名与备注头像；自己条目忽略备注名', () => {
    const contacts: ImContact[] = [
      {
        userId: 'u_r',
        displayName: '原始名',
        avatarUrl: null,
        remark: '备注名',
        remarkAvatar: 'data:image/png;base64,YQ==',
        tags: [],
        blocked: false,
        isSelf: false,
        updatedAt: null,
      },
      {
        userId: 'u_me',
        displayName: '我',
        avatarUrl: null,
        remark: '不能对自己生效',
        remarkAvatar: null,
        tags: [],
        blocked: false,
        isSelf: true,
        updatedAt: null,
      },
    ];
    const merged = mergeConnectUserHits(
      [],
      [user('u_r', '原始名'), user('u_me', '我')],
      null,
      contacts,
      'u_me',
    );
    expect(merged[0]).toMatchObject({
      userId: 'u_r',
      displayName: '备注名',
      avatarUrl: 'data:image/png;base64,YQ==',
    });
    expect(merged[1]).toMatchObject({ userId: 'u_me', displayName: '我' });
  });

  test('按 userId 去重、本地在前、封顶 CONNECT_MEMBER_CAP', () => {
    const local = [
      {
        userId: 'u_peer',
        displayName: '张三',
        avatarUrl: null,
        conversationId: 'c_direct',
        isSelf: false,
      },
    ];
    const remote = [
      user('u_peer', '张三'),
      ...Array.from({ length: 10 }, (_, index) => user(`u_r${index}`, `远程${index}`)),
    ];
    const merged = mergeConnectUserHits(local, remote);
    expect(merged).toHaveLength(CONNECT_MEMBER_CAP);
    expect(merged[0]).toMatchObject({ userId: 'u_peer', conversationId: 'c_direct' });
    const ids = merged.map((item) => item.userId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(merged.some((item) => item.conversationId === null && item.userId === 'u_r0')).toBe(
      true,
    );
  });
});

describe('ConnectUserSearchController：远程用户搜索防抖与代次丢弃', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('短于 2 字符不发请求并立即清空；≥2 字符防抖后发起', async () => {
    const search = vi.fn(async () => [user('u_1', '张三')]);
    const results: Array<{ query: string; users: ImUserSummary[] }> = [];
    const pending: boolean[] = [];
    const controller = new ConnectUserSearchController({
      search,
      onResult: (result) => results.push(result),
      onPendingChange: (value) => pending.push(value),
    });
    controller.update('张');
    expect(search).not.toHaveBeenCalled();
    expect(results.at(-1)).toEqual({ query: '', users: [] });
    // 初始即未在搜索：短查询不产生 pending 变化。
    expect(pending).toEqual([]);

    controller.update('张三');
    expect(pending.at(-1)).toBe(true);
    await vi.advanceTimersByTimeAsync(CONNECT_USER_SEARCH_DEBOUNCE_MS - 1);
    expect(search).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(search).toHaveBeenCalledWith('张三');
    expect(results.at(-1)).toEqual({ query: '张三', users: [user('u_1', '张三')] });
    expect(pending.at(-1)).toBe(false);
    controller.dispose();
  });

  test('慢响应晚到不覆盖新查询结果；请求失败按空结果收尾', async () => {
    let resolveFirst: (users: ImUserSummary[]) => void = () => undefined;
    const search = vi
      .fn<(query: string) => Promise<ImUserSummary[]>>()
      .mockImplementationOnce(
        () =>
          new Promise<ImUserSummary[]>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(async () => [user('u_new', '新结果')])
      .mockImplementationOnce(async () => {
        throw new Error('boom');
      });
    const results: Array<{ query: string; users: ImUserSummary[] }> = [];
    const controller = new ConnectUserSearchController({
      search,
      onResult: (result) => results.push(result),
    });
    controller.update('张三');
    await vi.advanceTimersByTimeAsync(CONNECT_USER_SEARCH_DEBOUNCE_MS);
    // 第一条查询仍在途时用户改成第二条：旧响应必须被丢弃。
    controller.update('李四');
    await vi.advanceTimersByTimeAsync(CONNECT_USER_SEARCH_DEBOUNCE_MS);
    expect(results.at(-1)).toEqual({ query: '李四', users: [user('u_new', '新结果')] });
    resolveFirst([user('u_old', '旧结果')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(results.at(-1)).toEqual({ query: '李四', users: [user('u_new', '新结果')] });

    controller.update('王五');
    await vi.advanceTimersByTimeAsync(CONNECT_USER_SEARCH_DEBOUNCE_MS);
    expect(results.at(-1)).toEqual({ query: '王五', users: [] });
    controller.dispose();
  });

  test('按 Unicode 码点计长度：单个 emoji 不足 2 个码点不发请求，两个 emoji 正常发起', async () => {
    const search = vi.fn(async () => [user('u_1', '😀😀')]);
    const results: Array<{ query: string; users: ImUserSummary[] }> = [];
    const controller = new ConnectUserSearchController({
      search,
      onResult: (result) => results.push(result),
    });
    expect(connectSearchQueryLength('😀')).toBe(1);
    controller.update('😀');
    expect(search).not.toHaveBeenCalled();
    expect(results.at(-1)).toEqual({ query: '', users: [] });
    controller.update('😀😀');
    await vi.advanceTimersByTimeAsync(CONNECT_USER_SEARCH_DEBOUNCE_MS);
    expect(search).toHaveBeenCalledWith('😀😀');
    expect(results.at(-1)).toEqual({ query: '😀😀', users: [user('u_1', '😀😀')] });
    controller.dispose();
  });

  test('超过 32 个码点（含 emoji 计 1）不发请求，避免服务端 400 被静默吞掉', async () => {
    expect(CONNECT_USER_SEARCH_MAX_LENGTH).toBe(32);
    const search = vi.fn(async () => [user('u_1', '张三')]);
    const results: Array<{ query: string; users: ImUserSummary[] }> = [];
    const controller = new ConnectUserSearchController({
      search,
      onResult: (result) => results.push(result),
    });
    controller.update('a'.repeat(33));
    await vi.advanceTimersByTimeAsync(CONNECT_USER_SEARCH_DEBOUNCE_MS);
    expect(search).not.toHaveBeenCalled();
    expect(results.at(-1)).toEqual({ query: '', users: [] });
    // 32 个 emoji 在 UTF-16 里是 64，但按码点是 32 个，应合法发起。
    const emojis = '😀'.repeat(32);
    controller.update(emojis);
    await vi.advanceTimersByTimeAsync(CONNECT_USER_SEARCH_DEBOUNCE_MS);
    expect(search).toHaveBeenCalledWith(emojis);
    controller.dispose();
  });
});

function hit(overrides: Partial<ImMessageSearchHit> = {}): ImMessageSearchHit {
  return {
    conversationId: 'conv-1',
    conversationType: 'direct',
    conversationTitle: '张三',
    messageId: 'm-1',
    seq: 7,
    snippet: '…你好…',
    senderUserId: 'u-peer',
    senderDisplayName: '张三',
    createdAt: '2026-12-29T00:00:00.000Z',
    ...overrides,
  };
}

describe('ConnectMessageSearchController：服务端真人消息搜索', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('空查询立即清空不发请求；1 个码点即可发；trim 后保留 + 前缀', async () => {
    const search = vi.fn(async (_q: string, _limit: number) => ({
      items: [hit()],
      nextCursor: null,
    }));
    const results: ConnectMessageSearchResultState[] = [];
    const pending: boolean[] = [];
    const controller = new ConnectMessageSearchController({
      search,
      onResult: (result) => results.push(result),
      onPendingChange: (value) => pending.push(value),
    });
    controller.update('   ');
    expect(search).not.toHaveBeenCalled();
    expect(results.at(-1)).toEqual({ query: '', hits: [], nextCursor: null, error: null });
    expect(pending).toEqual([]);

    controller.update('好');
    expect(pending.at(-1)).toBe(true);
    await vi.advanceTimersByTimeAsync(CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS - 1);
    expect(search).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(search).toHaveBeenCalledWith('好', 20);
    expect(results.at(-1)?.hits).toEqual([hit()]);
    expect(pending.at(-1)).toBe(false);

    // 手机号样式的 `+` 前缀原样保留。
    controller.update('  +8613800000000  ');
    await vi.advanceTimersByTimeAsync(CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS);
    expect(search).toHaveBeenLastCalledWith('+8613800000000', 20);
    controller.dispose();
  });

  test('超过 100 个码点直接给 too-long 错误不发请求；100 个 emoji 合法', async () => {
    expect(CONNECT_MESSAGE_SEARCH_MAX_LENGTH).toBe(100);
    const search = vi.fn(async () => ({ items: [hit()], nextCursor: null }));
    const results: ConnectMessageSearchResultState[] = [];
    const controller = new ConnectMessageSearchController({
      search,
      onResult: (result) => results.push(result),
    });
    controller.update('a'.repeat(101));
    await vi.advanceTimersByTimeAsync(CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS);
    expect(search).not.toHaveBeenCalled();
    expect(results.at(-1)).toEqual({
      query: 'a'.repeat(101),
      hits: [],
      nextCursor: null,
      error: 'too-long',
    });

    const emojis = '😀'.repeat(100);
    controller.update(emojis);
    await vi.advanceTimersByTimeAsync(CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS);
    expect(search).toHaveBeenCalledWith(emojis, 20);
    controller.dispose();
  });

  test('慢响应晚到不覆盖新查询；错误按 429 / 能力缺失 / 通用失败归类', async () => {
    let resolveFirst: (result: ImMessageSearchResult) => void = () => undefined;
    const search = vi
      .fn<(query: string, limit: number) => Promise<ImMessageSearchResult>>()
      .mockImplementationOnce(
        () =>
          new Promise<ImMessageSearchResult>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error('slow'), { code: 'IM_RATE_LIMITED' });
      })
      .mockImplementationOnce(async () => {
        throw new Error('boom');
      });
    const results: ConnectMessageSearchResultState[] = [];
    const controller = new ConnectMessageSearchController({
      search,
      onResult: (result) => results.push(result),
    });
    controller.update('旧');
    await vi.advanceTimersByTimeAsync(CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS);
    controller.update('新');
    await vi.advanceTimersByTimeAsync(CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS);
    expect(results.at(-1)).toEqual({
      query: '新',
      hits: [],
      nextCursor: null,
      error: 'rate-limited',
    });
    resolveFirst({ items: [hit({ messageId: 'm-old' })], nextCursor: 'c9' });
    await vi.advanceTimersByTimeAsync(0);
    expect(results.at(-1)?.error).toBe('rate-limited');

    controller.update('坏');
    await vi.advanceTimersByTimeAsync(CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS);
    expect(results.at(-1)).toEqual({
      query: '坏',
      hits: [],
      nextCursor: null,
      error: 'failed',
    });
    controller.dispose();
  });
});

describe('connectMessageSearchGate：真人消息搜索可用性门控', () => {
  test('未就绪状态（idle / loading / unauthenticated / error）一律 skip，无论能力是否可用', () => {
    for (const status of ['idle', 'loading', 'unauthenticated', 'error'] as const) {
      expect(connectMessageSearchGate(status, true)).toBe('skip');
      expect(connectMessageSearchGate(status, false)).toBe('skip');
    }
  });

  test('ready 且缺能力 → unavailable；ready 且有能力 → search', () => {
    expect(connectMessageSearchGate('ready', false)).toBe('unavailable');
    expect(connectMessageSearchGate('ready', true)).toBe('search');
  });
});

describe('ConnectMessageSearchController + 门控：未就绪静默为空、缺能力提示重启', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 与 GlobalSearchDialog 共用同一个门控回调（connectMessageSearchRequest），不在测试里复刻门控分支。
  function gatedSearch(
    status: 'idle' | 'loading' | 'ready' | 'unauthenticated' | 'error',
    available: boolean,
    searchMessages: (query: string, limit: number) => Promise<ImMessageSearchResult>,
  ) {
    return connectMessageSearchRequest(() => ({
      status,
      searchMessagesAvailable: available,
      searchMessages,
    }));
  }

  test('unauthenticated：不调用 searchMessages，结果为空且 error=null（不弹重启提示）', async () => {
    const searchMessages = vi.fn(async () => ({ items: [hit()], nextCursor: null }));
    const results: ConnectMessageSearchResultState[] = [];
    const controller = new ConnectMessageSearchController({
      search: gatedSearch('unauthenticated', true, searchMessages),
      onResult: (result) => results.push(result),
    });
    controller.update('你好');
    await vi.advanceTimersByTimeAsync(CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS);
    expect(searchMessages).not.toHaveBeenCalled();
    expect(results.at(-1)).toEqual({ query: '你好', hits: [], nextCursor: null, error: null });
    controller.dispose();
  });

  test('idle / loading / error 同样 skip；ready 但无能力 → unavailable 错误', async () => {
    for (const status of ['idle', 'loading', 'error'] as const) {
      const searchMessages = vi.fn(async () => ({ items: [hit()], nextCursor: null }));
      const results: ConnectMessageSearchResultState[] = [];
      const controller = new ConnectMessageSearchController({
        search: gatedSearch(status, true, searchMessages),
        onResult: (result) => results.push(result),
      });
      controller.update('你好');
      await vi.advanceTimersByTimeAsync(CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS);
      expect(searchMessages).not.toHaveBeenCalled();
      expect(results.at(-1)).toEqual({ query: '你好', hits: [], nextCursor: null, error: null });
      controller.dispose();
    }

    const unavailableSearch = vi.fn(async () => ({ items: [hit()], nextCursor: null }));
    const unavailableResults: ConnectMessageSearchResultState[] = [];
    const controller = new ConnectMessageSearchController({
      search: gatedSearch('ready', false, unavailableSearch),
      onResult: (result) => unavailableResults.push(result),
    });
    controller.update('你好');
    await vi.advanceTimersByTimeAsync(CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS);
    expect(unavailableSearch).not.toHaveBeenCalled();
    expect(unavailableResults.at(-1)).toEqual({
      query: '你好',
      hits: [],
      nextCursor: null,
      error: 'unavailable',
    });
    controller.dispose();
  });

  test('每次调用读取当前状态：先未就绪 skip，状态变 ready 后再调用会正常搜索', async () => {
    const searchMessages = vi.fn(async () => ({ items: [hit()], nextCursor: null }));
    let status: 'idle' | 'loading' | 'ready' | 'unauthenticated' | 'error' = 'idle';
    const available = true;
    const search = connectMessageSearchRequest(() => ({
      status,
      searchMessagesAvailable: available,
      searchMessages,
    }));
    await expect(search('你好', 20)).resolves.toEqual({ items: [], nextCursor: null });
    expect(searchMessages).not.toHaveBeenCalled();
    status = 'ready';
    await expect(search('你好', 20)).resolves.toEqual({ items: [hit()], nextCursor: null });
    expect(searchMessages).toHaveBeenCalledWith('你好', 20);
  });

  test('ready 且有能力：正常调用 searchMessages 并返回命中', async () => {
    const searchMessages = vi.fn(async () => ({ items: [hit()], nextCursor: 'c2' }));
    const results: ConnectMessageSearchResultState[] = [];
    const controller = new ConnectMessageSearchController({
      search: gatedSearch('ready', true, searchMessages),
      onResult: (result) => results.push(result),
    });
    controller.update('你好');
    await vi.advanceTimersByTimeAsync(CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS);
    expect(searchMessages).toHaveBeenCalledWith('你好', 20);
    expect(results.at(-1)).toEqual({
      query: '你好',
      hits: [hit()],
      nextCursor: 'c2',
      error: null,
    });
    controller.dispose();
  });
});

describe('connectErrorCode / classifyConnectMessageSearchError / connectMessageHitTitle', () => {
  test('从 code、IPC JSON 错误载荷与 cause 链提取错误码并归类', () => {
    expect(connectErrorCode(Object.assign(new Error('x'), { code: 'IM_RATE_LIMITED' }))).toBe(
      'IM_RATE_LIMITED',
    );
    expect(connectErrorCode(new Error(JSON.stringify({ code: 'CHAT_NO_API', message: 'x' })))).toBe(
      'CHAT_NO_API',
    );
    expect(
      connectErrorCode(
        new Error('包装文本', {
          cause: Object.assign(new Error('inner'), { code: 'IM_DISABLED' }),
        }),
      ),
    ).toBe('IM_DISABLED');
    expect(connectErrorCode(new Error('plain'))).toBeNull();

    expect(
      classifyConnectMessageSearchError(Object.assign(new Error('x'), { code: 'IM_RATE_LIMITED' })),
    ).toBe('rate-limited');
    expect(
      classifyConnectMessageSearchError(Object.assign(new Error('x'), { code: 'CHAT_NO_API' })),
    ).toBe('unavailable');
    expect(
      classifyConnectMessageSearchError(Object.assign(new Error('x'), { code: 'IM_DISABLED' })),
    ).toBe('unavailable');
    expect(classifyConnectMessageSearchError(new Error('boom'))).toBe('failed');
  });

  test('命中标题：服务端 title 优先，空串时回退本地标题', () => {
    expect(connectMessageHitTitle(hit({ conversationTitle: ' 测试群 ' }), '本地标题')).toBe(
      '测试群',
    );
    expect(connectMessageHitTitle(hit({ conversationTitle: '   ' }), ' 本地标题 ')).toBe(
      '本地标题',
    );
    expect(connectMessageHitTitle(hit({ conversationTitle: '' }), null)).toBe('');
  });
});
