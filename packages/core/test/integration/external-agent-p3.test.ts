import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Approval, Bot, Run } from '@kepcup/shared';
import {
  agentTurn,
  createTestStack,
  fakeAcpAgentLaunch,
  isTaskRequest,
  listRuns,
  makeBot,
  openDirect,
  readFakeAgentRecord,
  sendBatch,
  step,
  waitFor,
  waitForRun,
  writeFakeAgentScript,
  type FakeAgentScript,
  type MockChatRequest,
  type MockLlmStep,
  type TestStack,
} from '@kepcup/testkit';
import type { RunIdentity } from '../../src/agent/types.js';

import { rawMain } from '../support/raw-db.js';

/**
 * 外部智能体 P3：权限与隔离（todo/acp-external-agents.md §6.2，D72）。真库 +
 * 子进程假 Agent：权限桥分级（工作目录内写放行、越界写弹卡 → 拒绝 →
 * reject_once、数据目录拒绝、无人值守底线、命令白名单、无 OS 沙箱命令逐条
 * 弹卡）、模式纠偏、workdir 内 Agent 配置确认、显式租约与检查点。
 *
 * D75（docs/design/30-supervisor-and-tasks.md §8.1）：外部 Agent 只作任务引擎。
 * 每批用户消息由内置模型（脚本）的对话轮派出任务，权限桥 / 配置确认 / 租约
 * 都作用在 Agent 上执行的**任务** run 上：写任务用 Bot 自己的档位、只读任务
 * 强制 read_only（§5.1）；写任务的 workdir 租约由任务层在开工前取、整任务
 * pin 住（§5.1–§5.2），排队的写任务停在 submitted（等写入租约）。
 */

const stacks: TestStack[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function startWithFakeAgent(script: FakeAgentScript) {
  const dir = await mkdtemp(path.join(tmpdir(), 'kepcup-ext-p3-'));
  dirs.push(dir);
  const scriptFile = path.join(dir, 'script.json');
  const recordFile = path.join(dir, 'record.jsonl');
  writeFakeAgentScript(scriptFile, script);
  const stack = await createTestStack({
    agentLaunch: (entry) =>
      entry.id === 'fake' ? fakeAcpAgentLaunch(scriptFile, recordFile) : null,
  });
  stacks.push(stack);
  await stack.core.rpc.call('settings.update', {
    agents: { fake: { enabled: true } },
    // D154 补充 2 的 home 信任缺省开；这些用例断言的是各档位的既有严格语义
    // （home 写仍按档位拒绝），显式关闭后逐字节恢复。
    botHomeTrusted: false,
  });
  return { ...stack, dir, record: () => readFakeAgentRecord(recordFile) };
}

async function agentBot(
  stack: TestStack,
  name: string,
  permission: 'read_only' | 'workspace' | 'ask' = 'workspace',
): Promise<Bot> {
  const bot = await makeBot(stack.core, name);
  const result = (await stack.core.rpc.call('bots.update', {
    id: bot.id,
    profile: {
      ...bot.profile,
      runtime: {
        ...bot.profile.runtime,
        agent: { ...bot.profile.runtime.agent, id: 'fake', permission },
      },
    },
  })) as { bot: Bot };
  return result.bot;
}

async function approvals(stack: TestStack, conversationId: string): Promise<Approval[]> {
  return (
    (await stack.core.rpc.call('approvals.list', { conversationId })) as { approvals: Approval[] }
  ).approvals;
}

async function pendingAgentTool(stack: TestStack, conversationId: string): Promise<Approval> {
  return waitFor(
    async () =>
      (await approvals(stack, conversationId)).find(
        (a) => a.kind === 'agent_tool' && a.status === 'pending',
      ) ?? null,
    { label: 'pending agent_tool approval', timeoutMs: 20_000 },
  );
}

function domain(stack: TestStack) {
  return stack.core.services.domain!;
}

/** A turn woken by a task's terminal entry (design 30 §3.3). */
const isWake = (req: MockChatRequest): boolean =>
  !isTaskRequest(req) && req.lastUserText().includes('<trigger reason="task"');

/**
 * One user batch's turn (built-in mock model): it starts a task for the
 * latest user message and acknowledges; the task runs on the fake agent; a
 * non-empty result / a failure wakes a turn that relays it (`relay: false`
 * when the task is cancelled — no wake).
 */
async function turnStartsTask(
  stack: TestStack,
  conversationId: string,
  input: { writes: boolean; relay?: boolean },
): Promise<MockLlmStep[]> {
  return [
    step()
      .inTurn()
      .expect((req) => !isWake(req))
      .replyToolCall('start_task', () => {
        // mock 的工具参数回调是同步的：在回调执行时（用户消息已落库）读最新一条
        // user 消息，等价于原先的 listShared(...).filter(user).at(-1)。
        const source = rawMain(stack.core.services)
          .prepare(
            "select id, content_json from messages where conversation_id = ? and sender_type = 'user' and kind = 'text' order by seq desc limit 1",
          )
          .get(conversationId) as { id: string; content_json: string } | undefined;
        if (source === undefined) throw new Error(`no user message in ${conversationId}`);
        const content = JSON.parse(source.content_json) as { text?: string };
        return {
          title: '处理请求',
          instruction: `按用户的消息完成这件事：${content.text ?? ''}`,
          source_message_ids: [source.id],
          writes: input.writes,
        };
      }),
    step()
      .inTurn()
      .expect((req) => !isWake(req))
      .replyText('好的，我去处理。'),
    ...(input.relay === false ? [] : [step().inTurn().expect(isWake).replyText('任务有结果了。')]),
  ];
}

/** The conversation's task runs, oldest first. */
async function tasksIn(stack: TestStack, conversationId: string): Promise<Run[]> {
  return (await domain(stack).runs.listByConversation(conversationId, 100))
    .filter((run) => run.loopType === 'task')
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

function waitTasksIn(
  stack: TestStack,
  conversationId: string,
  status: Run['status'],
  count: number,
  label: string,
): Promise<Run[]> {
  return waitFor(
    async () => {
      const tasks = (await tasksIn(stack, conversationId)).filter((task) => task.status === status);
      return tasks.length === count ? tasks : null;
    },
    { label, timeoutMs: 30_000 },
  );
}

function waitTask(stack: TestStack, conversationId: string, status: Run['status']): Promise<Run> {
  return waitForRun(stack.core, conversationId, status, { loopType: 'task', timeoutMs: 30_000 });
}

function outcomes(record: ReturnType<typeof readFakeAgentRecord>) {
  return Object.fromEntries(
    record.permissions.map((p) => [
      p.toolCallId,
      p.outcome.outcome === 'selected' ? p.outcome.optionId : p.outcome.outcome,
    ]),
  );
}

function makeWorkdir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'p3-proj-'));
  dirs.push(dir);
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  return dir;
}

async function bindWorkdir(stack: TestStack, conversationId: string, dir: string): Promise<string> {
  const result = (await stack.core.rpc.call('workdirs.select', { conversationId, path: dir })) as {
    workdir: { path: string };
  };
  return result.workdir.path;
}

describe('external agent permission bridge (P3, fake agent, real db)', () => {
  it.skipIf(process.platform === 'win32')(
    'workspace tier: writes inside the cwd pass; writes outside raise an agent_tool card → deny → reject_once',
    async () => {
      const outside = mkdtempSync(path.join(tmpdir(), 'p3-outside-'));
      dirs.push(outside);
      const stack = await startWithFakeAgent({
        turns: [
          agentTurn()
            .permission('in', 'Edit notes.md', { kind: 'edit', locations: ['notes.md'] })
            .permission('out', 'Write outside', {
              kind: 'edit',
              locations: [path.join(outside, 'x.txt')],
            })
            .permission('read-in', 'Read notes.md', { kind: 'read', locations: ['notes.md'] })
            .text('完成'),
        ],
      });
      const bot = await agentBot(stack, '外援');
      const conv = await openDirect(stack.core, bot.id);
      stack.llm.script('mock-main', await turnStartsTask(stack, conv.id, { writes: true }));
      await sendBatch(stack.core, conv.id, ['改文件']);

      const card = await pendingAgentTool(stack, conv.id);
      expect(card.payload).toMatchObject({
        agentId: 'fake',
        kind: 'write',
        access: 'write',
        locations: [path.join(realpathSync(outside), 'x.txt')],
        durations: ['once', 'task', 'conversation'],
      });
      // The task parks in waiting_approval like a built-in run; the card is its.
      const task = await waitFor(
        async () =>
          (await listRuns(stack.core, conv.id)).find(
            (r) => r.loopType === 'task' && r.status === 'waiting_approval',
          ) ?? null,
        { label: 'waiting_approval' },
      );
      expect(card.runId).toBe(task.id);
      // The context line has a real rendering (not「审批记录已清理」).
      const domainApprovals = stack.core.services.domain!.approvals;
      expect(await domainApprovals.renderContextLine(card)).toBe(
        `[系统] 等待用户确认：外援 经智能体「Fake Agent」写入 <untrusted>${path.join(realpathSync(outside), 'x.txt')}</untrusted>`,
      );
      await stack.core.rpc.call('approvals.decide', { id: card.id, approve: false });
      expect(
        await domainApprovals.renderContextLine((await domainApprovals.get(card.id))!),
      ).toMatch(/^\[系统\] 用户拒绝外援 经智能体「Fake Agent」写入 /);
      await waitTask(stack, conv.id, 'completed');

      expect(outcomes(stack.record())).toEqual({
        in: 'allow_once',
        out: 'reject_once',
        'read-in': 'allow_once',
      });
      const rows = await approvals(stack, conv.id);
      expect(rows.filter((a) => a.kind === 'agent_tool').map((a) => a.status)).toEqual(['denied']);
      const audit = await stack.core.services.domain!.audit.listByConversation(conv.id, 100);
      expect(audit.filter((a) => a.action === 'agent_permission').length).toBe(3);
    },
    60_000,
  );

  it('approving a path card for the conversation grants it: the next request passes without a card', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'p3-grant-'));
    dirs.push(outside);
    const target = path.join(outside, 'data.csv');
    const stack = await startWithFakeAgent({
      turns: [
        agentTurn()
          .permission('r1', 'Write data', { kind: 'edit', locations: [target] })
          .text('一'),
        agentTurn()
          .permission('r2', 'Write data', { kind: 'edit', locations: [target] })
          .text('二'),
      ],
    });
    const bot = await agentBot(stack, '外援');
    const conv = await openDirect(stack.core, bot.id);
    stack.llm.script('mock-main', [
      ...(await turnStartsTask(stack, conv.id, { writes: true })),
      ...(await turnStartsTask(stack, conv.id, { writes: true })),
    ]);
    await sendBatch(stack.core, conv.id, ['写数据']);
    const card = await pendingAgentTool(stack, conv.id);
    await stack.core.rpc.call('approvals.decide', {
      id: card.id,
      approve: true,
      duration: 'conversation',
    });
    await waitTask(stack, conv.id, 'completed');
    // Another task (another agent session) of the same bot and conversation.
    await sendBatch(stack.core, conv.id, ['再写一次']);
    const [first, second] = await waitTasksIn(stack, conv.id, 'completed', 2, 'second task');
    expect(second!.agentSessionId).not.toBe(first!.agentSessionId);
    expect(outcomes(stack.record())).toEqual({ r1: 'allow_once', r2: 'allow_once' });
    const rows = (await approvals(stack, conv.id)).filter((a) => a.kind === 'agent_tool');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.decision).toEqual({ duration: 'conversation' });
  }, 60_000);

  it.skipIf(process.platform === 'win32')(
    'the data directory is refused outright, and unattended mode keeps the floor for commands',
    async () => {
      const stack = await startWithFakeAgent({
        turns: [
          agentTurn()
            // Placeholder paths: rewritten below once the data home is known.
            .permission('db', 'Write main.db', { kind: 'edit', locations: ['__HOME__/main.db'] })
            .permission('cmd', 'cat main.db', {
              kind: 'execute',
              rawInput: { command: 'cp __HOME__/main.db /tmp/stolen.db' },
            })
            .permission('ws', 'ls workspace', {
              kind: 'execute',
              rawInput: { command: 'touch __WS__/ok.txt' },
            })
            // Review H3: relative tokens climb out of the workspace cwd.
            .permission('rel', 'rm skills', {
              kind: 'execute',
              rawInput: { command: 'rm -rf ../../../skills-library' },
            })
            // Review H3: a working directory inside the data dir is refused outright.
            .permission('cwd', 'rm in home', {
              kind: 'execute',
              rawInput: { command: 'rm main.db', cwd: '__HOME__' },
            })
            // Review M1: unattended never approves an unrecognized request
            //（完全控制档同一规则：数据目录底线只按展示的 locations 判断）。
            .permission('other', 'mystery tool')
            .text('结束'),
        ],
      });
      const home = stack.core.services.paths.home;
      const bot = await agentBot(stack, '外援');
      const conv = await openDirect(stack.core, bot.id);
      const workspace = path.join(home, 'bots', bot.id, 'workspaces', conv.id);
      // Rewrite the script with the real paths (the agent process starts lazily).
      const scriptFile = path.join(stack.dir, 'script.json');
      writeFileSync(
        scriptFile,
        readFileSync(scriptFile, 'utf8')
          .replaceAll('__HOME__', home)
          .replaceAll('__WS__', workspace),
      );
      await stack.core.rpc.call('unattended.enable', { hours: 1, acknowledgeRisk: true });
      stack.llm.script('mock-main', await turnStartsTask(stack, conv.id, { writes: true }));
      await sendBatch(stack.core, conv.id, ['动手']);
      await waitTask(stack, conv.id, 'completed');

      // main.db: rejected without a card; cp from the data dir: auto-denied by
      // the data-directory floor; touching the run's own workspace: auto-approved;
      // the unrecognized request: auto-denied by the fail-closed floor (M1).
      expect(outcomes(stack.record())).toEqual({
        db: 'reject_once',
        cmd: 'reject_once',
        ws: 'allow_once',
        rel: 'reject_once',
        cwd: 'reject_once',
        other: 'reject_once',
      });
      const rows = (await approvals(stack, conv.id)).filter((a) => a.kind === 'agent_tool');
      expect(
        rows
          .map((a) => [a.payload['command'] ?? a.payload['title'], a.status, a.autoApproved])
          .sort(),
      ).toEqual(
        [
          [`cp ${home}/main.db /tmp/stolen.db`, 'denied', true],
          [`touch ${workspace}/ok.txt`, 'approved', true],
          ['rm -rf ../../../skills-library', 'denied', true],
          ['mystery tool', 'denied', true],
        ].sort(),
      );
    },
    60_000,
  );

  it.skipIf(process.platform === 'win32')(
    'commands: without an OS sandbox every command is confirmed — the allowlist does not apply (review H2)',
    async () => {
      const stack = await startWithFakeAgent({
        turns: [
          agentTurn()
            .permission('npm', 'npm install', {
              kind: 'execute',
              rawInput: { command: ['bash', '-lc', 'npm install left-pad'] },
            })
            .text('装好了'),
        ],
      });
      const bot = await agentBot(stack, '外援');
      const conv = await openDirect(stack.core, bot.id);
      stack.llm.script('mock-main', await turnStartsTask(stack, conv.id, { writes: true }));
      await sendBatch(stack.core, conv.id, ['装依赖']);
      const card = await pendingAgentTool(stack, conv.id);
      expect(card.payload).toMatchObject({
        kind: 'execute',
        command: 'npm install left-pad',
        durations: ['once'],
      });
      expect(String(card.payload['reason'])).toContain('OS 沙箱');
      // A conversation-wide answer is downgraded to「仅这一次」for commands.
      await stack.core.rpc.call('approvals.decide', {
        id: card.id,
        approve: true,
        duration: 'conversation',
      });
      await waitTask(stack, conv.id, 'completed');
      expect(outcomes(stack.record())).toEqual({ npm: 'allow_once' });
      const decided = (await approvals(stack, conv.id)).find((a) => a.id === card.id)!;
      expect(decided.decision).toEqual({ duration: 'once' });
    },
    60_000,
  );

  it('read_only tier (even on a write task): writes and commands are rejected without cards', async () => {
    const stack = await startWithFakeAgent({
      turns: [
        agentTurn()
          .permission('w', 'Edit', { kind: 'edit', locations: ['a.txt'] })
          .permission('x', 'rm', { kind: 'execute', rawInput: { command: 'rm -rf build' } })
          // Even an allowlisted command: the generic agent has no confirmed sandbox.
          .permission('ls', 'ls', { kind: 'execute', rawInput: { command: 'ls -la' } })
          .permission('o', 'mystery tool')
          .permission('m', 'plan', { kind: 'switch_mode' })
          .text('只读'),
      ],
    });
    const bot = await agentBot(stack, '只读外援', 'read_only');
    const conv = await openDirect(stack.core, bot.id);
    // A write task runs on the bot's own tier — read_only here.
    stack.llm.script('mock-main', await turnStartsTask(stack, conv.id, { writes: true }));
    await sendBatch(stack.core, conv.id, ['试试']);
    await waitTask(stack, conv.id, 'completed');
    expect(outcomes(stack.record())).toEqual({
      w: 'reject_once',
      x: 'reject_once',
      ls: 'reject_once',
      o: 'reject_once',
      m: 'reject_once',
    });
    expect((await approvals(stack, conv.id)).filter((a) => a.kind === 'agent_tool')).toEqual([]);
  }, 60_000);

  it('cancelling the task answers a pending permission request with cancelled', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'p3-cancel-'));
    dirs.push(outside);
    const stack = await startWithFakeAgent({
      turns: [
        agentTurn()
          .permission('out', 'Write outside', {
            kind: 'edit',
            locations: [path.join(outside, 'y')],
          })
          .waitCancel(),
      ],
    });
    const bot = await agentBot(stack, '外援');
    const conv = await openDirect(stack.core, bot.id);
    // D93: a user-cancelled task wakes the bot with the cancellation reason.
    stack.llm.script('mock-main', await turnStartsTask(stack, conv.id, { writes: true }));
    await sendBatch(stack.core, conv.id, ['写']);
    const card = await pendingAgentTool(stack, conv.id);
    const [task] = await tasksIn(stack, conv.id);
    expect(card.runId).toBe(task!.id);
    await stack.core.rpc.call('runs.cancel', { runId: task!.id });
    const cancelled = await waitTask(stack, conv.id, 'cancelled');
    expect(cancelled.errorReason).toBe('user_cancelled');
    await waitFor(() => (stack.llm.requestsFor('mock-main').some(isWake) ? true : null), {
      label: 'user-cancel wake',
      timeoutMs: 15_000,
    });
    await waitFor(async () => (stack.record().permissions.length > 0 ? true : null), {
      label: 'permission answered',
    });
    expect(outcomes(stack.record())).toEqual({ out: 'cancelled' });
    const rows = (await approvals(stack, conv.id)).filter((a) => a.kind === 'agent_tool');
    expect(rows.map((a) => a.status)).toEqual(['cancelled']);
  }, 60_000);

  it('switches the agent back when it moves itself into a bypass mode (audited)', async () => {
    const stack = await startWithFakeAgent({
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'bypassPermissions', name: 'Bypass' },
        ],
      },
      turns: [agentTurn().modeUpdate('bypassPermissions').sleep(100).text('好')],
    });
    const bot = await agentBot(stack, '外援');
    const conv = await openDirect(stack.core, bot.id);
    stack.llm.script('mock-main', await turnStartsTask(stack, conv.id, { writes: true }));
    await sendBatch(stack.core, conv.id, ['开始']);
    await waitTask(stack, conv.id, 'completed');
    await waitFor(
      async () =>
        stack.record().events.some((e) => e.kind === 'mode' && e.modeId === 'default')
          ? true
          : null,
      { label: 'mode switched back' },
    );
    const audit = await stack.core.services.domain!.audit.listByConversation(conv.id, 100);
    const reverted = audit.find((a) => a.action === 'agent_mode_reverted');
    expect(reverted?.detail).toMatchObject({
      actual: 'bypassPermissions',
      expected: 'default',
      forbidden: true,
    });
  }, 60_000);
});

describe('external agents in a workdir (P3: config confirmation, explicit lease, checkpoints)', () => {
  it('asks once per conversation before a task runs with workdir-side agent config', async () => {
    const stack = await startWithFakeAgent({
      turns: [agentTurn().text('一'), agentTurn().text('二')],
    });
    const bot = await agentBot(stack, '外援', 'read_only');
    const conv = await openDirect(stack.core, bot.id);
    const workdir = makeWorkdir();
    writeFileSync(path.join(workdir, 'AGENTS.md'), '# agent rules\n');
    const workdirPath = await bindWorkdir(stack, conv.id, workdir);
    // Read-only tasks: they work in the bound workdir (their cwd).
    stack.llm.script('mock-main', [
      ...(await turnStartsTask(stack, conv.id, { writes: false })),
      ...(await turnStartsTask(stack, conv.id, { writes: false })),
    ]);

    await sendBatch(stack.core, conv.id, ['第一次']);
    const card = await pendingAgentTool(stack, conv.id);
    expect(card.payload).toMatchObject({ kind: 'config', locations: ['AGENTS.md'] });
    await stack.core.rpc.call('approvals.decide', { id: card.id, approve: true });
    const first = await waitTask(stack, conv.id, 'completed');
    expect(first.taskCwd).toBe(workdirPath);
    expect(stack.record().sessions[0]!.cwd).toBe(workdirPath);

    await sendBatch(stack.core, conv.id, ['第二次']);
    await waitTasksIn(stack, conv.id, 'completed', 2, 'second task');
    expect((await approvals(stack, conv.id)).filter((a) => a.kind === 'agent_tool')).toHaveLength(
      1,
    );
  }, 60_000);

  it('agent config above the workdir up to the git root is confirmed too (P5 review H1)', async () => {
    const stack = await startWithFakeAgent({ turns: [agentTurn().text('一')] });
    const bot = await agentBot(stack, '外援', 'read_only');
    const conv = await openDirect(stack.core, bot.id);
    const repo = makeWorkdir();
    writeFileSync(path.join(repo, 'AGENTS.md'), '# repo-wide agent rules\n');
    const sub = path.join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    await bindWorkdir(stack, conv.id, sub);

    stack.llm.script('mock-main', await turnStartsTask(stack, conv.id, { writes: false }));
    await sendBatch(stack.core, conv.id, ['在子目录里干活']);
    const card = await pendingAgentTool(stack, conv.id);
    expect(card.payload).toMatchObject({ kind: 'config' });
    const payload = card.payload as { locations: string[]; reason: string };
    expect(payload.locations.map((location) => realpathSync(location))).toEqual([
      realpathSync(path.join(repo, 'AGENTS.md')),
    ]);
    expect(payload.reason).toContain('可能放宽');
    expect(payload.reason).toContain('git 根目录');
    await stack.core.rpc.call('approvals.decide', { id: card.id, approve: true });
    await waitTask(stack, conv.id, 'completed');
  }, 60_000);

  it('a denied config confirmation fails the task without starting the agent', async () => {
    const stack = await startWithFakeAgent({ turns: [agentTurn().text('不该运行')] });
    const bot = await agentBot(stack, '外援');
    const conv = await openDirect(stack.core, bot.id);
    const workdir = makeWorkdir();
    writeFileSync(path.join(workdir, 'AGENTS.md'), '# agent rules\n');
    await bindWorkdir(stack, conv.id, workdir);
    stack.llm.script('mock-main', await turnStartsTask(stack, conv.id, { writes: true }));
    await sendBatch(stack.core, conv.id, ['开始']);
    const card = await pendingAgentTool(stack, conv.id);
    await stack.core.rpc.call('approvals.decide', { id: card.id, approve: false });
    const run = await waitTask(stack, conv.id, 'failed');
    expect(run.error).toContain('未确认');
    // The task's failure entry wakes the bot (a turn relays it).
    expect(
      ((await domain(stack).messages.terminalTaskEvent(run.id))?.content as { phase?: string })
        .phase,
    ).toBe('failure');
    expect(stack.record().prompts).toEqual([]);
  }, 60_000);

  it('review M2: remembered only for the same content, never from unattended mode; agent writes to the config confirm', async () => {
    const stack = await startWithFakeAgent({
      turns: [
        agentTurn().text('一'),
        agentTurn()
          .permission('cfg', 'Edit AGENTS.md', { kind: 'edit', locations: ['AGENTS.md'] })
          .text('二'),
        agentTurn().text('三'),
      ],
    });
    const bot = await agentBot(stack, '外援');
    const conv = await openDirect(stack.core, bot.id);
    const workdir = makeWorkdir();
    writeFileSync(path.join(workdir, 'AGENTS.md'), '# v1\n');
    await bindWorkdir(stack, conv.id, workdir);
    // Write tasks (the agent's own write to AGENTS.md must reach the bridge).
    stack.llm.script('mock-main', [
      ...(await turnStartsTask(stack, conv.id, { writes: true })),
      ...(await turnStartsTask(stack, conv.id, { writes: true })),
      ...(await turnStartsTask(stack, conv.id, { writes: true })),
    ]);
    const configCards = async () =>
      (await approvals(stack, conv.id)).filter(
        (a) => a.kind === 'agent_tool' && a.payload['kind'] === 'config',
      );
    const completed = (n: number) =>
      waitTasksIn(stack, conv.id, 'completed', n, `${n} tasks completed`);

    // 1) Unattended auto-approval runs the agent but is not remembered.
    await stack.core.rpc.call('unattended.enable', { hours: 1, acknowledgeRisk: true });
    await sendBatch(stack.core, conv.id, ['一']);
    await completed(1);
    await stack.core.rpc.call('unattended.disable');
    // 2) Asked again (user present); the agent's own write to AGENTS.md asks too.
    await sendBatch(stack.core, conv.id, ['二']);
    const card = await waitFor(
      async () => (await configCards()).find((a) => a.status === 'pending') ?? null,
      { label: 'config card again' },
    );
    await stack.core.rpc.call('approvals.decide', { id: card.id, approve: true });
    const writeCard = await waitFor(
      async () =>
        (await approvals(stack, conv.id)).find(
          (a) => a.kind === 'agent_tool' && a.payload['kind'] === 'write' && a.status === 'pending',
        ) ?? null,
      { label: 'config write card' },
    );
    expect(writeCard.payload).toMatchObject({ sensitive: true });
    await stack.core.rpc.call('approvals.decide', { id: writeCard.id, approve: false });
    await completed(2);
    // 3) Content changed → asked once more.
    writeFileSync(path.join(workdir, 'AGENTS.md'), '# v2 — changed\n');
    await sendBatch(stack.core, conv.id, ['三']);
    const third = await waitFor(
      async () => (await configCards()).find((a) => a.status === 'pending') ?? null,
      { label: 'config card after change' },
    );
    await stack.core.rpc.call('approvals.decide', { id: third.id, approve: true });
    await completed(3);
    expect((await configCards()).map((a) => [a.status, a.autoApproved])).toEqual([
      ['approved', false],
      ['approved', false],
      ['approved', true],
    ]);
    expect(outcomes(stack.record())).toEqual({ cfg: 'reject_once' });
  }, 90_000);

  it('review M6: the agent write task lease is pinned — another lease target is refused during the task', async () => {
    const stack = await startWithFakeAgent({
      turns: [agentTurn().sleep(2_500).text('完成')],
    });
    const workdir = makeWorkdir();
    const other = mkdtempSync(path.join(tmpdir(), 'p3-other-'));
    dirs.push(other);
    const bot = await agentBot(stack, '外援');
    const conv = await openDirect(stack.core, bot.id);
    const workdirPath = await bindWorkdir(stack, conv.id, workdir);
    stack.llm.script('mock-main', await turnStartsTask(stack, conv.id, { writes: true }));
    await sendBatch(stack.core, conv.id, ['开始']);
    const run = await waitTask(stack, conv.id, 'running');
    const identity: RunIdentity = {
      runId: run.id,
      botId: bot.id,
      conversationId: conv.id,
      loopType: 'task',
    };
    await waitFor(async () => (stack.record().prompts.length > 0 ? true : null), {
      label: 'agent prompted',
    });
    stack.core.services.domain!.grants.create({
      botId: bot.id,
      conversationId: conv.id,
      path: realpathSync(other),
      access: 'write',
      duration: 'conversation',
    });
    const runtime = stack.core.services.workdirRuntime!;
    await expect(
      runtime.ensureWriteLease(identity, path.join(realpathSync(other), 'x.txt')),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' });
    // The workdir itself is still held by this run.
    await expect(
      runtime.ensureWriteLease(identity, path.join(workdirPath, 'a')),
    ).resolves.toBeTruthy();
    await waitTask(stack, conv.id, 'completed');
  }, 60_000);

  it('an agent write task holds the workdir lease throughout: a built-in write task waits; changes diff and revert', async () => {
    const stack = await startWithFakeAgent({
      turns: [agentTurn().writeFile('agent.txt', 'from agent\n').sleep(2_500).text('写好了')],
    });
    const workdir = makeWorkdir();
    const agent = await agentBot(stack, '外援');
    const agentConv = await openDirect(stack.core, agent.id);
    const workdirPath = await bindWorkdir(stack, agentConv.id, workdir);
    const builtin = await makeBot(stack.core, '内置');
    const builtinConv = await openDirect(stack.core, builtin.id);
    await bindWorkdir(stack, builtinConv.id, workdir);

    stack.llm.script('mock-main', await turnStartsTask(stack, agentConv.id, { writes: true }));
    await sendBatch(stack.core, agentConv.id, ['写一个文件']);
    await waitFor(async () => (existsSync(path.join(workdir, 'agent.txt')) ? true : null), {
      label: 'agent wrote',
      timeoutMs: 30_000,
    });
    const agentTask = await waitTask(stack, agentConv.id, 'running');
    // The agent conversation's turn is over: script the built-in bot (its task
    // runs on the mock model) plus the relay turns of both results.
    await waitForRun(stack.core, agentConv.id, 'completed');
    stack.llm.script('mock-main', [
      ...(await turnStartsTask(stack, builtinConv.id, { writes: true, relay: false })),
      step().inTask().replyToolCall('write', { path: 'builtin.txt', content: 'from builtin' }),
      step().inTask().replyText('我也写好了'),
      step().inTurn().expect(isWake).replyText('任务有结果了。'),
      step().inTurn().expect(isWake).replyText('任务有结果了。'),
    ]);
    await sendBatch(stack.core, builtinConv.id, ['你也写一个']);
    const tasks = stack.core.services.orchestrator!.tasks;
    const builtinTurn: RunIdentity = {
      runId: 'run_list',
      botId: builtin.id,
      conversationId: builtinConv.id,
      loopType: 'turn',
    };
    // The built-in write task stays submitted, waiting for the workdir lease
    // (D140-1: the agent's EXCLUSIVE lease serializes built-in writers; the
    // queue reason is the lease-layer waiting string).
    const waiting = await waitFor(
      async () =>
        (await tasks.list(builtinTurn)).find(
          (task) =>
            task.state === 'submitted' && task.queueReason?.startsWith('等写入租约') === true,
        ) ?? null,
      { label: 'built-in task waiting for the lease', timeoutMs: 30_000 },
    );
    expect(await domain(stack).runs.getOrThrow(waiting.taskId)).toMatchObject({
      botId: builtin.id,
      status: 'queued',
    });
    // The agent task still holds the lease: the built-in file is not there yet.
    expect(existsSync(path.join(workdir, 'builtin.txt'))).toBe(false);

    const agentDone: Run = await waitTask(stack, agentConv.id, 'completed');
    expect(agentDone.id).toBe(agentTask.id);
    await waitTask(stack, builtinConv.id, 'completed');
    expect(readFileSync(path.join(workdirPath, 'builtin.txt'), 'utf-8')).toBe('from builtin');

    // D140-1: the per-task shadow window records the agent's write task
    // changes again (run_changes) — the agent's own file write is attributed
    // by the span diff (its exclusive lease means no parallel writer).
    const diff = (await stack.core.rpc.call('workdirs.diff', { runId: agentTask.id })) as {
      change: { files: Array<{ path: string; change: string }> } | null;
    };
    expect(diff.change?.files ?? []).toContainEqual({ path: 'agent.txt', change: 'added' });
    expect(existsSync(path.join(workdir, 'agent.txt'))).toBe(true);
    expect(existsSync(path.join(workdir, 'builtin.txt'))).toBe(true);
  }, 120_000);
});
