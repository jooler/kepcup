import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  listRuns,
  makeBot,
  makeProject,
  openDirect,
  sendBatch,
  sendDrafts,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

/**
 * <teamwork_rules> 的实际工具面接线（审查 I1 / S4）：被代发（relay）或委派
 * （delegation，同一分支 triggerParts.some(reason delegation | relay)）触发的
 * 对话轮在 orchestrator 不传 delegation facade，工具面没有 message_bot /
 * delegate_to_bot / relay_to_bot；提示词必须按最终工具面（availableToolNames）
 * 生成协作段，不点名这些不存在的工具，也不要求「主动发起协作或委托」。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

function toolNames(request: MockChatRequest): string[] {
  return ((request.body.tools ?? []) as Array<{ function?: { name?: string } }>).map(
    (tool) => tool.function?.name ?? '',
  );
}

function systemText(request: MockChatRequest): string {
  const first = (request.body.messages ?? [])[0] as { role?: string; content?: unknown } | undefined;
  return first?.role === 'system' && typeof first.content === 'string' ? first.content : '';
}

function teamworkSection(text: string): string {
  const start = text.indexOf('<teamwork_rules>');
  const end = text.indexOf('</teamwork_rules>', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
}

describe('<teamwork_rules> 按实际工具面接线', () => {
  it('relay 触发的对话轮：没有 delegation 工具，协作段不点名 message_bot / delegate_to_bot / relay_to_bot', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const relayer = await makeBot(core, '转发者');
    const target = await makeBot(core, '接手者');
    const relayerConv = await openDirect(core, relayer.id);
    const targetConv = await openDirect(core, target.id);

    llm.script('mock-main', [
      step()
        .expect((req) => req.lastUserText().includes('把资料转给接手者'))
        .replyToolCall('relay_to_bot', {
          bot_id: target.id,
          message: 'RELAY-PAYLOAD 请查一下这份资料',
        }),
      step()
        .expect((req) => req.lastUserText().includes('RELAY-PAYLOAD'))
        .replyText('收到，我来看一下。'),
      step()
        .expect((req) => req.lastUserText().includes('把资料转给接手者'))
        .replyText('已转告接手者。'),
    ]);

    await sendBatch(core, relayerConv.id, ['把资料转给接手者']);
    await waitFor(
      async () =>
        (await listRuns(core, targetConv.id)).find(
          (run) =>
            run.loopType === 'turn' && run.triggerReason === 'relay' && run.status === 'completed',
        ) ?? null,
      { label: 'relay-triggered turn completed', timeoutMs: 20_000 },
    );

    const targetRequest = llm
      .requestsFor('mock-main')
      .find((req) => req.lastUserText().includes('RELAY-PAYLOAD'));
    expect(targetRequest).toBeDefined();
    const names = toolNames(targetRequest!);
    expect(names).not.toContain('message_bot');
    expect(names).not.toContain('delegate_to_bot');
    expect(names).not.toContain('relay_to_bot');
    // 正常对话轮工具仍在（不是被误裁成空面）。
    expect(names).toEqual(
      expect.arrayContaining(['send_message', 'list_bots', 'propose_handover']),
    );

    const teamwork = teamworkSection(systemText(targetRequest!));
    expect(teamwork).toContain('本轮没有跨员工的消息 / 委派 / 代发工具');
    for (const tool of ['message_bot', 'delegate_to_bot', 'relay_to_bot']) {
      expect(teamwork, tool).not.toContain(tool);
    }
    expect(teamwork).not.toContain('主动发起协作或委托');
    expect(teamwork).not.toContain('不要自己硬做');
  }, 40_000);
});

describe('<teamwork_rules> 接线：card / bot_direct 会话类型门控', () => {
  it('card 对话：即使工具面注册了 delegation facade，协作段仍是「不能委派或代发」且不点名委派 / 代发工具', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '卡片负责人');
    const member = await makeBot(core, '卡片成员');
    const project = await makeProject(core, '卡片项目', [bot.id, member.id], {
      leadBotId: bot.id,
    });
    const columnId = (await core.services.board!.get(project.id, ['Todo'], 'user')).columns[0]!.id;
    const card = await core.services.board!.createCard(
      project.id,
      columnId,
      '卡片任务',
      undefined,
      'user',
    );
    const cardConv = (
      await core.services.domain!.conversations.ensureCardConversation({
        projectId: project.id,
        todoId: card.id,
        botId: bot.id,
        title: '卡片任务',
      })
    ).conversation;

    llm.script('mock-main', [
      step()
        .expect((req) => req.lastUserText().includes('卡片上继续'))
        .replyText('好的，我来跟进这张卡片。'),
    ]);
    await sendDrafts(core, cardConv.id, [{ text: '卡片上继续' }]);
    await waitFor(
      async () =>
        (await listRuns(core, cardConv.id)).find(
          (run) => run.loopType === 'turn' && run.status === 'completed',
        ) ?? null,
      { label: 'card conversation turn completed', timeoutMs: 20_000 },
    );

    const request = llm
      .requestsFor('mock-main')
      .find((req) => req.lastUserText().includes('卡片上继续'));
    expect(request).toBeDefined();
    const names = toolNames(request!);
    expect(names).toEqual(
      expect.arrayContaining(['send_message', 'list_bots', 'propose_handover']),
    );

    // 无论工具面是否注册 delegate_to_bot / relay_to_bot，提示词都按会话类型收口。
    const teamwork = teamworkSection(systemText(request!));
    expect(teamwork).toContain('当前是卡片对话（其他成员看不到这条对话）');
    expect(teamwork).toContain('不能委派或代发');
    for (const tool of ['delegate_to_bot', 'relay_to_bot']) {
      expect(teamwork, tool).not.toContain(tool);
    }
    expect(teamwork).not.toContain('主动发起协作或委托');
  }, 40_000);
});
