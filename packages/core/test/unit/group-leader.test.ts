import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { canManageGroupMemberPair } from '../../src/domain/bots.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { migrationTargetVersion, runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { BotsService } from '../../src/domain/bots.js';
import type { Clock } from '../../src/infra/clock.js';
import type { Bot } from '@kepcup/shared';

/**
 * 0099 分组负责人（分组大管家）：
 * - bots.group_leader 列（bool01 默认 0）+ 部分唯一索引 bots_one_active_group_leader；
 * - setGroupLeader 开 / 关 / 替换 / 拒绝；setKind 清负责人；markDeleted 清负责人；
 * - canManageGroupMember 真值表（同组 active、非管家、非自己）。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'bot-group-leader-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const clock: Clock = { now: () => 1_000 };

function openMainDb(): SqliteDatabase {
  const db = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 17), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  return db;
}

function makeRig(): { db: SqliteDatabase; bots: BotsService } {
  const db = openMainDb();
  return { db, bots: new BotsService(createSqliteDatabase(db), clock) };
}

describe('0099 bot group_leader migration', () => {
  it('adds group_leader (default 0) and the one-active-leader partial unique index', () => {
    const db = openMainDb();
    try {
      expect(db.pragma('user_version', { simple: true })).toBe(
        migrationTargetVersion(migrationsUrl('main')),
      );
      const columns = db.prepare('pragma table_info(bots)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>;
      const column = columns.find((entry) => entry.name === 'group_leader');
      expect(column).toMatchObject({ type: 'INTEGER', notnull: 1, dflt_value: '0' });

      const indexes = db.prepare('pragma index_list(bots)').all() as Array<{
        name: string;
        unique: number;
        partial: number;
      }>;
      const index = indexes.find((entry) => entry.name === 'bots_one_active_group_leader');
      expect(index).toMatchObject({ unique: 1, partial: 1 });

      db.prepare(
        "insert into bots (id, name, bio, profile_json, status, kind, group_leader, created_at, updated_at) values ('b1', 'A', '', '{}', 'active', 'coding', 1, 1, 1)",
      ).run();
      expect(() =>
        db
          .prepare(
            "insert into bots (id, name, bio, profile_json, status, kind, group_leader, created_at, updated_at) values ('b2', 'B', '', '{}', 'active', 'coding', 1, 1, 1)",
          )
          .run(),
      ).toThrow();
      // 别的分组允许各有一个负责人。
      expect(() =>
        db
          .prepare(
            "insert into bots (id, name, bio, profile_json, status, kind, group_leader, created_at, updated_at) values ('b3', 'C', '', '{}', 'active', 'writing', 1, 1, 1)",
          )
          .run(),
      ).not.toThrow();
    } finally {
      closeDatabase(db);
    }
  });

  it('accepts the new group_leader_action approval kind and still rejects unknown kinds', () => {
    const db = openMainDb();
    try {
      const insert = (id: string, kind: string): void => {
        db.prepare(
          "insert into approvals (id, kind, payload_json, status, created_at) values (?, ?, '{}', 'pending', 1)",
        ).run(id, kind);
      };
      expect(() => insert('a1', 'group_leader_action')).not.toThrow();
      expect(() => insert('a2', 'not_a_kind')).toThrow();
    } finally {
      closeDatabase(db);
    }
  });
});

describe('BotsService group leader', () => {
  async function seed(): Promise<{
    db: SqliteDatabase;
    bots: BotsService;
    leader: Bot;
    peer: Bot;
    otherKind: Bot;
    bare: Bot;
    butler: Bot;
  }> {
    const { db, bots } = makeRig();
    const leader = await bots.create({ identity: { name: '组长' } }, { kind: 'coding' });
    const peer = await bots.create({ identity: { name: '组员' } }, { kind: 'coding' });
    const otherKind = await bots.create({ identity: { name: '写作组' } }, { kind: 'writing' });
    const bare = await bots.create({ identity: { name: '未分类' } });
    const butler = await bots.create({ identity: { name: '管家' } }, { systemRole: 'butler' });
    return { db, bots, leader, peer, otherKind, bare, butler };
  }

  it('enables, replaces within the same kind, and disables', async () => {
    const { db, bots, leader, peer, otherKind } = await seed();
    try {
      const first = await bots.setGroupLeader(leader.id, true);
      expect(first.bot.groupLeader).toBe(true);
      expect(first.replaced).toEqual([]);

      const second = await bots.setGroupLeader(peer.id, true);
      expect(second.bot.groupLeader).toBe(true);
      expect(second.replaced.map((bot) => bot.id)).toEqual([leader.id]);
      expect((await bots.get(leader.id))?.groupLeader).toBe(false);

      // 别的分类互不影响。
      const other = await bots.setGroupLeader(otherKind.id, true);
      expect(other.replaced).toEqual([]);
      expect((await bots.get(peer.id))?.groupLeader).toBe(true);

      const off = await bots.setGroupLeader(peer.id, false);
      expect(off.bot.groupLeader).toBe(false);
      expect(off.replaced).toEqual([]);
      expect((await bots.get(otherKind.id))?.groupLeader).toBe(true);
    } finally {
      closeDatabase(db);
    }
  });

  it('rejects unclassified bots, the butler, and deleted bots', async () => {
    const { db, bots, leader, bare, butler } = await seed();
    try {
      await expect(bots.setGroupLeader(bare.id, true)).rejects.toThrow(/未分类|分类/);
      await expect(bots.setGroupLeader(butler.id, true)).rejects.toThrow(/管家/);
      await bots.markDeleted(leader.id);
      await expect(bots.setGroupLeader(leader.id, true)).rejects.toThrow(/已删除/);
    } finally {
      closeDatabase(db);
    }
  });

  it('setKind normalizes / validates and clears the leader flag when re-classified', async () => {
    const { db, bots, leader } = await seed();
    try {
      await bots.setGroupLeader(leader.id, true);
      const same = await bots.setKind(leader.id, 'coding');
      expect(same.kind).toBe('coding');
      expect(same.groupLeader).toBe(true);

      const changed = await bots.setKind(leader.id, '写作与文档');
      expect(changed.kind).toBe('writing');
      expect(changed.groupLeader).toBe(false);
      expect((await bots.get(leader.id))?.groupLeader).toBe(false);

      const cleared = await bots.setKind(leader.id, null);
      expect(cleared.kind).toBeNull();
      await expect(bots.setKind(leader.id, 'x'.repeat(33))).rejects.toThrow(/32/);
    } finally {
      closeDatabase(db);
    }
  });

  it('markDeleted clears group_leader', async () => {
    const { db, bots, leader, peer } = await seed();
    try {
      await bots.setGroupLeader(peer.id, true);
      await bots.markDeleted(peer.id);
      const row = db.prepare('select group_leader from bots where id = ?').get(peer.id) as {
        group_leader: number;
      };
      expect(row.group_leader).toBe(0);
      // 删掉后可以给别人设负责人。
      const next = await bots.setGroupLeader(leader.id, true);
      expect(next.replaced).toEqual([]);
      expect(next.bot.groupLeader).toBe(true);
    } finally {
      closeDatabase(db);
    }
  });

  it('canManageGroupMember truth table: same active non-butler kind only, never self', async () => {
    const { db, bots, leader, peer, otherKind, bare, butler } = await seed();
    try {
      await bots.setGroupLeader(leader.id, true);
      expect(await bots.canManageGroupMember(leader.id, peer.id)).toBe(true);
      expect(await bots.canManageGroupMember(leader.id, leader.id)).toBe(false);
      expect(await bots.canManageGroupMember(leader.id, otherKind.id)).toBe(false);
      expect(await bots.canManageGroupMember(leader.id, bare.id)).toBe(false);
      expect(await bots.canManageGroupMember(leader.id, butler.id)).toBe(false);
      // 不是负责人的同组成员不能管理别人。
      expect(await bots.canManageGroupMember(peer.id, leader.id)).toBe(false);
      // 负责人被取消 / 删除后无权限。
      await bots.setGroupLeader(leader.id, false);
      expect(await bots.canManageGroupMember(leader.id, peer.id)).toBe(false);
    } finally {
      closeDatabase(db);
    }
  });

  it('canManageGroupMemberPair pure rules', () => {
    const base = (patch: Partial<Bot>): Bot =>
      ({
        id: 'a',
        status: 'active',
        kind: 'coding',
        systemRole: null,
        groupLeader: false,
        ...patch,
      }) as Bot;
    const actor = base({ id: 'leader', groupLeader: true });
    expect(canManageGroupMemberPair(actor, base({ id: 'peer' }))).toBe(true);
    expect(canManageGroupMemberPair(actor, base({ id: 'leader' }))).toBe(false);
    expect(canManageGroupMemberPair(actor, base({ id: 'peer', kind: 'writing' }))).toBe(false);
    expect(canManageGroupMemberPair(actor, base({ id: 'peer', systemRole: 'butler' }))).toBe(false);
    expect(canManageGroupMemberPair(actor, base({ id: 'peer', status: 'deleted' }))).toBe(false);
    expect(canManageGroupMemberPair(base({ kind: 'coding' }), base({ id: 'peer' }))).toBe(false);
    expect(
      canManageGroupMemberPair(base({ groupLeader: true, kind: null }), base({ id: 'peer' })),
    ).toBe(false);
    expect(canManageGroupMemberPair(actor, base({ id: 'peer', kind: null }))).toBe(false);
    // 访谈中的负责人 / 目标成员一律无权限（负责人身份不能绕过访谈门禁）。
    expect(
      canManageGroupMemberPair(
        base({ id: 'leader', groupLeader: true, setupState: 'interviewing' }),
        base({ id: 'peer' }),
      ),
    ).toBe(false);
    expect(canManageGroupMemberPair(actor, base({ id: 'peer', setupState: 'interviewing' }))).toBe(
      false,
    );
  });
});
