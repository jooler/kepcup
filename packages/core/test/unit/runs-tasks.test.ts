import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { runSchema } from '@kepcup/shared';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { RunsService } from '../../src/domain/runs.js';
import type { Clock } from '../../src/infra/clock.js';
import { runsVersionsAfter } from '../support/migration-versions.js';

/** D75 W0：runs 任务字段读写与任务查询（docs/design/30 §3.4、§3.2）。 */

const dir = mkdtempSync(path.join(tmpdir(), 'runs-tasks-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function withRuns(
  fn: (runs: RunsService, db: SqliteDatabase) => void | Promise<void>,
): Promise<void> {
  const db = openDatabase({
    path: path.join(dir, `runs-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.runsDb),
  });
  runMigrations(db, migrationsUrl('runs'));
  let tick = 0;
  const clock: Clock = { now: () => 1_000_000 + tick++ };
  try {
    await fn(new RunsService(createSqliteDatabase(db), clock), db);
  } finally {
    closeDatabase(db);
  }
}

async function createTask(
  runs: RunsService,
  overrides: Partial<Parameters<RunsService['create']>[0]> = {},
) {
  return await runs.create({
    botId: 'bot_x',
    conversationId: 'conv_a',
    loopType: 'task',
    triggerReason: null,
    triggerMessageIds: [],
    taskTitle: '补测试',
    taskWrites: true,
    taskCwd: '/ws/conv_a',
    originRunId: 'run_turn1',
    ...overrides,
  });
}

describe('runs 任务字段', () => {
  it('create 写入任务字段（submitted = queued），读回映射正确并通过 runSchema', () => {
    withRuns(async (runs, db) => {
      const task = await createTask(runs, { continuedFromRunIds: ['run_prev'] });
      expect(task).toMatchObject({
        loopType: 'task',
        status: 'queued',
        taskTitle: '补测试',
        taskWrites: true,
        taskCwd: '/ws/conv_a',
        originRunId: 'run_turn1',
        resultConsumedAt: null,
        awaitingInput: false,
        background: false,
        continuedFromRunIds: ['run_prev'],
      });
      expect(runSchema.parse(task)).toEqual(task);
      const readOnly = await createTask(runs, { taskWrites: false });
      expect(readOnly.taskWrites).toBe(false);
      // D123: undeclared write domains read back as null (whole cwd via taskWrites).
      expect(readOnly.taskWriteDomains).toBeNull();
      const scoped = await createTask(runs, {
        taskWrites: true,
        taskWriteDomains: ['apps/renderer/**', 'docs/**'],
      });
      expect(scoped.taskWriteDomains).toEqual(['apps/renderer/**', 'docs/**']);
      expect(runSchema.parse(scoped).taskWriteDomains).toEqual(['apps/renderer/**', 'docs/**']);
      // A corrupt declaration is not "undeclared": enforcement must fail closed.
      db.prepare('update runs set task_write_domains = ? where id = ?').run('not-json', scoped.id);
      const corrupt = (await runs.get(scoped.id))!;
      expect(corrupt.taskWriteDomains).toBeNull();
      expect(corrupt.taskWriteDomainsCorrupt).toBe(true);
      db.prepare('update runs set task_write_domains = ? where id = ?').run(
        '["apps/**",5]',
        scoped.id,
      );
      expect((await runs.get(scoped.id))!.taskWriteDomainsCorrupt).toBe(true);
    });
  });

  it('非任务 run 的任务字段为 null / false（行为不变）', () => {
    withRuns(async (runs) => {
      const run = await runs.create({
        botId: 'bot_x',
        conversationId: 'conv_a',
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: ['msg_1'],
      });
      expect(run).toMatchObject({
        taskTitle: null,
        taskWrites: null,
        taskCwd: null,
        taskWriteDomains: null,
        originRunId: null,
        resultConsumedAt: null,
        awaitingInput: false,
        continuedFromRunIds: [],
      });
      // An unrelated update keeps them untouched.
      expect(await runs.update(run.id, { status: 'running' })).toMatchObject({
        taskWrites: null,
        resultConsumedAt: null,
        awaitingInput: false,
      });
    });
  });

  it('background：缺省 false，create / update / 映射往返（D153）', () => {
    withRuns(async (runs, db) => {
      const foreground = await createTask(runs);
      expect(foreground.background).toBe(false);
      const background = await createTask(runs, { background: true });
      expect(background.background).toBe(true);
      expect(runSchema.parse(background)).toEqual(background);

      // update 可置位 / 清除；未触及的补丁保持原值。
      expect((await runs.update(background.id, { background: false })).background).toBe(false);
      expect((await runs.update(foreground.id, { background: true })).background).toBe(true);
      expect((await runs.update(foreground.id, { summary: 'still background' })).background).toBe(
        true,
      );
      expect((await runs.getOrThrow(foreground.id)).background).toBe(true);
      const raw = db.prepare('select background from runs where id = ?').get(foreground.id) as {
        background: number;
      };
      expect(raw.background).toBe(1);
    });
  });

  it('update 支持 resultConsumedAt / awaitingInput，未触及的补丁保持原值', () => {
    withRuns(async (runs) => {
      const task = await createTask(runs);
      expect(
        (await runs.update(task.id, { status: 'running', awaitingInput: true })).awaitingInput,
      ).toBe(true);
      // Untouched patch keeps awaitingInput.
      expect((await runs.update(task.id, { summary: 's' })).awaitingInput).toBe(true);
      expect((await runs.update(task.id, { awaitingInput: false })).awaitingInput).toBe(false);
      const done = await runs.update(task.id, { status: 'completed' });
      expect(done.resultConsumedAt).toBeNull();
      expect((await runs.update(task.id, { resultConsumedAt: 42 })).resultConsumedAt).toBe(42);
      expect((await runs.update(task.id, { summary: 't' })).resultConsumedAt).toBe(42);
      expect((await runs.update(task.id, { resultConsumedAt: null })).resultConsumedAt).toBeNull();
      expect(await runs.getOrThrow(task.id)).toMatchObject({
        taskTitle: '补测试',
        taskWrites: true,
        originRunId: 'run_turn1',
      });
    });
  });

  it('dismissFailure 把失败标成已读，后续 update 不冲掉；非失败与缺失不动', () => {
    withRuns(async (runs) => {
      const turn = await runs.create({
        botId: 'bot_x',
        conversationId: 'conv_a',
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: ['msg_1'],
      });
      const failed = await runs.update(turn.id, {
        status: 'failed',
        error: '429 quota',
        errorReason: 'quota',
        setup: { kind: 'main-model' },
      });
      expect(failed.failureDismissed).toBeUndefined();

      const dismissed = await runs.dismissFailure(failed.id);
      expect(dismissed).not.toBeNull();
      expect(dismissed).toMatchObject({
        status: 'failed',
        error: '429 quota',
        errorReason: 'quota',
        setup: { kind: 'main-model' },
        failureDismissed: true,
      });
      expect(runSchema.parse(dismissed!)).toMatchObject({ failureDismissed: true });
      expect((await runs.dismissFailure(failed.id))?.failureDismissed).toBe(true);

      const patched = await runs.update(failed.id, { summary: 'noted' });
      expect(patched.failureDismissed).toBe(true);
      expect(patched.error).toBe('429 quota');
      expect(patched.errorReason).toBe('quota');
      expect(patched.setup).toEqual({ kind: 'main-model' });

      const running = await runs.create({
        botId: 'bot_x',
        conversationId: 'conv_a',
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: ['msg_2'],
      });
      expect((await runs.dismissFailure(running.id))?.failureDismissed).toBeUndefined();
      expect(await runs.dismissFailure('missing')).toBeNull();
    });
  });
});

describe('任务查询', () => {
  it('listTasks 只含 loop_type=task，按对话 / Bot / 状态过滤，先建先出', () => {
    withRuns(async (runs) => {
      await runs.create({
        botId: 'bot_x',
        conversationId: 'conv_a',
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: [],
      });
      const t1 = await createTask(runs);
      const t2 = await createTask(runs, { botId: 'bot_y' });
      const t3 = await createTask(runs, { conversationId: 'conv_b' });
      await runs.update(t2.id, { status: 'running' });
      await runs.update(t3.id, { status: 'completed' });

      expect((await runs.listTasks()).map((r) => r.id)).toEqual([t1.id, t2.id, t3.id]);
      expect((await runs.listTasks({ conversationId: 'conv_a' })).map((r) => r.id)).toEqual([
        t1.id,
        t2.id,
      ]);
      expect((await runs.listTasks({ botId: 'bot_y' })).map((r) => r.id)).toEqual([t2.id]);
      expect((await runs.listTasks({ statuses: ['queued', 'running'] })).map((r) => r.id)).toEqual([
        t1.id,
        t2.id,
      ]);
      expect(
        (
          await runs.listTasks({ conversationId: 'conv_a', botId: 'bot_x', statuses: ['queued'] })
        ).map((r) => r.id),
      ).toEqual([t1.id]);
      expect(await runs.listTasks({ statuses: [] })).toEqual([]);
    });
  });

  it('listTasksByConversationsRecent：一组会话内的任务，最新在前、截断到 limit，空集合为空', () => {
    withRuns(async (runs) => {
      const a1 = await createTask(runs, { conversationId: 'conv_a' });
      const b1 = await createTask(runs, { conversationId: 'conv_b' });
      const outside = await createTask(runs, { conversationId: 'conv_out' });
      // 非任务 run 不进结果。
      await runs.create({
        botId: 'bot_x',
        conversationId: 'conv_a',
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: [],
      });
      // created_at 由 clock 递增，后建的在最前。
      expect(
        (await runs.listTasksByConversationsRecent(['conv_a', 'conv_b'], 10)).map((r) => r.id),
      ).toEqual([b1.id, a1.id]);
      expect((await runs.listTasksByConversationsRecent(['conv_a'], 10)).map((r) => r.id)).toEqual([
        a1.id,
      ]);
      expect(
        (await runs.listTasksByConversationsRecent(['conv_a', 'conv_b'], 1)).map((r) => r.id),
      ).toEqual([b1.id]);
      expect(await runs.listTasksByConversationsRecent([], 10)).toEqual([]);
      expect(await runs.listTasksByConversationsRecent(['conv_none'], 10)).toEqual([]);
      expect(outside.id).not.toBe(a1.id);
    });
  });

  it('listActiveTaskBots 只算前台活跃任务，后台任务仍参与执行与对账（D153）', () => {
    withRuns(async (runs) => {
      const foreground = await createTask(runs);
      await runs.update(foreground.id, { status: 'running' });
      const background = await createTask(runs, { background: true });
      await runs.update(background.id, { status: 'running' });
      const done = await createTask(runs);
      await runs.update(done.id, { status: 'completed' });

      // 左栏徽标不因后台任务增加。
      expect(await runs.listActiveTaskBots()).toEqual([{ taskId: foreground.id, botId: 'bot_x' }]);
      // 静默不改变执行 / 对账：后台任务仍是未结算任务。
      expect((await runs.listNonTerminalTasks()).map((r) => r.id)).toEqual([
        foreground.id,
        background.id,
      ]);
    });
  });

  it('listNonTerminalTasks / listUnconsumedTerminalTasks', () => {
    withRuns(async (runs) => {
      // Non-task active / terminal runs never show up.
      const response = await runs.create({
        botId: 'bot_x',
        conversationId: 'conv_a',
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: [],
      });
      const doneResponse = await runs.create({
        botId: 'bot_x',
        conversationId: 'conv_a',
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: [],
      });
      await runs.update(doneResponse.id, { status: 'completed' });
      expect(response.status).toBe('queued');

      const queued = await createTask(runs);
      const running = await createTask(runs);
      const waiting = await createTask(runs);
      const completed = await createTask(runs);
      const failed = await createTask(runs);
      const consumed = await createTask(runs);
      const interrupted = await createTask(runs);
      await runs.update(running.id, { status: 'running' });
      await runs.update(waiting.id, { status: 'waiting_lease' });
      await runs.update(completed.id, { status: 'completed' });
      await runs.update(failed.id, { status: 'failed' });
      await runs.update(consumed.id, { status: 'cancelled', resultConsumedAt: 5 });
      await runs.update(interrupted.id, { status: 'interrupted' });

      expect((await runs.listNonTerminalTasks()).map((r) => r.id)).toEqual([
        queued.id,
        running.id,
        waiting.id,
      ]);
      expect((await runs.listUnconsumedTerminalTasks()).map((r) => r.id)).toEqual([
        completed.id,
        failed.id,
        interrupted.id,
      ]);
    });
  });
});

describe('listByBotInConversation（list_my_runs 的窗口）', () => {
  it('在 SQL 里按 Bot 与 loop_type 过滤：别人的 run 不挤占本 Bot 的窗口', () => {
    withRuns(async (runs) => {
      const mine = await createTask(runs, { botId: 'bot_x' });
      const turn = await runs.create({
        botId: 'bot_x',
        conversationId: 'conv_a',
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: [],
      });
      // 之后到达的 25 条：别的 Bot 的 run 与本 Bot 的后台 run，足以占满对话级 LIMIT 20。
      for (let i = 0; i < 20; i += 1) await createTask(runs, { botId: 'bot_y' });
      for (let i = 0; i < 5; i += 1) {
        await runs.create({
          botId: 'bot_x',
          conversationId: 'conv_a',
          loopType: 'background',
          triggerReason: null,
          triggerMessageIds: [],
        });
      }
      // 别的对话的同 Bot run 也不进来。
      await createTask(runs, { botId: 'bot_x', conversationId: 'conv_b' });

      const listed = await runs.listByBotInConversation('conv_a', 'bot_x', ['turn', 'task'], 20);
      expect(listed.map((r) => r.id).sort()).toEqual([mine.id, turn.id].sort());
      expect(await runs.listByBotInConversation('conv_a', 'bot_x', [], 20)).toEqual([]);
      expect(
        await runs.listByBotInConversation('conv_a', 'bot_x', ['turn', 'task'], 1),
      ).toHaveLength(1);
    });
  });
});

describe('listByBot（list_my_runs all 的 SQL 窗口）', () => {
  it('按 Bot 与 loop_type 跨全部对话取最近执行记录；别人的 run 不占窗口', () => {
    withRuns(async (runs) => {
      const mineA = await createTask(runs, { botId: 'bot_x', conversationId: 'conv_a' });
      const mineB = await runs.create({
        botId: 'bot_x',
        conversationId: 'conv_b',
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: [],
      });
      await createTask(runs, { botId: 'bot_y', conversationId: 'conv_a' });
      const listed = await runs.listByBot('bot_x', ['turn', 'task'], 20);
      expect(listed.map((run) => run.id).sort()).toEqual([mineA.id, mineB.id].sort());
      expect(await runs.listByBot('bot_x', [], 20)).toEqual([]);
      expect(await runs.listByBot('bot_x', ['turn', 'task'], 1)).toHaveLength(1);
    });
  });

  it('excludeNullConversation 在 SQL 侧过滤：null 行再多也不挤占有对话的窗口', () => {
    withRuns(async (runs) => {
      const validA = await createTask(runs, { botId: 'bot_x', conversationId: 'conv_a' });
      const validB = await runs.create({
        botId: 'bot_x',
        conversationId: 'conv_b',
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: [],
      });
      // 更晚的 120 条 conversation_id=NULL 行：不过滤时会占满 limit=50 窗口。
      for (let i = 0; i < 120; i += 1) {
        await runs.create({
          botId: 'bot_x',
          conversationId: null,
          loopType: 'task',
          triggerReason: null,
          triggerMessageIds: [],
        });
      }
      const listed = await runs.listByBot('bot_x', ['turn', 'task'], 50, {
        excludeNullConversation: true,
      });
      expect(listed.map((run) => run.id).sort()).toEqual([validA.id, validB.id].sort());
      const unfiltered = await runs.listByBot('bot_x', ['turn', 'task'], 50);
      expect(unfiltered).toHaveLength(50);
      expect(unfiltered.every((run) => run.conversationId === null)).toBe(true);
    });
  });
});

describe('listByBotInConversations（分块合并的同毫秒排序）', () => {
  it('同毫秒按 id 降序合并，与 SQL order by created_at desc, id desc 一致', () => {
    withRuns(async (runs, db) => {
      const first = await createTask(runs, { botId: 'bot_x', conversationId: 'conv_a' });
      const second = await createTask(runs, { botId: 'bot_x', conversationId: 'conv_b' });
      db.prepare('update runs set created_at = ? where id in (?, ?)').run(
        1_234_567,
        first.id,
        second.id,
      );
      const expected = [first.id, second.id].sort().reverse();
      // 把两个对话 id 分到不同分块（CHUNK_SIZE=500）以触发跨块合并排序。
      const ids = [
        'conv_a',
        ...Array.from({ length: 500 }, (_, index) => `conv_filler_${index}`),
        'conv_b',
      ];
      const listed = await runs.listByBotInConversations('bot_x', ['turn', 'task'], ids, 50);
      expect(listed.map((run) => run.id)).toEqual(expected);
      // 单块 SQL 的排序口径与合并结果一致。
      const singleChunk = await runs.listByBotInConversations(
        'bot_x',
        ['turn', 'task'],
        ['conv_a', 'conv_b'],
        50,
      );
      expect(singleChunk.map((run) => run.id)).toEqual(expected);
    });
  });
});

describe('turnBotIdsTriggeredBy（D90：群里谁接了那条派发）', () => {
  const turn = async (
    runs: RunsService,
    overrides: Partial<Parameters<RunsService['create']>[0]> = {},
  ) =>
    runs.create({
      botId: 'bot_a',
      conversationId: 'conv_g',
      loopType: 'turn',
      triggerReason: 'routed',
      triggerMessageIds: [],
      ...overrides,
    });

  it('按触发消息 id 找对话轮的 Bot：只认对话轮、只认本对话、去重并按先后；合批的 parts 里的也算', () => {
    withRuns(async (runs) => {
      await turn(runs, { botId: 'bot_a', triggerMessageIds: ['msg_1'] });
      await turn(runs, { botId: 'bot_b', triggerMessageIds: ['msg_1', 'msg_2'] });
      await turn(runs, { botId: 'bot_a', triggerMessageIds: ['msg_1'] });
      // 合批：msg_1 只在 parts 里。
      await turn(runs, {
        botId: 'bot_c',
        triggerMessageIds: ['msg_9'],
        triggerParts: [
          { reason: 'task', messageIds: ['msg_9'] },
          { reason: 'routed', messageIds: ['msg_1'] },
        ],
      });
      // 不算：别的消息、别的对话、任务、id 只是前缀相同（msg_10 ≠ msg_1）。
      await turn(runs, { botId: 'bot_x', triggerMessageIds: ['msg_2'] });
      await turn(runs, {
        botId: 'bot_y',
        conversationId: 'conv_other',
        triggerMessageIds: ['msg_1'],
      });
      await turn(runs, { botId: 'bot_z', loopType: 'task', triggerMessageIds: ['msg_1'] });
      await turn(runs, { botId: 'bot_w', triggerMessageIds: ['msg_10'] });
      expect(await runs.turnBotIdsTriggeredBy('conv_g', 'msg_1')).toEqual([
        'bot_a',
        'bot_b',
        'bot_c',
      ]);
      expect(await runs.turnBotIdsTriggeredBy('conv_g', 'msg_404')).toEqual([]);
    });
  });
});

function migrationsUpTo(maxVersion: number): string {
  const source = migrationsUrl('runs');
  const target = mkdtempSync(path.join(dir, 'migrations-runs-'));
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    if (!/^\d{4}_.*\.sql$/.test(name)) continue;
    if (Number(name.slice(0, 4)) > maxVersion) continue;
    copyFileSync(path.join(source, name), path.join(target, name));
  }
  return target;
}

describe('runs 0015 task_write_domains 迁移', () => {
  it('0014 库升级：新增列取 NULL，既有行保留', () => {
    const db = openDatabase({
      path: path.join(dir, `runs-migration-${Math.random().toString(36).slice(2, 8)}.db`),
      key: deriveKey(Buffer.alloc(32, 11), KEY_INFO.runsDb),
    });
    runMigrations(db, migrationsUpTo(14));
    db.exec(
      "insert into runs (id, bot_id, conversation_id, loop_type, status, task_title, task_writes, task_cwd, created_at) values ('run_scoped', 'bot_x', 'conv_a', 'task', 'completed', '写域任务', 1, '/proj/root', 1)",
    );

    const applied = runMigrations(db, migrationsUrl('runs'));
    expect(applied.map((m) => m.version)).toEqual(runsVersionsAfter(14));
    expect(
      db.prepare('select task_write_domains from runs where id = ?').get('run_scoped'),
    ).toEqual({
      task_write_domains: null,
    });

    const columns = db.prepare('pragma table_info(runs)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toContain('task_write_domains');
    closeDatabase(db);
  });
});

describe('runs 0016 任务失败自动重试列', () => {
  it('0015 库升级：新增两列取默认值，既有行保留', () => {
    const db = openDatabase({
      path: path.join(dir, `runs-retry-migration-${Math.random().toString(36).slice(2, 8)}.db`),
      key: deriveKey(Buffer.alloc(32, 12), KEY_INFO.runsDb),
    });
    runMigrations(db, migrationsUpTo(15));
    db.exec(
      "insert into runs (id, bot_id, conversation_id, loop_type, status, task_title, task_writes, task_cwd, created_at) values ('run_retry_old', 'bot_x', 'conv_a', 'task', 'completed', '重试任务', 0, '/proj/root', 1)",
    );

    const applied = runMigrations(db, migrationsUrl('runs'));
    expect(applied.map((m) => m.version)).toEqual(runsVersionsAfter(15));
    expect(
      db
        .prepare('select task_retry_attempts, task_retry_at from runs where id = ?')
        .get('run_retry_old'),
    ).toEqual({ task_retry_attempts: 0, task_retry_at: null });

    const columns = db.prepare('pragma table_info(runs)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toContain('task_retry_attempts');
    expect(columns.map((column) => column.name)).toContain('task_retry_at');
    closeDatabase(db);
  });

  it('update 的 taskRetryAttempts / taskRetryAt 按「未提供即保留」合并，taskRetryAt 可写 null 清除', () => {
    withRuns(async (runs) => {
      const task = await createTask(runs);
      // 入账：写回 queued + 退避计划。
      const requeued = await runs.update(task.id, {
        status: 'queued',
        taskRetryAttempts: 1,
        taskRetryAt: 1_999_000,
        lastProgress: '第 1 次执行失败，约 1 分钟后自动重试',
      });
      expect(requeued.taskRetryAttempts).toBe(1);
      expect(requeued.taskRetryAt).toBe(1_999_000);
      // 与重试无关的 patch 不碰两列（即使值为 null 的字段也不会误清）。
      const untouched = await runs.update(task.id, {
        lastProgress: '仍在执行',
        resultConsumedAt: null,
      });
      expect(untouched.taskRetryAttempts).toBe(1);
      expect(untouched.taskRetryAt).toBe(1_999_000);
      // 状态流转（running）保留计数；重启前的行同样如此。
      const running = await runs.update(task.id, { status: 'running' });
      expect(running.taskRetryAttempts).toBe(1);
      expect(running.taskRetryAt).toBe(1_999_000);
      // 显式 null 清除退避计时（重新启动 / 终态结算），计数保留。
      const cleared = await runs.update(task.id, { taskRetryAt: null });
      expect(cleared.taskRetryAttempts).toBe(1);
      expect(cleared.taskRetryAt).toBeNull();
    });
  });
});

describe('run_steps 分页与类型过滤', () => {
  it('stepsPage 返回页、类型计数、nextSeq 与 remaining；stepsForTypes 跳过 request', () => {
    withRuns(async (runs) => {
      const task = await createTask(runs);
      const types = ['assistant', 'progress', 'tool_call', 'tool_result', 'assistant'] as const;
      for (const type of types) {
        await runs.appendStep({ runId: task.id, type, payload: { type } });
      }
      const page = await runs.stepsPage(task.id, 1, 2);
      expect(page.total).toBe(5);
      expect(page.steps.map((step) => step.seq)).toEqual([1, 2]);
      expect(page.nextSeq).toBe(3);
      expect(page.remaining).toBe(2);
      expect(page.counts).toEqual([
        { type: 'assistant', count: 2 },
        { type: 'progress', count: 1 },
        { type: 'tool_call', count: 1 },
        { type: 'tool_result', count: 1 },
      ]);

      const textSteps = await runs.stepsForTypes(task.id, ['assistant', 'progress']);
      expect(textSteps.map((step) => step.type)).toEqual(['assistant', 'progress', 'assistant']);
    });
  });

  it('stepsFor includeRequest:false 跳过 request；超限 request 读取时以占位替代', () => {
    withRuns(async (runs) => {
      const task = await createTask(runs);
      await runs.appendStep({
        runId: task.id,
        type: 'request',
        payload: { messages: [{ role: 'user', content: '正常请求' }] },
      });
      await runs.appendStep({ runId: task.id, type: 'assistant', payload: { text: '回复' } });
      await runs.appendStep({
        runId: task.id,
        type: 'request',
        payload: { blob: 'x'.repeat(2_000_001) },
      });
      const all = await runs.stepsFor(task.id);
      expect(all.map((step) => step.type)).toEqual(['request', 'assistant', 'request']);
      expect(all[0]!.payload).toEqual({ messages: [{ role: 'user', content: '正常请求' }] });
      expect(all[2]!.payload).toMatchObject({ omitted: true });

      const withoutRequest = await runs.stepsFor(task.id, { includeRequest: false });
      expect(withoutRequest.map((step) => step.type)).toEqual(['assistant']);
      expect(withoutRequest[0]!.payload).toEqual({ text: '回复' });
    });
  });
});

describe('runs 工作流运行历史（D74 P1）', () => {
  it('workflow_start 标记步骤把 run 归到工作流；latestWorkflowRuns 取每个工作流最新一条', async () => {
    await withRuns(async (runs) => {
      const makeWorkflowRun = async (
        workflowId: string,
        status: 'completed' | 'failed',
        createdAtOffset: number,
        parentRunId: string | null = null,
      ) => {
        const run = await runs.create({
          botId: 'bot_x',
          conversationId: 'conv_a',
          loopType: 'workflow',
          triggerReason: null,
          triggerMessageIds: [],
          parentRunId,
        });
        await runs.appendStep({
          runId: run.id,
          type: 'system',
          payload: { kind: 'workflow_start', workflowId },
        });
        await runs.update(run.id, {
          status,
          summary: `${workflowId}-done`,
          ...(status === 'failed' ? { error: 'boom' } : {}),
        });
        // 用 created_at 造序：runs.create 的 clock 是递增的，这里直接按 id 顺序足够。
        void createdAtOffset;
        return run;
      };
      const r1 = await makeWorkflowRun('alpha', 'completed', 1, 'task_1');
      const r2 = await makeWorkflowRun('beta', 'failed', 2, 'task_2');
      const r3 = await makeWorkflowRun('alpha', 'failed', 3, 'task_3');
      const latest = await runs.latestWorkflowRuns('bot_x');
      expect(latest.get('alpha')?.runId).toBe(r3.id);
      expect(latest.get('alpha')?.status).toBe('failed');
      expect(latest.get('beta')?.runId).toBe(r2.id);
      expect(latest.get('beta')?.status).toBe('failed');

      const page = await runs.workflowRunHistory('bot_x', 'alpha', { limit: 1 });
      expect(page.runs).toHaveLength(1);
      expect(page.hasMore).toBe(true);
      expect(page.runs[0]).toMatchObject({
        runId: r3.id,
        taskId: 'task_3',
        status: 'failed',
        errorSummary: 'boom',
        conversationId: 'conv_a',
      });
      const next = await runs.workflowRunHistory('bot_x', 'alpha', {
        limit: 10,
        before: { createdAt: page.runs[0]!.createdAt, runId: page.runs[0]!.runId },
      });
      expect(next.runs.map((entry) => entry.runId)).toEqual([r1.id]);
      expect(next.hasMore).toBe(false);

      // beta 的历史只含 beta。
      const beta = await runs.workflowRunHistory('bot_x', 'beta', { limit: 10 });
      expect(beta.runs.map((entry) => entry.runId)).toEqual([r2.id]);
    });
  });
});
