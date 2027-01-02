import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { OKR_KEY_RESULTS_MAX, botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';
import { buildOkrTools, type OkrToolFacade } from '../../src/tools/okr-tools.js';
import { buildSystemPrompt } from '../../src/agent/context/system-prompt.js';
import { CLASSIFIED_BUILTIN_TOOLS, effectClassOf } from '../../src/agent/effects/classify.js';
import { READ_ONLY_TOOLS, toolAnnotations } from '../../src/agent/external/capabilities.js';
import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { createSqliteDatabase, type Database } from '../../src/data/index.js';
import { OkrStore } from '../../src/okr/okr-store.js';
import { OkrService } from '../../src/okr/okr-service.js';

/**
 * Bot OKR 工具（所有 Bot、对话轮与任务轮）：参数校验、facade 调用（botId 取
 * identity、主体归属）、<untrusted> 包裹、错误映射，以及 <okr_rules> 提示词段门控。
 */

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const dir = mkdtempSync(path.join(tmpdir(), 'okr-tools-'));
const openDbs: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) closeDatabase(db);
});
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

function makeRig() {
  const raw = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  openDbs.push(raw);
  runMigrations(raw, migrationsUrl('main'));
  const db: Database = createSqliteDatabase(raw);
  let now = 1_760_000_000_000;
  const clock = {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
  const events: Array<{ event: string; payload: unknown }> = [];
  const service = new OkrService({
    store: new OkrStore(db, clock),
    clock,
    logger,
    publish: (event, payload) => events.push({ event, payload }),
  });
  const facade: OkrToolFacade = {
    list: async (input) => service.list(input),
    create: async (input) => service.create(input),
    update: async (goalId, patch, ownerPrincipalId, botId) =>
      service.update(goalId, patch, ownerPrincipalId, botId),
    delete: async (goalId, ownerPrincipalId, botId) =>
      service.delete(goalId, ownerPrincipalId, botId),
    addKeyResult: async (goalId, title, ownerPrincipalId, botId) =>
      service.addKeyResult(goalId, title, ownerPrincipalId, botId),
    updateKeyResult: async (keyResultId, patch, ownerPrincipalId, botId) =>
      service.updateKeyResult(keyResultId, patch, ownerPrincipalId, botId),
    deleteKeyResult: async (keyResultId, ownerPrincipalId, botId) =>
      service.deleteKeyResult(keyResultId, ownerPrincipalId, botId),
  };
  return { raw, db, service, facade, clock, events };
}

function toolsFor(
  rig: ReturnType<typeof makeRig>,
  options: {
    botId?: string | null;
    conversationId?: string | null;
    principalId?: string | null;
  } = {},
) {
  return buildOkrTools({
    identity: {
      runId: 'run_1',
      botId: options.botId === undefined ? 'bot_dev' : options.botId,
      conversationId: options.conversationId === undefined ? 'conv_1' : options.conversationId,
      loopType: 'turn',
    },
    okr: rig.facade,
    ...(options.principalId !== undefined ? { principalId: options.principalId } : {}),
  });
}

async function call(
  rig: ReturnType<typeof makeRig>,
  name: string,
  params: unknown,
  options: {
    botId?: string | null;
    conversationId?: string | null;
    principalId?: string | null;
  } = {},
): Promise<{ ok: boolean; content: string; errorCode?: string }> {
  const tool = toolsFor(rig, options).find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`missing tool ${name}`);
  return (await tool.execute(
    params as never,
    { identity: { botId: options.botId ?? 'bot_dev' } } as never,
  )) as { ok: boolean; content: string; errorCode?: string };
}

function validate(tool: ReturnType<typeof toolsFor>[number], args: unknown): () => unknown {
  return () =>
    validateToolArguments(
      tool as never,
      {
        type: 'toolCall',
        id: 'call_1',
        name: tool.name,
        arguments: args,
      } as never,
    );
}

describe('okr tools registry', () => {
  it('registers seven tools for every bot with the documented names', () => {
    const rig = makeRig();
    expect(toolsFor(rig).map((tool) => tool.name)).toEqual([
      'okr_list',
      'okr_create',
      'okr_update',
      'okr_delete',
      'okr_add_key_result',
      'okr_update_key_result',
      'okr_delete_key_result',
    ]);
  });

  it('validates required parameters through the tool schema', () => {
    const tools = toolsFor(makeRig());
    const create = tools.find((tool) => tool.name === 'okr_create')!;
    expect(validate(create, {})).toThrow();
    expect(validate(create, { title: '目标' })).not.toThrow();
    expect(validate(create, { title: '目标', key_results: ['KR'] })).not.toThrow();
    const updateKr = tools.find((tool) => tool.name === 'okr_update_key_result')!;
    expect(validate(updateKr, {})).toThrow();
    expect(validate(updateKr, { key_result_id: 'okrk_1', done: true })).not.toThrow();
  });

  it('classifies effects and external read-only / destructive annotations', () => {
    for (const name of [
      'okr_list',
      'okr_create',
      'okr_update',
      'okr_delete',
      'okr_add_key_result',
      'okr_update_key_result',
      'okr_delete_key_result',
    ]) {
      expect(CLASSIFIED_BUILTIN_TOOLS).toContain(name);
    }
    expect(effectClassOf('okr_list', {})).toBe('none');
    expect(effectClassOf('okr_create', {})).toBe('local');
    expect(effectClassOf('okr_delete', {})).toBe('local');
    expect(effectClassOf('okr_update_key_result', {})).toBe('local');
    expect(READ_ONLY_TOOLS.has('okr_list')).toBe(true);
    expect(toolAnnotations('okr_list').readOnlyHint).toBe(true);
    expect(toolAnnotations('okr_delete')).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });
});

describe('okr tools behavior', () => {
  it('okr_create attributes to the running bot / principal and records the conversation', async () => {
    const rig = makeRig();
    const result = await call(
      rig,
      'okr_create',
      { title: '上线新功能', key_results: ['调研', '实现'] },
      { principalId: 'prf_a', conversationId: 'conv_9' },
    );
    expect(result.ok).toBe(true);
    expect(result.content).toContain('已创建目标');
    expect(result.content).toContain('2 个关键结果');
    const goals = (await rig.db.prepare('select * from okr_goals').all()) as Array<{
      id: string;
      bot_id: string;
      conversation_id: string | null;
      owner_principal_id: string | null;
      title: string;
    }>;
    expect(goals).toHaveLength(1);
    expect(goals[0]!.bot_id).toBe('bot_dev');
    expect(goals[0]!.conversation_id).toBe('conv_9');
    expect(goals[0]!.owner_principal_id).toBe('prf_a');
    expect(goals[0]!.title).toBe('上线新功能');
    expect(rig.events[0]!.event).toBe('okr.changed');
  });

  it('refuses to act without a bot identity', async () => {
    const rig = makeRig();
    for (const [name, params] of [
      ['okr_list', {}],
      ['okr_create', { title: '目标' }],
    ] as const) {
      const result = await call(rig, name, params, { botId: null });
      expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    }
  });

  it('rejects id-based writes targeting another bot goal / key result (single-user and team) with NOT_FOUND', async () => {
    for (const principalId of [undefined, 'prf_shared'] as const) {
      const rig = makeRig();
      const options = principalId !== undefined ? ({ principalId } as const) : ({} as const);
      const created = await call(
        rig,
        'okr_create',
        { title: 'A 的目标', key_results: ['KR A'] },
        { botId: 'bot_a', ...options },
      );
      expect(created.ok).toBe(true);
      const listed = await call(rig, 'okr_list', {}, { botId: 'bot_a', ...options });
      const goalId = /\[(okr_[A-Z0-9]+)\]/.exec(listed.content)![1]!;
      const krId = /\[(okrk_[A-Z0-9]+)\]/.exec(listed.content)![1]!;
      for (const [name, params] of [
        ['okr_update', { goal_id: goalId, title: '篡改' }],
        ['okr_delete', { goal_id: goalId }],
        ['okr_add_key_result', { goal_id: goalId, title: '越权 KR' }],
        ['okr_update_key_result', { key_result_id: krId, done: true }],
        ['okr_update_key_result', { key_result_id: krId, title: '篡改 KR' }],
        ['okr_delete_key_result', { key_result_id: krId }],
      ] as const) {
        const result = await call(rig, name, params, { botId: 'bot_b', ...options });
        expect(result).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
      }
      // The owner bot's goal is untouched.
      const still = await call(rig, 'okr_list', {}, { botId: 'bot_a', ...options });
      expect(still.content).toContain('A 的目标');
      expect(still.content).toContain('KR A');
      expect(still.content).toContain('[ ]');
      expect(still.content).not.toContain('篡改');
      expect(still.content).not.toContain('越权');
    }
  });

  it('rejects id-based writes without a bot identity', async () => {
    const rig = makeRig();
    for (const [name, params] of [
      ['okr_update', { goal_id: 'okr_1', title: 'x' }],
      ['okr_delete', { goal_id: 'okr_1' }],
      ['okr_add_key_result', { goal_id: 'okr_1', title: 'x' }],
      ['okr_update_key_result', { key_result_id: 'okrk_1', done: true }],
      ['okr_delete_key_result', { key_result_id: 'okrk_1' }],
    ] as const) {
      const result = await call(rig, name, params, { botId: null });
      expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    }
  });

  it('okr_list wraps the listing as untrusted and only shows the caller principal goals', async () => {
    const rig = makeRig();
    await call(
      rig,
      'okr_create',
      { title: '我的目标', key_results: ['KR A'] },
      {
        principalId: 'prf_a',
      },
    );
    await call(
      rig,
      'okr_create',
      { title: '别人的目标', key_results: ['KR B'] },
      {
        principalId: 'prf_b',
      },
    );
    const empty = await call(rig, 'okr_list', {}, { principalId: 'prf_c' });
    expect(empty.ok).toBe(true);
    expect(empty.content).toContain('OKR 为空');

    const result = await call(rig, 'okr_list', {}, { principalId: 'prf_a' });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('<untrusted>');
    expect(result.content).toContain('我的目标');
    expect(result.content).toContain('KR A');
    expect(result.content).toContain('[ ]');
    expect(result.content).not.toContain('别人的目标');
    // Invalid scope rejected without touching the service.
    const badScope = await call(rig, 'okr_list', { scope: 'whatever' });
    expect(badScope).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
  });

  it('updates goals / key results and auto-completes the goal when all key results are done', async () => {
    const rig = makeRig();
    await call(rig, 'okr_create', { title: '多阶段', key_results: ['第一步'] });
    const listed = await call(rig, 'okr_list', {});
    const goalId = /\[(okr_[A-Z0-9]+)\]/.exec(listed.content)![1]!;
    const krId = /\[(okrk_[A-Z0-9]+)\]/.exec(listed.content)![1]!;

    const renamed = await call(rig, 'okr_update', { goal_id: goalId, title: '改名后的目标' });
    expect(renamed).toMatchObject({ ok: true });
    expect(renamed.content).toContain(goalId);

    const added = await call(rig, 'okr_add_key_result', { goal_id: goalId, title: '第二步' });
    expect(added.ok).toBe(true);
    expect(added.content).toContain('已添加关键结果');
    const afterAdd = await call(rig, 'okr_list', {});
    const krIds = [...afterAdd.content.matchAll(/\[(okrk_[A-Z0-9]+)\]/g)].map((m) => m[1]!);
    expect(krIds).toHaveLength(2);
    const secondKrId = krIds.find((id) => id !== krId)!;

    const half = await call(rig, 'okr_update_key_result', {
      key_result_id: krId,
      done: true,
    });
    expect(half.ok).toBe(true);
    expect(half.content).toContain('进行中');
    expect(half.content).toContain('1/2');
    const done = await call(rig, 'okr_update_key_result', {
      key_result_id: secondKrId,
      done: true,
    });
    expect(done.content).toContain('已完成');
    expect(done.content).toContain('2/2');

    const listDone = await call(rig, 'okr_list', { scope: 'done' });
    expect(listDone.content).toContain('改名后的目标');
    expect(listDone.content).toContain('[x]');

    const deletedKr = await call(rig, 'okr_delete_key_result', { key_result_id: secondKrId });
    expect(deletedKr.ok).toBe(true);
    expect(deletedKr.content).toContain('已完成');

    const removed = await call(rig, 'okr_delete', { goal_id: goalId });
    expect(removed.ok).toBe(true);
    expect(removed.content).toContain('已删除目标');
    const missing = await call(rig, 'okr_delete', { goal_id: goalId });
    expect(missing).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
  });

  it('rejects invalid tool arguments with INVALID_INPUT', async () => {
    const rig = makeRig();
    for (const [name, params] of [
      ['okr_create', { title: '   ' }],
      ['okr_create', { title: 'x', key_results: 'not-array' }],
      [
        'okr_create',
        {
          title: 'x',
          key_results: Array.from({ length: OKR_KEY_RESULTS_MAX + 1 }, () => 'KR'),
        },
      ],
      ['okr_create', { title: 'x', key_results: [''] }],
      ['okr_update', { goal_id: '', title: 'x' }],
      ['okr_update', { goal_id: 'okr_1', title: '  ' }],
      ['okr_delete', { goal_id: '' }],
      ['okr_add_key_result', { goal_id: 'okr_1', title: '' }],
      ['okr_update_key_result', { key_result_id: 'okrk_1' }],
      ['okr_update_key_result', { key_result_id: 'okrk_1', done: 'yes' }],
      ['okr_update_key_result', { key_result_id: 'okrk_1', title: '  ' }],
      ['okr_delete_key_result', { key_result_id: '' }],
    ] as const) {
      const result = await call(rig, name, params);
      expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    }
  });
});

describe('<okr_rules>（按工具面门控）', () => {
  function bot(): Bot {
    return {
      id: 'bot_1',
      name: '助手',
      avatar: null,
      bio: '',
      profile: botProfileSchema.parse({
        identity: { name: '助手', bio: '' },
        persona: { personality: '' },
        role: { expertise: '' },
        boundaries: [],
        runtime: { model: '', light_model: '' },
      }),
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
    };
  }

  function conversation(): Conversation {
    return {
      id: 'conv_1',
      type: 'direct',
      title: '助手',
      directBotId: 'bot_1',
      leadBotId: null,
      parentProjectId: null,
      cardTodoId: null,
      workdirId: null,
      readOnly: false,
      summary: null,
      summaryUptoSeq: 0,
      lastSeq: 0,
      lastReadSeq: 0,
      lastMessageAt: null,
      createdAt: 0,
    } as unknown as Conversation;
  }

  it('is omitted without okr tools and present when they are injected', () => {
    const base = buildSystemPrompt({
      loop: 'task',
      bot: bot(),
      conversation: conversation(),
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
    });
    expect(base).not.toContain('<okr_rules>');

    const withoutTools = buildSystemPrompt({
      loop: 'task',
      bot: bot(),
      conversation: conversation(),
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
      availableToolNames: ['read', 'write'],
    });
    expect(withoutTools).not.toContain('<okr_rules>');

    const withTools = buildSystemPrompt({
      loop: 'turn',
      bot: bot(),
      conversation: conversation(),
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
      availableToolNames: [
        'okr_list',
        'okr_create',
        'okr_update',
        'okr_delete',
        'okr_add_key_result',
        'okr_update_key_result',
        'okr_delete_key_result',
      ],
    });
    expect(withTools).toContain('<okr_rules>');
    expect(withTools).toContain('okr_create');
    expect(withTools).toContain('okr_list');
    expect(withTools).toContain('okr_update_key_result');
    expect(withTools).toContain('多阶段任务');
    expect(withTools).toContain('OKR 提醒');
  });

  it('only names the tools that are on the surface', () => {
    const readOnly = buildSystemPrompt({
      loop: 'turn',
      bot: bot(),
      conversation: conversation(),
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
      availableToolNames: ['okr_list'],
    });
    expect(readOnly).toContain('<okr_rules>');
    expect(readOnly).toContain('okr_list');
    expect(readOnly).not.toContain('okr_create');
    expect(readOnly).not.toContain('okr_delete');
  });
});
