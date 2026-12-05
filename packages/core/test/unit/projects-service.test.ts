import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import type { Clock } from '../../src/infra/clock.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import type { Database } from '../../src/data/types.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { BotsService } from '../../src/domain/bots.js';
import { ConversationsService } from '../../src/domain/conversations.js';
import { ProjectsService } from '../../src/domain/projects.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import type { Conversation } from '@kepcup/shared';

/** ProjectsService 行为（D92 T1a，todo/project/WP1 步骤 7.5）。 */

const dir = mkdtempSync(path.join(tmpdir(), 'projects-service-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let now = 1_000;
const clock: Clock = { now: () => ++now };

interface Rig {
  db: SqliteDatabase;
  projects: ProjectsService;
  bots: BotsService;
  conversations: ConversationsService;
  published: string[];
  systemEvents: Array<{ conversationId: string; event: string; text: string }>;
  cascades: Array<{ conversationId: string; botId: string }>;
  workdirLabels: Map<string, string>;
  pluginsChanged: string[][];
  installedPlugins: Set<string>;
  /** 连接属主表：`${kind}:${refId}` → pluginId（fake ProjectConnectionDirectory）。 */
  connectionOwners: Map<string, string>;
  /** purge 失败时的告警（复审 M3-a：清理失败只 warn，不抛）。 */
  warnings: Array<{ payload: unknown; message: string }>;
}

let rig: Rig;

beforeEach(() => {
  const db = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const mainDb = createSqliteDatabase(db);
  const bots = new BotsService(mainDb, clock);
  const conversations = new ConversationsService(mainDb, clock);
  const published: string[] = [];
  const systemEvents: Array<{ conversationId: string; event: string; text: string }> = [];
  const cascades: Array<{ conversationId: string; botId: string }> = [];
  const workdirLabels = new Map<string, string>();
  const pluginsChanged: string[][] = [];
  const installedPlugins = new Set<string>();
  const connectionOwners = new Map<string, string>();
  const warnings: Array<{ payload: unknown; message: string }> = [];
  const projects = new ProjectsService({
    db: mainDb,
    clock,
    conversations,
    bots,
    removeMemberCascade: async (conversationId, botId) => {
      cascades.push({ conversationId, botId });
    },
    publishConversation: async (conversationId) => {
      published.push(conversationId);
    },
    appendSystemEvent: async (input) => {
      systemEvents.push(input);
    },
    workdirLabelOf: async (conversationId) => workdirLabels.get(conversationId) ?? null,
    emitPluginsChanged: (pluginIds) => pluginsChanged.push([...pluginIds]),
    logger: {
      warn: (payload: unknown, message: string) => warnings.push({ payload, message }),
    } as unknown as CoreLogger,
  });
  projects.attachPluginDirectory({ installed: async (id) => installedPlugins.has(id) });
  projects.attachConnectionDirectory({
    ownerOf: async (kind, refId) => connectionOwners.get(`${kind}:${refId}`) ?? null,
  });
  rig = {
    db,
    projects,
    bots,
    conversations,
    published,
    systemEvents,
    cascades,
    workdirLabels,
    pluginsChanged,
    installedPlugins,
    connectionOwners,
    warnings,
  };
});

async function makeBot(id: string, options: { role?: 'butler'; profileName?: string } = {}) {
  const profile = {
    identity: {
      name: options.profileName ?? '',
      bio: '测试 Bot',
    },
  };
  return await rig.bots.create(profile, {
    ...(options.role !== undefined ? { systemRole: options.role } : {}),
  });
}

describe('ProjectsService.create', () => {
  it('creates a project with a lead among the members and no system messages', async () => {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    const conversation = await rig.projects.create({
      title: ' 项目组 ',
      goal: ' 做事 ',
      leadBotId: a.id,
      memberBotIds: [b.id, a.id, a.id],
    });
    expect(conversation.type).toBe('project');
    expect(conversation.title).toBe('项目组');
    expect(conversation.goal).toBe('做事');
    expect(conversation.leadBotId).toBe(a.id);
    // Duplicates collapse; both members are in.
    expect((await rig.conversations.memberBotIds(conversation.id)).sort()).toEqual(
      [a.id, b.id].sort(),
    );
    expect(rig.published).toEqual([conversation.id]);
    expect(rig.systemEvents).toEqual([]);
  });

  it('stores an empty goal as NULL', async () => {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    const conversation = await rig.projects.create({
      title: '项目组',
      goal: '   ',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    expect(conversation.goal).toBeUndefined();
  });

  it.each([
    ['empty title', { title: '  ', lead: true }],
    ['fewer than two members', { title: '项目组', memberCount: 1 }],
    ['lead not a member', { title: '项目组', leadOutside: true }],
    ['butler member', { title: '项目组', butler: true }],
  ])('rejects: %s', async (_name, options) => {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    const butler = await makeBot('管家', { role: 'butler' });
    const outsider = await makeBot('外人');
    const input = {
      title: (options as { title: string }).title,
      leadBotId: (options as { leadOutside?: boolean }).leadOutside ? outsider.id : a.id,
      memberBotIds: [
        a.id,
        ...((options as { memberCount?: number }).memberCount === 1 ? [] : [b.id]),
        ...((options as { butler?: boolean }).butler ? [butler.id] : []),
      ],
    };
    await expect(rig.projects.create(input)).rejects.toThrowError(/项目组|负责人|管家/);
  });

  it('rejects a deleted bot', async () => {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    await rig.bots.markDeleted(b.id);
    await expect(
      rig.projects.create({ title: '项目组', leadBotId: a.id, memberBotIds: [a.id, b.id] }),
    ).rejects.toThrowError(/不存在或已删除/);
  });
});

describe('ProjectsService.setLead', () => {
  async function seeded(): Promise<{
    conversation: Conversation;
    a: Awaited<ReturnType<typeof makeBot>>;
    b: Awaited<ReturnType<typeof makeBot>>;
  }> {
    const a = await makeBot('甲', { profileName: '阿甲' });
    const b = await makeBot('乙', { profileName: '阿乙' });
    const conversation = await rig.projects.create({
      title: '项目组',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    rig.published.length = 0;
    return { conversation, a, b };
  }

  it('replaces the lead and writes the project_lead_changed system message', async () => {
    const { conversation, b } = await seeded();
    const updated = await rig.projects.setLead(conversation.id, b.id);
    expect(updated.leadBotId).toBe(b.id);
    expect(rig.systemEvents).toEqual([
      {
        conversationId: conversation.id,
        event: 'project_lead_changed',
        text: '负责人已更换为 阿乙',
      },
    ]);
    expect(rig.published).toEqual([conversation.id]);
  });

  it('returns as-is when the lead is unchanged (no message, no publish)', async () => {
    const { conversation, a } = await seeded();
    const updated = await rig.projects.setLead(conversation.id, a.id);
    expect(updated.leadBotId).toBe(a.id);
    expect(rig.systemEvents).toEqual([]);
    expect(rig.published).toEqual([]);
  });

  it('rejects a non-member, a butler and a non-project conversation', async () => {
    const { conversation, a } = await seeded();
    const outsider = await makeBot('外人');
    const butler = await makeBot('管家', { role: 'butler' });
    // Butlers cannot even be members; push the row directly for the guard test.
    rig.db
      .prepare(
        'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, 0)',
      )
      .run(conversation.id, butler.id);
    await expect(rig.projects.setLead(conversation.id, outsider.id)).rejects.toThrowError(
      /不是项目成员/,
    );
    await expect(rig.projects.setLead(conversation.id, butler.id)).rejects.toThrowError(/管家/);
    const direct = (await rig.conversations.openDirect(a.id)).conversation;
    await expect(rig.projects.setLead(direct.id, a.id)).rejects.toThrowError(/不是项目组/);
  });
});

describe('ProjectsService.update', () => {
  it('updates title and goal (null clears)', async () => {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    const conversation = await rig.projects.create({
      title: '项目组',
      goal: '旧目标',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    rig.published.length = 0;
    const renamed = await rig.projects.update(conversation.id, { title: '新名' });
    expect(renamed.title).toBe('新名');
    const cleared = await rig.projects.update(conversation.id, { goal: null });
    expect(cleared.goal).toBeUndefined();
    expect(rig.published).toEqual([conversation.id, conversation.id]);
  });

  it('rejects an empty title and an over-long goal', async () => {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    const conversation = await rig.projects.create({
      title: '项目组',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    await expect(rig.projects.update(conversation.id, { title: ' ' })).rejects.toThrowError(
      /名称不能为空/,
    );
    await expect(
      rig.projects.update(conversation.id, { goal: '长'.repeat(4001) }),
    ).rejects.toThrowError(/项目目标/);
  });
});

describe('ProjectsService.addMembers', () => {
  it('writes project_member_joined per new member, with the workdir label when bound', async () => {
    const a = await makeBot('甲', { profileName: '阿甲' });
    const b = await makeBot('乙');
    const conversation = await rig.projects.create({
      title: '项目组',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    rig.workdirLabels.set(conversation.id, '仓库');
    const c = await makeBot('丙', { profileName: '阿丙' });
    const members = await rig.projects.addMembers(conversation.id, [c.id, b.id]);
    expect(members.map((m) => m.bot.id)).toContain(c.id);
    expect(rig.systemEvents).toEqual([
      {
        conversationId: conversation.id,
        event: 'project_member_joined',
        text: '阿丙 已加入项目组，获得工作目录「仓库」的读写权限',
      },
    ]);
  });

  it('uses the plain text without a workdir and skips existing members', async () => {
    const a = await makeBot('甲', { profileName: '阿甲' });
    const b = await makeBot('乙');
    const conversation = await rig.projects.create({
      title: '项目组',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    await rig.projects.addMembers(conversation.id, [a.id]);
    expect(rig.systemEvents).toEqual([]);
    const c = await makeBot('丙', { profileName: '阿丙' });
    await rig.projects.addMembers(conversation.id, [c.id]);
    expect(rig.systemEvents).toEqual([
      {
        conversationId: conversation.id,
        event: 'project_member_joined',
        text: '阿丙 已加入项目组',
      },
    ]);
  });

  it('rejects the butler', async () => {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    const butler = await makeBot('管家', { role: 'butler' });
    const conversation = await rig.projects.create({
      title: '项目组',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    await expect(rig.projects.addMembers(conversation.id, [butler.id])).rejects.toThrowError(
      /管家/,
    );
  });
});

describe('ProjectsService.removeMember', () => {
  it('refuses to remove the lead and otherwise runs the cascade', async () => {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    const conversation = await rig.projects.create({
      title: '项目组',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    await expect(rig.projects.removeMember(conversation.id, a.id)).rejects.toMatchObject({
      code: 'PROJECT_LEAD_REQUIRED',
    });
    expect(rig.cascades).toEqual([]);
    await rig.projects.removeMember(conversation.id, b.id);
    expect(rig.cascades).toEqual([{ conversationId: conversation.id, botId: b.id }]);
  });

  it('rejects a non-member with NOT_FOUND', async () => {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    const conversation = await rig.projects.create({
      title: '项目组',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    const outsider = await makeBot('外人');
    await expect(rig.projects.removeMember(conversation.id, outsider.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('ProjectsService.ledProjectsOf', () => {
  it('lists the projects a bot leads, in creation order', async () => {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    const one = await rig.projects.create({
      title: '一',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    const two = await rig.projects.create({
      title: '二',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    await rig.projects.create({ title: '三', leadBotId: b.id, memberBotIds: [a.id, b.id] });
    expect(await rig.projects.ledProjectsOf(a.id)).toEqual([
      { id: one.id, title: '一' },
      { id: two.id, title: '二' },
    ]);
    // A SQL-level NULL title maps to null (legacy rows from migration 0040).
    rig.db.prepare('update conversations set title = NULL where id = ?').run(two.id);
    expect(await rig.projects.ledProjectsOf(a.id)).toEqual([
      { id: one.id, title: '一' },
      { id: two.id, title: null },
    ]);
    expect(await rig.projects.leadOf(one.id)).toBe(a.id);
  });
});

describe('ProjectsService project_plugins (P2 注入模型)', () => {
  it('setPlugins 校验项目会话与已安装插件，整体替换去重排序，广播两个事件', async () => {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    const project = await rig.projects.create({
      title: '项目',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    const { conversation: direct } = await rig.conversations.openDirect(a.id);

    // 非项目会话拒绝。
    await expect(rig.projects.setPlugins(direct.id, [])).rejects.toThrowError(/不是项目组/);
    // 未安装的插件拒绝。
    await expect(
      rig.projects.setPlugins(project.id, ['io.github.tester/missing']),
    ).rejects.toThrowError(/未安装/);

    rig.installedPlugins.add('io.github.tester/beta');
    rig.installedPlugins.add('io.github.tester/alpha');
    const written = await rig.projects.setPlugins(project.id, [
      'io.github.tester/beta',
      'io.github.tester/alpha',
      'io.github.tester/beta',
    ]);
    expect(written).toEqual(['io.github.tester/alpha', 'io.github.tester/beta']);
    expect(await rig.projects.pluginsOf(project.id)).toEqual([
      'io.github.tester/alpha',
      'io.github.tester/beta',
    ]);
    expect(rig.published).toContain(project.id);
    // 事件 ids = 新旧并集（此前为空 → 即新集；与 setBotPlugins 的刷新语义一致）。
    expect(rig.pluginsChanged.at(-1)).toEqual(
      expect.arrayContaining(['io.github.tester/alpha', 'io.github.tester/beta']),
    );

    // 整体替换：清空后读为空，事件仍发（并集含刚移除的 id）。
    await rig.projects.setPlugins(project.id, []);
    expect(await rig.projects.pluginsOf(project.id)).toEqual([]);
    expect(rig.pluginsChanged.at(-1)).toEqual(
      expect.arrayContaining(['io.github.tester/alpha', 'io.github.tester/beta']),
    );
    expect(rig.pluginsChanged).toHaveLength(2);
  });

  it('pluginsOf：不存在的会话 / 无授权时为空数组（读路径容错）', async () => {
    expect(await rig.projects.pluginsOf('conv_none')).toEqual([]);
    const a = await makeBot('丙');
    const b = await makeBot('丁');
    const project = await rig.projects.create({
      title: '空项目',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
    expect(await rig.projects.pluginsOf(project.id)).toEqual([]);
  });
});

describe('项目级连接授权（project_plugin_connections）', () => {
  async function project() {
    const a = await makeBot('甲');
    const b = await makeBot('乙');
    return await rig.projects.create({
      title: '连接项目',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    });
  }

  it('setPluginConnections 校验项目会话 / 已安装插件 / refId 属主，整体替换去重排序', async () => {
    const p = await project();
    const other = await makeBot('丙');
    const direct = (await rig.conversations.openDirect(other.id)).conversation;
    rig.installedPlugins.add('io.github.tester/mail');
    rig.installedPlugins.add('io.github.tester/other');
    rig.connectionOwners.set('mail:mal_a', 'io.github.tester/mail');
    rig.connectionOwners.set('mail:mal_b', 'io.github.tester/mail');
    rig.connectionOwners.set('mail:mal_other', 'io.github.tester/other');
    // 连接授权要求插件已在本项目启用（审查 M1），先把两个插件都授权给项目。
    await rig.projects.setPlugins(p.id, ['io.github.tester/mail', 'io.github.tester/other']);

    await expect(
      rig.projects.setPluginConnections(direct.id, 'io.github.tester/mail', 'mail', []),
    ).rejects.toThrowError(/不是项目组/);
    await expect(
      rig.projects.setPluginConnections(p.id, 'io.github.tester/missing', 'mail', []),
    ).rejects.toThrowError(/未安装/);
    // 跨插件 refId 整批拒绝。
    await expect(
      rig.projects.setPluginConnections(p.id, 'io.github.tester/mail', 'mail', ['mal_other']),
    ).rejects.toThrowError(/不属于/);
    // 未知连接拒绝。
    await expect(
      rig.projects.setPluginConnections(p.id, 'io.github.tester/mail', 'mail', ['mal_unknown']),
    ).rejects.toThrowError(/不属于/);
    expect(await rig.projects.pluginConnectionsOf(p.id)).toEqual([]);

    const written = await rig.projects.setPluginConnections(p.id, 'io.github.tester/mail', 'mail', [
      'mal_b',
      'mal_a',
      'mal_b',
    ]);
    expect(written).toEqual(['mal_a', 'mal_b']);
    expect(await rig.projects.pluginConnectionsOf(p.id)).toEqual([
      { pluginId: 'io.github.tester/mail', kind: 'mail', refId: 'mal_a' },
      { pluginId: 'io.github.tester/mail', kind: 'mail', refId: 'mal_b' },
    ]);
    expect(rig.published).toContain(p.id);
    expect(rig.pluginsChanged.at(-1)).toEqual(['io.github.tester/mail']);

    // 整体替换（同 kind）：只留一个。
    await rig.projects.setPluginConnections(p.id, 'io.github.tester/mail', 'mail', ['mal_a']);
    expect(await rig.projects.pluginConnectionsOf(p.id)).toEqual([
      { pluginId: 'io.github.tester/mail', kind: 'mail', refId: 'mal_a' },
    ]);
  });

  it('插件未在本项目启用时拒绝连接授权（审查 M1）', async () => {
    const p = await project();
    rig.installedPlugins.add('io.github.tester/mail');
    rig.connectionOwners.set('mail:mal_a', 'io.github.tester/mail');

    // 已安装但未在本项目启用：直调 setPluginConnections 也必须被拒（与 UI 禁用门槛同口径）。
    await expect(
      rig.projects.setPluginConnections(p.id, 'io.github.tester/mail', 'mail', ['mal_a']),
    ).rejects.toThrowError(/未在本项目启用/);
    expect(await rig.projects.pluginConnectionsOf(p.id)).toEqual([]);

    // 项目启用了插件就放行。
    await rig.projects.setPlugins(p.id, ['io.github.tester/mail']);
    expect(
      await rig.projects.setPluginConnections(p.id, 'io.github.tester/mail', 'mail', ['mal_a']),
    ).toEqual(['mal_a']);
  });

  it('purgeConnections 清掉指定 refId 的授权行、只 publish 受影响会话（审查 M3）', async () => {
    const p1 = await project();
    const p2 = await project();
    const pluginId = 'io.github.tester/mail';
    rig.installedPlugins.add(pluginId);
    rig.connectionOwners.set('mail:mal_a', pluginId);
    rig.connectionOwners.set('mail:mal_b', pluginId);
    for (const p of [p1, p2]) await rig.projects.setPlugins(p.id, [pluginId]);
    await rig.projects.setPluginConnections(p1.id, pluginId, 'mail', ['mal_a', 'mal_b']);
    await rig.projects.setPluginConnections(p2.id, pluginId, 'mail', ['mal_b']);

    rig.published.length = 0;
    expect(await rig.projects.purgeConnections('mail', ['mal_b'])).toBe(2);
    expect(await rig.projects.pluginConnectionsOf(p1.id)).toEqual([
      { pluginId, kind: 'mail', refId: 'mal_a' },
    ]);
    expect(await rig.projects.pluginConnectionsOf(p2.id)).toEqual([]);
    expect(new Set(rig.published)).toEqual(new Set([p1.id, p2.id]));

    // 幂等：没有再命中的行就不 publish；空数组直接返回。
    rig.published.length = 0;
    expect(await rig.projects.purgeConnections('mail', ['mal_b'])).toBe(0);
    expect(await rig.projects.purgeConnections('mail', [])).toBe(0);
    expect(rig.published).toEqual([]);

    // kind 隔离：另一个 kind 下的同一 refId 不会被误删。
    rig.connectionOwners.set('im:mal_a', pluginId);
    await rig.projects.setPluginConnections(p1.id, pluginId, 'im', ['mal_a']);
    expect(await rig.projects.purgeConnections('mail', ['mal_a'])).toBe(1);
    expect(await rig.projects.pluginConnectionsOf(p1.id)).toEqual([
      { pluginId, kind: 'im', refId: 'mal_a' },
    ]);
    expect(rig.published).not.toContain(p2.id);
  });

  it('临时行（授权流程未走完的 scratch）的归属为 null → 不能被授权（复审 M3-b）', async () => {
    const p = await project();
    rig.installedPlugins.add('io.github.tester/connector');
    await rig.projects.setPlugins(p.id, ['io.github.tester/connector']);
    // 真实实现里 ConnectedApps.pluginOwnerOfConnection 对 connecting 的 scratch 行返回
    // null（用例见 app-exposure.test.ts）：它还不是账号，删除路径绕过 disconnector，
    // 授权行会留下且不自愈。领域层按「归属不符」整批拒绝。
    await expect(
      rig.projects.setPluginConnections(p.id, 'io.github.tester/connector', 'connector', [
        'conn_scratch',
      ]),
    ).rejects.toThrowError(/不属于/);
    expect(await rig.projects.pluginConnectionsOf(p.id)).toEqual([]);
  });

  it('purgeConnections 不抛：清理失败只 warn、返回 0，删除动作不因此报错（复审 M3-a）', async () => {
    const pluginId = 'io.github.tester/mail';
    rig.installedPlugins.add(pluginId);
    rig.connectionOwners.set('mail:mal_a', pluginId);
    const p = await project();
    await rig.projects.setPlugins(p.id, [pluginId]);
    await rig.projects.setPluginConnections(p.id, pluginId, 'mail', ['mal_a']);

    // 模拟清理阶段的库错误（例如库被关闭）：换成只让 purge 查询失败的 db 视图。
    const brokenDb = {
      prepare: (sql: string) => {
        if (sql.includes('project_plugin_connections')) throw new Error('db gone');
        return rig.db.prepare(sql);
      },
    } as unknown as Database;
    const guarded = new ProjectsService({
      db: brokenDb,
      clock,
      conversations: rig.conversations,
      bots: rig.bots,
      removeMemberCascade: async () => undefined,
      publishConversation: () => {
        throw new Error('purge 失败时不应 publish');
      },
      appendSystemEvent: async () => undefined,
      workdirLabelOf: async () => null,
      emitPluginsChanged: () => undefined,
      logger: {
        warn: (payload: unknown, message: string) => rig.warnings.push({ payload, message }),
      } as unknown as CoreLogger,
    });

    expect(await guarded.purgeConnections('mail', ['mal_a'])).toBe(0);
    expect(rig.warnings).toHaveLength(1);
    expect(rig.warnings[0]!.message).toMatch(/purge failed/);
    // 兜住异常不等于吞掉清理：正常实例仍能清掉（授权行还在，因为上面那次是失败的）。
    expect(await rig.projects.purgeConnections('mail', ['mal_a'])).toBe(1);
    expect(await rig.projects.pluginConnectionsOf(p.id)).toEqual([]);
  });

  it('插件从项目停用 / 卸载时清掉它的连接授权', async () => {
    const p = await project();
    rig.installedPlugins.add('io.github.tester/mail');
    rig.connectionOwners.set('mail:mal_a', 'io.github.tester/mail');
    await rig.projects.setPlugins(p.id, ['io.github.tester/mail']);
    await rig.projects.setPluginConnections(p.id, 'io.github.tester/mail', 'mail', ['mal_a']);
    expect(await rig.projects.pluginConnectionsOf(p.id)).toHaveLength(1);

    // 从项目停用（setPlugins 移除）→ 连接授权同事务清掉，重新启用不会静默恢复。
    await rig.projects.setPlugins(p.id, []);
    expect(await rig.projects.pluginConnectionsOf(p.id)).toEqual([]);

    // 插件卸载（removePluginFromAll）→ 连接授权清掉。
    await rig.projects.setPlugins(p.id, ['io.github.tester/mail']);
    await rig.projects.setPluginConnections(p.id, 'io.github.tester/mail', 'mail', ['mal_a']);
    await rig.projects.removePluginFromAll('io.github.tester/mail');
    expect(await rig.projects.pluginConnectionsOf(p.id)).toEqual([]);
  });
});
