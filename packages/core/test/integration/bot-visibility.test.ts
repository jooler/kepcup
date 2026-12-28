import { afterEach, describe, expect, it } from 'vitest';
import type { Conversation, Delegation } from '@kepcup/shared';
import { AppError, withCaller, type CoreHarness } from '@kepcup/core';
import {
  createTestStack,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  waitForRun,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import { rawMain } from '../support/raw-db.js';

/**
 * Bot 可见性钩子（`CoreServicesOptions.botVisibility`，团队服务端跨成员发现 /
 * 委派的前置）：缺省 = 现状不做过滤；提供后 `list_bots` 按当前运行主体过滤，
 * `delegate_to_bot` / `relay_to_bot` / `message_bot` 的目标校验同样叠加，且
 * 不可见目标与「不存在」返回同一错误（不泄露存在性）。
 */

const stacks: TestStack[] = [];
afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

async function start(options: Parameters<typeof createTestStack>[0] = {}): Promise<TestStack> {
  const stack = await createTestStack(options);
  stacks.push(stack);
  return stack;
}

async function callAs(
  core: CoreHarness,
  method: string,
  input: Record<string, unknown> | undefined,
  principalId: string,
): Promise<unknown> {
  const spec = core.services.appMethods[method];
  if (spec === undefined) throw new Error(`method not bound: ${method}`);
  const parsed = input === undefined ? undefined : spec.input.safeParse(input);
  if (parsed !== undefined && !parsed.success) {
    throw new AppError('INVALID_INPUT', `Invalid input for ${method}`);
  }
  return withCaller({ principalId }, async () =>
    spec.output.parse(await spec.handle(parsed?.data)),
  );
}

async function openDirectAs(
  core: CoreHarness,
  botId: string,
  principalId: string,
): Promise<Conversation> {
  const result = (await callAs(core, 'conversations.openDirect', { botId }, principalId)) as {
    conversation: Conversation;
  };
  return result.conversation;
}

const delegationRows = (core: CoreHarness): Array<{ id: string; status: string }> =>
  rawMain(core.services).prepare('select id, status from delegations').all() as Array<{
    id: string;
    status: string;
  }>;

describe('bot visibility hook', () => {
  it('缺省（不传钩子）：list_bots 仍返回全部其他活跃 Bot', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const a = await makeBot(core, '小甲');
    const b = await makeBot(core, '小乙');
    const conv = await openDirect(core, a.id);
    const bConv = await openDirect(core, b.id);
    const created = (await core.rpc.call('sidebar.sections.create', { name: '研发' })) as {
      sectionId: string;
    };
    await core.rpc.call('sidebar.assign', {
      conversationId: bConv.id,
      sectionId: created.sectionId,
    });
    llm.script('mock-main', [step().replyToolCall('list_bots', {}), step().replyText('查到了')]);
    await sendBatch(core, conv.id, ['通讯录里都有谁？']);
    await waitForRun(core, conv.id, 'completed');
    const requests = llm.requestsFor('mock-main');
    const toolResult = JSON.stringify(requests[1]!.body.messages);
    expect(toolResult).toContain(b.id);
    expect(toolResult).toContain('分组：研发');
    expect(toolResult).not.toContain(`${a.id} |`);
  }, 30_000);

  it('提供钩子：list_bots 按运行主体过滤，三处委派目标校验拒绝且不泄露存在性', async () => {
    const allowed = new Set<string>();
    const calls: Array<{ botId: string; principalId: string | null }> = [];
    const stack = await start({
      principals: { describe: (id) => ({ name: `成员 ${id}` }) },
      botVisibility: async ({ botId, principalId }) => {
        calls.push({ botId, principalId });
        return allowed.has(botId);
      },
    });
    const { core, llm } = stack;
    const a = await makeBot(core, '小甲');
    const hidden = await makeBot(core, '小乙');
    const visible = await makeBot(core, '小丙');
    allowed.add(visible.id);
    const conv = await openDirectAs(core, a.id, 'mbr_A');

    llm.script('mock-main', [
      step().replyToolCall('list_bots', {}),
      step().replyToolCall('delegate_to_bot', { bot_id: hidden.id, task: '做点事' }),
      step().replyToolCall('relay_to_bot', { bot_id: hidden.id, message: '转告一下' }),
      step().replyToolCall('message_bot', { bot_id: hidden.id, message: '聊聊' }),
      step().replyText('都不行'),
    ]);
    await sendBatch(core, conv.id, ['查查通讯录再联系小乙']);
    await waitForRun(core, conv.id, 'completed');

    const requests = llm.requestsFor('mock-main');
    expect(requests).toHaveLength(5);
    // 1) list_bots 结果：含可见的「小丙」，不含隐藏的「小乙」与自己。
    const listResult = JSON.stringify(requests[1]!.body.messages);
    expect(listResult).toContain(visible.id);
    expect(listResult).not.toContain(hidden.id);
    expect(listResult).not.toContain(`${a.id} |`);
    // 2) 三处委派工具的目标校验：不可见 = 与「不存在」同一错误文案。
    for (const request of [requests[2]!, requests[3]!, requests[4]!]) {
      const body = JSON.stringify(request.body.messages);
      expect(body).toContain(`员工 ${hidden.id} 不存在或已删除（先用 list_bots 查看通讯录）`);
    }
    // 3) 没有落任何委派行或配对会话。
    expect(delegationRows(core)).toHaveLength(0);
    const pairs = rawMain(core.services)
      .prepare("select id from conversations where type = 'bot_direct'")
      .all();
    expect(pairs).toHaveLength(0);
    // 4) 钩子拿到的是当前运行主体（runs.principal_id = 会话 owner）。
    expect(calls.some((call) => call.botId === hidden.id && call.principalId === 'mbr_A')).toBe(
      true,
    );
  }, 30_000);

  it('提供钩子：可见目标可正常委派并完成', async () => {
    const allowed = new Set<string>();
    const stack = await start({
      principals: { describe: (id) => ({ name: `成员 ${id}` }) },
      botVisibility: ({ botId }) => allowed.has(botId),
    });
    const { core, llm } = stack;
    const a = await makeBot(core, '小甲');
    const c = await makeBot(core, '小丙');
    allowed.add(c.id);
    const conv = await openDirectAs(core, a.id, 'mbr_A');
    const isDelegatedTrigger = (req: MockChatRequest) =>
      req.lastUserText().includes('<trigger reason="delegation"');

    llm.script('mock-main', [
      step().replyToolCall('delegate_to_bot', { bot_id: c.id, task: '帮我核对一下' }),
      step().replyText('已转交'),
      step().expect(isDelegatedTrigger).replyText('核对完了'),
      step().replyText('小丙已完成'),
    ]);
    await sendBatch(core, conv.id, ['交给小丙']);
    const done = await waitFor(
      async () => {
        const row = delegationRows(core)[0];
        return row?.status === 'completed' ? row : null;
      },
      { label: 'delegation completed', timeoutMs: 20_000 },
    );
    const delegation = (await core.services.domain!.delegations.getOrThrow(done.id)) as Delegation;
    expect(delegation.toBotId).toBe(c.id);
  }, 30_000);
});

describe('list_bots extra bot source', () => {
  const card = (overrides: { id: string; name: string; source?: string; group?: string }) => ({
    id: overrides.id,
    name: overrides.name,
    bio: `${overrides.name} 简介`,
    expertise: '专长',
    responsibilities: '职责',
    butler: false,
    ...(overrides.group !== undefined ? { group: overrides.group } : {}),
    ...(overrides.source !== undefined ? { source: overrides.source } : {}),
  });

  it('额外来源卡片拼接到本地结果之后：按（来源 + id）去重并保留来源标注', async () => {
    let localBotId = '';
    const stack = await start({
      extraBots: () => [
        card({ id: 'bot_ext_1', name: '团队甲', source: '团队A', group: '研发' }),
        card({ id: 'bot_ext_1', name: '团队甲', source: '团队A' }),
        card({ id: localBotId, name: '团队乙', source: '团队A' }),
        card({ id: 'bot_ext_1', name: '团队丙', source: '团队B' }),
      ],
    });
    const { core, llm } = stack;
    const a = await makeBot(core, '小甲');
    const b = await makeBot(core, '小乙');
    localBotId = b.id;
    const conv = await openDirect(core, a.id);
    const bConv = await openDirect(core, b.id);
    const created = (await core.rpc.call('sidebar.sections.create', { name: '写作' })) as {
      sectionId: string;
    };
    await core.rpc.call('sidebar.assign', {
      conversationId: bConv.id,
      sectionId: created.sectionId,
    });
    llm.script('mock-main', [step().replyToolCall('list_bots', {}), step().replyText('查到了')]);
    await sendBatch(core, conv.id, ['通讯录里都有谁？']);
    await waitForRun(core, conv.id, 'completed');
    const requests = llm.requestsFor('mock-main');
    const toolResult = JSON.stringify(requests[1]!.body.messages);
    expect(toolResult).toContain(`- ${b.id} | 小乙 | 分组：写作 |`);
    expect(toolResult).toContain('- bot_ext_1 | 团队甲（来源：团队A） | 分组：研发 |');
    // 团队 Bot 与本地 Bot 同 id：两条都在、不互相覆盖，靠名称 + 来源标注区分。
    expect(toolResult).toContain(`- ${b.id} | 团队乙（来源：团队A） |`);
    expect(toolResult).toContain('- bot_ext_1 | 团队丙（来源：团队B） |');
    expect(toolResult).toContain('通讯录（4 个员工）');
    // 同 id 不同来源各保留一条（本地「小乙」+ 团队乙），完全重复的团队甲去重。
    expect(toolResult.match(/团队甲（来源：团队A）/g)).toHaveLength(1);
  }, 30_000);

  it('额外来源抛错：降级为只返回本地名片', async () => {
    const stack = await start({
      extraBots: () => {
        throw new Error('team directory unavailable');
      },
    });
    const { core, llm } = stack;
    const a = await makeBot(core, '小甲');
    const b = await makeBot(core, '小乙');
    const conv = await openDirect(core, a.id);
    llm.script('mock-main', [step().replyToolCall('list_bots', {}), step().replyText('查到了')]);
    await sendBatch(core, conv.id, ['通讯录里都有谁？']);
    await waitForRun(core, conv.id, 'completed');
    const requests = llm.requestsFor('mock-main');
    const toolResult = JSON.stringify(requests[1]!.body.messages);
    expect(toolResult).toContain(`- ${b.id} | 小乙 |`);
    expect(toolResult).toContain('通讯录（1 个员工）');
  }, 30_000);
});
