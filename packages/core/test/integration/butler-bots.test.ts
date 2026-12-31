import { afterEach, describe, expect, it } from 'vitest';
import {
  BUTLER_PROPOSAL_FOLLOWUP_EVENT,
  SCHEDULE_CREATED_EVENT,
  type Approval,
  type Bot,
  type Message,
} from '@kepcup/shared';
import {
  createTestStack,
  isTaskRequest,
  listAllMessages,
  makeBot,
  openDirect,
  sendBatch,
  step,
  viaTask,
  waitFor,
  waitForRun,
  type TestStack,
} from '@kepcup/testkit';
import {
  BUTLER_SETUP_FIRST_QUESTION,
  butlerSetupFirstOptions,
  butlerSetupFirstQuestion,
  butlerSetupGreeting,
} from '../../src/domain/butler.js';

/**
 * 管家入职与组队（D70，docs/design/27 §2.2，todo P2；D92 T1a 改名 propose_bots）：
 * 管家访谈是对话式新建访谈的变体（ask_question + propose_bots，无 save_profile、
 * 无目录闸门）；butler_proposal 审批卡非阻塞、无人值守不自动批、可勾掉条目；
 * 确认后宿主确定性创建并以 internal follow-up 通知管家。全程 mock LLM。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

const TEAM = [
  {
    name: '文书',
    bio: '起草与润色文档',
    expertise: '写作',
    responsibilities: '周报、方案与邮件的起草和润色',
    reason: '你每周都要写周报',
  },
  {
    name: '码农',
    bio: '写代码、修 Bug',
    expertise: '编程',
    responsibilities: '读写项目代码、跑命令、排查问题',
    reason: '你提到在维护一个后端服务',
  },
  {
    name: '研究员',
    bio: '查资料、做调研',
    expertise: '调研',
    responsibilities: '检索资料、交叉验证、整理结论',
    reason: '你常需要做技术选型调研',
  },
];

async function startButlerInterview(
  stack: TestStack,
): Promise<{ butler: Bot; conversationId: string }> {
  const result = (await stack.core.rpc.call('butler.ensure', { interview: true })) as {
    bot: Bot;
    conversationId: string;
  };
  return { butler: result.bot, conversationId: result.conversationId };
}

async function butlerApprovals(stack: TestStack, conversationId: string): Promise<Approval[]> {
  return (await stack.core.services.domain!.approvals.list(conversationId)).filter(
    (a) => a.kind === 'butler_proposal',
  );
}

async function plainBots(stack: TestStack): Promise<Bot[]> {
  return (await stack.core.services.domain!.bots.listActive()).filter(
    (b) => b.systemRole !== 'butler',
  );
}

/** Drives the interview to a pending propose_bots card. */
async function proposeTeam(stack: TestStack): Promise<{
  butler: Bot;
  conversationId: string;
  approval: Approval;
}> {
  const { core, llm } = stack;
  const { butler, conversationId } = await startButlerInterview(stack);
  llm.script('mock-main', [
    step().replyToolCall('propose_bots', { bots: TEAM, note: '按你说的场景' }),
  ]);
  await core.rpc.call('bots.interview.answer', { conversationId, text: '工作：编程与技术' });
  const approval = await waitFor(
    async () =>
      (await butlerApprovals(stack, conversationId)).find((a) => a.status === 'pending') ?? null,
    { label: 'pending butler proposal' },
  );
  await waitForRun(core, conversationId, 'completed');
  return { butler, conversationId, approval };
}

describe('butler interview + team proposal (D70 P2)', () => {
  it('新用户：管家进入访谈，首问是管家版；首答直接投递（无目录闸门），工具面是访谈变体', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const { butler, conversationId } = await startButlerInterview(stack);
    expect(butler.setupState).toBe('interviewing');
    const all = await listAllMessages(core, conversationId);
    const card = all.find((m) => m.kind === 'system_event');
    expect(card?.content).toMatchObject({
      event: 'bot_setup_question',
      text: BUTLER_SETUP_FIRST_QUESTION,
    });

    llm.script('mock-main', [
      step().replyToolCall('ask_question', {
        acknowledgement: '好的。',
        question: '你最常做的是哪类任务？',
        options: ['写代码', '写文档'],
      }),
    ]);
    await core.rpc.call('bots.interview.answer', { conversationId, text: '工作：编程与技术' });
    await waitForRun(core, conversationId, 'completed');

    // 无目录卡：首答直接开跑。
    const after = await listAllMessages(core, conversationId);
    expect(
      after.some((m) => 'event' in m.content && m.content.event === 'bot_setup_path_question'),
    ).toBe(false);
    const request = llm.requestsFor('mock-main')[0]!;
    const tools = (request.body.tools as Array<{ function: { name: string } }>).map(
      (tool) => tool.function.name,
    );
    expect(tools).toEqual(
      expect.arrayContaining(['ask_question', 'finish_setup', 'propose_bots', 'list_bots']),
    );
    expect(tools).not.toContain('save_profile');
    const prompt = JSON.stringify(request.body.messages);
    expect(prompt).toContain('<butler_rules>');
    expect(prompt).toContain('入门访谈');
  }, 30_000);

  it('propose_bots：卡片挂起、零新 Bot、访谈结束；勾掉一项确认后只建剩余项并通知管家', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const { butler, conversationId, approval } = await proposeTeam(stack);

    // 未确认：零领域 Bot；访谈态已清；run 以 terminate 结束（无终回复气泡）。
    expect(await plainBots(stack)).toHaveLength(0);
    expect((await core.services.domain!.bots.get(butler.id))!.setupState ?? null).toBeNull();
    expect(approval.payload).toMatchObject({ proposalType: 'bots' });

    llm.script('mock-main', [step().replyText('团队建好了，去找他们聊吧。')]);
    const decided = (await core.rpc.call('approvals.decide', {
      id: approval.id,
      approve: true,
      selection: [0, 2],
    })) as { approval: Approval };
    expect(decided.approval.status).toBe('approved');
    expect(decided.approval.decision?.selection).toEqual([0, 2]);

    const created = await waitFor(async () => {
      const bots = await plainBots(stack);
      return bots.length === 2 ? bots : null;
    });
    expect(created.map((b) => b.name).sort()).toEqual(['文书', '研究员'].sort());
    const writer = created.find((b) => b.name === '文书')!;
    expect(writer.profile.role.responsibilities).toBe(TEAM[0]!.responsibilities);
    expect(writer.bio).toBe(TEAM[0]!.bio);
    expect(writer.avatar).toMatch(/^preset:/);
    // 新联系人的私聊已打开（左栏可见）。
    expect(await core.services.domain!.conversations.listDirectByBot(writer.id)).toHaveLength(1);

    // internal follow-up 唤醒管家（不进用户可见消息流）。
    const followUp = await waitFor(async () =>
      (await listAllMessages(core, conversationId)).find(
        (m) => 'event' in m.content && m.content.event === BUTLER_PROPOSAL_FOLLOWUP_EVENT,
      ),
    );
    expect(followUp.content).toMatchObject({ internal: true });
    expect((followUp.content as { text: string }).text).toContain('文书');
    await waitFor(async () =>
      (await listAllMessages(core, conversationId)).find(
        (m: Message) =>
          m.senderType === 'bot' && 'text' in m.content && m.content.text.includes('团队建好了'),
      ),
    );
  }, 30_000);

  it('确认后新 Bot 的私聊实时推给左栏：conversation.updated 负载带 bot（不刷新即可见）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const { approval } = await proposeTeam(stack);
    const pushed: Array<{ id: string; directBotId: string | null; bot: Bot | null | undefined }> =
      [];
    const off = core.onEvent('conversation.updated', ({ conversation }) => {
      pushed.push({
        id: conversation.id,
        directBotId: conversation.directBotId,
        bot: conversation.bot,
      });
    });

    llm.script('mock-main', [step().replyText('团队建好了。')]);
    await core.rpc.call('approvals.decide', { id: approval.id, approve: true });
    const created = await waitFor(async () => {
      const bots = await plainBots(stack);
      return bots.length === 3 ? bots : null;
    });
    off();

    for (const bot of created) {
      const [direct] = await core.services.domain!.conversations.listDirectByBot(bot.id);
      const event = pushed.find((p) => p.id === direct!.id);
      // renderer 把「单聊无 bot」视为已删除而丢弃——负载必须带上新 Bot。
      expect(event?.directBotId).toBe(bot.id);
      expect(event?.bot).toMatchObject({ id: bot.id, name: bot.name, status: 'active' });
    }
  }, 30_000);

  it('拒绝 / 一项不留：零新 Bot；可以再次提议；同一时间只允许一张待确认提议', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const { conversationId, approval } = await proposeTeam(stack);

    llm.script('mock-main', [
      // 第二张提议在第一张待确认时被拒（工具报错），模型随后正常收尾。
      step().replyToolCall('propose_bot', { bot: TEAM[0] }),
      step().replyText('好的，等你先处理上一张卡。'),
    ]);
    await sendBatch(core, conversationId, ['再给我加一个写作 Bot']);
    await waitFor(async () =>
      (await listAllMessages(core, conversationId)).find(
        (m) => m.senderType === 'bot' && 'text' in m.content && m.content.text.includes('上一张卡'),
      ),
    );
    expect(await butlerApprovals(stack, conversationId)).toHaveLength(1);

    // 一项不留的「确认」等同拒绝。
    llm.script('mock-main', [step().replyText('明白，那我们再看看需要什么。')]);
    const decided = (await core.rpc.call('approvals.decide', {
      id: approval.id,
      approve: true,
      selection: [],
    })) as { approval: Approval };
    expect(decided.approval.status).toBe('denied');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await plainBots(stack)).toHaveLength(0);

    // 越界的勾选被拒绝。
    llm.script('mock-main', [step().replyToolCall('propose_bots', { bots: TEAM })]);
    await sendBatch(core, conversationId, ['还是按刚才的来吧']);
    const second = await waitFor(
      async () =>
        (await butlerApprovals(stack, conversationId)).find((a) => a.status === 'pending') ?? null,
    );
    await expect(
      core.rpc.call('approvals.decide', { id: second.id, approve: true, selection: [5] }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect((await core.services.domain!.approvals.get(second.id))!.status).toBe('pending');
  }, 40_000);

  it('完全控制档（bypass）：butler_proposal 不再挂起等用户，直接自动批准', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const { conversationId } = await startButlerInterview(stack);
    await core.rpc.call('permissions.mode.set', {
      conversationId,
      mode: 'bypass',
      acknowledgeRisk: true,
    });
    llm.script('mock-main', [
      step().replyToolCall('propose_bots', { bots: TEAM, note: '按你说的场景' }),
    ]);
    await core.rpc.call('bots.interview.answer', { conversationId, text: '工作：编程与技术' });
    await waitForRun(core, conversationId, 'completed');
    const approval = await waitFor(
      async () =>
        (await butlerApprovals(stack, conversationId)).find(
          (item) => item.status === 'approved' && item.autoApproved,
        ) ?? null,
      { label: 'auto-approved butler proposal' },
    );
    expect(approval.decision).toMatchObject({ via: 'bypass' });
    // 回执与注入文案如实区分「自动批准」而不是「用户确认了」。
    const followUp = await waitFor(async () =>
      (await listAllMessages(core, conversationId)).find(
        (m: Message) => 'event' in m.content && m.content.event === BUTLER_PROPOSAL_FOLLOWUP_EVENT,
      ),
    );
    const followUpText = (followUp.content as { text: string }).text;
    expect(followUpText).toContain('完全控制档已自动批准提议');
    expect(followUpText).not.toContain('用户确认了提议');
  }, 30_000);

  it('普通 Bot：有只读 list_bots，没有 propose_*；list_bots 返回其他 Bot 名片', async () => {
    const stack = await start();
    const { core, llm } = stack;
    await stack.core.rpc.call('butler.ensure', {});
    const other = await makeBot(core, '老王');
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [step().replyToolCall('list_bots', {}), step().replyText('查到了。')]);
    await sendBatch(core, conv.id, ['通讯录里都有谁？']);
    await waitForRun(core, conv.id, 'completed');
    const requests = llm.requestsFor('mock-main');
    const tools = (requests[0]!.body.tools as Array<{ function: { name: string } }>).map(
      (tool) => tool.function.name,
    );
    expect(tools).toContain('list_bots');
    expect(tools).not.toContain('propose_bots');
    expect(tools).not.toContain('propose_bot');
    expect(tools).not.toContain('propose_project');
    const toolResult = JSON.stringify(requests[1]!.body.messages);
    expect(toolResult).toContain(other.id);
    expect(toolResult).toContain('（管家）');
    expect(toolResult).not.toContain(`${bot.id} |`);
  }, 30_000);

  it('list_bots 名片带分组：命名分组名原样、未指定显式标注', async () => {
    const stack = await start();
    const { core, llm } = stack;
    await stack.core.rpc.call('butler.ensure', {});
    const dev = await makeBot(core, '码农');
    const legal = await makeBot(core, '法务');
    const plain = await makeBot(core, '助理');
    const self = await makeBot(core, '自己');
    const devConv = await openDirect(core, dev.id);
    const legalConv = await openDirect(core, legal.id);
    const devSection = (await core.rpc.call('sidebar.sections.create', { name: '研发' })) as {
      sectionId: string;
    };
    const legalSection = (await core.rpc.call('sidebar.sections.create', { name: '法务组' })) as {
      sectionId: string;
    };
    await core.rpc.call('sidebar.assign', {
      conversationId: devConv.id,
      sectionId: devSection.sectionId,
    });
    await core.rpc.call('sidebar.assign', {
      conversationId: legalConv.id,
      sectionId: legalSection.sectionId,
    });
    const conv = await openDirect(core, self.id);
    llm.script('mock-main', [step().replyToolCall('list_bots', {}), step().replyText('查到了。')]);
    await sendBatch(core, conv.id, ['通讯录里都有谁？']);
    await waitForRun(core, conv.id, 'completed');
    const requests = llm.requestsFor('mock-main');
    const toolResult = JSON.stringify(requests[1]!.body.messages);
    expect(toolResult).toContain(`- ${dev.id} | 码农 | 分组：研发 |`);
    expect(toolResult).toContain(`- ${legal.id} | 法务 | 分组：法务组 |`);
    expect(toolResult).toContain(`- ${plain.id} | 助理 | 分组：未指定 |`);
    expect(toolResult).not.toContain(`- ${self.id} |`);
  }, 30_000);

  it('普通对话要求建 Bot（D75 分工回归）：任务里没有 propose 工具、提示词是任务版；结果回轮后由对话轮提交提议卡', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const { conversationId } = (await core.rpc.call('butler.ensure', {})) as {
      conversationId: string;
    };

    // 「帮我新建一个 Bot」被管家派成任务（回归场景：任务循环里没有 propose_*，
    // 此前提示词仍按对话轮版指挥调用 propose_bot——模型只能编造「已创建」）。
    llm.script('mock-main', [
      ...viaTask({
        title: '规划写作 Bot',
        instruction: '根据用户的需求给出一个写作 Bot 的建议（名字、职责、理由）',
        taskSteps: [
          step().replyText(
            '建议建一个「文书」Bot：负责周报与文档的起草润色（提议卡需由对话轮提交）。',
          ),
        ],
        ack: '我去安排了。',
      }),
      // 任务结果唤醒对话轮：由对话轮提交提议卡（创建的唯一入口）。
      step().inTurn().replyToolCall('propose_bot', { bot: TEAM[0], note: '按任务结论提议' }),
    ]);
    await sendBatch(core, conversationId, ['帮我新建一个写作 Bot']);

    // 结果回轮 → 对话轮提交提议卡；确认后真正创建（数据层闭合）。
    const approval = await waitFor(
      async () =>
        (await butlerApprovals(stack, conversationId)).find((a) => a.status === 'pending') ?? null,
      { label: 'pending butler proposal from task result' },
    );
    expect(approval.payload).toMatchObject({ proposalType: 'bot' });

    // 任务请求：工具面只有 list_bots，没有 propose_* / suggest_route；
    // 提示词是任务版管家规则，不再指挥调用对话轮才有的工具。
    const taskRequests = llm.requestsFor('mock-main').filter((req) => isTaskRequest(req));
    expect(taskRequests.length).toBeGreaterThan(0);
    const taskTools = (taskRequests[0]!.body.tools as Array<{ function: { name: string } }>).map(
      (tool) => tool.function.name,
    );
    expect(taskTools).toContain('list_bots');
    expect(taskTools).not.toContain('propose_bot');
    expect(taskTools).not.toContain('propose_bots');
    expect(taskTools).not.toContain('propose_project');
    expect(taskTools).not.toContain('suggest_route');
    const taskPrompt = JSON.stringify(taskRequests[0]!.body.messages);
    expect(taskPrompt).toContain('<butler_rules>');
    expect(taskPrompt).toContain('都在对话轮工具面');
    expect(taskPrompt).not.toContain('用 suggest_route 出一张路由卡');
    // 对话轮请求：带「建 Bot 直接提议、不派任务」的指引。
    const turnRequest = llm.requestsFor('mock-main').find((req) => !isTaskRequest(req));
    expect(JSON.stringify(turnRequest!.body.messages)).toContain('不要为此用 start_task 派任务');

    llm.script('mock-main', [step().replyText('写作 Bot 已经提上日程。')]);
    await core.rpc.call('approvals.decide', { id: approval.id, approve: true });
    await waitFor(async () => {
      const bots = await plainBots(stack);
      return bots.length === 1 ? bots : null;
    });
  }, 40_000);

  it('propose_project：确认后建项目组（含目标、负责人与成员）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const { conversationId } = (await core.rpc.call('butler.ensure', {})) as {
      conversationId: string;
    };
    const a = await makeBot(core, '甲');
    const b = await makeBot(core, '乙');
    llm.script('mock-main', [
      step().replyToolCall('propose_project', {
        title: '发布项目组',
        goal: '负责版本发布的准备与复盘',
        lead_bot_id: b.id,
        member_bot_ids: [a.id, b.id],
        reason: '发布要多人配合',
      }),
    ]);
    await sendBatch(core, conversationId, ['帮我张罗一个发布项目组']);
    const approval = await waitFor(
      async () =>
        (await butlerApprovals(stack, conversationId)).find((x) => x.status === 'pending') ?? null,
    );
    expect(approval.payload).toMatchObject({
      proposalType: 'project',
      leadBotId: b.id,
      memberBotIds: [a.id, b.id],
    });
    llm.script('mock-main', [step().replyText('项目组建好了。')]);
    await core.rpc.call('approvals.decide', { id: approval.id, approve: true });
    const project = await waitFor(async () =>
      (await core.services.domain!.conversations.list()).find(
        (c) => c.type === 'project' && c.title === '发布项目组',
      ),
    );
    expect(project.goal).toBe('负责版本发布的准备与复盘');
    expect(project.leadBotId).toBe(b.id);
    expect((await core.services.domain!.conversations.memberBotIds(project.id)).sort()).toEqual(
      [a.id, b.id].sort(),
    );
  }, 30_000);

  it('D80 例行事项：确认后建到新 Bot 私聊（origin=proposal，回执卡在新 Bot 私聊里），可单独勾掉；非法 when 提交时即退回', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const { conversationId } = await startButlerInterview(stack);
    const team = [
      {
        ...TEAM[0]!,
        routines: [
          { title: '周报提醒', when: '0 17 * * 5', note: '提醒用户写周报，问要不要帮忙起草' },
          { title: '月报提醒', when: '0 9 1 * *', note: '提醒用户写月报' },
        ],
      },
      TEAM[1]!,
      {
        ...TEAM[2]!,
        routines: [{ title: '技术周刊', when: '0 9 * * 1', note: '整理本周技术动态' }],
      },
    ];
    // 先提交一个 when 非法的：工具直接退回，不出卡；再提交合法的。
    llm.script('mock-main', [
      step().replyToolCall('propose_bots', {
        bots: [
          { ...TEAM[0]!, routines: [{ title: 'x', when: 'banana', note: 'y' }] },
          TEAM[1]!,
          TEAM[2]!,
        ],
      }),
      step().replyToolCall('propose_bots', { bots: team }),
    ]);
    await core.rpc.call('bots.interview.answer', { conversationId, text: '工作：编程与技术' });
    const approval = await waitFor(
      async () =>
        (await butlerApprovals(stack, conversationId)).find((a) => a.status === 'pending') ?? null,
      { label: 'pending butler proposal' },
    );
    await waitForRun(core, conversationId, 'completed');
    expect(await butlerApprovals(stack, conversationId)).toHaveLength(1);

    llm.script('mock-main', [step().replyText('建好了。')]);
    // 留下文书与研究员；文书只留周报提醒（0:0），研究员的技术周刊（2:0）保留。
    const decided = (await core.rpc.call('approvals.decide', {
      id: approval.id,
      approve: true,
      selection: [0, 2],
      // Non-canonical keys are normalised ("02:0" → "2:0", review #5).
      routineSelection: ['0:0', '02:0'],
    })) as { approval: Approval };
    expect(decided.approval.decision).toMatchObject({
      selection: [0, 2],
      routineSelection: ['0:0', '2:0'],
    });

    const created = await waitFor(async () => {
      const bots = await plainBots(stack);
      return bots.length === 2 ? bots : null;
    });
    const writer = created.find((b) => b.name === '文书')!;
    const researcher = created.find((b) => b.name === '研究员')!;
    const writerChat = (await core.services.domain!.conversations.listDirectByBot(writer.id))[0]!;
    const schedules = core.services.schedules!;
    const writerRows = await schedules.listForBotInConversation(writer.id, writerChat.id);
    expect(writerRows.map((r) => [r.title, r.origin, r.cron])).toEqual([
      ['周报提醒', 'proposal', '0 17 * * 5'],
    ]);
    const researcherChat = (
      await core.services.domain!.conversations.listDirectByBot(researcher.id)
    )[0]!;
    expect(await schedules.listForBotInConversation(researcher.id, researcherChat.id)).toHaveLength(
      1,
    );

    const receipts = (await listAllMessages(core, writerChat.id)).filter(
      (m) => 'event' in m.content && m.content.event === SCHEDULE_CREATED_EVENT,
    );
    expect(receipts).toHaveLength(1);
    expect((receipts[0]!.content as { text: string }).text).toBe(
      '已设置定时任务「周报提醒」：每周五 17:00',
    );

    const followUp = await waitFor(async () =>
      (await listAllMessages(core, conversationId)).find(
        (m) => 'event' in m.content && m.content.event === BUTLER_PROPOSAL_FOLLOWUP_EVENT,
      ),
    );
    expect((followUp.content as { text: string }).text).toContain(
      '已设置例行事项：文书「周报提醒」每周五 17:00',
    );
  }, 30_000);

  it('English UI: butler profile, greeting, first question and options are English', async () => {
    const stack = await start();
    await stack.core.rpc.call('settings.update', { appLanguage: 'en-US' });
    const { butler, conversationId } = await startButlerInterview(stack);
    expect(butler.name).toBe('Butler');
    expect(butler.profile.identity.name).toBe('Butler');

    const all = await listAllMessages(stack.core, conversationId);
    expect(
      all.some(
        (m) =>
          m.kind === 'text' &&
          (m.content as { text: string }).text === butlerSetupGreeting('en-US'),
      ),
    ).toBe(true);
    const card = all.find((m) => m.kind === 'system_event');
    expect(card?.content).toMatchObject({
      event: 'bot_setup_question',
      text: butlerSetupFirstQuestion('en-US'),
      options: [...butlerSetupFirstOptions('en-US')],
    });
    expect(butlerSetupFirstQuestion('en-US')).not.toBe(BUTLER_SETUP_FIRST_QUESTION);
  }, 30_000);
});
