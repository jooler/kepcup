import {
  AppError,
  BUILTIN_AGENT_RUNTIME,
  botKindSchema,
  botProfileSchema,
  botAvatarMaskSchema,
  normalizeBotAvatarMask,
  botAvatarPaddingSchema,
  normalizeBotAvatarPadding,
  botAccentColorSchema,
  normalizeBotAccentColor,
  presetAvatarColorId,
  normalizeBotKind,
  parseBotKind,
  newId,
  type Bot,
  type BotAvatarMask,
  type BotAccentColor,
  type BotProfile,
  type BotSystemRole,
  type CapabilityEntryRef,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import { isUniqueViolation } from '../data/sql-errors.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import type { PluginDirectory } from './projects.js';

/** 对话式新建（setup interview）期间 bots.setup_state 的唯一取值。 */
export const BOT_SETUP_INTERVIEWING = 'interviewing';

/** 对话式创建时的占位名：访谈第一件事就是让 Bot 问出真正的名字。 */
export const BOT_SETUP_PLACEHOLDER_NAME = '新员工';

interface BotRow {
  id: string;
  name: string;
  avatar: string | null;
  avatar_mask: string | null;
  /**
   * 0061 新增列。可选：与 kind 同理，开发期库里 user_version 可能已越过本迁移
   * （旧编号排序问题），`select *` 出来的行没有这一列（读侧按 0 兜底）。
   */
  avatar_padding?: number | null;
  /**
   * 0064 新增列。可选：开发期库的 user_version 可能已越过某次迁移（旧编号排序
   * 问题），`select *` 出来的行没有这一列（读侧按未设置兜底）。
   */
  accent_color?: string | null;
  bio: string | null;
  profile_json: string;
  status: 'active' | 'deleted';
  /**
   * 0059 新增列。可选：迁移编号 0059 排在已上线的 0060（头像遮罩）之前，
   * 已经跑到 `user_version = 60` 的库不会再执行 0059，`select *` 出来的行
   * 没有这一列（读侧走 `parseBotKind` 容忍缺列）。
   */
  kind?: string | null;
  setup_state: string | null;
  system_role: string | null;
  /**
   * 0099 新增列（分组负责人）。可选：旧库 `select *` 可能出现缺列，读侧按 0 兜底。
   */
  group_leader?: number | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

/** Minimal valid profile for deleted placeholder rows. */
function emptyProfile(): BotProfile {
  return {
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
      agent: { ...BUILTIN_AGENT_RUNTIME },
    },
    behavior: { proactive: true, quiet_hours: null, max_proactive_per_day: null },
  };
}

/**
 * v0.4：`message_transport: inkcop-local` 曾把整轮消息 divert 到本机桥。
 * 现仅作废字段；读出时一律清空，避免旧 Bot 配置继续被误判。
 */
function stripLegacyInkcopTransport(profile: BotProfile): BotProfile {
  if (profile.runtime.message_transport !== 'inkcop-local') return profile;
  return {
    ...profile,
    runtime: { ...profile.runtime, message_transport: '' },
  };
}

/**
 * 预置头像串的颜色段改写（`preset:{shapeId}:{colorId}`）：强调色变更时同步写一段，
 * 让只认内嵌色的旧版本客户端也跟着变。非预置值（上传头像 / 首字母占位 / 空）原样返回。
 */
function rewritePresetAvatarColor(avatar: string | null, color: BotAccentColor): string | null {
  if (avatar === null || !avatar.startsWith('preset:')) return avatar;
  const [, shapeId] = avatar.split(':');
  if (!shapeId) return avatar;
  return `preset:${shapeId}:${color}`;
}

function parseStoredProfile(raw: string): BotProfile {
  try {
    const parsed = botProfileSchema.safeParse(JSON.parse(raw));
    return stripLegacyInkcopTransport(parsed.success ? parsed.data : emptyProfile());
  } catch {
    return emptyProfile();
  }
}

/**
 * 展示名的唯一口径：profile.identity.name（非空）优先于 bots.name。正常写入
 * 会同时更新两处；读侧兜底让历史不一致行（访谈中途写过名字但未 finish_setup）
 * 也立刻与 Bot 自我认知一致。
 */
function effectiveBotName(profile: BotProfile, fallback: string): string {
  const name = profile.identity.name.trim();
  return name.length > 0 ? name : fallback;
}

function rowToBot(row: BotRow): Bot {
  const profile = parseStoredProfile(row.profile_json);
  const kind = parseBotKind(row.kind);
  return {
    id: row.id,
    name: effectiveBotName(profile, row.name),
    avatar: row.avatar,
    avatarMask: normalizeBotAvatarMask(row.avatar_mask),
    avatarPadding: normalizeBotAvatarPadding(row.avatar_padding),
    // 未显式设置的旧行返回 undefined：渲染端回退到预置头像内嵌色、再回退 mono。
    accentColor: normalizeBotAccentColor(row.accent_color) ?? undefined,
    bio: row.bio ?? '',
    profile,
    status: row.status,
    kind,
    setupState: row.setup_state === BOT_SETUP_INTERVIEWING ? BOT_SETUP_INTERVIEWING : null,
    systemRole: row.system_role === 'butler' ? 'butler' : null,
    groupLeader: row.group_leader === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 分组负责人能否管理目标成员（纯规则，不读库）：
 * - 负责人本人 active、`groupLeader === true`、不是管家、kind 非空、不在初始化访谈中；
 * - 目标 active、不是管家、不是负责人自己、不在初始化访谈中、kind 与负责人相同。
 * 跨组 / 未分类 / 已删除 / 自己 / 管家 / 访谈中一律无权限。
 */
export function canManageGroupMemberPair(actor: Bot, target: Bot): boolean {
  if (actor.id === target.id) return false;
  if (actor.status !== 'active' || target.status !== 'active') return false;
  if (actor.setupState === BOT_SETUP_INTERVIEWING || target.setupState === BOT_SETUP_INTERVIEWING) {
    return false;
  }
  if (actor.groupLeader !== true) return false;
  if (actor.systemRole === 'butler') return false;
  const kind = parseBotKind(actor.kind ?? null);
  if (kind === null) return false;
  if (target.systemRole === 'butler') return false;
  const targetKind = parseBotKind(target.kind ?? null);
  return targetKind !== null && targetKind === kind;
}

/** `app_connection_ids` 校验所需的连接目录（`AppConnectionStore` 的子集）。 */
export interface AppConnectionDirectory {
  get(connectionId: string): Promise<{ id: string; connectorId: string } | null>;
}

/** D92 T1a：`markDeleted` 的负责人后盾守卫（lifecycle 先拦，这里兜底）。 */
export type LeadProjectGuard = (
  botId: string,
) => Promise<Array<{ id: string; title: string | null }> | null>;

/** Bots CRUD. Deleted bots keep a placeholder row (id never reused). */
export class BotsService {
  /** D73：start.ts 在连接服务构造后接入；未接入时 `app_connection_ids` 只能为空。 */
  #connections: AppConnectionDirectory | null = null;
  /** D92 T1a：start.ts 在 projects 服务构造后接入。 */
  #leadProjectGuard: LeadProjectGuard | null = null;
  /** P2 注入模型：start.ts 在插件账本构造后接入；未接入时 `setPluginIds` 只能清空。 */
  #pluginDirectory: PluginDirectory | null = null;
  /**
   * D154 补充 3: a create hook (start.ts attaches the Bot Home `ensure`). It
   * runs after the row is committed and must not throw: `create` wraps it in
   * try/catch and warns, so a hook failure never fails creation. The hook
   * assumes the Bot row is COMMITTED — every current caller runs `create`
   * outside a transaction. If a future caller wraps it in one, it must run
   * the hook after commit (or remove the created home on rollback).
   */
  #botCreated: ((bot: Bot) => void) | null = null;

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    /** Optional warn sink for hook failures (start.ts passes the core logger). */
    private readonly logger?: Pick<CoreLogger, 'warn'>,
  ) {}

  /** D73：接入连接目录，`create` / `update` / `grantConnection` 据此校验授权。 */
  attachAppConnections(connections: AppConnectionDirectory): void {
    this.#connections = connections;
  }

  /** D92 T1a：接入负责人守卫（`markDeleted` 的后盾）。 */
  attachLeadProjectGuard(guard: LeadProjectGuard): void {
    this.#leadProjectGuard = guard;
  }

  /** P2 注入模型：接入插件目录（`PluginStore`），`setPluginIds` 校验 pluginIds 均已安装。 */
  attachPluginDirectory(directory: PluginDirectory): void {
    this.#pluginDirectory = directory;
  }

  /**
   * D154 补充 3: attach the post-create hook (Bot Home `ensure`). Called once
   * per created Bot after the row is read back. The hook assumes the row is
   * committed (current callers do not wrap `create` in a transaction); a
   * thrown error is caught and warned here, never failing creation.
   */
  attachBotCreatedHook(hook: (bot: Bot) => void): void {
    this.#botCreated = hook;
  }

  /**
   * Profile 里的 `app_connection_ids` 校验（D73 §5.7）：每个 id 是存在（未删除）的目录连接
   * （自定义 server 的连接走 `mcp_server_ids`，不在此列），且同一 Connector 至多一个。
   * 违反 → `INVALID_INPUT`。
   */
  async #assertAppConnections(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const directory = this.#connections;
    if (directory === null) {
      throw new AppError('INVALID_INPUT', '连接应用服务未就绪，不能授权连接');
    }
    const byConnector = new Map<string, string>();
    for (const id of ids) {
      const connection = id.startsWith('custom:') ? null : await directory.get(id);
      if (connection === null) {
        throw new AppError('INVALID_INPUT', `连接 ${id} 不存在或已删除`, { connectionId: id });
      }
      const other = byConnector.get(connection.connectorId);
      if (other !== undefined && other !== id) {
        throw new AppError(
          'INVALID_INPUT',
          `同一个应用只能授权一个账号（${other} 与 ${id} 属于同一应用）`,
          { connectionIds: [other, id] },
        );
      }
      byConnector.set(connection.connectorId, id);
    }
  }

  /**
   * 授权连接给 Bot（连接流程完成后由 core 调用，`apps/connections.ts` 的 `BotAppGrantWriter`；渲染端
   * 不改 Profile）。幂等；同 Connector 已有另一个连接则替换它（返回被替换的连接 id）。Bot 不存在 /
   * 已删除、连接不存在 → 抛错。
   */
  async grantConnection(botId: string, connectionId: string): Promise<{ replaced: string[] }> {
    const bot = await this.getOrThrow(botId);
    if (bot.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${botId} 已删除`);
    }
    const directory = this.#connections;
    const connection = (await directory?.get(connectionId)) ?? null;
    if (connection === null || connectionId.startsWith('custom:')) {
      throw new AppError('INVALID_INPUT', `连接 ${connectionId} 不存在或已删除`, { connectionId });
    }
    const current = bot.profile.runtime.app_connection_ids;
    const replaced: string[] = [];
    for (const id of current) {
      if (id === connectionId) continue;
      const other = directory === null ? undefined : await directory.get(id);
      if (other?.connectorId === connection.connectorId) replaced.push(id);
    }
    if (current.includes(connectionId) && replaced.length === 0) return { replaced: [] };
    const next = [...current.filter((id) => !replaced.includes(id)), connectionId].filter(
      (id, index, all) => all.indexOf(id) === index,
    );
    await this.#writeAppConnectionIds(bot, next);
    return { replaced };
  }

  /**
   * D105 P2：插件卸载时从所有 Bot 的 `plugin_ids` 里移除该 id（幂等）。返回受影响的
   * Bot id；不校验存在（清理面，读时容忍的写侧对偶）。
   */
  async removePluginFromAll(pluginId: string): Promise<string[]> {
    const affected: string[] = [];
    for (const bot of await this.listActive()) {
      if (!bot.profile.runtime.plugin_ids?.includes(pluginId)) continue;
      const profile = botProfileSchema.parse({
        ...bot.profile,
        runtime: {
          ...bot.profile.runtime,
          plugin_ids: bot.profile.runtime.plugin_ids.filter((id) => id !== pluginId),
        },
      });
      await this.db
        .prepare('update bots set profile_json = ?, updated_at = ? where id = ?')
        .run(JSON.stringify(profile), this.clock.now(), bot.id);
      affected.push(bot.id);
    }
    return affected;
  }

  /** 连接被删除：从所有 Bot 的授权里移除它。返回受影响的 Bot id（调用方据此中断其运行中的任务）。 */
  async removeConnectionFromAll(connectionId: string): Promise<string[]> {
    const affected: string[] = [];
    for (const bot of await this.listAppConnectionHolders(connectionId)) {
      await this.#writeAppConnectionIds(
        bot,
        bot.profile.runtime.app_connection_ids.filter((id) => id !== connectionId),
      );
      affected.push(bot.id);
    }
    return affected;
  }

  /** 授权了该连接的活跃 Bot（断开确认框列出受影响的 Bot）。 */
  async listAppConnectionHolders(connectionId: string): Promise<Bot[]> {
    return (await this.listActive()).filter((bot) =>
      bot.profile.runtime.app_connection_ids.includes(connectionId),
    );
  }

  async #writeAppConnectionIds(bot: Bot, ids: string[]): Promise<void> {
    const profile = botProfileSchema.parse({
      ...bot.profile,
      runtime: { ...bot.profile.runtime, app_connection_ids: ids },
    });
    await this.db
      .prepare('update bots set profile_json = ?, updated_at = ? where id = ?')
      .run(JSON.stringify(profile), this.clock.now(), bot.id);
  }

  /**
   * P2 注入模型：整体替换该 Bot 的插件启用集（`profile_json.runtime.plugin_ids`，
   * 沿 `#writeAppConnectionIds` 的 Profile-JSON 先例——只动这一个字段，其余 Profile
   * 保持不动）。pluginIds 去重后逐个校验已安装；缺失 / 空数组 = 未启用任何插件。
   */
  async setPluginIds(botId: string, pluginIds: string[]): Promise<Bot> {
    const bot = await this.getOrThrow(botId);
    if (bot.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${botId} 已删除`);
    }
    const unique = [...new Set(pluginIds)];
    for (const pluginId of unique) {
      if (!(await this.#pluginDirectory?.installed(pluginId))) {
        throw new AppError('INVALID_INPUT', `插件 ${pluginId} 未安装，不能启用`);
      }
    }
    const profile = botProfileSchema.parse({
      ...bot.profile,
      runtime: { ...bot.profile.runtime, plugin_ids: unique },
    });
    await this.db
      .prepare('update bots set profile_json = ?, updated_at = ? where id = ?')
      .run(JSON.stringify(profile), this.clock.now(), botId);
    return await this.getOrThrow(botId);
  }

  /**
   * D124：整体替换 Bot 的启用条目集（`profile_json.runtime.capability_entries`，
   * ≤16 软引用——沿用 `setPluginIds` 的 Profile-JSON 单字段写先例）。插件已装 +
   * 条目存在由调用方（`plugins.setBotCapabilityEntries`）先校验；这里只做 Bot
   * 状态与去重（同 plugin+entry 重复勾选折叠为一条，保首见序）。
   */
  async setCapabilityEntries(botId: string, entries: readonly CapabilityEntryRef[]): Promise<Bot> {
    const bot = await this.getOrThrow(botId);
    if (bot.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${botId} 已删除`);
    }
    const unique: CapabilityEntryRef[] = [];
    const seen = new Set<string>();
    for (const ref of entries) {
      const key = `${ref.plugin}\u0000${ref.entry}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({ plugin: ref.plugin, entry: ref.entry });
    }
    const profile = botProfileSchema.parse({
      ...bot.profile,
      runtime: { ...bot.profile.runtime, capability_entries: unique },
    });
    await this.db
      .prepare('update bots set profile_json = ?, updated_at = ? where id = ?')
      .run(JSON.stringify(profile), this.clock.now(), botId);
    return await this.getOrThrow(botId);
  }

  /**
   * P5（P4 审查 P2-2 处置）：合并追加启用集——`plugins.enableForBots` 的落点。读-并-写
   * 在这一次同步调用里完成（无跨进程读改写窗口），新 id 追加在既有顺序之后；已启用 =
   * 不写不返回 added（调用方不发事件）。pluginIds 去重后逐个校验已安装，语义与
   * `setPluginIds` 相同。
   */
  async addPluginIds(botId: string, pluginIds: string[]): Promise<{ bot: Bot; added: boolean }> {
    const bot = await this.getOrThrow(botId);
    if (bot.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${botId} 已删除`);
    }
    const unique = [...new Set(pluginIds)];
    for (const pluginId of unique) {
      if (!(await this.#pluginDirectory?.installed(pluginId))) {
        throw new AppError('INVALID_INPUT', `插件 ${pluginId} 未安装，不能启用`);
      }
    }
    const current = bot.profile.runtime.plugin_ids ?? [];
    const additions = unique.filter((pluginId) => !current.includes(pluginId));
    if (additions.length === 0) return { bot, added: false };
    const next = [...current, ...additions];
    const profile = botProfileSchema.parse({
      ...bot.profile,
      runtime: { ...bot.profile.runtime, plugin_ids: next },
    });
    await this.db
      .prepare('update bots set profile_json = ?, updated_at = ? where id = ?')
      .run(JSON.stringify(profile), this.clock.now(), botId);
    return { bot: await this.getOrThrow(botId), added: true };
  }

  async create(
    profileInput: Partial<BotProfile> & { identity: { name: string } },
    options: {
      interview?: boolean;
      systemRole?: BotSystemRole;
      /**
       * 显式指定的强调色（模板导入 / 调用方已知）。缺省时从预置头像的内嵌色推导：
       * 新建即落成独立列，之后上传头像 / 换图不再改色。
       */
      accentColor?: BotAccentColor;
      /**
       * 显式指定的分类（模板导入）：`kind` 不在 Profile 里，正常只在初始化访谈中由
       * `setKindDuringSetup` 写入；模板已带着导出时的分类，新建时就落库，避免丢定位。
       * 与读侧同源归一，非法值按未分类（NULL）处理。
       */
      kind?: string;
    } = {},
  ): Promise<Bot> {
    const profile = stripLegacyInkcopTransport(botProfileSchema.parse(profileInput));
    await this.#assertAppConnections(profile.runtime.app_connection_ids);
    const now = this.clock.now();
    const id = newId('bot');
    const setupState = options.interview === true ? BOT_SETUP_INTERVIEWING : null;
    const systemRole = options.systemRole ?? null;
    if (systemRole === 'butler' && (await this.getButler()) !== null) {
      throw new AppError('ALREADY_EXISTS', '管家已存在，不能再创建第二个');
    }
    try {
      // 强调色在创建时就落成独立列：旧逻辑把颜色编码在 `preset:shape:color` 里，
      // 一旦换成上传头像就丢色（用户报的「上传后变回第一个自动色」）。
      const accentColor = options.accentColor ?? presetAvatarColorId(profile.identity.avatar);
      // kind 只在调用方显式给出时写入：迁移 0059 排在已上线的 0060 之前，开发期
      // user_version 已到 60 的库会跳过 0059、没有这一列（读侧已容忍缺列），
      // 其余建 Bot 路径不应因它失败。
      const kind = options.kind === undefined ? undefined : parseBotKind(options.kind);
      const kindColumns = kind === undefined ? '' : ', kind';
      const kindPlaceholders = kind === undefined ? '' : ', ?';
      await this.db
        .prepare(
          `insert into bots (id, name, avatar, accent_color, bio, profile_json, status, setup_state, system_role, created_at, updated_at${kindColumns}) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${kindPlaceholders})`,
        )
        .run(
          id,
          profile.identity.name.length > 0 ? profile.identity.name : BOT_SETUP_PLACEHOLDER_NAME,
          profile.identity.avatar ?? null,
          accentColor,
          profile.identity.bio,
          JSON.stringify(profile),
          'active',
          setupState,
          systemRole,
          now,
          now,
          ...(kind === undefined ? [] : [kind]),
        );
    } catch (error) {
      // bots_one_active_butler (0016) is the race backstop of the check above.
      if (systemRole === 'butler' && isUniqueViolation(error, this.db.dialect)) {
        throw new AppError('ALREADY_EXISTS', '管家已存在，不能再创建第二个');
      }
      throw error;
    }
    const bot = await this.getOrThrow(id);
    // D154 补充 3: create the home immediately. The Bot row is committed here
    // (no current caller wraps `create` in a transaction); a hook failure is
    // warned and swallowed so it never fails creation.
    try {
      this.#botCreated?.(bot);
    } catch (error) {
      this.logger?.warn(
        { botId: bot.id, error: error instanceof Error ? error.message : String(error) },
        'bot created hook failed',
      );
    }
    return bot;
  }

  /** The active butler (D70), or null before it has been ensured. */
  async getButler(): Promise<Bot | null> {
    const row = (await this.db
      .prepare("select * from bots where system_role = 'butler' and status = 'active'")
      .get()) as BotRow | undefined;
    return row ? rowToBot(row) : null;
  }

  /**
   * Idempotently makes sure the single butler exists (D70). `interview`
   * starts it in the setup-interview state (new users: the butler interviews
   * and proposes a team); existing users get a plain butler. A concurrent
   * creator losing the unique-index race reads the winner back.
   */
  async ensureButler(
    profile: Partial<BotProfile> & { identity: { name: string } },
    options: { interview?: boolean } = {},
  ): Promise<{ bot: Bot; created: boolean }> {
    const existing = await this.getButler();
    if (existing !== null) return { bot: existing, created: false };
    try {
      return {
        bot: await this.create(profile, {
          systemRole: 'butler',
          ...(options.interview === true ? { interview: true } : {}),
        }),
        created: true,
      };
    } catch (error) {
      const winner = await this.getButler();
      if (winner !== null) return { bot: winner, created: false };
      throw error;
    }
  }

  /**
   * 启动自愈：profile.identity.name 与 bots.name 不一致的历史行（例如访谈中途
   * save_profile 写了名字但从未 finish_setup，展示名仍是占位「新员工」）以
   * profile.identity.name 为准回写 bots.name，返回修复的 Bot id。
   */
  async repairNameMismatches(): Promise<string[]> {
    const rows = (await this.db
      .prepare("select id, name, profile_json from bots where status = 'active'")
      .all()) as Array<Pick<BotRow, 'id' | 'name' | 'profile_json'>>;
    const repaired: string[] = [];
    for (const row of rows) {
      const profile = parseStoredProfile(row.profile_json);
      const name = profile.identity.name.trim();
      if (name.length === 0 || name === row.name) continue;
      await this.db
        .prepare('update bots set name = ?, updated_at = ? where id = ?')
        .run(name, this.clock.now(), row.id);
      repaired.push(row.id);
    }
    return repaired;
  }

  /** Clears the setup-interview state, applying any pending profile name (butler interview exit, D70). */
  async clearSetupState(id: string): Promise<Bot> {
    const existing = await this.getOrThrow(id);
    const name = effectiveBotName(existing.profile, existing.name);
    await this.db
      .prepare('update bots set name = ?, setup_state = NULL, updated_at = ? where id = ?')
      .run(name, this.clock.now(), id);
    return await this.getOrThrow(id);
  }

  /**
   * 分组负责人能否管理目标成员（纯规则，不读库，便于单测与复用）：
   * - 负责人本人 active、`groupLeader === true`、不是管家、kind 非空、不在初始化访谈中；
   * - 目标 active、不是管家、不是负责人自己、不在初始化访谈中、kind 与负责人相同。
   * （读库版本见 {@link BotsService.canManageGroupMember}。）
   */
  static canManage(actor: Bot, target: Bot): boolean {
    return canManageGroupMemberPair(actor, target);
  }

  /** 同 `canManageGroupMemberPair`，从库里读两行。躺下 / 跨组 / 不可见均无权限。 */
  async canManageGroupMember(actorId: string, targetId: string): Promise<boolean> {
    if (actorId === targetId) return false;
    const [actor, target] = await Promise.all([this.get(actorId), this.get(targetId)]);
    if (actor === null || target === null) return false;
    return canManageGroupMemberPair(actor, target);
  }

  /**
   * 设置 / 取消分组负责人（`bots.group_leader`）：一个分组（`kind`）至多一个 active 负责人。
   * - 开启：要求 active、kind 非空、不是管家；事务内清除同组旧负责人（返回被替换者），
   *   再置新负责人（`bots_one_active_group_leader` 唯一索引是并发后盾）。
   * - 关闭：只清除该 Bot 自己的标记。
   */
  async setGroupLeader(id: string, enabled: boolean): Promise<{ bot: Bot; replaced: Bot[] }> {
    const existing = await this.getOrThrow(id);
    if (existing.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${id} 已删除`);
    }
    const now = this.clock.now();
    if (!enabled) {
      if (existing.groupLeader === true) {
        await this.db
          .prepare('update bots set group_leader = 0, updated_at = ? where id = ?')
          .run(now, id);
      }
      return { bot: await this.getOrThrow(id), replaced: [] };
    }
    if (existing.systemRole === 'butler') {
      throw new AppError('INVALID_INPUT', '管家不能设为分组负责人');
    }
    if (existing.setupState === BOT_SETUP_INTERVIEWING) {
      throw new AppError('INVALID_INPUT', '访谈尚未完成的员工不能设为分组负责人');
    }
    const kind = parseBotKind(existing.kind ?? null);
    if (kind === null) {
      throw new AppError('INVALID_INPUT', '未分类的员工不能设为分组负责人，请先设置分类');
    }
    if (existing.groupLeader === true) {
      return { bot: existing, replaced: [] };
    }
    let replacedIds: string[] = [];
    try {
      await this.db.transaction(async (tx) => {
        const others = (await tx
          .prepare(
            "select id from bots where group_leader = 1 and status = 'active' and kind = ? and id <> ?",
          )
          .all(kind, id)) as Array<{ id: string }>;
        replacedIds = others.map((row) => row.id);
        if (replacedIds.length > 0) {
          await tx
            .prepare(
              "update bots set group_leader = 0, updated_at = ? where group_leader = 1 and status = 'active' and kind = ? and id <> ?",
            )
            .run(now, kind, id);
        }
        await tx
          .prepare('update bots set group_leader = 1, updated_at = ? where id = ?')
          .run(now, id);
      });
    } catch (error) {
      if (isUniqueViolation(error, this.db.dialect)) {
        throw new AppError('ALREADY_EXISTS', '该分组已有负责人，请重试');
      }
      throw error;
    }
    const replaced: Bot[] = [];
    for (const replacedId of replacedIds) {
      const bot = await this.get(replacedId);
      if (bot !== null) replaced.push(bot);
    }
    return { bot: await this.getOrThrow(id), replaced };
  }

  /**
   * 用户侧设置 / 清除 Bot 分类（`bots.kind.set`）。`rawKind` 为 null / 空白 = 未分类；
   * 其余按 `normalizeBotKind` 归一（内置 id 大小写 / 标签映射到稳定 id）并校验长度。
   * 若该 Bot 是分组负责人，改分类会同时清除其负责人标记（它不再属于原来的分组）。
   */
  async setKind(id: string, rawKind: string | null): Promise<Bot> {
    const existing = await this.getOrThrow(id);
    if (existing.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${id} 已删除`);
    }
    let kind: string | null = null;
    if (rawKind !== null) {
      const trimmed = rawKind.trim();
      if (trimmed.length > 0) {
        const parsed = botKindSchema.safeParse(normalizeBotKind(trimmed));
        if (!parsed.success) {
          throw new AppError('INVALID_INPUT', parsed.error.issues[0]?.message ?? '分类不合法');
        }
        kind = parsed.data;
      }
    }
    const changedKind = (parseBotKind(existing.kind ?? null) ?? null) !== kind;
    const clearLeader = existing.groupLeader === true && changedKind ? ', group_leader = 0' : '';
    await this.db
      .prepare(`update bots set kind = ?, updated_at = ?${clearLeader} where id = ?`)
      .run(kind, this.clock.now(), id);
    return await this.getOrThrow(id);
  }

  /**
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async get(id: string, db: Database = this.db): Promise<Bot | null> {
    const row = (await db.prepare('select * from bots where id = ?').get(id)) as BotRow | undefined;
    return row ? rowToBot(row) : null;
  }

  async getOrThrow(id: string, db: Database = this.db): Promise<Bot> {
    const bot = await this.get(id, db);
    if (!bot) throw new AppError('NOT_FOUND', `员工 ${id} 不存在`);
    return bot;
  }

  /** Active bots (the address book); deleted placeholder rows are hidden. */
  async listActive(): Promise<Bot[]> {
    const rows = (await this.db
      .prepare("select * from bots where status = 'active' order by created_at")
      .all()) as BotRow[];
    return rows.map(rowToBot);
  }

  async update(
    id: string,
    profileInput: Partial<BotProfile> & { identity: { name: string } },
  ): Promise<Bot> {
    const existing = await this.getOrThrow(id);
    if (existing.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${id} 已删除`);
    }
    const profile = stripLegacyInkcopTransport(botProfileSchema.parse(profileInput));
    await this.#assertAppConnections(profile.runtime.app_connection_ids);
    await this.db
      .prepare(
        'update bots set name = ?, avatar = ?, bio = ?, profile_json = ?, updated_at = ? where id = ?',
      )
      .run(
        profile.identity.name,
        profile.identity.avatar ?? null,
        profile.identity.bio,
        JSON.stringify(profile),
        this.clock.now(),
        id,
      );
    return await this.getOrThrow(id);
  }

  /**
   * setup 工具直接落 profile（访谈期间免审批卡，见 setup-tools）。名字一旦在
   * Profile 里有了非空值就同步写到 bots.name：否则 Bot 在 system prompt 里看到
   * 的是新名字、侧栏显示的仍是占位「新员工」，两边长期分叉（尤其访谈没有调用
   * finish_setup 时）。空名 / 空白名保持原展示名，不暴露空名。
   */
  async updateDuringSetup(id: string, profileInput: Partial<BotProfile>): Promise<Bot> {
    const existing = await this.getOrThrow(id);
    if (existing.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${id} 已删除`);
    }
    if (existing.setupState !== BOT_SETUP_INTERVIEWING) {
      throw new AppError('INVALID_INPUT', `员工 ${id} 不在初始化访谈中`);
    }
    const merged = stripLegacyInkcopTransport(
      botProfileSchema.parse({
        ...existing.profile,
        ...profileInput,
      }),
    );
    await this.db
      .prepare(
        'update bots set name = ?, avatar = ?, bio = ?, profile_json = ?, updated_at = ? where id = ?',
      )
      .run(
        effectiveBotName(merged, existing.name),
        merged.identity.avatar ?? null,
        merged.identity.bio,
        JSON.stringify(merged),
        this.clock.now(),
        id,
      );
    return await this.getOrThrow(id);
  }

  /**
   * 初始化访谈中由 LLM 设置分类（`save_profile` 的 kind 参数落点，D66 同层）。
   * 只允许在访谈期间写：分类描述的是这次创建谈出来的定位，访谈结束后不再
   * 由模型随意改动；内置 id 大小写归一，自定义分类保留原文。
   */
  async setKindDuringSetup(id: string, rawKind: string): Promise<Bot> {
    const existing = await this.getOrThrow(id);
    if (existing.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${id} 已删除`);
    }
    if (existing.setupState !== BOT_SETUP_INTERVIEWING) {
      throw new AppError('INVALID_INPUT', `员工 ${id} 不在初始化访谈中`);
    }
    const parsed = botKindSchema.safeParse(normalizeBotKind(rawKind));
    if (!parsed.success) {
      throw new AppError('INVALID_INPUT', parsed.error.issues[0]?.message ?? '分类不合法');
    }
    await this.db
      .prepare('update bots set kind = ?, updated_at = ? where id = ?')
      .run(parsed.data, this.clock.now(), id);
    return await this.getOrThrow(id);
  }

  /** 结束初始化访谈（finish_setup 工具落点）：兜底同步名字（通常 interview 中已同步）并清除访谈态。 */
  async finishSetup(id: string): Promise<Bot> {
    const existing = await this.getOrThrow(id);
    if (existing.setupState !== BOT_SETUP_INTERVIEWING) return existing;
    const name = effectiveBotName(existing.profile, existing.name);
    await this.db
      .prepare('update bots set name = ?, setup_state = NULL, updated_at = ? where id = ?')
      .run(name, this.clock.now(), id);
    return await this.getOrThrow(id);
  }

  /**
   * 头像槽位写入（avatars 服务落点）：只动 avatar 字段——访谈期间走此路径
   * （上传头像）不得像 update 那样把 profile 里攒下的真名提前写进 bots.name
   * （名字随 finishSetup 一次性生效，见 updateDuringSetup 注释）。
   */
  async setAvatar(id: string, value: string | null): Promise<Bot> {
    const existing = await this.getOrThrow(id);
    if (existing.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${id} 已删除`);
    }
    const profile = botProfileSchema.parse({
      ...existing.profile,
      identity: { ...existing.profile.identity, avatar: value ?? undefined },
    });
    await this.db
      .prepare('update bots set avatar = ?, profile_json = ?, updated_at = ? where id = ?')
      .run(value, JSON.stringify(profile), this.clock.now(), id);
    return await this.getOrThrow(id);
  }

  /**
   * 头像遮罩写入（只动 `avatar_mask`，与 `setAvatar` 同级）：'circle' 圆 / 'rounded'
   * 圆角方。与 avatar 分开写——`bots.update` 是整份 Profile 的三方合并，遮罩不在
   * Profile 里；换成预置头像时遮罩保留，换回上传图片仍沿用上次的形状。
   */
  async setAvatarMask(id: string, mask: BotAvatarMask): Promise<Bot> {
    const existing = await this.getOrThrow(id);
    if (existing.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${id} 已删除`);
    }
    // RPC 边界已校验；这里兜住领域层直接调用，免得裸 ZodError 变成 INTERNAL。
    const parsed = botAvatarMaskSchema.safeParse(mask);
    if (!parsed.success) {
      throw new AppError('INVALID_INPUT', parsed.error.issues[0]?.message ?? '头像遮罩不合法');
    }
    await this.db
      .prepare('update bots set avatar_mask = ?, updated_at = ? where id = ?')
      .run(parsed.data, this.clock.now(), id);
    return await this.getOrThrow(id);
  }

  /**
   * 头像内边距写入（只动 `avatar_padding`，与 `setAvatarMask` 同级）：0-16 像素，
   * 容器尺寸不变、图片内缩后填充剩余空间。与 avatar 分开写的理由同遮罩——不在
   * Profile 里；换成预置头像时数值保留，换回上传图片仍沿用上次的边距。
   */
  async setAvatarPadding(id: string, padding: number): Promise<Bot> {
    const existing = await this.getOrThrow(id);
    if (existing.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${id} 已删除`);
    }
    // RPC 边界已校验；这里兜住领域层直接调用，免得裸 ZodError 变成 INTERNAL。
    const parsed = botAvatarPaddingSchema.safeParse(padding);
    if (!parsed.success) {
      throw new AppError('INVALID_INPUT', parsed.error.issues[0]?.message ?? '头像内边距不合法');
    }
    await this.db
      .prepare('update bots set avatar_padding = ?, updated_at = ? where id = ?')
      .run(parsed.data, this.clock.now(), id);
    return await this.getOrThrow(id);
  }

  /**
   * 强调色写入（只动 `accent_color`，与 `setAvatarMask` 同级）：应用腔调色，
   * 与头像形状 / 上传完全解耦。预置头像的 `preset:shape:color` 串里仍有一份颜色
   * 段（旧版本客户端读它），这里同步改写颜色段——旧客户端也能跟着变；上传头像
   * 串不动，上传 / 裁切 / 遮罩 / 内边距都不会反过来改强调色。
   */
  async setAccentColor(id: string, color: BotAccentColor): Promise<Bot> {
    const existing = await this.getOrThrow(id);
    if (existing.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${id} 已删除`);
    }
    // RPC 边界已校验；这里兜住领域层直接调用，免得裸 ZodError 变成 INTERNAL。
    const parsed = botAccentColorSchema.safeParse(color);
    if (!parsed.success) {
      throw new AppError('INVALID_INPUT', parsed.error.issues[0]?.message ?? '强调色不合法');
    }
    const avatar = rewritePresetAvatarColor(existing.avatar, parsed.data);
    await this.db
      .prepare('update bots set accent_color = ?, avatar = ?, updated_at = ? where id = ?')
      .run(parsed.data, avatar, this.clock.now(), id);
    return await this.getOrThrow(id);
  }

  /**
   * Turns the row into a placeholder: identity fields are cleared so the id
   * stays reserved for history rendering, but no profile survives.
   */
  async markDeleted(id: string): Promise<void> {
    const bot = await this.getOrThrow(id);
    if (bot.systemRole === 'butler') {
      // Lifecycle rejects first (before any cascade); this is the backstop.
      throw new AppError('BOT_UNDELETABLE', '管家不能删除');
    }
    const ledProjects = (await this.#leadProjectGuard?.(id)) ?? [];
    if (ledProjects.length > 0) {
      const names = ledProjects.map((project) => project.title ?? project.id).join('、');
      // Same backstop position as the butler guard (lifecycle rejects first).
      throw new AppError(
        'PROJECT_LEAD_REQUIRED',
        `该员工是 ${ledProjects.length} 个项目组的负责人，请先更换：${names}`,
        { projects: ledProjects },
      );
    }
    const now = this.clock.now();
    await this.db
      .prepare(
        "update bots set name = '', avatar = NULL, avatar_mask = NULL, avatar_padding = NULL, accent_color = NULL, bio = '', profile_json = '{}', kind = NULL, group_leader = 0, status = 'deleted', setup_state = NULL, updated_at = ?, deleted_at = ? where id = ?",
      )
      .run(now, now, id);
  }
}
