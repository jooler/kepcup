import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isTaskRequest, step, viaTask, waitForMessage } from '@kepcup/testkit';
import {
  createTestStack,
  listMessages,
  makeBot,
  openDirect,
  sendBatch,
  waitFor,
  waitForEvent,
  waitForRun,
  type MockChatRequest,
  type MockLlmStep,
  type TestStack,
} from '@kepcup/testkit';
import type { Run } from '@kepcup/shared';
import type { RunIdentity } from '../../src/agent/types.js';
import type { SandboxPolicy } from '../../src/sandbox/types.js';

import { rawMain } from '../support/raw-db.js';

const stacks: TestStack[] = [];
const workdirDirs: string[] = [];
const stoppers: Array<() => void> = [];

afterEach(async () => {
  for (const stop of stoppers.splice(0)) stop();
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
  for (const dir of workdirDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(env: NodeJS.ProcessEnv = {}): Promise<TestStack> {
  const stack = await createTestStack({ env });
  stacks.push(stack);
  return stack;
}

/** A realistic workdir directory: own `.git` repo, sources, an ignored dir. */
function makeWorkdir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'p04-proj-'));
  workdirDirs.push(dir);
  mkdirGit(dir);
  writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  return dir;
}

function mkdirGit(dir: string): void {
  execFileSync('git', ['init', '-q', dir]);
}

function hashDir(dir: string): string {
  const hash = createHash('sha256');
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = path.join(d, entry.name);
      hash.update(path.relative(dir, full));
      if (entry.isDirectory()) walk(full);
      else hash.update(readFileSync(full));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

async function bindWorkdir(
  core: TestStack['core'],
  conversationId: string,
  dir: string,
): Promise<{ id: string; path: string; status: string }> {
  const result = (await core.rpc.call('workdirs.select', {
    conversationId,
    path: dir,
  })) as { workdir: { id: string; path: string; status: string } };
  return result.workdir;
}

async function listRuns(core: TestStack['core'], conversationId: string): Promise<Run[]> {
  const result = (await core.rpc.call('runs.list', { conversationId, limit: 50 })) as {
    runs: Run[];
  };
  return result.runs;
}

async function stepsOf(core: TestStack['core'], runId: string) {
  const result = (await core.rpc.call('runs.steps', { runId })) as {
    steps: Array<{ type: string; payload: Record<string, unknown> }>;
  };
  return result.steps;
}

function toolResult(
  steps: Array<{ type: string; payload: Record<string, unknown> }>,
  toolName: string,
): { payload: Record<string, unknown>; content: string; ok: boolean } | null {
  const entry = steps.find((s) => s.type === 'tool_result' && s.payload['toolName'] === toolName);
  if (entry === undefined) return null;
  return {
    payload: entry.payload,
    ok: entry.payload['ok'] === true,
    content: String(entry.payload['content'] ?? ''),
  };
}

/**
 * D75 W2: edits, writes and git remote operations are a write task's work (a
 * turn is read-only); the waking turn relays the task's result as `relay`.
 */
function inWriteTask(taskSteps: ReturnType<typeof step>[], relay: string) {
  return viaTask({ taskSteps, relay });
}

async function waitRelay(core: TestStack['core'], conversationId: string, relay: string) {
  await waitForMessage(
    core,
    conversationId,
    (m) => 'text' in m.content && m.content.text === relay,
    {
      timeoutMs: 120_000,
    },
  );
}

async function runChangesRow(core: TestStack['core'], runId: string) {
  const result = (await core.rpc.call('workdirs.diff', { runId })) as {
    change: { files: Array<{ path: string; change: string }>; revertedAt: number | null } | null;
    diffText: string;
  };
  return result;
}

/** `path:change` of a run's recorded workdir changes, sorted (null = no record). */
async function changedFiles(core: TestStack['core'], runId: string): Promise<string[] | null> {
  const { change } = await runChangesRow(core, runId);
  return change === null ? null : change.files.map((f) => `${f.path}:${f.change}`).sort();
}

const ACTIVE_STATUSES: ReadonlyArray<Run['status']> = [
  'queued',
  'running',
  'waiting_approval',
  'waiting_lease',
];

async function taskRuns(core: TestStack['core'], conversationId: string): Promise<Run[]> {
  return (await listRuns(core, conversationId)).filter((r) => r.loopType === 'task');
}

async function runOf(core: TestStack['core'], runId: string): Promise<Run> {
  return await core.services.domain!.runs.getOrThrow(runId);
}

function taskIdentity(task: Run): RunIdentity {
  return {
    runId: task.id,
    botId: task.botId,
    conversationId: task.conversationId,
    loopType: 'task',
  };
}

/** The task summaries a turn of (bot, conversation) sees in its <tasks> section. */
async function taskViews(core: TestStack['core'], botId: string, conversationId: string) {
  return await core.services.orchestrator!.tasks.list({
    runId: 'run_probe',
    botId,
    conversationId,
    loopType: 'turn',
  });
}

/** Waits until neither a turn nor a task of the conversation is active. */
async function waitIdle(core: TestStack['core'], conversationId: string): Promise<void> {
  await waitFor(
    async () =>
      (await listRuns(core, conversationId)).some(
        (r) =>
          (r.loopType === 'turn' || r.loopType === 'task') && ACTIVE_STATUSES.includes(r.status),
      )
        ? null
        : true,
    { label: 'conversation idle', timeoutMs: 60_000 },
  );
}

function systemText(req: MockChatRequest): string {
  const first = req.body.messages?.[0];
  return typeof first?.content === 'string' ? first.content : '';
}

/** Restricts steps to the requests of one bot (turns and tasks share mock-main). */
function forBot(name: string, steps: MockLlmStep[]): MockLlmStep[] {
  return steps.map((s) => s.expect((req) => systemText(req).includes(`名字：${name}`)));
}

function toolNames(req: MockChatRequest): string[] {
  return (req.body.tools ?? []).map((tool) => {
    const t = tool as { name?: string; function?: { name?: string } };
    return t.function?.name ?? t.name ?? '';
  });
}

/**
 * Approves every pending `command` card of the conversation. Without a usable
 * OS sandbox (the test container) commands run in confirm mode: a write
 * task's command needs a card, then runs unsandboxed; with the sandbox no card
 * is raised and this is a no-op — the assertions hold either way.
 */
function autoApproveCommands(core: TestStack['core'], conversationId: string): void {
  let stopped = false;
  stoppers.push(() => {
    stopped = true;
  });
  void (async () => {
    while (!stopped) {
      try {
        const list = (await core.rpc.call('approvals.list', { conversationId })) as {
          approvals: Array<{ id: string; kind: string; status: string }>;
        };
        for (const approval of list.approvals) {
          if (stopped) break;
          if (approval.kind === 'command' && approval.status === 'pending') {
            await core.rpc.call('approvals.decide', { id: approval.id, approve: true });
          }
        }
      } catch {
        // The stack is shutting down.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
}

interface RecordedExec {
  command: string;
  cwd: string;
  policy: SandboxPolicy;
}

/**
 * Replaces the OS sandbox with a recorder that reports itself available and
 * captures the per-command policy the gateway builds (mounts, network) without
 * running anything: the gateway's half of the sandbox contract is verifiable
 * where bwrap / socat are missing.
 */
function recordingSandbox(core: TestStack['core']): RecordedExec[] {
  const backend = core.services.sandbox;
  const recorded: RecordedExec[] = [];
  backend.probe = () => Promise.resolve({ backend: backend.kind, available: true });
  backend.exec = (req) => {
    recorded.push({ command: req.command, cwd: req.cwd, policy: req.policy });
    return Promise.resolve({
      exitCode: 0,
      stdout: 'recorded',
      stderr: '',
      timedOut: false,
      violations: [],
    });
  };
  return recorded;
}

describe('workdirs (P04)', () => {
  // D140-1 修订 D75 §5 / DEV-015：写任务默认并行——两个对话的写任务在同
  // workdir 上共享租约同时执行，互斥由文件级自动认领承担（各自写各自的
  // 文件互不阻塞）；不再有任务层的「等写域」排队，也没有租约等待。
  it('runs write tasks of two conversations on one workdir in parallel (D140-1)', async () => {
    const { core, llm } = await start();
    const botA = await makeBot(core, '先行');
    const botB = await makeBot(core, '并行');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);
    const workdir = await bindWorkdir(core, convA.id, makeWorkdir());
    await bindWorkdir(core, convB.id, workdir.path);
    const runtime = core.services.workdirRuntime!;

    const aHeld = step().hold().replyText('A 完成');
    const bHeld = step().hold().replyText('B 完成');
    llm.script('mock-main', [
      ...forBot(
        '先行',
        inWriteTask(
          [step().replyToolCall('write', { path: 'a.txt', content: 'A-wrote' }), aHeld],
          'RELAY-A',
        ),
      ),
      ...forBot(
        '并行',
        inWriteTask(
          [step().replyToolCall('write', { path: 'b.txt', content: 'B-wrote' }), bHeld],
          'RELAY-B',
        ),
      ),
    ]);
    const leaseWaits: unknown[] = [];
    stoppers.push(core.onEvent('lease.waiting', (payload) => leaseWaits.push(payload)));

    await sendBatch(core, convA.id, ['A 先来']);
    await waitFor(() => (aHeld.consumed ? true : null), {
      label: 'A task wrote and is held',
      timeoutMs: 60_000,
    });
    expect(readFileSync(path.join(workdir.path, 'a.txt'), 'utf8')).toBe('A-wrote');
    const aTask = (await taskRuns(core, convA.id))[0]!;
    expect(runtime.holdsLease(taskIdentity(aTask), workdir.path)).toBe(true);

    // B starts at once (shared lease) and writes its own file while A is held.
    await sendBatch(core, convB.id, ['B 也来']);
    await waitFor(() => (bHeld.consumed ? true : null), {
      label: 'B task wrote and is held',
      timeoutMs: 60_000,
    });
    const bTask = (await taskRuns(core, convB.id))[0]!;
    expect(runtime.holdsLease(taskIdentity(bTask), workdir.path)).toBe(true);
    expect(readFileSync(path.join(workdir.path, 'b.txt'), 'utf8')).toBe('B-wrote');
    expect((await runOf(core, bTask.id)).status).toBe('running');
    expect(leaseWaits).toEqual([]);

    aHeld.release();
    bHeld.release();
    await waitRelay(core, convA.id, 'RELAY-A');
    await waitRelay(core, convB.id, 'RELAY-B');
    expect(toolResult(await stepsOf(core, bTask.id), 'write')?.ok).toBe(true);
    expect(leaseWaits).toEqual([]);
    // D140-1: each task's shadow window recorded its own file.
    expect(await changedFiles(core, aTask.id)).toEqual(['a.txt:added']);
    expect(await changedFiles(core, bTask.id)).toEqual(['b.txt:added']);
    expect(existsSync(path.join(workdir.path, 'a.txt'))).toBe(true);
    expect(existsSync(path.join(workdir.path, 'b.txt'))).toBe(true);
  }, 180_000);

  // D75 §2.1 / §5.1: turns and read-only tasks cannot write the workdir at all
  // (RUN_READ_ONLY, they take no lease); the old case had a reply run without
  // the lease see a read-only mount until it called acquire_workdir_write.
  it('refuses workdir writes in turns and read-only tasks, file tools and commands alike (RUN_READ_ONLY)', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小租');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(core, conv.id, makeWorkdir());

    llm.script(
      'mock-main',
      viaTask({
        writes: false,
        title: '只读检查',
        taskSteps: [
          step().replyToolCall('write', { path: 'ro-file.txt', content: 'x' }),
          step().replyToolCall('acquire_workdir_write', { reason: '想写' }),
          step().replyToolCall('bash', { command: 'touch ro-bash.txt' }),
          step().replyText('只读做不了'),
        ],
        relay: 'RELAY-RO',
      }),
    );
    await sendBatch(core, conv.id, ['建两个文件']);
    await waitRelay(core, conv.id, 'RELAY-RO');
    const task = (await taskRuns(core, conv.id))[0]!;
    expect(task.taskWrites).toBe(false);
    const steps = await stepsOf(core, task.id);

    const write = toolResult(steps, 'write');
    expect(write?.ok).toBe(false);
    expect(write?.payload['errorCode']).toBe('RUN_READ_ONLY');
    const acquire = toolResult(steps, 'acquire_workdir_write');
    expect(acquire?.ok).toBe(false);
    expect(acquire?.payload['errorCode']).toBe('RUN_READ_ONLY');
    expect(acquire?.content).toContain('只读任务');
    // The command wrote nothing: a read-only mount with the sandbox; refused
    // outright (RUN_READ_ONLY) in confirm mode — never a command card.
    expect(toolResult(steps, 'bash')).not.toBeNull();
    expect(existsSync(path.join(workdir.path, 'ro-file.txt'))).toBe(false);
    expect(existsSync(path.join(workdir.path, 'ro-bash.txt'))).toBe(false);
    const approvals = (await core.rpc.call('approvals.list', { conversationId: conv.id })) as {
      approvals: Array<{ kind: string }>;
    };
    expect(approvals.approvals.filter((a) => a.kind === 'command')).toEqual([]);
    expect(await changedFiles(core, task.id)).toBeNull();

    // A turn is not offered a write path. Its bash is gate-limited to read-only
    // commands (`readOnlyBash`) — the gate itself is pinned in
    // read-only-bash-gate.test.ts.
    const turnRequests = llm.requestsFor('mock-main').filter((req) => !isTaskRequest(req));
    expect(turnRequests.length).toBeGreaterThan(0);
    for (const req of turnRequests) {
      expect(
        toolNames(req).filter((name) => /^(write|edit|acquire_workdir_write)$/.test(name)),
      ).toEqual([]);
      expect(toolNames(req)).toContain('bash');
    }
  }, 120_000);

  it.skipIf(process.platform === 'win32')(
    'a write task holds the workdir lease from its start: file tools, acquire_workdir_write and commands write',
    async () => {
      const { core, llm } = await start();
      const bot = await makeBot(core, '小写');
      const conv = await openDirect(core, bot.id);
      const workdir = await bindWorkdir(core, conv.id, makeWorkdir());
      const runtime = core.services.workdirRuntime!;
      autoApproveCommands(core, conv.id);

      const first = step().hold().replyToolCall('write', { path: 'with-lease.txt', content: 'x' });
      llm.script(
        'mock-main',
        inWriteTask(
          [
            first,
            step().replyToolCall('acquire_workdir_write', { reason: '需要安装依赖' }),
            step().replyToolCall('bash', { command: 'touch with-lease-bash.txt' }),
            step().replyText('好了'),
          ],
          'RELAY-RW',
        ),
      );
      await sendBatch(core, conv.id, ['建两个文件']);
      await waitFor(() => (first.consumed ? true : null), {
        label: 'first task request',
        timeoutMs: 60_000,
      });
      const task = (await taskRuns(core, conv.id))[0]!;
      // Pinned before the first model request, without any tool call.
      expect(runtime.holdsLease(taskIdentity(task), workdir.path)).toBe(true);
      first.release();
      await waitRelay(core, conv.id, 'RELAY-RW');

      const steps = await stepsOf(core, task.id);
      expect(toolResult(steps, 'write')?.ok).toBe(true);
      // Already held: acquire_workdir_write passes straight through.
      expect(toolResult(steps, 'acquire_workdir_write')?.ok).toBe(true);
      expect(toolResult(steps, 'bash')?.ok).toBe(true);
      expect(existsSync(path.join(workdir.path, 'with-lease.txt'))).toBe(true);
      expect(existsSync(path.join(workdir.path, 'with-lease-bash.txt'))).toBe(true);
      expect(llm.requestBodiesContain('acquire_workdir_write')).toBe(true);
      // The lease ends with the task; disk writes stay (D140-1: the task's
      // shadow window recorded them — the file tool by attribution, the command
      // write by the span diff).
      expect(runtime.holdsLease(taskIdentity(task), workdir.path)).toBe(false);
      expect(await changedFiles(core, task.id)).toEqual([
        'with-lease-bash.txt:added',
        'with-lease.txt:added',
      ]);
    },
    120_000,
  );

  it('commands get a read-only workdir mount in read-only tasks and a writable one in write tasks (gateway policy)', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小策');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(core, conv.id, makeWorkdir());
    const recorded = recordingSandbox(core);

    llm.script(
      'mock-main',
      viaTask({
        writes: false,
        taskSteps: [
          step().replyToolCall('bash', { command: 'echo ro-policy' }),
          step().replyText('看完了'),
        ],
        relay: 'RELAY-POLICY-RO',
      }),
    );
    await sendBatch(core, conv.id, ['看看']);
    await waitRelay(core, conv.id, 'RELAY-POLICY-RO');
    llm.script(
      'mock-main',
      inWriteTask(
        [step().replyToolCall('bash', { command: 'echo rw-policy' }), step().replyText('改完了')],
        'RELAY-POLICY-RW',
      ),
    );
    await sendBatch(core, conv.id, ['改改']);
    await waitRelay(core, conv.id, 'RELAY-POLICY-RW');

    const ro = recorded.find((r) => r.command === 'echo ro-policy');
    const rw = recorded.find((r) => r.command === 'echo rw-policy');
    expect(ro?.cwd).toBe(workdir.path);
    expect(ro?.policy.readOnly).toContain(workdir.path);
    expect(ro?.policy.readWrite).not.toContain(workdir.path);
    expect(rw?.cwd).toBe(workdir.path);
    expect(rw?.policy.readWrite).toContain(workdir.path);
    expect(rw?.policy.readOnly).not.toContain(workdir.path);
  }, 120_000);

  it('returns STALE_FILE when the file changed externally after the bot read it', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小陈');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(core, conv.id, makeWorkdir());
    writeFileSync(path.join(workdir.path, 'notes.txt'), 'version-1\n');

    // One run: read -> (held) -> edit. The user edits the file in their own
    // editor while the model composes its next step.
    const heldEdit = step()
      .hold()
      .replyToolCall('edit', {
        path: 'notes.txt',
        edits: [{ oldText: 'version-1', newText: 'version-3' }],
      });
    llm.script(
      'mock-main',
      inWriteTask(
        [
          step().replyToolCall('read', { path: 'notes.txt' }),
          heldEdit,
          step().replyText('改不了就算了'),
        ],
        'RELAY-STALE',
      ),
    );
    await sendBatch(core, conv.id, ['看看笔记然后改一下']);
    await waitFor(async () => (heldEdit.consumed ? true : null), {
      label: 'edit request held',
      timeoutMs: 30_000,
    });
    writeFileSync(path.join(workdir.path, 'notes.txt'), 'version-2-user-edit\n');
    heldEdit.release();
    const staleRun = await waitForRun(core, conv.id, 'completed', {
      timeoutMs: 120_000,
      loopType: 'task',
    });

    const steps = await stepsOf(core, staleRun.id);
    const editResult = toolResult(steps, 'edit');
    expect(editResult?.ok).toBe(false);
    expect(editResult?.content).toContain('STALE_FILE');
    // The user's edit survived.
    expect(readFileSync(path.join(workdir.path, 'notes.txt'), 'utf8')).toBe(
      'version-2-user-edit\n',
    );
  }, 240_000);

  it('keeps .env unreadable until the protection rules change', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小保');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(core, conv.id, makeWorkdir());
    writeFileSync(path.join(workdir.path, '.env'), 'SECRET_TOKEN=abc123\n');

    llm.script('mock-main', [
      step().replyToolCall('read', { path: '.env' }),
      step().replyText('读不了'),
    ]);
    await sendBatch(core, conv.id, ['读 .env']);
    await waitForRun(core, conv.id, 'completed', { timeoutMs: 120_000 });
    // The secret never reached the model.
    expect(llm.requestBodiesContain('abc123')).toBe(false);
    const runs = await listRuns(core, conv.id);
    const firstRead = toolResult(
      await stepsOf(core, runs.find((r) => r.botId === bot.id && r.loopType === 'turn')!.id),
      'read',
    );
    expect(firstRead?.ok).toBe(false);
    expect(firstRead?.content).toContain('PATH_OUT_OF_SCOPE');

    // Loosening the rules makes the file readable.
    const listed = (await core.rpc.call('workdirs.list')) as { workdirs: Array<{ id: string }> };
    await core.rpc.call('workdirs.update', {
      id: listed.workdirs[0]!.id,
      protectRules: { denyRead: [], denyWrite: [] },
    });
    llm.script('mock-main', [
      step().replyToolCall('read', { path: '.env' }),
      step().replyText('读到了'),
    ]);
    const flushed = (await core.rpc.call('messages.send', {
      conversationId: conv.id,
      text: '再读一次',
    })) as { message: Message; runId: string | null };
    await waitFor(
      async () => {
        const run = (await listRuns(core, conv.id)).find((r) => r.id === flushed.runId);
        return run !== undefined && run.status === 'completed' ? run : null;
      },
      { label: 'second read run', timeoutMs: 120_000 },
    );
    const steps = await stepsOf(core, flushed.runId!);
    expect(llm.requestBodiesContain('abc123')).toBe(true);
    const secondRead = toolResult(steps, 'read');
    expect(secondRead?.ok).toBe(true);
  }, 240_000);

  // D140-1: the per-task shadow window records run_changes again (file detail
  // on the task page); the chat-side change card and whole-run revert stay
  // retired — no card in the conversation.
  it('a write task keeps disk changes; run_changes is recorded, no chat card', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小改');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(core, conv.id, makeWorkdir());
    writeFileSync(path.join(workdir.path, 'existing.txt'), 'original\n');

    llm.script(
      'mock-main',
      inWriteTask(
        [
          step().replyToolCall('write', { path: 'created.txt', content: 'brand-new-content\n' }),
          step().replyToolCall('write', { path: 'existing.txt', content: 'modified-content\n' }),
          step().replyText('改完了'),
        ],
        'RELAY-CHANGE-1',
      ),
    );
    await sendBatch(core, conv.id, ['改项目']);
    await waitRelay(core, conv.id, 'RELAY-CHANGE-1');
    const task = (await taskRuns(core, conv.id))[0]!;
    expect(task.status).toBe('completed');

    const messages = await listMessages(core, conv.id);
    const card = messages.find(
      (m) => m.kind === 'card' && 'cardType' in m.content && m.content.cardType === 'run_changes',
    );
    expect(card).toBeUndefined();
    expect(await changedFiles(core, task.id)).toEqual([
      'created.txt:added',
      'existing.txt:modified',
    ]);
    expect(existsSync(path.join(workdir.path, 'created.txt'))).toBe(true);
    expect(readFileSync(path.join(workdir.path, 'existing.txt'), 'utf8')).toBe(
      'modified-content\n',
    );
  }, 180_000);

  it.skipIf(process.platform === 'win32')(
    'command-made workdir writes land in run_changes via the span diff (D140-1)',
    async () => {
      const { core, llm } = await start();
      const bot = await makeBot(core, '小令');
      const conv = await openDirect(core, bot.id);
      const workdir = await bindWorkdir(core, conv.id, makeWorkdir());
      writeFileSync(path.join(workdir.path, 'existing.txt'), 'original\n');
      autoApproveCommands(core, conv.id);

      llm.script(
        'mock-main',
        inWriteTask(
          [
            step().replyToolCall('bash', {
              command:
                'echo brand-new-content > created.txt && echo modified-content > existing.txt',
            }),
            step().replyText('改完了'),
          ],
          'RELAY-CMD',
        ),
      );
      await sendBatch(core, conv.id, ['用命令改项目']);
      await waitRelay(core, conv.id, 'RELAY-CMD');
      const task = (await taskRuns(core, conv.id))[0]!;
      expect(toolResult(await stepsOf(core, task.id), 'bash')?.ok).toBe(true);

      // No parallel writer was open: the span-diff files are attributed to the
      // task without an interleaved flag.
      expect(await changedFiles(core, task.id)).toEqual([
        'created.txt:added',
        'existing.txt:modified',
      ]);
      expect(existsSync(path.join(workdir.path, 'created.txt'))).toBe(true);
      expect(readFileSync(path.join(workdir.path, 'existing.txt'), 'utf8')).toContain(
        'modified-content',
      );
    },
    120_000,
  );

  it('a write task never touches the workdir own .git', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小影');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(core, conv.id, makeWorkdir());
    const before = hashDir(path.join(workdir.path, '.git'));

    llm.script(
      'mock-main',
      inWriteTask(
        [
          step().replyToolCall('write', { path: 'shadow.txt', content: 'checkpointed' }),
          step().replyText('写好了'),
        ],
        'RELAY-SHADOW',
      ),
    );
    await sendBatch(core, conv.id, ['写文件']);
    await waitForRun(core, conv.id, 'completed', { timeoutMs: 120_000, loopType: 'task' });
    await waitRelay(core, conv.id, 'RELAY-SHADOW');

    expect(hashDir(path.join(workdir.path, '.git'))).toBe(before);
    expect(readdirSync(workdir.path).sort()).toEqual(
      ['.git', '.gitignore', 'README.md', 'shadow.txt'].sort(),
    );
  }, 240_000);

  it('runs approved git remote operations outside the sandbox and skips denied ones', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小吉');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(core, conv.id, makeWorkdir());

    // Approve `git init` and `git remote add`.
    llm.script(
      'mock-main',
      inWriteTask(
        [
          step().replyToolCall('git_remote', { operation: 'init', args: [], reason: '初始化仓库' }),
          step().replyToolCall('git_remote', {
            operation: 'remote_add',
            args: ['origin', 'https://example.com/demo.git'],
            reason: '配置远程',
          }),
          step().replyText('配好了'),
        ],
        'RELAY-GIT',
      ),
    );
    await sendBatch(core, conv.id, ['配置 git']);
    for (let i = 0; i < 2; i++) {
      const pending = await waitFor(
        async () => {
          const list = (await core.rpc.call('approvals.list', { conversationId: conv.id })) as {
            approvals: Array<{ id: string; kind: string; status: string }>;
          };
          return (
            list.approvals.find((a) => a.kind === 'git_remote' && a.status === 'pending') ?? null
          );
        },
        { label: 'git_remote approval', timeoutMs: 30_000 },
      );
      await core.rpc.call('approvals.decide', { id: pending!.id, approve: true });
    }
    await waitForRun(core, conv.id, 'completed', { timeoutMs: 120_000, loopType: 'task' });
    await waitRelay(core, conv.id, 'RELAY-GIT');

    const approvals = (await core.rpc.call('approvals.list', { conversationId: conv.id })) as {
      approvals: Array<{ kind: string; status: string; payload: Record<string, unknown> }>;
    };
    const gitApprovals = approvals.approvals.filter((a) => a.kind === 'git_remote');
    expect(gitApprovals.length).toBe(2);
    expect(gitApprovals.every((a) => a.status === 'approved')).toBe(true);
    expect(gitApprovals.map((a) => String(a.payload['operation'])).sort()).toEqual([
      'init',
      'remote_add',
    ]);
    expect(existsSync(path.join(workdir.path, '.git', 'config'))).toBe(true);
    const config = readFileSync(path.join(workdir.path, '.git', 'config'), 'utf8');
    expect(config).toContain('example.com/demo.git');

    // Deny the push: the tool reports APPROVAL_DENIED, nothing executes.
    llm.script(
      'mock-main',
      inWriteTask(
        [
          step().replyToolCall('git_remote', {
            operation: 'push',
            args: ['origin', 'main'],
            reason: '推送',
          }),
          step().replyText('不推了'),
        ],
        'RELAY-PUSH',
      ),
    );
    const firstTaskIds = new Set(
      (await listRuns(core, conv.id)).filter((r) => r.loopType === 'task').map((r) => r.id),
    );
    await core.rpc.call('messages.send', { conversationId: conv.id, text: '推一下' });
    const pushApproval = await waitFor(
      async () => {
        const list = (await core.rpc.call('approvals.list', { conversationId: conv.id })) as {
          approvals: Array<{
            id: string;
            kind: string;
            status: string;
            payload: Record<string, unknown>;
          }>;
        };
        return (
          list.approvals.find(
            (a) =>
              a.kind === 'git_remote' &&
              a.status === 'pending' &&
              String(a.payload['operation']) === 'push',
          ) ?? null
        );
      },
      { label: 'push approval', timeoutMs: 30_000 },
    );
    await core.rpc.call('approvals.decide', { id: pushApproval!.id, approve: false });
    const pushTask = await waitFor(
      async () =>
        (await listRuns(core, conv.id)).find(
          (r) => r.loopType === 'task' && !firstTaskIds.has(r.id) && r.status === 'completed',
        ) ?? null,
      { label: 'push task', timeoutMs: 120_000 },
    );
    const steps = await stepsOf(core, pushTask.id);
    const pushResult = toolResult(steps, 'git_remote');
    expect(pushResult?.ok).toBe(false);
    expect(pushResult?.content).toContain('拒绝');
    const denied = (await core.rpc.call('approvals.list', { conversationId: conv.id })) as {
      approvals: Array<{ kind: string; status: string; payload: Record<string, unknown> }>;
    };
    const push = denied.approvals.find(
      (a) => a.kind === 'git_remote' && String(a.payload['operation']) === 'push',
    );
    expect(push?.status).toBe('denied');
  }, 240_000);

  // Commands run in tasks now (a turn has no bash). The gateway's half — the
  // network policy it hands the sandbox — is checked with a recording backend;
  // real reachability needs the OS sandbox (next case).
  it('gives task commands localhost access in workdir conversations only (gateway policy)', async () => {
    const { core, llm } = await start();
    const botA = await makeBot(core, '小服');
    const botB = await makeBot(core, '小离');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);
    const workdir = await bindWorkdir(core, convA.id, makeWorkdir());
    await core.rpc.call('workdirs.update', { id: workdir.id, allowedPorts: [[3000, 3999]] });
    const recorded = recordingSandbox(core);

    llm.script('mock-main', [
      ...forBot(
        '小服',
        viaTask({
          writes: false,
          taskSteps: [
            step().replyToolCall('bash', { command: 'echo bound-net' }),
            step().replyText('起了个服务'),
          ],
          relay: 'RELAY-NET-A',
        }),
      ),
      ...forBot(
        '小离',
        viaTask({
          writes: false,
          taskSteps: [
            step().replyToolCall('bash', { command: 'echo unbound-net' }),
            step().replyText('起不来'),
          ],
          relay: 'RELAY-NET-B',
        }),
      ),
    ]);
    await sendBatch(core, convA.id, ['起个开发服务器试试']);
    await sendBatch(core, convB.id, ['起个开发服务器试试']);
    await waitRelay(core, convA.id, 'RELAY-NET-A');
    await waitRelay(core, convB.id, 'RELAY-NET-B');

    const bound = recorded.find((r) => r.command === 'echo bound-net');
    const unbound = recorded.find((r) => r.command === 'echo unbound-net');
    expect(bound?.policy.network.allowLocalhost).toBe(true);
    expect(bound?.policy.network.allowedPorts).toEqual([[3000, 3999]]);
    expect(unbound).toBeDefined();
    expect(unbound?.policy.network.allowLocalhost).toBe(false);
  }, 120_000);

  // Needs the OS sandbox (bwrap / socat): fails fast where it is unavailable
  // (the test container) instead of running unsandboxed in confirm mode, where
  // nothing would block the unbound conversation.
  it.skipIf(process.platform === 'win32')(
    'allows localhost ports in workdir conversations and blocks them otherwise (OS sandbox)',
    async () => {
      const { core, llm } = await start();
      const availability = await core.services.sandbox.probe();
      expect(availability.available, `requires the OS sandbox: ${availability.reason ?? ''}`).toBe(
        true,
      );
      const botA = await makeBot(core, '小服');
      const botB = await makeBot(core, '小离');
      const convA = await openDirect(core, botA.id);
      const convB = await openDirect(core, botB.id);
      await bindWorkdir(core, convA.id, makeWorkdir());

      const port = 20000 + Math.floor(Math.random() * 20000);
      // `kill` reports failure when the server already exited; keep the probe's exit
      // status about reachability so a denial does not mask the curl result.
      // curl -4 forces AF_INET: seatbelt's `(remote ip "localhost:*")` matches
      // 127.0.0.1 and ::1, not the IPv4-mapped form ::ffff:127.0.0.1. Retry past
      // a slow python start; a blocked port stays `000`.
      const probe = [
        `python3 -m http.server ${port} --bind 127.0.0.1 >/dev/null 2>&1 &`,
        'code=000',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do',
        `  code=$(curl -4 -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:${port}/ || true)`,
        '  [ "$code" = 200 ] && break',
        '  sleep 0.4',
        'done',
        'printf HTTP_CODE=%s "$code"',
        'kill %1 2>/dev/null || true',
        'true',
      ].join('\n');

      llm.script(
        'mock-main',
        viaTask({
          writes: false,
          taskSteps: [
            step().replyToolCall('bash', { command: probe }),
            step().replyText('起了个服务'),
          ],
          relay: 'RELAY-PORT-A',
        }),
      );
      await sendBatch(core, convA.id, ['起个开发服务器试试']);
      await waitRelay(core, convA.id, 'RELAY-PORT-A');
      const boundTask = (await taskRuns(core, convA.id))[0]!;
      // 断言带前缀：沙箱拒绝日志里会附 PID / 端口（曾出现 curl(6200) 里含 "200"），
      // 直接 toContain('200') 会把 6200 当成成功码。
      expect(toolResult(await stepsOf(core, boundTask.id), 'bash')?.content).toContain(
        'HTTP_CODE=200',
      );

      llm.script(
        'mock-main',
        viaTask({
          writes: false,
          taskSteps: [step().replyToolCall('bash', { command: probe }), step().replyText('起不来')],
          relay: 'RELAY-PORT-B',
        }),
      );
      await sendBatch(core, convB.id, ['起个开发服务器试试']);
      await waitRelay(core, convB.id, 'RELAY-PORT-B');
      const unboundTask = (await taskRuns(core, convB.id))[0]!;
      // Linux (bubblewrap) isolates the network namespace: server and client both run
      // inside it, so loopback works either way and "blocked otherwise" is macOS-only.
      if (process.platform !== 'linux') {
        expect(toolResult(await stepsOf(core, unboundTask.id), 'bash')?.content).not.toContain(
          'HTTP_CODE=200',
        );
      }
    },
    400_000,
  );

  it('marks a workdir missing when its directory is moved away', async () => {
    const { core } = await start();
    const bot = await makeBot(core, '小移');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(core, conv.id, makeWorkdir());

    const got = (await core.rpc.call('workdirs.get', { id: workdir.id })) as {
      workdir: { status: string };
    };
    expect(got.workdir?.status).toBe('available');

    rmSync(workdir.path, { recursive: true, force: true });
    const missing = (await core.rpc.call('workdirs.get', { id: workdir.id })) as {
      workdir: { status: string };
    };
    expect(missing.workdir?.status).toBe('missing');

    // Re-binding a non-existent directory is refused.
    await expect(
      core.rpc.call('workdirs.select', { conversationId: conv.id, path: workdir.path }),
    ).rejects.toMatchObject({ code: 'WORKDIR_MISSING' });

    // Selecting a directory inside the data home is refused.
    await expect(
      core.rpc.call('workdirs.select', {
        conversationId: conv.id,
        path: core.services.paths.home,
      }),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' });
  }, 120_000);

  it('removing a workdir unbinds conversations and clears its run_changes', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小删');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(core, conv.id, makeWorkdir());

    llm.script(
      'mock-main',
      inWriteTask(
        [step().replyToolCall('write', { path: 'gone.txt', content: 'x' }), step().replyText('好')],
        'RELAY-GONE',
      ),
    );
    await sendBatch(core, conv.id, ['写一个']);
    const run = await waitForRun(core, conv.id, 'completed', {
      timeoutMs: 120_000,
      loopType: 'task',
    });
    await waitRelay(core, conv.id, 'RELAY-GONE');
    // D140-1: the task's window recorded its write; the conversation delete
    // cascades the row away.
    expect(await changedFiles(core, run.id)).toEqual(['gone.txt:added']);
    expect(existsSync(path.join(workdir.path, 'gone.txt'))).toBe(true);

    await core.rpc.call('conversations.delete', { id: conv.id });
    const mainDb = rawMain(core.services);
    const remaining = mainDb
      .prepare('select count(*) as n from run_changes where conversation_id = ?')
      .get(conv.id) as { n: number };
    expect(remaining.n).toBe(0);

    const other = await makeBot(core, '小留');
    const otherConv = await openDirect(core, other.id);
    await bindWorkdir(core, otherConv.id, workdir.path);
    await core.rpc.call('workdirs.remove', { id: workdir.id });
    const bound = (await core.rpc.call('conversations.get', { id: otherConv.id })) as {
      conversation: { workdirId: string | null };
    };
    expect(bound.conversation.workdirId).toBeNull();
    const afterRemove = (await core.rpc.call('workdirs.get', { id: workdir.id })) as {
      workdir: unknown;
    };
    expect(afterRemove.workdir).toBeNull();
  }, 240_000);

  // BR-P04-002 under D75: a running turn and a running task (here read-only,
  // after its turn ended) each block switching / unbinding / removing. The old
  // case relied on a reply run still running a bash call a turn no longer has.
  it('blocks switching workdirs while a turn or a task is executing', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小切');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(core, conv.id, makeWorkdir());

    const turnHeld = step().inTurn().hold().replyToolCall('start_task', {
      title: '看看项目',
      instruction: '看一下项目结构',
      source_message_ids: [],
      writes: false,
    });
    const taskHeld = step().inTask().hold().replyText('看完了');
    llm.script('mock-main', [
      turnHeld,
      step().inTurn().replyText('好的，我去看。'),
      taskHeld,
      step().inTurn().replyText('RELAY-SWITCH'),
    ]);
    const expectBlocked = async () => {
      await expect(
        core.rpc.call('workdirs.select', { conversationId: conv.id, path: makeWorkdir() }),
      ).rejects.toMatchObject({ code: 'WORKDIR_SWITCH_BLOCKED' });
      await expect(
        core.rpc.call('workdirs.unbind', { conversationId: conv.id }),
      ).rejects.toMatchObject({
        code: 'WORKDIR_SWITCH_BLOCKED',
      });
      // BR-P04-002: 执行中同样不能移除 workdir（会删影子仓与改动记录）。
      await expect(core.rpc.call('workdirs.remove', { id: workdir.id })).rejects.toMatchObject({
        code: 'WORKDIR_SWITCH_BLOCKED',
      });
    };

    await sendBatch(core, conv.id, ['占住执行']);
    await waitFor(() => (turnHeld.consumed ? true : null), {
      label: 'turn held',
      timeoutMs: 30_000,
    });
    const active = (await listRuns(core, conv.id)).filter(
      (r) => (r.loopType === 'turn' || r.loopType === 'task') && ACTIVE_STATUSES.includes(r.status),
    );
    expect(active.map((r) => r.loopType)).toEqual(['turn']);
    await expectBlocked();

    turnHeld.release();
    await waitFor(() => (taskHeld.consumed ? true : null), {
      label: 'task held',
      timeoutMs: 30_000,
    });
    // The turn has ended; only the task is executing.
    await waitFor(
      async () => {
        const runs = (await listRuns(core, conv.id)).filter(
          (r) =>
            (r.loopType === 'turn' || r.loopType === 'task') && ACTIVE_STATUSES.includes(r.status),
        );
        return runs.length === 1 && runs[0]!.loopType === 'task' ? true : null;
      },
      { label: 'only the task active', timeoutMs: 30_000 },
    );
    await expectBlocked();

    taskHeld.release();
    await waitRelay(core, conv.id, 'RELAY-SWITCH');
    await waitIdle(core, conv.id);
    // 执行结束后移除成功（BR-P04-002 验收的后半段）。
    await core.rpc.call('workdirs.remove', { id: workdir.id });
    const afterRemove = (await core.rpc.call('workdirs.get', { id: workdir.id })) as {
      workdir: unknown;
    };
    expect(afterRemove.workdir).toBeNull();
    // After execution ends binding works again and produces a system message.
    const nextDir = makeWorkdir();
    await core.rpc.call('workdirs.select', { conversationId: conv.id, path: nextDir });
    const messages = await listMessages(core, conv.id);
    const system = messages.filter(
      (m) =>
        m.senderType === 'system' && 'text' in m.content && m.content.text.includes('工作目录已'),
    );
    expect(system.length).toBeGreaterThanOrEqual(2); // 绑定 + 重新绑定
  }, 120_000);

  // BR-P04-001 where a lease-layer wait still exists (DEV-015 / design 30
  // §5.1): a write task about to start, blocked on the lease by a non-task
  // holder (the host pseudo-identity — `workdirs.revert` takes the lease this
  // way). Force revoke closes the holder's window (its own changes recorded),
  // the waiting task starts at once, and no later settle mixes the two.
  it('force revoke frees a lease-layer wait: the write task starts and each holder keeps its own changes (BR-P04-001)', async () => {
    const { core, llm } = await start();
    const botA = await makeBot(core, '被收');
    const botB = await makeBot(core, '接手');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);
    const workdir = await bindWorkdir(core, convA.id, makeWorkdir());
    await bindWorkdir(core, convB.id, workdir.path);
    const runtime = core.services.workdirRuntime!;

    // 宿主伪身份持租约，写入 a.txt 后一直占着
    const holder: RunIdentity = {
      runId: 'host_lease_holder',
      botId: null,
      conversationId: convA.id,
      loopType: 'host',
    };
    await runtime.ensureWriteLease(holder, workdir.path);
    writeFileSync(path.join(workdir.path, 'a.txt'), 'A-change\n');

    // 乙的写任务启动前在租约上排队
    const bWrite = step().replyToolCall('write', { path: 'b.txt', content: 'B-change' });
    llm.script('mock-main', inWriteTask([bWrite, step().replyText('乙写完')], 'RELAY-B'));
    const waiting = waitForEvent<{
      runId: string;
      botId: string | null;
      path: string;
      holder: { runId: string };
    }>(core, 'lease.waiting', (payload) => payload.holder.runId === holder.runId, {
      timeoutMs: 30_000,
    });
    await sendBatch(core, convB.id, ['乙也要写']);
    const event = await waiting;
    const bTask = (await taskRuns(core, convB.id))[0]!;
    expect(event).toMatchObject({ runId: bTask.id, botId: botB.id, path: workdir.path });
    const queued = (await taskViews(core, botB.id, convB.id)).find((t) => t.taskId === bTask.id);
    expect(queued).toMatchObject({ state: 'submitted', queueReason: '等写入租约' });
    // Waiting before it started: the row stays `queued` (waiting_lease is for running runs).
    expect((await runOf(core, bTask.id)).status).toBe('queued');
    expect(bWrite.consumed).toBe(false);

    // 强制收回：持有方窗口立刻收口（只记录它自己的改动），乙的任务接着启动并写入
    const revoked = (await core.rpc.call('workdirs.revokeLease', { conversationId: convB.id })) as {
      revoked: boolean;
    };
    expect(revoked.revoked).toBe(true);
    expect(runtime.holdsLease(holder, workdir.path)).toBe(false);
    expect(await runtime.changesOf(holder.runId)).toBeNull();

    await waitRelay(core, convB.id, 'RELAY-B');
    expect(readFileSync(path.join(workdir.path, 'b.txt'), 'utf8')).toBe('B-change');
    expect(await changedFiles(core, bTask.id)).toEqual(['b.txt:added']);

    await runtime.releaseRun(holder.runId);
    expect(await runtime.changesOf(holder.runId)).toBeNull();
    expect(
      (
        (await core.rpc.call('workdirs.revokeLease', { conversationId: convB.id })) as {
          revoked: boolean;
        }
      ).revoked,
    ).toBe(false);

    // Disk writes from both holders remain (no whole-run revert anymore).
    expect(existsSync(path.join(workdir.path, 'b.txt'))).toBe(true);
    expect(existsSync(path.join(workdir.path, 'a.txt'))).toBe(true);
  }, 180_000);

  // D140-1 修订 DEV-015：任务层排队不复存在。两个对话的写任务共享租约并行，
  // 「强制收回」只停掉发起对话自己的共享写任务（它的后续写入 RUN_READ_ONLY），
  // 另一个对话的任务继续持有租约写入。
  it("force revoke stops only the revoking conversation's shared write task (D140-1)", async () => {
    const { core, llm } = await start();
    const botA = await makeBot(core, '被收');
    const botB = await makeBot(core, '照写');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);
    const workdir = await bindWorkdir(core, convA.id, makeWorkdir());
    await bindWorkdir(core, convB.id, workdir.path);
    const runtime = core.services.workdirRuntime!;

    // A: writes a.txt, then a held request whose reply would write a2.txt.
    const aSecond = step().hold().replyToolCall('write', { path: 'a2.txt', content: 'A2' });
    const bHeld = step().hold().replyText('乙写完');
    llm.script('mock-main', [
      ...forBot(
        '被收',
        inWriteTask(
          [
            step().replyToolCall('write', { path: 'a.txt', content: 'A-change' }),
            aSecond,
            step().replyText('甲写不了了'),
          ],
          'RELAY-A',
        ),
      ),
      ...forBot(
        '照写',
        inWriteTask(
          [step().replyToolCall('write', { path: 'b.txt', content: 'B-change' }), bHeld],
          'RELAY-B',
        ),
      ),
    ]);
    await sendBatch(core, convA.id, ['甲开始']);
    await waitFor(() => (aSecond.consumed ? true : null), {
      label: 'A wrote a.txt, second write held',
      timeoutMs: 60_000,
    });
    const aTask = (await taskRuns(core, convA.id))[0]!;
    await sendBatch(core, convB.id, ['乙也写']);
    await waitFor(() => (bHeld.consumed ? true : null), {
      label: 'B wrote b.txt and is held',
      timeoutMs: 60_000,
    });
    const bTask = (await taskRuns(core, convB.id))[0]!;
    expect(runtime.holdsLease(taskIdentity(aTask), workdir.path)).toBe(true);
    expect(runtime.holdsLease(taskIdentity(bTask), workdir.path)).toBe(true);

    // Revoke from A's conversation: only A stops.
    const revoked = (await core.rpc.call('workdirs.revokeLease', { conversationId: convA.id })) as {
      revoked: boolean;
    };
    expect(revoked.revoked).toBe(true);
    expect(runtime.holdsLease(taskIdentity(aTask), workdir.path)).toBe(false);
    expect(await runtime.writeDenial(taskIdentity(aTask))).toContain('收回');
    expect(runtime.holdsLease(taskIdentity(bTask), workdir.path)).toBe(true);

    // A's held second write now fails with the revoke reason; B finishes fine.
    aSecond.release();
    bHeld.release();
    await waitRelay(core, convA.id, 'RELAY-A');
    await waitRelay(core, convB.id, 'RELAY-B');
    expect(existsSync(path.join(workdir.path, 'a2.txt'))).toBe(false);
    expect(readFileSync(path.join(workdir.path, 'b.txt'), 'utf8')).toBe('B-change');
    const aSteps = await stepsOf(core, aTask.id);
    const aSecondWrite = aSteps
      .map((step_) => toolResult([step_], 'write'))
      .filter((result) => result?.ok === false);
    expect(aSecondWrite.some((result) => result?.content.includes('写入租约已被用户收回'))).toBe(
      true,
    );
    expect(await changedFiles(core, aTask.id)).toEqual(['a.txt:added']);
    expect(await changedFiles(core, bTask.id)).toEqual(['b.txt:added']);
    expect(existsSync(path.join(workdir.path, 'a.txt'))).toBe(true);
  }, 180_000);

  it('injects the <workdir> context section with AGENTS.md content', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小上下文');
    const conv = await openDirect(core, bot.id);
    const workdir = await bindWorkdir(core, conv.id, makeWorkdir());
    writeFileSync(path.join(workdir.path, 'AGENTS.md'), 'ALWAYS-run-tests-first\n');
    writeFileSync(path.join(workdir.path, 'src.txt'), 'x');

    llm.script('mock-main', [step().replyText('好的')]);
    await sendBatch(core, conv.id, ['你好']);
    await waitForRun(core, conv.id, 'completed', { timeoutMs: 120_000 });

    expect(llm.requestBodiesContain('<workdir>')).toBe(true);
    expect(llm.requestBodiesContain('ALWAYS-run-tests-first')).toBe(true);
    expect(llm.requestBodiesContain('README.md')).toBe(true);
    // D75 W2: a turn gets the turn version of <platform_rules> (no
    // acquire_workdir_write — writes happen in tasks; it routes with start_task).
    expect(llm.requestBodiesContain('start_task')).toBe(true);
    expect(llm.requestBodiesContain('acquire_workdir_write')).toBe(false);
  }, 240_000);
});
