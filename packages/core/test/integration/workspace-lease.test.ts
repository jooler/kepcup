import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  makeBot,
  openDirect,
  waitForEvent,
  type TestStack,
} from '@kepcup/testkit';
import { resolvePaths, workspacePathFor } from '../../src/infra/paths.js';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * D75 W1-C：workspace 写租约（docs/design/30 §5.2）——两个写任务抢同一个
 * workspace，第二个 waiting_lease + lease.waiting，第一个释放后拿到；
 * 只读身份取租约被拒（RUN_READ_ONLY）；workdir 租约键不受影响。
 */

const stacks: TestStack[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

/** A running task run row + its identity (what TaskHost will create). */
async function taskIdentity(
  stack: TestStack,
  botId: string,
  conversationId: string,
  writes: boolean,
): Promise<RunIdentity> {
  const runs = stack.core.services.domain!.runs;
  const run = await runs.create({
    botId,
    conversationId,
    loopType: 'task',
    triggerReason: 'task',
    triggerMessageIds: [],
    taskTitle: writes ? '写任务' : '只读任务',
    taskWrites: writes,
    taskCwd: null,
    originRunId: null,
  });
  await runs.update(run.id, { status: 'running' });
  return { runId: run.id, botId, conversationId, loopType: 'task' };
}

describe('workspace write lease (D75 §5.2; D140-1 shared)', () => {
  it('two shared write tasks on one workspace coexist; an exclusive acquirer still serializes', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);
    const runtime = core.services.workdirRuntime!;
    const runs = core.services.domain!.runs;
    const workspace = workspacePathFor(resolvePaths(core.services.paths.home), bot.id, conv.id);
    const a = await taskIdentity(stack, bot.id, conv.id, true);
    const b = await taskIdentity(stack, bot.id, conv.id, true);

    // A pins the workspace root for the whole task (W1-A contract), shared.
    const held = await runtime.ensureWriteLease(a, workspace, { pin: true, shared: true });
    expect(held).toEqual({ key: `ws:${bot.id}:${conv.id}`, workdir: null });
    // Re-acquiring (any path inside the same workspace) passes straight through.
    await expect(
      runtime.ensureWriteLease(a, path.join(workspace, 'sub', 'f.txt'), {
        pin: true,
        shared: true,
      }),
    ).resolves.toEqual(held);

    // D140-1: B's shared lease is granted at once — both hold the workspace.
    const bTarget = await runtime.ensureWriteLease(b, workspace, { pin: true, shared: true });
    expect(bTarget).toEqual({ key: `ws:${bot.id}:${conv.id}`, workdir: null });
    expect((await runs.get(b.runId))?.status).toBe('running');

    // An exclusive acquirer (host operation / non-task acquire) still waits:
    // shared × exclusive conflicts.
    const host: RunIdentity = {
      runId: 'run_host_ws',
      botId: bot.id,
      conversationId: conv.id,
      loopType: 'host',
    };
    const waiting = waitForEvent<{ runId: string; path: string; holder: { runId: string } }>(
      core,
      'lease.waiting',
      (payload) => payload.runId === host.runId,
    );
    let hostGranted = false;
    const hostAcquire = runtime.ensureWriteLease(host, workspace).then((target) => {
      hostGranted = true;
      return target;
    });
    const event = await waiting;
    expect(event.holder.runId).toBe(a.runId);
    expect(hostGranted).toBe(false);
    // Both shared holders end → the exclusive waiter is promoted.
    await runtime.releaseRun(a.runId);
    await runtime.releaseRun(b.runId);
    await expect(hostAcquire).resolves.toEqual({ key: `ws:${bot.id}:${conv.id}`, workdir: null });
    // No checkpoint for workspaces: releasing records no run_changes.
    expect(await runtime.changesOf(b.runId)).toBeNull();
    await runtime.releaseRun(host.runId);
  }, 60_000);

  it('cancelling a queued exclusive writer leaves the queue without a lease', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '排队');
    const conv = await openDirect(core, bot.id);
    const runtime = core.services.workdirRuntime!;
    const workspace = workspacePathFor(resolvePaths(core.services.paths.home), bot.id, conv.id);
    const a = await taskIdentity(stack, bot.id, conv.id, true);
    const b = await taskIdentity(stack, bot.id, conv.id, true);
    await runtime.ensureWriteLease(a, workspace, { pin: true, shared: true });
    const controller = new AbortController();
    const queued = runtime.ensureWriteLease(b, workspace, { signal: controller.signal });
    controller.abort();
    await expect(queued).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    await runtime.releaseRun(a.runId);
  }, 60_000);

  it('different workspaces (other bot / other conversation) and the workdir do not collide', async () => {
    const stack = await start();
    const { core } = stack;
    const botX = await makeBot(core, '甲');
    const botY = await makeBot(core, '乙');
    const convX = await openDirect(core, botX.id);
    const convY = await openDirect(core, botY.id);
    const runtime = core.services.workdirRuntime!;
    const home = resolvePaths(core.services.paths.home);
    // Bind first: a running task blocks switching workdirs (like a response run).
    const workdirDir = mkdtempSync(path.join(tmpdir(), 'ws-lease-workdir-'));
    dirs.push(workdirDir);
    writeFileSync(path.join(workdirDir, 'README.md'), '# p\n');
    const bound = (await core.rpc.call('workdirs.select', {
      conversationId: convX.id,
      path: workdirDir,
    })) as { workdir: { path: string } };
    const x = await taskIdentity(stack, botX.id, convX.id, true);
    const y = await taskIdentity(stack, botY.id, convY.id, true);
    await runtime.ensureWriteLease(x, workspacePathFor(home, botX.id, convX.id), { pin: true });
    await expect(
      runtime.ensureWriteLease(y, workspacePathFor(home, botY.id, convY.id), { pin: true }),
    ).resolves.toMatchObject({ key: `ws:${botY.id}:${convY.id}` });

    // Another bot's workspace is not a lease target of this identity.
    const z = await taskIdentity(stack, botX.id, convX.id, true);
    await expect(
      runtime.ensureWriteLease(z, workspacePathFor(home, botY.id, convY.id)),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Workdir paths keep their own key (the workdir root, with a checkpoint)
    // while X still holds its workspace: no collision.
    await expect(
      core.rpc.call('workdirs.select', { conversationId: convX.id, path: workdirDir }),
    ).rejects.toMatchObject({ code: 'WORKDIR_SWITCH_BLOCKED' });
    const workdirTarget = await runtime.ensureWriteLease(z, path.join(bound.workdir.path, 'a.txt'));
    expect(workdirTarget.key).toBe(bound.workdir.path);
    expect(workdirTarget.workdir).not.toBeNull();
    await runtime.releaseRun(z.runId);
    await runtime.releaseRun(x.runId);
    await runtime.releaseRun(y.runId);
  }, 60_000);

  it('read-only identities (turn, writes:false task) cannot take a write lease', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '只读');
    const conv = await openDirect(core, bot.id);
    const runtime = core.services.workdirRuntime!;
    const workspace = workspacePathFor(resolvePaths(core.services.paths.home), bot.id, conv.id);
    const readTask = await taskIdentity(stack, bot.id, conv.id, false);
    const turn: RunIdentity = {
      runId: 'run_turn_x',
      botId: bot.id,
      conversationId: conv.id,
      loopType: 'turn',
    };
    await expect(
      runtime.ensureWriteLease(readTask, workspace, { pin: true }),
    ).rejects.toMatchObject({
      code: 'RUN_READ_ONLY',
    });
    await expect(runtime.ensureWriteLease(turn, workspace)).rejects.toMatchObject({
      code: 'RUN_READ_ONLY',
      message: expect.stringContaining('对话轮是只读的'),
    });
  }, 60_000);
});
