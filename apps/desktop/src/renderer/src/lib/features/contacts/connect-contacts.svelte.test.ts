import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImContact } from '@kepcup/chat-store';
import { i18n } from '$lib/i18n';
import type { PlatformChatApi } from '$lib/features/connect-im/platform-chat';
import { ConnectContactsState, type ConnectContactsDeps } from './connect-contacts.svelte';

function contact(overrides: Partial<ImContact> = {}): ImContact {
  return {
    userId: 'u-peer',
    displayName: '张三',
    avatarUrl: null,
    remark: '',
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
    listImContacts: vi.fn(async () => ({ items: [SELF, contact()] })),
    updateImContactMeta: vi.fn(
      async (input: { userId: string; remark?: string; tags?: string[] }) =>
        contact({ userId: input.userId, remark: input.remark ?? '', tags: input.tags ?? [] }),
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
): ConnectContactsDeps {
  return { api: () => api, prepare };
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
        return { items: [SELF, contact()] };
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
});
