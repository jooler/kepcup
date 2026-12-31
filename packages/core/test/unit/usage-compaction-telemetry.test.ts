import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createTestStack } from '@kepcup/testkit';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { UsageService } from '../../src/domain/usage.js';

/**
 * D151 P4 对话压缩遥测（`usage.compaction` 的聚合层，只读）：
 * - 压缩记录的输入 / 输出 token 按 run_id 取 `conversation_compaction` 账行；
 * - 压缩前后上下文取该对话最近一条 `turn` 账行的 prompt 总量；
 * - 逐日命中率只统计 `turn`（任务 / 后台 loop 不混入），缺数据的日期补 0。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'usage-compaction-telemetry-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let rowSeq = 0;

function localDay(ms: number): string {
  const date = new Date(ms);
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

function openMainDb(): SqliteDatabase {
  const db = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  return db;
}

function insertConversation(db: SqliteDatabase, id: string): void {
  db.prepare(
    `insert into conversations
       (id, type, title, read_only, summary_upto_seq, last_seq, last_read_seq, created_at)
     values (?, 'direct', '测试对话', 0, 0, 10, 0, 0)`,
  ).run(id);
}

function insertCompaction(
  db: SqliteDatabase,
  row: {
    id: string;
    conversationId: string;
    seq: number;
    rounds: number;
    status?: 'ok' | 'partial';
    runId: string | null;
    createdAt: number;
  },
): void {
  db.prepare(
    `insert into conversation_compactions
       (id, conversation_id, seq, summary, start_seq, end_seq, start_message_id, end_message_id,
        rounds, token_estimate, provider, model, run_id, status, created_at)
     values (?, ?, ?, '摘要', 1, 5, null, null, ?, 10, 'custom:mock', 'mock-light', ?, ?, ?)`,
  ).run(
    row.id,
    row.conversationId,
    row.seq,
    row.rounds,
    row.runId,
    row.status ?? 'ok',
    row.createdAt,
  );
}

function insertLedger(
  db: SqliteDatabase,
  row: {
    runId: string;
    conversationId: string;
    loopType?: string;
    input: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    createdAt: number;
  },
): void {
  rowSeq += 1;
  db.prepare(
    `insert into usage_ledger
       (id, run_id, bot_id, conversation_id, loop_type, provider, model,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, created_at)
     values (?, ?, null, ?, ?, 'custom:mock', 'mock-light', ?, ?, ?, ?, null, ?)`,
  ).run(
    `use_${rowSeq}`,
    row.runId,
    row.conversationId,
    row.loopType ?? 'turn',
    row.input,
    row.output ?? 0,
    row.cacheRead ?? 0,
    row.cacheWrite ?? 0,
    row.createdAt,
  );
}

describe('UsageService.compactionTelemetry (D151 P4)', () => {
  it('joins run tokens, resolves context before/after and zero-fills daily hit rate', async () => {
    const db = openMainDb();
    try {
      // 用 UTC 正午附近的时间戳：CI 会设 TZ=Asia/Shanghai，而 Windows 上 SQLite 的
      // localtime 读系统时区（忽略 TZ），取本地零点会让两侧落在不同日期。
      const now = Date.UTC(2026, 11, 3, 12, 0, 0);
      const since = Date.UTC(2026, 11, 1, 12, 0, 0);
      const firstAt = Date.UTC(2026, 11, 1, 14, 0, 0);
      const afterAt = Date.UTC(2026, 11, 2, 9, 0, 0);
      const secondAt = Date.UTC(2026, 11, 2, 10, 0, 0);

      insertConversation(db, 'conv_a');
      insertConversation(db, 'conv_b');
      insertCompaction(db, {
        id: 'cc_1',
        conversationId: 'conv_a',
        seq: 1,
        rounds: 3,
        runId: 'run_cc_1',
        createdAt: firstAt,
      });
      // 没有 run_id / 账行的记录：token 与前后上下文都应为 null。
      insertCompaction(db, {
        id: 'cc_2',
        conversationId: 'conv_b',
        seq: 1,
        rounds: 1,
        status: 'partial',
        runId: null,
        createdAt: secondAt,
      });

      // 压缩调用的账行（loop_type='conversation_compaction'）。
      insertLedger(db, {
        runId: 'run_cc_1',
        conversationId: 'conv_a',
        loopType: 'conversation_compaction',
        input: 500,
        output: 50,
        createdAt: firstAt - 1_000,
      });
      // 压缩前最近一轮：prompt = 1000 + 2000 + 500 = 3500。
      insertLedger(db, {
        runId: 'run_turn_before',
        conversationId: 'conv_a',
        input: 1_000,
        cacheRead: 2_000,
        cacheWrite: 500,
        createdAt: firstAt - 10_000,
      });
      // 压缩后最近一轮：prompt = 200 + 800 = 1000。
      insertLedger(db, {
        runId: 'run_turn_after',
        conversationId: 'conv_a',
        input: 200,
        cacheRead: 800,
        createdAt: afterAt,
      });
      // task loop 有独立上下文：不参与逐日命中率，也不能被当成压缩前后上下文。
      insertLedger(db, {
        runId: 'run_task',
        conversationId: 'conv_a',
        loopType: 'task',
        input: 90_000,
        cacheRead: 90_000,
        createdAt: firstAt - 5_000,
      });

      const usage = new UsageService(createSqliteDatabase(db), { now: () => now });
      const telemetry = await usage.compactionTelemetry(since);

      expect(telemetry.recent.map((entry) => entry.id)).toEqual(['cc_2', 'cc_1']);
      expect(telemetry.recent[0]).toMatchObject({
        conversationId: 'conv_b',
        status: 'partial',
        inputTokens: null,
        outputTokens: null,
        contextBefore: null,
        contextAfter: null,
      });
      expect(telemetry.recent[1]).toMatchObject({
        conversationId: 'conv_a',
        seq: 1,
        rounds: 3,
        inputTokens: 500,
        outputTokens: 50,
        contextBefore: 3_500,
        contextAfter: 1_000,
      });

      // 3 天窗口（含今天），缺数据的日期补 0。
      expect(telemetry.daily.map((point) => point.date)).toEqual([
        localDay(since),
        localDay(secondAt),
        localDay(now),
      ]);
      const [day1, day2, day3] = telemetry.daily;
      expect(day1).toMatchObject({
        date: '2026-12-01',
        inputTokens: 1_000,
        cacheReadTokens: 2_000,
        cacheWriteTokens: 500,
        promptTokens: 3_500,
        calls: 1,
      });
      expect(day1!.cacheHitRate).toBeCloseTo(2_000 / 3_500);
      expect(day2).toMatchObject({
        date: '2026-12-02',
        inputTokens: 200,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
        promptTokens: 1_000,
        calls: 1,
      });
      expect(day2!.cacheHitRate).toBeCloseTo(0.8);
      expect(day3).toMatchObject({ promptTokens: 0, calls: 0, cacheHitRate: null });

      // limit 按新 → 旧截断。
      expect((await usage.compactionTelemetry(since, 1)).recent.map((entry) => entry.id)).toEqual([
        'cc_2',
      ]);
    } finally {
      db.close();
    }
  });
});

describe('usage.compaction RPC binding (D151 P4)', () => {
  it('fills days / startDate / endDate so the shared output schema validates', async () => {
    // Windows 上 SQLite 的 localtime 读系统时区（忽略 TZ 环境变量），而 Node 的
    // Intl 会跟随 TZ；CI 固定设了 TZ=Asia/Shanghai 来锁定语言环境。这里在 win32
    // 临时清掉 TZ，让 Node 与 SQLite 都按系统时区计算本地日（Linux/macOS 两者都跟随 TZ）。
    const savedTz = process.env.TZ;
    if (process.platform === 'win32') delete process.env.TZ;
    let stack: Awaited<ReturnType<typeof createTestStack>> | null = null;
    try {
      stack = await createTestStack();
      const out = (await stack.core.rpc.call('usage.compaction', { days: 3 })) as {
        days: number;
        startDate: string;
        endDate: string;
        recent: unknown[];
        daily: Array<{ date: string; calls: number }>;
      };
      expect(out.days).toBe(3);
      expect(out.daily).toHaveLength(3);
      expect(out.daily[0]?.date).toBe(out.startDate);
      expect(out.daily.at(-1)?.date).toBe(out.endDate);
      expect(out.recent).toEqual([]);

      // 省略 days 时按 7 天窗口补齐（input schema 的默认值在 binding 层落地）。
      const fallback = (await stack.core.rpc.call('usage.compaction', {})) as typeof out;
      expect(fallback.days).toBe(7);
      expect(fallback.daily).toHaveLength(7);
      expect(fallback.daily[0]?.date).toBe(fallback.startDate);
      expect(fallback.daily.at(-1)?.date).toBe(fallback.endDate);
    } finally {
      await stack?.cleanup();
      if (savedTz === undefined) delete process.env.TZ;
      else process.env.TZ = savedTz;
    }
  }, 60_000);
});
