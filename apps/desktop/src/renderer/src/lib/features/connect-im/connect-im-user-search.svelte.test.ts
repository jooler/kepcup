import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImUserSearchResult, ImUserSummary } from '@kepcup/chat-store';
import {
  UserProfileLookup,
  UserSearchController,
  type UserProfileLookupFn,
  type UserSearchFn,
} from './connect-im-user-search.svelte';
import { USER_PROFILE_LOOKUP_DEBOUNCE_MS, USER_SEARCH_DEBOUNCE_MS } from './connect-im-users';

function user(userId: string): ImUserSummary {
  return { userId, displayName: `用户-${userId}`, avatarUrl: null };
}

function page(items: ImUserSummary[], nextCursor: string | null = null): ImUserSearchResult {
  return { items, nextCursor };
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

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe('UserSearchController', () => {
  it('少于 2 个字符不发起搜索，状态为 idle / too-short / too-long', () => {
    vi.useFakeTimers();
    const search = vi.fn<UserSearchFn>(async () => page([]));
    const controller = new UserSearchController(search);
    expect(controller.status).toBe('idle');
    controller.setQuery('  ');
    expect(controller.status).toBe('idle');
    controller.setQuery('张');
    expect(controller.status).toBe('too-short');
    controller.setQuery('x'.repeat(33));
    expect(controller.status).toBe('too-long');
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS * 2);
    expect(search).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('输入防抖 300ms 后按 trim 的查询发请求，结果进入 results / empty', async () => {
    vi.useFakeTimers();
    const first = deferred<ImUserSearchResult>();
    const search = vi.fn<UserSearchFn>(() => first.promise);
    const controller = new UserSearchController(search);
    controller.setQuery(' 张');
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS - 1);
    expect(search).not.toHaveBeenCalled();
    controller.setQuery(' 张三 ');
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('张三');
    expect(controller.status).toBe('searching');
    first.resolve(page([user('u1')], 'cursor-1'));
    await flush();
    expect(controller.status).toBe('results');
    expect(controller.items).toEqual([user('u1')]);
    expect(controller.nextCursor).toBe('cursor-1');

    const second = deferred<ImUserSearchResult>();
    search.mockImplementationOnce(() => second.promise);
    controller.setQuery('李四');
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    second.resolve(page([]));
    await flush();
    expect(controller.status).toBe('empty');
    expect(controller.items).toEqual([]);
    controller.dispose();
  });

  it('过期响应被丢弃：先发后回的旧查询不覆盖最新查询结果', async () => {
    vi.useFakeTimers();
    const oldSearch = deferred<ImUserSearchResult>();
    const newSearch = deferred<ImUserSearchResult>();
    const search = vi.fn<UserSearchFn>();
    search.mockImplementationOnce(() => oldSearch.promise);
    search.mockImplementationOnce(() => newSearch.promise);
    const controller = new UserSearchController(search);
    controller.setQuery('张三');
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    controller.setQuery('李四');
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    expect(search).toHaveBeenCalledTimes(2);
    newSearch.resolve(page([user('new')]));
    await flush();
    expect(controller.items.map((item) => item.userId)).toEqual(['new']);
    oldSearch.resolve(page([user('old')]));
    await flush();
    expect(controller.items.map((item) => item.userId)).toEqual(['new']);
    expect(controller.status).toBe('results');
    controller.dispose();
  });

  it('请求失败进入 error，可 retry 重新搜索', async () => {
    vi.useFakeTimers();
    const search = vi
      .fn<UserSearchFn>()
      .mockRejectedValueOnce(new Error('网络异常'))
      .mockResolvedValueOnce(page([user('u2')]));
    const controller = new UserSearchController(search);
    controller.setQuery('张三');
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    await flush();
    expect(controller.status).toBe('error');
    expect(controller.error).toBe('网络异常');
    controller.retry();
    await flush();
    expect(search).toHaveBeenCalledTimes(2);
    expect(controller.status).toBe('results');
    expect(controller.items.map((item) => item.userId)).toEqual(['u2']);
    controller.dispose();
  });

  it('loadMore 追加去重并更新游标，搜索中不重复发起', async () => {
    vi.useFakeTimers();
    const second = deferred<ImUserSearchResult>();
    const search = vi
      .fn<UserSearchFn>()
      .mockResolvedValueOnce(page([user('u1'), user('u2')], 'cursor-2'))
      .mockImplementationOnce(() => second.promise);
    const controller = new UserSearchController(search);
    controller.setQuery('张三');
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    await flush();
    const more = controller.loadMore();
    // 搜索中再次 loadMore 直接忽略。
    await controller.loadMore();
    expect(search).toHaveBeenCalledTimes(2);
    expect(search).toHaveBeenLastCalledWith('张三', 'cursor-2');
    second.resolve(page([user('u2'), user('u3')], null));
    await more;
    expect(controller.items.map((item) => item.userId)).toEqual(['u1', 'u2', 'u3']);
    expect(controller.nextCursor).toBeNull();
    expect(controller.status).toBe('results');
    controller.dispose();
  });

  it('新查询防抖 / 搜索中清空上一轮结果，不展示过期可点击条目', async () => {
    vi.useFakeTimers();
    const search = vi.fn<UserSearchFn>();
    search.mockResolvedValueOnce(page([user('u1')]));
    const controller = new UserSearchController(search);
    controller.setQuery('张三');
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    await flush();
    expect(controller.items.map((item) => item.userId)).toEqual(['u1']);

    const pending = deferred<ImUserSearchResult>();
    search.mockImplementationOnce(() => pending.promise);
    controller.setQuery('李四五');
    expect(controller.status).toBe('searching');
    expect(controller.items).toEqual([]);
    expect(controller.nextCursor).toBeNull();
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    expect(controller.status).toBe('searching');
    expect(controller.items).toEqual([]);
    pending.resolve(page([user('u2')]));
    await flush();
    expect(controller.items.map((item) => item.userId)).toEqual(['u2']);
    controller.dispose();
  });

  it('dispose 后取消未触发的防抖计时器，也不再写入迟到结果', async () => {
    vi.useFakeTimers();
    const pending = deferred<ImUserSearchResult>();
    const search = vi.fn<UserSearchFn>(() => pending.promise);
    const controller = new UserSearchController(search);
    controller.setQuery('张三');
    controller.dispose();
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS * 2);
    expect(search).not.toHaveBeenCalled();

    const controller2 = new UserSearchController(search);
    controller2.setQuery('李四');
    vi.advanceTimersByTime(USER_SEARCH_DEBOUNCE_MS);
    expect(search).toHaveBeenCalledTimes(1);
    controller2.dispose();
    pending.resolve(page([user('late')]));
    await flush();
    expect(controller2.items).toEqual([]);
  });
});

describe('UserProfileLookup（手动 UUID 名片预览）', () => {
  const profile = (userId: string): ImUserSummary => ({
    userId,
    displayName: `名片-${userId}`,
    avatarUrl: null,
    phoneMasked: '+86 138****0000',
  });

  it('防抖后查询并进入 found；空输入回到 idle', async () => {
    vi.useFakeTimers();
    const lookup = vi.fn<UserProfileLookupFn>(async (userId) => profile(userId));
    const controller = new UserProfileLookup(lookup);
    expect(controller.status).toBe('idle');
    controller.setUserId('  u-1  ');
    expect(controller.status).toBe('loading');
    vi.advanceTimersByTime(USER_PROFILE_LOOKUP_DEBOUNCE_MS - 1);
    expect(lookup).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await flush();
    expect(lookup).toHaveBeenCalledWith('u-1');
    expect(controller.status).toBe('found');
    expect(controller.user).toEqual(profile('u-1'));

    controller.setUserId('   ');
    expect(controller.status).toBe('idle');
    expect(controller.user).toBeNull();
    controller.dispose();
  });

  it('查询失败进入 error 并保留错误文案；重新输入可恢复', async () => {
    vi.useFakeTimers();
    const lookup = vi
      .fn<UserProfileLookupFn>()
      .mockRejectedValueOnce(new Error('未找到该用户'))
      .mockResolvedValueOnce(profile('u-2'));
    const controller = new UserProfileLookup(lookup);
    controller.setUserId('u-1');
    vi.advanceTimersByTime(USER_PROFILE_LOOKUP_DEBOUNCE_MS);
    await flush();
    expect(controller.status).toBe('error');
    expect(controller.error).toBe('未找到该用户');
    expect(controller.user).toBeNull();

    controller.setUserId('u-2');
    expect(controller.status).toBe('loading');
    vi.advanceTimersByTime(USER_PROFILE_LOOKUP_DEBOUNCE_MS);
    await flush();
    expect(controller.status).toBe('found');
    expect(controller.error).toBeNull();
    expect(controller.user?.userId).toBe('u-2');
    controller.dispose();
  });

  it('过期响应被丢弃，dispose 后不再写入结果', async () => {
    vi.useFakeTimers();
    const oldLookup = deferred<ImUserSummary>();
    const newLookup = deferred<ImUserSummary>();
    const lookup = vi
      .fn<UserProfileLookupFn>()
      .mockImplementationOnce(() => oldLookup.promise)
      .mockImplementationOnce(() => newLookup.promise);
    const controller = new UserProfileLookup(lookup);
    controller.setUserId('u-old');
    vi.advanceTimersByTime(USER_PROFILE_LOOKUP_DEBOUNCE_MS);
    controller.setUserId('u-new');
    vi.advanceTimersByTime(USER_PROFILE_LOOKUP_DEBOUNCE_MS);
    newLookup.resolve(profile('u-new'));
    await flush();
    oldLookup.resolve(profile('u-old'));
    await flush();
    expect(controller.user?.userId).toBe('u-new');
    expect(controller.status).toBe('found');

    const late = deferred<ImUserSummary>();
    lookup.mockImplementationOnce(() => late.promise);
    controller.setUserId('u-late');
    vi.advanceTimersByTime(USER_PROFILE_LOOKUP_DEBOUNCE_MS);
    expect(controller.user).toBeNull();
    expect(controller.status).toBe('loading');
    controller.dispose();
    late.resolve(profile('u-late'));
    await flush();
    expect(controller.user).toBeNull();
    expect(controller.status).toBe('loading');
  });

  it('reset 清空状态、取消待发查询并丢弃在途响应，之后同一 id 可重新查询', async () => {
    vi.useFakeTimers();
    const pending = deferred<ImUserSummary>();
    const lookup = vi
      .fn<UserProfileLookupFn>()
      .mockResolvedValueOnce(profile('u-1'))
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce(profile('u-1'));
    const controller = new UserProfileLookup(lookup);
    controller.setUserId('u-1');
    vi.advanceTimersByTime(USER_PROFILE_LOOKUP_DEBOUNCE_MS);
    await flush();
    expect(controller.status).toBe('found');

    controller.reset();
    expect(controller.status).toBe('idle');
    expect(controller.user).toBeNull();
    expect(controller.error).toBeNull();

    // 待发防抖被取消；reset 后在途响应也不再写回。
    controller.setUserId('u-2');
    controller.reset();
    vi.advanceTimersByTime(USER_PROFILE_LOOKUP_DEBOUNCE_MS);
    await flush();
    expect(lookup).toHaveBeenCalledTimes(1);

    controller.setUserId('u-2');
    vi.advanceTimersByTime(USER_PROFILE_LOOKUP_DEBOUNCE_MS);
    controller.reset();
    pending.resolve(profile('u-2'));
    await flush();
    expect(controller.status).toBe('idle');
    expect(controller.user).toBeNull();

    controller.setUserId('u-1');
    vi.advanceTimersByTime(USER_PROFILE_LOOKUP_DEBOUNCE_MS);
    await flush();
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(lookup).toHaveBeenLastCalledWith('u-1');
    expect(controller.status).toBe('found');
    controller.dispose();
  });
});
