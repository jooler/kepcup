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
  parseChatError: (error: unknown) => ({
    code: null,
    message: error instanceof Error ? error.message : String(error),
  }),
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
