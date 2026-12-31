import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { DelegationsService } from '../../src/domain/delegations.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { systemClock } from '../../src/infra/clock.js';
import { mainVersionsAfter } from '../support/migration-versions.js';

/**
 * main 0103 delegation_attachments：旧 delegations 行升级后 attachments_json
 * 默认 '[]'，服务读路径 attachmentIds 返回 []（兼容旧数据）。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'delegation-attachments-migration-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function openMainDb(): SqliteDatabase {
  return openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
}

function migrationsUpTo(maxVersion: number): string {
  const source = migrationsUrl('main');
  const target = mkdtempSync(path.join(dir, 'migrations-'));
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    if (!/^\d{4}_.*\.sql$/.test(name)) continue;
    if (Number(name.slice(0, 4)) > maxVersion) continue;
    copyFileSync(path.join(source, name), path.join(target, name));
  }
  return target;
}

describe('0103 delegation_attachments 迁移', () => {
  it('0102 库升级：旧委派行保留且 attachments_json 默认 []，读路径 attachmentIds 为 []', async () => {
    const db = openMainDb();
    runMigrations(db, migrationsUpTo(102));
    db.exec(
      "insert into delegations (id, from_bot_id, to_bot_id, from_conversation_id, task_text, status, depth, created_at, updated_at) values ('dlg_old', 'bot_a', 'bot_b', 'conv_a', '旧任务', 'completed', 1, 1, 1)",
    );
    const applied = runMigrations(db, migrationsUrl('main'));
    expect(applied.map((m) => m.version)).toEqual(mainVersionsAfter(102));

    const row = db
      .prepare('select task_text, attachments_json from delegations where id = ?')
      .get('dlg_old') as { task_text: string; attachments_json: string };
    expect(row).toEqual({ task_text: '旧任务', attachments_json: '[]' });

    const service = new DelegationsService(createSqliteDatabase(db), systemClock);
    const delegation = await service.getOrThrow('dlg_old');
    expect(delegation.attachmentIds).toEqual([]);
    expect(delegation.taskText).toBe('旧任务');
    closeDatabase(db);
  });
});
