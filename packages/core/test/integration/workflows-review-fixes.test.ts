import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobRow } from '../../src/domain/jobs.js';
import {
  createTestStack,
  makeBot,
  openDirect,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

/**
 * D74 工作流 P0 审查回归（I2 / I4）：
 * - I2：工作流任务失败不进入自动重试（步骤有副作用，不能从第 1 步重跑）。
 * - I4：RPC 预建的 workflow 子 run 被执行复用；排队中被取消时子 run 收尾为终态，
 *   不永久停留在 queued。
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

function domain(stack: TestStack) {
  return stack.core.services.domain!;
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

const isTaskRequestWith = (marker: string) => (req: MockChatRequest) =>
  req.lastUserText().includes('<task_brief') && req.lastUserText().includes(marker);

function turnIdentity(botId: string, conversationId: string, runId = 'run_turn_wf') {
  return { runId, botId, conversationId, loopType: 'turn' as const };
}

describe('D74 工作流任务审查回归（I2 / I4）', () => {
  it('I2：工作流任务失败不进入自动重试（不会从第 1 步重跑）', async () => {
    const stack = await start({ taskAutoRetryDelaysMs: [5, 10] });
    const { core } = stack;
    const bot = await makeBot(core, '工作流失败员工');
    const conv = await openDirect(core, bot.id);
    const failing = `---
id: fails
name: 会失败的工作流
steps:
  - id: read-missing
    type: tool
    tool: read
    args:
      path: "no-such-file.txt"
---
`;
    expect((await core.services.workflows!.save(bot.id, 'fails', failing)).ok).toBe(true);
    const started = await core.services.orchestrator!.startWorkflowTask({
      botId: bot.id,
      conversationId: conv.id,
      workflowId: 'fails',
    });
    const runs = domain(stack).runs;
    const task = await waitFor(
      async () => {
        const run = await runs.get(started.taskId);
        return run !== null && ['completed', 'failed', 'cancelled'].includes(run.status)
          ? run
          : null;
      },
      { label: 'failed workflow task terminal', timeoutMs: 15_000 },
    );
    expect(task.status).toBe('failed');
    expect(task.taskRetryAttempts ?? 0).toBe(0);
    // 等过退避档位，确认没有被重新排队 / 重跑
    await new Promise((resolve) => setTimeout(resolve, 120));
    const again = await runs.get(started.taskId);
    expect(again?.status).toBe('failed');
    expect(again?.taskRetryAttempts ?? 0).toBe(0);
    const child = await runs.get(started.runId);
    expect(child?.status).toBe('failed');
  });

  it('I4：预建的 workflow 子 run 被执行复用（同一任务只有一条 workflow 子 run）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '工作流复用员工');
    const conv = await openDirect(core, bot.id);
    expect((await core.services.workflows!.save(bot.id, 'hello', LLM_FLOW)).ok).toBe(true);
    llm.script('mock-main', [step().replyText('WF-REUSE-OUT')]);
    const started = await core.services.orchestrator!.startWorkflowTask({
      botId: bot.id,
      conversationId: conv.id,
      workflowId: 'hello',
      inputs: { who: 'eve' },
    });
    const runs = domain(stack).runs;
    await waitFor(
      async () => {
        const run = await runs.get(started.taskId);
        return run !== null && ['completed', 'failed', 'cancelled'].includes(run.status)
          ? run
          : null;
      },
      { label: 'reuse workflow task terminal', timeoutMs: 15_000 },
    );
    const all = await runs.listByConversation(conv.id, 100);
    const childRuns = all.filter((run) => run.loopType === 'workflow');
    expect(childRuns).toHaveLength(1);
    expect(childRuns[0]!.id).toBe(started.runId);
    expect(childRuns[0]!.parentRunId).toBe(started.taskId);
    expect(childRuns[0]!.status).toBe('completed');
  });

  it('I4：排队中的工作流任务被取消 → 预建子 run 收尾为 cancelled，不留永久 queued', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '工作流排队员工');
    const conv = await openDirect(core, bot.id);
    expect((await core.services.workflows!.save(bot.id, 'hello', LLM_FLOW)).ok).toBe(true);
    await core.rpc.call('settings.update', {
      taskConcurrency: { global: 1, perConversation: 6 },
    });
    llm.script('mock-main', [step().expect(isTaskRequestWith('HOLD-1')).hold().replyText('never')]);
    const runs = domain(stack).runs;
    const orchestrator = core.services.orchestrator!;
    const held = await orchestrator.tasks.start(turnIdentity(bot.id, conv.id, 'run_turn_hold'), {
      title: '占位任务',
      instruction: 'HOLD-1',
      sourceMessageIds: [],
      writes: false,
    });
    await waitFor(
      async () => {
        const run = await runs.get(held.taskId);
        return run !== null && run.status === 'running' ? run : null;
      },
      { label: 'held task running', timeoutMs: 15_000 },
    );

    const started = await orchestrator.startWorkflowTask({
      botId: bot.id,
      conversationId: conv.id,
      workflowId: 'hello',
      inputs: { who: 'zoe' },
    });
    const queuedTask = await runs.get(started.taskId);
    expect(queuedTask?.status).toBe('queued');
    const queuedChild = await runs.get(started.runId);
    expect(queuedChild?.loopType).toBe('workflow');
    expect(queuedChild?.status).toBe('queued');
    expect(queuedChild?.parentRunId).toBe(started.taskId);

    const cancelled = await orchestrator.tasks.cancelById(started.taskId, '用户取消排队任务');
    expect(cancelled?.status).toBe('cancelled');
    const child = await waitFor(
      async () => {
        const run = await runs.get(started.runId);
        return run !== null && run.status !== 'queued' ? run : null;
      },
      { label: 'orphan workflow child settled', timeoutMs: 10_000 },
    );
    expect(child.status).toBe('cancelled');
    expect(child.error).toContain('工作流任务未执行即结束');
    expect(child.summary).toContain('工作流任务未执行即结束');

    await orchestrator.tasks.cancelById(held.taskId, '清理');
  });
});

describe('D74 工作流 P1 后端审查回归', () => {
  it('A-I2 / S5：workflow_run 作业启动失败不重试（不抛回作业层），并在对话里落 host_notice 提示', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '工作流作业员工');
    const conv = await openDirect(core, bot.id);
    const orchestrator = core.services.orchestrator!;
    const spy = vi
      .spyOn(orchestrator, 'startWorkflowTask')
      .mockRejectedValueOnce(new Error('db busy'));
    const job = {
      id: 'job_wf_fail',
      type: 'workflow_run',
      bot_id: bot.id,
      conversation_id: conv.id,
      payload_json: JSON.stringify({ workflowId: 'hello', inputs: {} }),
    } as unknown as JobRow;
    // 普通 Error 也不能抛回 JobsRunner（否则 jobs.fail 重排重试，可能再建一条任务 + 子 run）。
    await expect(orchestrator.runWorkflowJob(job)).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    const messages = await domain(stack).messages.list(conv.id, { limit: 50 });
    const notices = messages.filter(
      (message) =>
        message.kind === 'system_event' &&
        'event' in message.content &&
        message.content.event === 'host_notice' &&
        'text' in message.content &&
        message.content.text.includes('未能启动'),
    );
    expect(notices).toHaveLength(1);
    expect('text' in notices[0]!.content && notices[0]!.content.text).toContain('hello');
  });

  it('B-I3：schedules.list / triggers.list 的 note 剥离工作流动作标记，存储原文保留', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '标记剥离员工');
    const conv = await openDirect(core, bot.id);
    const schedules = core.services.schedules!;
    const triggers = core.services.triggers!;
    const note =
      '<!--kepcup-run-workflow:{"workflowId":"hello","inputs":{"who":"eve"}}-->\n生成问候';
    const schedule = await schedules.createOnce({
      botId: bot.id,
      conversationId: conv.id,
      runAt: Date.now() + 3_600_000,
      note,
      title: '运行工作流 打招呼',
    });
    const trigger = await triggers.create({
      botId: bot.id,
      conversationId: conv.id,
      kind: 'app_start',
      note,
      title: '运行工作流 打招呼',
    });
    const listedSchedules = (await core.rpc.call('schedules.list', {})) as {
      schedules: Array<{ id: string; note: string }>;
    };
    const listedSchedule = listedSchedules.schedules.find((entry) => entry.id === schedule.id);
    expect(listedSchedule?.note).toBe('生成问候');
    expect(JSON.stringify(listedSchedules)).not.toContain('kepcup-run-workflow');
    expect(JSON.stringify(listedSchedules)).not.toContain('"who":"eve"');
    const listedTriggers = (await core.rpc.call('triggers.list', {})) as {
      triggers: Array<{ id: string; note: string }>;
    };
    const listedTrigger = listedTriggers.triggers.find((entry) => entry.id === trigger.id);
    expect(listedTrigger?.note).toBe('生成问候');
    expect(JSON.stringify(listedTriggers)).not.toContain('kepcup-run-workflow');
    const gotTrigger = (await core.rpc.call('triggers.get', { id: trigger.id })) as {
      trigger: { note: string } | null;
    };
    expect(gotTrigger.trigger?.note).toBe('生成问候');
    // 存储里的原文保留标记（执行时靠它解析动作）。
    expect((await schedules.store.get(schedule.id))?.note).toBe(note);
    expect((await triggers.get(trigger.id))?.note).toBe(note);
  });
});
