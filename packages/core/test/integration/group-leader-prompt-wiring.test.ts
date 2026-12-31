import { afterEach, describe, expect, it } from 'vitest';
import type { Bot } from '@kepcup/shared';
import {
  createTestStack,
  isTaskRequest,
  listRuns,
  openDirect,
  sendBatch,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

/**
 * `<group_leader_rules>` / `<group_members>` 的实际接线：orchestrator 为分组负责人
 * 按左栏分组查出组员摘要（排除自己与管家）并把最终工具面传入提示词；非负责人不注入。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

const MANAGEMENT_TOOLS = [
  'create_group_member',
  'delete_group_member',
  'set_member_workdir',
  'set_member_plugins',
  'enable_member_plugin',
] as const;

function toolNames(request: MockChatRequest): string[] {
  return ((request.body.tools ?? []) as Array<{ function?: { name?: string } }>).map(
    (tool) => tool.function?.name ?? '',
  );
}

function systemText(request: MockChatRequest): string {
  const first = (request.body.messages ?? [])[0] as
    { role?: string; content?: unknown } | undefined;
  return first?.role === 'system' && typeof first.content === 'string' ? first.content : '';
}

function sectionBody(text: string, tag: string): string {
  const start = text.indexOf(`<${tag}>`);
  const end = text.indexOf(`</${tag}>`, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start + tag.length + 2, end);
}

async function setupGroup(stack: TestStack): Promise<{
  core: TestStack['core'];
  leader: Bot;
  member: Bot;
  sectionId: string;
  leaderConvId: string;
  memberConvId: string;
}> {
  const { core } = stack;
  const domain = core.services.domain;
  if (domain === null) throw new Error('domain services unavailable');
  const leader = await domain.bots.create(
    {
      identity: { name: '组长', bio: '统筹研发组' },
      role: { expertise: '统筹协作', responsibilities: '维护研发组日常运行' },
    },
    { kind: 'coding' },
  );
  const member = await domain.bots.create(
    {
      identity: { name: '小甲', bio: '负责整理研究资料' },
      role: { expertise: '信息检索', responsibilities: '每周整理文献' },
    },
    { kind: 'writing' },
  );
  const created = (await core.rpc.call('sidebar.sections.create', { name: '研发' })) as {
    sectionId: string;
  };
  const leaderConv = await openDirect(core, leader.id);
  const memberConv = await openDirect(core, member.id);
  await core.rpc.call('sidebar.assign', {
    conversationId: leaderConv.id,
    sectionId: created.sectionId,
  });
  await core.rpc.call('sidebar.assign', {
    conversationId: memberConv.id,
    sectionId: created.sectionId,
  });
  await core.rpc.call('sidebar.setBotLeader', { botId: leader.id, enabled: true });
  return {
    core,
    leader,
    member,
    sectionId: created.sectionId,
    leaderConvId: leaderConv.id,
    memberConvId: memberConv.id,
  };
}

describe('<group_leader_rules> / <group_members> 接线', () => {
  it('leader turn: injects identity rules + member roster, and names no management tool absent from the turn surface', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, member, leaderConvId } = await setupGroup(stack);
    const { llm } = stack;

    llm.script('mock-main', [
      step()
        .expect((req) => req.lastUserText().includes('看看组里现在的情况'))
        .replyText('组里现在有小甲，负责整理资料。'),
    ]);
    await sendBatch(core, leaderConvId, ['看看组里现在的情况']);
    await waitFor(
      async () =>
        (await listRuns(core, leaderConvId)).find(
          (run) => run.loopType === 'turn' && run.status === 'completed',
        ) ?? null,
      { label: 'leader turn completed', timeoutMs: 20_000 },
    );

    const request = llm
      .requestsFor('mock-main')
      .find((req) => req.lastUserText().includes('看看组里现在的情况'));
    expect(request).toBeDefined();
    const text = systemText(request!);
    const tools = toolNames(request!);

    expect(text).toContain('<group_leader_rules>');
    expect(text).toContain('<group_members>');
    const rules = sectionBody(text, 'group_leader_rules');
    expect(rules).toContain('「研发」分组的负责人');
    expect(rules).toContain('本轮是对话轮（只读）');
    expect(rules).toContain('propose_profile_change');
    expect(rules).toContain('list_bots');
    expect(rules).toContain('start_task');
    for (const name of MANAGEMENT_TOOLS) {
      expect(tools, name).not.toContain(name);
      expect(rules, name).not.toContain(name);
    }

    const members = sectionBody(text, 'group_members');
    expect(members).toContain('本分组「研发」共 1 名成员（不含你');
    expect(members).toContain(`小甲（${member.id}）`);
    expect(members).toContain('负责整理研究资料');
    expect(members).toContain('擅长：信息检索');
    expect(members).toContain('职责：每周整理文献');
    expect(members).toContain('可以主动提醒用户');
    expect(members).toContain('克制');
    expect(members).toContain('取得用户同意后再修改组员 Profile');
    // 负责人自己不算组员（不出现在摘要列表行里）。
    expect(members).not.toContain('组长（');
  }, 40_000);

  it('non-leader member turn: neither <group_leader_rules> nor <group_members> is injected', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, memberConvId } = await setupGroup(stack);
    const { llm } = stack;

    llm.script('mock-main', [
      step()
        .expect((req) => req.lastUserText().includes('你现在在哪个组'))
        .replyText('我在研发组，组长是组长。'),
    ]);
    await sendBatch(core, memberConvId, ['你现在在哪个组']);
    await waitFor(
      async () =>
        (await listRuns(core, memberConvId)).find(
          (run) => run.loopType === 'turn' && run.status === 'completed',
        ) ?? null,
      { label: 'member turn completed', timeoutMs: 20_000 },
    );

    const request = llm
      .requestsFor('mock-main')
      .find((req) => req.lastUserText().includes('你现在在哪个组'));
    expect(request).toBeDefined();
    const text = systemText(request!);
    expect(text).not.toContain('<group_leader_rules>');
    expect(text).not.toContain('<group_members>');
  }, 40_000);

  it('leader roster: only same-group active non-butler members; other groups / unassigned / butler / deleted are excluded and interviewing is marked', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, member, sectionId, leaderConvId } = await setupGroup(stack);
    const { llm } = stack;
    const domain = core.services.domain;
    if (domain === null) throw new Error('domain services unavailable');
    const addBot = async (
      name: string,
      options: { interview?: boolean; systemRole?: 'butler' } = {},
    ): Promise<Bot> =>
      await domain.bots.create({ identity: { name, bio: `${name}的简介` } }, options);
    const assignTo = async (bot: Bot, section: string): Promise<void> => {
      const conv = await openDirect(core, bot.id);
      await core.rpc.call('sidebar.assign', {
        conversationId: conv.id,
        sectionId: section,
      });
    };

    // 同组仍在初始化访谈中的成员（保留在摘要里并标注，但不能管理）。
    const interviewing = await addBot('访谈新人', { interview: true });
    await assignTo(interviewing, sectionId);
    // 他组成员。
    const otherSection = (await core.rpc.call('sidebar.sections.create', { name: '市场' })) as {
      sectionId: string;
    };
    const otherGroupBot = await addBot('市场成员');
    await assignTo(otherGroupBot, otherSection.sectionId);
    // 未指定分组的成员。
    const unassignedBot = await addBot('未分组散兵');
    await openDirect(core, unassignedBot.id);
    // 管家即使单聊被拖进同组也不进组员摘要。
    const butler = await addBot('本组管家', { systemRole: 'butler' });
    await assignTo(butler, sectionId);
    // 已删除（status != active）的成员不进组员摘要。
    const deletedBot = await addBot('已删成员');
    await assignTo(deletedBot, sectionId);
    await domain.bots.markDeleted(deletedBot.id);

    llm.script('mock-main', [
      step()
        .expect((req) => req.lastUserText().includes('清点组员'))
        .replyText('组里有小甲和一位访谈中的新人。'),
    ]);
    await sendBatch(core, leaderConvId, ['清点组员']);
    await waitFor(
      async () =>
        (await listRuns(core, leaderConvId)).find(
          (run) => run.loopType === 'turn' && run.status === 'completed',
        ) ?? null,
      { label: 'leader turn completed', timeoutMs: 20_000 },
    );

    const request = llm
      .requestsFor('mock-main')
      .find((req) => req.lastUserText().includes('清点组员'));
    expect(request).toBeDefined();
    const members = sectionBody(systemText(request!), 'group_members');
    expect(members).toContain('本分组「研发」共 2 名成员（不含你');
    expect(members).toContain(`小甲（${member.id}）`);
    expect(members).toContain(`访谈新人（${interviewing.id}，初始化访谈中，暂不能管理）`);
    for (const excluded of [otherGroupBot, unassignedBot, butler, deletedBot]) {
      expect(members).not.toContain(excluded.id);
    }
    expect(members).not.toContain('市场成员');
    expect(members).not.toContain('未分组散兵');
    expect(members).not.toContain('本组管家');
  }, 60_000);

  it('leader task: registers the five management tools and names them in <group_leader_rules>', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, leader, member, leaderConvId } = await setupGroup(stack);
    const { llm } = stack;
    const held = step().inTask().hold().replyText('组员情况已查完');
    llm.script('mock-main', [held, step().inTurn().replyText('任务已完成。')]);

    await core.services.orchestrator!.tasks.start(
      {
        runId: 'run_turn_leader_driver',
        botId: leader.id,
        conversationId: leaderConvId,
        loopType: 'turn',
      },
      {
        title: '清点组员',
        instruction: '整理组里的成员情况',
        sourceMessageIds: [],
        writes: false,
      },
    );
    await waitFor(() => (held.consumed ? true : null), {
      label: 'leader task request',
      timeoutMs: 20_000,
    });

    const request = llm.requestsFor('mock-main').find((req) => isTaskRequest(req));
    expect(request).toBeDefined();
    const text = systemText(request!);
    const tools = toolNames(request!);
    const rules = sectionBody(text, 'group_leader_rules');
    for (const name of MANAGEMENT_TOOLS) {
      expect(tools, name).toContain(name);
      expect(rules, name).toContain(name);
    }
    expect(rules).toContain('「研发」分组的负责人');
    expect(rules).not.toContain('对话轮（只读）');
    expect(rules).not.toContain('本轮是后台任务');
    const members = sectionBody(text, 'group_members');
    expect(members).toContain(`小甲（${member.id}）`);
    expect(members).toContain('写进任务结果');

    held.release();
    await waitFor(
      async () =>
        (await listRuns(core, leaderConvId)).find(
          (run) => run.loopType === 'task' && run.status === 'completed',
        ) ?? null,
      { label: 'leader task completed', timeoutMs: 20_000 },
    );
  }, 60_000);
});
