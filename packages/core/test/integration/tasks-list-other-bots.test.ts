import { afterEach, describe, expect, it } from 'vitest';
import type { Run } from '@kepcup/shared';
import {
  createTestStack,
  makeBot,
  makeProject,
  openDirect,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import { buildTaskTools } from '../../src/tools/task-tools.js';
import type { RunIdentity, ToolDefinition, ToolResult } from '../../src/agent/types.js';
import { rawMain } from '../support/raw-db.js';

/**
 * `list_tasks.include_other_bots`：缺省只列调用者自己的任务；带上参数时并入其它
 * Bot 正在执行（进行中 / 排队中）的任务（带 Bot 名称与 bot_id），只给纯工作状态，
 * 不暴露已结算任务与后台任务（D153）。团队部署（宿主注入主体目录）中按调用方
 * 主体过滤，无主体的轮次（card / bot_direct / 后台）fail-closed。
 */

const stacks: TestStack[] = [];
afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    // 释放剧本后取消仍在跑的任务并等执行体收尾，避免清理关库后后台还在读库。
    const tasks = stack.core.services.orchestrator!.tasks;
    const domain = stack.core.services.domain!;
    for (const task of await domain.runs.listTasks({
      statuses: ['queued', 'running', 'waiting_approval', 'waiting_lease'],
    })) {
      if (task.botId === null || task.conversationId === null) continue;
      await tasks
        .cancel(
          {
            runId: task.originRunId ?? task.id,
            botId: task.botId,
            conversationId: task.conversationId,
            loopType: 'turn',
          },
          { taskId: task.id, reason: 'test cleanup' },
        )
        .catch(() => undefined);
    }
    await waitFor(() => (tasks.launchedCount() === 0 ? true : null), {
      label: 'tasks finished',
      timeoutMs: 5_000,
    });
    await stack.cleanup();
  }
});

async function start(options: Parameters<typeof createTestStack>[0] = {}): Promise<TestStack> {
  const stack = await createTestStack(options);
  stacks.push(stack);
  return stack;
}

/** 团队多成员部署：宿主注入主体目录（principalScoped）。 */
async function startTeam(): Promise<TestStack> {
  return await start({ principals: { describe: (id) => ({ name: `成员 ${id}` }) } });
}

function domain(stack: TestStack) {
  return stack.core.services.domain!;
}

function host(stack: TestStack) {
  return stack.core.services.orchestrator!.tasks;
}

function turnIdentity(botId: string, conversationId: string): RunIdentity {
  return { runId: 'run_turn_1', botId, conversationId, loopType: 'turn' };
}

const isTaskRequest = (marker: string) => (req: MockChatRequest) =>
  req.lastUserText().includes('<task_brief') && req.lastUserText().includes(marker);
const isWakeRequest = (req: MockChatRequest) =>
  req.lastUserText().includes('<trigger reason="task"');

function listTool(stack: TestStack, identity: RunIdentity): ToolDefinition {
  const tools = buildTaskTools({
    identity,
    tasks: host(stack),
  });
  const found = tools.find((entry) => entry.name === 'list_tasks');
  if (found === undefined) throw new Error('list_tasks missing');
  return found;
}

function toolByName(stack: TestStack, identity: RunIdentity, name: string): ToolDefinition {
  const tools = buildTaskTools({
    identity,
    tasks: host(stack),
  });
  const found = tools.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`${name} missing`);
  return found;
}

async function callTool(
  tool: ToolDefinition,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  return tool.execute(params, {
    identity: turnIdentity('bot_x', 'conv_x'),
    signal: new AbortController().signal,
    terminate: () => {},
    progress: () => {},
  });
}

async function callList(
  tool: ToolDefinition,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  return await callTool(tool, params);
}

/** 直接建一条 turn run 行（principalId 显式，null = 无主体）并返回其身份。 */
async function makeTurn(
  stack: TestStack,
  botId: string,
  conversationId: string,
  principalId: string | null,
  triggerReason: 'direct' | 'delegation' = 'direct',
): Promise<RunIdentity> {
  const run = await domain(stack).runs.create({
    botId,
    conversationId,
    loopType: 'turn',
    triggerReason,
    triggerMessageIds: [],
    principalId,
  });
  return { runId: run.id, botId, conversationId, loopType: 'turn' };
}

function waitStatus(stack: TestStack, taskId: string, statuses: Run['status'][], label: string) {
  return waitFor(
    async () => {
      const run = await domain(stack).runs.get(taskId);
      return run !== null && statuses.includes(run.status) ? run : null;
    },
    { label, timeoutMs: 20_000 },
  );
}

describe('list_tasks include_other_bots', () => {
  it('默认只返回自己的任务；include_other_bots 返回其它 Bot 进行中的任务并带 Bot 标识', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);

    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-B-DONE')).replyText('B 完成'),
      step().expect(isWakeRequest).replyText('收到'),
      step().expect(isTaskRequest('TASK-B-HELD')).hold().replyText('B 长任务完成'),
      step().expect(isTaskRequest('TASK-B-BG')).hold().replyText('B 后台完成'),
      step().expect(isTaskRequest('TASK-A-HELD')).hold().replyText('A 完成'),
    ]);

    // 乙：一条已完成（已结算）的任务——跨 Bot 视图不应出现。
    const bDone = await host(stack).start(turnIdentity(botB.id, convB.id), {
      title: '乙已完成的任务',
      instruction: 'TASK-B-DONE',
      sourceMessageIds: [],
      writes: false,
    });
    await waitStatus(stack, bDone.taskId, ['completed'], 'b done task completed');

    // 乙：一条进行中的前台任务、一条进行中的后台任务（D153，不跨 Bot 暴露）。
    const bActive = await host(stack).start(turnIdentity(botB.id, convB.id), {
      title: '乙正在跑的任务',
      instruction: 'TASK-B-HELD',
      sourceMessageIds: [],
      writes: false,
    });
    const bBackground = await host(stack).start(turnIdentity(botB.id, convB.id), {
      title: '乙的后台任务',
      instruction: 'TASK-B-BG',
      sourceMessageIds: [],
      writes: false,
      background: true,
    });
    await waitStatus(stack, bActive.taskId, ['running'], 'b active running');
    await waitStatus(stack, bBackground.taskId, ['running'], 'b background running');

    // 甲：自己的进行中任务。
    const aActive = await host(stack).start(turnIdentity(botA.id, convA.id), {
      title: '甲手上的任务',
      instruction: 'TASK-A-HELD',
      sourceMessageIds: [],
      writes: false,
    });
    await waitStatus(stack, aActive.taskId, ['running'], 'a active running');

    const tool = listTool(stack, turnIdentity(botA.id, convA.id));

    // 缺省：只有自己的任务，没有别的 Bot 的任何内容。
    const plain = await callList(tool, {});
    expect(plain.ok).toBe(true);
    expect(plain.content).toContain(`[${aActive.taskId}] 甲手上的任务  running`);
    expect(plain.content).toContain('可注入：是');
    expect(plain.content).not.toContain(bActive.taskId);
    expect(plain.content).not.toContain(bBackground.taskId);
    expect(plain.content).not.toContain(bDone.taskId);
    expect(plain.content).not.toContain('乙');

    // 带上参数：自己的任务保持原样 + 其它 Bot 正在执行的任务（带 Bot 名称与 id）。
    const withOthers = await callList(tool, { include_other_bots: true });
    expect(withOthers.ok).toBe(true);
    expect(withOthers.content).toContain(`[${aActive.taskId}] 甲手上的任务  running`);
    expect(withOthers.content).toContain('其它 Bot 正在执行的任务：');
    expect(withOthers.content).toContain(`Bot：乙（${botB.id}）`);
    expect(withOthers.content).toMatch(
      new RegExp(`Bot：乙（${botB.id}）\\s+\\[${bActive.taskId}\\] 乙正在跑的任务\\s+running`),
    );
    expect(withOthers.content).toContain('可注入：否');
    // 已结算任务与后台任务不进入跨 Bot 视图。
    expect(withOthers.content).not.toContain(bDone.taskId);
    expect(withOthers.content).not.toContain('乙已完成的任务');
    expect(withOthers.content).not.toContain(bBackground.taskId);
    expect(withOthers.content).not.toContain('乙的后台任务');

    // 乙看甲：自己的任务照旧（含已结算与后台，属既有行为）+ 甲的进行中任务。
    const fromB = await callList(listTool(stack, turnIdentity(botB.id, convB.id)), {
      include_other_bots: true,
    });
    expect(fromB.ok).toBe(true);
    expect(fromB.content).toContain(`[${bDone.taskId}] 乙已完成的任务  completed`);
    expect(fromB.content).toContain(`[${bBackground.taskId}] 乙的后台任务  running`);
    expect(fromB.content).toContain(`Bot：甲（${botA.id}）`);
    expect(fromB.content).toContain(`[${aActive.taskId}] 甲手上的任务`);

    // 没有自己任务的 Bot 也能只看别人的活跃任务（后台任务不跨 Bot 暴露）。
    const botC = await makeBot(core, '丙');
    const convC = await openDirect(core, botC.id);
    const fromC = await callList(listTool(stack, turnIdentity(botC.id, convC.id)), {
      include_other_bots: true,
    });
    expect(fromC.ok).toBe(true);
    expect(fromC.content).toContain('你当前没有任务。');
    expect(fromC.content).toContain(`Bot：甲（${botA.id}）`);
    expect(fromC.content).toContain(`[${aActive.taskId}] 甲手上的任务`);
    expect(fromC.content).toContain(`Bot：乙（${botB.id}）`);
    expect(fromC.content).toContain(`[${bActive.taskId}] 乙正在跑的任务`);
    expect(fromC.content).not.toContain(bBackground.taskId);
    expect(fromC.content).not.toContain(bDone.taskId);
  }, 60_000);

  it('团队多成员：跨 Bot 只列调用方主体可访问的会话里的任务（不跨成员泄漏）', async () => {
    const stack = await startTeam();
    const { core, llm } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const convB = await openDirect(core, botB.id);
    const project = await makeProject(core, '协作项目', [botA.id, botB.id]);
    // 项目组里只有 mbr_A；乙的私聊（direct，owner 为空）对 mbr_A 不可访问。
    rawMain(core.services)
      .prepare(
        "insert into conversation_principals (conversation_id, principal_id, role, joined_at) values (?, 'mbr_A', 'lead', ?)",
      )
      .run(project.id, Date.now());

    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-B-PROJECT')).hold().replyText('项目任务完成'),
      step().expect(isTaskRequest('TASK-B-PRIVATE')).hold().replyText('私聊任务完成'),
    ]);

    const turnBProject = await makeTurn(stack, botB.id, project.id, 'mbr_B');
    const turnBPrivate = await makeTurn(stack, botB.id, convB.id, 'mbr_B');

    // 乙在项目组里的任务（mbr_B 发起）——成员 mbr_A 可访问该会话 → 可见。
    const bProject = await host(stack).start(turnBProject, {
      title: '乙在项目组里的任务',
      instruction: 'TASK-B-PROJECT',
      sourceMessageIds: [],
      writes: false,
    });
    // 乙在私聊里的任务——mbr_A 不可访问该会话 → 不可见。
    const bPrivate = await host(stack).start(turnBPrivate, {
      title: '乙私聊里的任务',
      instruction: 'TASK-B-PRIVATE',
      sourceMessageIds: [],
      writes: false,
    });
    await waitStatus(stack, bProject.taskId, ['running'], 'b project task running');
    await waitStatus(stack, bPrivate.taskId, ['running'], 'b private task running');

    // 调用方甲在项目组里、主体 mbr_A：只看到同项目组的活跃任务。
    const turnAProject = await makeTurn(stack, botA.id, project.id, 'mbr_A');
    const asMemberA = await callList(listTool(stack, turnAProject), {
      include_other_bots: true,
    });
    expect(asMemberA.ok).toBe(true);
    expect(asMemberA.content).toContain(
      `Bot：乙（${botB.id}）  [${bProject.taskId}] 乙在项目组里的任务`,
    );
    expect(asMemberA.content).not.toContain(bPrivate.taskId);
    expect(asMemberA.content).not.toContain('乙私聊里的任务');
  }, 60_000);

  it('桌面单用户（未注入主体目录）：调用方主体为空时不过滤（现状）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);
    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-SINGLE-B')).hold().replyText('完成'),
    ]);
    const bTask = await host(stack).start(turnIdentity(botB.id, convB.id), {
      title: '乙的任务',
      instruction: 'TASK-SINGLE-B',
      sourceMessageIds: [],
      writes: false,
    });
    await waitStatus(stack, bTask.taskId, ['running'], 'b task running');

    const turnANull = await makeTurn(stack, botA.id, convA.id, null);
    const rows = await host(stack).listOtherBots(turnANull);
    expect(rows.map((row) => row.taskId)).toContain(bTask.taskId);
    const asTool = await callList(listTool(stack, turnANull), { include_other_bots: true });
    expect(asTool.ok).toBe(true);
    expect(asTool.content).toContain(`[${bTask.taskId}] 乙的任务`);
  }, 60_000);

  it('团队部署：无主体的 card / bot_direct 轮次 fail-closed，看不到任何其它 Bot 任务', async () => {
    const stack = await startTeam();
    const { core, llm } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const project = await makeProject(core, '协作项目', [botA.id, botB.id]);
    rawMain(core.services)
      .prepare(
        "insert into conversation_principals (conversation_id, principal_id, role, joined_at) values (?, 'mbr_A', 'lead', ?)",
      )
      .run(project.id, Date.now());

    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-TEAM-PROJECT')).hold().replyText('完成'),
    ]);
    const turnBProject = await makeTurn(stack, botB.id, project.id, 'mbr_B');
    const bTask = await host(stack).start(turnBProject, {
      title: '乙在项目组里的任务',
      instruction: 'TASK-TEAM-PROJECT',
      sourceMessageIds: [],
      writes: false,
    });
    await waitStatus(stack, bTask.taskId, ['running'], 'b task running');

    // card / bot_direct 会话的 turn run 没有主体（与真实装配一致）。
    const card = await domain(stack).conversations.ensureCardConversation({
      projectId: project.id,
      todoId: 'todo_card_1',
      botId: botA.id,
      title: '看板卡片',
    });
    const exchange = await domain(stack).conversations.openExchange(botA.id, botB.id);
    const cardTurn = await makeTurn(stack, botA.id, card.conversation.id, null);
    const exchangeTurn = await makeTurn(stack, botA.id, exchange.id, null, 'delegation');

    for (const identity of [cardTurn, exchangeTurn]) {
      expect(await host(stack).listOtherBots(identity)).toEqual([]);
      const result = await callList(listTool(stack, identity), { include_other_bots: true });
      expect(result.ok).toBe(true);
      expect(result.content).toContain('其它 Bot 当前没有正在执行的任务。');
      expect(result.content).not.toContain(bTask.taskId);
      expect(result.content).not.toContain('乙在项目组里的任务');
      expect(result.content).not.toContain(botB.id);
    }

    // 同一团队栈里带主体的成员仍能正常看到可访问会话里的任务（不是把功能整体关掉）。
    const memberTurn = await makeTurn(stack, botA.id, project.id, 'mbr_A');
    const asMember = await host(stack).listOtherBots(memberTurn);
    expect(asMember.map((row) => row.taskId)).toEqual([bTask.taskId]);
  }, 60_000);

  it('团队部署：accessibleBy 抛错按不可见；不可访问的项目组、访谈中 / 已删除 Bot 都排除', async () => {
    const stack = await startTeam();
    const { core } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    // 空壳 interviewing 占位：仍不可发现。
    const botInterview = await domain(stack).bots.create(
      { identity: { name: '访谈中', bio: '' } },
      { interview: true },
    );
    // 已有有效 profile 的 interviewing Bot：同等可发现。
    const botInterviewValid = await makeBot(core, '访谈有画像');
    const botDeleted = await makeBot(core, '已删除');
    const convB = await openDirect(core, botB.id);

    const pAccess = await makeProject(core, '可见项目', [botA.id, botB.id]);
    const pHidden = await makeProject(core, '不可见项目', [botA.id, botB.id]);
    const pThrows = await makeProject(core, '查询抛错项目', [botA.id, botB.id]);
    const raw = rawMain(core.services);
    const enroll = raw.prepare(
      "insert into conversation_principals (conversation_id, principal_id, role, joined_at) values (?, 'mbr_A', 'lead', ?)",
    );
    enroll.run(pAccess.id, Date.now());
    enroll.run(pThrows.id, Date.now());

    // 活跃任务行（不经过模型执行，只验可见性过滤）：状态置 running 以进入活跃集合。
    const activeTask = async (botId: string, conversationId: string, title: string) => {
      const run = await domain(stack).runs.create({
        botId,
        conversationId,
        loopType: 'task',
        triggerReason: 'direct',
        triggerMessageIds: [],
        taskTitle: title,
        taskWrites: false,
      });
      await domain(stack).runs.update(run.id, { status: 'running' });
      return run.id;
    };

    const p1TaskId = await activeTask(botB.id, pAccess.id, '可见项目任务');
    const p2TaskId = await activeTask(botB.id, pHidden.id, '不可见项目任务');
    const p3TaskId = await activeTask(botB.id, pThrows.id, '抛错项目任务');
    const privateTaskId = await activeTask(botB.id, convB.id, '乙私聊任务');

    // 空壳访谈占位与已删除（非 active）Bot 的活跃任务即使在可见会话里也不列出；
    // 已写有效 profile 的 interviewing Bot 与普通 Bot 同等列出。
    const interviewTaskId = await activeTask(botInterview.id, pAccess.id, '访谈中的任务');
    const validInterviewTaskId = await activeTask(
      botInterviewValid.id,
      pAccess.id,
      '有效画像访谈中的任务',
    );
    const deletedTaskId = await activeTask(botDeleted.id, pAccess.id, '已删除 Bot 的任务');
    raw
      .prepare("update bots set setup_state = 'interviewing' where id = ?")
      .run(botInterviewValid.id);
    raw.prepare("update bots set status = 'deleted' where id = ?").run(botDeleted.id);

    const turnA = await makeTurn(stack, botA.id, pAccess.id, 'mbr_A');
    const visible = await host(stack).listOtherBots(turnA);
    const visibleIds = visible.map((row) => row.taskId);
    expect(visibleIds).toHaveLength(3);
    expect(visibleIds).toEqual(expect.arrayContaining([p1TaskId, p3TaskId, validInterviewTaskId]));
    expect(visible.find((row) => row.taskId === p1TaskId)).toMatchObject({
      botId: botB.id,
      botName: '乙',
      injectable: false,
    });
    for (const hiddenId of [p2TaskId, privateTaskId, interviewTaskId, deletedTaskId]) {
      expect(visibleIds).not.toContain(hiddenId);
    }

    // accessibleBy 抛错：该会话隐藏（warn 后 fail-closed），其余会话正常。
    const conversations = domain(stack).conversations;
    const original = conversations.accessibleBy;
    conversations.accessibleBy = async function patched(
      conversationId: string,
      principalId: string,
      db?: Parameters<typeof original>[2],
    ): Promise<boolean> {
      if (conversationId === pAccess.id) throw new Error('lookup failed');
      return await original.call(this, conversationId, principalId, db);
    };
    try {
      const afterThrow = await host(stack).listOtherBots(turnA);
      expect(afterThrow.map((row) => row.taskId)).toEqual([p3TaskId]);
      const viaTool = await callList(listTool(stack, turnA), { include_other_bots: true });
      expect(viaTool.ok).toBe(true);
      expect(viaTool.content).not.toContain(p1TaskId);
      expect(viaTool.content).toContain(p3TaskId);
    } finally {
      conversations.accessibleBy = original;
    }
  }, 60_000);

  it('他人任务带 error / 旧 interim 进度时输出不含错误与进度，摘要只带纯工作状态字段', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);
    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-HIDE-1')).hold().replyText('完成'),
      step().expect(isTaskRequest('TASK-HIDE-2')).hold().replyText('完成'),
    ]);
    const t1 = await host(stack).start(turnIdentity(botB.id, convB.id), {
      title: '带错误的任务',
      instruction: 'TASK-HIDE-1',
      sourceMessageIds: [],
      writes: false,
    });
    const t2 = await host(stack).start(turnIdentity(botB.id, convB.id), {
      title: '带旧进度的任务',
      instruction: 'TASK-HIDE-2',
      sourceMessageIds: [],
      writes: false,
    });
    await waitStatus(stack, t1.taskId, ['running'], 't1 running');
    await waitStatus(stack, t2.taskId, ['running'], 't2 running');

    // t1：直接写 error + lastProgress；t2：error + 旧 interim 聊天气泡（lastProgress 为空）。
    await domain(stack).runs.update(t1.taskId, {
      error: 'SECRET-ERROR-1',
      lastProgress: 'SECRET-PROGRESS-1',
    });
    const interim = await domain(stack).messages.append({
      conversationId: convB.id,
      senderType: 'bot',
      senderBotId: botB.id,
      kind: 'text',
      text: 'SECRET-INTERIM-2',
      taskOrigin: { taskId: t2.taskId, interim: true },
    });
    await domain(stack).runs.update(t2.taskId, {
      error: 'SECRET-ERROR-2',
      lastProgress: null,
      outputMessageIds: [interim.id],
    });

    const rows = await host(stack).listOtherBots(turnIdentity(botA.id, convA.id));
    expect(rows.map((row) => row.taskId)).toEqual([t1.taskId, t2.taskId]);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([
        'awaitingInput',
        'botId',
        'botName',
        'injectable',
        'queueReason',
        'state',
        'status',
        'taskId',
        'title',
      ]);
      expect(row.injectable).toBe(false);
    }

    const result = await callList(listTool(stack, turnIdentity(botA.id, convA.id)), {
      include_other_bots: true,
    });
    expect(result.ok).toBe(true);
    expect(result.content).toContain(t1.taskId);
    expect(result.content).toContain(t2.taskId);
    expect(result.content).not.toContain('SECRET-ERROR');
    expect(result.content).not.toContain('SECRET-PROGRESS');
    expect(result.content).not.toContain('SECRET-INTERIM');
    expect(result.content).not.toContain('错误：');
    expect(result.content).not.toContain('停在：');
  }, 60_000);

  it('他人任务 queued / waiting_approval / awaiting_input 的输出形态', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);

    // queued：失败重试退避中的排队任务（未启动，queueReason 为自动重试提示）。
    const queued = await domain(stack).runs.create({
      botId: botB.id,
      conversationId: convB.id,
      loopType: 'task',
      triggerReason: 'direct',
      triggerMessageIds: [],
      taskTitle: '排队中的任务',
      taskWrites: false,
    });
    await domain(stack).runs.update(queued.id, {
      taskRetryAttempts: 1,
      taskRetryAt: Date.now() + 120_000,
    });

    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-WAIT-APPROVAL')).hold().replyText('完成'),
      step().expect(isTaskRequest('TASK-AWAIT-INPUT')).hold().replyText('完成'),
    ]);
    const waiting = await host(stack).start(turnIdentity(botB.id, convB.id), {
      title: '等审批的任务',
      instruction: 'TASK-WAIT-APPROVAL',
      sourceMessageIds: [],
      writes: false,
    });
    const awaiting = await host(stack).start(turnIdentity(botB.id, convB.id), {
      title: '等用户输入的任务',
      instruction: 'TASK-AWAIT-INPUT',
      sourceMessageIds: [],
      writes: false,
    });
    await waitStatus(stack, waiting.taskId, ['running'], 'waiting task running');
    await waitStatus(stack, awaiting.taskId, ['running'], 'awaiting task running');
    await domain(stack).runs.update(waiting.taskId, { status: 'waiting_approval' });
    await domain(stack).runs.update(awaiting.taskId, { awaitingInput: true });

    const turnA = turnIdentity(botA.id, convA.id);
    const rows = await host(stack).listOtherBots(turnA);
    const byId = new Map(rows.map((row) => [row.taskId, row]));
    expect(byId.get(queued.id)).toMatchObject({
      state: 'submitted',
      status: 'queued',
      injectable: false,
      awaitingInput: false,
    });
    expect(byId.get(queued.id)?.queueReason ?? '').toContain('自动重试');
    expect(byId.get(waiting.taskId)).toMatchObject({
      state: 'running',
      status: 'waiting_approval',
      queueReason: null,
      injectable: false,
    });
    expect(byId.get(awaiting.taskId)).toMatchObject({
      state: 'running',
      status: 'running',
      awaitingInput: true,
      injectable: false,
    });

    const result = await callList(listTool(stack, turnA), { include_other_bots: true });
    expect(result.ok).toBe(true);
    const lines = result.content.split('\n').filter((line) => line.startsWith('Bot：'));
    const lineOf = (id: string): string => lines.find((line) => line.includes(`[${id}]`)) ?? '';
    expect(lineOf(queued.id)).toMatch(/\] 排队中的任务 {2}submitted {2}.*自动重试.*可注入：否/);
    expect(lineOf(waiting.taskId)).toBe(
      `Bot：乙（${botB.id}）  [${waiting.taskId}] 等审批的任务  running  可注入：否`,
    );
    expect(lineOf(awaiting.taskId)).toBe(
      `Bot：乙（${botB.id}）  [${awaiting.taskId}] 等用户输入的任务  running  等待用户输入  可注入：否`,
    );
  }, 60_000);

  it('同对话两个 Bot 都有任务时，对他人任务 inject_task / cancel_task 返回 NOT_FOUND', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const project = await makeProject(core, '协作组', [botA.id, botB.id]);
    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-SHARED-CONV')).hold().replyText('完成'),
    ]);
    const bTask = await host(stack).start(turnIdentity(botB.id, project.id), {
      title: '乙在协作组里的任务',
      instruction: 'TASK-SHARED-CONV',
      sourceMessageIds: [],
      writes: false,
    });
    await waitStatus(stack, bTask.taskId, ['running'], 'b shared task running');

    const identityA = turnIdentity(botA.id, project.id);
    const listed = await callList(listTool(stack, identityA), { include_other_bots: true });
    expect(listed.ok).toBe(true);
    expect(listed.content).toContain(`Bot：乙（${botB.id}）`);
    expect(listed.content).toContain(`[${bTask.taskId}] 乙在协作组里的任务`);

    const injected = await callTool(toolByName(stack, identityA, 'inject_task'), {
      task_id: bTask.taskId,
      text: '偷偷注入',
    });
    expect(injected.ok).toBe(false);
    expect(injected.errorCode).toBe('NOT_FOUND');

    const cancelled = await callTool(toolByName(stack, identityA, 'cancel_task'), {
      task_id: bTask.taskId,
      reason: '偷偷取消',
    });
    expect(cancelled.ok).toBe(false);
    expect(cancelled.errorCode).toBe('NOT_FOUND');

    // 乙的任务没有被动过。
    expect((await domain(stack).runs.get(bTask.taskId))?.status).toBe('running');
  }, 60_000);

  it('缺少员工身份的调用不能查询跨 Bot 任务（fail-closed）', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '甲');
    const conv = await openDirect(core, bot.id);
    const missing = { runId: 'x', botId: null, conversationId: null, loopType: 'turn' as const };
    await expect(host(stack).list(missing)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(host(stack).listOtherBots(missing)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });

    // 通过工具调用时是失败结果，而不是空列表或别人的任务。
    const tool = buildTaskTools({
      identity: { runId: 'x', botId: null, conversationId: conv.id, loopType: 'turn' },
      tasks: host(stack),
    }).find((entry) => entry.name === 'list_tasks')!;
    const result = await callList(tool, { include_other_bots: true });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('INVALID_INPUT');
  }, 30_000);
});
