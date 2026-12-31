import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImFriendRequest, ImFriendRequestListResult } from '@kepcup/chat-store';
import { i18n } from '$lib/i18n';
import type { PlatformChatApi } from '$lib/features/connect-im/platform-chat';
import {
  ConnectFriendRequestsState,
  FRIEND_REQUEST_SEEN_STORAGE_KEY,
  friendRequestErrorText,
  refreshFriendRequestsAndContacts,
  type ConnectFriendRequestsDeps,
  type StorageLike,
} from './connect-friend-requests.svelte';
import {
  friendRequestDialogShouldAutoClose,
  friendRequestStackSnapshot,
} from './connect-friend-request-stack';

const ME = { userId: 'u-me', displayName: '我自己', avatarUrl: null };
const PEER = { userId: 'u-peer', displayName: '张三', avatarUrl: null };

function request(overrides: Partial<ImFriendRequest> = {}): ImFriendRequest {
  return {
    id: 'fr-1',
    requester: PEER,
    addressee: ME,
    message: '',
    status: 'pending',
    createdAt: '2026-12-29T10:00:00Z',
    updatedAt: '2026-12-29T10:00:00Z',
    respondedAt: null,
    ...overrides,
  };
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

function makeApi(overrides: Partial<Record<string, unknown>> = {}): PlatformChatApi {
  return {
    listImFriendRequests: vi.fn(async () => ({
      received: [],
      sent: [],
      pendingCount: 0,
    })),
    createImFriendRequest: vi.fn(async (input: { targetUserId: string; message?: string }) =>
      request({
        id: 'fr-created',
        requester: ME,
        addressee: { userId: input.targetUserId, displayName: '张三', avatarUrl: null },
        message: input.message ?? '',
      }),
    ),
    acceptImFriendRequest: vi.fn(async (input: { requestId: string }) =>
      request({ id: input.requestId, status: 'accepted', respondedAt: '2026-12-29T10:01:00Z' }),
    ),
    rejectImFriendRequest: vi.fn(async (input: { requestId: string }) =>
      request({ id: input.requestId, status: 'rejected', respondedAt: '2026-12-29T10:02:00Z' }),
    ),
    ...overrides,
  } as unknown as PlatformChatApi;
}

function memoryStorage(initial: Record<string, string> = {}): StorageLike & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function makeDeps(
  api: PlatformChatApi | null,
  prepare: ConnectFriendRequestsDeps['prepare'] = async () => 'ready',
  storage: StorageLike | null = null,
): ConnectFriendRequestsDeps {
  return { api: () => api, prepare, storage: () => storage };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  i18n.setLocale('zh-CN');
  vi.clearAllMocks();
});

describe('ConnectFriendRequestsState（好友请求 / 角标）', () => {
  it('加载待处理请求：规范化 received / sent / pendingCount', async () => {
    const received = request();
    const sent = request({
      id: 'fr-sent',
      requester: ME,
      addressee: PEER,
    });
    const api = makeApi({
      listImFriendRequests: vi.fn(async () => ({
        received: [received],
        sent: [sent],
        pendingCount: 1,
      })),
    });
    const state = new ConnectFriendRequestsState(makeDeps(api));
    await state.load();
    expect(state.status).toBe('ready');
    expect(state.received.map((item) => item.id)).toEqual(['fr-1']);
    expect(state.sent.map((item) => item.id)).toEqual(['fr-sent']);
    expect(state.pendingCount).toBe(1);
    expect(state.unseenCount).toBe(1);
  });

  it('未登录 / 旧 preload 不可用 / 失败状态机', async () => {
    const unauth = new ConnectFriendRequestsState(
      makeDeps(makeApi(), async () => 'unauthenticated'),
    );
    await unauth.load();
    expect(unauth.status).toBe('unauthenticated');

    const unavailable = new ConnectFriendRequestsState(
      makeDeps(makeApi(), async () => 'unavailable'),
    );
    await unavailable.load();
    expect(unavailable.status).toBe('unavailable');

    const noApi = new ConnectFriendRequestsState(makeDeps(null));
    await noApi.load();
    expect(noApi.status).toBe('unavailable');

    const failing = new ConnectFriendRequestsState(
      makeDeps(
        makeApi({
          listImFriendRequests: vi.fn(async () => {
            throw new Error(JSON.stringify({ code: 'SERVER_DOWN', message: 'boom' }));
          }),
        }),
      ),
    );
    await failing.load();
    expect(failing.status).toBe('error');
    expect(failing.error).not.toBeNull();

    const notOpen = new ConnectFriendRequestsState(
      makeDeps(
        makeApi({
          listImFriendRequests: vi.fn(async () => {
            throw new Error(JSON.stringify({ code: 'CHAT_NOT_OPEN', message: 'not open' }));
          }),
        }),
      ),
    );
    await notOpen.load();
    expect(notOpen.status).toBe('unauthenticated');
  });

  it('乱序 load：过期响应直接丢弃，不覆盖新结果', async () => {
    const first = deferred<ImFriendRequestListResult>();
    const second = deferred<ImFriendRequestListResult>();
    const list = vi
      .fn<() => Promise<ImFriendRequestListResult>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const state = new ConnectFriendRequestsState(makeDeps(makeApi({ listImFriendRequests: list })));

    const load1 = state.load();
    await flush();
    const load2 = state.load();
    await flush();
    second.resolve({ received: [request({ id: 'new' })], sent: [], pendingCount: 1 });
    await load2;
    expect(state.received.map((item) => item.id)).toEqual(['new']);

    first.resolve({ received: [request({ id: 'old' })], sent: [], pendingCount: 1 });
    await load1;
    expect(state.received.map((item) => item.id)).toEqual(['new']);
  });

  it('发送好友请求：可选验证消息 trim；空消息不传 message；返回 accepted 时按自动同意返回', async () => {
    const api = makeApi();
    const state = new ConnectFriendRequestsState(makeDeps(api));
    await state.load();

    const created = await state.sendRequest('u-peer', '  你好  ');
    expect(created?.id).toBe('fr-created');
    expect(api.createImFriendRequest).toHaveBeenCalledWith({
      targetUserId: 'u-peer',
      message: '你好',
    });

    await state.sendRequest('u-peer', '   ');
    expect(api.createImFriendRequest).toHaveBeenLastCalledWith({ targetUserId: 'u-peer' });

    const acceptedApi = makeApi({
      createImFriendRequest: vi.fn(async (input: { targetUserId: string; message?: string }) => ({
        ...request({
          id: 'fr-accepted',
          requester: { userId: input.targetUserId, displayName: '张三', avatarUrl: null },
          addressee: ME,
          status: 'accepted',
        }),
      })),
    });
    const acceptedState = new ConnectFriendRequestsState(makeDeps(acceptedApi));
    await acceptedState.load();
    const accepted = await acceptedState.sendRequest('u-peer');
    expect(accepted?.status).toBe('accepted');
  });

  it('发送 / 同意 / 拒绝错误映射到中文提示；超长验证消息不发请求', async () => {
    const api = makeApi({
      createImFriendRequest: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'ALREADY_CONTACTS', message: 'x' }));
      }),
    });
    const state = new ConnectFriendRequestsState(makeDeps(api));
    await state.load();
    expect(await state.sendRequest('u-peer')).toBeNull();
    expect(state.lastError).toBe('对方已是你的联系人');

    expect(await state.sendRequest('u-peer', 'a'.repeat(201))).toBeNull();
    expect(api.createImFriendRequest).toHaveBeenCalledTimes(1);

    const blockedState = new ConnectFriendRequestsState(
      makeDeps(
        makeApi({
          acceptImFriendRequest: vi.fn(async () => {
            throw new Error(JSON.stringify({ code: 'CONTACT_BLOCKED', message: 'blocked' }));
          }),
        }),
      ),
    );
    await blockedState.load();
    expect(await blockedState.acceptRequest('fr-1')).toBe(false);
    // 同意被拉黑拦截用「无法同意」文案，不再复用发送场景的「无法发送好友请求」。
    expect(blockedState.lastError).toBe('存在拉黑关系，无法同意好友请求');
    expect(
      friendRequestErrorText(
        new Error(JSON.stringify({ code: 'CONTACT_BLOCKED' })),
        'contacts.errFriendRequestFailed',
      ),
    ).toBe('存在拉黑关系，无法发送好友请求');

    const handled = new ConnectFriendRequestsState(
      makeDeps(
        makeApi({
          rejectImFriendRequest: vi.fn(async () => {
            throw new Error(
              JSON.stringify({ code: 'FRIEND_REQUEST_ALREADY_HANDLED', message: 'handled' }),
            );
          }),
        }),
      ),
    );
    await handled.load();
    expect(await handled.rejectRequest('fr-1')).toBe(false);
    expect(handled.lastError).toBe('该好友请求已处理');

    expect(
      friendRequestErrorText(
        new Error(JSON.stringify({ code: 'USER_NOT_FOUND' })),
        'contacts.errFriendRequestFailed',
      ),
    ).toBe('用户不存在');
    expect(friendRequestErrorText(new Error('plain'), 'contacts.errFriendRequestFailed')).toBe(
      '好友请求操作失败',
    );
  });

  it('同意 / 拒绝：成功后移除该条并静默重拉；在途防重复点击', async () => {
    const first = request({ id: 'fr-1' });
    const second = request({
      id: 'fr-2',
      requester: { userId: 'u-3', displayName: '李四', avatarUrl: null },
    });
    let listCall = 0;
    const pending = deferred<ImFriendRequest>();
    const api = makeApi({
      listImFriendRequests: vi.fn(async () => {
        listCall += 1;
        return listCall === 1
          ? { received: [first, second], sent: [], pendingCount: 2 }
          : { received: [second], sent: [], pendingCount: 1 };
      }),
      acceptImFriendRequest: vi.fn(() => pending.promise),
    });
    const state = new ConnectFriendRequestsState(makeDeps(api));
    await state.load();
    expect(state.unseenCount).toBe(2);

    const accept = state.acceptRequest('fr-1');
    expect(state.isPending('fr-1', 'accept')).toBe(true);
    expect(await state.acceptRequest('fr-1')).toBe(false);
    expect(api.acceptImFriendRequest).toHaveBeenCalledTimes(1);
    pending.resolve({ ...first, status: 'accepted' });
    expect(await accept).toBe(true);
    expect(state.received.map((item) => item.id)).toEqual(['fr-2']);
    expect(state.pendingCount).toBe(1);
    expect(state.unseenCount).toBe(1);

    let rejectListCall = 0;
    const rejectApi = makeApi({
      listImFriendRequests: vi.fn(async () => {
        rejectListCall += 1;
        return rejectListCall === 1
          ? { received: [second], sent: [], pendingCount: 1 }
          : { received: [], sent: [], pendingCount: 0 };
      }),
    });
    const rejectState = new ConnectFriendRequestsState(makeDeps(rejectApi));
    await rejectState.load();
    expect(await rejectState.rejectRequest('fr-2')).toBe(true);
    expect(rejectState.received).toEqual([]);
    expect(rejectState.pendingCount).toBe(0);
  });

  it('叠加卡片状态：处理一张换下一张、最后一张自动关闭；失败保留可重试；在途禁用', async () => {
    const first = request({ id: 'fr-1' });
    const second = request({ id: 'fr-2' });
    let received: ImFriendRequest[] = [first, second];
    const acceptDeferred = deferred<ImFriendRequest>();
    const rejectDeferred = deferred<ImFriendRequest>();
    let rejectShouldFail = true;
    const api = makeApi({
      listImFriendRequests: vi.fn(async () => ({
        received,
        sent: [],
        pendingCount: received.length,
      })),
      acceptImFriendRequest: vi.fn(() => acceptDeferred.promise),
      rejectImFriendRequest: vi.fn(() =>
        rejectShouldFail
          ? Promise.reject(new Error(JSON.stringify({ code: 'IM_RATE_LIMITED', message: 'slow' })))
          : rejectDeferred.promise,
      ),
    });
    const state = new ConnectFriendRequestsState(makeDeps(api));
    await state.load();
    const snapshot = () => friendRequestStackSnapshot(state.received, (id) => state.isPending(id));

    // 初始：两张叠放，顶层 fr-1，弹框打开时仍有待处理 → 不自动关闭。
    expect(snapshot().current?.id).toBe('fr-1');
    expect(snapshot().pending.map((item) => item.id)).toEqual(['fr-1', 'fr-2']);
    expect(snapshot().layers).toBe(1);
    expect(snapshot().actionPending).toBe(false);
    expect(friendRequestDialogShouldAutoClose(true, snapshot().pending)).toBe(false);

    // 接受 fr-1 在途：顶层按钮禁用（actionPending），重复点击不再发请求。
    const accepting = state.acceptRequest('fr-1');
    expect(snapshot().actionPending).toBe(true);
    expect(await state.acceptRequest('fr-1')).toBe(false);
    expect(api.acceptImFriendRequest).toHaveBeenCalledTimes(1);
    received = [second];
    acceptDeferred.resolve({ ...first, status: 'accepted' });
    expect(await accepting).toBe(true);
    // 处理一张换下一张：fr-2 成为顶层，列表与层数收缩，在途解除。
    expect(snapshot().current?.id).toBe('fr-2');
    expect(snapshot().pending.map((item) => item.id)).toEqual(['fr-2']);
    expect(snapshot().layers).toBe(0);
    expect(snapshot().actionPending).toBe(false);

    // 拒绝 fr-2 失败：卡片保留、错误可读、解除在途后可重试（未关闭弹框）。
    expect(await state.rejectRequest('fr-2')).toBe(false);
    expect(state.lastError).toBe('好友请求操作失败');
    expect(state.received.map((item) => item.id)).toEqual(['fr-2']);
    expect(snapshot().current?.id).toBe('fr-2');
    expect(snapshot().actionPending).toBe(false);
    expect(friendRequestDialogShouldAutoClose(true, snapshot().pending)).toBe(false);

    // 重试入口先清陈旧错误，在途中按钮禁用；成功后最后一张清空 → 弹框自动关闭。
    rejectShouldFail = false;
    const rejecting = state.rejectRequest('fr-2');
    expect(state.isPending('fr-2', 'reject')).toBe(true);
    expect(state.lastError).toBeNull();
    expect(snapshot().actionPending).toBe(true);
    received = [];
    rejectDeferred.resolve({ ...second, status: 'rejected' });
    expect(await rejecting).toBe(true);
    expect(snapshot().pending).toEqual([]);
    expect(snapshot().current).toBeNull();
    expect(friendRequestDialogShouldAutoClose(true, snapshot().pending)).toBe(true);
  });

  it('角标：markSeen 后隐藏并持久化；刷新 / 重启后已看过的请求不再亮起，新请求重新亮起', async () => {
    const storage = memoryStorage();
    const oldRequest = request({ id: 'fr-old' });
    const api = makeApi({
      listImFriendRequests: vi.fn(async () => ({
        received: [oldRequest],
        sent: [],
        pendingCount: 1,
      })),
    });
    const state = new ConnectFriendRequestsState(makeDeps(api, undefined, storage));
    await state.load();
    expect(state.unseenCount).toBe(1);

    state.markSeen();
    expect(state.unseenCount).toBe(0);
    const persisted = JSON.parse(storage.getItem(FRIEND_REQUEST_SEEN_STORAGE_KEY) ?? '[]');
    expect(persisted).toEqual(['fr-old']);

    // 模拟重启 / 多端同步：已看过的请求不亮角标。
    const restarted = new ConnectFriendRequestsState(makeDeps(api, undefined, storage));
    await restarted.load();
    expect(restarted.unseenCount).toBe(0);

    // 新请求到来（新 id）重新亮起，计数只数未看过的。
    const newRequest = request({ id: 'fr-new' });
    const apiWithNew = makeApi({
      listImFriendRequests: vi.fn(async () => ({
        received: [newRequest, oldRequest],
        sent: [],
        pendingCount: 2,
      })),
    });
    const updated = new ConnectFriendRequestsState(makeDeps(apiWithNew, undefined, storage));
    await updated.load();
    expect(updated.unseenCount).toBe(1);

    // 页面打开在前、列表加载在后：markSeen 挂起，加载完成后补记隐藏。
    const loading = deferred<ImFriendRequestListResult>();
    const apiDeferred = makeApi({
      listImFriendRequests: vi.fn(() => loading.promise),
    });
    const early = new ConnectFriendRequestsState(makeDeps(apiDeferred, undefined, memoryStorage()));
    const pendingLoad = early.load();
    early.markSeen();
    loading.resolve({ received: [newRequest], sent: [], pendingCount: 1 });
    await pendingLoad;
    expect(early.unseenCount).toBe(0);
  });

  it('在途发送防重复：同一目标 userId 的并发发送只发一次', async () => {
    const pending = deferred<ImFriendRequest>();
    const api = makeApi({ createImFriendRequest: vi.fn(() => pending.promise) });
    const state = new ConnectFriendRequestsState(makeDeps(api));
    await state.load();
    const first = state.sendRequest('u-peer');
    expect(state.isPending('u-peer', 'send')).toBe(true);
    expect(await state.sendRequest('u-peer')).toBeNull();
    expect(api.createImFriendRequest).toHaveBeenCalledTimes(1);
    pending.resolve(request({ id: 'fr-x', requester: ME, addressee: PEER }));
    expect((await first)?.id).toBe('fr-x');
  });

  it('已看集合：与历史合并、新看过的排尾、列表为空不清空、超过 200 条保留最新一批', async () => {
    const storage = memoryStorage();
    const oldRequest = request({ id: 'fr-old' });
    const api = makeApi({
      listImFriendRequests: vi.fn(async () => ({
        received: [oldRequest],
        sent: [],
        pendingCount: 1,
      })),
    });
    const state = new ConnectFriendRequestsState(makeDeps(api, undefined, storage));
    await state.load();
    state.markSeen();
    expect(Object.keys(state.seen)).toEqual(['fr-old']);

    // 列表瞬间为空：markSeen 不清空历史已看记录。
    state.received = [];
    state.markSeen();
    expect(Object.keys(state.seen)).toEqual(['fr-old']);
    expect(JSON.parse(storage.getItem(FRIEND_REQUEST_SEEN_STORAGE_KEY) ?? '[]')).toEqual([
      'fr-old',
    ]);

    // 新看过的请求与既有记录合并；旧记录保留（本次最后处理的排最尾）。
    state.received = [request({ id: 'fr-b' }), oldRequest];
    state.markSeen();
    expect(Object.keys(state.seen).sort()).toEqual(['fr-b', 'fr-old']);
    expect(Object.keys(state.seen).at(-1)).toBe('fr-old');
    expect(
      (JSON.parse(storage.getItem(FRIEND_REQUEST_SEEN_STORAGE_KEY) ?? '[]') as string[]).sort(),
    ).toEqual(['fr-b', 'fr-old']);

    // 超过 200 条：丢弃最旧、保留最新（最后一条在持久化里）。
    state.received = Array.from({ length: 205 }, (_, index) => request({ id: `fr-${index}` }));
    state.markSeen();
    const persisted = JSON.parse(
      storage.getItem(FRIEND_REQUEST_SEEN_STORAGE_KEY) ?? '[]',
    ) as string[];
    expect(persisted).toHaveLength(200);
    expect(persisted).toContain('fr-204');
    expect(persisted[persisted.length - 1]).toBe('fr-204');
    expect(persisted).not.toContain('fr-4');
    expect(Object.keys(state.seen)).toHaveLength(200);
  });

  it('localStorage 损坏 / 不可用回退为空集合；写入失败不抛错、不影响本次会话角标', async () => {
    const api = makeApi({
      listImFriendRequests: vi.fn(async () => ({
        received: [request()],
        sent: [],
        pendingCount: 1,
      })),
    });
    const corrupt = memoryStorage({ [FRIEND_REQUEST_SEEN_STORAGE_KEY]: '{not-json' });
    const state = new ConnectFriendRequestsState(makeDeps(api, undefined, corrupt));
    expect(state.seen).toEqual({});
    await state.load();
    expect(state.unseenCount).toBe(1);
    state.markSeen();
    expect(state.unseenCount).toBe(0);

    // 合法 JSON 但不是数组（对象）同样回退为空集合。
    const notArray = memoryStorage({ [FRIEND_REQUEST_SEEN_STORAGE_KEY]: '{"fr-1":true}' });
    expect(new ConnectFriendRequestsState(makeDeps(api, undefined, notArray)).seen).toEqual({});

    const throwingRead: StorageLike = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    const throwing = new ConnectFriendRequestsState(makeDeps(api, undefined, throwingRead));
    expect(throwing.seen).toEqual({});
    await throwing.load();
    expect(() => throwing.markSeen()).not.toThrow();
    expect(throwing.unseenCount).toBe(0);
  });

  it('并发 refresh 合并为一次请求；写操作使在途 refresh 作废后重新拉取', async () => {
    const first = deferred<ImFriendRequestListResult>();
    const second = deferred<ImFriendRequestListResult>();
    const third = deferred<ImFriendRequestListResult>();
    const fourth = deferred<ImFriendRequestListResult>();
    const list = vi
      .fn<() => Promise<ImFriendRequestListResult>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise)
      .mockReturnValueOnce(fourth.promise);
    const api = makeApi({ listImFriendRequests: list });
    const state = new ConnectFriendRequestsState(makeDeps(api));
    const initial = state.load();
    first.resolve({ received: [], sent: [], pendingCount: 0 });
    await initial;
    expect(list).toHaveBeenCalledTimes(1);

    // 三处（AppSidebar / NarrowTabBar / ContactsSection）同时触发 refresh：只发一次请求。
    const r1 = state.refresh();
    const r2 = state.refresh();
    const r3 = state.refresh();
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
    second.resolve({ received: [], sent: [], pendingCount: 0 });
    await Promise.all([r1, r2, r3]);
    expect(state.status).toBe('ready');

    // 写操作（同意）使在途 refresh 作废：随后 refresh 必须重新发请求，不复用旧 promise。
    const staleRefresh = state.refresh();
    await flush();
    expect(list).toHaveBeenCalledTimes(3);
    const accepted = state.acceptRequest('fr-1');
    await flush();
    expect(list).toHaveBeenCalledTimes(4);
    fourth.resolve({ received: [], sent: [], pendingCount: 0 });
    expect(await accepted).toBe(true);
    third.resolve({ received: [request({ id: 'stale' })], sent: [], pendingCount: 1 });
    await staleRefresh;
    await flush();
    // 过期的在途响应被丢弃，不覆盖同意后的新列表。
    expect(state.received).toEqual([]);
  });

  it('同步刷新后列表变化才静默刷新通讯录（对方同意 / 拒绝后新联系人立即出现）', async () => {
    let sentItems: ImFriendRequest[] = [request({ id: 'fr-sent', requester: ME, addressee: PEER })];
    const api = makeApi({
      listImFriendRequests: vi.fn(async () => ({
        received: [],
        sent: sentItems,
        pendingCount: 0,
      })),
    });
    const state = new ConnectFriendRequestsState(makeDeps(api));
    await state.load();
    const contacts = { status: 'ready', load: vi.fn(async () => {}) };

    // 列表无变化：不额外拉通讯录。
    await refreshFriendRequestsAndContacts(state, contacts);
    expect(contacts.load).not.toHaveBeenCalled();

    // 对方同意 → 已发出条目消失：通讯录已就绪时静默重拉一次。
    sentItems = [];
    await refreshFriendRequestsAndContacts(state, contacts);
    expect(contacts.load).toHaveBeenCalledTimes(1);
    expect(contacts.load).toHaveBeenCalledWith({ silent: true });

    // 通讯录未就绪（加载 / 失败）：不在此处调用 load，交给通讯录自身状态机。
    const loadingContacts = { status: 'loading', load: vi.fn(async () => {}) };
    sentItems = [request({ id: 'fr-sent-2', requester: ME, addressee: PEER })];
    await refreshFriendRequestsAndContacts(state, loadingContacts);
    expect(loadingContacts.load).not.toHaveBeenCalled();
  });
  it('reset()：切号 / 登出清空列表与未看角标、回到 idle，并作废在途加载 / 刷新', async () => {
    const gate = deferred<ImFriendRequestListResult>();
    const list = vi.fn(() => gate.promise);
    const state = new ConnectFriendRequestsState(makeDeps(makeApi({ listImFriendRequests: list })));
    const loading = state.refresh();
    expect(state.status).toBe('loading');
    state.reset();
    expect(state.status).toBe('idle');
    expect(state.received).toEqual([]);
    expect(state.sent).toEqual([]);
    expect(state.pendingCount).toBe(0);
    expect(state.unseenCount).toBe(0);
    gate.resolve({ received: [request()], sent: [], pendingCount: 1 });
    await loading;
    expect(state.status).toBe('idle');
    expect(state.received).toEqual([]);
    expect(state.unseenCount).toBe(0);
  });

  it('reset()：旧账号在途写操作晚到不算成功、不写回新账号状态', async () => {
    const acceptGate = deferred<ImFriendRequest>();
    const api = makeApi({
      listImFriendRequests: vi.fn(async () => ({
        received: [request()],
        sent: [],
        pendingCount: 1,
      })),
      acceptImFriendRequest: vi.fn(() => acceptGate.promise),
    });
    const state = new ConnectFriendRequestsState(makeDeps(api));
    await state.load();
    expect(state.status).toBe('ready');
    const accepting = state.acceptRequest('fr-1');
    state.reset();
    expect(state.status).toBe('idle');
    expect(state.received).toEqual([]);
    acceptGate.resolve(request({ status: 'accepted' }));
    expect(await accepting).toBe(false);
    expect(state.status).toBe('idle');
    expect(state.received).toEqual([]);
  });
});
