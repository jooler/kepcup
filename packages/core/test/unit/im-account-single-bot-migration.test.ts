import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { mainVersionsAfter } from '../support/migration-versions.js';

/**
 * 微信账号独占绑定迁移（main 0092）：旧库同一账号绑定多个 Bot 的行按
 * 「forward_enabled=1 优先 → coalesce(forward_updated_at, created_at) 最近 →
 * bot_id 升序」收敛为唯一归属；主键改为 account_id 后结构上拒绝第二行绑定。
 *
 * 注意：D156（main 0093）已把主键放开回 (account_id, bot_id)，所以这里只跑
 * 到 0092 检查该迁移本身的历史行为，现行 schema 由 im-multi-bot-migration 测试覆盖。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'im-single-bot-migration-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function openMainDb(): SqliteDatabase {
  return openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 13), KEY_INFO.mainDb),
  });
}

function migrationsUpTo(maxVersion: number): string {
  const source = migrationsUrl('main');
  const target = mkdtempSync(path.join(dir, 'migrations-main-'));
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    if (!/^\d{4}_.*\.sql$/.test(name)) continue;
    if (Number(name.slice(0, 4)) > maxVersion) continue;
    copyFileSync(path.join(source, name), path.join(target, name));
  }
  return target;
}

function seedAccount(db: SqliteDatabase, suffix: string, label: string): void {
  const instanceId = `pli_${suffix}`;
  db.prepare(
    "insert into plugin_instances (id, plugin_id, kind, title, config_json, created_at, updated_at) values (?, 'io.test/im', 'im', ?, '{}', 0, 0)",
  ).run(instanceId, label);
  db.prepare(
    "insert into im_accounts (id, instance_id, transport, api_base, label, status, config_json, created_at, updated_at) values (?, ?, 'ilink', 'https://ilinkai.weixin.qq.com', ?, 'ready', '{}', 0, 0)",
  ).run(`ima_${suffix}`, instanceId, label);
}

describe('main 0092 im_account_single_bot 迁移', () => {
  it('旧库（0091）多 Bot 绑定收敛为唯一归属，主键拒绝再次多绑', () => {
    const db = openMainDb();
    runMigrations(db, migrationsUpTo(91));
    db.prepare(
      "insert into plugins (id, version, origin, tier, state, enabled, package_sha256, dir, installed_at, updated_at) values ('io.test/im', '1.0.0', 'local', 'developer', 'installed', 1, 'sha', 'im@1.0.0', 0, 0)",
    ).run();
    seedAccount(db, 'x', '微信X');
    seedAccount(db, 'y', '微信Y');
    seedAccount(db, 'z', '微信Z');
    seedAccount(db, 'w', '微信W');

    const insertBinding = db.prepare(
      "insert into im_account_bots (account_id, bot_id, forward_enabled, forward_updated_at, alerts_paused, alert_times_json, created_at) values (?, ?, ?, ?, 0, '[]', ?)",
    );
    // X：已开启同步的 bot_b 优先于未开启但更晚的 bot_a。
    insertBinding.run('ima_x', 'bot_a', 0, null, 5);
    insertBinding.run('ima_x', 'bot_b', 1, 20, 5);
    // Y：都未开启同步时取 coalesce(forward_updated_at, created_at) 最近的一行（bot_c 50 > bot_a 30）。
    insertBinding.run('ima_y', 'bot_a', 0, null, 30);
    insertBinding.run('ima_y', 'bot_c', 0, 50, 10);
    // Z：完全并列时按 bot_id 升序保留 bot_a。
    insertBinding.run('ima_z', 'bot_b', 0, null, 40);
    insertBinding.run('ima_z', 'bot_a', 0, null, 40);
    // W：单行原样保留。
    insertBinding.run('ima_w', 'bot_c', 0, null, 60);

    const applied = runMigrations(db, migrationsUpTo(92));
    expect(applied.map((migration) => migration.version)).toEqual(mainVersionsAfter(91).filter((v) => v <= 92));

    const rows = db
      .prepare(
        'select account_id, bot_id, forward_enabled, forward_updated_at, created_at from im_account_bots order by account_id',
      )
      .all() as Array<{
      account_id: string;
      bot_id: string;
      forward_enabled: number;
      forward_updated_at: number | null;
      created_at: number;
    }>;
    expect(rows).toEqual([
      {
        account_id: 'ima_w',
        bot_id: 'bot_c',
        forward_enabled: 0,
        forward_updated_at: null,
        created_at: 60,
      },
      {
        account_id: 'ima_x',
        bot_id: 'bot_b',
        forward_enabled: 1,
        forward_updated_at: 20,
        created_at: 5,
      },
      {
        account_id: 'ima_y',
        bot_id: 'bot_c',
        forward_enabled: 0,
        forward_updated_at: 50,
        created_at: 10,
      },
      {
        account_id: 'ima_z',
        bot_id: 'bot_a',
        forward_enabled: 0,
        forward_updated_at: null,
        created_at: 40,
      },
    ]);

    // 主键改为 account_id：同一账号再插第二个 Bot 被数据库拒绝。
    expect(() =>
      db
        .prepare(
          "insert into im_account_bots (account_id, bot_id, forward_enabled, created_at) values ('ima_x', 'bot_c', 0, 99)",
        )
        .run(),
    ).toThrow();
    const index = db
      .prepare(
        "select name from sqlite_master where type = 'index' and name = 'im_account_bots_bot'",
      )
      .get();
    expect(index).toBeDefined();
    closeDatabase(db);
  });

  it('全新库：一个账号只允许一行绑定', () => {
    const db = openMainDb();
    runMigrations(db, migrationsUpTo(92));
    db.prepare(
      "insert into plugins (id, version, origin, tier, state, enabled, package_sha256, dir, installed_at, updated_at) values ('io.test/im', '1.0.0', 'local', 'developer', 'installed', 1, 'sha', 'im@1.0.0', 0, 0)",
    ).run();
    seedAccount(db, 'fresh', '微信');
    db.prepare(
      "insert into im_account_bots (account_id, bot_id, forward_enabled, created_at) values ('ima_fresh', 'bot_a', 1, 1)",
    ).run();
    expect(() =>
      db
        .prepare(
          "insert into im_account_bots (account_id, bot_id, forward_enabled, created_at) values ('ima_fresh', 'bot_b', 0, 2)",
        )
        .run(),
    ).toThrow();
    closeDatabase(db);
  });
});
