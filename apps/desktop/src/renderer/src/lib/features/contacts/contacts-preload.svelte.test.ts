import { describe, expect, it, vi } from 'vitest';
import {
  contactGroupNeedsPreload,
  defaultContactPreloadTargets,
  preloadContactGroups,
  type ContactPreloadGroup,
} from './contacts-preload';
import { connectContacts } from './connect-contacts.svelte';
import { connectFriendRequests } from './connect-friend-requests.svelte';

function fakeGroup(status: string): ContactPreloadGroup & {
  refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;
} {
  return { status, refresh: vi.fn<() => Promise<void>>(async () => undefined) };
}

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('contacts-preload：通讯录各分组启动预载', () => {
  it('只有 idle / unauthenticated 需要预载（就绪 / 加载中 / 失败 / 不可用不重复打扰）', () => {
    expect(contactGroupNeedsPreload('idle')).toBe(true);
    // 启动时未登录 → 之后登录 Connect 应自动补齐。
    expect(contactGroupNeedsPreload('unauthenticated')).toBe(true);
    expect(contactGroupNeedsPreload('loading')).toBe(false);
    expect(contactGroupNeedsPreload('ready')).toBe(false);
    expect(contactGroupNeedsPreload('error')).toBe(false);
    expect(contactGroupNeedsPreload('unavailable')).toBe(false);
  });

  it('并行预载真人联系人与好友请求：两者都已触发后才等待结果', async () => {
    const people = fakeGroup('idle');
    const requests = fakeGroup('idle');
    const peopleGate = deferred();
    const requestsGate = deferred();
    people.refresh.mockImplementation(() => peopleGate.promise);
    requests.refresh.mockImplementation(() => requestsGate.promise);

    let settled = false;
    const run = preloadContactGroups({ people, requests }).then(() => {
      settled = true;
    });
    // 并行：不 await 第一组就触发第二组。
    expect(people.refresh).toHaveBeenCalledTimes(1);
    expect(requests.refresh).toHaveBeenCalledTimes(1);

    // 两组都没完成前 run 不得 settle（并行等待而非逐个串行）。
    peopleGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    requestsGate.resolve();
    await run;
    expect(settled).toBe(true);
  });

  it('已就绪 / 加载中 / 失败的分组跳过，只预载仍需拉取的分组', async () => {
    const people = fakeGroup('ready');
    const requests = fakeGroup('idle');
    await preloadContactGroups({ people, requests });
    expect(people.refresh).not.toHaveBeenCalled();
    expect(requests.refresh).toHaveBeenCalledTimes(1);

    const people2 = fakeGroup('unauthenticated');
    const requests2 = fakeGroup('loading');
    await preloadContactGroups({ people: people2, requests: requests2 });
    expect(people2.refresh).toHaveBeenCalledTimes(1);
    expect(requests2.refresh).not.toHaveBeenCalled();

    const people3 = fakeGroup('error');
    const requests3 = fakeGroup('unavailable');
    await preloadContactGroups({ people: people3, requests: requests3 });
    expect(people3.refresh).not.toHaveBeenCalled();
    expect(requests3.refresh).not.toHaveBeenCalled();
  });

  it('单个分组失败不影响另一组，也不向上抛出（错误由各组自己的状态机承接）', async () => {
    const people = fakeGroup('idle');
    const requests = fakeGroup('idle');
    people.refresh.mockRejectedValue(new Error('boom'));
    await expect(preloadContactGroups({ people, requests })).resolves.toBeUndefined();
    expect(people.refresh).toHaveBeenCalledTimes(1);
    expect(requests.refresh).toHaveBeenCalledTimes(1);
  });

  it('默认目标为共享的 connectContacts / connectFriendRequests 实例', () => {
    const targets = defaultContactPreloadTargets();
    expect(targets.people).toBe(connectContacts);
    expect(targets.requests).toBe(connectFriendRequests);
  });
});
