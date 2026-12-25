import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { migrationTargetVersion, runMigrations } from '../../src/infra/migrate.js';

/**
 * 0095_remote_push_tokens：remote_push_tokens 表（APNs token 登记）。用「真实迁移
 * 目录截到 0094」建旧库再跑全量，验证升级路径与约束（平台 / 环境枚举 / 主键）。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'remote-push-migration-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function openMainDb(): SqliteDatabase {
  return openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 9), KEY_INFO.mainDb),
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

describe('0095 remote_push_tokens 迁移', () => {
  it('旧库（0094）升级后出现 remote_push_tokens，约束生效', () => {
    const db = openMainDb();
    runMigrations(db, migrationsUpTo(94));
    expect(
      db.prepare("select 1 from sqlite_master where name = 'remote_push_tokens'").get(),
    ).toBeUndefined();

    const applied = runMigrations(db, migrationsUrl('main'));
    expect(applied[applied.length - 1]?.version).toBe(
      migrationTargetVersion(migrationsUrl('main')),
    );
    expect(applied.some((migration) => migration.version === 95)).toBe(true);

    db.prepare(
      "insert into remote_devices (device_id, name, key_fingerprint, psk_mode, token_hash, created_at) values ('dev_x', '手机', 'a', 'x25519', null, 1)",
    ).run();
    db.prepare(
      "insert into remote_push_tokens (device_id, platform, token, environment, updated_at) values ('dev_x', 'ios', 'aaaa', 'sandbox', 1)",
    ).run();
    // 主键约束：同一设备只能一条登记（重报走 upsert 覆盖）。
    expect(() =>
      db
        .prepare(
          "insert into remote_push_tokens (device_id, platform, token, environment, updated_at) values ('dev_x', 'ios', 'bbbb', 'production', 2)",
        )
        .run(),
    ).toThrow();
    // 枚举约束：platform 仅 ios，environment 仅 production / sandbox。
    expect(() =>
      db
        .prepare(
          "insert into remote_push_tokens (device_id, platform, token, environment, updated_at) values ('dev_x2', 'android', 'aaaa', 'production', 1)",
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          "insert into remote_push_tokens (device_id, platform, token, environment, updated_at) values ('dev_x3', 'ios', 'aaaa', 'staging', 1)",
        )
        .run(),
    ).toThrow();
    closeDatabase(db);
  });
});
