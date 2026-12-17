import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { mainVersionsAfter } from '../support/migration-versions.js';

/**
 * main 0093 im_multi_bot_routing：把 0092 收敛回的单行绑定放开为
 * (account_id, bot_id) 复合主键（保留既有行），加 im_accounts.history_seq 与
 * im_history 表（双向历史，唯一键防重，卸载级联）。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'im-multi-bot-migration-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function openMainDb(): SqliteDatabase {
  return openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 17), KEY_INFO.mainDb),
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

describe('main 0093 im_multi_bot_routing 迁移', () => {
  it('旧库（0092）的绑定行保留，主键放开为多 Bot，新增 history_seq 与 im_history', () => {
    const db = openMainDb();
    runMigrations(db, migrationsUpTo(92));
    db.prepare(
      "insert into plugins (id, version, origin, tier, state, enabled, package_sha256, dir, installed_at, updated_at) values ('io.test/im', '1.0.0', 'local', 'developer', 'installed', 1, 'sha', 'im@1.0.0', 0, 0)",
    ).run();
    db.prepare(
      "insert into plugin_instances (id, plugin_id, kind, title, config_json, created_at, updated_at) values ('pli_x', 'io.test/im', 'im', '微信X', '{}', 0, 0)",
    ).run();
    db.prepare(
      "insert into im_accounts (id, instance_id, transport, api_base, label, status, config_json, created_at, updated_at) values ('ima_x', 'pli_x', 'ilink', 'https://ilinkai.weixin.qq.com', '微信X', 'ready', '{}', 0, 0)",
    ).run();
    db.prepare(
      "insert into im_account_bots (account_id, bot_id, forward_enabled, forward_updated_at, alerts_paused, alert_times_json, created_at) values ('ima_x', 'bot_a', 1, 20, 0, '[]', 5)",
    ).run();

    const applied = runMigrations(db, migrationsUrl('main'));
    expect(applied.map((migration) => migration.version)).toEqual(mainVersionsAfter(92));

    // 旧绑定行原样保留（含同步开关与时间）。
    expect(
      db
        .prepare(
          'select account_id, bot_id, forward_enabled, forward_updated_at, created_at from im_account_bots',
        )
        .all(),
    ).toEqual([
      {
        account_id: 'ima_x',
        bot_id: 'bot_a',
        forward_enabled: 1,
        forward_updated_at: 20,
        created_at: 5,
      },
    ]);
    // 复合主键放开：同一账号可再绑第二个 Bot。
    db.prepare(
      "insert into im_account_bots (account_id, bot_id, forward_enabled, created_at) values ('ima_x', 'bot_b', 0, 6)",
    ).run();
    expect(
      (
        db.prepare('select count(*) as n from im_account_bots where account_id = ?').get('ima_x') as {
          n: number;
        }
      ).n,
    ).toBe(2);

    // history_seq 默认 0。
    expect(
      (
        db.prepare('select history_seq from im_accounts where id = ?').get('ima_x') as {
          history_seq: number;
        }
      ).history_seq,
    ).toBe(0);

    // im_history：写入 + (account, seq) / (account, direction, ref_id) 唯一。
    const insert = db.prepare(
      "insert into im_history (id, account_id, seq, direction, bot_id, ref_id, text, routed_bot_id, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run('imh_1', 'ima_x', 1, 'in', null, 'm1', '你好', null, 10);
    insert.run('imh_2', 'ima_x', 2, 'out', 'bot_a', 'msg_1', '[[bot::A]]: 你好', null, 11);
    expect(() => insert.run('imh_3', 'ima_x', 3, 'in', null, 'm1', '重复', null, 12)).toThrow();
    expect(() => insert.run('imh_4', 'ima_x', 2, 'out', 'bot_b', 'msg_2', 'dup seq', null, 13)).toThrow();

    // 卸载级联：删实例清账号与历史 / 绑定。
    db.prepare('delete from plugin_instances where id = ?').run('pli_x');
    expect((db.prepare('select count(*) as n from im_history').get() as { n: number }).n).toBe(0);
    expect((db.prepare('select count(*) as n from im_account_bots').get() as { n: number }).n).toBe(0);
    closeDatabase(db);
  });
});
