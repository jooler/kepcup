import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Run } from '@kepcup/shared';
import { botHomePath, resolvePaths, type AppPaths } from '../../src/infra/paths.js';
import { LeaseService } from '../../src/workdir/lease.js';
import { WorkdirRuntime } from '../../src/workdir/service.js';
import type { RunIdentity } from '../../src/agent/types.js';

const botId = 'bot_lease_home';

let base: string;
let paths: AppPaths;
let runtime: WorkdirRuntime;
let runs: Map<string, Run>;

function addTask(runId: string): RunIdentity {
  runs.set(runId, {
    id: runId,
    loopType: 'task',
    status: 'running',
    taskWrites: true,
    taskCwd: null,
  } as unknown as Run);
  return { runId, botId, conversationId: null, loopType: 'task' };
}

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'kepcup-home-lease-'));
  paths = resolvePaths(path.join(base, 'data'));
  runs = new Map();
  runtime = new WorkdirRuntime({
    db: {} as never,
    paths,
    clock: { now: () => Date.now() },
    logger: { info() {}, warn() {}, error() {} } as never,
    workdirs: {} as never,
    conversations: {} as never,
    messages: {} as never,
    runs: {
      get: async (runId: string) => runs.get(runId) ?? null,
      update: async (runId: string, patch: Partial<Run>) => {
        const row = { ...(runs.get(runId) as Run), ...patch } as Run;
        runs.set(runId, row);
        return row;
      },
    } as never,
    bots: {} as never,
    grants: { listEffective: async () => [] } as never,
    leases: new LeaseService(),
    checkpoints: {} as never,
    publish: () => {},
  });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('home lease target (D154 §6.3, key home:{botId})', () => {
  it('maps home paths (and nested paths) to home:{botId} with no workdir, and can re-acquire', async () => {
    const home = botHomePath(paths, botId);
    const task = addTask('run_home_a');
    const target = await runtime.ensureWriteLease(task, home, { pin: true, shared: true });
    expect(target).toEqual({ key: `home:${botId}`, workdir: null });
    // Re-acquiring through a nested path is the same target (joins in flight).
    await expect(
      runtime.ensureWriteLease(task, path.join(home, 'sub', 'file.txt'), {
        pin: true,
        shared: true,
      }),
    ).resolves.toEqual(target);
    await runtime.releaseRun(task.runId);
    // Re-acquire after release.
    await expect(
      runtime.ensureWriteLease(task, home, { pin: true, shared: true }),
    ).resolves.toEqual(target);
    await runtime.releaseRun(task.runId);
  });

  it('shares the home key between built-in tasks and serializes an exclusive holder', async () => {
    const home = botHomePath(paths, botId);
    const a = addTask('run_home_shared_a');
    const b = addTask('run_home_shared_b');
    const exclusive: RunIdentity = {
      runId: 'run_home_exclusive',
      botId,
      conversationId: null,
      loopType: 'host',
    };
    await runtime.ensureWriteLease(a, home, { pin: true, shared: true });
    await expect(runtime.ensureWriteLease(b, home, { pin: true, shared: true })).resolves.toEqual({
      key: `home:${botId}`,
      workdir: null,
    });

    let exclusiveGranted = false;
    const pending = runtime.ensureWriteLease(exclusive, home).then((target) => {
      exclusiveGranted = true;
      return target;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(exclusiveGranted).toBe(false);

    await runtime.releaseRun(a.runId);
    await runtime.releaseRun(b.runId);
    await expect(pending).resolves.toEqual({ key: `home:${botId}`, workdir: null });
    await runtime.releaseRun(exclusive.runId);
  });

  it('holdsLease maps the exact home path to the home key', async () => {
    const home = botHomePath(paths, botId);
    const task = addTask('run_holds_home');
    const other = addTask('run_holds_other');
    await runtime.ensureWriteLease(task, home, { pin: true, shared: true });
    expect(runtime.holdsLease(task, home)).toBe(true);
    expect(runtime.holdsLease(other, home)).toBe(false);
    // A path that is not exactly the home keeps the historical path lookup.
    expect(runtime.holdsLease(task, path.join(home, 'sub'))).toBe(false);
    await runtime.releaseRun(task.runId);
    expect(runtime.holdsLease(task, home)).toBe(false);
  });

  it('keeps different bots’ home keys independent', async () => {
    const a = addTask('run_bot_a');
    const other: RunIdentity = {
      runId: 'run_bot_b',
      botId: 'bot_other',
      conversationId: null,
      loopType: 'task',
    };
    runs.set('run_bot_b', runs.get('run_bot_a')!);
    const targetA = await runtime.ensureWriteLease(a, botHomePath(paths, botId), {
      pin: true,
      shared: true,
    });
    const targetB = await runtime.ensureWriteLease(other, botHomePath(paths, 'bot_other'), {
      pin: true,
      shared: true,
    });
    expect(targetA.key).not.toBe(targetB.key);
    expect(targetA.key).toBe(`home:${botId}`);
    expect(targetB.key).toBe('home:bot_other');
    await runtime.releaseRun(a.runId);
    await runtime.releaseRun(other.runId);
  });
});
