import { describe, expect, it } from 'vitest';
import { createMemoryIdbKvFactory } from '$lib/persist/idb-kv';
import { SidebarHiddenStore } from './sidebar-hidden.svelte';
import { connectEntryKey } from './sidebar-hidden';

describe('SidebarHiddenStore（左栏隐藏键，IndexedDB）', () => {
  it('hide / show 立即生效，并跨实例（重启）持久化', async () => {
    const kv = createMemoryIdbKvFactory();
    const store = new SidebarHiddenStore(kv);
    await store.ready();
    const key = connectEntryKey('c1');
    expect(store.isHidden(key)).toBe(false);

    store.hide(key);
    expect(store.isHidden(key)).toBe(true);
    // 落盘是异步的（内存态立即生效）。
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 重新打开（模拟应用重启）：隐藏键从 IndexedDB 载入。
    const reopened = new SidebarHiddenStore(kv);
    await reopened.ready();
    expect(reopened.isHidden(key)).toBe(true);

    reopened.show(key);
    expect(reopened.isHidden(key)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const third = new SidebarHiddenStore(kv);
    await third.ready();
    expect(third.isHidden(key)).toBe(false);
  });

  it('重复 hide / 未隐藏时 show 不改变状态；多个键互不影响', async () => {
    const store = new SidebarHiddenStore(createMemoryIdbKvFactory());
    await store.ready();
    store.hide('a');
    store.hide('a');
    store.show('never-hidden');
    store.hide('b');
    expect(store.isHidden('a')).toBe(true);
    expect(store.isHidden('b')).toBe(true);
    expect(store.isHidden('never-hidden')).toBe(false);
    store.show('a');
    expect(store.isHidden('a')).toBe(false);
    expect(store.isHidden('b')).toBe(true);
  });

  it('载入完成前的 hide 不会被启动载入覆盖', async () => {
    const kv = createMemoryIdbKvFactory();
    const store = new SidebarHiddenStore(kv);
    // 不 await ready 直接 hide（模拟启动竞态）。
    store.hide('early');
    await store.ready();
    expect(store.isHidden('early')).toBe(true);
  });

  it('没有 IndexedDB 时退化为内存态，不抛错', async () => {
    const store = new SidebarHiddenStore(null);
    await store.ready();
    store.hide('x');
    expect(store.isHidden('x')).toBe(true);
    store.show('x');
    expect(store.isHidden('x')).toBe(false);
  });
});
