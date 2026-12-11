import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { CoreHarness } from '@kepcup/core';
import { createTestStack, makeBot, openDirect, waitFor, type TestStack } from '@kepcup/testkit';
import type { Run } from '@kepcup/shared';
import { botHomePath, resolvePaths } from '../../src/infra/paths.js';
import { ToolGateway } from '../../src/gateway/index.js';
import { TaskClaimRegistry } from '../../src/workdir/claims.js';
import { botHomeLeaseKey } from '../../src/workdir/service.js';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * D154 §6.3 / §12-7: home write concurrency, driven through the real wiring.
 *
 * - Two **built-in** home write tasks share `home:{botId}` (D140-1 shared
 *   lease) and write different files in parallel; the first writer's
 *   auto-claim makes the second writer's same path `WRITE_CLAIMED`.
 * - An **external agent** home task takes the home lease exclusively (the
 *   orchestrator passes `shared: false` when the bot runs an external agent),
 *   so a built-in shared request queues in `waiting_lease` until it is freed;
 *   shared holders coexist once granted.
 *
 * The test wires the production `ToolGateway` (the class `start.ts` builds)
 * to the stack's real services: its `WorkdirRuntime` holds the real
 * `SlotYieldingLeaseService`, the run rows live in the real runs database, and
 * `TaskClaimRegistry` is the production class. No model turn is involved, so
 * this is the narrow integration path the design review asked for.
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

function domain(core: CoreHarness) {
  return core.services.domain!;
}

function homeOf(core: CoreHarness, botId: string): string {
  return botHomePath(resolvePaths(core.services.paths.home), botId);
}

/**
 * The production gateway with this stack's real services. `claims` is the
 * test's `TaskClaimRegistry` (start.ts keeps the instance private; the class
 * and every code path through it are the same).
 */
function gatewayOf(core: CoreHarness, claims: TaskClaimRegistry): ToolGateway {
  const services = core.services;
  const d = domain(core);
  return new ToolGateway({
    paths: services.paths,
    sandbox: services.sandbox,
    audit: d.audit,
    secrets: d.secrets,
    logger: services.logger,
    approvals: d.approvals,
    grants: d.grants,
    allowlist: d.allowlist,
    unattended: d.unattended,
    workdirs: services.workdirRuntime!,
    botHome: services.botHome!,
    claims,
  });
}

interface HomeTask {
  identity: RunIdentity;
  run: Run;
}

/** A running write task whose `task_cwd` is the bot home (real run row). */
async function createHomeTask(
  core: CoreHarness,
  botId: string,
  conversationId: string,
  home: string,
  title: string,
): Promise<HomeTask> {
  const runs = domain(core).runs;
  const created = await runs.create({
    botId,
    conversationId,
    loopType: 'task',
    triggerReason: null,
    triggerMessageIds: [],
    taskTitle: title,
    taskWrites: true,
    taskCwd: home,
  });
  const run = await runs.update(created.id, { status: 'running' });
  return { identity: { runId: run.id, botId, conversationId, loopType: 'task' }, run };
}

async function setup() {
  const stack = await createTestStack();
  stacks.push(stack);
  const { core } = stack;
  const bot = await makeBot(core, '文件夹并发');
  const conversation = await openDirect(core, bot.id);
  const home = core.services.botHome!.ensure(bot.id);
  expect(home).toBe(homeOf(core, bot.id));
  return { stack, core, bot, conversation, home };
}

describe('Bot Home concurrent writes (D154 §6.3 / §12-7)', () => {
  it('two built-in home tasks run in parallel and the same path is WRITE_CLAIMED for the second', async () => {
    const { core, bot, conversation, home } = await setup();
    const claims = new TaskClaimRegistry();
    const gateway = gatewayOf(core, claims);
    const runtime = core.services.workdirRuntime!;
    const taskA = await createHomeTask(core, bot.id, conversation.id, home, '任务 A');
    const taskB = await createHomeTask(core, bot.id, conversation.id, home, '任务 B');

    // D140-1: both built-in write tasks hold the shared home lease at once.
    const leaseA = await runtime.ensureWriteLease(taskA.identity, home, {
      pin: true,
      shared: true,
    });
    const leaseB = await runtime.ensureWriteLease(taskB.identity, home, {
      pin: true,
      shared: true,
    });
    const homeKey = botHomeLeaseKey(bot.id);
    expect(leaseA).toEqual({ key: homeKey, workdir: null });
    expect(leaseB).toEqual({ key: homeKey, workdir: null });

    // Different files: both writes pass and are auto-claimed under the home root.
    const fileA = path.join(home, 'a.txt');
    const fileB = path.join(home, 'b.txt');
    expect(await gateway.checkPath(taskA.identity, fileA, 'write')).toMatchObject({
      kind: 'allowed',
      resolvedPath: fileA,
    });
    writeFileSync(fileA, 'a');
    await gateway.noteFileWritten(taskA.identity, fileA);

    expect(await gateway.checkPath(taskB.identity, fileB, 'write')).toMatchObject({
      kind: 'allowed',
      resolvedPath: fileB,
    });
    writeFileSync(fileB, 'b');
    await gateway.noteFileWritten(taskB.identity, fileB);

    expect(readFileSync(fileA, 'utf8')).toBe('a');
    expect(readFileSync(fileB, 'utf8')).toBe('b');
    expect(claims.entryOf(taskA.run.id)?.paths).toEqual(['a.txt']);
    expect(claims.entryOf(taskB.run.id)?.paths).toEqual(['b.txt']);

    // Same path: first writer wins; its own rewrite stays allowed.
    const shared = path.join(home, 'same.txt');
    expect(await gateway.checkPath(taskA.identity, shared, 'write')).toMatchObject({
      kind: 'allowed',
    });
    writeFileSync(shared, 'first');
    await gateway.noteFileWritten(taskA.identity, shared);
    expect(claims.entryOf(taskA.run.id)?.paths).toEqual(['a.txt', 'same.txt']);
    expect(await gateway.checkPath(taskA.identity, shared, 'write')).toMatchObject({
      kind: 'allowed',
    });

    // The second task sees a peer claim: claimed:true at the gate and
    // WRITE_CLAIMED from both front doors tools use.
    const denied = await gateway.checkPath(taskB.identity, shared, 'write');
    expect(denied).toMatchObject({ kind: 'forbidden', claimed: true });
    if (denied.kind === 'forbidden') {
      expect(denied.reason).toContain(taskA.run.id);
      expect(denied.reason).toContain('任务 A');
    }
    await expect(gateway.assertWritableArtifact(taskB.identity, shared)).rejects.toMatchObject({
      code: 'WRITE_CLAIMED',
    });
    await expect(gateway.resolveArtifactTarget(taskB.identity, shared)).rejects.toMatchObject({
      code: 'WRITE_CLAIMED',
    });

    await runtime.releaseRun(taskA.identity.runId);
    await runtime.releaseRun(taskB.identity.runId);
  }, 30_000);

  it('an external agent home task holds home:{botId} exclusively; shared requests queue until release', async () => {
    const { core, bot, conversation, home } = await setup();
    const runtime = core.services.workdirRuntime!;
    const homeKey = botHomeLeaseKey(bot.id);
    // The orchestrator passes shared:false for a task whose bot runs an
    // external agent (D154 §6.3); this run acquires exactly that shape.
    const external = await createHomeTask(core, bot.id, conversation.id, home, '外部智能体任务');
    const builtin = await createHomeTask(core, bot.id, conversation.id, home, '内置 home 任务');

    const exclusive = await runtime.ensureWriteLease(external.identity, home, { pin: true });
    expect(exclusive).toEqual({ key: homeKey, workdir: null });

    let waitingPath: string | null = null;
    let holderRunId: string | null = null;
    const off = core.onEvent('lease.waiting', (payload) => {
      waitingPath = payload.path;
      holderRunId = payload.holder.runId;
    });

    let builtinGranted = false;
    const pending = runtime
      .ensureWriteLease(builtin.identity, home, { pin: true, shared: true })
      .then((target) => {
        builtinGranted = true;
        return target;
      });

    // The shared request is parked behind the exclusive holder: waiting_lease
    // on the real run row and a lease.waiting event naming home:{botId}.
    await waitFor(
      async () => {
        const run = await domain(core).runs.get(builtin.run.id);
        return run?.status === 'waiting_lease' ? run : null;
      },
      { label: 'built-in task waiting_lease', timeoutMs: 5_000 },
    );
    await waitFor(() => (waitingPath === homeKey ? true : null), {
      label: 'lease.waiting event',
      timeoutMs: 5_000,
    });
    expect(builtinGranted).toBe(false);
    expect(holderRunId).toBe(external.run.id);

    // Freeing the exclusive holder promotes the queued shared request.
    await runtime.releaseRun(external.identity.runId);
    await expect(pending).resolves.toEqual({ key: homeKey, workdir: null });
    expect(builtinGranted).toBe(true);
    const running = await domain(core).runs.get(builtin.run.id);
    expect(running?.status).toBe('running');

    // Shared × shared: a third built-in task joins the home immediately.
    const second = await createHomeTask(core, bot.id, conversation.id, home, '内置 home 任务二');
    await expect(
      runtime.ensureWriteLease(second.identity, home, { pin: true, shared: true }),
    ).resolves.toEqual({ key: homeKey, workdir: null });

    off();
    await runtime.releaseRun(builtin.identity.runId);
    await runtime.releaseRun(second.identity.runId);
  }, 30_000);
});

describe('Bot Home claim scope', () => {
  it('claims stay inside the home root and never leak to another bot', async () => {
    const { core, bot, conversation, home } = await setup();
    const claims = new TaskClaimRegistry();
    const gateway = gatewayOf(core, claims);
    const task = await createHomeTask(core, bot.id, conversation.id, home, '范围内');
    const other = await makeBot(core, '另一个');
    const otherConversation = await openDirect(core, other.id);
    const otherHome = core.services.botHome!.ensure(other.id);
    const otherTask = await createHomeTask(
      core,
      other.id,
      otherConversation.id,
      otherHome,
      '另一个任务',
    );

    const file = path.join(home, 'nested', 'owned.txt');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'owned');
    await gateway.noteFileWritten(task.identity, file);
    // Claim paths are stored relative to the task cwd (the home root).
    expect(claims.entryOf(task.run.id)?.paths).toEqual(['nested/owned.txt']);
    expect(await gateway.checkPath(task.identity, file, 'write')).toMatchObject({
      kind: 'allowed',
    });

    // The other bot's home is a different claim root and a different identity:
    // its write is not refused by this bot's claim.
    expect(await gateway.checkPath(otherTask.identity, path.join(otherHome, 'x.txt'), 'write'))
      .toMatchObject({ kind: 'allowed' });
  }, 30_000);
});
