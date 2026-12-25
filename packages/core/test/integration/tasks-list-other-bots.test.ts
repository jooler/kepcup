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
 * Bot 正在执行（进行中 / 排队中）的任务（带 Bot 名称与 bot_id），只给工作状态，
 * 不暴露已结算任务与后台任务（D153）。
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

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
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

async function callList(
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
    expect(fromC.content).toContain('本对话没有任务。');
    expect(fromC.content).toContain(`Bot：甲（${botA.id}）`);
    expect(fromC.content).toContain(`[${aActive.taskId}] 甲手上的任务`);
    expect(fromC.content).toContain(`Bot：乙（${botB.id}）`);
    expect(fromC.content).toContain(`[${bActive.taskId}] 乙正在跑的任务`);
    expect(fromC.content).not.toContain(bBackground.taskId);
    expect(fromC.content).not.toContain(bDone.taskId);
  }, 60_000);

  it('团队多成员：跨 Bot 只列调用方主体可访问的会话里的任务（不跨成员泄漏）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const convA = await openDirect(core, botA.id);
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

    const turnIn = async (
      botId: string,
      conversationId: string,
      principalId: string | null,
    ): Promise<RunIdentity> => {
      const run = await domain(stack).runs.create({
        botId,
        conversationId,
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: [],
        principalId,
      });
      return { runId: run.id, botId, conversationId, loopType: 'turn' };
    };
    const turnBProject = await turnIn(botB.id, project.id, 'mbr_B');
    const turnBPrivate = await turnIn(botB.id, convB.id, 'mbr_B');
    const turnANull = await turnIn(botA.id, convA.id, null);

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
    const turnAProject = await turnIn(botA.id, project.id, 'mbr_A');
    const asMemberA = await callList(listTool(stack, turnAProject), {
      include_other_bots: true,
    });
    expect(asMemberA.ok).toBe(true);
    expect(asMemberA.content).toContain(
      `Bot：乙（${botB.id}）  [${bProject.taskId}] 乙在项目组里的任务`,
    );
    expect(asMemberA.content).not.toContain(bPrivate.taskId);
    expect(asMemberA.content).not.toContain('乙私聊里的任务');

    // 单用户（主体为空）语义不变：不附加跨成员过滤，两条活跃任务都能看到。
    const asSingleUser = await callList(listTool(stack, turnANull), {
      include_other_bots: true,
    });
    expect(asSingleUser.ok).toBe(true);
    expect(asSingleUser.content).toContain(`[${bProject.taskId}] 乙在项目组里的任务`);
    expect(asSingleUser.content).toContain(`[${bPrivate.taskId}] 乙私聊里的任务`);
  }, 60_000);

  it('缺少员工身份的调用不能查询跨 Bot 任务（fail-closed）', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '甲');
    const conv = await openDirect(core, bot.id);
    await expect(
      host(stack).list(
        { runId: 'x', botId: null, conversationId: null, loopType: 'turn' },
        { includeOtherBots: true },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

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
