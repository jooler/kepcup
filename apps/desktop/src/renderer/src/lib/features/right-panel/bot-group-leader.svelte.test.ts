import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SidebarBotGroup } from '@kepcup/shared';

/**
 * 共享 `BotGroupLeaderController`（RightPanel 与 BotContactDetail 共用）的运行时行为：
 * - sync 走 BotGroupLoader 拉取，派生值只在属于当前 Bot 且非团队态时采用；
 * - 团队态 / 无 Bot 不请求；
 * - setLeader 成功用返回的新 layout 立即回填负责人并 toast；失败 toast 错误，且在
 *   仍停在原 Bot 且左栏 layout 引用未变时显式重试（不重复拉取两次）。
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
  return {
    core,
    calls,
    responses,
    toast: { success: vi.fn(), error: vi.fn() },
    setBotLeader: vi.fn(),
    bots: [] as Array<{ id: string; name: string }>,
  };
});

vi.mock('$lib/rpc/client.svelte', () => ({ core: mocks.core }));
vi.mock('svelte-sonner', () => ({ toast: mocks.toast }));
vi.mock('$lib/i18n', () => ({
  t: (key: string) => key,
  errorText: (_code: string | undefined, fallback: string) => fallback,
}));
vi.mock('$lib/stores/contacts.svelte', () => ({
  contacts: {
    get bots() {
      return mocks.bots;
    },
  },
}));
vi.mock('$lib/features/sidebar/sidebar-sections.svelte', () => {
  let state = $state<Record<string, unknown>>({ layout: 1 });
  return {
    sidebarSections: {
      get state() {
        return state;
      },
      set state(next: Record<string, unknown>) {
        state = next;
      },
      setBotLeader: (...args: unknown[]) => mocks.setBotLeader(...args),
    },
  };
});

const { sidebarSections } = await import('$lib/features/sidebar/sidebar-sections.svelte');
const { BotGroupLeaderController } = await import('./bot-group-leader.svelte');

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

function mount(initial: { botId: string | null; botName?: string | null; team?: boolean }) {
  const props = $state({
    botId: initial.botId,
    botName: initial.botName === undefined ? '助手甲' : initial.botName,
    team: initial.team ?? false,
  });
  const controller = new BotGroupLeaderController({
    botId: () => props.botId,
    botName: () => props.botName,
    teamConversation: () => props.team,
  });
  const stop = $effect.root(() => {
    $effect(() => {
      controller.sync();
    });
  });
  stops.push(stop);
  return { controller, props };
}

beforeEach(() => {
  mocks.calls.length = 0;
  mocks.responses.length = 0;
  mocks.bots.length = 0;
  mocks.toast.success.mockClear();
  mocks.toast.error.mockClear();
  mocks.setBotLeader.mockReset();
  (sidebarSections as { state: unknown }).state = { layout: 1 };
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe('BotGroupLeaderController', () => {
  it('sync 拉取分组归属并派生 loaded / groupLeader / otherGroupLeaderName', async () => {
    mocks.bots.push({ id: 'bot_b', name: '助手乙' });
    mocks.responses.push(group({ leaderBotId: 'bot_b' }));
    const { controller } = mount({ botId: 'bot_a' });
    await settle();

    expect(mocks.calls).toEqual([{ method: 'sidebar.botGroup', payload: { botId: 'bot_a' } }]);
    expect(controller.loaded).toBe(true);
    expect(controller.readFailed).toBe(false);
    expect(controller.staleCore).toBe(false);
    expect(controller.group).toEqual(group({ leaderBotId: 'bot_b' }));
    expect(controller.groupLeader).toBe(false);
    expect(controller.otherGroupLeaderName).toBe('助手乙');
  });

  it('团队来源或无 Bot 时不请求且派生为未加载；退出团队后恢复拉取', async () => {
    const { controller, props } = mount({ botId: 'bot_a', team: true });
    await settle();
    expect(mocks.calls).toHaveLength(0);
    expect(controller.loaded).toBe(false);
    expect(controller.group).toBeNull();

    mocks.responses.push(group({ leaderBotId: 'bot_a' }));
    props.team = false;
    await settle();
    expect(mocks.calls).toHaveLength(1);
    expect(controller.loaded).toBe(true);
    expect(controller.groupLeader).toBe(true);
    expect(controller.otherGroupLeaderName).toBeNull();
  });

  it('botId 为 null 时不请求且派生为未加载；setLeader 不发写入', async () => {
    const { controller } = mount({ botId: null });
    await settle();
    expect(mocks.calls).toHaveLength(0);
    expect(controller.loaded).toBe(false);
    expect(controller.readFailed).toBe(false);
    expect(controller.staleCore).toBe(false);
    expect(controller.group).toBeNull();
    expect(controller.groupLeader).toBe(false);
    expect(controller.otherGroupLeaderName).toBeNull();

    await controller.setLeader(true);
    expect(mocks.setBotLeader).not.toHaveBeenCalled();
  });

  it('切换 Bot 立即清空旧分组，旧 Bot 的慢响应不会落到新 Bot', async () => {
    const first = deferred<SidebarBotGroup>();
    mocks.responses.push(first.promise);
    const { controller, props } = mount({ botId: 'bot_a' });
    flushSync();
    expect(controller.group).toBeNull();

    const second = deferred<SidebarBotGroup>();
    mocks.responses.push(second.promise);
    props.botId = 'bot_b';
    flushSync();
    expect(controller.loaded).toBe(false);

    first.resolve(group({ sectionId: 'sec_a', sectionName: '旧分组' }));
    await settle();
    expect(controller.group).toBeNull();
    expect(controller.loaded).toBe(false);

    second.resolve(group({ sectionId: 'sec_b', sectionName: '新分组', leaderBotId: 'bot_b' }));
    await settle();
    expect(controller.group?.sectionId).toBe('sec_b');
    expect(controller.groupLeader).toBe(true);
  });

  it('setLeader 成功：用返回的新 layout 回填负责人并 toast', async () => {
    mocks.responses.push(group({ leaderBotId: null }));
    const { controller } = mount({ botId: 'bot_a', botName: '助手甲' });
    await settle();

    mocks.setBotLeader.mockResolvedValueOnce({
      layout: { sections: [{ id: 'sec_a', name: '研发' }], leaders: { sec_a: 'bot_a' } },
    });
    await controller.setLeader(true);

    expect(mocks.setBotLeader).toHaveBeenCalledWith('bot_a', true);
    expect(controller.group?.leaderBotId).toBe('bot_a');
    expect(controller.groupLeader).toBe(true);
    expect(mocks.toast.success).toHaveBeenCalledWith('rightPanel.groupLeader.toastOn');
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('无 Bot / 无名称时 setLeader 直接返回，不发写入', async () => {
    mocks.responses.push(group());
    const { controller } = mount({ botId: 'bot_a', botName: null });
    await settle();

    await controller.setLeader(true);
    expect(mocks.setBotLeader).not.toHaveBeenCalled();
  });

  it('setLeader 失败：toast 错误，并在仍停在原 Bot 且 layout 未变时显式重拉一次', async () => {
    mocks.responses.push(group({ leaderBotId: null }));
    const { controller } = mount({ botId: 'bot_a' });
    await settle();
    expect(mocks.calls).toHaveLength(1);

    mocks.setBotLeader.mockRejectedValueOnce(new Error('boom'));
    mocks.responses.push(group({ leaderBotId: 'bot_a' }));
    await controller.setLeader(true);
    await settle();

    expect(mocks.toast.error).toHaveBeenCalledTimes(1);
    expect(mocks.toast.success).not.toHaveBeenCalled();
    // 失败后显式 retry：effect 随 retryTick 重跑，只多一次 sidebar.botGroup。
    expect(mocks.calls).toHaveLength(2);
    expect(controller.group?.leaderBotId).toBe('bot_a');
  });
});
