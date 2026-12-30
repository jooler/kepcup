import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { systemClock } from '../../src/infra/clock.js';
import { BotsService } from '../../src/domain/bots.js';
import { ConversationsService } from '../../src/domain/conversations.js';
import { MessagesService } from '../../src/domain/messages.js';
import { FileReadState } from '../../src/tools/fs-state.js';
import { buildResponseTools, type ResponseToolDeps } from '../../src/tools/index.js';
import type { RunIdentity } from '../../src/agent/types.js';
import type { TaskToolFacade } from '../../src/tools/task-tools.js';

const dir = mkdtempSync(path.join(tmpdir(), 'bot-independent-entity-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

type FakeRun = {
  id: string;
  botId: string | null;
  conversationId: string | null;
  loopType: 'turn' | 'task';
  status: string;
  taskTitle?: string | null;
  triggerReason?: string | null;
  createdAt: number;
  summary?: string | null;
  error?: string | null;
};

async function setup() {
  const db: SqliteDatabase = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const mainDb = createSqliteDatabase(db);
  const bots = new BotsService(mainDb, systemClock);
  const conversations = new ConversationsService(mainDb, systemClock);
  const messages = new MessagesService(mainDb, systemClock);
  const a = await bots.create({ identity: { name: '甲' } });
  const b = await bots.create({ identity: { name: '乙' } });
  const c = await bots.create({ identity: { name: '丙' } });
  const aConv = (await conversations.openDirect(a.id)).conversation.id;
  const bConv = (await conversations.openDirect(b.id)).conversation.id;
  const pair = await conversations.openPair(a.id, b.id, null);
  await messages.append({
    conversationId: pair.id,
    senderType: 'bot',
    senderBotId: a.id,
    kind: 'text',
    text: '配对里的关键约定 ALPHA',
  });
  await messages.append({
    conversationId: pair.id,
    senderType: 'bot',
    senderBotId: b.id,
    kind: 'text',
    text: '乙的回复 BETA',
  });
  const projectId = 'conv_proj_test';
  await mainDb
    .prepare(
      "insert into conversations (id, type, title, lead_bot_id, created_at) values (?, 'project', ?, ?, ?)",
    )
    .run(projectId, '联合项目', a.id, 1_000);
  for (const botId of [a.id, b.id]) {
    await mainDb
      .prepare(
        'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, ?)',
      )
      .run(projectId, botId, 1_000);
  }
  return { mainDb, bots, conversations, messages, a, b, c, aConv, bConv, pair, projectId };
}

function depsFor(
  rig: Awaited<ReturnType<typeof setup>>,
  options: {
    principalId?: string | null;
    principalScoped?: boolean;
    runs?: unknown;
    tasks?: unknown;
  } = {},
): ResponseToolDeps {
  return {
    messages: rig.messages,
    conversations: rig.conversations,
    attachments: {} as never,
    runs: (options.runs ?? {
      get: async () => null,
      listByBotInConversation: async () => [],
      listByBot: async () => [],
      principalOf: async () => null,
      stepsFor: async () => [],
    }) as never,
    secrets: { redact: (text: string) => text },
    renderOptions: {
      selfBotId: null,
      timeZone: 'UTC',
      botNames: new Map([
        [rig.a.id, '甲'],
        [rig.b.id, '乙'],
      ]),
    },
    gateway: {} as never,
    workspacePath: '/tmp/none',
    workdirPath: null,
    workdirs: {} as never,
    network: { mode: 'none', allowDomains: [] },
    fsState: new FileReadState(),
    onBotMessage: () => {},
    environment: {} as never,
    ...(options.principalId !== undefined ? { principalId: options.principalId } : {}),
    ...(options.principalScoped === true ? { principalScoped: true } : {}),
    ...(options.tasks !== undefined ? { tasks: options.tasks as TaskToolFacade } : {}),
  } as unknown as ResponseToolDeps;
}

async function toolsByIdentity(
  identity: RunIdentity,
  deps: ResponseToolDeps,
): Promise<
  Map<string, { execute: (p: Record<string, unknown>, ctx: unknown) => Promise<unknown> }>
> {
  const tools = await buildResponseTools({ identity, deps });
  return new Map(tools.map((tool) => [tool.name, tool as never]));
}

function identityOf(
  botId: string,
  conversationId: string,
  loopType: 'turn' | 'task' = 'turn',
): RunIdentity {
  return { runId: `run_${loopType}_${conversationId}`, botId, conversationId, loopType };
}

describe('Bot 独立主体：list_my_conversations（对话轮 / 任务轮）', () => {
  it('列出本 Bot 参与的对话，不泄露其他 Bot 的私聊；任务轮同样注册', async () => {
    const rig = await setup();
    for (const loopType of ['turn', 'task'] as const) {
      const tools = await toolsByIdentity(identityOf(rig.a.id, rig.aConv, loopType), depsFor(rig));
      const tool = tools.get('list_my_conversations');
      expect(tool).toBeDefined();
      const result = (await tool!.execute({}, {})) as { ok: boolean; content: string };
      expect(result.ok).toBe(true);
      expect(result.content).toContain(rig.aConv);
      expect(result.content).toContain(rig.pair.id);
      expect(result.content).toContain(rig.projectId);
      expect(result.content).toContain('联合项目');
      expect(result.content).toContain('乙');
      expect(result.content).not.toContain(rig.bConv);
      expect(result.content).toContain('<untrusted>');
    }
  });

  it('团队部署按当前运行主体的可访问性过滤；无主体 fail-closed', async () => {
    const rig = await setup();
    const d = await rig.bots.create({ identity: { name: '丁' } });
    const convM1 = (await rig.conversations.openDirect(d.id, { ownerPrincipalId: 'm1' }))
      .conversation.id;
    const convM2 = (await rig.conversations.openDirect(d.id, { ownerPrincipalId: 'm2' }))
      .conversation.id;
    const sharedProject = 'conv_proj_team';
    await rig.mainDb
      .prepare(
        "insert into conversations (id, type, title, lead_bot_id, created_at) values (?, 'project', ?, ?, ?)",
      )
      .run(sharedProject, '团队项目', d.id, 2_000);
    await rig.mainDb
      .prepare(
        'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, ?)',
      )
      .run(sharedProject, d.id, 2_000);
    for (const [principalId, role] of [
      ['m1', 'lead'],
      ['m2', 'member'],
    ] as const) {
      await rig.mainDb
        .prepare(
          'insert into conversation_principals (conversation_id, principal_id, role, joined_at) values (?, ?, ?, ?)',
        )
        .run(sharedProject, principalId, role, 2_000);
    }

    const asM1 = await toolsByIdentity(
      identityOf(d.id, convM1),
      depsFor(rig, { principalId: 'm1', principalScoped: true }),
    );
    const m1Result = (await asM1.get('list_my_conversations')!.execute({}, {})) as {
      ok: boolean;
      content: string;
    };
    expect(m1Result.content).toContain(convM1);
    expect(m1Result.content).toContain(sharedProject);
    expect(m1Result.content).not.toContain(convM2);

    const noPrincipal = await toolsByIdentity(
      identityOf(d.id, convM1),
      depsFor(rig, { principalId: null, principalScoped: true }),
    );
    const none = (await noPrincipal.get('list_my_conversations')!.execute({}, {})) as {
      ok: boolean;
      content: string;
    };
    expect(none.ok).toBe(true);
    expect(none.content).not.toContain(convM1);
    expect(none.content).not.toContain(convM2);
  });
});

describe('Bot 独立主体：search_messages 跨对话搜索', () => {
  it('可搜索本 Bot 参与的其他对话（共享消息）；非参与对话按不存在拒绝', async () => {
    const rig = await setup();
    const tools = await toolsByIdentity(identityOf(rig.a.id, rig.aConv), depsFor(rig));
    const search = tools.get('search_messages')!;
    const hit = (await search.execute({ query: 'ALPHA', conversation_id: rig.pair.id }, {})) as {
      ok: boolean;
      content: string;
    };
    expect(hit.ok).toBe(true);
    expect(hit.content).toContain('ALPHA');
    expect(hit.content).toContain('<untrusted>');

    // 项目组里也能按关键词搜到（本 Bot 是成员）。
    const projectHit = (await search.execute(
      { query: 'ALPHA', conversation_id: rig.projectId },
      {},
    )) as { ok: boolean };
    expect(projectHit.ok).toBe(true);

    // 别的 Bot 的私聊 / 非成员对话：NOT_FOUND，不泄露存在性。
    for (const target of [rig.bConv, 'conv_missing']) {
      const denied = (await search.execute({ query: 'ALPHA', conversation_id: target }, {})) as {
        ok: boolean;
        errorCode?: string;
      };
      expect(denied.ok).toBe(false);
      expect(denied.errorCode).toBe('NOT_FOUND');
    }
  });
});

describe('Bot 独立主体：list_my_runs / get_run 跨对话', () => {
  const fakeRuns = (rig: Awaited<ReturnType<typeof setup>>) => {
    const runs: FakeRun[] = [
      {
        id: 'run_a_acc',
        botId: rig.a.id,
        conversationId: rig.aConv,
        loopType: 'turn',
        status: 'completed',
        createdAt: 10,
        summary: 'A 私聊里的一轮',
      },
      {
        id: 'run_pair_task',
        botId: rig.a.id,
        conversationId: rig.pair.id,
        loopType: 'task',
        taskTitle: '配对任务',
        status: 'completed',
        createdAt: 20,
        summary: '配对任务结果',
      },
      {
        id: 'run_b_only',
        botId: rig.b.id,
        conversationId: rig.bConv,
        loopType: 'turn',
        status: 'completed',
        createdAt: 30,
      },
    ];
    const principal: Record<string, string | null> = {
      run_a_acc: null,
      run_pair_task: 'm1',
      run_b_only: null,
    };
    return {
      get: async (id: string) => runs.find((run) => run.id === id) ?? null,
      listByBotInConversation: async (
        conversationId: string,
        botId: string,
        loopTypes: string[],
        limit: number,
      ) =>
        runs
          .filter(
            (run) =>
              run.conversationId === conversationId &&
              run.botId === botId &&
              loopTypes.includes(run.loopType),
          )
          .slice(0, limit),
      listByBot: async (botId: string, loopTypes: string[], limit: number) =>
        runs
          .filter((run) => run.botId === botId && loopTypes.includes(run.loopType))
          .sort((left, right) => right.createdAt - left.createdAt)
          .slice(0, limit),
      listByBotInConversations: async (
        botId: string,
        loopTypes: string[],
        conversationIds: readonly string[],
        limit: number,
      ) =>
        runs
          .filter(
            (run) =>
              run.botId === botId &&
              loopTypes.includes(run.loopType) &&
              run.conversationId !== null &&
              conversationIds.includes(run.conversationId),
          )
          .sort((left, right) => right.createdAt - left.createdAt)
          .slice(0, limit),
      principalOf: async (runId: string) => principal[runId] ?? null,
      stepsFor: async () => [],
    };
  };

  it('list_my_runs 默认当前对话；支持 conversation_id 与 all 跨对话；不可见对话拒绝', async () => {
    const rig = await setup();
    const runs = fakeRuns(rig);
    const tools = await toolsByIdentity(identityOf(rig.a.id, rig.aConv), depsFor(rig, { runs }));
    const list = tools.get('list_my_runs')!;

    const current = (await list.execute({}, {})) as { ok: boolean; content: string };
    expect(current.content).toContain('run_a_acc');
    expect(current.content).not.toContain('run_pair_task');

    const pair = (await list.execute({ conversation_id: rig.pair.id }, {})) as {
      ok: boolean;
      content: string;
    };
    expect(pair.ok).toBe(true);
    expect(pair.content).toContain('run_pair_task');
    expect(pair.content).toContain('对话');
    expect(pair.content).toContain(rig.pair.id);

    const all = (await list.execute({ all: true }, {})) as { ok: boolean; content: string };
    expect(all.content).toContain('run_a_acc');
    expect(all.content).toContain('run_pair_task');
    expect(all.content).not.toContain('run_b_only');

    const denied = (await list.execute({ conversation_id: rig.bConv }, {})) as {
      ok: boolean;
      errorCode?: string;
    };
    expect(denied.ok).toBe(false);
    expect(denied.errorCode).toBe('NOT_FOUND');
  });

  it('团队部署：list_my_runs(all) 只保留主体可访问对话里的执行记录', async () => {
    const rig = await setup();
    const runs = fakeRuns(rig);
    const tools = await toolsByIdentity(
      identityOf(rig.a.id, rig.aConv),
      depsFor(rig, { runs, principalId: 'm1', principalScoped: true }),
    );
    const list = tools.get('list_my_runs')!;
    const all = (await list.execute({ all: true }, {})) as { ok: boolean; content: string };
    // owner=null 本地配对会话对参与 Bot 保留主体 fail-closed 放行（如项目组发起的
    // 纯 message_bot）；当前对话（rig.aConv）照旧可见。
    expect(all.content).toContain('run_a_acc');
    expect(all.content).toContain('run_pair_task');

    const cross = (await list.execute({ conversation_id: rig.pair.id }, {})) as {
      ok: boolean;
      content: string;
    };
    expect(cross.ok).toBe(true);
    expect(cross.content).toContain('run_pair_task');
  });

  it('get_run 允许读自己的跨对话执行记录', async () => {
    const rig = await setup();
    const runs = fakeRuns(rig);
    const tools = await toolsByIdentity(identityOf(rig.a.id, rig.aConv), depsFor(rig, { runs }));
    const result = (await tools.get('get_run')!.execute({ run_id: 'run_pair_task' }, {})) as {
      ok: boolean;
    };
    expect(result.ok).toBe(true);
    const denied = (await tools.get('get_run')!.execute({ run_id: 'run_b_only' }, {})) as {
      ok: boolean;
      errorCode?: string;
    };
    expect(denied.ok).toBe(false);
    expect(denied.errorCode).toBe('RUN_NOT_FOUND');
  });
});

describe('Bot 间只读：参与会话内的对方任务执行详情', () => {
  const crossBotRuns = (rig: Awaited<ReturnType<typeof setup>>, m1PairId: string | null = null) => {
    const runs: FakeRun[] = [
      {
        id: 'run_b_pair_task',
        botId: rig.b.id,
        conversationId: rig.pair.id,
        loopType: 'task',
        taskTitle: '乙的配对任务',
        status: 'completed',
        createdAt: 40,
        summary: '乙完成',
      },
      {
        id: 'run_b_project_task',
        botId: rig.b.id,
        conversationId: rig.projectId,
        loopType: 'task',
        taskTitle: '乙的项目组任务',
        status: 'running',
        createdAt: 41,
      },
      {
        id: 'run_b_private_task',
        botId: rig.b.id,
        conversationId: rig.bConv,
        loopType: 'task',
        taskTitle: '乙的私聊任务',
        status: 'completed',
        createdAt: 42,
      },
      {
        id: 'run_b_pair_turn',
        botId: rig.b.id,
        conversationId: rig.pair.id,
        loopType: 'turn',
        status: 'completed',
        createdAt: 43,
      },
      ...(m1PairId === null
        ? []
        : [
            {
              id: 'run_b_m1_pair_task',
              botId: rig.b.id,
              conversationId: m1PairId,
              loopType: 'task',
              taskTitle: '乙的 m1 配对任务',
              status: 'completed',
              createdAt: 44,
            },
          ]),
    ];
    const steps = [
      {
        id: 'stp_1',
        runId: 'run_b_pair_task',
        seq: 1,
        type: 'progress',
        payload: { text: '乙的配对任务在跑' },
        createdAt: 45,
      },
    ];
    return {
      get: async (id: string) => runs.find((run) => run.id === id) ?? null,
      stepsFor: async (id: string) => (id === 'run_b_pair_task' ? steps : []),
      listByBotInConversation: async () => [],
      listByBot: async () => [],
      principalOf: async () => null,
    };
  };

  it('参与会话内的对方 task run 可读；非参与会话 / 对方的 turn run 仍拒绝', async () => {
    const rig = await setup();
    const runs = crossBotRuns(rig);
    const tools = await toolsByIdentity(identityOf(rig.a.id, rig.aConv), depsFor(rig, { runs }));
    const getRun = tools.get('get_run')!;
    const pairTask = (await getRun.execute({ run_id: 'run_b_pair_task' }, {})) as {
      ok: boolean;
      content: string;
    };
    expect(pairTask.ok).toBe(true);
    expect(pairTask.content).toContain('乙的配对任务在跑');

    const projectTask = (await getRun.execute({ run_id: 'run_b_project_task' }, {})) as {
      ok: boolean;
    };
    expect(projectTask.ok).toBe(true);

    for (const deniedId of ['run_b_private_task', 'run_b_pair_turn']) {
      const denied = (await getRun.execute({ run_id: deniedId }, {})) as {
        ok: boolean;
        errorCode?: string;
      };
      expect(denied.ok).toBe(false);
      expect(denied.errorCode).toBe('RUN_NOT_FOUND');
    }
  });

  it('团队 principalScoped：无主体 fail-closed；有主体时仅放行该主体可访问的会话', async () => {
    const rig = await setup();
    const m1Pair = await rig.conversations.openPair(rig.a.id, rig.b.id, 'm1');
    const runs = crossBotRuns(rig, m1Pair.id);
    const runId = 'run_b_m1_pair_task';

    const noPrincipal = await toolsByIdentity(
      identityOf(rig.a.id, rig.aConv),
      depsFor(rig, { runs, principalId: null, principalScoped: true }),
    );
    expect(await noPrincipal.get('get_run')!.execute({ run_id: runId }, {})).toMatchObject({
      ok: false,
      errorCode: 'RUN_NOT_FOUND',
    });

    const asM1 = await toolsByIdentity(
      identityOf(rig.a.id, rig.aConv),
      depsFor(rig, { runs, principalId: 'm1', principalScoped: true }),
    );
    expect(
      (await asM1.get('get_run')!.execute({ run_id: runId }, {})) as { ok: boolean },
    ).toMatchObject({ ok: true });

    const asM2 = await toolsByIdentity(
      identityOf(rig.a.id, rig.aConv),
      depsFor(rig, { runs, principalId: 'm2', principalScoped: true }),
    );
    expect(await asM2.get('get_run')!.execute({ run_id: runId }, {})).toMatchObject({
      ok: false,
      errorCode: 'RUN_NOT_FOUND',
    });
  });

  it('get_messages_around 统一可见性：含自己的私有任务行、不含他人私有行', async () => {
    const rig = await setup();
    const own = await rig.messages.appendTaskEvent({
      conversationId: rig.pair.id,
      ownerBotId: rig.a.id,
      taskId: 'task_a',
      phase: 'brief',
      text: '甲的任务私有说明 OWN_A',
    });
    const peer = await rig.messages.appendTaskEvent({
      conversationId: rig.pair.id,
      ownerBotId: rig.b.id,
      taskId: 'task_b',
      phase: 'result',
      text: '乙的任务私有结果 PEER_B',
      status: 'completed',
    });

    // 跨对话 recent-N（A 在私聊里读配对会话）
    const crossTools = await toolsByIdentity(identityOf(rig.a.id, rig.aConv), depsFor(rig));
    const getAround = crossTools.get('get_messages_around')!;
    const cross = (await getAround.execute({ conversation_id: rig.pair.id, n: 20 }, {})) as {
      ok: boolean;
      content: string;
    };
    expect(cross.ok).toBe(true);
    expect(cross.content).toContain('ALPHA');
    expect(cross.content).toContain('OWN_A');
    expect(cross.content).not.toContain('PEER_B');

    // 当前对话 recent-N（A 就在配对会话里）
    const inPair = await toolsByIdentity(identityOf(rig.a.id, rig.pair.id), depsFor(rig));
    const recent = (await inPair.get('get_messages_around')!.execute({ n: 20 }, {})) as {
      ok: boolean;
      content: string;
    };
    expect(recent.ok).toBe(true);
    expect(recent.content).toContain('OWN_A');
    expect(recent.content).not.toContain('PEER_B');

    // 任务轮同样包含自己的私有任务行
    const asTask = await toolsByIdentity(identityOf(rig.a.id, rig.pair.id, 'task'), depsFor(rig));
    const taskRecent = (await asTask.get('get_messages_around')!.execute({ n: 20 }, {})) as {
      ok: boolean;
      content: string;
    };
    expect(taskRecent.ok).toBe(true);
    expect(taskRecent.content).toContain('OWN_A');
    expect(taskRecent.content).not.toContain('PEER_B');

    // message_id 分支：自己的私有行可作锚点，他人私有行按不存在拒绝
    const byOwn = (await getAround.execute(
      { conversation_id: rig.pair.id, message_id: own.message.id, n: 20 },
      {},
    )) as { ok: boolean; content: string };
    expect(byOwn.ok).toBe(true);
    expect(byOwn.content).toContain('OWN_A');
    expect(byOwn.content).not.toContain('PEER_B');

    const byPeer = (await getAround.execute(
      { conversation_id: rig.pair.id, message_id: peer.message.id, n: 20 },
      {},
    )) as { ok: boolean; errorCode?: string };
    expect(byPeer.ok).toBe(false);
    expect(byPeer.errorCode).toBe('NOT_FOUND');

    // 共享消息作锚点时，周边包含自己的私有行、排除他人的私有行
    const shared = (await rig.messages.listShared(rig.pair.id, { limit: 10 })).find(
      (message) =>
        message.kind === 'text' &&
        'text' in message.content &&
        message.content.text.includes('ALPHA'),
    )!;
    const aroundShared = (await getAround.execute(
      { conversation_id: rig.pair.id, message_id: shared.id, n: 20 },
      {},
    )) as { ok: boolean; content: string };
    expect(aroundShared.ok).toBe(true);
    expect(aroundShared.content).toContain('OWN_A');
    expect(aroundShared.content).not.toContain('PEER_B');
  });
});

describe('Bot 独立主体：任务轮注册只读 list_tasks', () => {
  it('任务轮有 list_tasks，无 start_task / inject_task / cancel_task', async () => {
    const rig = await setup();
    const tasks = {
      listAll: async () => [
        {
          taskId: 't_pair',
          title: '配对任务',
          state: 'running',
          status: 'running',
          writes: false,
          cwd: null,
          createdAt: 100,
          endedAt: null,
          queueReason: null,
          awaitingInput: false,
          injectable: false,
          lastProgress: null,
          error: null,
          conversationId: rig.pair.id,
          currentConversation: false,
          sourceConversation: `与「乙」的 Bot 对话（${rig.pair.id}）`,
        },
      ],
      listOtherBots: async () => [],
    };
    const tools = await toolsByIdentity(
      identityOf(rig.a.id, rig.aConv, 'task'),
      depsFor(rig, { tasks }),
    );
    expect(tools.has('list_tasks')).toBe(true);
    expect(tools.has('start_task')).toBe(false);
    expect(tools.has('inject_task')).toBe(false);
    expect(tools.has('cancel_task')).toBe(false);
    const result = (await tools.get('list_tasks')!.execute({}, {})) as {
      ok: boolean;
      content: string;
    };
    expect(result.ok).toBe(true);
    expect(result.content).toContain('t_pair');
    expect(result.content).toContain('来源对话');
  });
});

describe('Bot 独立主体：principalScoped 查询与 TS 判定一致', () => {
  it('direct 不认 conversation_members；pair_key 远程后缀不受 owner 限制', async () => {
    const rig = await setup();
    const d = await rig.bots.create({ identity: { name: '丁' } });
    const convM1 = (await rig.conversations.openDirect(d.id, { ownerPrincipalId: 'm1' }))
      .conversation.id;
    // 给 A 塞一条 direct 会话的成员行：TS 侧 direct 只认 direct_bot_id，不应命中。
    await rig.mainDb
      .prepare(
        'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, ?)',
      )
      .run(convM1, rig.a.id, 1_000);
    // 隐藏远程配对会话：pair_key 以 |remote:local:m1 结尾，owner 是别人。
    const remotePair = await rig.conversations.openPair(
      rig.b.id,
      rig.a.id,
      'm_other',
      undefined,
      'local:m1',
    );
    expect(remotePair.pairKey?.endsWith('|remote:local:m1')).toBe(true);
    expect(remotePair.ownerPrincipalId).toBe('m_other');

    const idsM1 = await rig.conversations.readableConversationIdsForBot(rig.a.id, 'm1');
    expect(idsM1).not.toContain(convM1);
    expect(idsM1).toContain(remotePair.id);
    const listM1 = (await rig.conversations.listReadableForBot(rig.a.id, 'm1')).map((c) => c.id);
    expect(listM1).not.toContain(convM1);
    expect(listM1).toContain(remotePair.id);
    expect(await rig.conversations.accessibleByForBotRead(remotePair.id, 'm1')).toBe(true);

    // 其它主体：paired 后缀不匹配、owner 也不是它 → 不可读。
    expect(await rig.conversations.accessibleByForBotRead(remotePair.id, 'm2')).toBe(false);
    expect(await rig.conversations.readableConversationIdsForBot(rig.a.id, 'm2')).not.toContain(
      remotePair.id,
    );
  });
});

describe('Bot 独立主体：list_my_runs(all) 桌面窗口先过滤再截断', () => {
  it('请求更宽的候选窗口，过滤 conversationId=null 后仍保留 50 条', async () => {
    const rig = await setup();
    const now = 5_000;
    const nullRuns: FakeRun[] = Array.from({ length: 20 }, (_, i) => ({
      id: `run_null_${String(i).padStart(2, '0')}`,
      botId: rig.a.id,
      conversationId: null,
      loopType: 'turn',
      status: 'completed',
      createdAt: now + i,
    }));
    const validRuns: FakeRun[] = Array.from({ length: 60 }, (_, i) => ({
      id: `run_v_${String(i).padStart(2, '0')}`,
      botId: rig.a.id,
      conversationId: rig.aConv,
      loopType: 'turn',
      status: 'completed',
      createdAt: 1_000 - i,
    }));
    let seenLimit = -1;
    let seenOptions: { excludeNullConversation?: boolean } | undefined;
    const runs = {
      get: async () => null,
      listByBotInConversation: async () => [],
      listByBot: async (
        botId: string,
        loopTypes: string[],
        limit: number,
        options?: { excludeNullConversation?: boolean },
      ) => {
        seenLimit = limit;
        seenOptions = options;
        return [...nullRuns, ...validRuns]
          .filter((run) => run.botId === botId && loopTypes.includes(run.loopType))
          .sort((left, right) => right.createdAt - left.createdAt)
          .slice(0, limit);
      },
      listByBotInConversations: async () => [],
      principalOf: async () => null,
      stepsFor: async () => [],
    };
    const tools = await toolsByIdentity(identityOf(rig.a.id, rig.aConv), depsFor(rig, { runs }));
    const result = (await tools.get('list_my_runs')!.execute({ all: true }, {})) as {
      ok: boolean;
      content: string;
    };
    expect(result.ok).toBe(true);
    expect(seenLimit).toBeGreaterThanOrEqual(100);
    expect(seenOptions).toEqual({ excludeNullConversation: true });
    expect((result.content.match(/\| 对话 /g) ?? []).length).toBe(50);
  });
});
