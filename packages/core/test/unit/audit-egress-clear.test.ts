import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { AuditService } from '../../src/domain/audit.js';

/**
 * 污点外发汇总（D73 P2）的读取与关闭：`egressTainted` 只数本 Bot 的 `egress_tainted` 行
 * （`approved: false` 单独计入 refused），且只统计无人值守来源（`via === 'unattended'` 与
 * 没有 `via` 的历史旧行）；`auto` / `bypass` 权限级别的自动批准不计入汇总但保留审计。
 * `clearEgressTainted`（用户关闭汇总 = `apps.egressClear`）按同一口径删除——其他 Bot、
 * 其他 action、以及 `auto` / `bypass` 的审计行都保留，汇总归零。
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openMainDb(): { db: SqliteDatabase; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'audit-egress-'));
  dirs.push(dir);
  const db = openDatabase({
    path: path.join(dir, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 9), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  return { db, dir };
}

function insertAudit(
  db: SqliteDatabase,
  id: string,
  botId: string | null,
  action: string,
  approved: boolean,
  options: { via?: string; createdAt?: number } = {},
): void {
  db.prepare(
    'insert into audit_log (id, run_id, bot_id, conversation_id, action, detail_json, created_at) values (?, null, ?, null, ?, ?, ?)',
  ).run(
    id,
    botId,
    action,
    JSON.stringify({
      approved,
      channel: 'web_fetch',
      target: `target-${id}`,
      ...(options.via !== undefined ? { via: options.via } : {}),
    }),
    options.createdAt ?? 1,
  );
}

function countRows(db: SqliteDatabase, sql: string): number {
  return (db.prepare(sql).get() as { n: number }).n;
}

describe('AuditService 污点外发汇总与关闭', () => {
  it('只统计无人值守与无 via 旧行，auto / bypass 不计入；关闭只删汇总口径内的行', async () => {
    const { db } = openMainDb();
    const audit = new AuditService({ db: createSqliteDatabase(db), clock: { now: () => 1 } });
    // 历史旧行（无 via）：只可能是无人值守写入，按无人值守计入。
    insertAudit(db, 'legacy_ok', 'bot_a', 'egress_tainted', true, { createdAt: 1 });
    insertAudit(db, 'legacy_refused', 'bot_a', 'egress_tainted', false, { createdAt: 2 });
    // 无人值守来源：计入。
    insertAudit(db, 'unatt_ok', 'bot_a', 'egress_tainted', true, {
      via: 'unattended',
      createdAt: 3,
    });
    insertAudit(db, 'unatt_refused', 'bot_a', 'egress_tainted', false, {
      via: 'unattended',
      createdAt: 4,
    });
    // auto / bypass 权限级别来源：保留审计，但不计入汇总。
    insertAudit(db, 'bypass_ok', 'bot_a', 'egress_tainted', true, {
      via: 'bypass',
      createdAt: 5,
    });
    insertAudit(db, 'bypass_refused', 'bot_a', 'egress_tainted', false, {
      via: 'bypass',
      createdAt: 6,
    });
    insertAudit(db, 'auto_ok', 'bot_a', 'egress_tainted', true, { via: 'auto', createdAt: 7 });
    insertAudit(db, 'auto_refused', 'bot_a', 'egress_tainted', false, {
      via: 'auto',
      createdAt: 8,
    });
    // 其他 Bot / 其他 action 不串。
    insertAudit(db, 'other_bot', 'bot_b', 'egress_tainted', true, { via: 'unattended' });
    insertAudit(db, 'fs_write', 'bot_a', 'fs_write', true);

    const summary = await audit.egressTainted('bot_a');
    expect(summary).toMatchObject({ total: 2, refused: 2 });
    expect(summary.recent.map((entry) => entry.id)).toEqual([
      'unatt_refused',
      'unatt_ok',
      'legacy_refused',
      'legacy_ok',
    ]);
    expect((await audit.egressTainted('bot_a', 2)).recent.map((entry) => entry.id)).toEqual([
      'unatt_refused',
      'unatt_ok',
    ]);

    // 关闭汇总：只删计入汇总的 4 行；auto / bypass 审计行、其他 Bot 与其他 action 保留。
    expect(await audit.clearEgressTainted('bot_a')).toBe(4);
    expect(await audit.egressTainted('bot_a')).toMatchObject({ total: 0, refused: 0, recent: [] });
    expect((await audit.egressTainted('bot_b')).total).toBe(1);
    expect(
      countRows(
        db,
        "select count(*) as n from audit_log where bot_id = 'bot_a' and action = 'egress_tainted'",
      ),
    ).toBe(4);
    expect(
      countRows(
        db,
        "select count(*) as n from audit_log where bot_id = 'bot_a' and action = 'egress_tainted' and json_extract(detail_json, '$.via') in ('auto', 'bypass')",
      ),
    ).toBe(4);
    expect(countRows(db, "select count(*) as n from audit_log where action = 'fs_write'")).toBe(1);
    // 再关一次没有可删的，审计行不变。
    expect(await audit.clearEgressTainted('bot_a')).toBe(0);
    expect(
      countRows(
        db,
        "select count(*) as n from audit_log where bot_id = 'bot_a' and action = 'egress_tainted'",
      ),
    ).toBe(4);
    closeDatabase(db);
  });
});
