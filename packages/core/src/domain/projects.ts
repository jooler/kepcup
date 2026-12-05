import {
  AppError,
  PROJECT_GOAL_MAX_CHARS,
  PROJECT_MEMBER_PREVIEW_MAX,
  newId,
  normalizeBotAvatarMask,
  normalizeBotAvatarPadding,
  normalizeBotAccentColor,
  type Bot,
  type BotAccentColor,
  type BotAvatarMask,
  type Conversation,
  type ProjectPluginConnection,
  type ProjectPluginConnectionKind,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import type { BotsService } from './bots.js';
import type { ConversationsService } from './conversations.js';

export interface ProjectMember {
  bot: Bot;
  joinedAt: number;
}

/** 注入模型校验用的插件目录（`PluginStore` 的子集，由 start.ts 接线）。 */
export interface PluginDirectory {
  installed(id: string): Promise<boolean>;
}

/**
 * 项目级连接授权的属主校验（D105 P2 扩展）：给定 kind 与 refId，返回它所属的插件 id。
 * 由 start.ts 接线到具体的邮件 / IM / MCP 实例 / 连接器目录查询——领域层不直接了解
 * 各连接表，写入校验与读路径保持解耦。
 */
export interface ProjectConnectionDirectory {
  ownerOf(kind: ProjectPluginConnectionKind, refId: string): Promise<string | null>;
}

export interface ProjectsDeps {
  db: Database;
  clock: Clock;
  conversations: ConversationsService;
  bots: BotsService;
  /** Removal cascade (workspace / grants / approvals / runs) lives in lifecycle. */
  removeMemberCascade(conversationId: string, botId: string): Promise<void>;
  /** Re-reads the conversation and broadcasts it; awaited so a failed publish surfaces. */
  publishConversation(conversationId: string): Promise<void>;
  /** Visible (non-internal) system message in the conversation; Bots see it in context. */
  appendSystemEvent(input: { conversationId: string; event: string; text: string }): Promise<void>;
  /** Label of the conversation's bound workdir (for the "member joined" message), or null. */
  workdirLabelOf(conversationId: string): Promise<string | null>;
  /** P2 注入模型：`projects.plugins.set` 写后广播（扩展中心 / 右栏刷新）。 */
  emitPluginsChanged(pluginIds: string[]): void;
  /** 数据卫生清理失败只记日志（不能反向让删除动作报错）；未接线时静默。 */
  logger?: CoreLogger;
}

interface MemberRow {
  conversation_id: string;
  bot_id: string;
  joined_at: number;
}

/**
 * Project conversations (D92 T1a, docs/design/41-project-team.md): one goal,
 * a mandatory non-butler lead among the members, membership changes. Deletion
 * reuses the conversation cascade. The butler is never a participant.
 */
export class ProjectsService {
  /** P2 注入模型：插件目录（`installed(id)` 校验写 RPC 的 pluginIds）；start.ts 在插件账本构造后接入。 */
  #pluginDirectory: PluginDirectory | null = null;
  /** 项目级连接授权的属主查询；未接线时 `setPluginConnections` 拒绝所有写入（fail-closed）。 */
  #connectionDirectory: ProjectConnectionDirectory | null = null;

  constructor(private readonly deps: ProjectsDeps) {}

  /** P2：接入插件目录（`PluginStore`），`setPlugins` 校验 pluginIds 均已安装。 */
  attachPluginDirectory(directory: PluginDirectory): void {
    this.#pluginDirectory = directory;
  }

  /** P2 注入模型：接入连接属主查询，`setPluginConnections` 校验 refId 属于该插件的该 kind。 */
  attachConnectionDirectory(directory: ProjectConnectionDirectory): void {
    this.#connectionDirectory = directory;
  }

  async create(
    input: {
      title: string;
      goal?: string | null;
      leadBotId: string;
      memberBotIds: string[];
      /** 62.11 C3: human principals joining the project (client pass-through). */
      principalIds?: string[] | undefined;
    },
    opts?: { leadPrincipalId?: string | null } | undefined,
  ): Promise<Conversation> {
    const title = input.title.trim();
    if (title.length === 0) {
      throw new AppError('INVALID_INPUT', '项目组名称不能为空');
    }
    this.#validateGoal(input.goal);
    const unique = [...new Set(input.memberBotIds)];
    // 62.11 C3: a non-empty human roster keeps the group collaborative on its
    // own, so the bot-member floor drops from 2 to 1 (lead ∈ members still
    // holds). The binding layer enrolls the caller as the human lead via
    // `opts.leadPrincipalId` — that alone does not relax the floor.
    const hasPrincipals = (input.principalIds?.length ?? 0) > 0;
    if (unique.length < (hasPrincipals ? 1 : 2)) {
      throw new AppError('INVALID_INPUT', '项目组至少需要 2 个成员（含负责人）');
    }
    if (!unique.includes(input.leadBotId)) {
      throw new AppError('INVALID_INPUT', '负责人必须是项目成员');
    }
    for (const botId of unique) {
      const bot = await this.deps.bots.get(botId);
      if (!bot || bot.status !== 'active') {
        throw new AppError('NOT_FOUND', `Bot ${botId} 不存在或已删除`);
      }
      if (bot.systemRole === 'butler') {
        throw new AppError('INVALID_INPUT', '管家不能加入项目组');
      }
    }

    // 62.11 C3 roster: the caller leads (role='lead'), client-supplied ids
    // join as members; deduped, empty after cleaning = no rows written.
    const leadPrincipalId =
      opts?.leadPrincipalId != null && opts.leadPrincipalId.trim().length > 0
        ? opts.leadPrincipalId.trim()
        : null;
    const memberPrincipalIds = [...new Set(input.principalIds ?? [])].filter(
      (id) => id.trim().length > 0 && id.trim() !== leadPrincipalId,
    );
    const hasPrincipalRoster = leadPrincipalId !== null || memberPrincipalIds.length > 0;

    const id = newId('conv');
    const now = this.deps.clock.now();
    await this.deps.db.transaction(
      async (tx) => {
        await tx
          .prepare(
            "insert into conversations (id, type, title, goal, lead_bot_id, created_at) values (?, 'project', ?, ?, ?, ?)",
          )
          .run(id, title, input.goal?.trim() || null, input.leadBotId, now);
        for (const botId of unique) {
          await tx
            .prepare(
              'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, ?)',
            )
            .run(id, botId, now);
        }
        if (hasPrincipalRoster) {
          if (leadPrincipalId !== null) {
            await tx
              .prepare(
                "insert into conversation_principals (conversation_id, principal_id, role, joined_at) values (?, ?, 'lead', ?)",
              )
              .run(id, leadPrincipalId, now);
          }
          for (const principalId of memberPrincipalIds) {
            await tx
              .prepare(
                "insert into conversation_principals (conversation_id, principal_id, role, joined_at) values (?, ?, 'member', ?)",
              )
              .run(id, principalId.trim(), now);
          }
        }
      },
      { mode: 'immediate' },
    );
    const conversation = await this.deps.conversations.getOrThrow(id);
    await this.deps.publishConversation(id);
    return conversation;
  }

  /** Replaces the lead with an existing member (a visible system event follows). */
  async setLead(conversationId: string, botId: string): Promise<Conversation> {
    const conversation = await this.#requireProject(conversationId);
    const bot = await this.deps.bots.get(botId);
    if (!bot || bot.status !== 'active') {
      throw new AppError('NOT_FOUND', `Bot ${botId} 不存在或已删除`);
    }
    if (bot.systemRole === 'butler') {
      throw new AppError('INVALID_INPUT', '管家不能加入项目组');
    }
    if (!(await this.deps.conversations.memberBotIds(conversationId)).includes(botId)) {
      throw new AppError('NOT_FOUND', '该 Bot 不是项目成员');
    }
    if (conversation.leadBotId === botId) return conversation;

    await this.deps.db
      .prepare('update conversations set lead_bot_id = ? where id = ?')
      .run(botId, conversationId);
    const name = bot.profile.identity.name || bot.name;
    await this.deps.appendSystemEvent({
      conversationId,
      event: 'project_lead_changed',
      text: `负责人已更换为 ${name}`,
    });
    const updated = await this.deps.conversations.getOrThrow(conversationId);
    await this.deps.publishConversation(conversationId);
    return updated;
  }

  async update(
    conversationId: string,
    patch: { title?: string; goal?: string | null },
  ): Promise<Conversation> {
    await this.#requireProject(conversationId);
    if (patch.title !== undefined) {
      const title = patch.title.trim();
      if (title.length === 0) {
        throw new AppError('INVALID_INPUT', '项目组名称不能为空');
      }
      await this.deps.db
        .prepare('update conversations set title = ? where id = ?')
        .run(title, conversationId);
    }
    if (patch.goal !== undefined) {
      this.#validateGoal(patch.goal);
      await this.deps.db
        .prepare('update conversations set goal = ? where id = ?')
        .run(patch.goal?.trim() || null, conversationId);
    }
    const conversation = await this.deps.conversations.getOrThrow(conversationId);
    await this.deps.publishConversation(conversationId);
    return conversation;
  }

  async addMembers(conversationId: string, botIds: string[]): Promise<ProjectMember[]> {
    await this.#requireProject(conversationId);
    const existing = new Set(await this.deps.conversations.memberBotIds(conversationId));
    const now = this.deps.clock.now();
    const joined: string[] = [];
    await this.deps.db.transaction(
      async (tx) => {
        for (const botId of [...new Set(botIds)]) {
          if (existing.has(botId)) continue;
          const bot = await this.deps.bots.get(botId, tx);
          if (!bot || bot.status !== 'active') {
            throw new AppError('NOT_FOUND', `Bot ${botId} 不存在或已删除`);
          }
          if (bot.systemRole === 'butler') {
            throw new AppError('INVALID_INPUT', '管家不能加入项目组');
          }
          await tx
            .prepare(
              'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, ?)',
            )
            .run(conversationId, botId, now);
          joined.push(botId);
        }
      },
      { mode: 'immediate' },
    );
    // One visible system event per new member (Bots see it in context).
    const workdirLabel = await this.deps.workdirLabelOf(conversationId);
    for (const botId of joined) {
      const bot = await this.deps.bots.get(botId);
      const name = bot ? bot.profile.identity.name || bot.name : botId;
      const text =
        workdirLabel === null
          ? `${name} 已加入项目组`
          : `${name} 已加入项目组，获得工作目录「${workdirLabel}」的读写权限`;
      await this.deps.appendSystemEvent({
        conversationId,
        event: 'project_member_joined',
        text,
      });
    }
    const members = await this.members(conversationId);
    await this.deps.publishConversation(conversationId);
    return members;
  }

  /** Validates membership, then runs the removal cascade (03-data-model.md). */
  async removeMember(conversationId: string, botId: string): Promise<void> {
    const conversation = await this.#requireProject(conversationId);
    if (!(await this.deps.conversations.memberBotIds(conversationId)).includes(botId)) {
      throw new AppError('NOT_FOUND', '该 Bot 不是项目成员');
    }
    if (conversation.leadBotId === botId) {
      throw new AppError('PROJECT_LEAD_REQUIRED', '请先更换项目负责人');
    }
    await this.deps.removeMemberCascade(conversationId, botId);
    await this.deps.publishConversation(conversationId);
  }

  async members(conversationId: string): Promise<ProjectMember[]> {
    const rows = (await this.deps.db
      .prepare(
        // bot_id breaks join-time ties (a project's founders share one joined_at)
        // so this order matches memberPreviews() — the avatar layout seeds on it.
        'select m.bot_id as bot_id, m.joined_at as joined_at from conversation_members m where m.conversation_id = ? order by m.joined_at, m.bot_id',
      )
      .all(conversationId)) as MemberRow[];
    const members: ProjectMember[] = [];
    for (const row of rows) {
      const bot = await this.deps.bots.get(row.bot_id);
      if (bot) members.push({ bot, joinedAt: row.joined_at });
    }
    return members;
  }

  /**
   * Avatar previews for list views (`Conversation.memberPreviews`): the first
   * `limit` members in join order, from one joined query — no per-member
   * `bots.get` / profile parse on every `conversations.list`.
   */
  async memberPreviews(
    conversationId: string,
    limit: number = PROJECT_MEMBER_PREVIEW_MAX,
  ): Promise<
    Array<{
      id: string;
      name: string;
      avatar: string | null;
      avatarMask: BotAvatarMask;
      avatarPadding: number;
      /** 成员 Bot 的强调色；未显式设置时不带该字段（渲染端回退预置头像色）。 */
      accentColor?: BotAccentColor;
    }>
  > {
    const rows = (await this.deps.db
      .prepare(
        'select b.id as id, b.name as name, b.avatar as avatar, b.avatar_mask as avatarMask, b.avatar_padding as avatarPadding, b.accent_color as accentColor from conversation_members m join bots b on b.id = m.bot_id where m.conversation_id = ? order by m.joined_at, m.bot_id limit ?',
      )
      .all(conversationId, limit)) as Array<{
      id: string;
      name: string;
      avatar: string | null;
      avatarMask: string | null;
      avatarPadding: number | null;
      accentColor: string | null;
    }>;
    return rows.map(({ accentColor, ...row }) => {
      const normalizedAccent = normalizeBotAccentColor(accentColor);
      return {
        ...row,
        avatarMask: normalizeBotAvatarMask(row.avatarMask),
        avatarPadding: normalizeBotAvatarPadding(row.avatarPadding),
        ...(normalizedAccent !== null ? { accentColor: normalizedAccent } : {}),
      };
    });
  }

  /**
   * P2 注入模型：该项目会话内叠加授权的插件 id（`project_plugins`，按 plugin_id
   * 排序稳定）。读路径——运行时装配一次读取，不进缓存。
   */
  async pluginsOf(conversationId: string): Promise<string[]> {
    const rows = (await this.deps.db
      .prepare('select plugin_id from project_plugins where conversation_id = ? order by plugin_id')
      .all(conversationId)) as Array<{ plugin_id: string }>;
    return rows.map((row) => row.plugin_id);
  }

  /**
   * P2 注入模型：整体替换该项目的叠加授权集（`projects.plugins.set`）。会话必须是
   * 项目组；每个 pluginId 都须已安装（经注入的插件目录）。只对「该项目会话内的
   * 对话轮与任务」生效，不修改成员 Bot 的个人配置。
   */
  async setPlugins(conversationId: string, pluginIds: string[]): Promise<string[]> {
    await this.#requireProject(conversationId);
    const unique = [...new Set(pluginIds)].sort();
    // 与 setBotPlugins 一致：新旧并集广播，被移除的插件视图同样要刷新。
    const previous = new Set(await this.pluginsOf(conversationId));
    for (const pluginId of unique) {
      if (!(await this.#pluginDirectory?.installed(pluginId))) {
        throw new AppError('INVALID_INPUT', `插件 ${pluginId} 未安装，不能授权给项目组`);
      }
    }
    const removed = [...previous].filter((pluginId) => !unique.includes(pluginId));
    await this.deps.db.transaction(
      async (tx) => {
        await tx
          .prepare('delete from project_plugins where conversation_id = ?')
          .run(conversationId);
        for (const pluginId of unique) {
          await tx
            .prepare('insert into project_plugins (conversation_id, plugin_id) values (?, ?)')
            .run(conversationId, pluginId);
        }
        // 插件从项目停用时，它的连接授权一并清掉：重新启用不会静默恢复旧选择。
        for (const pluginId of removed) {
          await tx
            .prepare(
              'delete from project_plugin_connections where conversation_id = ? and plugin_id = ?',
            )
            .run(conversationId, pluginId);
        }
      },
      { mode: 'immediate' },
    );
    await this.deps.publishConversation(conversationId);
    this.deps.emitPluginsChanged([...new Set([...unique, ...previous])]);
    return unique;
  }

  /**
   * 项目级连接授权（D105 P2 扩展）：该项目对某插件某 kind 下授权了哪些连接
   * （`project_plugin_connections`；按 plugin_id / kind / ref_id 排序稳定）。读路径——
   * 运行时装配一次读取，不进缓存。
   */
  async pluginConnectionsOf(conversationId: string): Promise<ProjectPluginConnection[]> {
    return (await this.deps.db
      .prepare(
        `select plugin_id as pluginId, kind, ref_id as refId from project_plugin_connections
         where conversation_id = ? order by plugin_id, kind, ref_id`,
      )
      .all(conversationId)) as ProjectPluginConnection[];
  }

  /**
   * 项目级连接授权：整体替换该插件在某 kind 下的授权集
   * （`projects.plugins.setConnections`）。会话必须是项目组、插件须已安装、每个 refId
   * 必须属于该插件的该 kind 连接（属主经注入的连接目录解析）。只对「该项目会话内的
   * 对话轮与任务」生效，不修改成员 Bot 的个人配置。
   */
  async setPluginConnections(
    conversationId: string,
    pluginId: string,
    kind: ProjectPluginConnectionKind,
    refIds: string[],
  ): Promise<string[]> {
    await this.#requireProject(conversationId);
    if (!(await this.#pluginDirectory?.installed(pluginId))) {
      throw new AppError('INVALID_INPUT', `插件 ${pluginId} 未安装，不能授权给项目组`);
    }
    // 与 UI 的禁用门槛同一口径（审查 M1）：插件必须已在本项目启用。否则直调 RPC 可以
    // 为「项目没启用」的插件建授权行，而成员 Bot 个人启用该插件时它会额外生效，
    // 等于绕过 `extraPluginIds = 个人插件 ∪ 项目插件` 这道门。
    const enabled = await this.deps.db
      .prepare('select 1 from project_plugins where conversation_id = ? and plugin_id = ?')
      .get(conversationId, pluginId);
    if (enabled === undefined) {
      throw new AppError('INVALID_INPUT', `插件 ${pluginId} 未在本项目启用，不能授权连接`);
    }
    const directory = this.#connectionDirectory;
    if (directory === null) {
      throw new AppError('INVALID_INPUT', '连接授权校验未就绪，请重试');
    }
    const unique = [...new Set(refIds)].sort();
    for (const refId of unique) {
      const owner = await directory.ownerOf(kind, refId);
      if (owner !== pluginId) {
        throw new AppError('INVALID_INPUT', `连接 ${refId} 不属于插件 ${pluginId} 的 ${kind} 连接`);
      }
    }
    const now = this.deps.clock.now();
    await this.deps.db.transaction(
      async (tx) => {
        await tx
          .prepare(
            'delete from project_plugin_connections where conversation_id = ? and plugin_id = ? and kind = ?',
          )
          .run(conversationId, pluginId, kind);
        for (const refId of unique) {
          await tx
            .prepare(
              `insert into project_plugin_connections (conversation_id, plugin_id, kind, ref_id, created_at)
             values (?, ?, ?, ?, ?)`,
            )
            .run(conversationId, pluginId, kind, refId, now);
        }
      },
      { mode: 'immediate' },
    );
    await this.deps.publishConversation(conversationId);
    this.deps.emitPluginsChanged([pluginId]);
    return unique;
  }

  /**
   * D105 P2 扩展的数据卫生（审查 M3）：连接 / 账号被删除后清掉引用它的项目授权行。
   * 悬空 refId 在运行时本就被各装配点过滤（账号 / 实例查不到即丢弃），所以这里只做
   * 清理，不改运行时语义；refId 是随机前缀 id（不复用），不存在越权风险。
   * 幂等；空数组直接返回；只 publish 受影响的会话。返回清过授权的会话数。
   *
   * 异常单点兜住（复审 M3-a）：调用方都是「删除动作已生效」之后的数据清理，purge 抛错
   * 会让删除方收到错误（重试变 NOT_FOUND），且 `plugins.instances.delete` 里 mail / im / mcp
   * 三个 kind 串行清理，第一个失败会连带后面的一起跳过。所以这里失败只 warn 并返回 0，
   * 保留残留行（与修之前的表现一致）而不是回滚 / 阻断删除。
   */
  async purgeConnections(
    kind: ProjectPluginConnectionKind,
    refIds: readonly string[],
  ): Promise<number> {
    try {
      return await this.#purgeConnections(kind, refIds);
    } catch (error) {
      this.deps.logger?.warn(
        {
          kind,
          refIds: refIds.length,
          error: error instanceof Error ? error.message : String(error),
        },
        'project connection purge failed (leftover rows kept)',
      );
      return 0;
    }
  }

  async #purgeConnections(
    kind: ProjectPluginConnectionKind,
    refIds: readonly string[],
  ): Promise<number> {
    const unique = [...new Set(refIds)].filter((refId) => refId.length > 0);
    if (unique.length === 0) return 0;
    const placeholders = unique.map(() => '?').join(', ');
    const affected = (await this.deps.db
      .prepare(
        `select distinct conversation_id from project_plugin_connections
         where kind = ? and ref_id in (${placeholders})`,
      )
      .all(kind, ...unique)) as Array<{ conversation_id: string }>;
    if (affected.length === 0) return 0;
    // 单条语句删除即可；悬空 refId 本来也不会在运行时装进授权集。
    await this.deps.db
      .prepare(
        `delete from project_plugin_connections where kind = ? and ref_id in (${placeholders})`,
      )
      .run(kind, ...unique);
    for (const row of affected) await this.deps.publishConversation(row.conversation_id);
    return affected.length;
  }

  /**
   * D105 P2：插件卸载时清掉所有项目对该 id 的叠加授权（幂等；行级删除即可，
   * 各项目视图经 conversation 事件刷新）。
   */
  async removePluginFromAll(pluginId: string): Promise<void> {
    const rows = (await this.deps.db
      .prepare(
        `select distinct conversation_id from project_plugins where plugin_id = ?
         union select distinct conversation_id from project_plugin_connections where plugin_id = ?`,
      )
      .all(pluginId, pluginId)) as Array<{ conversation_id: string }>;
    await this.deps.db.prepare('delete from project_plugins where plugin_id = ?').run(pluginId);
    await this.deps.db
      .prepare('delete from project_plugin_connections where plugin_id = ?')
      .run(pluginId);
    for (const row of rows) await this.deps.publishConversation(row.conversation_id);
  }

  async leadOf(conversationId: string): Promise<string | null> {
    const row = (await this.deps.db
      .prepare('select lead_bot_id as lead_bot_id from conversations where id = ?')
      .get(conversationId)) as { lead_bot_id: string | null } | undefined;
    return row?.lead_bot_id ?? null;
  }

  async ledProjectsOf(botId: string): Promise<Array<{ id: string; title: string | null }>> {
    return (await this.deps.db
      .prepare(
        "select id, title from conversations where type = 'project' and lead_bot_id = ? order by created_at",
      )
      .all(botId)) as Array<{ id: string; title: string | null }>;
  }

  async #requireProject(conversationId: string): Promise<Conversation> {
    const conversation = await this.deps.conversations.getOrThrow(conversationId);
    if (conversation.type !== 'project') {
      throw new AppError('INVALID_INPUT', '该会话不是项目组');
    }
    return conversation;
  }

  #validateGoal(goal: string | null | undefined): void {
    if (goal !== undefined && goal !== null && goal.length > PROJECT_GOAL_MAX_CHARS) {
      throw new AppError('INVALID_INPUT', `项目目标不能超过 ${PROJECT_GOAL_MAX_CHARS} 字`);
    }
  }
}
