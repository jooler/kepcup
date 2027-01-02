import { flushSync } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import type { FoldSignal } from './sidebar-fold';
import { bindSidebarFoldReveal } from './sidebar-fold-reveal.svelte';

/**
 * 折叠分组隐藏条目出现显示信号后的自动 reveal 行为：
 * - 写库失败（store 从库里重读、隐藏集合恢复成落库前快照）时同一隐藏快照只尝试一次，
 *   不形成 effect → reveal → reload → effect 的无界重试；
 * - 隐藏集合变化（用户手动展开 / 再次折叠 / 条目离开隐藏集合）后允许再次自动显示。
 */

function signal(id: string, overrides: Partial<Omit<FoldSignal, 'id'>> = {}): FoldSignal {
  return { id, unread: false, runningTask: false, active: false, ...overrides };
}

class FakeSidebarState {
  hiddenEntries = $state<Record<string, string[]>>({});
  signals = $state<Record<string, FoldSignal[]>>({});
}

function setup(options: { fail?: boolean } = {}) {
  const state = new FakeSidebarState();
  const calls: Array<{ sectionId: string; ids: string[] }> = [];
  const fail = options.fail ?? false;
  const stop = $effect.root(() => {
    bindSidebarFoldReveal({
      hiddenEntries: () => state.hiddenEntries,
      signalsOf: (sectionId) => state.signals[sectionId] ?? [],
      reveal: (sectionId, ids) => {
        calls.push({ sectionId, ids: [...ids] });
        // 乐观更新：移除隐藏条目。
        const current = state.hiddenEntries[sectionId] ?? [];
        const remaining = current.filter((id) => !ids.includes(id));
        const next = { ...state.hiddenEntries };
        if (remaining.length === 0) delete next[sectionId];
        else next[sectionId] = remaining;
        state.hiddenEntries = next;
        if (fail) {
          // 模拟写入失败：store reload() 把服务端仍含隐藏 id 的快照写回 state。
          state.hiddenEntries = { ...state.hiddenEntries, [sectionId]: [...current] };
        }
      },
    });
  });
  flushSync();
  return { state, calls, stop };
}

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe('bindSidebarFoldReveal', () => {
  it('隐藏条目出现显示信号自动 reveal；仅隐藏且安静的条目不动', () => {
    const { state, calls, stop } = setup();
    stops.push(stop);
    state.hiddenEntries = { sec_a: ['a', 'b'] };
    state.signals = { sec_a: [signal('a'), signal('b', { unread: true })] };
    flushSync();
    expect(calls).toEqual([{ sectionId: 'sec_a', ids: ['b'] }]);
    expect(state.hiddenEntries.sec_a).toEqual(['a']);

    // 新任务 / 被打开同样触发；已显示的条目不因信号消失自动折回
    state.signals = {
      sec_a: [signal('a', { runningTask: true }), signal('b', { unread: false })],
    };
    flushSync();
    expect(calls).toEqual([
      { sectionId: 'sec_a', ids: ['b'] },
      { sectionId: 'sec_a', ids: ['a'] },
    ]);
    expect(state.hiddenEntries).toEqual({});
  });

  it('写库失败（reload 恢复隐藏快照）同一快照只尝试一次，不形成死循环', () => {
    const { state, calls, stop } = setup({ fail: true });
    stops.push(stop);
    state.hiddenEntries = { sec_a: ['a'] };
    state.signals = { sec_a: [signal('a', { unread: true })] };
    flushSync();
    expect(calls).toEqual([{ sectionId: 'sec_a', ids: ['a'] }]);
    // 失败后 state 仍停在原隐藏集合：再促发几次也不会重试、不重复弹 toast
    flushSync();
    state.hiddenEntries = { sec_a: ['a'] };
    flushSync();
    expect(calls).toHaveLength(1);
  });

  it('隐藏集合变化（用户手动展开后再折叠出同一 id）后允许再次自动显示', () => {
    const { state, calls, stop } = setup({ fail: true });
    stops.push(stop);
    state.hiddenEntries = { sec_a: ['a'] };
    state.signals = { sec_a: [signal('a', { unread: true })] };
    flushSync();
    expect(calls).toHaveLength(1);

    // 手动展开：隐藏集合清空 → 尝试记录被清理
    state.hiddenEntries = {};
    flushSync();
    // 再次折叠并出现显示信号：可再次尝试
    state.hiddenEntries = { sec_a: ['a'] };
    flushSync();
    expect(calls).toHaveLength(2);
  });

  it('多个分组 / 条目分别处理；分组不存在时忽略', () => {
    const { state, calls, stop } = setup();
    stops.push(stop);
    state.hiddenEntries = { sec_a: ['a'], sec_b: ['b'], sec_gone: ['ghost'] };
    state.signals = {
      sec_a: [signal('a', { active: true })],
      sec_b: [signal('b', { unread: true })],
    };
    flushSync();
    expect(calls).toEqual([
      { sectionId: 'sec_a', ids: ['a'] },
      { sectionId: 'sec_b', ids: ['b'] },
    ]);
    expect(state.hiddenEntries).toEqual({ sec_gone: ['ghost'] });
  });
});
