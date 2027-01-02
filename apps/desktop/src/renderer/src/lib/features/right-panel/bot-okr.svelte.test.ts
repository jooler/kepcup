import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OkrGoal, OkrKeyResult } from '@kepcup/shared';

/**
 * 右栏「任务」tab 顶部 OKR 区的数据源（botOkr store，docs/design/75-bot-okr.md）：
 * 进行中列表（scope=active）+ 轻量已完成总数、已完成列表懒加载、7 个写 RPC 用
 * 返回值落地（目标状态只认后端返回值）、`okr.changed` 去抖重拉、latest-wins。
 */

const { calls, responses, handlers, teamCalls, teamResponses, teamHandlers } = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; payload: Record<string, unknown> }>,
  responses: [] as unknown[],
  handlers: {} as Record<string, (payload: unknown) => void>,
  teamCalls: [] as Array<{ source: string; method: string; payload: Record<string, unknown> }>,
  teamResponses: [] as unknown[],
  teamHandlers: {} as Record<string, (payload: unknown) => void>,
}));

vi.mock('$lib/rpc/connections.svelte', () => {
  const servers = $state<Array<{ serverHash: string }>>([]);
  return {
    __servers: servers,
    connections: {
      get: (source: string) => {
        void servers.length;
        return {
          call: async (method: string, payload: Record<string, unknown> = {}) => {
            teamCalls.push({ source, method, payload });
            const next = teamResponses.shift();
            if (next === undefined) throw new Error(`unexpected team ${method}`);
            if (next instanceof Error) throw next;
            return typeof next === 'function' ? (next as () => unknown)() : next;
          },
          callTeam: async () => ({}),
          onEvent: (event: string, handler: (payload: unknown) => void) => {
            teamHandlers[`${source}:${event}`] = handler;
            return () => undefined;
          },
          onConnected: () => () => undefined,
        };
      },
    },
  };
});

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      handlers[event] = handler;
      return () => undefined;
    },
    call: async (method: string, payload: Record<string, unknown> = {}) => {
      calls.push({ method, payload });
      const next = responses.shift();
      if (next === undefined) throw new Error(`unexpected ${method}`);
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? (next as () => unknown)() : next;
    },
  },
}));

const { botOkr, OKR_CHANGED_DEBOUNCE_MS, OKR_SELF_CHANGED_WINDOW_MS } =
  await import('./bot-okr.svelte');

function kr(goalId: string, id: string, overrides: Partial<OkrKeyResult> = {}): OkrKeyResult {
  return {
    id,
    goalId,
    title: `关键结果 ${id}`,
    done: false,
    doneAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function goal(id: string, overrides: Partial<OkrGoal> = {}): OkrGoal {
  return {
    id,
    botId: 'bot_1',
    title: `目标 ${id}`,
    status: 'active',
    completedAt: null,
    createdAt: 1,
    updatedAt: 1,
    keyResults: [],
    ...overrides,
  };
}

function listResponse(goals: OkrGoal[], doneCount: number) {
  return { goals, doneCount };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function slice() {
  return botOkr.sliceOf('local');
}

describe('botOkr：加载与已完成懒加载', () => {
  beforeEach(() => {
    calls.length = 0;
    responses.length = 0;
    teamCalls.length = 0;
    teamResponses.length = 0;
    botOkr.reset('local');
    botOkr.reset('team:h1');
  });

  it('load：拉 scope=active 的进行中目标 + 已完成总数，目标按 createdAt 倒序', async () => {
    responses.push(
      listResponse([goal('okr_a', { createdAt: 1 }), goal('okr_b', { createdAt: 5 })], 3),
    );
    await botOkr.load('bot_1');

    expect(calls).toEqual([{ method: 'okr.list', payload: { botId: 'bot_1', scope: 'active' } }]);
    expect(slice().botId).toBe('bot_1');
    expect(slice().goals.map((entry) => entry.id)).toEqual(['okr_b', 'okr_a']);
    expect(slice().doneCount).toBe(3);
    expect(slice().loaded).toBe(true);
    expect(slice().loading).toBe(false);
    expect(slice().doneLoaded).toBe(false);
    expect(slice().doneGoals).toEqual([]);
    // 已知目标可按 id 取（详情页用）。
    expect(botOkr.goalOf('okr_a')?.title).toBe('目标 okr_a');
    expect(botOkr.goalOf('missing')).toBeNull();
  });

  it('load 失败：保留已加载列表并标 loadFailed；同 Bot 重拉不清空旧列表', async () => {
    responses.push(listResponse([goal('okr_a')], 1));
    await botOkr.load('bot_1');

    responses.push(new Error('boom'));
    const pending = botOkr.load('bot_1');
    // 重拉期间仍能看到旧列表（不闪空）。
    expect(slice().goals.map((entry) => entry.id)).toEqual(['okr_a']);
    await pending;
    expect(slice().loadFailed).toBe(true);
    expect(slice().goals.map((entry) => entry.id)).toEqual(['okr_a']);
    expect(slice().loading).toBe(false);
  });

  it('换 Bot：切片重置，在途的旧加载响应作废', async () => {
    const stale = deferred<unknown>();
    responses.push(() => stale.promise);
    const loading = botOkr.load('bot_1');

    responses.push(listResponse([goal('okr_b', { botId: 'bot_2' })], 0));
    await botOkr.load('bot_2');
    expect(slice().botId).toBe('bot_2');

    stale.resolve(listResponse([goal('okr_a')], 1));
    await loading;
    // 旧 Bot 的响应不得写进新切片。
    expect(slice().botId).toBe('bot_2');
    expect(slice().goals.map((entry) => entry.id)).toEqual(['okr_b']);
  });

  it('loadDone：进入已完成二级页才按需拉 scope=done；已加载不重复请求，失败可重试', async () => {
    responses.push(listResponse([goal('okr_a')], 2));
    await botOkr.load('bot_1');
    expect(calls).toHaveLength(1);

    responses.push(
      listResponse(
        [
          goal('okr_done1', { status: 'completed', completedAt: 9 }),
          goal('okr_done2', { status: 'completed', createdAt: 3 }),
        ],
        2,
      ),
    );
    await botOkr.loadDone();
    expect(calls[1]).toEqual({
      method: 'okr.list',
      payload: { botId: 'bot_1', scope: 'done' },
    });
    expect(slice().doneLoaded).toBe(true);
    expect(slice().doneGoals.map((entry) => entry.id)).toEqual(['okr_done2', 'okr_done1']);
    expect(slice().doneCount).toBe(2);

    // 已加载：再进不重复请求。
    await botOkr.loadDone();
    expect(calls).toHaveLength(2);

    // 失败后重试：清掉旧切片里的 doneLoaded 再拉。
    botOkr.reset('local');
    responses.push(listResponse([goal('okr_a')], 2));
    await botOkr.load('bot_1');
    responses.push(new Error('boom'));
    await botOkr.loadDone();
    expect(slice().doneLoadFailed).toBe(true);
    expect(slice().doneLoaded).toBe(false);
    responses.push(listResponse([goal('okr_done1', { status: 'completed' })], 1));
    await botOkr.loadDone();
    expect(slice().doneLoadFailed).toBe(false);
    expect(slice().doneGoals.map((entry) => entry.id)).toEqual(['okr_done1']);
  });

  it('同 Bot 重拉（重新挂载任务 tab）重置已完成二级列表，下次进入再按需拉', async () => {
    responses.push(listResponse([goal('okr_a')], 1));
    await botOkr.load('bot_1');
    responses.push(listResponse([goal('okr_done', { status: 'completed' })], 1));
    await botOkr.loadDone();
    expect(slice().doneLoaded).toBe(true);

    responses.push(listResponse([goal('okr_a')], 2));
    await botOkr.load('bot_1');
    expect(slice().goals.map((entry) => entry.id)).toEqual(['okr_a']);
    expect(slice().doneLoaded).toBe(false);
    expect(slice().doneGoals).toEqual([]);
    expect(slice().doneCount).toBe(2);
    // done 未加载的口径：known 只认权威列表（进行中 + 已加载的已完成），
    // 重置后已完成目标不再可查（详情页走兜底），loadDone 后才回来。
    expect(botOkr.goalOf('okr_done')).toBeNull();
    expect(botOkr.goalOf('okr_a')?.status).toBe('active');

    // 再进已完成目标：重新按需拉。
    responses.push(
      listResponse(
        [
          goal('okr_done', { status: 'completed' }),
          goal('okr_done2', { status: 'completed', createdAt: 4 }),
        ],
        2,
      ),
    );
    await botOkr.loadDone();
    expect(slice().doneGoals.map((entry) => entry.id)).toEqual(['okr_done2', 'okr_done']);
    expect(botOkr.goalOf('okr_done')?.status).toBe('completed');
  });

  it('团队来源：调用与事件都走该来源连接，按来源分区', async () => {
    teamResponses.push(listResponse([goal('okr_t', { botId: 'bot_1' })], 1));
    await botOkr.load('bot_1', 'team:h1');

    expect(teamCalls).toEqual([
      { source: 'team:h1', method: 'okr.list', payload: { botId: 'bot_1', scope: 'active' } },
    ]);
    expect(botOkr.sliceOf('team:h1').goals.map((entry) => entry.id)).toEqual(['okr_t']);
    // 本地切片不受影响。
    expect(botOkr.sliceOf('local').botId).toBeNull();
  });
});

describe('botOkr：写操作按返回值落地', () => {
  beforeEach(() => {
    calls.length = 0;
    responses.length = 0;
    botOkr.reset('local');
  });

  it('create：只传有值字段；新目标进入进行中列表；无关键结果时不带 keyResults', async () => {
    responses.push(listResponse([], 0));
    await botOkr.load('bot_1');

    responses.push({
      goal: goal('okr_new', { createdAt: 7, keyResults: [kr('okr_new', 'krk_1')] }),
    });
    await botOkr.create('bot_1', { title: '新目标', keyResults: ['步骤一'] });
    expect(calls[1]).toEqual({
      method: 'okr.create',
      payload: { botId: 'bot_1', title: '新目标', keyResults: ['步骤一'] },
    });
    expect(slice().goals.map((entry) => entry.id)).toEqual(['okr_new']);

    responses.push({ goal: goal('okr_new2', { createdAt: 8 }) });
    await botOkr.create('bot_1', { title: '只有标题' });
    expect(calls[2]).toEqual({
      method: 'okr.create',
      payload: { botId: 'bot_1', title: '只有标题' },
    });
  });

  it('updateGoal：原位替换标题，不改变列表顺序', async () => {
    responses.push(
      listResponse([goal('okr_b', { createdAt: 5 }), goal('okr_a', { createdAt: 1 })], 0),
    );
    await botOkr.load('bot_1');

    responses.push({ goal: goal('okr_a', { createdAt: 1, title: '改名后' }) });
    await botOkr.updateGoal('okr_a', '改名后');
    expect(calls[1]).toEqual({
      method: 'okr.update',
      payload: { goalId: 'okr_a', title: '改名后' },
    });
    expect(slice().goals.map((entry) => entry.id)).toEqual(['okr_b', 'okr_a']);
    expect(slice().goals[1]!.title).toBe('改名后');
  });

  it('updateKeyResult：最后一个关键结果勾选完成 → 目标移出进行中、已完成总数 +1、同步进已加载的已完成列表', async () => {
    responses.push(listResponse([goal('okr_a', { keyResults: [kr('okr_a', 'krk_1')] })], 0));
    await botOkr.load('bot_1');
    responses.push(listResponse([], 0));
    await botOkr.loadDone();

    responses.push({
      goal: goal('okr_a', {
        status: 'completed',
        completedAt: 20,
        keyResults: [kr('okr_a', 'krk_1', { done: true, doneAt: 20 })],
      }),
    });
    await botOkr.updateKeyResult('krk_1', { done: true });
    expect(calls.at(-1)).toEqual({
      method: 'okr.updateKeyResult',
      payload: { keyResultId: 'krk_1', done: true },
    });
    expect(slice().goals).toEqual([]);
    expect(slice().doneCount).toBe(1);
    expect(slice().doneGoals.map((entry) => entry.id)).toEqual(['okr_a']);
    expect(slice().doneGoals[0]!.status).toBe('completed');
  });

  it('已完成目标加关键结果（后端退回进行中）→ 回到进行中列表、已完成总数 -1、从已完成列表移除', async () => {
    responses.push(listResponse([], 1));
    await botOkr.load('bot_1');
    responses.push(
      listResponse(
        [
          goal('okr_done', {
            status: 'completed',
            completedAt: 10,
            keyResults: [kr('okr_done', 'krk_1', { done: true })],
          }),
        ],
        1,
      ),
    );
    await botOkr.loadDone();

    const revived = goal('okr_done', {
      status: 'active',
      completedAt: null,
      keyResults: [kr('okr_done', 'krk_1', { done: true }), kr('okr_done', 'krk_2')],
    });
    responses.push({ goal: revived });
    await botOkr.addKeyResult('okr_done', '新关键结果');
    expect(calls.at(-1)).toEqual({
      method: 'okr.addKeyResult',
      payload: { goalId: 'okr_done', title: '新关键结果' },
    });
    expect(slice().goals.map((entry) => entry.id)).toEqual(['okr_done']);
    expect(slice().doneGoals).toEqual([]);
    expect(slice().doneCount).toBe(0);
  });

  it('deleteKeyResult 使剩余关键结果全部完成 → 目标自动转入已完成', async () => {
    responses.push(
      listResponse(
        [
          goal('okr_a', {
            keyResults: [kr('okr_a', 'krk_1', { done: true }), kr('okr_a', 'krk_2')],
          }),
        ],
        0,
      ),
    );
    await botOkr.load('bot_1');

    responses.push({
      goal: goal('okr_a', {
        status: 'completed',
        completedAt: 30,
        keyResults: [kr('okr_a', 'krk_1', { done: true })],
      }),
    });
    await botOkr.deleteKeyResult('krk_2');
    expect(calls.at(-1)).toEqual({
      method: 'okr.deleteKeyResult',
      payload: { keyResultId: 'krk_2' },
    });
    expect(slice().goals).toEqual([]);
    expect(slice().doneCount).toBe(1);
    // 已完成列表没加载过：不凭空塞条目（进入时才拉）。
    expect(slice().doneGoals).toEqual([]);
    expect(botOkr.goalOf('okr_a')?.status).toBe('completed');
  });

  it('deleteGoal：移出列表、清掉已知目标；删除已完成目标同步扣减已完成总数', async () => {
    responses.push(listResponse([goal('okr_a'), goal('okr_b', { createdAt: 2 })], 0));
    await botOkr.load('bot_1');

    responses.push({ goal: goal('okr_a') });
    await botOkr.deleteGoal('okr_a');
    expect(calls.at(-1)).toEqual({ method: 'okr.delete', payload: { goalId: 'okr_a' } });
    expect(slice().goals.map((entry) => entry.id)).toEqual(['okr_b']);
    expect(botOkr.goalOf('okr_a')).toBeNull();

    responses.push(listResponse([], 1));
    // 重拉里进行中目标消失（okr_b 也没了）会补拉一次已完成列表。
    responses.push(listResponse([goal('okr_done', { status: 'completed', completedAt: 1 })], 1));
    await botOkr.refresh();
    responses.push({
      goal: goal('okr_done', { status: 'completed', completedAt: 1 }),
    });
    await botOkr.deleteGoal('okr_done');
    expect(slice().doneCount).toBe(0);
  });

  it('写操作在途期间换了 Bot：返回值不写进新 Bot 的切片', async () => {
    responses.push(listResponse([goal('okr_a')], 0));
    await botOkr.load('bot_1');

    const pending = deferred<unknown>();
    responses.push(() => pending.promise);
    const updating = botOkr.updateKeyResult('krk_1', { done: true });

    responses.push(listResponse([goal('okr_b', { botId: 'bot_2' })], 0));
    await botOkr.load('bot_2');

    pending.resolve({
      goal: goal('okr_a', {
        status: 'completed',
        keyResults: [kr('okr_a', 'krk_1', { done: true })],
      }),
    });
    await updating;
    expect(slice().botId).toBe('bot_2');
    expect(slice().goals.map((entry) => entry.id)).toEqual(['okr_b']);
    expect(slice().doneCount).toBe(0);
  });
});

describe('botOkr：okr.changed 去抖重拉', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    calls.length = 0;
    responses.length = 0;
    botOkr.reset('local');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('同一窗口内多次变更只重拉一次；按载荷 botId 过滤别的 Bot', async () => {
    responses.push(listResponse([goal('okr_a')], 0));
    await botOkr.load('bot_1');
    expect(calls).toHaveLength(1);

    handlers['okr.changed']?.({ botId: 'bot_other' });
    await vi.advanceTimersByTimeAsync(OKR_CHANGED_DEBOUNCE_MS);
    expect(calls).toHaveLength(1);

    responses.push(listResponse([goal('okr_a'), goal('okr_b')], 1));
    handlers['okr.changed']?.({ botId: 'bot_1', goalId: 'okr_a' });
    handlers['okr.changed']?.({ botId: 'bot_1', goalId: 'okr_b' });
    handlers['okr.changed']?.({});
    await vi.advanceTimersByTimeAsync(OKR_CHANGED_DEBOUNCE_MS - 1);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ method: 'okr.list', payload: { botId: 'bot_1', scope: 'active' } });
    expect(slice().goals.map((entry) => entry.id)).toEqual(['okr_b', 'okr_a']);
    expect(slice().doneCount).toBe(1);
  });

  it('已完成列表已加载时，事件重拉一并刷新已完成列表', async () => {
    responses.push(listResponse([goal('okr_a')], 1));
    await botOkr.load('bot_1');
    responses.push(listResponse([goal('okr_done', { status: 'completed' })], 1));
    await botOkr.loadDone();
    expect(calls).toHaveLength(2);

    responses.push(listResponse([], 1));
    responses.push(listResponse([goal('okr_done', { status: 'completed', title: '改名后' })], 1));
    handlers['okr.changed']?.({ botId: 'bot_1' });
    await vi.advanceTimersByTimeAsync(OKR_CHANGED_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(1);

    expect(calls.map((call) => call.payload.scope)).toEqual(['active', 'done', 'active', 'done']);
    expect(slice().doneGoals[0]!.title).toBe('改名后');
  });

  it('reset 后未加载的切片不触发重拉（无当前 Bot）', async () => {
    responses.push(listResponse([], 0));
    await botOkr.load('bot_1');
    botOkr.reset('local');
    const before = calls.length;
    handlers['okr.changed']?.({ botId: 'bot_1' });
    await vi.advanceTimersByTimeAsync(OKR_CHANGED_DEBOUNCE_MS);
    expect(calls).toHaveLength(before);
  });
});
describe('botOkr：known 重建（详情页口径）与刷新口径', () => {
  beforeEach(() => {
    calls.length = 0;
    responses.length = 0;
    botOkr.reset('local');
  });

  it('自己勾完最后一个关键结果：goalOf 返回已完成目标；随后的重拉不把它打回兜底', async () => {
    responses.push(listResponse([goal('okr_a', { keyResults: [kr('okr_a', 'krk_1')] })], 0));
    await botOkr.load('bot_1');

    responses.push({
      goal: goal('okr_a', {
        status: 'completed',
        completedAt: 20,
        keyResults: [kr('okr_a', 'krk_1', { done: true, doneAt: 20 })],
      }),
    });
    await botOkr.updateKeyResult('krk_1', { done: true });
    expect(botOkr.goalOf('okr_a')?.status).toBe('completed');

    // 写回后 okr.changed 触发的重拉：进行中列表已空、已完成列表未加载（不预取），
    // 写返回值快照保留，详情页仍显示已完成。
    responses.push(listResponse([], 1));
    await botOkr.refresh();
    const current = botOkr.goalOf('okr_a');
    expect(current?.status).toBe('completed');
    expect(current?.keyResults[0]?.done).toBe(true);
    expect(slice().doneLoaded).toBe(false);
    expect(slice().doneGoals).toEqual([]);
    // 只拉了两次 okr.list(active)（初始 load + 这次 refresh），没有多余的已完成预取。
    expect(
      calls.filter((call) => call.method === 'okr.list').map((call) => call.payload.scope),
    ).toEqual(['active', 'active']);
  });

  it('别处删掉进行中目标后重拉：goalOf 走兜底（null），不再留着旧快照', async () => {
    responses.push(listResponse([goal('okr_a'), goal('okr_b', { createdAt: 2 })], 0));
    await botOkr.load('bot_1');

    responses.push(listResponse([goal('okr_b', { createdAt: 2 })], 0));
    responses.push(listResponse([], 0));
    await botOkr.refresh();
    expect(botOkr.goalOf('okr_a')).toBeNull();
    expect(botOkr.goalOf('okr_b')?.title).toBe('目标 okr_b');
    // 有进行中目标消失且已完成列表未加载：补拉一次已完成以区分「已完成」与「已删除」。
    expect(calls.map((call) => call.payload.scope)).toEqual(['active', 'active', 'done']);
  });

  it('别处勾完最后一项后重拉：补拉已完成列表，详情页拿到已完成徽标', async () => {
    responses.push(listResponse([goal('okr_a', { keyResults: [kr('okr_a', 'krk_1')] })], 0));
    await botOkr.load('bot_1');

    responses.push(listResponse([], 1));
    responses.push(
      listResponse(
        [
          goal('okr_a', {
            status: 'completed',
            completedAt: 5,
            keyResults: [kr('okr_a', 'krk_1', { done: true, doneAt: 5 })],
          }),
        ],
        1,
      ),
    );
    await botOkr.refresh();
    expect(botOkr.goalOf('okr_a')?.status).toBe('completed');
    expect(slice().doneLoaded).toBe(true);
    expect(slice().doneGoals.map((entry) => entry.id)).toEqual(['okr_a']);
  });

  it('已完成列表首屏加载在途时 refresh 一并刷新已完成（不让首屏快照过期）', async () => {
    responses.push(listResponse([goal('okr_a')], 1));
    await botOkr.load('bot_1');

    const pendingDone = deferred<unknown>();
    responses.push(() => pendingDone.promise);
    const firstDone = botOkr.loadDone();
    expect(slice().doneLoading).toBe(true);
    expect(slice().doneLoaded).toBe(false);

    responses.push(listResponse([goal('okr_a')], 2));
    responses.push(
      listResponse(
        [
          goal('okr_done1', { status: 'completed', createdAt: 1 }),
          goal('okr_done2', { status: 'completed', createdAt: 2 }),
        ],
        2,
      ),
    );
    await botOkr.refresh();
    expect(slice().doneLoaded).toBe(true);
    expect(slice().doneCount).toBe(2);
    expect(slice().doneGoals.map((entry) => entry.id)).toEqual(['okr_done2', 'okr_done1']);
    expect(slice().doneLoading).toBe(false);

    // 旧的在途 loadDone 回来作废：不覆盖 refresh 拉到的更新数据。
    pendingDone.resolve(listResponse([goal('okr_done1', { status: 'completed' })], 1));
    await firstDone;
    expect(slice().doneGoals.map((entry) => entry.id)).toEqual(['okr_done2', 'okr_done1']);
    expect(slice().doneCount).toBe(2);
  });
});

describe('botOkr：自身写操作不触发多余重拉', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    calls.length = 0;
    responses.length = 0;
    botOkr.reset('local');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('自己写回后的同目标 okr.changed 回执被消费不重拉；别的目标照常重拉', async () => {
    responses.push(
      listResponse(
        [
          goal('okr_a', {
            keyResults: [kr('okr_a', 'krk_1'), kr('okr_a', 'krk_2', { createdAt: 2 })],
          }),
        ],
        0,
      ),
    );
    await botOkr.load('bot_1');

    responses.push({
      goal: goal('okr_a', {
        keyResults: [
          kr('okr_a', 'krk_1', { done: true, doneAt: 3 }),
          kr('okr_a', 'krk_2', { createdAt: 2 }),
        ],
      }),
    });
    await botOkr.updateKeyResult('krk_1', { done: true });
    const list = () => calls.filter((call) => call.method === 'okr.list');
    expect(list()).toHaveLength(1);

    handlers['okr.changed']?.({ botId: 'bot_1', goalId: 'okr_a' });
    await vi.advanceTimersByTimeAsync(OKR_CHANGED_DEBOUNCE_MS);
    expect(list()).toHaveLength(1);

    responses.push(listResponse([goal('okr_a')], 0));
    handlers['okr.changed']?.({ botId: 'bot_1', goalId: 'okr_b' });
    await vi.advanceTimersByTimeAsync(OKR_CHANGED_DEBOUNCE_MS);
    expect(list()).toHaveLength(2);
  });

  it('同目标的新事件在认领窗口之后到达：照常重拉对账', async () => {
    responses.push(listResponse([goal('okr_a', { keyResults: [kr('okr_a', 'krk_1')] })], 0));
    await botOkr.load('bot_1');

    responses.push({
      goal: goal('okr_a', {
        keyResults: [kr('okr_a', 'krk_1', { done: true, doneAt: 3 })],
      }),
    });
    await botOkr.updateKeyResult('krk_1', { done: true });
    const list = () => calls.filter((call) => call.method === 'okr.list');
    expect(list()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(OKR_SELF_CHANGED_WINDOW_MS + 1);
    responses.push(listResponse([goal('okr_a')], 0));
    handlers['okr.changed']?.({ botId: 'bot_1', goalId: 'okr_a' });
    await vi.advanceTimersByTimeAsync(OKR_CHANGED_DEBOUNCE_MS);
    expect(list()).toHaveLength(2);
  });
});
