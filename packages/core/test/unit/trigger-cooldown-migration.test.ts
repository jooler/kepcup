import Database from 'better-sqlite3-multiple-ciphers';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { mainVersionsAfter } from '../support/migration-versions.js';
import type { SqliteDatabase } from '../../src/infra/db.js';

/**
 * 0087_trigger_drop_cooldown：删除 `triggers.cooldown_sec`。
 *
 * 触发器改成「Bot 自己给自己定的闹钟」后冷却不再约束执行（免打扰与冷却窗口都照常
 * 唤醒），字段只剩展示作用、容易误导用户，2026-12-01 决策从契约 / 工具参数 / 面板 /
 * 库里一并删掉（todo/bot-triggers.md §5 开放问题 5）。`next_eligible_at` 保留，
 * 只由失败退避写入。
 *
 * 两种库都要能升：已经跑过 0085 的老库（含 cooldown_sec 与行数据）走 0087 删列，
 * 数据（含 next_eligible_at）不丢；新库连跑全部迁移后同样没有这一列。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'trigger-cooldown-migration-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const mainMigrations = migrationsUrl('main');

let seq = 0;
function openDb(): SqliteDatabase {
  seq += 1;
  return new Database(path.join(dir, `main-${seq}.db`)) as SqliteDatabase;
}

/** A copy of the real migration dir truncated at `upTo` (inclusive). */
function migrationsUpTo(upTo: number): string {
  seq += 1;
  const target = path.join(dir, `migrations-up-to-${upTo}-${seq}`);
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(mainMigrations)) {
    const version = Number(/^(\d{4})_/.exec(name)?.[1] ?? Number.NaN);
    if (Number.isFinite(version) && version <= upTo) {
      copyFileSync(path.join(mainMigrations, name), path.join(target, name));
    }
  }
  return target;
}

function columns(db: SqliteDatabase, table: string): string[] {
  const rows = db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

/** 0085 时的 triggers 行（还带 cooldown_sec）。 */
function seedTriggerAt0085(db: SqliteDatabase): void {
  db.prepare(
    "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_1', '阿单', '{}', 'active', 0, 0)",
  ).run();
  db.prepare(
    "insert into conversations (id, type, direct_bot_id, read_only, created_at) values ('conv_1', 'direct', 'bot_1', 0, 0)",
  ).run();
  db.prepare(
    `insert into triggers
       (id, bot_id, conversation_id, kind, source_json, title, note, once, cooldown_sec,
        expires_at, status, fire_count, last_fired_at, next_eligible_at, last_matched,
        failures, last_error, owner_principal_id, created_at, updated_at)
     values ('trg_1', 'bot_1', 'conv_1', 'app_start', '{"kind":"app_start"}', '重启后自检', '检查更新',
             0, 60, null, 'active', 2, 1000, 900000, null, 1, 'boom', null, 1000, 1000)`,
  ).run();
}

describe('0087 trigger drop cooldown_sec', () => {
  it('老库（已跑 0085）升级后列消失、行与 next_eligible_at 保留', () => {
    const db = openDb();
    try {
      runMigrations(db, migrationsUpTo(86));
      seedTriggerAt0085(db);
      expect(columns(db, 'triggers')).toContain('cooldown_sec');

      const applied = runMigrations(db, mainMigrations);
      expect(applied.map((row) => row.version)).toEqual(mainVersionsAfter(86));
      expect(columns(db, 'triggers')).not.toContain('cooldown_sec');
      expect(columns(db, 'triggers')).toContain('next_eligible_at');

      const row = db.prepare('select * from triggers where id = ?').get('trg_1') as Record<
        string,
        unknown
      >;
      expect(row.title).toBe('重启后自检');
      expect(row.fire_count).toBe(2);
      // 失败退避的到期时刻不能被删列带走。
      expect(row.next_eligible_at).toBe(900000);
      expect(row.failures).toBe(1);
    } finally {
      db.close();
    }
  });

  it('新库连跑全部迁移后没有该列（重复升级是空操作）', () => {
    const db = openDb();
    try {
      runMigrations(db, mainMigrations);
      expect(columns(db, 'triggers')).not.toContain('cooldown_sec');
      // 再跑一次：版本已到最新，什么都不做（幂等）。
      expect(runMigrations(db, mainMigrations)).toEqual([]);
      expect(columns(db, 'triggers')).not.toContain('cooldown_sec');
    } finally {
      db.close();
    }
  });
});
