import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Run } from '@kepcup/shared';
import {
  createTestStack,
  isTaskRequest,
  listMessages,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  type CoreHarness,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

/**
 * D153 P1A：后台任务的签发契约。
 * - 后台任务不落任务卡，`runs.background` 持久化在 run 行上（视图可见）；
 * - 后台写任务只能写员工自己的 workspace，不能写用户 workdir；
 * - 后台任务不能使用 worktree 隔离；
 * - retry 继承 background，且重试同样不落卡；
 * - 后台轮只能 inject / cancel 后台任务（D153-12）。
 */

const stacks: TestStack[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

function domain(stack: { core: CoreHarness }) {
  return stack.core.services.domain!;
}

function host(stack: TestStack) {
  return stack.core.services.orchestrator!.tasks;
}

function turnIdentity(botId: string, conversationId: string, runId = 'run_bg_turn_1') {
  return { runId, botId, conversationId, loopType: 'turn' as const };
}

async function tasksOf(stack: TestStack, conversationId: string): Promise<Run[]> {
  return (await domain(stack).runs.listByConversation(conversationId, 100))
    .filter((run) => run.loopType === 'task')
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

function waitTerminal(stack: TestStack, id: string): Promise<Run> {
  return waitFor(
    async () => {
      const run = await domain(stack).runs.get(id);
      return run !== null &&
        ['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status)
        ? run
        : null;
    },
    { label: `task ${id} terminal`, timeoutMs: 20_000 },
  );
}

const hasText = (fragment: string) => (req: MockChatRequest) =>
  !isTaskRequest(req) && req.lastUserText().includes(fragment);

describe('D153 background task start', () => {
  it('后台任务：run.background 持久化、无任务卡、视图带 background', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小静');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().inTurn().expect(hasText('整理本周记忆')).replyToolCall('start_task', {
        title: '整理记忆',
        instruction: '整理本周记忆',
        source_message_ids: [],
        background: true,
      }),
      step().inTask().replyText('RESULT 记忆已整理'),
      step().inTurn().replyText('ACK 已安排'),
    ]);

    await sendBatch(core, conv.id, ['整理本周记忆']);
    const task = await waitFor(async () => (await tasksOf(stack, conv.id))[0] ?? null, {
      label: 'background task created',
    });
    expect(task.background).toBe(true);
    const settled = await waitTerminal(stack, task.id);
    expect(settled.background).toBe(true);

    // No visible task card, whatever the settlement wake turn says.
    const messages = await listMessages(core, conv.id);
    expect(messages.filter((message) => message.kind === 'card')).toEqual([]);

    // The task tab still sees the task, with its background flag.
    const result = (await core.rpc.call('tasks.get', { taskId: task.id })) as {
      task: { background: boolean } | null;
    };
    expect(result.task?.background).toBe(true);
  }, 60_000);

  it('后台任务只写文件、报告为空：不唤醒额外的对话轮', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小静');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().inTurn().expect(hasText('后台写文件')).replyToolCall('start_task', {
        title: '后台写文件',
        instruction: '只写文件，不要报告',
        source_message_ids: [],
        background: true,
        writes: true,
      }),
      step().inTurn().replyText('ACK 已安排'),
      step().inTask().replyTextAndToolCall('', 'write', {
        path: 'notes/bg.md',
        content: '# bg\n',
      }),
      step().inTask().replyText(''),
    ]);

    await sendBatch(core, conv.id, ['后台写文件']);
    const task = await waitFor(async () => (await tasksOf(stack, conv.id))[0] ?? null, {
      label: 'background file task created',
    });
    const settled = await waitTerminal(stack, task.id);
    expect(settled.status).toBe('completed');
    // 后台任务没有文件卡，纯文件产出不能换来一轮模型调用。
    await new Promise((resolve) => setTimeout(resolve, 200));
    const wake = llm
      .requestsFor('mock-main')
      .find((req) => !isTaskRequest(req) && req.lastUserText().includes('<trigger reason="task"'));
    expect(wake).toBeUndefined();
  }, 60_000);

  it('后台写任务不能写用户工作目录（显式 workdir 被拒）；后台任务不能用 worktree 隔离', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '小写');
    const conv = await openDirect(core, bot.id);
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'kepcup-d153-bg-')));
    dirs.push(dir);
    const workdir = await domain(stack).workdirs.ensureByPath(dir, stack.core.services.paths.home);
    domain(stack).conversations.setWorkdir(conv.id, workdir.id);
    const identity = turnIdentity(bot.id, conv.id, 'run_bg_reject');

    // D154: an explicit cwd:'workdir' is refused; an omitted cwd now defaults
    // to the bot's home (even with a usable workdir — covered end-to-end in
    // task-bot-home.test.ts), so it is not a workdir writer either.
    await expect(
      host(stack).start(identity, {
        title: '改代码',
        instruction: '改工作目录里的文件',
        sourceMessageIds: [],
        writes: true,
        cwd: 'workdir',
        background: true,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('后台写任务只能写员工文件夹或 workspace'),
    });
    await expect(
      host(stack).start(identity, {
        title: '隔离改代码',
        instruction: '改工作目录里的文件',
        sourceMessageIds: [],
        writes: true,
        isolation: 'worktree',
        background: true,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('后台任务不能用 worktree 隔离'),
    });
    // Rejected before any row was created.
    expect(await tasksOf(stack, conv.id)).toEqual([]);
  }, 40_000);

  it('retry 不能绕过后台任务的写域拒绝（旧行 / 异常行）', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '小旧');
    const conv = await openDirect(core, bot.id);
    // A row the current `start` no longer creates (an old / anomalous background
    // row carrying glob domains): retry must refuse it instead of launching a
    // hidden writer outside its workspace.
    const task = await domain(stack).runs.create({
      botId: bot.id,
      conversationId: conv.id,
      loopType: 'task',
      triggerReason: null,
      triggerMessageIds: [],
      taskTitle: '旧写域任务',
      taskWrites: true,
      taskCwd: null,
      taskWriteDomains: ['docs/**'],
      originRunId: null,
      background: true,
    });
    await domain(stack).messages.appendTaskEvent({
      conversationId: conv.id,
      ownerBotId: bot.id,
      taskId: task.id,
      phase: 'brief',
      text: '整理 docs',
      title: task.taskTitle ?? '任务',
      writes: true,
    });
    await domain(stack).runs.update(task.id, { status: 'failed', error: 'boom' });

    await expect(host(stack).retry(task.id)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('后台任务不支持写域'),
    });
    // No continuation row was created.
    expect((await tasksOf(stack, conv.id)).map((run) => run.id)).toEqual([task.id]);
  }, 40_000);

  it('后台任务不支持 glob 写域（显式 workspace 或省略 cwd 都在建行前拒绝）', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '小域');
    const conv = await openDirect(core, bot.id);
    const identity = turnIdentity(bot.id, conv.id, 'run_bg_glob');

    // D123 的写域按任务 cwd（绑定工作目录）解析，与 D153-11「后台任务只写自己的
    // workspace」冲突：无论 cwd 显式传 workspace，还是省略（缺省回退到 workspace），
    // 都不能落成任务，错误要说明「写域」而不是让模型以为换个 cwd 就行。
    for (const cwd of ['workspace', undefined] as const) {
      await expect(
        host(stack).start(identity, {
          title: '按域写文档',
          instruction: '整理 docs 目录',
          sourceMessageIds: [],
          writes: ['docs/**'],
          ...(cwd !== undefined ? { cwd } : {}),
          background: true,
        }),
      ).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining('后台任务不支持写域'),
      });
    }
    // Rejected before any row was created.
    expect(await tasksOf(stack, conv.id)).toEqual([]);
  }, 40_000);

  it('后台接续任务省略 writes 时继承来源写域，同样在建行前拒绝', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '小接');
    const conv = await openDirect(core, bot.id);
    // A foreground domain task that ended; a background continuation inherits
    // the declaration verbatim when `writes` is omitted.
    const source = await domain(stack).runs.create({
      botId: bot.id,
      conversationId: conv.id,
      loopType: 'task',
      triggerReason: null,
      triggerMessageIds: [],
      taskTitle: '前台写域任务',
      taskWrites: true,
      taskCwd: null,
      taskWriteDomains: ['docs/**'],
      originRunId: null,
      background: false,
    });
    await domain(stack).runs.update(source.id, { status: 'completed' });

    await expect(
      host(stack).start(turnIdentity(bot.id, conv.id, 'run_bg_cont'), {
        title: '接续整理 docs',
        instruction: '继续整理 docs 目录',
        sourceMessageIds: [],
        continuesTaskId: source.id,
        background: true,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('后台任务不支持写域'),
    });
    // Only the source row exists: the rejected continuation created nothing.
    expect((await tasksOf(stack, conv.id)).map((run) => run.id)).toEqual([source.id]);
  }, 40_000);

  it('retry 继承 background，前台任务重试后才落卡', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小重');
    const conv = await openDirect(core, bot.id);
    const identity = turnIdentity(bot.id, conv.id, 'run_bg_retry');

    llm.script('mock-main', [
      step().inTask().replyText('RESULT 第一轮'),
      step().inTurn().replyText('第一轮结果'),
    ]);
    const started = await host(stack).start(identity, {
      title: '维护',
      instruction: 'TASK-BG',
      sourceMessageIds: [],
      writes: false,
      background: true,
    });
    await waitTerminal(stack, started.taskId);
    // Make the first attempt look failed (a crash / gate failure) so it can be retried.
    await domain(stack).runs.update(started.taskId, { status: 'failed', error: 'boom' });

    llm.script('mock-main', [
      step().inTask().replyText('RESULT 重试'),
      step().inTurn().replyText('重试结果'),
    ]);
    const retried = await host(stack).retry(started.taskId);
    expect(retried.background).toBe(true);
    await waitTerminal(stack, retried.id);
    expect((await domain(stack).runs.getOrThrow(retried.id)).background).toBe(true);

    // Neither attempt ever appended a task card.
    const messages = await listMessages(core, conv.id);
    expect(messages.filter((message) => message.kind === 'card')).toEqual([]);
  }, 60_000);

  it('后台轮只能 inject / cancel 后台任务（前台任务返回 INVALID_INPUT）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小管');
    const conv = await openDirect(core, bot.id);
    const identity = turnIdentity(bot.id, conv.id, 'run_bg_guard');

    const held = step().inTask().hold().replyText('RESULT 前台任务');
    llm.script('mock-main', [held]);
    const foreground = await host(stack).start(identity, {
      title: '前台任务',
      instruction: 'TASK-FG',
      sourceMessageIds: [],
      writes: false,
    });
    expect(foreground.alreadyStarted).toBeUndefined();
    expect((await domain(stack).runs.getOrThrow(foreground.taskId)).background).toBe(false);
    await waitFor(() => (held.consumed ? true : null), { label: 'foreground task running' });

    await expect(
      host(stack).inject(
        identity,
        { taskId: foreground.taskId, text: '后台轮的补充' },
        { backgroundOnly: true },
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('后台事务不能改用户看得见的任务'),
    });
    await expect(
      host(stack).cancel(
        identity,
        { taskId: foreground.taskId, reason: '后台轮想取消' },
        { backgroundOnly: true },
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('后台事务不能改用户看得见的任务'),
    });
    // The foreground task is untouched and still running.
    expect((await domain(stack).runs.getOrThrow(foreground.taskId)).status).toBe('running');
    await host(stack).cancelById(foreground.taskId, 'test cleanup');
  }, 40_000);

  it('后台任务的提问卡仍可见（ask_user 是升级通道），任务卡仍然没有', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小问');
    const conv = await openDirect(core, bot.id);
    const identity = turnIdentity(bot.id, conv.id, 'run_bg_ask');
    llm.script('mock-main', [
      step()
        .inTask()
        .replyToolCall('ask_user', {
          question: '要现在重写吗？',
          options: ['重写', '跳过'],
        }),
      step().inTask().replyText('RESULT 已按重写处理'),
      // 结算唤醒的后台轮（回复被抑制，不落消息）。
      step().inTurn().replyText('WAKE 收到后台结果'),
    ]);
    const started = await host(stack).start(identity, {
      title: '重写笔记',
      instruction: 'TASK-BG-ASK 重写笔记',
      sourceMessageIds: [],
      writes: false,
      background: true,
    });
    const question = await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (message) =>
            message.kind === 'system_event' &&
            'event' in message.content &&
            message.content.event === 'task_question',
        ) ?? null,
      { label: 'background question card', timeoutMs: 20_000 },
    );
    expect(question).toMatchObject({ taskId: started.taskId, senderType: 'system' });
    expect(question.content).toMatchObject({
      text: '要现在重写吗？',
      options: ['重写', '跳过'],
    });
    expect((await domain(stack).runs.getOrThrow(started.taskId)).awaitingInput).toBe(true);
    // 背景静默不改变升级通道：提问卡在对话里，任务卡仍然不出现。
    expect(
      (await listMessages(core, conv.id)).filter((message) => message.kind === 'card'),
    ).toEqual([]);

    // The turn relays the user's free-text answer; the task resumes and settles.
    await host(stack).inject(identity, { taskId: started.taskId, text: '重写' });
    await waitTerminal(stack, started.taskId);
    const messages = await listMessages(core, conv.id);
    expect(
      messages.some(
        (message) => 'text' in message.content && message.content.text.includes('WAKE'),
      ),
    ).toBe(false);
    expect(messages.filter((message) => message.kind === 'card')).toEqual([]);
  }, 60_000);
});
