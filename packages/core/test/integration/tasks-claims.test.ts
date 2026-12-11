import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Run } from '@kepcup/shared';
import {
  createTestStack,
  makeBot,
  openDirect,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import type { RunIdentity } from '../../src/agent/types.js';

/** D123 W5: runtime path claims (docs/design/59 §5). */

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

const isTaskRequest = (marker: string) => (req: MockChatRequest) =>
  req.lastUserText().includes('<task_brief') && req.lastUserText().includes(marker);

function taskIdentity(taskId: string, botId: string, conversationId: string): RunIdentity {
  return { runId: taskId, botId, conversationId, loopType: 'task' };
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

async function startTask(
  stack: TestStack,
  botId: string,
  conversationId: string,
  marker: string,
  writes: boolean | string[],
) {
  const started = await host(stack).start(
    { runId: 'run_turn_1', botId, conversationId, loopType: 'turn' },
    { title: 'peer', instruction: marker, sourceMessageIds: [], writes },
  );
  await waitStatus(stack, started.taskId, ['running'], `${marker} running`);
  return taskIdentity(started.taskId, botId, conversationId);
}

/**
 * D154: glob write domains require a bound workdir (the home has none, and the
 * default cwd without a workdir is the home). Bind one for the claims tests.
 */
async function bindWorkdir(stack: TestStack, conversationId: string): Promise<void> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'kepcup-claims-')));
  dirs.push(dir);
  const workdir = await domain(stack).workdirs.ensureByPath(dir, stack.core.services.paths.home);
  domain(stack).conversations.setWorkdir(conversationId, workdir.id);
}

describe('D123 runtime claims', () => {
  it('claims inside the domain, is idempotent, and shows up on the TaskView', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '认领');
    const conv = await openDirect(core, bot.id);
    await bindWorkdir(stack, conv.id);
    llm.script('mock-main', [step().expect(isTaskRequest('TASK-CLAIM')).hold().replyText('ok')]);
    const identity = await startTask(stack, bot.id, conv.id, 'TASK-CLAIM', ['apps/**']);

    const first = await host(stack).claim(identity, {
      paths: ['./apps/shared/', 'apps/shared/**'],
      reason: '要改公共组件',
    });
    expect(first.paths).toEqual(['apps/shared', 'apps/shared/**']);
    expect(first.reason).toBe('要改公共组件');

    // A second claim merges into the existing set (design §5: re-claiming the
    // same path is idempotent, it must not silently drop the earlier paths).
    const again = await host(stack).claim(identity, {
      paths: ['apps/shared'],
      reason: '再确认一下',
    });
    expect(again.paths).toEqual(['apps/shared', 'apps/shared/**']);

    const view = (await host(stack).view(identity.runId))!;
    expect(view.writeDomains).toEqual(['apps/**']);
    expect(view.claims).toEqual([
      {
        paths: ['apps/shared', 'apps/shared/**'],
        reason: '再确认一下',
        since: expect.any(Number),
      },
    ]);

    // Release one path, then everything.
    expect(await host(stack).release(identity, { paths: ['apps/shared'] })).toEqual([
      'apps/shared',
    ]);
    expect((await host(stack).view(identity.runId))!.claims).toEqual([
      { paths: ['apps/shared/**'], reason: '再确认一下', since: expect.any(Number) },
    ]);
    await host(stack).claim(identity, { paths: ['apps/shared/**'], reason: 'x' });
    expect(await host(stack).release(identity, {})).toEqual(['apps/shared/**']);
    expect((await host(stack).view(identity.runId))!.claims).toEqual([]);
    llm.releaseAll();
  }, 30_000);

  it('refuses paths outside the write domain, absolute paths, and read-only tasks', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '越界');
    const conv = await openDirect(core, bot.id);
    await bindWorkdir(stack, conv.id);
    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-A')).hold().replyText('A'),
      step().expect(isTaskRequest('TASK-R')).hold().replyText('R'),
    ]);
    const scoped = await startTask(stack, bot.id, conv.id, 'TASK-A', ['apps/**']);
    await expect(host(stack).claim(scoped, { paths: ['lib/**'], reason: 'x' })).rejects.toThrow(
      /写域内/,
    );
    await expect(
      host(stack).claim(scoped, { paths: ['/etc/passwd'], reason: 'x' }),
    ).rejects.toThrow(/绝对路径/);
    await expect(
      host(stack).claim(scoped, { paths: ['../outside/**'], reason: 'x' }),
    ).rejects.toThrow(/\.\./);
    expect((await host(stack).view(scoped.runId))!.claims).toEqual([]);

    const readOnly = await startTask(stack, bot.id, conv.id, 'TASK-R', false);
    await expect(host(stack).claim(readOnly, { paths: ['apps/**'], reason: 'x' })).rejects.toThrow(
      /只读任务/,
    );
    llm.releaseAll();
  }, 30_000);

  it('clears the claim when the task settles', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '结算');
    const conv = await openDirect(core, bot.id);
    await bindWorkdir(stack, conv.id);
    llm.script('mock-main', [step().expect(isTaskRequest('TASK-S')).hold().replyText('S')]);
    const identity = await startTask(stack, bot.id, conv.id, 'TASK-S', ['apps/**']);
    await host(stack).claim(identity, { paths: ['apps/shared/**'], reason: 'x' });
    expect((await host(stack).view(identity.runId))!.claims).toHaveLength(1);

    await host(stack).cancel(
      { runId: 'run_turn_1', botId: bot.id, conversationId: conv.id, loopType: 'turn' },
      { taskId: identity.runId, reason: '用户取消' },
    );
    await waitStatus(stack, identity.runId, ['cancelled'], 'task cancelled');
    expect((await host(stack).view(identity.runId))!.claims).toEqual([]);
  }, 30_000);
});
