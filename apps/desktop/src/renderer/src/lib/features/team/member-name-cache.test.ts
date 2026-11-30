import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as MemberNameCacheModule from './member-name-cache';

/**
 * 成员显示名同步缓存（2026-11 首帧不闪 id）：node 环境没有 localStorage，
 * 这里注入内存实现，验证整表覆盖 / 合并 / 持久化 / 损坏兜底。
 */

class MemoryStorage {
  readonly #values = new Map<string, string>();
  get length(): number {
    return this.#values.size;
  }
  clear(): void {
    this.#values.clear();
  }
  getItem(key: string): string | null {
    return this.#values.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.#values.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.#values.delete(key);
  }
  setItem(key: string, value: string): void {
    this.#values.set(key, value);
  }
}

type CacheModule = typeof MemberNameCacheModule;

let storage: MemoryStorage;

async function freshCache(): Promise<CacheModule> {
  vi.resetModules();
  return import('./member-name-cache');
}

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('member-name-cache', () => {
  it('remember 写入非空显示名（去空白 / 跳过空名），同步可读', async () => {
    const cache = await freshCache();
    cache.rememberMemberNames('team:h1', [
      { id: 'mbr_a', displayName: '  甲  ' },
      { id: 'mbr_b', displayName: '   ' },
      { id: 'mbr_c', displayName: '丙' },
    ]);
    expect(cache.cachedMemberNameOf('team:h1', 'mbr_a')).toBe('甲');
    expect(cache.cachedMemberNameOf('team:h1', 'mbr_b')).toBeNull();
    expect(cache.cachedMemberNameOf('team:h1', 'mbr_c')).toBe('丙');
  });

  it('remember 是整表覆盖：服务端删除 / 改名的成员随之收敛', async () => {
    const cache = await freshCache();
    cache.rememberMemberNames('team:h1', [
      { id: 'mbr_a', displayName: '甲' },
      { id: 'mbr_b', displayName: '乙' },
    ]);
    cache.rememberMemberNames('team:h1', [{ id: 'mbr_a', displayName: '新甲' }]);
    expect(cache.cachedMemberNameOf('team:h1', 'mbr_a')).toBe('新甲');
    expect(cache.cachedMemberNameOf('team:h1', 'mbr_b')).toBeNull();
  });

  it('merge 只补自己（bootstrap 单卡）不冲掉已有名册', async () => {
    const cache = await freshCache();
    cache.rememberMemberNames('team:h1', [{ id: 'mbr_peer', displayName: '乙' }]);
    cache.mergeMemberNames('team:h1', [{ id: 'mbr_self', displayName: '甲' }]);
    expect(cache.cachedMemberNameOf('team:h1', 'mbr_peer')).toBe('乙');
    expect(cache.cachedMemberNameOf('team:h1', 'mbr_self')).toBe('甲');
  });

  it('持久化到 localStorage：模块重载后首帧仍能同步命中', async () => {
    const first = await freshCache();
    first.rememberMemberNames('local', [{ id: 'mbr_peer', displayName: '乙' }]);
    const relaunched = await freshCache();
    expect(relaunched.cachedMemberNameOf('local', 'mbr_peer')).toBe('乙');
  });

  it('来源隔离：不同服务器 / local 的名字互不串读', async () => {
    const cache = await freshCache();
    cache.rememberMemberNames('team:h1', [{ id: 'mbr_peer', displayName: '乙' }]);
    cache.rememberMemberNames('team:h2', [{ id: 'mbr_peer', displayName: '丁' }]);
    expect(cache.cachedMemberNameOf('team:h1', 'mbr_peer')).toBe('乙');
    expect(cache.cachedMemberNameOf('team:h2', 'mbr_peer')).toBe('丁');
    expect(cache.cachedMemberNameOf('local', 'mbr_peer')).toBeNull();
  });

  it('损坏的持久化内容当作没有缓存', async () => {
    storage.setItem('kepcup.teamMemberNames.v1.local', '{not json');
    const cache = await freshCache();
    expect(cache.cachedMemberNameOf('local', 'mbr_peer')).toBeNull();
  });

  it('forget 删除持久缓存；clearMemberNameMemory 只丢进程内快照', async () => {
    const cache = await freshCache();
    cache.rememberMemberNames('team:h1', [{ id: 'mbr_peer', displayName: '乙' }]);
    cache.clearMemberNameMemory('team:h1');
    expect(cache.cachedMemberNameOf('team:h1', 'mbr_peer')).toBe('乙');
    cache.forgetMemberNames('team:h1');
    expect(cache.cachedMemberNameOf('team:h1', 'mbr_peer')).toBeNull();
  });

  it('web 端点成员 id：同步持久化，登出清空', async () => {
    const first = await freshCache();
    expect(first.cachedLocalViewerId()).toBeNull();
    first.rememberLocalViewerId('mbr_self');
    const relaunched = await freshCache();
    expect(relaunched.cachedLocalViewerId()).toBe('mbr_self');
    relaunched.rememberLocalViewerId(null);
    expect(relaunched.cachedLocalViewerId()).toBeNull();
    const relaunchedAgain = await freshCache();
    expect(relaunchedAgain.cachedLocalViewerId()).toBeNull();
  });

  it('v !== 1 / 非字符串条目的载荷视为无缓存', async () => {
    storage.setItem(
      'kepcup.teamMemberNames.v1.local',
      JSON.stringify({ v: 2, names: { mbr_peer: '乙' } }),
    );
    const cache = await freshCache();
    expect(cache.cachedMemberNameOf('local', 'mbr_peer')).toBeNull();

    storage.setItem(
      'kepcup.teamMemberNames.v1.local',
      JSON.stringify({ v: 1, names: { mbr_peer: 42 } }),
    );
    const relaunched = await freshCache();
    expect(relaunched.cachedMemberNameOf('local', 'mbr_peer')).toBeNull();
  });

  it('Storage get/set 抛异常（配额 / SecurityError）不炸，进程内仍可用', async () => {
    vi.stubGlobal('localStorage', {
      getItem(): string | null {
        throw new Error('SecurityError');
      },
      setItem(): void {
        throw new Error('QuotaExceededError');
      },
      removeItem(): void {
        throw new Error('SecurityError');
      },
    });
    const cache = await freshCache();
    expect(() =>
      cache.rememberMemberNames('local', [{ id: 'mbr_peer', displayName: '乙' }]),
    ).not.toThrow();
    expect(cache.cachedMemberNameOf('local', 'mbr_peer')).toBe('乙');
    expect(() => cache.rememberLocalViewerId('mbr_self')).not.toThrow();
    expect(cache.cachedLocalViewerId()).toBe('mbr_self');
  });

  it('其它标签页写入触发 storage 事件后失效进程内快照', async () => {
    const listeners: Array<(event: { key: string | null }) => void> = [];
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (event: { key: string | null }) => void) => {
        if (type === 'storage') listeners.push(fn);
      },
    });
    const cache = await freshCache();
    cache.rememberMemberNames('local', [{ id: 'mbr_peer', displayName: '乙' }]);
    cache.rememberLocalViewerId('mbr_self');
    expect(cache.cachedMemberNameOf('local', 'mbr_peer')).toBe('乙');
    expect(listeners).toHaveLength(1);

    // 另一个标签页改名 / 换账号写入持久表
    storage.setItem(
      'kepcup.teamMemberNames.v1.local',
      JSON.stringify({ v: 1, names: { mbr_peer: '新乙' } }),
    );
    storage.setItem('kepcup.teamMemberViewer.v1.local', 'mbr_new');
    listeners[0]!({ key: 'kepcup.teamMemberNames.v1.local' });
    expect(cache.cachedMemberNameOf('local', 'mbr_peer')).toBe('新乙');

    listeners[0]!({ key: 'kepcup.teamMemberViewer.v1.local' });
    expect(cache.cachedLocalViewerId()).toBe('mbr_new');

    // clear()（key === null）同样失效。
    cache.rememberLocalViewerId('mbr_self');
    storage.clear();
    listeners[0]!({ key: null });
    expect(cache.cachedLocalViewerId()).toBeNull();
  });

  it('localStorage 不可用时退化为进程内缓存', async () => {
    vi.unstubAllGlobals();
    const cache = await freshCache();
    cache.rememberMemberNames('local', [{ id: 'mbr_peer', displayName: '乙' }]);
    expect(cache.cachedMemberNameOf('local', 'mbr_peer')).toBe('乙');
  });
});
