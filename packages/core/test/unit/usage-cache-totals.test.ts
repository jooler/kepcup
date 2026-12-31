import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createSqliteDatabase } from '../../src/data/index.js';
import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { UsageService, type UsageDailyTotal } from '../../src/domain/usage.js';
import { buildUsageStats, fillDailyPoints } from '../../src/domain/usage-stats.js';

/**
 * 用量统计的 Token 口径：总消耗 = input + output + cacheRead + cacheWrite。
 *
 * 供应商（pi-ai / OpenAI 兼容端点）把缓存读写的 token 从 prompt 里拆出来单独
 * 上报，账本分四列存；统计侧只按 input + output 汇总会把缓存占大头的工作负载
 * 少算成零头（例如 OpenCode Go + DeepSeek 的缓存命中），与厂商用量页对不上。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'usage-cache-totals-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function openMainDb(): SqliteDatabase {
  const db = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  return db;
}

function insertRow(
  db: SqliteDatabase,
  row: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    createdAt: number;
    provider?: string;
    model?: string;
  },
): void {
  db.prepare(
    `insert into usage_ledger (id, run_id, bot_id, conversation_id, loop_type, provider, model,
                               input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                               cost_usd, created_at)
     values (?, 'run_1', 'bot_a', 'conv_a', 'turn', ?, ?, ?, ?, ?, ?, null, ?)`,
  ).run(
    `use_${Math.random().toString(36).slice(2, 10)}`,
    row.provider ?? 'opencode-go-chat',
    row.model ?? 'deepseek-v4.1-flash',
    row.input,
    row.output,
    row.cacheRead,
    row.cacheWrite,
    row.createdAt,
  );
}

const NOW = Date.UTC(2026, 11, 31, 12, 0, 0);

describe('usage token totals include cache read/write', () => {
  it('aggregates cache tokens into every token total and exposes the breakdown', async () => {
    const db = openMainDb();
    try {
      insertRow(db, {
        input: 100,
        output: 20,
        cacheRead: 800,
        cacheWrite: 50,
        createdAt: NOW - 60_000,
      });
      insertRow(db, {
        input: 200,
        output: 30,
        cacheRead: 1_500,
        cacheWrite: 0,
        createdAt: NOW - 120_000,
      });
      const usage = new UsageService(createSqliteDatabase(db), { now: () => NOW });

      const daily = await usage.dailyTotals();
      expect(daily).toHaveLength(1);
      expect(daily[0]).toMatchObject({
        inputTokens: 300,
        outputTokens: 50,
        cacheReadTokens: 2_300,
        cacheWriteTokens: 50,
        tokens: 2_700,
        calls: 2,
      });

      const byModel = await usage.modelTotals(0);
      expect(byModel).toHaveLength(1);
      expect(byModel[0]).toMatchObject({
        provider: 'opencode-go-chat',
        model: 'deepseek-v4.1-flash',
        inputTokens: 300,
        outputTokens: 50,
        cacheReadTokens: 2_300,
        cacheWriteTokens: 50,
        tokens: 2_700,
        calls: 2,
      });

      const dailyByModel = await usage.dailyByModel(0);
      expect(dailyByModel).toHaveLength(1);
      expect(dailyByModel[0]).toMatchObject({
        inputTokens: 300,
        outputTokens: 50,
        cacheReadTokens: 2_300,
        cacheWriteTokens: 50,
        tokens: 2_700,
      });

      const byLoop = await usage.loopTotals(0);
      expect(byLoop).toHaveLength(1);
      expect(byLoop[0]).toMatchObject({
        loopType: 'turn',
        inputTokens: 300,
        outputTokens: 50,
        cacheReadTokens: 2_300,
        cacheWriteTokens: 50,
        tokens: 2_700,
        calls: 2,
      });

      const byBot = await usage.botTotals(0);
      expect(byBot).toHaveLength(1);
      expect(byBot[0]).toMatchObject({
        botId: 'bot_a',
        inputTokens: 300,
        outputTokens: 50,
        cacheReadTokens: 2_300,
        cacheWriteTokens: 50,
        tokens: 2_700,
        calls: 2,
      });

      const entries = await usage.entriesSince(0);
      expect(entries).toHaveLength(2);
      expect(entries.reduce((sum, entry) => sum + entry.cacheReadTokens, 0)).toBe(2_300);
      expect(entries.reduce((sum, entry) => sum + entry.cacheWriteTokens, 0)).toBe(50);

      const stats = await buildUsageStats({
        usage,
        now: NOW,
        // 与 SQLite localtime（dailyTotals 分桶）同用进程本地时区：写死 UTC 偏移的
        // 时区会在 UTC+12 及以东的机器上把分桶日落进窗口外。
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        days: 3,
        heatmapDays: 28,
      });
      expect(stats.totals).toMatchObject({
        inputTokens: 300,
        outputTokens: 50,
        cacheReadTokens: 2_300,
        cacheWriteTokens: 50,
        tokens: 2_700,
        calls: 2,
      });
      expect(stats.peakDay?.tokens).toBe(2_700);
      expect(stats.range.daily.reduce((sum, point) => sum + point.tokens, 0)).toBe(2_700);
      expect(stats.range.daily.reduce((sum, point) => sum + point.cacheReadTokens, 0)).toBe(2_300);
      expect(stats.range.dailyByModel.reduce((sum, row) => sum + row.tokens, 0)).toBe(2_700);
    } finally {
      closeDatabase(db);
    }
  });

  it('fillDailyPoints carries cache tokens and zero-fills empty days', () => {
    const total: UsageDailyTotal = {
      date: '2026-12-31',
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 80,
      cacheWriteTokens: 8,
      tokens: 100,
      calls: 1,
      costUsd: null,
    };
    const points = fillDailyPoints('2026-12-30', '2026-12-31', [total]);
    expect(points[0]).toMatchObject({
      date: '2026-12-30',
      tokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(points[1]).toEqual({
      date: '2026-12-31',
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 80,
      cacheWriteTokens: 8,
      tokens: 100,
      calls: 1,
    });
  });
});
