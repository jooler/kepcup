import Database from 'better-sqlite3-multiple-ciphers';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestClock } from '@kepcup/testkit';
import { createSqliteDatabase } from '../../src/data/index.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { ScheduleService, TICK_ERROR_RETRY_MS } from '../../src/schedule/service.js';
import type { SqliteDatabase } from '../../src/infra/db.js';

/**
 * 定时服务的单定时器健壮性（单元，BR-P10-003）：修复前回调裸调 #onDue()，
 * 一次 store 读 / jobs 写抛错就让定时链死亡（直到下次启动或下次建任务）。
 * 修复后回调 try/catch（记 error）+ finally 重臂，失败一轮后退避重试——
 * 失败行保留过期的 next_fire_at，无退避的立即重臂会在持续性故障下变成
 * delay-0 热循环。
 */

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const mainMigrations = fileURLToPath(new URL('../../migrations/main/', import.meta.url));

const openDbs: SqliteDatabase[] = [];

function migratedMainDb(): SqliteDatabase {
  const db = new Database(':memory:') as SqliteDatabase;
  runMigrations(db, mainMigrations);
  // schedules 行有对 bots / conversations 的外键：种最小真实行。
  db.prepare(
    "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_1', '阿单', '{}', 'active', 0, 0)",
  ).run();
  db.prepare(
    "insert into conversations (id, type, direct_bot_id, read_only, created_at) values ('conv_1', 'direct', 'bot_1', 0, 0)",
  ).run();
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

interface ServiceOptions {
  clock: TestClock;
  timers: { setTimer: (delayMs: number, fn: () => void) => () => void };
  jobs: unknown;
}

function makeService({ clock, timers, jobs }: ServiceOptions): ScheduleService {
  const bots = { get: () => ({ id: 'bot_1', status: 'active' }) };
  const conversations = {
    get: () => ({ id: 'conv_1', readOnly: false }),
    memberBotIds: () => ['bot_1'],
  };
  return new ScheduleService({
    db: createSqliteDatabase(migratedMainDb()),
    runsDb: {} as never,
    clock,
    timers,
    logger,
    timeZone: 'UTC',
    bots: bots as never,
    conversations: conversations as never,
    jobs: jobs as never,
    runs: {} as never,
    memory: {} as never,
    orchestrator: {} as never,
  });
}

describe('P10 定时服务：单定时器异常防护（BR-P10-003）', () => {
  it('一次 enqueue 抛错后仍重臂（带退避，非 0 延迟热循环），下一轮到点仍触发', async () => {
    const clock = new TestClock();
    let failEnqueue = true;
    const enqueued: Array<{ type: string; dedupeKey: string | null }> = [];
    const jobs = {
      enqueue: (input: { type: string; dedupeKey: string | null }) => {
        if (failEnqueue) throw new Error('disk full');
        enqueued.push(input);
        return 'job_1';
      },
    };
    const armed: number[] = [];
    const timers = {
      setTimer: (delayMs: number, fn: () => void) => {
        armed.push(delayMs);
        return clock.setTimer(delayMs, fn);
      },
    };
    const service = makeService({ clock, timers, jobs });
    await service.start();
    const row = await service.createOnce({
      botId: 'bot_1',
      conversationId: 'conv_1',
      runAt: clock.now() + 120_000,
      note: '任务',
    });
    expect(armed).toEqual([120_000]);

    // 到点 tick：enqueue 抛错 → 不再炸断定时链，退避重臂
    clock.advance(120_000);
    expect(enqueued).toHaveLength(0);
    // 失败行保留过期 next_fire_at（立即重臂 = delay 0 热循环），必须退避
    await vi.waitFor(() => expect(armed.at(-1)).toBe(TICK_ERROR_RETRY_MS));
    expect(clock.armedTimers).toBe(1);
    expect((await service.store.get(row.id))?.nextFireAt).toBe(row.runAt);

    // 故障恢复后：下一轮 tick 正常 enqueue 并推进行状态
    failEnqueue = false;
    clock.advance(TICK_ERROR_RETRY_MS);
    await vi.waitFor(() => expect(enqueued).toHaveLength(1));
    expect(enqueued[0]).toMatchObject({ type: 'schedule_fire' });
    expect((await service.store.get(row.id))?.nextFireAt).toBeNull();
  });
});

describe('D74 P1 定时任务联动工作流（到点运行工作流）', () => {
  function workflowHarness(
    options: {
      startError?: Error;
      workflowAvailable?: boolean;
    } = {},
  ) {
    const clock = new TestClock();
    const main = migratedMainDb();
    // 真实 runs 表的子集（sentProactiveCount / 计数口径用）。
    const runsDb = new Database(':memory:') as SqliteDatabase;
    runsDb.exec(
      `create table runs (
         bot_id text, trigger_reason text, created_at integer, principal_id text,
         output_message_ids_json text, status text, loop_type text
       )`,
    );
    openDbs.push(runsDb);
    const started: Array<Record<string, unknown>> = [];
    const delivered: Array<Record<string, unknown>> = [];
    const validated: Array<Record<string, unknown>> = [];
    const notices: string[] = [];
    const jobs = { enqueue: () => 'job_1' };
    const orchestrator = {
      startWorkflowTask: async (input: Record<string, unknown>) => {
        if (options.startError !== undefined) throw options.startError;
        started.push(input);
        return { taskId: 'task_1', runId: 'run_1' };
      },
      deliverScheduleToBot: async (input: Record<string, unknown>) => {
        delivered.push(input);
      },
      validateWorkflowRun: async (input: Record<string, unknown>) => {
        validated.push(input);
        if (options.workflowAvailable === false) {
          return { ok: false as const, error: '找不到工作流' };
        }
        return { ok: true as const, name: String(input['workflowId'] ?? '') };
      },
      appendHostSystemMessage: async (_conversationId: string, text: string) => {
        notices.push(text);
      },
    };
    const service = new ScheduleService({
      db: createSqliteDatabase(main),
      runsDb: createSqliteDatabase(runsDb),
      clock,
      timers: { setTimer: () => () => {} },
      logger,
      timeZone: 'UTC',
      bots: {
        get: () => ({
          id: 'bot_1',
          status: 'active',
          profile: { behavior: { proactive: true, quiet_hours: null } },
        }),
      } as never,
      conversations: {
        get: () => ({ id: 'conv_1', readOnly: false }),
        // conv_2 属于目标 Bot bot_2（移交测试用）。
        memberBotIds: (id?: string) => (id === 'conv_2' ? ['bot_2'] : ['bot_1']),
      } as never,
      jobs: jobs as never,
      runs: {} as never,
      memory: {} as never,
      orchestrator: orchestrator as never,
    });
    return { clock, main, runsDb, started, delivered, validated, notices, service };
  }

  const NOTE =
    '<!--kepcup-run-workflow:{"workflowId":"weekly-report","inputs":{"week":"W01"}}-->\n生成周报';

  it('fire 时解析 note 动作标记并调 startWorkflowTask，不唤醒对话轮', async () => {
    const h = workflowHarness();
    const row = await h.service.createOnce({
      botId: 'bot_1',
      conversationId: 'conv_1',
      runAt: h.clock.now() + 60_000,
      note: NOTE,
      title: '运行工作流 周报',
    });
    await h.service.runFireJob({
      id: 'job_fire',
      type: 'schedule_fire',
      payload_json: JSON.stringify({ scheduleId: row.id, fireAt: row.runAt }),
    } as never);
    expect(h.delivered).toHaveLength(0);
    expect(h.started).toEqual([
      {
        botId: 'bot_1',
        conversationId: 'conv_1',
        workflowId: 'weekly-report',
        inputs: { week: 'W01' },
        // B-I1：排期动作发起的 workflow 子 run 计入每日主动上限（与普通排期同口径）。
        triggerReason: 'scheduled',
        principalId: null,
      },
    ]);
    // once 排期触发后置 done。
    expect((await h.service.store.get(row.id))?.status).toBe('done');
  });

  it('启动失败：在对话里落可见提示（不再静默）并照常推进排期', async () => {
    const h = workflowHarness({ startError: new Error('找不到工作流 `weekly-report`') });
    const row = await h.service.createOnce({
      botId: 'bot_1',
      conversationId: 'conv_1',
      runAt: h.clock.now() + 60_000,
      note: NOTE,
      title: '运行工作流 周报',
    });
    await h.service.runFireJob({
      id: 'job_fire',
      type: 'schedule_fire',
      payload_json: JSON.stringify({ scheduleId: row.id, fireAt: row.runAt }),
    } as never);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('到点未能运行工作流「weekly-report」');
    expect(h.notices[0]).toContain('找不到工作流');
    expect((await h.service.store.get(row.id))?.status).toBe('done');
  });

  it('每日上限：已完成 / 失败的 workflow 子 run 计入 sentProactiveCount，cancelled 不计', async () => {
    const h = workflowHarness();
    const insert = h.runsDb.prepare(
      "insert into runs (bot_id, trigger_reason, created_at, principal_id, output_message_ids_json, status, loop_type) values (?, 'scheduled', ?, null, '[]', ?, ?)",
    );
    const now = h.clock.now();
    insert.run('bot_1', now - 1000, 'completed', 'workflow');
    insert.run('bot_1', now - 1000, 'failed', 'workflow');
    insert.run('bot_1', now - 1000, 'cancelled', 'workflow');
    insert.run('bot_1', now - 1000, 'running', 'workflow');
    // 普通对话轮 completed 且无输出消息 → 不计（原口径不变）。
    insert.run('bot_1', now - 1000, 'completed', 'turn');
    expect(await h.service.sentProactiveCount('bot_1')).toBe(3);
  });

  it('移交：带工作流动作的排期先校验目标 Bot 有该工作流，缺则拒绝', async () => {
    const h = workflowHarness({ workflowAvailable: false });
    const row = await h.service.createOnce({
      botId: 'bot_1',
      conversationId: 'conv_1',
      runAt: h.clock.now() + 60_000,
      note: NOTE,
    });
    await expect(
      h.service.transferTo(row.id, {
        botId: 'bot_2',
        botName: '阿二',
        conversationId: 'conv_2',
      }),
    ).rejects.toThrow(/没有可运行的工作流「weekly-report」/);
    expect(h.validated).toEqual([
      { botId: 'bot_2', workflowId: 'weekly-report', inputs: { week: 'W01' } },
    ]);
    expect((await h.service.store.get(row.id))?.status).toBe('active');
  });
});
