import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { SIDEBAR_UNASSIGNED_ID, type Bot, type SidebarBotGroup } from '@kepcup/shared';
import { canManageGroupMemberPair } from '../../src/domain/bots.js';
import { BotsService } from '../../src/domain/bots.js';
import { SidebarService } from '../../src/domain/sidebar.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { migrationTargetVersion, runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import type { Clock } from '../../src/infra/clock.js';

/**
 * 0099 分组负责人（分组大管家）——负责人挂在左栏命名分组上：
 * - sidebar_sections.leader_bot_id + 部分唯一索引 sidebar_sections_leader；
 * - 旧的 bots.group_leader 列 / bots_one_active_group_leader 索引已移除；
 * - setBotLeader 开 / 关 / 替换 / 未指定·管家·访谈中·已删除拒绝；
 * - 移出分组 / 删除 Bot / 删除分组清理负责人；归档保留；
 * - canManageGroupMember / canManageGroupMemberPair 按「同一左栏分组 + 是负责人」判定。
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

interface Rig {
  db: SqliteDatabase;
  bots: BotsService;
  sidebar: SidebarService;
}

function makeRig(): Rig {
  const raw = openMainDb();
  const db = createSqliteDatabase(raw);
  return { db: raw, bots: new BotsService(db, clock), sidebar: new SidebarService(db, clock) };
}

function openDirectUserChat(db: SqliteDatabase, botId: string, id?: string): string {
  const convId = id ?? `conv_${botId}`;
  db.prepare(
    "insert into conversations (id, type, direct_bot_id, owner_principal_id, read_only, created_at) values (?, 'direct', ?, NULL, 0, ?)",
  ).run(convId, botId, 1_000);
  return convId;
}

describe('0099 sidebar group leader migration', () => {
  it('adds sidebar_sections.leader_bot_id + partial unique index and drops the bots column', () => {
    const db = openMainDb();
    try {
      expect(db.pragma('user_version', { simple: true })).toBe(
        migrationTargetVersion(migrationsUrl('main')),
      );
      const sectionColumns = db.prepare('pragma table_info(sidebar_sections)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
      }>;
      expect(sectionColumns.find((entry) => entry.name === 'leader_bot_id')).toMatchObject({
        type: 'TEXT',
        notnull: 0,
      });
      const sectionIndexes = db.prepare('pragma index_list(sidebar_sections)').all() as Array<{
        name: string;
        unique: number;
        partial: number;
      }>;
      expect(
        sectionIndexes.find((entry) => entry.name === 'sidebar_sections_leader'),
      ).toMatchObject({ unique: 1, partial: 1 });

      // 一个 Bot 至多负责一个分组。
      db.prepare(
        "insert into sidebar_sections (id, name, position, collapsed, created_at, updated_at, leader_bot_id) values ('ssc_a', '甲', 1, 0, 1, 1, 'bot_1')",
      ).run();
      expect(() =>
        db
          .prepare(
            "insert into sidebar_sections (id, name, position, collapsed, created_at, updated_at, leader_bot_id) values ('ssc_b', '乙', 2, 0, 1, 1, 'bot_1')",
          )
          .run(),
      ).toThrow();
      expect(() =>
        db
          .prepare(
            "insert into sidebar_sections (id, name, position, collapsed, created_at, updated_at, leader_bot_id) values ('ssc_c', '丙', 3, 0, 1, 1, 'bot_2')",
          )
          .run(),
      ).not.toThrow();

      const botColumns = db.prepare('pragma table_info(bots)').all() as Array<{ name: string }>;
      expect(botColumns.some((entry) => entry.name === 'group_leader')).toBe(false);
      const botIndexes = db.prepare('pragma index_list(bots)').all() as Array<{ name: string }>;
      expect(botIndexes.some((entry) => entry.name === 'bots_one_active_group_leader')).toBe(false);
      expect(botIndexes.some((entry) => entry.name === 'bots_one_active_butler')).toBe(true);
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

describe('SidebarService group leader', () => {
  async function seed(): Promise<{
    rig: Rig;
    leader: Bot;
    peer: Bot;
    outsider: Bot;
    bare: Bot;
    butler: Bot;
    leaderConv: string;
    peerConv: string;
    outsiderConv: string;
    bareConv: string;
    butlerConv: string;
  }> {
    const rig = makeRig();
    const leader = await rig.bots.create({ identity: { name: '组长' } }, { kind: 'coding' });
    const peer = await rig.bots.create({ identity: { name: '组员' } }, { kind: 'coding' });
    const outsider = await rig.bots.create({ identity: { name: '别组' } });
    const bare = await rig.bots.create({ identity: { name: '未入组' } });
    const butler = await rig.bots.create({ identity: { name: '管家' } });
    rig.db
      .prepare("update bots set system_role = 'butler', setup_state = NULL where id = ?")
      .run(butler.id);
    const leaderConv = openDirectUserChat(rig.db, leader.id);
    const peerConv = openDirectUserChat(rig.db, peer.id);
    const outsiderConv = openDirectUserChat(rig.db, outsider.id);
    const bareConv = openDirectUserChat(rig.db, bare.id);
    const butlerConv = openDirectUserChat(rig.db, butler.id);
    await rig.sidebar.create({ id: 'ssc_team', name: '研发' });
    await rig.sidebar.create({ id: 'ssc_other', name: '写作' });
    await rig.sidebar.assign(leaderConv, 'ssc_team');
    await rig.sidebar.assign(peerConv, 'ssc_team');
    await rig.sidebar.assign(outsiderConv, 'ssc_other');
    await rig.sidebar.assign(butlerConv, 'ssc_team');
    return {
      rig,
      leader,
      peer,
      outsider,
      bare,
      butler,
      leaderConv,
      peerConv,
      outsiderConv,
      bareConv,
      butlerConv,
    };
  }

  it('sets / replaces within the named section and disables', async () => {
    const { rig, leader, peer } = await seed();
    try {
      expect((await rig.sidebar.layout()).leaders).toEqual({});
      const first = await rig.sidebar.setBotLeader(leader.id, true);
      expect(first.layout.leaders).toEqual({ ssc_team: leader.id });
      expect(first.replacedBotId).toBeUndefined();
      expect(await rig.sidebar.botGroup(leader.id)).toEqual({
        sectionId: 'ssc_team',
        sectionName: '研发',
        leaderBotId: leader.id,
      });

      // 同组再指定别人直接替换
      const second = await rig.sidebar.setBotLeader(peer.id, true);
      expect(second.replacedBotId).toBe(leader.id);
      expect(second.layout.leaders).toEqual({ ssc_team: peer.id });
      expect((await rig.sidebar.botGroup(leader.id)).leaderBotId).toBe(peer.id);

      // 重复开启同一个负责人是 no-op
      const again = await rig.sidebar.setBotLeader(peer.id, true);
      expect(again.replacedBotId).toBeUndefined();
      expect(again.layout.leaders).toEqual({ ssc_team: peer.id });

      // 关闭
      const off = await rig.sidebar.setBotLeader(peer.id, false);
      expect(off.layout.leaders).toEqual({});
      expect((await rig.sidebar.botGroup(peer.id)).leaderBotId).toBeNull();
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('rejects unassigned, butler, interviewing, deleted and missing bots', async () => {
    const { rig, bare, butler, leader } = await seed();
    try {
      await expect(rig.sidebar.setBotLeader(bare.id, true)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
      await expect(rig.sidebar.setBotLeader(bare.id, true)).rejects.toThrow(/未指定/);
      await expect(rig.sidebar.setBotLeader(butler.id, true)).rejects.toThrow(/管家/);

      const interviewing = await rig.bots.create(
        { identity: { name: '访谈中' } },
        { interview: true },
      );
      openDirectUserChat(rig.db, interviewing.id);
      await rig.sidebar.assign(`conv_${interviewing.id}`, 'ssc_team');
      await expect(rig.sidebar.setBotLeader(interviewing.id, true)).rejects.toThrow(/访谈/);

      await rig.bots.markDeleted(leader.id);
      await expect(rig.sidebar.setBotLeader(leader.id, true)).rejects.toMatchObject({
        code: 'CONVERSATION_READ_ONLY',
      });
      await expect(rig.sidebar.setBotLeader('bot_missing', true)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('moving the leader direct chat out clears the leader (does not follow)', async () => {
    const { rig, leader, leaderConv } = await seed();
    try {
      await rig.sidebar.setBotLeader(leader.id, true);
      const moved = await rig.sidebar.assign(leaderConv, null);
      expect(moved.leaders).toEqual({});
      expect(moved.assignments[leaderConv]).toBeUndefined();
      expect(await rig.sidebar.botGroup(leader.id)).toMatchObject({
        sectionId: SIDEBAR_UNASSIGNED_ID,
        leaderBotId: null,
      });

      // 移到另一个命名分组：清旧组负责人，也不会自动成为新组负责人。
      await rig.sidebar.assign(leaderConv, 'ssc_team');
      await rig.sidebar.setBotLeader(leader.id, true);
      const movedOther = await rig.sidebar.assign(leaderConv, 'ssc_other');
      expect(movedOther.leaders).toEqual({});
      expect(movedOther.assignments[leaderConv]).toBe('ssc_other');

      // unassign 同样清负责人
      await rig.sidebar.assign(leaderConv, 'ssc_team');
      await rig.sidebar.setBotLeader(leader.id, true);
      const unassigned = await rig.sidebar.unassign(leaderConv);
      expect(unassigned.leaders).toEqual({});
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('archiving keeps the leader; deleting the bot or the section clears it', async () => {
    const { rig, leader, leaderConv } = await seed();
    try {
      await rig.sidebar.setBotLeader(leader.id, true);
      rig.db
        .prepare('update conversations set archived_at = ? where id = ?')
        .run(2_000, leaderConv);
      expect((await rig.sidebar.layout()).leaders).toEqual({ ssc_team: leader.id });

      await rig.bots.markDeleted(leader.id);
      expect((await rig.sidebar.layout()).leaders).toEqual({});
      expect(
        (
          rig.db
            .prepare('select leader_bot_id from sidebar_sections where id = ?')
            .get('ssc_team') as { leader_bot_id: string | null }
        ).leader_bot_id,
      ).toBeNull();

      // 删除分组行本身即清掉负责人
      const { rig: rig2, peer } = await seed();
      try {
        await rig2.sidebar.setBotLeader(peer.id, true);
        expect((await rig2.sidebar.layout()).leaders).toEqual({ ssc_team: peer.id });
        const removed = await rig2.sidebar.remove('ssc_team');
        expect(removed.leaders).toEqual({});
      } finally {
        closeDatabase(rig2.db);
      }
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('botGroupsOf returns batch memberships for every requested id', async () => {
    const { rig, leader, bare, peer } = await seed();
    try {
      await rig.sidebar.setBotLeader(leader.id, true);
      const groups = await rig.sidebar.botGroupsOf([leader.id, peer.id, bare.id, 'missing']);
      expect(groups.get(leader.id)).toEqual({
        sectionId: 'ssc_team',
        sectionName: '研发',
        leaderBotId: leader.id,
      });
      expect(groups.get(peer.id)).toMatchObject({ sectionId: 'ssc_team', sectionName: '研发' });
      expect(groups.get(bare.id)).toEqual({
        sectionId: SIDEBAR_UNASSIGNED_ID,
        sectionName: null,
        leaderBotId: null,
      });
      expect(groups.get('missing')).toEqual({
        sectionId: SIDEBAR_UNASSIGNED_ID,
        sectionName: null,
        leaderBotId: null,
      });
    } finally {
      closeDatabase(rig.db);
    }
  });
});

describe('BotsService group leader permissions', () => {
  async function seed(): Promise<{
    rig: Rig;
    leader: Bot;
    peer: Bot;
    outsider: Bot;
    bare: Bot;
    butler: Bot;
  }> {
    const rig = makeRig();
    const leader = await rig.bots.create({ identity: { name: '组长' } }, { kind: 'coding' });
    const peer = await rig.bots.create({ identity: { name: '组员' } }, { kind: 'writing' });
    const outsider = await rig.bots.create({ identity: { name: '别组' } });
    const bare = await rig.bots.create({ identity: { name: '未入组' } });
    const butler = await rig.bots.create({ identity: { name: '管家' } });
    rig.db
      .prepare("update bots set system_role = 'butler', setup_state = NULL where id = ?")
      .run(butler.id);
    for (const bot of [leader, peer, outsider, bare, butler]) openDirectUserChat(rig.db, bot.id);
    await rig.sidebar.create({ id: 'ssc_team', name: '研发' });
    await rig.sidebar.create({ id: 'ssc_other', name: '写作' });
    await rig.sidebar.assign(`conv_${leader.id}`, 'ssc_team');
    await rig.sidebar.assign(`conv_${peer.id}`, 'ssc_team');
    await rig.sidebar.assign(`conv_${outsider.id}`, 'ssc_other');
    await rig.sidebar.assign(`conv_${butler.id}`, 'ssc_team');
    await rig.sidebar.setBotLeader(leader.id, true);
    return { rig, leader, peer, outsider, bare, butler };
  }

  it('manages only same-group active non-butler members (domain kind ignored)', async () => {
    const { rig, leader, peer, outsider, bare, butler } = await seed();
    try {
      // peer 的领域分类是 writing，但左栏分组与负责人相同 → 可管理。
      expect(await rig.bots.canManageGroupMember(leader.id, peer.id)).toBe(true);
      expect(await rig.bots.canManageGroupMember(leader.id, leader.id)).toBe(false);
      expect(await rig.bots.canManageGroupMember(leader.id, outsider.id)).toBe(false);
      expect(await rig.bots.canManageGroupMember(leader.id, bare.id)).toBe(false);
      expect(await rig.bots.canManageGroupMember(leader.id, butler.id)).toBe(false);
      expect(await rig.bots.canManageGroupMember(peer.id, leader.id)).toBe(false);

      // 访谈中的目标不可管理
      const interviewing = await rig.bots.create(
        { identity: { name: '访谈中' } },
        { interview: true },
      );
      openDirectUserChat(rig.db, interviewing.id);
      await rig.sidebar.assign(`conv_${interviewing.id}`, 'ssc_team');
      expect(await rig.bots.canManageGroupMember(leader.id, interviewing.id)).toBe(false);

      // 负责人被取消后不再可管理
      await rig.sidebar.setBotLeader(leader.id, false);
      expect(await rig.bots.canManageGroupMember(leader.id, peer.id)).toBe(false);
    } finally {
      closeDatabase(rig.db);
    }
  });

  it('canManageGroupMemberPair pure rules', () => {
    const base = (overrides: Partial<Bot> = {}): Bot => ({
      id: 'bot',
      name: '员工',
      avatar: null,
      bio: '',
      profile: {
        identity: { name: '', bio: '' },
        persona: { personality: '', tone: '', style: '', values: '', sample_dialogues: '' },
        role: { expertise: '', responsibilities: '' },
        boundaries: [],
        runtime: {
          model: '',
          light_model: '',
          network_policy: 'open',
          network_allowlist: [],
          mcp_server_ids: [],
          app_connection_ids: [],
          browser_profile: '',
          message_transport: '',
          inkcop_agent_keys: [],
          capability_entries: [],
          background_model: '',
          codemode_enabled: true,
          agent: {
            kind: 'builtin',
            id: '',
            settings: {},
          },
        },
        behavior: { proactive: true, quiet_hours: null, max_proactive_per_day: null },
      },
      status: 'active',
      kind: null,
      setupState: null,
      systemRole: null,
      createdAt: 0,
      updatedAt: 0,
      ...overrides,
    });
    const team = (leaderBotId: string | null): SidebarBotGroup => ({
      sectionId: 'ssc_team',
      sectionName: '研发',
      leaderBotId,
    });
    const unassigned: SidebarBotGroup = {
      sectionId: SIDEBAR_UNASSIGNED_ID,
      sectionName: null,
      leaderBotId: null,
    };
    const actor = base({ id: 'leader', systemRole: null });
    const peer = base({ id: 'peer' });

    expect(
      canManageGroupMemberPair(actor, peer, { actor: team('leader'), target: team('leader') }),
    ).toBe(true);
    expect(
      canManageGroupMemberPair(actor, actor, { actor: team('leader'), target: team('leader') }),
    ).toBe(false);
    // 不是负责人
    expect(
      canManageGroupMemberPair(actor, peer, { actor: team('other'), target: team('other') }),
    ).toBe(false);
    // 负责人不在命名分组 / 未指定
    expect(canManageGroupMemberPair(actor, peer, { actor: unassigned, target: unassigned })).toBe(
      false,
    );
    // 目标不在同一分组
    expect(
      canManageGroupMemberPair(actor, peer, {
        actor: team('leader'),
        target: { sectionId: 'ssc_other', sectionName: '写作', leaderBotId: null },
      }),
    ).toBe(false);
    expect(
      canManageGroupMemberPair(actor, peer, { actor: team('leader'), target: unassigned }),
    ).toBe(false);
    // 目标 / 负责人是管家
    expect(
      canManageGroupMemberPair(actor, base({ id: 'peer', systemRole: 'butler' }), {
        actor: team('leader'),
        target: team('leader'),
      }),
    ).toBe(false);
    expect(
      canManageGroupMemberPair(base({ id: 'leader', systemRole: 'butler' }), peer, {
        actor: team('leader'),
        target: team('leader'),
      }),
    ).toBe(false);
    // 删除 / 访谈中
    expect(
      canManageGroupMemberPair(actor, base({ id: 'peer', status: 'deleted' }), {
        actor: team('leader'),
        target: team('leader'),
      }),
    ).toBe(false);
    expect(
      canManageGroupMemberPair(base({ id: 'leader', setupState: 'interviewing' }), peer, {
        actor: team('leader'),
        target: team('leader'),
      }),
    ).toBe(false);
    expect(
      canManageGroupMemberPair(actor, base({ id: 'peer', setupState: 'interviewing' }), {
        actor: team('leader'),
        target: team('leader'),
      }),
    ).toBe(false);
  });
});
