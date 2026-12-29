import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImUserSearchResult, ImUserSummary } from '@kepcup/chat-store';
import { UserSearchController, type UserSearchFn } from './connect-im-user-search.svelte';
import { USER_SEARCH_DEBOUNCE_MS } from './connect-im-users';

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
