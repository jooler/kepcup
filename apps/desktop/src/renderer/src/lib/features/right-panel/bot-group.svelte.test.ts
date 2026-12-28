import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SidebarBotGroup } from '@kepcup/shared';

/**
 * 右栏「Bot 所在左栏分组与负责人」状态（`BotGroupLoader`，RightPanel 在 `$effect`
 * 里以完全相同的方式调用 `sync`）：
 * - 切换 Bot / 进团队态立即清空旧值，旧请求的慢响应被丢弃（不能把上一个 Bot 的分组
 *   名 / 负责人算到当前 Bot 头上）；
 * - 左栏布局变化触发重拉；
 * - 读取失败保留重试入口，旧 core 缺 RPC 方法时标记需要重启应用的 staleCore。
 */

const mocks = vi.hoisted(() => {
  const calls: Array<{ method: string; payload: unknown }> = [];
  const responses: unknown[] = [];
  const core = {
    async call(method: string, payload?: unknown) {
      calls.push({ method, payload });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { core, calls, responses };
});

vi.mock('$lib/rpc/client.svelte', () => ({ core: mocks.core }));

const { BotGroupLoader } = await import('./bot-group.svelte');

function group(overrides: Partial<SidebarBotGroup> = {}): SidebarBotGroup {
  return {
    sectionId: 'sec_a',
    sectionName: '研发',
    leaderBotId: null,
    ...overrides,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function settle(): Promise<void> {
  flushSync();
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

const stops: Array<() => void> = [];

function mountLoader(initial: { botId: string | null; team?: boolean }) {
  const props = $state({
    botId: initial.botId,
    team: initial.team ?? false,
    layout: {} as unknown,
  });
  const loader = new BotGroupLoader();
  const stop = $effect.root(() => {
    $effect(() => {
      loader.sync(props.botId, props.team, props.layout);
    });
  });
  stops.push(stop);
  return { loader, props };
}

beforeEach(() => {
  mocks.calls.length = 0;
  mocks.responses.length = 0;
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe('BotGroupLoader', () => {
  it('首次同步按 sidebar.botGroup 拉取并落地分组归属', async () => {
    mocks.responses.push(group({ leaderBotId: 'bot_a' }));
    const { loader } = mountLoader({ botId: 'bot_a' });
    await settle();

    expect(mocks.calls).toEqual([{ method: 'sidebar.botGroup', payload: { botId: 'bot_a' } }]);
    expect(loader.group).toEqual(group({ leaderBotId: 'bot_a' }));
    expect(loader.ownerBotId).toBe('bot_a');
    expect(loader.failed).toBe(false);
    expect(loader.staleCore).toBe(false);
  });

  it('切换 Bot 立即清空旧值，旧 Bot 的慢响应被丢弃', async () => {
    const first = deferred<SidebarBotGroup>();
    mocks.responses.push(first.promise);
    const { loader, props } = mountLoader({ botId: 'bot_a' });
    flushSync();
    expect(mocks.calls).toHaveLength(1);

    const second = deferred<SidebarBotGroup>();
    mocks.responses.push(second.promise);
    props.botId = 'bot_b';
    flushSync();
    // 切 Bot 的同步段就清掉旧值，不沿用上一个 Bot 的分组名。
    expect(loader.group).toBeNull();
    expect(loader.ownerBotId).toBeNull();
    expect(mocks.calls.at(-1)).toEqual({
      method: 'sidebar.botGroup',
      payload: { botId: 'bot_b' },
    });

    first.resolve(group({ sectionId: 'sec_a', sectionName: '旧分组' }));
    await settle();
    expect(loader.group).toBeNull();
    expect(loader.ownerBotId).toBeNull();

    second.resolve(group({ sectionId: 'sec_b', sectionName: '新分组' }));
    await settle();
    expect(loader.group).toEqual(group({ sectionId: 'sec_b', sectionName: '新分组' }));
    expect(loader.ownerBotId).toBe('bot_b');
  });

  it('进团队态或当前无 Bot 时清空旧值且不发请求', async () => {
    mocks.responses.push(group());
    const { loader, props } = mountLoader({ botId: 'bot_a' });
    await settle();
    expect(loader.group).not.toBeNull();

    props.team = true;
    await settle();
    expect(loader.group).toBeNull();
    expect(loader.ownerBotId).toBeNull();
    expect(mocks.calls).toHaveLength(1);

    props.team = false;
    props.botId = null;
    await settle();
    expect(loader.group).toBeNull();
    expect(mocks.calls).toHaveLength(1);
  });

  it('左栏布局变化触发重拉（右栏随 sidebar.changed 刷新）', async () => {
    mocks.responses.push(group({ leaderBotId: null }));
    const { loader, props } = mountLoader({ botId: 'bot_a' });
    await settle();
    expect(loader.group?.leaderBotId).toBeNull();

    mocks.responses.push(group({ leaderBotId: 'bot_a' }));
    props.layout = { sections: [{ id: 'sec_a', name: '研发' }] };
    await settle();
    expect(mocks.calls).toHaveLength(2);
    expect(loader.group?.leaderBotId).toBe('bot_a');
    // 不多拉。
    await settle();
    expect(mocks.calls).toHaveLength(2);
  });

  it('读取失败置 failed 并保留重试入口；retry() 重拉成功后清掉失败态', async () => {
    mocks.responses.push(new Error('boom'));
    const { loader } = mountLoader({ botId: 'bot_a' });
    await settle();
    expect(loader.failed).toBe(true);
    expect(loader.staleCore).toBe(false);
    expect(loader.group).toBeNull();
    expect(loader.ownerBotId).toBe('bot_a');

    mocks.responses.push(group());
    loader.retry();
    flushSync();
    expect(loader.failed).toBe(false);
    expect(loader.group).toBeNull();
    await settle();
    expect(mocks.calls).toHaveLength(2);
    expect(loader.failed).toBe(false);
    expect(loader.group).toEqual(group());
    expect(loader.ownerBotId).toBe('bot_a');
  });

  it('旧 core 不认识 sidebar.botGroup 时标记 staleCore（提示重启应用）', async () => {
    mocks.responses.push(
      Object.assign(new Error('[birpc] function "sidebar.botGroup" not found'), {
        code: 'INTERNAL',
      }),
    );
    const { loader } = mountLoader({ botId: 'bot_a' });
    await settle();
    expect(loader.failed).toBe(true);
    expect(loader.staleCore).toBe(true);
    expect(loader.group).toBeNull();
  });

  it('返回结构不符合契约时按失败处理，不把脏数据当分组', async () => {
    mocks.responses.push({ sectionId: '', sectionName: 1 });
    const { loader } = mountLoader({ botId: 'bot_a' });
    await settle();
    expect(loader.failed).toBe(true);
    expect(loader.group).toBeNull();
    expect(loader.ownerBotId).toBe('bot_a');
  });
});
