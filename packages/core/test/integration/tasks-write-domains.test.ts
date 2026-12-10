import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  makeBot,
  openDirect,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import type { Run } from '@kepcup/shared';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * D123 W2: write-domain scheduling (docs/design/59 §3.3–3.5). Two write tasks
 * on one cwd run in parallel when their declared domains do not intersect and
 * queue behind each other otherwise; `writes: true` stays the whole cwd.
 */

const stacks: TestStack[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    // 释放剧本后等执行体收尾（finish 里的 #pump 是异步的），避免清理关库后
    // 后台还在读库产生 DB_CLOSED。
    await waitFor(
      () => (stack.core.services.orchestrator!.tasks.launchedCount() === 0 ? true : null),
      { label: 'tasks finished', timeoutMs: 5_000 },
    );
    await stack.cleanup();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

async function runOf(stack: TestStack, id: string): Promise<Run> {
  return domain(stack).runs.getOrThrow(id);
}

function turnIdentity(botId: string, conversationId: string, runId = 'run_turn_1'): RunIdentity {
  return { runId, botId, conversationId, loopType: 'turn' };
}

const isTaskRequest = (marker: string) => (req: MockChatRequest) =>
  req.lastUserText().includes('<task_brief') && req.lastUserText().includes(marker);

function waitRunning(stack: TestStack, taskId: string, label: string): Promise<Run> {
  return waitFor(
    async () => {
      const run = await domain(stack).runs.get(taskId);
      return run !== null && run.status === 'running' ? run : null;
    },
    { label, timeoutMs: 20_000 },
  );
}

function waitStatus(stack: TestStack, taskId: string, status: Run['status'], label: string) {
  return waitFor(
    async () => {
      const run = await domain(stack).runs.get(taskId);
      return run !== null && run.status === status ? run : null;
    },
    { label, timeoutMs: 20_000 },
  );
}

/**
 * D154: glob write domains require a bound workdir (the home has none, and the
 * default cwd without a workdir is the home). Bind one for the scheduling tests.
 */
async function bindWorkdir(stack: TestStack, conversationId: string): Promise<string> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'kepcup-domains-')));
  dirs.push(dir);
  const workdir = await domain(stack).workdirs.ensureByPath(dir, stack.core.services.paths.home);
  domain(stack).conversations.setWorkdir(conversationId, workdir.id);
  return dir;
}

describe('D123 write-domain scheduling', () => {
  it('disjoint domains run in parallel on the same cwd', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '并行');
    const conv = await openDirect(core, bot.id);
    await bindWorkdir(stack, conv.id);
    const heldA = step().expect(isTaskRequest('TASK-A')).hold().replyText('A 完成');
    const heldB = step().expect(isTaskRequest('TASK-B')).hold().replyText('B 完成');
    llm.script('mock-main', [heldA, heldB]);
    const turn = turnIdentity(bot.id, conv.id);
    const a = await host(stack).start(turn, {
      title: '前端',
      instruction: 'TASK-A',
      sourceMessageIds: [],
      writes: ['apps/renderer/**'],
    });
    const b = await host(stack).start(turn, {
      title: '后端',
      instruction: 'TASK-B',
      sourceMessageIds: [],
      writes: ['packages/core/**'],
    });

    await waitFor(() => (heldA.consumed && heldB.consumed ? true : null), {
      label: 'both task requests held',
      timeoutMs: 20_000,
    });
    expect((await runOf(stack, a.taskId)).status).toBe('running');
    expect((await runOf(stack, b.taskId)).status).toBe('running');
    expect((await runOf(stack, a.taskId)).taskWriteDomains).toEqual(['apps/renderer/**']);
    expect((await runOf(stack, b.taskId)).taskWriteDomains).toEqual(['packages/core/**']);

    heldA.release();
    heldB.release();
    await waitStatus(stack, a.taskId, 'completed', 'A completed');
    await waitStatus(stack, b.taskId, 'completed', 'B completed');
  }, 30_000);

  it('intersecting domains also run in parallel (D140-1: the mutex is the file-level claim)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '共享区');
    const conv = await openDirect(core, bot.id);
    await bindWorkdir(stack, conv.id);
    const heldA = step().expect(isTaskRequest('TASK-C')).hold().replyText('C 完成');
    const heldB = step().expect(isTaskRequest('TASK-D')).hold().replyText('D 完成');
    llm.script('mock-main', [heldA, heldB]);
    const turn = turnIdentity(bot.id, conv.id);
    const a = await host(stack).start(turn, {
      title: '渲染层',
      instruction: 'TASK-C',
      sourceMessageIds: [],
      writes: ['apps/**'],
    });
    const b = await host(stack).start(turn, {
      title: '前端细节',
      instruction: 'TASK-D',
      sourceMessageIds: [],
      writes: ['apps/renderer/**'],
    });

    // D140-1 修订 D123：域相交不再排队——两个写任务共享租约并行，冲突由
    // 文件级认领（首次写入先到先得）在执行期拦截。
    expect(b.state).toBe('submitted');
    expect(b.queueReason ?? '').not.toContain('等写域');
    await waitRunning(stack, a.taskId, 'A running');
    await waitRunning(stack, b.taskId, 'B running while A holds apps/**');
    heldA.release();
    heldB.release();
    await waitStatus(stack, a.taskId, 'completed', 'A completed');
    await waitStatus(stack, b.taskId, 'completed', 'B completed');
  }, 30_000);

  it('delivers a peer message to a just-started parallel task (D140-1)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '并行消息');
    const conv = await openDirect(core, bot.id);
    await bindWorkdir(stack, conv.id);
    const heldA = step().expect(isTaskRequest('TASK-QA')).hold().replyText('A 完成');
    const heldB = step().expect(isTaskRequest('TASK-QB')).hold().replyText('B 完成');
    llm.script('mock-main', [heldA, heldB]);
    const turn = turnIdentity(bot.id, conv.id);
    const a = await host(stack).start(turn, {
      title: 'A',
      instruction: 'TASK-QA',
      sourceMessageIds: [],
      writes: ['apps/**'],
    });
    const b = await host(stack).start(turn, {
      title: 'B',
      instruction: 'TASK-QB',
      sourceMessageIds: [],
      writes: ['apps/renderer/**'],
    });
    expect(b.state).toBe('submitted');
    const aIdentity: RunIdentity = {
      runId: a.taskId,
      botId: bot.id,
      conversationId: conv.id,
      loopType: 'task',
    };

    // B launches at once (parallel); its brief was built synchronously and the
    // message is buffered for the engine run (receipt: delivered, §4.2).
    const receipt = await host(stack).send(aIdentity, {
      taskId: b.taskId,
      text: '我方在改 apps/shared',
    });
    expect(['delivered', 'queued']).toContain(receipt.delivery);

    await waitFor(
      () =>
        llm.requests().some((req) => req.lastUserText().includes('我方在改 apps/shared'))
          ? true
          : null,
      { label: 'B received the peer message', timeoutMs: 20_000 },
    );
    const request = llm
      .requests()
      .find((req) => req.lastUserText().includes('我方在改 apps/shared'));
    expect(request?.lastUserText()).toContain('<peer_task_message');

    heldA.release();
    heldB.release();
  }, 30_000);

  it('refuses a declared write domain with cwd: "workspace"', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '工作区 cwd');
    const conv = await openDirect(core, bot.id);
    await expect(
      host(stack).start(turnIdentity(bot.id, conv.id), {
        title: '错位',
        instruction: 'TASK-WS',
        sourceMessageIds: [],
        writes: ['docs/**'],
        cwd: 'workspace',
      }),
    ).rejects.toThrow(/写域任务不能使用 cwd/);
  }, 30_000);

  it('writes: true (whole cwd) runs in parallel with a declared domain (D140-1)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '全域');
    const conv = await openDirect(core, bot.id);
    await bindWorkdir(stack, conv.id);
    const heldWhole = step().expect(isTaskRequest('TASK-WHOLE')).hold().replyText('全域完成');
    const heldScoped = step().expect(isTaskRequest('TASK-SCOPED')).hold().replyText('分域完成');
    llm.script('mock-main', [heldWhole, heldScoped]);
    const turn = turnIdentity(bot.id, conv.id);
    const whole = await host(stack).start(turn, {
      title: '整目录',
      instruction: 'TASK-WHOLE',
      sourceMessageIds: [],
      writes: true,
    });
    const scoped = await host(stack).start(turn, {
      title: '分域',
      instruction: 'TASK-SCOPED',
      sourceMessageIds: [],
      writes: ['docs/**'],
    });
    expect(scoped.state).toBe('submitted');
    expect(scoped.queueReason ?? '').not.toContain('等写域');
    expect((await runOf(stack, whole.taskId)).taskWriteDomains).toBeNull();
    await waitFor(() => (heldWhole.consumed && heldScoped.consumed ? true : null), {
      label: 'whole + scoped running in parallel',
      timeoutMs: 20_000,
    });
    heldWhole.release();
    heldScoped.release();
    await waitStatus(stack, whole.taskId, 'completed', 'whole completed');
    await waitStatus(stack, scoped.taskId, 'completed', 'scoped completed');
  }, 30_000);

  it('cross-conversation tasks on one workdir: disjoint domains parallel, intersecting queue', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);
    const dir = mkdtempSync(path.join(tmpdir(), 'd123-wd-'));
    dirs.push(dir);
    await core.rpc.call('workdirs.select', { conversationId: convA.id, path: dir });
    await core.rpc.call('workdirs.select', { conversationId: convB.id, path: dir });

    const heldA = step().expect(isTaskRequest('TASK-X')).hold().replyText('X 完成');
    const heldB = step().expect(isTaskRequest('TASK-Y')).hold().replyText('Y 完成');
    llm.script('mock-main', [heldA, heldB]);
    const a = await host(stack).start(turnIdentity(botA.id, convA.id, 'run_a'), {
      title: '前端',
      instruction: 'TASK-X',
      sourceMessageIds: [],
      writes: ['apps/**'],
    });
    const b = await host(stack).start(turnIdentity(botB.id, convB.id, 'run_b'), {
      title: '后端',
      instruction: 'TASK-Y',
      sourceMessageIds: [],
      writes: ['packages/**'],
    });
    await waitFor(() => (heldA.consumed && heldB.consumed ? true : null), {
      label: 'both cross-conversation requests held',
      timeoutMs: 20_000,
    });
    expect((await runOf(stack, a.taskId)).taskCwd).toBe((await runOf(stack, b.taskId)).taskCwd);
    expect((await runOf(stack, a.taskId)).status).toBe('running');
    expect((await runOf(stack, b.taskId)).status).toBe('running');
    heldA.release();
    heldB.release();
    await waitStatus(stack, a.taskId, 'completed', 'A completed');
    await waitStatus(stack, b.taskId, 'completed', 'B completed');

    // D140-1: intersecting domains on the same workdir run in parallel even
    // across conversations (the file-level claim is what serializes writers).
    const heldC = step().expect(isTaskRequest('TASK-Z1')).hold().replyText('Z 完成');
    const heldD = step().expect(isTaskRequest('TASK-Z2')).hold().replyText('Z2 完成');
    llm.script('mock-main', [heldC, heldD]);
    const c = await host(stack).start(turnIdentity(botA.id, convA.id, 'run_c'), {
      title: '共享区',
      instruction: 'TASK-Z1',
      sourceMessageIds: [],
      writes: ['apps/**'],
    });
    const d = await host(stack).start(turnIdentity(botB.id, convB.id, 'run_d'), {
      title: '同区',
      instruction: 'TASK-Z2',
      sourceMessageIds: [],
      writes: ['apps/renderer/**'],
    });
    expect(d.state).toBe('submitted');
    expect(d.queueReason ?? '').not.toContain('等写域');
    await waitFor(() => (heldC.consumed && heldD.consumed ? true : null), {
      label: 'intersecting cross-conversation tasks running in parallel',
      timeoutMs: 20_000,
    });
    heldC.release();
    heldD.release();
    await waitStatus(stack, c.taskId, 'completed', 'C completed');
    await waitStatus(stack, d.taskId, 'completed', 'D completed');
  }, 45_000);
});
