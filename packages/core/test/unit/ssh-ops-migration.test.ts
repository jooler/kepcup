import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { mainVersionsAfter } from '../support/migration-versions.js';

/**
 * D152 SSH 运维（design 65 §4 / §4.6 / §4.7）：main 0091 新增 5 张 SSH 表，
 * 并重建 approvals（kind CHECK 增 'ssh_exec' / 'ssh_sftp'）与 plugin_instances
 * （kind CHECK 增 'ssh-host'）。
 *
 * 升级路径用「真实迁移目录截到 0090」建旧库、预置旧 kind 的行，再跑全量迁移，断言
 * 行不丢、旧 kind 可读、新 kind 可写、CHECK 仍拒绝非法值；新库侧断言表 / 索引 / FK /
 * PK / CHECK 全部生效。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'ssh-ops-migration-'));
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
  const target = mkdtempSync(path.join(dir, 'migrations-main-'));
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    if (!/^\d{4}_.*\.sql$/.test(name)) continue;
    if (Number(name.slice(0, 4)) > maxVersion) continue;
    copyFileSync(path.join(source, name), path.join(target, name));
  }
  return target;
}

function insertApproval(db: SqliteDatabase, id: string, kind: string, status = 'pending'): void {
  db.prepare(
    "insert into approvals (id, kind, payload_json, status, created_at) values (?, ?, '{}', ?, 1)",
  ).run(id, kind, status);
}

function insertPlugin(db: SqliteDatabase, id: string): void {
  db.prepare(
    "insert into plugins (id, version, origin, tier, state, package_sha256, dir, installed_at, updated_at) values (?, '0.1.0', 'local', 'developer', 'installed', 'sha', '/tmp/plugin', 1, 1)",
  ).run(id);
}

function insertInstance(
  db: SqliteDatabase,
  id: string,
  pluginId: string,
  kind: string,
  title = id,
): void {
  db.prepare(
    'insert into plugin_instances (id, plugin_id, kind, title, created_at, updated_at) values (?, ?, ?, ?, 1, 1)',
  ).run(id, pluginId, kind, title);
}

function insertHost(db: SqliteDatabase, id: string, instanceId: string | null = null): void {
  db.prepare(
    "insert into ssh_hosts (id, instance_id, label, host, username, auth_method, created_at, updated_at) values (?, ?, ?, 'example.com', 'deploy', 'private_key', 1, 1)",
  ).run(id, instanceId, id);
}

/** Table names / index names actually present in the SQLite file. */
function sqliteObjects(db: SqliteDatabase, type: 'table' | 'index'): string[] {
  return (
    db.prepare(`select name from sqlite_master where type = ? order by name`).all(type) as Array<{
      name: string;
    }>
  ).map((row) => row.name);
}

function indexSql(db: SqliteDatabase, name: string): string {
  const row = db
    .prepare("select sql from sqlite_master where type = 'index' and name = ?")
    .get(name) as { sql: string } | undefined;
  expect(row, `index ${name} exists`).toBeDefined();
  return row?.sql ?? '';
}

describe('main 0091 ssh_ops 迁移', () => {
  it('旧库（0090）升级：旧 kind 行保留，新 kind 可写，非法值仍被拒绝', () => {
    const db = openMainDb();
    runMigrations(db, migrationsUpTo(90));

    insertPlugin(db, 'io.test/ssh-ops');
    insertInstance(db, 'pi_old_mail', 'io.test/ssh-ops', 'mail', 'Old mail');
    db.prepare(
      "insert into mail_accounts (id, address, label, provider, imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure, username, created_at, updated_at, instance_id) values ('ma_old', 'a@b.example', 'Old', 'custom', 'imap.example', 993, 'tls', 'smtp.example', 465, 'tls', 'a@b.example', 1, 1, 'pi_old_mail')",
    ).run();
    // A row that sets every column away from its default, to prove the rebuild
    // copies the full definition rather than a subset.
    db.prepare(
      "insert into approvals (id, kind, bot_id, conversation_id, run_id, payload_json, status, decision_json, auto_approved, message_id, created_at, decided_at) values ('apr_full', 'mail_send', 'bot_1', 'conv_1', 'run_1', '{\"command\":\"ls\"}', 'approved', '{\"duration\":\"once\"}', 1, 'msg_1', 111, 222)",
    ).run();
    db.prepare(
      "insert into plugin_instances (id, plugin_id, kind, title, config_json, created_at, updated_at) values ('pi_full', 'io.test/ssh-ops', 'im', 'Full instance', '{\"a\":1}', 333, 444)",
    ).run();
    // Other tables that reference plugin_instances / depend on plugin_items stay
    // untouched by the rebuild.
    db.prepare(
      "insert into im_accounts (id, instance_id, transport, api_base, label, status, created_at, updated_at) values ('im_old', 'pi_full', 'webhook', 'https://im.example', 'IM Old', 'ready', 1, 1)",
    ).run();
    db.prepare(
      "insert into plugin_items (plugin_id, kind, ref) values ('io.test/ssh-ops', 'mail', 'acct_1')",
    ).run();
    insertApproval(db, 'apr_mail', 'mail_send');
    insertApproval(db, 'apr_cc', 'computer_control');
    insertApproval(db, 'apr_wt', 'worktree_apply');

    // The old CHECKs (before 0091) reject the SSH kinds and instance kind.
    expect(() => insertApproval(db, 'apr_exec_old', 'ssh_exec')).toThrow(/CHECK/);
    expect(() => insertInstance(db, 'pi_ssh_old', 'io.test/ssh-ops', 'ssh-host')).toThrow(/CHECK/);

    const applied = runMigrations(db, migrationsUrl('main'));
    expect(applied.map((entry) => entry.version)).toEqual(mainVersionsAfter(90));
    expect(applied[0]?.file).toBe('0091_ssh_ops.sql');

    // Both rebuilt tables keep their rows and values.
    expect(db.prepare('select id, kind from approvals order by id').all()).toEqual([
      { id: 'apr_cc', kind: 'computer_control' },
      { id: 'apr_full', kind: 'mail_send' },
      { id: 'apr_mail', kind: 'mail_send' },
      { id: 'apr_wt', kind: 'worktree_apply' },
    ]);
    expect(db.prepare('select id, kind, title from plugin_instances order by id').all()).toEqual([
      { id: 'pi_full', kind: 'im', title: 'Full instance' },
      { id: 'pi_old_mail', kind: 'mail', title: 'Old mail' },
    ]);
    expect(db.prepare('select instance_id from mail_accounts where id = ?').get('ma_old')).toEqual({
      instance_id: 'pi_old_mail',
    });

    // Full-column round-trip: every approval / instance field survives the rebuild.
    expect(
      db
        .prepare(
          'select id, kind, bot_id, conversation_id, run_id, payload_json, status, decision_json, auto_approved, message_id, created_at, decided_at from approvals where id = ?',
        )
        .get('apr_full'),
    ).toEqual({
      id: 'apr_full',
      kind: 'mail_send',
      bot_id: 'bot_1',
      conversation_id: 'conv_1',
      run_id: 'run_1',
      payload_json: '{"command":"ls"}',
      status: 'approved',
      decision_json: '{"duration":"once"}',
      auto_approved: 1,
      message_id: 'msg_1',
      created_at: 111,
      decided_at: 222,
    });
    expect(
      db
        .prepare(
          'select id, plugin_id, kind, title, config_json, created_at, updated_at from plugin_instances where id = ?',
        )
        .get('pi_full'),
    ).toEqual({
      id: 'pi_full',
      plugin_id: 'io.test/ssh-ops',
      kind: 'im',
      title: 'Full instance',
      config_json: '{"a":1}',
      created_at: 333,
      updated_at: 444,
    });
    // Neighbouring plugin tables are not disturbed by the plugin_instances rebuild.
    expect(
      db
        .prepare('select instance_id, transport, label, status from im_accounts where id = ?')
        .get('im_old'),
    ).toEqual({ instance_id: 'pi_full', transport: 'webhook', label: 'IM Old', status: 'ready' });
    expect(db.prepare('select plugin_id, kind, ref from plugin_items').all()).toEqual([
      { plugin_id: 'io.test/ssh-ops', kind: 'mail', ref: 'acct_1' },
    ]);
    // plugin_items.kind is intentionally unchanged: ssh-host is an instance, not an item.
    expect(() =>
      db
        .prepare(
          "insert into plugin_items (plugin_id, kind, ref) values ('io.test/ssh-ops', 'ssh-host', 'host_1')",
        )
        .run(),
    ).toThrow(/CHECK/);

    // The widened CHECKs accept the SSH kinds ...
    insertApproval(db, 'apr_exec', 'ssh_exec');
    insertApproval(db, 'apr_sftp', 'ssh_sftp');
    insertInstance(db, 'pi_ssh', 'io.test/ssh-ops', 'ssh-host', 'SSH host');
    // ... and still reject unknown values.
    expect(() => insertApproval(db, 'apr_bad', 'not_a_kind')).toThrow(/CHECK/);
    expect(() => insertInstance(db, 'pi_bad', 'io.test/ssh-ops', 'ftp-host')).toThrow(/CHECK/);

    // Rebuild recreated the index.
    expect(indexSql(db, 'approvals_pending')).toMatch(
      /approvals"?\s*\("status", "conversation_id"\)/,
    );

    // The rebuilt parent still has an enforced ON DELETE SET NULL on children.
    db.prepare("delete from plugin_instances where id = 'pi_old_mail'").run();
    expect(db.prepare('select instance_id from mail_accounts where id = ?').get('ma_old')).toEqual({
      instance_id: null,
    });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    closeDatabase(db);
  });

  it('新库全量迁移：5 张表、索引、FK、PK 与 CHECK 全部生效', () => {
    const db = openMainDb();
    runMigrations(db, migrationsUrl('main'));

    const tables = sqliteObjects(db, 'table');
    for (const table of [
      'ssh_hosts',
      'ssh_host_jumps',
      'ssh_host_bots',
      'ssh_known_hosts',
      'ssh_host_grants',
    ]) {
      expect(tables).toContain(table);
    }

    // Every SSH index from the design (§4.1-§4.5) exists, and only those.
    const indexNames = sqliteObjects(db, 'index').filter((name) => name.startsWith('ssh_'));
    expect(new Set(indexNames)).toEqual(
      new Set([
        'ssh_host_bots_bot',
        'ssh_host_grants_conversation',
        'ssh_host_grants_expiry',
        'ssh_host_grants_live',
        'ssh_host_jumps_by_jump',
        'ssh_hosts_instance',
        'ssh_hosts_live',
        'ssh_known_hosts_port',
      ]),
    );
    expect(indexSql(db, 'ssh_hosts_instance')).toMatch(/WHERE instance_id IS NOT NULL/);
    expect(indexSql(db, 'ssh_host_grants_live')).toMatch(/WHERE revoked_at IS NULL/);
    expect(indexSql(db, 'ssh_host_grants_conversation')).toMatch(
      /WHERE conversation_id IS NOT NULL/,
    );
    expect(indexSql(db, 'ssh_host_grants_expiry')).toMatch(/WHERE revoked_at IS NULL/);

    // ssh_hosts defaults and CHECKs.
    insertHost(db, 'ssh_a');
    expect(db.prepare('select port, tags, notes from ssh_hosts where id = ?').get('ssh_a')).toEqual({
      port: 22,
      tags: '',
      notes: '',
    });
    expect(() =>
      db
        .prepare(
          "insert into ssh_hosts (id, label, host, port, username, auth_method, created_at, updated_at) values ('ssh_bad_port', 'p', 'h', 65536, 'u', 'private_key', 1, 1)",
        )
        .run(),
    ).toThrow(/CHECK/);
    expect(() =>
      db
        .prepare(
          "insert into ssh_hosts (id, label, host, username, auth_method, created_at, updated_at) values ('ssh_bad_auth', 'a', 'h', 'u', 'agent', 1, 1)",
        )
        .run(),
    ).toThrow(/CHECK/);
    expect(() => insertHost(db, 'ssh_a')).toThrow(/UNIQUE/);

    // instance_id: FK rejects an unknown instance, then SET NULL on delete.
    expect(() => insertHost(db, 'ssh_missing_instance', 'pi_missing')).toThrow(/FOREIGN KEY/);
    insertPlugin(db, 'io.test/ssh-ops');
    insertInstance(db, 'pi_a', 'io.test/ssh-ops', 'ssh-host', 'Host A');
    db.prepare("update ssh_hosts set instance_id = 'pi_a' where id = 'ssh_a'").run();
    db.prepare("delete from plugins where id = 'io.test/ssh-ops'").run();
    expect(db.prepare("select instance_id from ssh_hosts where id = 'ssh_a'").get()).toEqual({
      instance_id: null,
    });

    // ssh_host_jumps: self-loop CHECK, PK (host_id, position), UNIQUE pair,
    // and ON DELETE RESTRICT for a host used as a jump.
    insertHost(db, 'ssh_jump');
    insertHost(db, 'ssh_jump2');
    insertHost(db, 'ssh_target');
    expect(() =>
      db
        .prepare(
          "insert into ssh_host_jumps (host_id, jump_host_id, position) values ('ssh_target', 'ssh_target', 0)",
        )
        .run(),
    ).toThrow(/CHECK/);
    db.prepare(
      "insert into ssh_host_jumps (host_id, jump_host_id, position) values ('ssh_target', 'ssh_jump', 0)",
    ).run();
    // PK (host_id, position) rejects a second entry at the same position.
    expect(() =>
      db
        .prepare(
          "insert into ssh_host_jumps (host_id, jump_host_id, position) values ('ssh_target', 'ssh_jump2', 0)",
        )
        .run(),
    ).toThrow(/UNIQUE/);
    // UNIQUE (host_id, jump_host_id) rejects the same jump at another position.
    expect(() =>
      db
        .prepare(
          "insert into ssh_host_jumps (host_id, jump_host_id, position) values ('ssh_target', 'ssh_jump', 1)",
        )
        .run(),
    ).toThrow(/UNIQUE/);
    expect(() => db.prepare("delete from ssh_hosts where id = 'ssh_jump'").run()).toThrow(
      /FOREIGN KEY/,
    );
    // Deleting the final host cascades its jump chain entries.
    db.prepare("delete from ssh_hosts where id = 'ssh_target'").run();
    expect(db.prepare('select count(*) as n from ssh_host_jumps').get()).toEqual({ n: 0 });

    // ssh_known_hosts: multi key type allowed, the PK triple is unique.
    db.prepare(
      "insert into ssh_known_hosts (host_id, host_port_key, key_type, fingerprint_sha256, public_key, source, created_at, updated_at) values ('ssh_a', 'example.com:22', 'ssh-ed25519', 'fp1', 'key1', 'user_pin', 1, 1)",
    ).run();
    db.prepare(
      "insert into ssh_known_hosts (host_id, host_port_key, key_type, fingerprint_sha256, public_key, source, created_at, updated_at) values ('ssh_a', 'example.com:22', 'ssh-rsa', 'fp2', 'key2', 'user_replaced', 1, 1)",
    ).run();
    expect(() =>
      db
        .prepare(
          "insert into ssh_known_hosts (host_id, host_port_key, key_type, fingerprint_sha256, public_key, source, created_at, updated_at) values ('ssh_a', 'example.com:22', 'ssh-ed25519', 'fp3', 'key3', 'user_pin', 1, 1)",
        )
        .run(),
    ).toThrow(/UNIQUE/);
    expect(() =>
      db
        .prepare(
          "insert into ssh_known_hosts (host_id, host_port_key, key_type, fingerprint_sha256, public_key, source, created_at, updated_at) values ('ssh_a', 'example.com:22', 'ssh-dss', 'fp4', 'key4', 'auto', 1, 1)",
        )
        .run(),
    ).toThrow(/CHECK/);

    // ssh_host_bots: PK (host_id, bot_id); bot_id has no FK (soft-deleted bots).
    db.prepare(
      "insert into ssh_host_bots (host_id, bot_id, created_at) values ('ssh_a', 'bot_1', 1)",
    ).run();
    expect(() =>
      db
        .prepare(
          "insert into ssh_host_bots (host_id, bot_id, created_at) values ('ssh_a', 'bot_1', 2)",
        )
        .run(),
    ).toThrow(/UNIQUE/);

    // ssh_host_grants: verb CHECK, unique id, conversation FK, cascade on host.
    db.prepare("insert into conversations (id, type, created_at) values ('conv_1', 'direct', 1)").run();
    const insertGrant = db.prepare(
      "insert into ssh_host_grants (id, bot_id, host_id, conversation_id, verb, action_hash, action_preview, created_at, expires_at) values (?, ?, ?, ?, ?, ?, ?, 1, 2)",
    );
    insertGrant.run('sshg_1', 'bot_1', 'ssh_a', 'conv_1', 'exec', 'hash', 'uptime');
    insertGrant.run('sshg_2', 'bot_1', 'ssh_a', null, 'sftp_read', 'hash2', '/tmp/x');
    expect(() => insertGrant.run('sshg_1', 'bot_1', 'ssh_a', null, 'exec', 'h', 'p')).toThrow(
      /UNIQUE/,
    );
    expect(() => insertGrant.run('sshg_bad', 'bot_1', 'ssh_a', null, 'exec_all', 'h', 'p')).toThrow(
      /CHECK/,
    );
    expect(() => insertGrant.run('sshg_fk', 'bot_1', 'ssh_nope', null, 'exec', 'h', 'p')).toThrow(
      /FOREIGN KEY/,
    );
    db.prepare("delete from conversations where id = 'conv_1'").run();
    expect(db.prepare("select count(*) as n from ssh_host_grants where id = 'sshg_1'").get()).toEqual(
      { n: 0 },
    );
    db.prepare("delete from ssh_hosts where id = 'ssh_a'").run();
    expect(db.prepare('select count(*) as n from ssh_host_grants').get()).toEqual({ n: 0 });
    expect(db.prepare('select count(*) as n from ssh_known_hosts').get()).toEqual({ n: 0 });
    expect(db.prepare('select count(*) as n from ssh_host_bots').get()).toEqual({ n: 0 });

    expect(db.pragma('foreign_key_check')).toEqual([]);
    closeDatabase(db);
  });
});
