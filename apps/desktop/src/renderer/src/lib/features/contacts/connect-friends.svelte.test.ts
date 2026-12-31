import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { ImContact, ImFriendRequest, ImUserSummary } from '@kepcup/chat-store';
import { i18n } from '$lib/i18n';
import { UserSearchController } from '$lib/features/connect-im/connect-im-user-search.svelte';
import type { PlatformChatApi } from '$lib/features/connect-im/platform-chat';
import { ConnectFriendRequestsState } from './connect-friend-requests.svelte';
import {
  ConnectFriendsController,
  type ConnectFriendsContactsLike,
  type ConnectFriendsToast,
} from './connect-friends.svelte';

/**
 * 通讯录「真人联系人」tab 好友请求区的行为测试（ConnectFriendsController）：
 * 搜索排除 / 已发出置灰 / 验证消息校验 / 添加好友与同意拒绝的 toast 和通讯录静默刷新。
 */

const ME = { userId: 'u-me', displayName: '我自己', avatarUrl: null };
const PEER = { userId: 'u-peer', displayName: '张三', avatarUrl: null };
const NEWBIE: ImUserSummary = { userId: 'u-new', displayName: '新朋友', avatarUrl: null };

function user(overrides: Partial<ImUserSummary> = {}): ImUserSummary {
  return { userId: 'u-x', displayName: '用户', avatarUrl: null, ...overrides };
}

function contact(overrides: Partial<ImContact> = {}): ImContact {
  return {
    userId: 'u-x',
    displayName: '用户',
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
        addressee: { userId: input.targetUserId, displayName: '新朋友', avatarUrl: null },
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

type ContactsLoad = (options?: { silent?: boolean }) => Promise<void>;

interface FakeContacts extends ConnectFriendsContactsLike {
  status: string;
  contacts: ImContact[];
  load: Mock<ContactsLoad>;
}

interface Harness {
  controller: ConnectFriendsController;
  requests: ConnectFriendRequestsState;
  search: UserSearchController;
  contacts: FakeContacts;
  toast: { success: Mock; error: Mock };
  api: PlatformChatApi;
  /** 列表接口的「服务端」当前待处理请求（测试可改它模拟对方处理 / 新请求）。 */
  live: { received: ImFriendRequest[]; sent: ImFriendRequest[] };
}

async function setup(
  options: {
    api?: PlatformChatApi;
    received?: ImFriendRequest[];
    sent?: ImFriendRequest[];
    contacts?: ImContact[];
  } = {},
): Promise<Harness> {
  const live = {
    received: [...(options.received ?? [])],
    sent: [...(options.sent ?? [])],
  };
  const api =
    options.api ??
    makeApi({
      listImFriendRequests: vi.fn(async () => ({
        received: [...live.received],
        sent: [...live.sent],
        pendingCount: live.received.length,
      })),
    });
  const requests = new ConnectFriendRequestsState({
    api: () => api,
    prepare: async () => 'ready',
    storage: () => null,
  });
  await requests.load();
  const search = new UserSearchController(async () => ({ items: [], nextCursor: null }), {
    debounceMs: 5,
  });
  const contacts = {
    status: 'ready',
    contacts: options.contacts ?? [
      contact({ userId: 'u-me', displayName: '我自己', isSelf: true }),
    ],
    load: vi.fn<ContactsLoad>(async () => {}),
  };
  const toast = { success: vi.fn(), error: vi.fn() };
  const controller = new ConnectFriendsController({
    search,
    contacts,
    requests,
    selfUserId: () => 'u-me',
    toast: toast as unknown as ConnectFriendsToast,
  });
  return { controller, requests, search, contacts, toast, api, live };
}

beforeEach(() => {
  i18n.setLocale('zh-CN');
  vi.clearAllMocks();
});

describe('ConnectFriendsController（真人联系人搜索 / 添加好友 / 请求处理）', () => {
  it('搜索结果排除自己与已是联系人者，保留可添加的新用户', async () => {
    const { controller, search } = await setup({
      contacts: [
        contact({ userId: 'u-me', displayName: '我自己', isSelf: true }),
        contact({ userId: 'u-peer', displayName: '张三' }),
      ],
    });
    search.items = [
      user({ userId: 'u-me', displayName: '我自己' }),
      user({ userId: 'u-peer', displayName: '张三' }),
      NEWBIE,
    ];
    expect(controller.visibleUsers.map((item) => item.userId)).toEqual(['u-new']);
  });

  it('已发出请求的目标不能再打开添加对话框；验证消息按码点计 ≤200', async () => {
    const sent = request({ id: 'fr-sent', requester: ME, addressee: { ...NEWBIE } });
    const { controller, api } = await setup({ sent: [sent] });
    const alreadySent = user({ userId: 'u-new', displayName: '新朋友' });
    expect(controller.sentTargetIds.has('u-new')).toBe(true);
    controller.openAddDialog(alreadySent);
    expect(controller.addTarget).toBeNull();

    const fresh = user({ userId: 'u-fresh', displayName: '新同事' });
    controller.openAddDialog(fresh);
    expect(controller.addTarget).toEqual(fresh);
    expect(controller.addMessage).toBe('');
    expect(controller.addMessageTooLong).toBe(false);

    // 200 个 emoji（码点）= 长度 200 允许；201 个超限且不发请求。
    controller.addMessage = '😀'.repeat(200);
    expect(controller.addMessageLength).toBe(200);
    expect(controller.addMessageTooLong).toBe(false);
    controller.addMessage = '😀'.repeat(201);
    expect(controller.addMessageLength).toBe(201);
    expect(controller.addMessageTooLong).toBe(true);
    await controller.confirmAddFriend();
    expect(api.createImFriendRequest).not.toHaveBeenCalled();
  });

  it('发送好友请求成功：toast 已发送、清空对话框与搜索；返回 accepted 时按已添加处理并静默刷新通讯录', async () => {
    const { controller, api, toast, contacts, search } = await setup();
    controller.openAddDialog(NEWBIE);
    controller.addMessage = '  你好  ';
    search.setQuery('新');
    await controller.confirmAddFriend();
    // 状态层按 trim 后的验证消息发给服务端。
    expect(api.createImFriendRequest).toHaveBeenCalledWith({
      targetUserId: 'u-new',
      message: '你好',
    });
    expect(toast.success).toHaveBeenCalledWith('已向 新朋友 发送好友请求');
    expect(toast.error).not.toHaveBeenCalled();
    expect(controller.addTarget).toBeNull();
    expect(controller.addMessage).toBe('');
    expect(search.query).toBe('');
    expect(controller.searchOpen).toBe(false);
    expect(controller.searchDialogOpen).toBe(false);
    expect(contacts.load).not.toHaveBeenCalled();

    // 互发自动同意（服务端返回 accepted）：toast 已添加并静默刷新通讯录。
    const acceptedApi = makeApi({
      createImFriendRequest: vi.fn(async () =>
        request({ id: 'fr-auto', requester: PEER, addressee: ME, status: 'accepted' }),
      ),
    });
    const second = await setup({ api: acceptedApi });
    second.controller.openAddDialog(NEWBIE);
    await second.controller.confirmAddFriend();
    expect(second.toast.success).toHaveBeenCalledWith('已添加 新朋友 为好友');
    expect(second.contacts.load).toHaveBeenCalledWith({ silent: true });
  });

  it('发送失败：toast 错误文案且保留对话框供修改重试', async () => {
    const api = makeApi({
      createImFriendRequest: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'ALREADY_CONTACTS', message: 'x' }));
      }),
    });
    const { controller, toast } = await setup({ api });
    controller.openAddDialog(NEWBIE);
    controller.addMessage = 'hi';
    await controller.confirmAddFriend();
    expect(toast.error).toHaveBeenCalledWith('对方已是你的联系人');
    expect(toast.success).not.toHaveBeenCalled();
    expect(controller.addTarget).toEqual(NEWBIE);
    expect(controller.addMessage).toBe('hi');
  });

  it('同意好友请求：成功后 toast 并静默刷新通讯录；被拉黑时用「无法同意」文案', async () => {
    const incoming = request({ id: 'fr-in' });
    const { controller, requests, toast, contacts, live } = await setup({ received: [incoming] });
    expect(requests.received).toHaveLength(1);
    // 服务端同意后该条不再是待处理。
    live.received = [];
    await controller.acceptRequest(incoming);
    expect(toast.success).toHaveBeenCalledWith('已添加 张三 为好友');
    expect(contacts.load).toHaveBeenCalledWith({ silent: true });
    expect(requests.received).toEqual([]);

    const blockedApi = makeApi({
      acceptImFriendRequest: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'CONTACT_BLOCKED', message: 'blocked' }));
      }),
    });
    const blocked = await setup({ api: blockedApi });
    await blocked.controller.acceptRequest(incoming);
    expect(blocked.toast.error).toHaveBeenCalledWith('存在拉黑关系，无法同意好友请求');
    expect(blocked.contacts.load).not.toHaveBeenCalled();
  });

  it('同意 / 拒绝 toast 的对方名字优先取备注名', async () => {
    const incoming = request({ id: 'fr-remark' });
    const { controller, toast, live } = await setup({
      received: [incoming],
      contacts: [
        contact({ userId: 'u-me', displayName: '我自己', isSelf: true }),
        contact({ userId: 'u-peer', displayName: '张三', remark: '老张' }),
      ],
    });
    live.received = [];
    await controller.acceptRequest(incoming);
    expect(toast.success).toHaveBeenCalledWith('已添加 老张 为好友');
  });

  it('拒绝好友请求：成功 toast 且不刷新通讯录；失败 toast 兜底文案', async () => {
    const incoming = request({ id: 'fr-in' });
    const { controller, requests, toast, contacts, live } = await setup({ received: [incoming] });
    live.received = [];
    await controller.rejectRequest(incoming);
    expect(toast.success).toHaveBeenCalledWith('已拒绝 张三 的好友请求');
    expect(contacts.load).not.toHaveBeenCalled();
    expect(requests.received).toEqual([]);

    const failingApi = makeApi({
      rejectImFriendRequest: vi.fn(async () => {
        throw new Error('plain failure');
      }),
    });
    const failing = await setup({ received: [incoming], api: failingApi });
    await failing.controller.rejectRequest(incoming);
    expect(failing.toast.error).toHaveBeenCalledWith('好友请求操作失败');
  });

  it('顶部「+」打开搜索对话框；搜索对话框与好友申请对话框互斥切换，取消回到结果', async () => {
    const { controller, search } = await setup();
    expect(controller.searchOpen).toBe(false);
    expect(controller.searchDialogOpen).toBe(false);

    controller.openSearch();
    expect(controller.searchOpen).toBe(true);
    expect(controller.searchDialogOpen).toBe(true);

    // 搜索后点结果行「加好友」：申请对话框接管，搜索对话框让位（不嵌套两个 modal）。
    search.setQuery('新');
    search.items = [NEWBIE];
    controller.openAddDialog(NEWBIE);
    expect(controller.addTarget).toEqual(NEWBIE);
    expect(controller.searchOpen).toBe(true);
    expect(controller.searchDialogOpen).toBe(false);

    // 取消申请（关闭弹框）：搜索对话框重新出现，原查询与结果保留。
    controller.addTarget = null;
    expect(controller.searchDialogOpen).toBe(true);
    expect(search.query).toBe('新');
    expect(controller.visibleUsers.map((item) => item.userId)).toEqual(['u-new']);

    // 关闭搜索对话框：清空查询与待发送状态。
    controller.openAddDialog(NEWBIE);
    controller.addMessage = '你好';
    controller.closeSearch();
    expect(controller.searchOpen).toBe(false);
    expect(controller.searchDialogOpen).toBe(false);
    expect(controller.addTarget).toBeNull();
    expect(controller.addMessage).toBe('');
    expect(search.query).toBe('');
  });
});
