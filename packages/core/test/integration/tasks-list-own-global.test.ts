import { afterEach, describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
import {
  createTestStack,
  listMessages,
  makeBot,
  makeProject,
  openDirect,
  sendDrafts,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import { buildTaskTools } from '../../src/tools/task-tools.js';
import type { RunIdentity, ToolDefinition, ToolResult } from '../../src/agent/types.js';
import { rawMain } from '../support/raw-db.js';

/**
 * `list_tasks` 自己的任务是 Bot 全域（跨全部对话），不是只看当前对话：Bot 是
 * 独立主体，在别的对话（与其它 Bot 或用户）里执行的任务也要能反馈出来，并标注
 * 来源对话、标为不可注入（写操作仍只认本对话）。团队部署（`principalScoped`）
 * 下其它对话按调用方主体过滤（`accessibleBy`，失败按不可见，无主体不列其它对话）。
 * `<tasks>` 段仍是本对话明细 + 其它对话只给数量（不带标题）。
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

/** 直接造一条 running 的任务行（不经过模型执行，只验列表口径与可见性）。 */
async function runningTask(
  stack: TestStack,
  botId: string,
  conversationId: string,
  title: string,
): Promise<string> {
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
}

/** 直接建一条 turn run 行（principalId 显式，null = 无主体）并返回其身份。 */
async function makeTurn(
  stack: TestStack,
  botId: string,
  conversationId: string,
  principalId: string | null,
): Promise<RunIdentity> {
  const run = await domain(stack).runs.create({
    botId,
    conversationId,
    loopType: 'turn',
    triggerReason: 'direct',
    triggerMessageIds: [],
    principalId,
  });
  return { runId: run.id, botId, conversationId, loopType: 'turn' };
}

function toolNamed(stack: TestStack, identity: RunIdentity, name: string): ToolDefinition {
  const found = buildTaskTools({ identity, tasks: host(stack) }).find(
    (entry) => entry.name === name,
  );
  if (found === undefined) throw new Error(`${name} missing`);
  return found;
}

async function callTool(
  tool: ToolDefinition,
  identity: RunIdentity,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  return tool.execute(params, {
    identity,
    signal: new AbortController().signal,
    terminate: () => {},
    progress: () => {},
  });
}

function lineOf(content: string, taskId: string): string {
  const line = content.split('\n').find((entry) => entry.startsWith(`[${taskId}]`));
  if (line === undefined) throw new Error(`task line ${taskId} missing in:\n${content}`);
  return line;
}

function textOf(message: Message): string {
  return 'text' in message.content ? message.content.text : '';
}

function waitVisible(stack: TestStack, conversationId: string, fragment: string): Promise<Message> {
  return waitFor(
    async () =>
      (await listMessages(stack.core, conversationId)).find((m) => textOf(m).includes(fragment)) ??
      null,
    { label: `visible message containing ${fragment}`, timeoutMs: 20_000 },
  );
}

function firstUserText(req: MockChatRequest): string {
  const first = (req.body.messages ?? []).find((m) => m.role === 'user');
  return typeof first?.content === 'string' ? first.content : JSON.stringify(first?.content ?? '');
}

describe('list_tasks 自己的任务：Bot 全域', () => {
  it('在与 A 的 bot_direct 对话里能列出 B 在其它对话里的进行中任务（标注来源对话、只读）', async () => {
    const stack = await start();
    const { core } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);
    const pair = await domain(stack).conversations.openPair(botA.id, botB.id);

    const aTask = await runningTask(stack, botA.id, convA.id, '甲手上的任务');
    const bPairTask = await runningTask(stack, botB.id, pair.id, '乙在配对对话里的任务');
    const bDirectTask = await runningTask(stack, botB.id, convB.id, '乙在用户私聊里的任务');

    const bInPair = await makeTurn(stack, botB.id, pair.id, null);
    const list = toolNamed(stack, bInPair, 'list_tasks');

    // 缺省（不带 include_other_bots）：B 自己的全域任务。
    const plain = await callTool(list, bInPair, {});
    expect(plain.ok).toBe(true);
    const content = plain.content as string;
    expect(content).toContain('你的任务（全部对话');
    // 当前对话的任务：保持原样、可注入。
    const pairLine = lineOf(content, bPairTask);
    expect(pairLine).toContain('乙在配对对话里的任务  running');
    expect(pairLine).toContain('可注入：是');
    expect(pairLine).not.toContain('来源对话');
    // 其它对话（B 与用户的私聊）里的任务：列出且标注来源对话，只读。
    const directLine = lineOf(content, bDirectTask);
    expect(directLine).toContain('乙在用户私聊里的任务  running');
    expect(directLine).toContain(`来源对话：用户私聊（${convB.id}）`);
    expect(directLine).toContain('可注入：否（其它对话）');
    // 别的 Bot 的任务不在自己的视图里（include_other_bots 仍管其它 Bot）。
    expect(content).not.toContain(aTask);

    // include_other_bots 行为不变：其它 Bot 的进行中任务照旧带 Bot 标识列出，排除自己。
    const withOthers = await callTool(list, bInPair, { include_other_bots: true });
    expect(withOthers.ok).toBe(true);
    const otherContent = withOthers.content as string;
    expect(otherContent).toContain('其它 Bot 正在执行的任务：');
    expect(otherContent).toContain(`Bot：甲（${botA.id}）  [${aTask}] 甲手上的任务`);
    expect(otherContent).toContain(`[${bDirectTask}]`);
    // 其它 Bot 段里没有 B 自己。
    const otherLines = otherContent.split('\n').filter((line) => line.startsWith('Bot：'));
    expect(otherLines).toHaveLength(1);
    expect(otherLines[0]).toContain(botA.id);

    // 写操作仍只认本对话：不能对其它对话里的任务 inject_task / cancel_task。
    const inject = await callTool(toolNamed(stack, bInPair, 'inject_task'), bInPair, {
      task_id: bDirectTask,
      text: '跨对话注入',
      continue_turn: true,
    });
    expect(inject.ok).toBe(false);
    expect(inject.errorCode).toBe('NOT_FOUND');
    const cancel = await callTool(toolNamed(stack, bInPair, 'cancel_task'), bInPair, {
      task_id: bDirectTask,
      reason: '跨对话取消',
    });
    expect(cancel.ok).toBe(false);
    expect(cancel.errorCode).toBe('NOT_FOUND');
    expect((await domain(stack).runs.getOrThrow(bDirectTask)).status).toBe('running');
  }, 30_000);

  it('团队多成员：其它对话的任务只留调用方主体可访问的会话（accessibleBy 抛错按不可见）', async () => {
    const stack = await startTeam();
    const { core } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const convB = await openDirect(core, botB.id);
    const pCurrent = await makeProject(core, '当前项目', [botA.id, botB.id]);
    const pOther = await makeProject(core, '同主体另一项目', [botA.id, botB.id]);
    const pHidden = await makeProject(core, '不可见项目', [botA.id, botB.id]);
    const raw = rawMain(core.services);
    const enroll = raw.prepare(
      "insert into conversation_principals (conversation_id, principal_id, role, joined_at) values (?, 'mbr_A', 'lead', ?)",
    );
    enroll.run(pCurrent.id, Date.now());
    enroll.run(pOther.id, Date.now());

    const tCurrent = await runningTask(stack, botB.id, pCurrent.id, '当前对话任务');
    const tOther = await runningTask(stack, botB.id, pOther.id, '另一可见项目任务');
    const tHidden = await runningTask(stack, botB.id, pHidden.id, '不可见项目任务');
    const tPrivate = await runningTask(stack, botB.id, convB.id, '乙私聊任务');

    const turnA = await makeTurn(stack, botA.id, pCurrent.id, 'mbr_A');
    // 注意：任务属于 botB；这里查的是 botA 自己的任务（甲没有任务）。
    const rowsA = await host(stack).listAll(turnA);
    expect(rowsA).toEqual([]);

    // 以乙在可见项目里的主体 mbr_A 身份查乙自己的任务。
    const turnB = await makeTurn(stack, botB.id, pCurrent.id, 'mbr_A');
    const rows = await host(stack).listAll(turnB);
    expect(rows.map((row) => row.taskId)).toEqual([tCurrent, tOther]);
    expect(rows[0]).toMatchObject({
      taskId: tCurrent,
      currentConversation: true,
      sourceConversation: null,
      injectable: true,
    });
    expect(rows[1]).toMatchObject({
      taskId: tOther,
      currentConversation: false,
      injectable: false,
    });
    expect(rows[1]!.sourceConversation).toContain(`项目组「同主体另一项目」（${pOther.id}）`);
    for (const hiddenId of [tHidden, tPrivate]) {
      expect(rows.map((row) => row.taskId)).not.toContain(hiddenId);
    }

    const viaTool = await callTool(toolNamed(stack, turnB, 'list_tasks'), turnB, {});
    expect(viaTool.ok).toBe(true);
    const content = viaTool.content as string;
    expect(content).toContain(`[${tCurrent}] 当前对话任务`);
    const otherLine = lineOf(content, tOther);
    expect(otherLine).toContain('另一可见项目任务  running');
    expect(otherLine).toContain(`来源对话：项目组「同主体另一项目」（${pOther.id}）`);
    expect(otherLine).toContain('可注入：否（其它对话）');
    expect(content).not.toContain(tHidden);
    expect(content).not.toContain('不可见项目任务');
    expect(content).not.toContain(tPrivate);
    expect(content).not.toContain('乙私聊任务');

    // accessibleBy 抛错：该会话隐藏（warn 后 fail-closed），其余会话正常。
    const conversations = domain(stack).conversations;
    const original = conversations.accessibleBy;
    conversations.accessibleBy = async function patched(
      conversationId: string,
      principalId: string,
      db?: Parameters<typeof original>[2],
    ): Promise<boolean> {
      if (conversationId === pOther.id) throw new Error('lookup failed');
      return await original.call(this, conversationId, principalId, db);
    };
    try {
      const afterThrow = await host(stack).listAll(turnB);
      expect(afterThrow.map((row) => row.taskId)).toEqual([tCurrent]);
    } finally {
      conversations.accessibleBy = original;
    }
  }, 30_000);

  it('团队部署：无主体时不列任何其它对话里的任务（fail-closed），本对话自身照旧', async () => {
    const stack = await startTeam();
    const { core } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const pVisible = await makeProject(core, '可见项目', [botA.id, botB.id]);
    const pEmpty = await makeProject(core, '空项目', [botA.id, botB.id]);
    rawMain(core.services)
      .prepare(
        "insert into conversation_principals (conversation_id, principal_id, role, joined_at) values (?, 'mbr_A', 'lead', ?)",
      )
      .run(pVisible.id, Date.now());

    const tVisible = await runningTask(stack, botB.id, pVisible.id, '可见项目里的任务');
    // 无主体的轮次（card / legacy bot_direct 等）：本对话没有任务 → 空。
    const turnNoPrincipal = await makeTurn(stack, botB.id, pEmpty.id, null);
    expect(await host(stack).listAll(turnNoPrincipal)).toEqual([]);
    const asTool = await callTool(
      toolNamed(stack, turnNoPrincipal, 'list_tasks'),
      turnNoPrincipal,
      {},
    );
    expect(asTool.ok).toBe(true);
    expect(asTool.content).toBe('你当前没有任务。');
    expect(asTool.content).not.toContain(tVisible);

    // 本对话自己的任务仍照旧列出（不因无主体把它也藏掉），但其它对话一律不列。
    const tCurrent = await runningTask(stack, botB.id, pEmpty.id, '当前对话里的任务');
    const rows = await host(stack).listAll(turnNoPrincipal);
    expect(rows.map((row) => row.taskId)).toEqual([tCurrent]);
    expect(rows[0]).toMatchObject({ currentConversation: true, injectable: true });
    expect(rows.map((row) => row.taskId)).not.toContain(tVisible);
  }, 30_000);

  it('对话轮的 <tasks> 段：本对话明细照旧，其它对话只追加数量（不带标题）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '乙');
    const peer = await makeBot(core, '丙');
    const conv = await openDirect(core, bot.id);
    const project = await makeProject(core, '协作组', [bot.id, peer.id]);
    const otherTask = await runningTask(stack, bot.id, conv.id, '私聊里的机密任务标题');

    llm.script('mock-main', [step().replyText('我在')]);
    await sendDrafts(core, project.id, [{ text: '乙在忙吗', mentions: [bot.id] }]);
    const reply = await waitVisible(stack, project.id, '我在');
    expect(reply.senderBotId).toBe(bot.id);
    const req = llm.requestsFor('mock-main').find((r) => r.lastUserText().includes('乙在忙吗'))!;
    const first = firstUserText(req);
    expect(first).toContain('<tasks>');
    expect(first).toContain(
      '你在其它对话里另有 1 条进行中 / 排队中的任务；需要时用 list_tasks 查看',
    );
    // 不把其它对话（与用户的私聊）任务标题带进项目组上下文。
    expect(first).not.toContain('私聊里的机密任务标题');
    expect(first).not.toContain(otherTask);
  }, 30_000);
});
