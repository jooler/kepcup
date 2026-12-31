import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImContact, ImContactListResult } from '@kepcup/chat-store';
import { i18n, t } from '$lib/i18n';
import type { PlatformChatApi } from '$lib/features/connect-im/platform-chat';
import { ConnectContactsState, type ConnectContactsDeps } from './connect-contacts.svelte';

function contact(overrides: Partial<ImContact> = {}): ImContact {
  return {
    userId: 'u-peer',
    displayName: '张三',
    avatarUrl: null,
    remark: '',
    remarkAvatar: null,
    tags: [],
    blocked: false,
    isSelf: false,
    updatedAt: '2026-12-29T00:00:00Z',
    ...overrides,
  };
}

const SELF = contact({
  userId: 'u-me',
  displayName: '我自己',
  isSelf: true,
  updatedAt: null,
});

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
    listImContacts: vi.fn(async () => ({ items: [SELF, contact()], pendingRequestCount: 0 })),
    updateImContactMeta: vi.fn(
      async (input: {
        userId: string;
        remark?: string;
        remarkAvatar?: string | null;
        tags?: string[];
      }) =>
        contact({
          userId: input.userId,
          remark: input.remark ?? '',
          remarkAvatar: input.remarkAvatar ?? null,
          tags: input.tags ?? [],
        }),
    ),
    deleteImContact: vi.fn(async () => ({ ok: true as const })),
    blockImContact: vi.fn(async (input: { userId: string }) =>
      contact({ userId: input.userId, blocked: true }),
    ),
    unblockImContact: vi.fn(async (input: { userId: string }) =>
      contact({ userId: input.userId, blocked: false }),
    ),
    ...overrides,
  } as unknown as PlatformChatApi;
}

function makeDeps(
  api: PlatformChatApi | null,
  prepare: ConnectContactsDeps['prepare'] = async () => 'ready',
  selfUserId?: () => string | null,
): ConnectContactsDeps {
  return { api: () => api, prepare, ...(selfUserId === undefined ? {} : { selfUserId }) };
}

/** 等待当前微任务队列排空（load 内部的 prepare / listImContacts await）。 */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  i18n.setLocale('zh-CN');
  vi.clearAllMocks();
});

describe('ConnectContactsState（真人联系人 tab 数据）', () => {
  it('加载通讯录：第一项为自己（isSelf），其余联系人规范化', async () => {
    const api = makeApi();
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();
    expect(state.status).toBe('ready');
    expect(state.contacts.map((item) => item.userId)).toEqual(['u-me', 'u-peer']);
    expect(state.selfContact?.userId).toBe('u-me');
    expect(state.contactOf('u-peer')?.tags).toEqual([]);
  });

  it('未登录 Connect（unauthenticated）不算错误；平台不支持通讯录方法落 unavailable', async () => {
    const state = new ConnectContactsState(makeDeps(makeApi(), async () => 'unauthenticated'));
    await state.load();
    expect(state.status).toBe('unauthenticated');
    expect(state.contacts).toEqual([]);

    const unavailable = new ConnectContactsState(makeDeps(makeApi(), async () => 'unavailable'));
    await unavailable.load();
    expect(unavailable.status).toBe('unavailable');

    const noApi = new ConnectContactsState(makeDeps(null));
    await noApi.load();
    expect(noApi.status).toBe('unavailable');
  });

  it('加载失败：落 error 状态并给可读错误；CHAT_NOT_OPEN 视为未登录', async () => {
    const failing = makeApi({
      listImContacts: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'SERVER_DOWN', message: 'boom' }));
      }),
    });
    const state = new ConnectContactsState(makeDeps(failing));
    await state.load();
    expect(state.status).toBe('error');
    expect(state.error).not.toBeNull();

    const notOpen = makeApi({
      listImContacts: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'CHAT_NOT_OPEN', message: 'not open' }));
      }),
    });
    const state2 = new ConnectContactsState(makeDeps(notOpen));
    await state2.load();
    expect(state2.status).toBe('unauthenticated');
  });

  it('保存备注与标签：原地更新列表项；失败时记录错误并返回 false', async () => {
    const api = makeApi();
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();

    const ok = await state.saveMeta('u-peer', { remark: '老张', tags: ['同事'] });
    expect(ok).toBe(true);
    expect(api.updateImContactMeta).toHaveBeenCalledWith({
      userId: 'u-peer',
      remark: '老张',
      remarkAvatar: null,
      tags: ['同事'],
    });
    expect(state.contactOf('u-peer')?.remark).toBe('老张');
    expect(state.contactOf('u-peer')?.tags).toEqual(['同事']);

    const failing = makeApi({
      updateImContactMeta: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'USER_NOT_FOUND', message: 'missing' }));
      }),
    });
    const state2 = new ConnectContactsState(makeDeps(failing));
    await state2.load();
    const failed = await state2.saveMeta('u-peer', { remark: 'x', tags: [] });
    expect(failed).toBe(false);
    expect(state2.lastError).toBeTruthy();
    expect(state2.contactOf('u-peer')?.remark).toBe('');
  });

  it('备注头像：saveMeta 透传 remarkAvatar；省略时保留已存值；非法 data URL 本地拦下', async () => {
    const avatar = 'data:image/png;base64,YQ==';
    const api = makeApi();
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();

    const ok = await state.saveMeta('u-peer', {
      remark: '老张',
      tags: [],
      remarkAvatar: avatar,
    });
    expect(ok).toBe(true);
    expect(api.updateImContactMeta).toHaveBeenLastCalledWith({
      userId: 'u-peer',
      remark: '老张',
      remarkAvatar: avatar,
      tags: [],
    });
    expect(state.contactOf('u-peer')?.remarkAvatar).toBe(avatar);

    // 只改备注名（未传 remarkAvatar）时保留已有备注头像，不被 PUT 全量替换误清。
    expect(await state.saveMeta('u-peer', { remark: '新名', tags: [] })).toBe(true);
    expect(api.updateImContactMeta).toHaveBeenLastCalledWith({
      userId: 'u-peer',
      remark: '新名',
      remarkAvatar: avatar,
      tags: [],
    });

    // 非法格式 / 非规范 base64：不发光请求，直接报错。
    const updateMeta = vi.mocked(api.updateImContactMeta!);
    const calls = updateMeta.mock.calls.length;
    expect(
      await state.saveMeta('u-peer', {
        remark: 'x',
        tags: [],
        remarkAvatar: 'data:image/png;base64,not-base64!',
      }),
    ).toBe(false);
    expect(updateMeta.mock.calls.length).toBe(calls);
    expect(state.lastError).toBeTruthy();
    expect(state.isPending('u-peer')).toBe(false);
  });

  it('旧服务端忽略 remarkAvatar（回包未含该字段）：不提示成功、不覆盖本地联系人并给出可读错误', async () => {
    const avatar = 'data:image/png;base64,YQ==';
    const legacyUpdate = vi.fn(
      async (input: { userId: string; remark?: string; tags?: string[] }) => {
        // 旧服务端生成的响应类型没有 remarkAvatar 字段（Go json 省略）。
        const legacy = contact({
          userId: input.userId,
          remark: input.remark ?? '',
          remarkAvatar: null,
          tags: input.tags ?? [],
        });
        delete (legacy as { remarkAvatar?: unknown }).remarkAvatar;
        return legacy;
      },
    );
    const api = makeApi({ updateImContactMeta: legacyUpdate });
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();

    const ok = await state.saveRemarkAvatar('u-peer', avatar);
    expect(ok).toBe(false);
    expect(state.lastError).toBe(t('contacts.errRemarkAvatarNotSaved'));
    expect(state.contactOf('u-peer')?.remarkAvatar).toBeNull();
    expect(state.isPending('u-peer')).toBe(false);
  });

  it('saveRemarkAvatar：用已保存的备注名与标签拼齐 PUT，可传 null 清除', async () => {
    const avatar = 'data:image/png;base64,YQ==';
    const api = makeApi();
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();
    expect(await state.saveMeta('u-peer', { remark: '老张', tags: ['同事'] })).toBe(true);

    expect(await state.saveRemarkAvatar('u-peer', avatar)).toBe(true);
    expect(api.updateImContactMeta).toHaveBeenLastCalledWith({
      userId: 'u-peer',
      remark: '老张',
      remarkAvatar: avatar,
      tags: ['同事'],
    });
    expect(state.contactOf('u-peer')?.remarkAvatar).toBe(avatar);

    expect(await state.saveRemarkAvatar('u-peer', null)).toBe(true);
    expect(api.updateImContactMeta).toHaveBeenLastCalledWith({
      userId: 'u-peer',
      remark: '老张',
      remarkAvatar: null,
      tags: ['同事'],
    });
    expect(state.contactOf('u-peer')?.remarkAvatar).toBeNull();
    // 不在通讯录 → false。
    expect(await state.saveRemarkAvatar('u-missing', avatar)).toBe(false);
  });

  it('备注头像：isSelf 条目即使服务端带了 remarkAvatar 也被忽略', async () => {
    const avatar = 'data:image/png;base64,YQ==';
    const api = makeApi({
      listImContacts: vi.fn(async () => ({
        items: [
          contact({ userId: 'u-me', isSelf: true, remarkAvatar: avatar, updatedAt: null }),
          contact({ userId: 'u-peer', remarkAvatar: avatar }),
        ],
        pendingRequestCount: 0,
      })),
    });
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();
    expect(state.contactOf('u-me')?.remarkAvatar).toBeNull();
    expect(state.contactOf('u-peer')?.remarkAvatar).toBe(avatar);
  });

  it('删除联系人：成功后从列表移除（含自己之外的条目）；失败保留并给错误', async () => {
    const api = makeApi();
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();
    expect(await state.deleteContact('u-peer')).toBe(true);
    expect(api.deleteImContact).toHaveBeenCalledWith({ userId: 'u-peer' });
    expect(state.contactOf('u-peer')).toBeNull();
    expect(state.contacts.map((item) => item.userId)).toEqual(['u-me']);

    const failing = makeApi({
      deleteImContact: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'CONTACT_NOT_FOUND', message: 'gone' }));
      }),
    });
    const state2 = new ConnectContactsState(makeDeps(failing));
    await state2.load();
    expect(await state2.deleteContact('u-peer')).toBe(false);
    expect(state2.contactOf('u-peer')).not.toBeNull();
    expect(state2.lastError).toBeTruthy();
  });

  it('拉黑 / 解除拉黑：原地更新 blocked 状态并保留在列表里', async () => {
    const api = makeApi();
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();
    expect(await state.blockContact('u-peer')).toBe(true);
    expect(state.contactOf('u-peer')?.blocked).toBe(true);
    expect(state.contacts.map((item) => item.userId)).toEqual(['u-me', 'u-peer']);

    expect(await state.unblockContact('u-peer')).toBe(true);
    expect(state.contactOf('u-peer')?.blocked).toBe(false);

    const failing = makeApi({
      blockImContact: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'CONTACT_BLOCKED', message: 'blocked' }));
      }),
    });
    const state2 = new ConnectContactsState(makeDeps(failing));
    await state2.load();
    expect(await state2.blockContact('u-peer')).toBe(false);
    expect(state2.lastError).toBeTruthy();
  });

  it('自己的条目不可执行任何动作（不会误删 / 误拉黑自己）', async () => {
    const api = makeApi();
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();
    expect(state.canAct('u-me')).toBe(false);
    expect(await state.deleteContact('u-me')).toBe(false);
    expect(await state.blockContact('u-me')).toBe(false);
    expect(await state.unblockContact('u-me')).toBe(false);
    expect(await state.saveMeta('u-me', { remark: 'x', tags: [] })).toBe(false);
    expect(api.deleteImContact).not.toHaveBeenCalled();
    expect(api.blockImContact).not.toHaveBeenCalled();
    expect(api.updateImContactMeta).not.toHaveBeenCalled();
  });

  it('静默重拉（silent）：保持列表可见，失败不翻错误态也不清空列表', async () => {
    let fail = false;
    const api = makeApi({
      listImContacts: vi.fn(async () => {
        if (fail) throw new Error(JSON.stringify({ code: 'SERVER_DOWN', message: 'boom' }));
        return { items: [SELF, contact()], pendingRequestCount: 0 };
      }),
    });
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();
    expect(state.status).toBe('ready');
    fail = true;
    await state.load({ silent: true });
    expect(state.status).toBe('ready');
    expect(state.contacts.map((item) => item.userId)).toEqual(['u-me', 'u-peer']);
    expect(state.lastError).not.toBeNull();
    fail = false;
    await state.load({ silent: true });
    expect(state.status).toBe('ready');
    expect(state.contacts).toHaveLength(2);
  });

  it('乱序 load：先发出的旧请求晚返回不覆盖新结果', async () => {
    const first = deferred<ImContactListResult>();
    const second = deferred<ImContactListResult>();
    const list = vi
      .fn<() => Promise<ImContactListResult>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const state = new ConnectContactsState(makeDeps(makeApi({ listImContacts: list })));

    const load1 = state.load();
    await flush();
    const load2 = state.load();
    await flush();
    second.resolve({ items: [SELF, contact({ remark: '新' })], pendingRequestCount: 0 });
    await load2;
    expect(state.status).toBe('ready');
    expect(state.contactOf('u-peer')?.remark).toBe('新');

    // 旧请求后返回（旧数据）：不能覆盖新列表。
    first.resolve({
      items: [SELF, contact({ remark: '旧' }), contact({ userId: 'u-old' })],
      pendingRequestCount: 0,
    });
    await load1;
    expect(state.contacts.map((item) => item.userId)).toEqual(['u-me', 'u-peer']);
    expect(state.contactOf('u-peer')?.remark).toBe('新');
  });

  it('乱序 load：旧请求失败不清空列表也不翻错误态（静默与非静默都成立）', async () => {
    const silent1 = deferred<ImContactListResult>();
    const list = vi
      .fn<() => Promise<ImContactListResult>>()
      .mockResolvedValueOnce({ items: [SELF, contact()], pendingRequestCount: 0 })
      .mockReturnValueOnce(silent1.promise)
      .mockResolvedValueOnce({
        items: [SELF, contact({ remark: '刷新' })],
        pendingRequestCount: 0,
      });
    const state = new ConnectContactsState(makeDeps(makeApi({ listImContacts: list })));
    await state.load();
    expect(state.status).toBe('ready');

    const stale = state.load({ silent: true });
    await flush();
    await state.load({ silent: true });
    expect(state.contactOf('u-peer')?.remark).toBe('刷新');

    silent1.reject(new Error(JSON.stringify({ code: 'SERVER_DOWN', message: 'boom' })));
    await stale;
    expect(state.status).toBe('ready');
    expect(state.error).toBeNull();
    expect(state.lastError).toBeNull();
    expect(state.contacts.map((item) => item.userId)).toEqual(['u-me', 'u-peer']);
    expect(state.contactOf('u-peer')?.remark).toBe('刷新');
  });

  it('乱序 load：非静默的旧失败也不翻错误态', async () => {
    const stale = deferred<ImContactListResult>();
    const list = vi
      .fn<() => Promise<ImContactListResult>>()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ items: [SELF, contact()], pendingRequestCount: 0 });
    const state = new ConnectContactsState(makeDeps(makeApi({ listImContacts: list })));
    const load1 = state.load();
    await flush();
    const load2 = state.load();
    await flush();
    await load2;
    expect(state.status).toBe('ready');
    stale.reject(new Error(JSON.stringify({ code: 'SERVER_DOWN', message: 'boom' })));
    await load1;
    expect(state.status).toBe('ready');
    expect(state.error).toBeNull();
    expect(state.contacts.map((item) => item.userId)).toEqual(['u-me', 'u-peer']);
  });

  it('写操作成功使在途 load 失效：过期 GET 不会让刚删除的联系人复活', async () => {
    const stale = deferred<ImContactListResult>();
    const list = vi
      .fn<() => Promise<ImContactListResult>>()
      .mockResolvedValueOnce({ items: [SELF, contact()], pendingRequestCount: 0 })
      .mockReturnValueOnce(stale.promise);
    const api = makeApi({ listImContacts: list });
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();

    const inflight = state.load({ silent: true });
    await flush();
    expect(await state.deleteContact('u-peer')).toBe(true);
    expect(state.contactOf('u-peer')).toBeNull();

    // 删除之前发出的 GET 晚回来，带着已删联系人：必须被丢弃。
    stale.resolve({ items: [SELF, contact()], pendingRequestCount: 0 });
    await inflight;
    expect(state.contactOf('u-peer')).toBeNull();
    expect(state.contacts.map((item) => item.userId)).toEqual(['u-me']);
    expect(state.status).toBe('ready');
  });

  it('写操作成功使在途 load 失效：备注 / 拉黑不被过期 GET 回退', async () => {
    const stale = deferred<ImContactListResult>();
    const list = vi
      .fn<() => Promise<ImContactListResult>>()
      .mockResolvedValueOnce({ items: [SELF, contact()], pendingRequestCount: 0 })
      .mockReturnValueOnce(stale.promise);
    const api = makeApi({
      listImContacts: list,
      blockImContact: vi.fn(async (input: { userId: string }) =>
        contact({ userId: input.userId, remark: '老张', tags: ['同事'], blocked: true }),
      ),
    });
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();

    const inflight = state.load({ silent: true });
    await flush();
    expect(await state.saveMeta('u-peer', { remark: '老张', tags: ['同事'] })).toBe(true);
    expect(await state.blockContact('u-peer')).toBe(true);
    stale.resolve({ items: [SELF, contact()], pendingRequestCount: 0 });
    await inflight;
    expect(state.contactOf('u-peer')?.remark).toBe('老张');
    expect(state.contactOf('u-peer')?.blocked).toBe(true);
  });

  it('自保兜底：服务端没标 isSelf 时按登录用户 selfUserId 仍不允许对自己动作', async () => {
    const api = makeApi({
      listImContacts: vi.fn(async () => ({
        items: [contact({ userId: 'u-me', displayName: '我自己', isSelf: false }), contact()],
      })),
    });
    const state = new ConnectContactsState(
      makeDeps(
        api,
        async () => 'ready',
        () => 'u-me',
      ),
    );
    await state.load();
    expect(state.isSelfContact(state.contactOf('u-me')!)).toBe(true);
    expect(state.canAct('u-me')).toBe(false);
    expect(await state.deleteContact('u-me')).toBe(false);
    expect(await state.saveMeta('u-me', { remark: 'x', tags: [] })).toBe(false);
    expect(api.deleteImContact).not.toHaveBeenCalled();
    expect(api.updateImContactMeta).not.toHaveBeenCalled();
    expect(state.canAct('u-peer')).toBe(true);
  });

  it('错误码映射：CHAT_NO_API 归 unavailable、UNAUTHORIZED 归未登录；INVALID_REQUEST 给可读错误', async () => {
    const noApi = makeApi({
      listImContacts: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'CHAT_NO_API', message: 'no api' }));
      }),
    });
    const s1 = new ConnectContactsState(makeDeps(noApi));
    await s1.load();
    expect(s1.status).toBe('unavailable');

    const unauthorized = makeApi({
      listImContacts: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'UNAUTHORIZED', status: 401, message: 'expired' }));
      }),
    });
    const s2 = new ConnectContactsState(makeDeps(unauthorized));
    await s2.load();
    expect(s2.status).toBe('unauthenticated');

    const invalid = makeApi({
      updateImContactMeta: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'INVALID_REQUEST', message: 'bad tags' }));
      }),
    });
    const s3 = new ConnectContactsState(makeDeps(invalid));
    await s3.load();
    expect(await s3.saveMeta('u-peer', { remark: '', tags: [] })).toBe(false);
    expect(s3.lastError).toBe('输入不合法');

    const staleAuth = makeApi({
      deleteImContact: vi.fn(async () => {
        throw new Error(JSON.stringify({ code: 'UNAUTHORIZED', message: 'expired' }));
      }),
    });
    const s4 = new ConnectContactsState(makeDeps(staleAuth));
    await s4.load();
    expect(await s4.deleteContact('u-peer')).toBe(false);
    expect(s4.lastError).toBe('Connect 登录已失效，请重新登录');
  });

  it('规范化：displayName 缺失兜底为空串、tags 去重并去空白，视图不会 TypeError', async () => {
    const api = makeApi({
      listImContacts: vi.fn(async () => ({
        items: [
          {
            userId: 'u-raw',
            avatarUrl: null,
            remark: '老张',
            remarkAvatar: null,
            tags: [' 同事 ', '同事', '', 42 as unknown as string, '设计'],
            blocked: false,
            isSelf: false,
            updatedAt: null,
          },
          SELF,
        ],
      })),
    });
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();
    const raw = state.contactOf('u-raw')!;
    expect(raw.displayName).toBe('');
    expect(raw.tags).toEqual(['同事', '设计']);
    expect(() => raw.displayName.trim()).not.toThrow();
  });

  it('在途动作防重复点击（loading）：同一联系人并发的第二次调用直接拒绝', async () => {
    const pending = deferred<ImContact>();
    const api = makeApi({ updateImContactMeta: vi.fn(() => pending.promise) });
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();
    expect(state.canAct('u-peer')).toBe(true);
    const first = state.saveMeta('u-peer', { remark: '老张', tags: [] });
    expect(state.isPending('u-peer', 'meta')).toBe(true);
    expect(state.isPending('u-peer')).toBe(true);
    expect(state.canAct('u-peer')).toBe(false);
    expect(await state.saveMeta('u-peer', { remark: '老张', tags: [] })).toBe(false);
    expect(api.updateImContactMeta).toHaveBeenCalledTimes(1);
    pending.resolve(contact({ remark: '老张' }));
    expect(await first).toBe(true);
    expect(state.isPending('u-peer')).toBe(false);
  });
  it('reset()：Connect 切号 / 登出后回到可预载的 idle，清空列表并作废在途加载', async () => {
    const gate = deferred<ImContactListResult>();
    const api = makeApi({ listImContacts: vi.fn(() => gate.promise) });
    const state = new ConnectContactsState(makeDeps(api));
    const loading = state.load();
    expect(state.status).toBe('loading');
    state.reset();
    expect(state.status).toBe('idle');
    expect(state.contacts).toEqual([]);
    // 旧账号在途响应晚到：被请求序号作废，不写入复位后的状态。
    gate.resolve({ items: [SELF, contact()], pendingRequestCount: 0 });
    await loading;
    expect(state.status).toBe('idle');
    expect(state.contacts).toEqual([]);
  });

  it('reset()：清空已就绪的旧账号数据；旧账号在途写操作晚到不算成功、不污染新账号', async () => {
    const pending = deferred<ImContact>();
    const api = makeApi({ updateImContactMeta: vi.fn(() => pending.promise) });
    const state = new ConnectContactsState(makeDeps(api));
    await state.load();
    expect(state.status).toBe('ready');
    expect(state.contacts.length).toBe(2);

    const saving = state.saveMeta('u-peer', { remark: '老张', tags: [] });
    expect(state.isPending('u-peer')).toBe(true);
    state.reset();
    expect(state.status).toBe('idle');
    expect(state.contacts).toEqual([]);
    expect(state.pending).toEqual({});
    pending.resolve(contact({ userId: 'u-peer', remark: '老张' }));
    expect(await saving).toBe(false);
    expect(state.contacts).toEqual([]);
    expect(state.status).toBe('idle');
  });
});
