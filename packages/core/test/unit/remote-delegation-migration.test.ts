import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { mainVersionsAfter } from '../support/migration-versions.js';

/**
 * 跨实例委派 main 0097：conversations 重建（type CHECK 追加 remote_delegation），
 * delegations 加 5 个远程列 + 唯一部分索引，新增团队端账本 remote_delegations。
 * 升级路径用「真实迁移目录截到 0096」建旧库，预置旧行，再跑全量迁移断言不丢数据。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'remote-delegation-migration-'));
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

function insertBot(db: SqliteDatabase, id: string): void {
  db.prepare(
    "insert into bots (id, name, profile_json, status, created_at, updated_at) values (?, ?, '{}', 'active', 0, 0)",
  ).run(id, id);
}

function insertConversation(
  db: SqliteDatabase,
  input: { id: string; type: string; extra?: string; params?: unknown[] },
): void {
  db.prepare(
    `insert into conversations (id, type${input.extra ?? ''}, created_at) values (?, ?${input.params !== undefined && input.params.length > 0 ? ', ' + input.params.map(() => '?').join(', ') : ''}, 100)`,
  ).run(input.id, input.type, ...(input.params ?? []));
}

function insertDelegation(db: SqliteDatabase, id: string): void {
  db.prepare(
    `insert into delegations
       (id, from_bot_id, to_bot_id, from_conversation_id, task_text, status, depth,
        intent, task_ids_json, created_at, updated_at)
     values (?, 'bot_a', 'bot_b', 'conv_direct', 'task', 'working', 1, 'request', '[]', 100, 100)`,
  ).run(id);
}

describe('main 0097 remote_delegation 迁移', () => {
  it('旧库（0096）升级：conversations 行保留，新 type 可写；delegations 加列与唯一索引；remote_delegations 生效', () => {
    const db = openMainDb();
    runMigrations(db, migrationsUpTo(96));
    insertBot(db, 'bot_a');
    insertBot(db, 'bot_b');
    insertConversation(db, {
      id: 'conv_direct',
      type: 'direct',
      extra: ', direct_bot_id, owner_principal_id, read_only',
      params: ['bot_a', 'mbr_1', 0],
    });
    insertConversation(db, {
      id: 'conv_pair',
      type: 'bot_direct',
      extra: ', from_bot_id, to_bot_id, pair_key, read_only',
      params: ['bot_a', 'bot_b', 'owner:|bot_a:bot_b', 0],
    });
    insertDelegation(db, 'dlg_old');

    // 旧 CHECK 拒绝 remote_delegation（迁移前）。
    expect(() => insertConversation(db, { id: 'conv_old_rem', type: 'remote_delegation' })).toThrow(
      /CHECK/,
    );

    const applied = runMigrations(db, migrationsUrl('main'));
    expect(applied.map((entry) => entry.version)).toEqual(mainVersionsAfter(96));
    expect(applied[0]?.file).toBe('0097_remote_delegation.sql');

    // 重建后旧行与全部列保留（含 0096 的 pair_key / owner）。
    expect(
      db
        .prepare(
          'select id, type, direct_bot_id, owner_principal_id, read_only from conversations where id = ?',
        )
        .get('conv_direct'),
    ).toEqual({
      id: 'conv_direct',
      type: 'direct',
      direct_bot_id: 'bot_a',
      owner_principal_id: 'mbr_1',
      read_only: 0,
    });
    expect(
      db.prepare('select id, type, pair_key from conversations where id = ?').get('conv_pair'),
    ).toEqual({ id: 'conv_pair', type: 'bot_direct', pair_key: 'owner:|bot_a:bot_b' });

    // 新 type 可写；非法 type 仍被 CHECK 拒绝。
    insertConversation(db, { id: 'conv_rem', type: 'remote_delegation' });
    expect(() => insertConversation(db, { id: 'conv_bad', type: 'nope' })).toThrow(/CHECK/);

    // 旧索引仍生效（unique pair_key）。
    expect(() =>
      insertConversation(db, {
        id: 'conv_pair_dup',
        type: 'bot_direct',
        extra: ', from_bot_id, to_bot_id, pair_key, read_only',
        params: ['bot_a', 'bot_b', 'owner:|bot_a:bot_b', 0],
      }),
    ).toThrow(/UNIQUE/);

    // delegations：旧行远程列为 NULL；新列可写（含 0098 的 remote_principal_id）。
    expect(
      db
        .prepare(
          'select remote_direction, remote_server_id, remote_server_name, remote_peer_name, remote_delegation_id, remote_principal_id from delegations where id = ?',
        )
        .get('dlg_old'),
    ).toEqual({
      remote_direction: null,
      remote_server_id: null,
      remote_server_name: null,
      remote_peer_name: null,
      remote_delegation_id: null,
      remote_principal_id: null,
    });
    db.prepare(
      `update delegations set remote_direction = 'outbound', remote_server_id = 'srv_a',
         remote_server_name = '团队A', remote_peer_name = '团队甲', remote_delegation_id = 'req_1'
       where id = 'dlg_old'`,
    ).run();
    expect(
      db
        .prepare(
          'select remote_direction, remote_server_id, remote_delegation_id from delegations where id = ?',
        )
        .get('dlg_old'),
    ).toEqual({
      remote_direction: 'outbound',
      remote_server_id: 'srv_a',
      remote_delegation_id: 'req_1',
    });

    // 唯一部分索引：同 (server, direction, remote id) 第二行被拒；NULL 不参与。
    expect(() =>
      db
        .prepare(
          `insert into delegations
             (id, from_bot_id, to_bot_id, from_conversation_id, task_text, status, depth,
              intent, task_ids_json, remote_direction, remote_server_id, remote_delegation_id,
              created_at, updated_at)
           values ('dlg_dup', 'bot_a', 'bot_b', 'conv_direct', 'task', 'working', 1,
              'request', '[]', 'outbound', 'srv_a', 'req_1', 100, 100)`,
        )
        .run(),
    ).toThrow(/UNIQUE/);
    expect(() => insertDelegation(db, 'dlg_local_1')).not.toThrow();
    expect(() => insertDelegation(db, 'dlg_local_2')).not.toThrow();

    // remote_delegations：表、列、默认值、索引全部生效；同 id 冲突。
    const columns = (
      db.prepare('pragma table_info(remote_delegations)').all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(columns).toEqual([
      'id',
      'direction',
      'principal_id',
      'from_bot_id',
      'from_bot_name',
      'from_conversation_id',
      'to_bot_id',
      'to_bot_name',
      'task_text',
      'intent',
      'status',
      'conversation_id',
      'run_id',
      'task_ids_json',
      'result_excerpt',
      'error_text',
      'cancel_requested',
      'local_terminal_ack',
      'local_delegation_id',
      'target_connection_id',
      'created_at',
      'updated_at',
    ]);
    db.prepare(
      `insert into remote_delegations
         (id, direction, principal_id, from_bot_id, from_bot_name, to_bot_id, to_bot_name,
          task_text, status, created_at, updated_at)
       values ('req_1', 'inbound', 'mbr_1', 'bot_local', '本机甲', 'bot_team', '团队乙',
          '任务', 'working', 1, 2)`,
    ).run();
    expect(
      db
        .prepare(
          'select intent, cancel_requested, local_terminal_ack from remote_delegations where id = ?',
        )
        .get('req_1'),
    ).toEqual({ intent: 'request', cancel_requested: 0, local_terminal_ack: 0 });
    expect(() =>
      db
        .prepare(
          `insert into remote_delegations
             (id, direction, principal_id, from_bot_id, from_bot_name, to_bot_id, to_bot_name,
              task_text, status, created_at, updated_at)
           values ('req_1', 'inbound', 'mbr_1', 'x', 'x', 'y', 'y', 't', 'working', 1, 2)`,
        )
        .run(),
    ).toThrow(/UNIQUE|PRIMARY/i);

    const indexes = (
      db
        .prepare(
          "select name from sqlite_master where type = 'index' and tbl_name = 'remote_delegations'",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(indexes).toEqual(
      expect.arrayContaining(['remote_delegations_by_principal', 'remote_delegations_by_status']),
    );
  });
});
