import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { mainVersionsAfter } from '../support/migration-versions.js';

/**
 * main 0094 conversation_workdirs（多工作目录）：新表 + partial unique index
 * 保证同一对话最多一个主目录；存量 `conversations.workdir_id` 回填成主绑定，
 * 悬空引用（workdirs 无对应行）不阻塞外键插入。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'conversation-workdirs-'));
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

describe('main 0094 conversation_workdirs', () => {
  it('backfills legacy single workdir as primary and enforces one primary per conversation', () => {
    const db = openMainDb();
    runMigrations(db, migrationsUpTo(93));
    db.prepare(
      "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_1', 'a', '{}', 'active', 0, 0)",
    ).run();
    db.prepare(
      "insert into workdirs (id, path, name, protect_rules_json, status, created_at, last_used_at) values ('wkd_1', '/tmp/wd-1', 'wd-1', '{\"denyRead\":[],\"denyWrite\":[]}', 'available', 10, 10)",
    ).run();
    db.prepare(
      "insert into workdirs (id, path, name, protect_rules_json, status, created_at, last_used_at) values ('wkd_2', '/tmp/wd-2', 'wd-2', '{\"denyRead\":[],\"denyWrite\":[]}', 'available', 10, 10)",
    ).run();
    db.prepare(
      "insert into conversations (id, type, direct_bot_id, workdir_id, read_only, created_at) values ('conv_1', 'direct', 'bot_1', 'wkd_1', 0, 20)",
    ).run();
    // A dangling legacy reference (no workdirs row) must not block the migration.
    db.prepare(
      "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_2', 'b', '{}', 'active', 0, 0)",
    ).run();
    db.prepare(
      "insert into conversations (id, type, direct_bot_id, workdir_id, read_only, created_at) values ('conv_2', 'direct', 'bot_2', 'wkd_missing', 0, 20)",
    ).run();

    const applied = runMigrations(db, migrationsUrl('main'));
    expect(applied.map((m) => m.version)).toEqual(mainVersionsAfter(93));

    expect(
      db
        .prepare(
          'select conversation_id, workdir_id, is_primary, created_at from conversation_workdirs',
        )
        .all(),
    ).toEqual([{ conversation_id: 'conv_1', workdir_id: 'wkd_1', is_primary: 1, created_at: 20 }]);

    // A second primary for the same conversation is rejected by the partial unique index.
    expect(() =>
      db
        .prepare(
          'insert into conversation_workdirs (conversation_id, workdir_id, is_primary, created_at) values (?, ?, 1, ?)',
        )
        .run('conv_1', 'wkd_2', 30),
    ).toThrow();
    // A non-primary binding is allowed.
    db.prepare(
      'insert into conversation_workdirs (conversation_id, workdir_id, is_primary, created_at) values (?, ?, 0, ?)',
    ).run('conv_1', 'wkd_2', 30);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });
});
