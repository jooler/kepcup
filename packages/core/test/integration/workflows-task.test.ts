import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  isTaskRequest,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

/**
 * D74 Bot 工作流（docs/design/74-bot-workflows.md）：RPC / orchestrator 路径的端到端
 * 冒烟——`startWorkflowTask` 走任务体系建任务，`#executeRun` 识别工作流标记后直接
 * 执行 workflow.md 的步骤（不调模型循环），结果落到任务终态与子 run。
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

const LLM_FLOW = `---
id: hello
name: 打招呼工作流
inputs:
  - name: who
    required: true
steps:
  - id: greet
    name: 生成问候
    type: llm
    prompt: "say hi to {{inputs.who}}"
---
`;

describe('D74 工作流任务（经任务体系执行）', () => {
  it('startWorkflowTask：建任务 → 按步骤执行 → 任务与子 run 都完成', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '工作流员工');
    const conv = await openDirect(core, bot.id);
    const workflows = core.services.workflows!;
    expect(workflows).not.toBeNull();
    const saved = await workflows.save(bot.id, 'hello', LLM_FLOW);
    expect(saved.ok).toBe(true);

    llm.script('mock-main', [step().replyText('WF-LLM-OUT')]);
    const started = await core.services.orchestrator!.startWorkflowTask({
      botId: bot.id,
      conversationId: conv.id,
      workflowId: 'hello',
      inputs: { who: 'alice' },
    });
    expect(started.taskId).toBeTruthy();
    expect(started.runId).toBeTruthy();

    const runs = core.services.domain!.runs;
    const task = await waitFor(
      async () => {
        const run = await runs.get(started.taskId);
        return run !== null && ['completed', 'failed', 'cancelled'].includes(run.status)
          ? run
          : null;
      },
      { label: 'workflow task terminal', timeoutMs: 20_000 },
    );
    expect(task.status).toBe('completed');
    expect(task.loopType).toBe('task');
    expect(task.taskTitle).toBe('打招呼工作流');
    // 任务结果落在终态 task_event（result 条目），摘要来自工作流最后一步输出。
    const events = await core.services.domain!.messages.taskEvents(started.taskId);
    const resultEvent = events.find((message) => {
      const content = message.content as { phase?: string; text?: string };
      return content.phase === 'result' && (content.text ?? '').includes('WF-LLM-OUT');
    });
    expect(resultEvent).toBeDefined();

    const child = await runs.get(started.runId);
    expect(child?.loopType).toBe('workflow');
    expect(child?.status).toBe('completed');
    expect(child?.parentRunId).toBe(started.taskId);
    expect(child?.summary).toContain('WF-LLM-OUT');

    const request = llm
      .requestsFor('mock-main')
      .find((req) => req.lastUserText().includes('say hi to alice'));
    expect(request).toBeDefined();
    // 步骤的 prompt 来自 workflow.md 的 llm step，不是任务简报。
    expect(request!.lastUserText()).not.toContain('<!--kepcup-workflow-run');
  });

  it('任务轮 workflow_run 工具：同步嵌套执行，结果按 <untrusted> 回给任务', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '工作流工具员工');
    const conv = await openDirect(core, bot.id);
    await core.services.workflows!.save(bot.id, 'hello', LLM_FLOW);
    const textInTurn = (fragment: string) => (req: MockChatRequest) =>
      !isTaskRequest(req) && req.lastUserText().includes(fragment);
    llm.script('mock-main', [
      step().inTurn().expect(textInTurn('跑一下工作流')).replyToolCall('start_task', {
        title: '跑 hello 工作流',
        instruction: '调用 workflow_run 跑 hello（who=bob）',
        source_message_ids: [],
      }),
      step()
        .inTask()
        .replyToolCall('workflow_run', { workflow_id: 'hello', inputs: { who: 'bob' } }),
      step().inTurn().expect(textInTurn('say hi to bob')).replyText('WORKFLOW-TOOL-OUT'),
      step().inTask().replyText('TASK-DONE'),
      step().inTurn().replyText('ACK'),
    ]);

    await sendBatch(core, conv.id, ['跑一下工作流']);
    const runs = core.services.domain!.runs;
    const task = await waitFor(
      async () => {
        const list = await runs.listTasks({ conversationId: conv.id, botId: bot.id });
        const first = list[0];
        return first !== undefined && ['completed', 'failed', 'cancelled'].includes(first.status)
          ? first
          : null;
      },
      { label: 'workflow_run task terminal', timeoutMs: 20_000 },
    );
    expect(task.status).toBe('completed');
    const steps = await runs.stepsFor(task.id, { includeRequest: false });
    const toolResult = steps.find((entry) => {
      if (entry.type !== 'tool_result') return false;
      const payload = entry.payload as { toolName?: string; content?: string };
      return payload.toolName === 'workflow_run';
    });
    expect(toolResult).toBeDefined();
    const payload = toolResult!.payload as { ok?: boolean; content?: string };
    expect(payload.ok).toBe(true);
    expect(payload.content).toContain('<untrusted>');
    expect(payload.content).toContain('WORKFLOW-TOOL-OUT');
  });

  it('输入不合法时 RPC 直接拒绝，不建任务', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '工作流员工2');
    const conv = await openDirect(core, bot.id);
    await core.services.workflows!.save(bot.id, 'hello', LLM_FLOW);
    await expect(
      core.services.orchestrator!.startWorkflowTask({
        botId: bot.id,
        conversationId: conv.id,
        workflowId: 'hello',
        inputs: {},
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const tasks = await core.services.domain!.runs.listTasks({
      conversationId: conv.id,
      botId: bot.id,
    });
    expect(tasks).toEqual([]);
  });
});
