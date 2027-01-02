import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  isTaskRequest,
  makeBot,
  openDirect,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import {
  BACKGROUND_DENIED_TASK_TOOLS,
  BACKGROUND_DENIED_TURN_TOOLS,
  buildResponseTools,
  type ResponseToolDeps,
} from '../../src/tools/index.js';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * D153 P1B 工具面（todo/bot-independence-and-background-transactions.md §4.7）：
 * 后台轮 / 后台任务不注册会产生用户可见反馈的工具，只留下显式升级通道
 * （send_message / ask_user）与只读 / 维护类工具。断言取自模拟模型收到的
 * OpenAI tools 清单——就是模型实际看到的面。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

function orchestrator(stack: TestStack) {
  return stack.core.services.orchestrator!;
}

function domain(stack: TestStack) {
  return stack.core.services.domain!;
}

function turnIdentity(botId: string, conversationId: string): RunIdentity {
  return { runId: 'run_turn_background_surface', botId, conversationId, loopType: 'turn' };
}

interface MockTool {
  type?: string;
  function?: {
    name?: string;
    description?: string;
    parameters?: { properties?: Record<string, unknown> };
  };
}

function toolsOf(request: MockChatRequest): MockTool[] {
  return (request.body.tools ?? []) as MockTool[];
}

function toolNames(request: MockChatRequest): string[] {
  return toolsOf(request).map((tool) => tool.function?.name ?? '');
}

function toolNamed(request: MockChatRequest, name: string): MockTool | undefined {
  return toolsOf(request).find((tool) => tool.function?.name === name);
}

function waitRequest(
  stack: TestStack,
  predicate: (request: MockChatRequest) => boolean,
  label: string,
): Promise<MockChatRequest> {
  return waitFor(() => stack.llm.requestsFor('mock-main').find(predicate) ?? null, {
    label,
    timeoutMs: 20_000,
  });
}

describe('D153 background tool surface', () => {
  it('pins the denied tool lists (contract constants)', () => {
    expect([...BACKGROUND_DENIED_TURN_TOOLS].sort()).toEqual(
      [
        'cancel_delegation',
        'delegate_to_bot',
        'inspect_task_process',
        'list_delegations',
        'message_bot',
        'offer_schedule',
        'present',
        'propose_handover',
        'relay_to_bot',
        'schedule',
        'settings_change',
        'update_delegation',
        'widget_craft',
        'widget_publish',
        'workflow_delete',
        'workflow_run',
        'workflow_save',
      ].sort(),
    );
    expect([...BACKGROUND_DENIED_TASK_TOOLS].sort()).toEqual(
      [
        'cancel_delegation',
        'create_group_member',
        'delegate_to_bot',
        'delete_group_member',
        'enable_member_plugin',
        'list_delegations',
        'message_bot',
        'offer_schedule',
        'present',
        'propose_handover',
        'relay_to_bot',
        'schedule',
        'send_message',
        'set_member_plugins',
        'set_member_workdir',
        'settings_change',
        'update_delegation',
        'widget_craft',
        'widget_publish',
        'workflow_delete',
        'workflow_run',
        'workflow_save',
      ].sort(),
    );
  });

  it('a background turn gets no card / schedule / delegation / handover / settings_change tools, keeps the escalation and task tools', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '工具面轮');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [step().inTurn().replyText('SURFACE 后台结束')]);

    await orchestrator(stack).deliverEventToBot(
      bot.id,
      conv.id,
      'test_event',
      'TOOL-SURFACE-TURN 后台事务',
      { internal: true, background: true },
    );
    const request = await waitRequest(
      stack,
      (req) => !isTaskRequest(req) && req.lastUserText().includes('TOOL-SURFACE-TURN'),
      'background turn request',
    );
    const names = toolNames(request);
    for (const denied of BACKGROUND_DENIED_TURN_TOOLS) {
      expect(names, `background turn must not offer ${denied}`).not.toContain(denied);
    }
    expect(names).toEqual(
      expect.arrayContaining([
        'send_message',
        'ask_user',
        'propose_profile_change',
        'start_task',
        'inject_task',
        'cancel_task',
        'list_tasks',
        'skip_reply',
        'search_messages',
        'settings_search',
        'settings_read',
      ]),
    );
    // The background send_message is the pure escalation channel: no @ parameter.
    const send = toolNamed(request, 'send_message');
    expect(send?.function?.description).toContain('唯一能主动告知用户的通道');
    expect(send?.function?.parameters?.properties ?? {}).not.toHaveProperty('mention_bot_ids');
    // <teamwork_rules> 的渠道与分工文案同源：后台轮既没有跨员工工具，协作段
    // 也不点名任何跨员工工具，或要求主动发起协作。
    const messages = JSON.stringify(request.body.messages ?? []);
    const systemContent = String(
      (request.body.messages?.[0] as { content?: unknown } | undefined)?.content ?? '',
    );
    const teamworkStart = systemContent.indexOf('<teamwork_rules>');
    const teamworkEnd = systemContent.indexOf('</teamwork_rules>', teamworkStart);
    expect(teamworkStart).toBeGreaterThan(-1);
    const teamwork = systemContent.slice(teamworkStart, teamworkEnd);
    expect(teamwork).not.toContain('主动发起协作或委托');
    for (const denied of [
      'message_bot',
      'delegate_to_bot',
      'relay_to_bot',
      'propose_handover',
      'mention_bot_ids',
    ]) {
      expect(teamwork, denied).not.toContain(denied);
    }
    expect(messages).toContain('<teamwork_rules>');
  }, 40_000);

  it('a background task gets no send_message / present / settings_change / widget_* tools, keeps ask_user and the working set', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '工具面任务');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step()
        .inTask()
        .expect((req) => req.lastUserText().includes('TOOL-SURFACE-TASK'))
        .replyText('完成'),
      step()
        .inTask()
        .expect((req) => req.lastUserText().includes('TOOL-SURFACE-FG'))
        .replyText('完成'),
    ]);

    const started = await orchestrator(stack).tasks.start(turnIdentity(bot.id, conv.id), {
      title: '后台工具面',
      instruction: 'TOOL-SURFACE-TASK 后台任务',
      sourceMessageIds: [],
      writes: false,
      background: true,
    });
    const request = await waitRequest(
      stack,
      (req) => isTaskRequest(req) && req.lastUserText().includes('TOOL-SURFACE-TASK'),
      'background task request',
    );
    const names = toolNames(request);
    for (const denied of BACKGROUND_DENIED_TASK_TOOLS) {
      expect(names, `background task must not offer ${denied}`).not.toContain(denied);
    }
    for (const denied of ['widget_craft', 'widget_publish']) {
      expect(names).not.toContain(denied);
    }
    expect(names).toEqual(
      expect.arrayContaining(['ask_user', 'read', 'bash', 'settings_search', 'settings_read']),
    );
    await waitFor(
      async () => {
        const run = await domain(stack).runs.get(started.taskId);
        return run !== null && run.status === 'completed' ? run : null;
      },
      { label: 'background task completed', timeoutMs: 20_000 },
    );

    // Contrast: the foreground task still has the full user-facing surface.
    const foreground = await orchestrator(stack).tasks.start(turnIdentity(bot.id, conv.id), {
      title: '前台工具面',
      instruction: 'TOOL-SURFACE-FG 前台任务',
      sourceMessageIds: [],
      writes: false,
    });
    const foregroundRequest = await waitRequest(
      stack,
      (req) => isTaskRequest(req) && req.lastUserText().includes('TOOL-SURFACE-FG'),
      'foreground task request',
    );
    const foregroundNames = toolNames(foregroundRequest);
    expect(foregroundNames).toEqual(
      expect.arrayContaining(['send_message', 'present', 'settings_change', 'ask_user']),
    );
    await waitFor(
      async () => {
        const run = await domain(stack).runs.get(foreground.taskId);
        return run !== null && run.status === 'completed' ? run : null;
      },
      { label: 'foreground task completed', timeoutMs: 20_000 },
    );
  }, 60_000);

  it('the deny gate runs after the host/MCP merge (a host tool spelling a denied name is dropped), and a background send_message never resolves @', async () => {
    const identity: RunIdentity = {
      runId: 'run_bg_surface_unit',
      botId: 'bot_1',
      conversationId: 'conv_1',
      loopType: 'turn',
    };
    const appended: Array<Record<string, unknown>> = [];
    let resolvedMentions = 0;
    const hostTool = (name: string) =>
      ({
        name,
        description: '',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ ok: true, content: '' }),
      }) as never;
    const deps = {
      messages: {
        append: async (input: Record<string, unknown>) => {
          appended.push(input);
          return { id: 'msg_1', attachments: [], ...input };
        },
      },
      attachments: {},
      runs: {},
      secrets: { redact: (text: string) => text },
      renderOptions: {},
      gateway: {} as never,
      workspacePath: '/tmp/none',
      workdirPath: null,
      workdirs: {} as never,
      network: { mode: 'none', allowDomains: [] },
      fsState: {} as never,
      onBotMessage: () => {},
      environment: {} as never,
      // A host tool that spells a denied name must go too; an ordinary host tool stays.
      hostTools: () => [hostTool('present'), hostTool('acme_host_tool')],
      resolveTextMentions: async () => {
        resolvedMentions += 1;
        return ['bot_other'];
      },
    } as unknown as ResponseToolDeps;

    const tools = await buildResponseTools({ identity, deps, background: true });
    const names = tools.map((tool) => tool.name);
    expect(names).not.toContain('present');
    expect(names).toContain('acme_host_tool');
    const send = tools.find((tool) => tool.name === 'send_message');
    expect(send).toBeDefined();
    const result = await send!.execute({ text: '提醒 @其他Bot 看一下' } as never, {} as never);
    expect(result.ok).toBe(true);
    // The background turn's text is plain text: no `@` resolution, no mention row.
    expect(resolvedMentions).toBe(0);
    expect(appended[0]?.['mentions']).toEqual([]);
  });
});
