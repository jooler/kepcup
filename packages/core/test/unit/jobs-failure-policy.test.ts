import Database from 'better-sqlite3-multiple-ciphers';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/infra/migrate.js';
import { JobsService } from '../../src/domain/jobs.js';
import type { SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';

/**
 * 后台 job 失败策略：永久性厂商错误（403 RegionError 等）立即终态失败不重排；
 * 瞬时厂商错误按退避推迟重试；普通错误保留原有语义。
 */

const mainMigrations = fileURLToPath(new URL('../../migrations/main/', import.meta.url));
const openDbs: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

function makeHarness() {
  const db = new Database(':memory:') as SqliteDatabase;
  runMigrations(db, mainMigrations);
  openDbs.push(db);
  let now = 1_000_000;
  const jobs = new JobsService(createSqliteDatabase(db), { now: () => now } as never);
  const row = (id: string) =>
    db.prepare('select status, attempts, run_after from jobs where id = ?').get(id) as {
      status: string;
      attempts: number;
      run_after: number;
    };
  return {
    db,
    jobs,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    row,
  };
}

describe('JobsService.fail 失败策略', () => {
  it('permanent=true：第一次失败即终态 failed，不再重排 pending', async () => {
    const h = makeHarness();
    const id = await h.jobs.enqueue({
      type: 'memory_consolidation',
      botId: 'bot_1',
      payload: {},
      priority: 2,
    });
    const claimed = await h.jobs.claimNext();
    expect(claimed?.id).toBe(id);
    expect(h.row(id).attempts).toBe(1);

    await h.jobs.fail(id, '403 RegionError', { permanent: true });
    expect(h.row(id).status).toBe('failed');
    expect(await h.jobs.claimNext()).toBeNull();
  });

  it('retryDelayMs：失败后保持 pending 并把 run_after 推迟到退避时刻', async () => {
    const h = makeHarness();
    const id = await h.jobs.enqueue({
      type: 'memory_consolidation',
      botId: 'bot_1',
      payload: {},
      priority: 2,
    });
    await h.jobs.claimNext();
    await h.jobs.fail(id, '429 rate limit', { retryDelayMs: 30_000 });
    const r = h.row(id);
    expect(r.status).toBe('pending');
    expect(r.attempts).toBe(1);
    expect(r.run_after).toBe(h.now() + 30_000);
    // 退避未到不可认领
    expect(await h.jobs.claimNext()).toBeNull();
    h.advance(30_000);
    expect((await h.jobs.claimNext())?.id).toBe(id);
    expect(h.row(id).attempts).toBe(2);
  });

  it('dedupe 折叠分支同样遵守 retryDelayMs：不能立刻认领被折叠的 pending 行', async () => {
    const h = makeHarness();
    const first = await h.jobs.enqueue({
      type: 'memory_consolidation',
      botId: 'bot_1',
      payload: {},
      priority: 2,
      dedupeKey: 'consolidation:bot_1:2026-10-01',
    });
    expect((await h.jobs.claimNext())?.id).toBe(first);
    const second = await h.jobs.enqueue({
      type: 'memory_consolidation',
      botId: 'bot_1',
      payload: {},
      priority: 2,
      dedupeKey: 'consolidation:bot_1:2026-10-01',
    });
    expect(second).not.toBe(first);

    await h.jobs.fail(first, '429 rate limit', { retryDelayMs: 30_000 });
    const failed = h.db.prepare('select status from jobs where id = ?').get(first) as {
      status: string;
    };
    expect(failed.status).toBe('cancelled');
    const pendingRow = h.row(second);
    expect(pendingRow.status).toBe('pending');
    expect(pendingRow.run_after).toBe(h.now() + 30_000);
    expect(await h.jobs.claimNext()).toBeNull();
    h.advance(30_000);
    expect((await h.jobs.claimNext())?.id).toBe(second);
  });

  it('默认（非厂商错误）：保持原行为，失败后立即可重试，三次后终态', async () => {
    const h = makeHarness();
    const id = await h.jobs.enqueue({
      type: 'reflection',
      botId: 'bot_1',
      payload: {},
      priority: 2,
    });
    await h.jobs.claimNext();
    await h.jobs.fail(id, 'boom');
    expect(h.row(id).status).toBe('pending');
    expect(h.row(id).run_after).toBe(h.now());
    await h.jobs.claimNext();
    await h.jobs.fail(id, 'boom');
    await h.jobs.claimNext();
    await h.jobs.fail(id, 'boom');
    expect(h.row(id).status).toBe('failed');
  });
});
