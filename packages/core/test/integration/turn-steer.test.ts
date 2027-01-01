import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createTestStack,
  listMessages,
  listRuns,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  waitForRun,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

/**
 * 对话轮运行中收到用户新消息：直接 steer 注入正在执行的思考 Loop
 * （docs/design/02-execution.md §Mailbox）——不等本轮结束、不另起一轮、不重复投递。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

async function start(options: Parameters<typeof createTestStack>[0] = {}): Promise<TestStack> {
  const stack = await createTestStack(options);
  stacks.push(stack);
  return stack;
}

function turnWith(text: string) {
  return (req: MockChatRequest) =>
    !req.lastUserText().includes('<task_brief') && req.lastUserText().includes(text);
}

describe('mid-turn user message steer', () => {
  it('steers a new user message into the streaming turn: the next request carries it, single turn', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小注');
    const conv = await openDirect(core, bot.id);

    const draft = step().inTurn().expect(turnWith('先查一下日志')).hold().replyText('草稿不该发出');
    llm.script('mock-main', [
      draft,
      step().inTurn().expect(turnWith('顺便看看磁盘')).replyText('日志和磁盘都看完了'),
    ]);

    const [m1] = await sendBatch(core, conv.id, ['先查一下日志']);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'first request at mock',
    });

    const [m2] = await sendBatch(core, conv.id, ['顺便看看磁盘']);
    // 注入发生在同一轮里：此刻仍只有一个 running 的对话轮
    const runningTurns = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn');
    expect(runningTurns).toHaveLength(1);
    expect(runningTurns[0]!.status).toBe('running');

    draft.release();
    const run = await waitForRun(core, conv.id, 'completed');
    await new Promise((r) => setTimeout(r, 150));

    // 只有一个对话轮：steer 让同一个 run 继续跑，不为第二条消息另起一轮
    const turns = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn');
    expect(turns).toHaveLength(1);
    expect(run.id).toBe(turns[0]!.id);
    // 触发记录并入第二条消息
    expect(run.triggerMessageIds).toEqual([m1!.id, m2!.id]);

    const reqs = llm.requestsFor('mock-main');
    expect(reqs).toHaveLength(2);
    // 第一条请求发出时模型还没看到第二条消息
    expect(JSON.stringify(reqs[0]!.body.messages)).not.toContain('顺便看看磁盘');
    // 第二条请求就是 steer 注入的用户消息（宿主说明 + 触发段），不是发前拦截草稿
    const steerText = reqs[1]!.lastUserText();
    expect(steerText).toContain('已直接注入本轮');
    expect(steerText).toMatch(/<trigger reason="direct">[\s\S]*顺便看看磁盘/);
    expect(steerText).not.toContain('尚未发出');

    // 最终回复只发一次，草稿不发出
    const botTexts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(botTexts).toEqual(['日志和磁盘都看完了']);
    // 引擎的 steer 事件照常落一条 steer 步骤
    const steps = await stack.core.services.domain!.runs.stepsFor(run.id);
    expect(steps.some((row) => row.type === 'steer')).toBe(true);
  }, 20_000);

  it('buffers / starts the next turn when the running turn finishes while the steer is still rendering', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小迟');
    const conv = await openDirect(core, bot.id);

    const draft = step().inTurn().expect(turnWith('第一条')).hold().replyText('第一轮答复');
    llm.script('mock-main', [
      draft,
      step().inTurn().expect(turnWith('迟到的新消息')).replyText('第二轮答复'),
    ]);

    const [m1] = await sendBatch(core, conv.id, ['第一条']);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'first request held',
    });

    // 把 steer 登记里的渲染（#renderOptionsFor → bots.listActive）卡住：渲染期间本轮收尾。
    const bots = core.services.domain!.bots;
    const origListActive = bots.listActive.bind(bots);
    let gateRelease: (() => void) | null = null;
    let enteredResolve: (() => void) | null = null;
    const entered = new Promise<void>((resolve) => (enteredResolve = resolve));
    const spy = vi.spyOn(bots, 'listActive').mockImplementation(async () => {
      if ((new Error().stack ?? '').includes('#steerIntoRunningTurn')) {
        enteredResolve?.();
        await new Promise<void>((resolve) => (gateRelease = resolve));
      }
      return await origListActive();
    });

    // 第二条消息进入 steer，但在渲染中被卡住（sendBatch 等 messages.send 的投递完成）
    const sending = sendBatch(core, conv.id, ['迟到的新消息']);
    await entered;

    // 期间本轮收尾
    draft.release();
    const first = await waitForRun(core, conv.id, 'completed');
    expect(first.triggerMessageIds).toEqual([m1!.id]);

    // 放行渲染：本轮已不在 #activeRuns → 不再写进死 run 的登记表，退回 mailbox 起下一轮
    gateRelease!();
    const [m2] = await sending;
    const turns = await waitFor(
      async () => {
        const rows = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn');
        return rows.length >= 2 && rows.every((r) => r.status === 'completed') ? rows : null;
      },
      { label: 'second turn completes' },
    );
    const second = turns.find((row) => row.id !== first.id)!;
    expect(second.triggerMessageIds).toEqual([m2!.id]);

    const botTexts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(botTexts).toEqual(['第一轮答复', '第二轮答复']);
    spy.mockRestore();
  }, 20_000);

  it('drops the stale active entry when a turn crashes while wiring the engine: later steers still reach the live turn', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小崩');
    const conv = await openDirect(core, bot.id);

    // 在 #activeRuns.set 之后、handle.done 之前抛错（#deliverInterimTexts 读 runs 抛错）
    const runsService = core.services.domain!.runs;
    const origGet = runsService.get.bind(runsService);
    let crashOnce = true;
    const spy = vi.spyOn(runsService, 'get').mockImplementation(async (id: string) => {
      if (crashOnce && (new Error().stack ?? '').includes('#deliverInterimTexts')) {
        crashOnce = false;
        throw new Error('simulated crash while wiring the turn');
      }
      return await origGet(id);
    });

    await sendBatch(core, conv.id, ['会让本轮崩溃']);
    const crashed = await waitForRun(core, conv.id, 'failed');
    spy.mockRestore();

    // 新的一轮运行中再发一条消息：steer 必须进入这个活着的轮（不是残留的死条目）
    const held = step().inTurn().expect(turnWith('第二轮开始')).hold().replyText('草稿不该发出');
    llm.script('mock-main', [
      held,
      step().inTurn().expect(turnWith('插一句')).replyText('两轮之后的答复'),
    ]);
    const [m2] = await sendBatch(core, conv.id, ['第二轮开始']);
    await waitFor(
      () =>
        llm.requestsFor('mock-main').some((req) => req.lastUserText().includes('第二轮开始'))
          ? true
          : null,
      { label: 'second turn request held' },
    );
    const [m3] = await sendBatch(core, conv.id, ['插一句']);
    held.release();

    const live = await waitForRun(core, conv.id, 'completed');
    await new Promise((r) => setTimeout(r, 150));

    expect(live.id).not.toBe(crashed.id);
    expect(live.triggerMessageIds).toEqual([m2!.id, m3!.id]);
    const turns = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn');
    expect(turns).toHaveLength(2);
    const reqs = llm.requestsFor('mock-main');
    expect(
      reqs.some(
        (req) =>
          req.lastUserText().includes('已直接注入本轮') && req.lastUserText().includes('插一句'),
      ),
    ).toBe(true);
  }, 20_000);

  it('steers a user message that arrives while the turn waits between tool calls', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小段');
    const conv = await openDirect(core, bot.id);

    const secondHold = step()
      .inTurn()
      .expect(turnWith('开始分两段说'))
      .hold()
      .replyText('这段草稿不该发出');
    llm.script('mock-main', [
      step().inTurn().replyToolCall('send_message', { text: '第一段进度' }),
      secondHold,
      step().inTurn().expect(turnWith('改个说法')).replyText('最终答复：改好了'),
    ]);

    const [m1] = await sendBatch(core, conv.id, ['开始分两段说']);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 2 ? true : null), {
      label: 'second request held after send_message',
    });

    const [m2] = await sendBatch(core, conv.id, ['改个说法']);
    secondHold.release();

    const run = await waitForRun(core, conv.id, 'completed');
    await new Promise((r) => setTimeout(r, 150));

    const turns = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn');
    expect(turns).toHaveLength(1);
    expect(run.triggerMessageIds).toEqual([m1!.id, m2!.id]);

    const botTexts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    // 工具已发出的那段照发；草稿被 steer 的新消息接管，最终答复改口
    expect(botTexts).toEqual(['第一段进度', '最终答复：改好了']);
    const reqs = llm.requestsFor('mock-main');
    expect(reqs).toHaveLength(3);
    expect(reqs[2]!.lastUserText()).toContain('已直接注入本轮');
    expect(reqs[2]!.lastUserText()).toContain('改个说法');
  }, 20_000);
});
