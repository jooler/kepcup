import Database from 'better-sqlite3-multiple-ciphers';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestClock } from '@kepcup/testkit';
import { runMigrations } from '../../src/infra/migrate.js';
import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { TriggerService, triggerFailureBackoffMs } from '../../src/trigger/service.js';
import type { SqliteDatabase } from '../../src/infra/db.js';
import type { JobRow } from '../../src/domain/jobs.js';

/**
 * 条件触发器（D146，todo/bot-triggers.md）的语义单测：app_start 每次启动最多触发
 * 一次（作业 dedupeKey + last_fired_at 双保险）、once / 过期、重启风暴抑制与恢复、
 * 护栏（主动开关跳过、免打扰不阻止执行）、失败退避与自动暂停、启动评估抛错
 * 不影响调用方。
 */

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const mainMigrations = fileURLToPath(new URL('../../migrations/main/', import.meta.url));

const openDbs: SqliteDatabase[] = [];

function migratedMainDb(): SqliteDatabase {
  const db = new Database(':memory:') as SqliteDatabase;
  runMigrations(db, mainMigrations);
  db.prepare(
    "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_1', '阿单', '{}', 'active', 0, 0)",
  ).run();
  db.prepare(
    "insert into conversations (id, type, direct_bot_id, read_only, created_at) values ('conv_1', 'direct', 'bot_1', 0, 0)",
  ).run();
  openDbs.push(db);
  return db;
}

/** runs.db minimal shape used by the per-day / per-hour caps. */
function runsDb(): SqliteDatabase {
  const db = new Database(':memory:') as SqliteDatabase;
  db.exec(
    `create table runs (
       bot_id text, trigger_reason text, created_at integer, principal_id text,
       output_message_ids_json text, status text
     )`,
  );
  openDbs.push(db);
  return db;
}

interface EnqueuedJob {
  type: string;
  botId: string | null;
  conversationId: string | null;
  payload: unknown;
  priority: number;
  dedupeKey: string | null;
  runAfter: number | undefined;
}

interface Delivered {
  botId: string;
  conversationId: string;
  triggerId: string;
  title: string;
  note: string;
}

function makeHarness(
  options: {
    behavior?: Record<string, unknown>;
    failEnqueue?: boolean;
    failDeliver?: boolean;
  } = {},
) {
  const clock = new TestClock();
  const main = migratedMainDb();
  const runs = runsDb();
  const enqueued: EnqueuedJob[] = [];
  const delivered: Delivered[] = [];
  const jobs = {
    enqueue: (input: EnqueuedJob) => {
      if (options.failEnqueue === true) throw new Error('disk full');
      enqueued.push(input);
      return `job_${enqueued.length}`;
    },
  };
  const bots = {
    get: () => ({
      id: 'bot_1',
      name: '阿单',
      status: 'active',
      profile: { behavior: { proactive: true, quiet_hours: null, ...options.behavior } },
    }),
  };
  const conversations = {
    get: () => ({ id: 'conv_1', readOnly: false, type: 'direct', directBotId: 'bot_1' }),
    memberBotIds: () => ['bot_1'],
  };
  const orchestrator = {
    deliverTriggerToBot: (input: Delivered) => {
      if (options.failDeliver === true) throw new Error('mailbox down');
      delivered.push(input);
      // A delivered wake creates a run row synchronously (the daily cap's reservation).
      runs
        .prepare(
          "insert into runs (bot_id, trigger_reason, created_at, principal_id, output_message_ids_json, status) values (?, 'trigger', ?, null, '[]', 'queued')",
        )
        .run(input.botId, clock.now());
    },
  };
  const published: Array<{ event: string; payload: unknown }> = [];
  const service = new TriggerService({
    db: createSqliteDatabase(main),
    runsDb: createSqliteDatabase(runs),
    clock,
    timers: { setTimer: (delayMs, fn) => clock.setTimer(delayMs, fn) },
    logger,
    timeZone: 'UTC',
    bots: bots as never,
    conversations: conversations as never,
    jobs: jobs as never,
    orchestrator: orchestrator as never,
    publish: (event, payload) => published.push({ event, payload }),
  });
  return { clock, main, runs, enqueued, delivered, published, service };
}

function fireJob(triggerId: string, bootId: string): JobRow {
  return {
    id: 'job_fire',
    type: 'trigger_fire',
    payload_json: JSON.stringify({ triggerId, bootId }),
  } as unknown as JobRow;
}

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

describe('D146 条件触发器：app_start 评估与幂等', () => {
  it('每个启动评估一次：入队 trigger_fire，去重键按 (触发器, boot) 固定', async () => {
    const h = makeHarness();
    const created = await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '重启后验证改动',
      once: true,
    });
    const bootId = await h.service.recordBoot();
    expect(await h.service.evaluateAppStart(bootId)).toBe(1);
    // 同一 boot 重复评估：去重键相同（jobs 层 on conflict do nothing 保证幂等）。
    await h.service.evaluateAppStart(bootId);
    expect(h.enqueued.map((job) => job.type)).toEqual(['trigger_fire', 'trigger_fire']);
    expect(new Set(h.enqueued.map((job) => job.dedupeKey))).toEqual(
      new Set([`trigger_fire:${created.id}:boot:${bootId}`]),
    );
    expect(h.enqueued[0]).toMatchObject({ botId: 'bot_1', conversationId: 'conv_1', priority: 2 });
  });

  it('触发一次后 once 触发器置 done，同一次启动内重放不再唤醒', async () => {
    const h = makeHarness();
    const created = await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '重启后自检',
      once: true,
    });
    const bootId = await h.service.recordBoot();
    await h.service.runFireJob(fireJob(created.id, bootId));
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]).toMatchObject({ triggerId: created.id, note: '重启后自检' });
    expect((await h.service.get(created.id))?.status).toBe('done');
    expect((await h.service.get(created.id))?.fireCount).toBe(1);
    // 成功路径不再写 next_eligible_at（冷却删了以后它只属于失败退避）。
    expect((await h.service.get(created.id))?.nextEligibleAt).toBeNull();

    // 崩溃重放（同一 boot 的作业再跑一次）：直接返回。
    await h.service.runFireJob(fireJob(created.id, bootId));
    expect(h.delivered).toHaveLength(1);
    // 下次启动评估也不再入队（status 已不是 active）。
    const nextBoot = await h.service.recordBoot();
    expect(await h.service.evaluateAppStart(nextBoot)).toBe(0);
  });

  it('两次启动间隔很短也照常唤醒（没有冷却窗口）', async () => {
    const h = makeHarness();
    const created = await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '巡检',
    });
    const bootA = await h.service.recordBoot();
    await h.service.runFireJob(fireJob(created.id, bootA));
    expect(h.delivered).toHaveLength(1);
    const enqueuedAfterFirst = h.enqueued.length;

    // 30 秒后重启：没有冷却窗口，直接唤醒。
    h.clock.advance(30_000);
    const bootB = await h.service.recordBoot();
    await h.service.runFireJob(fireJob(created.id, bootB));
    expect(h.delivered).toHaveLength(2);
    expect((await h.service.get(created.id))?.fireCount).toBe(2);

    // 不重排作业，也不再产生 `:park:` 停放键（旧语义已删除）。
    expect(h.enqueued).toHaveLength(enqueuedAfterFirst);
    expect(h.enqueued.every((job) => !job.dedupeKey?.includes(':park:'))).toBe(true);
  });

  it('过期：评估时置 done 不入队；触发时已过期也不唤醒', async () => {
    const h = makeHarness();
    const expired = await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '旧的',
      expiresAt: h.clock.now() + 1_000,
    });
    h.clock.advance(2_000);
    const bootId = await h.service.recordBoot();
    expect(await h.service.evaluateAppStart(bootId)).toBe(0);
    expect((await h.service.get(expired.id))?.status).toBe('done');
  });
});

describe('D146 条件触发器：重启风暴抑制', () => {
  it('窗口内第 3 次启动抑制评估，稳定运行满窗口后才补评', async () => {
    const h = makeHarness();
    await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '重启后自检',
      once: true,
    });
    await h.service.recordBoot();
    h.clock.advance(60_000);
    await h.service.recordBoot();
    h.clock.advance(60_000);
    const third = await h.service.recordBoot();
    expect(await h.service.evaluateAppStart(third)).toBe(0);
    expect(h.enqueued).toHaveLength(0);

    // 稳定运行满 10 分钟：同一 boot 内补评。
    h.clock.advance(10 * 60 * 1000);
    // 定时器回调是 async（评估要走异步 DB），等补评落地。
    await vi.waitFor(() => expect(h.enqueued).toHaveLength(1));
    expect(h.enqueued[0]?.dedupeKey).toContain(`:boot:${third}`);
  });
});

describe('D146 条件触发器：护栏与失败', () => {
  it('免打扰时段内仍然唤醒，不挂起、不等窗口结束', async () => {
    // ['00:00','00:00'] = 全天静音窗（start == end 的 24h 口径）。
    const h = makeHarness({ behavior: { quiet_hours: ['00:00', '00:00'] } });
    const created = await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '重启后自检',
    });
    const bootId = await h.service.recordBoot();
    await h.service.runFireJob(fireJob(created.id, bootId));

    expect(h.delivered).toHaveLength(1);
    expect((await h.service.get(created.id))?.lastFiredAt).toBe(h.clock.now());
    expect(h.enqueued.every((job) => !job.dedupeKey?.includes(':park:'))).toBe(true);
  });

  it('主动消息关闭：跳过唤醒、不报错', async () => {
    const h = makeHarness({ behavior: { proactive: false } });
    const created = await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '自检',
    });
    const bootId = await h.service.recordBoot();
    await h.service.runFireJob(fireJob(created.id, bootId));
    expect(h.delivered).toHaveLength(0);
    expect((await h.service.get(created.id))?.status).toBe('active');
  });

  it('每日上限独立计数：达到 TRIGGER_MAX_PER_DAY 后跳过', async () => {
    const h = makeHarness();
    const created = await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '自检',
    });
    // 5 次已投递的唤醒（今天的 trigger-reason runs）。
    for (let i = 0; i < 5; i += 1) {
      h.runs
        .prepare(
          "insert into runs (bot_id, trigger_reason, created_at, principal_id, output_message_ids_json, status) values ('bot_1', 'trigger', ?, null, '[\"msg\"]', 'succeeded')",
        )
        .run(h.clock.now());
    }
    const bootId = await h.service.recordBoot();
    await h.service.runFireJob(fireJob(created.id, bootId));
    expect(h.delivered).toHaveLength(0);
  });

  it('投递失败：failures 递增 + 退避；连续 5 次自动暂停', async () => {
    const h = makeHarness({ failDeliver: true });
    const created = await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '自检',
    });
    expect(triggerFailureBackoffMs(1)).toBe(60_000);
    expect(triggerFailureBackoffMs(5)).toBe(16 * 60_000);

    const bootId = await h.service.recordBoot();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      // 每次失败后 next_eligible_at 退避：跳过退避再试（否则会只排重试、不计失败）。
      if (attempt > 1) h.clock.advance(triggerFailureBackoffMs(attempt - 1));
      await h.service.runFireJob(fireJob(created.id, bootId));
      const row = await h.service.get(created.id);
      expect(row?.failures).toBe(attempt);
      expect(row?.lastError).toBe('mailbox down');
      expect(row?.nextEligibleAt).toBe(h.clock.now() + triggerFailureBackoffMs(attempt));
    }
    // 连续 5 次失败 → 自动暂停，不再评估。
    expect((await h.service.get(created.id))?.status).toBe('paused');
    expect(h.delivered).toHaveLength(0);
    expect(await h.service.evaluateAppStart(await h.service.recordBoot())).toBe(0);
  });

  it('失败退避未结束：排一次 :retry: 作业，不用 :park: 停放', async () => {
    const h = makeHarness({ failDeliver: true });
    const created = await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '自检',
    });
    const bootId = await h.service.recordBoot();
    await h.service.runFireJob(fireJob(created.id, bootId)); // 第一次投递失败
    expect(h.delivered).toHaveLength(0);
    const enqueuedAfterFailure = h.enqueued.length;

    // 退避（60s）未结束时的重跑：只排重试，不投递、不写失败。
    h.clock.advance(30_000);
    await h.service.runFireJob(fireJob(created.id, bootId));
    expect(h.delivered).toHaveLength(0);
    expect((await h.service.get(created.id))?.failures).toBe(1);
    expect(h.enqueued).toHaveLength(enqueuedAfterFailure + 1);
    const retry = h.enqueued.at(-1);
    expect(retry?.dedupeKey).toContain(':retry:1');
    expect(retry?.runAfter).toBe((await h.service.get(created.id))?.nextEligibleAt);
    expect(h.enqueued.every((job) => !job.dedupeKey?.includes(':park:'))).toBe(true);
  });

  it('成功一次后 failures 归零', async () => {
    const h = makeHarness();
    const created = await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '自检',
    });
    await h.service.store.update(created.id, { failures: 2, lastError: 'old' });
    const bootId = await h.service.recordBoot();
    await h.service.runFireJob(fireJob(created.id, bootId));
    const row = await h.service.get(created.id);
    expect(row?.failures).toBe(0);
    expect(row?.lastError).toBeNull();
    expect(h.delivered).toHaveLength(1);
  });

  it('启动评估里的入队失败不向上抛（不影响启动）', async () => {
    const h = makeHarness({ failEnqueue: true });
    await h.service.create({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '自检',
    });
    const bootId = await h.service.recordBoot();
    expect(await h.service.evaluateAppStart(bootId)).toBe(0);
  });
});
