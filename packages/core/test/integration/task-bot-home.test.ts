import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Run, TaskView } from '@kepcup/shared';
import {
  createTestStack,
  listMessages,
  makeBot,
  openDirect,
  sendBatch,
  step,
  viaTask,
  waitFor,
  waitForRun,
  type CoreHarness,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import { botHomePath, resolvePaths, workspacePathFor } from '../../src/infra/paths.js';

/**
 * D154 §6.1 / §6.2：任务 cwd 语义。
 *
 * - 省略 cwd：有可用 workdir → workdir；否则 → home。后台写任务即使绑定
 *   workdir 也默认 home。
 * - `cwd:'home'` 的任务在 Bot 文件夹里执行（相对路径基准 = home），home 只
 *   在首个 cwd=home 的任务启动时创建（0700）；对话轮 / `bots.home.info` 不创建。
 * - home 不支持 glob 写域，也不支持 worktree。
 * - retry：后台写任务在 home / workspace 时沿用；指向 workdir 的旧行直接拒绝。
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
  // D154 补充 2: this file pins the strict D154 §5/§6 semantics; trust mode is
  // covered by its own unit / integration cases.
  await domain(stack).settings.update({ botHomeTrusted: false });
  return stack;
}

function domain(stack: { core: CoreHarness }) {
  return stack.core.services.domain!;
}

function host(stack: TestStack) {
  return stack.core.services.orchestrator!.tasks;
}

function appPaths(stack: TestStack) {
  return resolvePaths(stack.core.services.paths.home);
}

function homeOf(stack: TestStack, botId: string): string {
  return botHomePath(appPaths(stack), botId);
}

function workspaceOf(stack: TestStack, botId: string, conversationId: string): string {
  return workspacePathFor(appPaths(stack), botId, conversationId);
}

function turnIdentity(botId: string, conversationId: string, runId = 'run_bh_turn_1') {
  return { runId, botId, conversationId, loopType: 'turn' as const };
}

/** A workdir binding whose directory is a real path under tmpdir. */
async function bindWorkdir(stack: TestStack, conversationId: string): Promise<string> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'kepcup-d154-')));
  dirs.push(dir);
  const workdir = await domain(stack).workdirs.ensureByPath(dir, stack.core.services.paths.home);
  domain(stack).conversations.setWorkdir(conversationId, workdir.id);
  return dir;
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

async function taskView(stack: TestStack, taskId: string): Promise<TaskView> {
  const result = (await stack.core.rpc.call('tasks.get', { taskId })) as {
    task: TaskView | null;
  };
  if (result.task === null) throw new Error(`no view for ${taskId}`);
  return result.task;
}

function modeOf(target: string): number {
  return statSync(target).mode & 0o777;
}

describe('D154 task cwd semantics', () => {
  it('Bot 创建即有空 home；对话轮 / info 不写入；cwd=home 任务以它执行，视图 cwdKind=home', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小文件夹');
    const conv = await openDirect(core, bot.id);
    const home = homeOf(stack, bot.id);
    // D154 补充 3: creating the Bot ensures the home immediately (0700, empty).
    expect(existsSync(home)).toBe(true);
    if (process.platform !== 'win32') expect(modeOf(home)).toBe(0o700);
    expect(readdirSync(home)).toEqual([]);

    llm.script('mock-main', [
      step().inTurn().replyText('TURN-OK'),
      step().inTask().replyText('RESULT 读 home'),
      step().inTurn().replyText('RELAY 读 home'),
    ]);
    // A plain turn reads nothing in the home and must not write it.
    await sendBatch(core, conv.id, ['只是聊聊']);
    await waitFor(
      async () =>
        (await listMessages(core, conv.id)).some(
          (message) => 'text' in message.content && message.content.text === 'TURN-OK',
        )
          ? true
          : null,
      { label: 'turn reply' },
    );
    expect(existsSync(home)).toBe(true);
    expect(readdirSync(home)).toEqual([]);
    expect(core.services.botHome!.info(bot.id).exists).toBe(true);
    expect(core.services.botHome!.info(bot.id).files).toBe(0);

    const started = await host(stack).start(turnIdentity(bot.id, conv.id, 'run_bh_read'), {
      title: '读 home',
      instruction: 'TASK-READ-HOME',
      sourceMessageIds: [],
      writes: false,
      cwd: 'home',
    });
    const row = await domain(stack).runs.getOrThrow(started.taskId);
    expect(row.taskCwd).toBe(home);
    expect(existsSync(home)).toBe(true);
    if (process.platform !== 'win32') expect(modeOf(home)).toBe(0o700);

    const view = await taskView(stack, started.taskId);
    expect(view.cwdKind).toBe('home');
    expect(view.changes).toBeNull();

    await waitTerminal(stack, started.taskId);
  }, 60_000);

  it('无 workdir：普通写任务省略 cwd → home，相对路径写进 home', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '默认家');
    const conv = await openDirect(core, bot.id);
    const home = homeOf(stack, bot.id);

    llm.script('mock-main', [
      step().inTask().replyToolCall('write', {
        path: 'notes/default-home.md',
        content: '# home\n',
      }),
      step().inTask().replyText('RESULT 写到 home'),
      step().inTurn().replyText('RELAY 写到 home'),
    ]);
    const started = await host(stack).start(turnIdentity(bot.id, conv.id, 'run_bh_default'), {
      title: '写 home',
      instruction: 'TASK-DEFAULT-HOME',
      sourceMessageIds: [],
      writes: true,
    });
    const row = await domain(stack).runs.getOrThrow(started.taskId);
    expect(row.taskCwd).toBe(home);
    await waitTerminal(stack, started.taskId);

    expect(existsSync(path.join(home, 'notes', 'default-home.md'))).toBe(true);
    expect(
      existsSync(path.join(workspaceOf(stack, bot.id, conv.id), 'notes', 'default-home.md')),
    ).toBe(false);
  }, 60_000);

  it('绑定 workdir：普通任务省略 cwd → workdir（不再默认 workspace）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '有工作目录');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(stack, conv.id);

    llm.script('mock-main', [
      step().inTask().replyText('RESULT 在 workdir'),
      step().inTurn().replyText('RELAY 在 workdir'),
    ]);
    const started = await host(stack).start(turnIdentity(bot.id, conv.id, 'run_bh_workdir'), {
      title: '读工作目录',
      instruction: 'TASK-DEFAULT-WORKDIR',
      sourceMessageIds: [],
      writes: false,
    });
    const row = await domain(stack).runs.getOrThrow(started.taskId);
    expect(row.taskCwd).toBe(workdir);
    expect(row.taskCwd).not.toBe(homeOf(stack, bot.id));
    await waitTerminal(stack, started.taskId);

    const view = await taskView(stack, started.taskId);
    expect(view.cwdKind).toBe('workdir');
  }, 60_000);

  it('绑定 workdir：cwd:home 的写任务以 home 为相对路径基准，不写用户目录', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '回家写');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(stack, conv.id);
    const home = homeOf(stack, bot.id);

    llm.script('mock-main', [
      step().inTask().replyToolCall('write', {
        path: 'notes/from-home.md',
        content: '# from home\n',
      }),
      step().inTask().replyText('RESULT 在 home 写'),
      step().inTurn().replyText('RELAY 在 home 写'),
    ]);
    const started = await host(stack).start(turnIdentity(bot.id, conv.id, 'run_bh_home'), {
      title: '写 home',
      instruction: 'TASK-HOME-WRITE',
      sourceMessageIds: [],
      writes: true,
      cwd: 'home',
    });
    const row = await domain(stack).runs.getOrThrow(started.taskId);
    expect(row.taskCwd).toBe(home);
    await waitTerminal(stack, started.taskId);

    expect(existsSync(path.join(home, 'notes', 'from-home.md'))).toBe(true);
    expect(existsSync(path.join(workdir, 'notes', 'from-home.md'))).toBe(false);
  }, 60_000);

  it('绑定 workdir：cwd:workspace 的相对路径基准是 workspace，不是 workdir', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '临时区');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(stack, conv.id);
    const workspace = workspaceOf(stack, bot.id, conv.id);

    llm.script('mock-main', [
      step().inTask().replyToolCall('write', { path: 'ws-only.txt', content: 'ws\n' }),
      step().inTask().replyText('RESULT 在 workspace 写'),
      step().inTurn().replyText('RELAY 在 workspace 写'),
    ]);
    const started = await host(stack).start(turnIdentity(bot.id, conv.id, 'run_bh_ws'), {
      title: '写临时区',
      instruction: 'TASK-WORKSPACE-WRITE',
      sourceMessageIds: [],
      writes: true,
      cwd: 'workspace',
    });
    const row = await domain(stack).runs.getOrThrow(started.taskId);
    expect(row.taskCwd).toBe(workspace);
    await waitTerminal(stack, started.taskId);

    expect(existsSync(path.join(workspace, 'ws-only.txt'))).toBe(true);
    expect(existsSync(path.join(workdir, 'ws-only.txt'))).toBe(false);
  }, 60_000);

  it('绑定 workdir + 后台写任务 + 省略 cwd → home（不落到 workdir）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '后台家');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(stack, conv.id);
    const home = homeOf(stack, bot.id);

    llm.script('mock-main', [
      step().inTask().replyText('RESULT 后台写 home'),
      step().inTurn().replyText('WAKE 后台结果'),
    ]);
    const started = await host(stack).start(turnIdentity(bot.id, conv.id, 'run_bh_bg'), {
      title: '后台维护',
      instruction: 'TASK-BG-HOME',
      sourceMessageIds: [],
      writes: true,
      background: true,
    });
    const row = await domain(stack).runs.getOrThrow(started.taskId);
    expect(row.background).toBe(true);
    expect(row.taskCwd).toBe(home);
    expect(row.taskCwd).not.toBe(workdir);
    const view = await taskView(stack, started.taskId);
    expect(view.cwdKind).toBe('home');
    await waitTerminal(stack, started.taskId);
  }, 60_000);

  it('绑定 workdir + 后台写任务 + 显式 workspace → workspace', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '后台临时区');
    const conv = await openDirect(core, bot.id);
    await bindWorkdir(stack, conv.id);
    const workspace = workspaceOf(stack, bot.id, conv.id);

    llm.script('mock-main', [
      step().inTask().replyText('RESULT 后台写 workspace'),
      step().inTurn().replyText('WAKE 后台结果'),
    ]);
    const started = await host(stack).start(turnIdentity(bot.id, conv.id, 'run_bh_bg_ws'), {
      title: '后台临时写入',
      instruction: 'TASK-BG-WORKSPACE',
      sourceMessageIds: [],
      writes: true,
      cwd: 'workspace',
      background: true,
    });
    const row = await domain(stack).runs.getOrThrow(started.taskId);
    expect(row.taskCwd).toBe(workspace);
    await waitTerminal(stack, started.taskId);
  }, 60_000);

  it('后台写任务：显式 workdir 与 glob 写域都在建行前拒绝', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '后台拒写');
    const conv = await openDirect(core, bot.id);
    await bindWorkdir(stack, conv.id);
    const identity = turnIdentity(bot.id, conv.id, 'run_bh_bg_reject');

    await expect(
      host(stack).start(identity, {
        title: '改用户目录',
        instruction: 'TASK-BG-WORKDIR',
        sourceMessageIds: [],
        writes: true,
        cwd: 'workdir',
        background: true,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('后台写任务只能写 Bot 文件夹或 workspace'),
    });
    await expect(
      host(stack).start(identity, {
        title: '按域写',
        instruction: 'TASK-BG-GLOB',
        sourceMessageIds: [],
        writes: ['docs/**'],
        background: true,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('后台任务不支持写域'),
    });
    expect(await tasksOf(stack, conv.id)).toEqual([]);
  }, 40_000);

  it('cwd:home 不支持 glob 写域，也不支持 worktree 隔离（省略 cwd 的默认 home 同样拒绝）', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '家的边界');
    const conv = await openDirect(core, bot.id);
    const identity = turnIdentity(bot.id, conv.id, 'run_bh_home_reject');

    // No usable workdir → the omitted cwd resolves to the home: a glob write
    // domain must be refused on the RESOLVED root, not only on an explicit one.
    await expect(
      host(stack).start(identity, {
        title: '默认家按域写',
        instruction: 'TASK-DEFAULT-HOME-GLOB',
        sourceMessageIds: [],
        writes: ['docs/**'],
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('Bot 文件夹不支持写域'),
    });
    await expect(
      host(stack).start(identity, {
        title: '按域写 home',
        instruction: 'TASK-HOME-GLOB',
        sourceMessageIds: [],
        writes: ['docs/**'],
        cwd: 'home',
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('Bot 文件夹不支持写域'),
    });
    await expect(
      host(stack).start(identity, {
        title: 'home 用 worktree',
        instruction: 'TASK-HOME-WORKTREE',
        sourceMessageIds: [],
        writes: true,
        cwd: 'home',
        isolation: 'worktree',
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('worktree 隔离需要 cwd 为绑定的工作目录'),
    });
    expect(await tasksOf(stack, conv.id)).toEqual([]);
  }, 40_000);

  it('retry：后台 home 写任务沿用 home', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '重试家');
    const conv = await openDirect(core, bot.id);
    const home = homeOf(stack, bot.id);

    llm.script('mock-main', [
      step().inTask().replyText('RESULT 第一次 home'),
      step().inTurn().replyText('WAKE 第一次'),
      step().inTask().replyText('RESULT 重试 home'),
      step().inTurn().replyText('WAKE 重试'),
    ]);
    const started = await host(stack).start(turnIdentity(bot.id, conv.id, 'run_bh_retry_home'), {
      title: '后台 home',
      instruction: 'TASK-RETRY-HOME',
      sourceMessageIds: [],
      writes: true,
      background: true,
    });
    expect((await domain(stack).runs.getOrThrow(started.taskId)).taskCwd).toBe(home);
    await waitTerminal(stack, started.taskId);
    await domain(stack).runs.update(started.taskId, { status: 'failed', error: 'boom' });

    const retried = await host(stack).retry(started.taskId);
    expect(retried.background).toBe(true);
    expect(retried.taskCwd).toBe(home);
    await waitTerminal(stack, retried.id);
  }, 60_000);

  it('retry：后台 workspace 写任务沿用 workspace', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '重试临时区');
    const conv = await openDirect(core, bot.id);
    const workspace = workspaceOf(stack, bot.id, conv.id);

    llm.script('mock-main', [
      step().inTask().replyText('RESULT 第一次 workspace'),
      step().inTurn().replyText('WAKE 第一次'),
      step().inTask().replyText('RESULT 重试 workspace'),
      step().inTurn().replyText('WAKE 重试'),
    ]);
    const started = await host(stack).start(turnIdentity(bot.id, conv.id, 'run_bh_retry_ws'), {
      title: '后台 workspace',
      instruction: 'TASK-RETRY-WS',
      sourceMessageIds: [],
      writes: true,
      cwd: 'workspace',
      background: true,
    });
    expect((await domain(stack).runs.getOrThrow(started.taskId)).taskCwd).toBe(workspace);
    await waitTerminal(stack, started.taskId);
    await domain(stack).runs.update(started.taskId, { status: 'failed', error: 'boom' });

    const retried = await host(stack).retry(started.taskId);
    expect(retried.taskCwd).toBe(workspace);
    await waitTerminal(stack, retried.id);
  }, 60_000);

  it('retry：后台写任务的旧行指向 workdir → INVALID_INPUT，不静默改到 home', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '旧后台行');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(stack, conv.id);

    // A row the current `start` no longer creates: a background write task
    // whose cwd points at the user's workdir.
    const legacy = await domain(stack).runs.create({
      botId: bot.id,
      conversationId: conv.id,
      loopType: 'task',
      triggerReason: null,
      triggerMessageIds: [],
      taskTitle: '旧后台写任务',
      taskWrites: true,
      taskCwd: workdir,
      originRunId: null,
      background: true,
    });
    await domain(stack).messages.appendTaskEvent({
      conversationId: conv.id,
      ownerBotId: bot.id,
      taskId: legacy.id,
      phase: 'brief',
      text: '旧任务说明',
      title: legacy.taskTitle ?? '旧后台写任务',
      writes: true,
    });
    await domain(stack).runs.update(legacy.id, { status: 'failed', error: 'boom' });

    await expect(host(stack).retry(legacy.id)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining(
        '后台任务原有的工作目录不是 Bot 文件夹或 workspace，无法重试',
      ),
    });
    // No continuation row was created; the bot's (creation-time) home stays empty.
    expect((await tasksOf(stack, conv.id)).map((run) => run.id)).toEqual([legacy.id]);
    expect(readdirSync(homeOf(stack, bot.id))).toEqual([]);
  }, 40_000);
});

describe('D154 补充 2: home trust reaches the real orchestrator prompt', () => {
  /** OpenAI-compatible mock: the system message is the first system / developer row. */
  function systemText(request: MockChatRequest): string {
    const messages = (request.body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
    const system = messages.find(
      (message) => message.role === 'system' || message.role === 'developer',
    );
    return typeof system?.content === 'string' ? system.content : JSON.stringify(system?.content);
  }

  it('switches the <bot_home> trust sentence with settings.update (no restart)', async () => {
    const stack = await start(); // strict: botHomeTrusted=false
    const bot = await makeBot(stack.core, '信任提示词');
    const conversation = await openDirect(stack.core, bot.id);
    stack.llm.script('mock-main', [
      step().inTurn().replyText('第一轮'),
      step().inTurn().replyText('第二轮'),
    ]);
    await sendBatch(stack.core, conversation.id, ['第一句']);
    await waitFor(async () => (stack.llm.requests().length >= 1 ? true : null));
    // 首个请求落库时这一轮可能还没结束。若第二句在这一轮结束前到达，会被
    // 发送前吸收并沿用开轮时的设置快照，第二轮提示词仍是严格模式。
    await waitForRun(stack.core, conversation.id, 'completed');

    await domain(stack).settings.update({ botHomeTrusted: true });
    await sendBatch(stack.core, conversation.id, ['第二句']);
    await waitFor(async () => (stack.llm.requests().length >= 2 ? true : null));

    const requests = stack.llm.requests();
    expect(requests).toHaveLength(2);
    const strict = systemText(requests[0]!);
    const trusted = systemText(requests[1]!);
    expect(strict).toContain('<bot_home>\n');
    expect(strict).not.toContain('用户已允许你在自己的文件夹内自由操作');
    // The strict turn / task rules are present before the switch.
    expect(strict).toContain('写 home 必须用 cwd: "home" 的任务');
    expect(trusted).toContain('用户已允许你在自己的文件夹内自由操作');
    expect(trusted).toContain('你的 Bot 文件夹（home）默认可写');
    expect(trusted).not.toContain('写 home 必须用 cwd: "home" 的任务（任务启动即持 home 写租约）');
  }, 40_000);

  it('a real write tool in a workdir task creates a runtime-new bot home 0700 when trusted', async () => {
    const stack = await start(); // strict by default; this case opts into trust
    const bot = await makeBot(stack.core, '信任真实写入');
    const conversation = await openDirect(stack.core, bot.id);
    const workdir = await bindWorkdir(stack, conversation.id);
    await domain(stack).settings.update({ botHomeTrusted: true });
    const home = homeOf(stack, bot.id);
    const target = path.join(home, 'sub', 'note.txt');
    // Bot creation ensures the home; remove it so the trusted write exercises
    // the gateway's ensure-on-write fallback.
    rmSync(home, { recursive: true, force: true });
    expect(existsSync(home)).toBe(false);
    stack.llm.script(
      'mock-main',
      viaTask({
        writes: true,
        taskSteps: [
          step().inTask().replyToolCall('write', { path: target, content: 'trusted' }),
          step().inTask().replyText('已完成'),
        ],
      }),
    );
    await sendBatch(stack.core, conversation.id, ['把结果写进你的文件夹']);
    await waitFor(async () => (existsSync(target) ? true : null));
    expect(readFileSync(target, 'utf8')).toBe('trusted');
    if (process.platform !== 'win32') expect(statSync(home).mode & 0o777).toBe(0o700);
    // The task itself ran in the bound workdir, not home — the write created home.
    const [task] = await tasksOf(stack, conversation.id);
    expect(realpathSync(task!.taskCwd!)).toBe(realpathSync(workdir));
  }, 40_000);
});
