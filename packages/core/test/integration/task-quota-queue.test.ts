import { afterEach, describe, expect, it } from 'vitest';
import { TASK_AUTO_RETRY_DELAYS_MS } from '@kepcup/shared';
import { createTestStack, makeBot, openDirect, TestClock, type TestStack } from '@kepcup/testkit';

/**
 * 模型额度耗尽导致的任务失败自动重试排队：失败归因记 `quota_exhausted`，
 * 退避排队期间 `TaskView.queueCode` 给出同一分类（渲染层据此弹不自动关闭的
 * 红色通知）。归因跟着「最新一轮失败」走：重试后换成非额度类失败时旧标记被清掉，
 * 重试成功 completed 时 error / errorReason 也一并清掉。
 */

const stacks: TestStack[] = [];

function start(options: Parameters<typeof createTestStack>[0] = {}): Promise<TestStack> {
  return createTestStack(options).then((stack) => {
    stacks.push(stack);
    return stack;
  });
}

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

async function setup(): Promise<TestStack> {
  const clock = new TestClock();
  return start({
    clock,
    timers: clock,
    taskAutoRetryDelaysMs: TASK_AUTO_RETRY_DELAYS_MS,
  });
}

async function newRunningTask(stack: TestStack, title: string): Promise<string> {
  const { core } = stack;
  const bot = await makeBot(core, '小限');
  const conv = await openDirect(core, bot.id);
  const task = await core.services.domain!.runs.create({
    botId: bot.id,
    conversationId: conv.id,
    loopType: 'task',
    triggerReason: 'direct',
    triggerMessageIds: [],
    taskTitle: title,
    taskWrites: false,
  });
  await core.services.domain!.runs.update(task.id, { status: 'running' });
  return task.id;
}

describe('模型额度耗尽的任务退避排队', () => {
  it('失败记 quota_exhausted → 视图 queueCode；重试成功 completed 后 error / errorReason 清空', async () => {
    const stack = await setup();
    const { core } = stack;
    const runs = core.services.domain!.runs;
    const tasks = core.services.orchestrator!.tasks;
    const taskId = await newRunningTask(stack, '额度耗尽后重试成功的任务');

    // OpenCode Go 周额度用尽（429 GoUsageLimitError）：失败进自动重试退避。
    await tasks.settle(taskId, {
      status: 'failed',
      error:
        '429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (weekly, resets in 2d 11h)."}',
    });
    const requeued = await runs.getOrThrow(taskId);
    expect(requeued.status).toBe('queued');
    expect(requeued.taskRetryAttempts).toBe(1);
    expect(requeued.errorReason).toBe('quota_exhausted');
    const queuedView = await tasks.view(taskId);
    expect(queuedView?.queueReason).toContain('自动重试');
    expect(queuedView?.queueCode).toBe('quota_exhausted');

    // 退避到点后重新启动（退避计时清掉）并重试成功。
    await runs.update(taskId, { status: 'running', taskRetryAt: null });
    await tasks.settle(taskId, { status: 'completed', resultText: '完成了' });
    const completed = await runs.getOrThrow(taskId);
    expect(completed.status).toBe('completed');
    expect(completed.errorReason).toBeNull();
    expect(completed.error ?? '').toBe('');
    const completedView = await tasks.view(taskId);
    expect(completedView?.queueCode ?? null).toBeNull();
    expect(completedView?.queueReason ?? null).toBeNull();
  }, 30_000);

  it('重试后换成非额度类失败：旧 quota 标记清掉，非额度失败本身不带 queueCode', async () => {
    const stack = await setup();
    const { core } = stack;
    const runs = core.services.domain!.runs;
    const tasks = core.services.orchestrator!.tasks;

    const quotaTask = await newRunningTask(stack, '额度耗尽后换成别类失败的任务');
    await tasks.settle(quotaTask, {
      status: 'failed',
      error:
        '429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (weekly, resets in 2d 11h)."}',
    });
    expect((await runs.getOrThrow(quotaTask)).errorReason).toBe('quota_exhausted');

    await runs.update(quotaTask, { status: 'running', taskRetryAt: null });
    await tasks.settle(quotaTask, {
      status: 'failed',
      error: '模型输出达到上限被截断，任务没有完成；请缩小范围或重试',
    });
    const second = await runs.getOrThrow(quotaTask);
    expect(second.status).toBe('queued');
    expect(second.taskRetryAttempts).toBe(2);
    expect(second.errorReason ?? null).toBeNull();
    const secondView = await tasks.view(quotaTask);
    expect(secondView?.queueReason).toContain('自动重试');
    expect(secondView?.queueCode ?? null).toBeNull();

    // 非额度类失败直接进重试退避：同样不带 quota 分类。
    const otherTask = await newRunningTask(stack, '截断失败的任务');
    await tasks.settle(otherTask, {
      status: 'failed',
      error: '模型输出达到上限被截断，任务没有完成；请缩小范围或重试',
    });
    const otherRequeued = await runs.getOrThrow(otherTask);
    expect(otherRequeued.status).toBe('queued');
    expect(otherRequeued.taskRetryAttempts).toBe(1);
    expect(otherRequeued.errorReason ?? null).toBeNull();
    const otherView = await tasks.view(otherTask);
    expect(otherView?.queueReason).toContain('自动重试');
    expect(otherView?.queueCode ?? null).toBeNull();
  }, 30_000);
});
