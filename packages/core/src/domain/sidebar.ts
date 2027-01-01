import {
  AppError,
  SIDEBAR_HIDDEN_ENTRIES_MAX,
  SIDEBAR_POSITION_MIN_GAP,
  SIDEBAR_POSITION_STEP,
  SIDEBAR_SECTION_NAME_MAX_CHARS,
  SIDEBAR_UNASSIGNED_ID,
  newId,
  type SidebarBotGroup,
  type SidebarConnectItem,
  type SidebarConnectItemKind,
  type SidebarLayout,
  type SidebarSection,
  unassignedBotGroup,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import { isUniqueViolation } from '../data/sql-errors.js';
import type { Clock } from '../infra/clock.js';
import { placeItem } from '../board/positions.js';

/** 分组顺序键参数（与看板 / 工作台同一套 placeItem，步长用左栏自己的常量）。 */
const POSITION_OPTS = { step: SIDEBAR_POSITION_STEP, minGap: SIDEBAR_POSITION_MIN_GAP };

/** 客户端可自带 id（乐观上屏）；只接受常规 id 字符，避免拼进任何标识时出意外。 */
const SECTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface SidebarSectionRow {
  id: string;
  name: string | null;
  position: number;
  collapsed: 0 | 1;
  /** 0099 新增列：该命名分组的负责人 Bot id（未指定恒为 NULL）。 */
  leader_bot_id?: string | null;
  /** 0104 新增列：折叠状态下隐藏的条目 id（JSON 字符串数组；NULL = 无隐藏）。 */
  hidden_entries?: string | null;
  created_at: number;
  updated_at: number;
}

/** 归一隐藏条目 id 列表：去空、去重、限长。 */
function normalizeHiddenIds(input: readonly unknown[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= SIDEBAR_HIDDEN_ENTRIES_MAX) break;
  }
  return ids;
}

/** 解析 `sidebar_sections.hidden_entries`：坏 JSON / 非数组当空。 */
function parseHiddenEntries(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? normalizeHiddenIds(parsed) : [];
  } catch {
    return [];
  }
}

interface BotLeaderRow {
  id: string;
  status: string;
  system_role: string | null;
  setup_state: string | null;
}

interface SidebarConversationRow {
  type: string;
  direct_bot_id: string | null;
  read_only: 0 | 1;
  owner_principal_id: string | null;
}

/**
 * 批量查询 Bot 的左栏分组归属（单用户直聊：`type='direct'`、`read_only=0`、
 * `owner_principal_id IS NULL` 的对话在 `conversation_sidebar.section_id`）。
 * 无直聊 / 未指定 → 「未指定」；其他会话拖进分组不改变 Bot 归属。
 * 返回值对每个请求的 botId 都有条目（缺省为未指定）。
 */
export async function queryBotGroups(
  db: Database,
  botIds: readonly string[],
): Promise<Map<string, SidebarBotGroup>> {
  const unique = [...new Set(botIds.filter((id) => id.length > 0))];
  const groups = new Map<string, SidebarBotGroup>();
  for (const id of unique) groups.set(id, unassignedBotGroup());
  const filled = new Set<string>();
  const CHUNK = 200;
  for (let offset = 0; offset < unique.length; offset += CHUNK) {
    const chunk = unique.slice(offset, offset + CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = (await db
      .prepare(
        `select c.direct_bot_id as bot_id,
                coalesce(cs.section_id, ?) as section_id,
                ss.name as section_name,
                ss.leader_bot_id as leader_bot_id
           from conversations c
           left join conversation_sidebar cs on cs.conversation_id = c.id
           left join sidebar_sections ss on ss.id = coalesce(cs.section_id, ?)
          where c.type = 'direct'
            and c.read_only = 0
            and c.owner_principal_id is null
            and c.direct_bot_id in (${placeholders})
          order by c.created_at asc, c.id asc`,
      )
      .all(SIDEBAR_UNASSIGNED_ID, SIDEBAR_UNASSIGNED_ID, ...chunk)) as Array<{
      bot_id: string;
      section_id: string;
      section_name: string | null;
      leader_bot_id: string | null;
    }>;
    for (const row of rows) {
      if (row.bot_id === null || filled.has(row.bot_id)) continue;
      filled.add(row.bot_id);
      if (row.section_id === SIDEBAR_UNASSIGNED_ID) continue;
      groups.set(row.bot_id, {
        sectionId: row.section_id,
        sectionName: row.section_name ?? null,
        leaderBotId: row.leader_bot_id ?? null,
      });
    }
  }
  return groups;
}

interface ConversationSidebarRow {
  conversation_id: string;
  section_id: string;
  pinned: 0 | 1;
  created_at: number;
  updated_at: number;
}

interface ConnectSidebarRow {
  connect_conversation_id: string;
  section_id: string;
  item_kind: SidebarConnectItemKind;
  title: string | null;
  last_preview: string | null;
  unread_count: number;
  last_active_at: number | null;
}

export interface SyncConnectSidebarItem {
  conversationId: string;
  itemKind: SidebarConnectItemKind;
  title?: string | null | undefined;
  lastPreview?: string | null | undefined;
  unreadCount?: number | undefined;
  lastActiveAt?: number | null | undefined;
}

function cleanName(name: string): string {
  return [...name.trim()].slice(0, SIDEBAR_SECTION_NAME_MAX_CHARS).join('');
}

export interface CreateSidebarSectionInput {
  /** 渲染层乐观上屏时已生成的 id；缺省由 core 生成。 */
  id?: string | undefined;
  name: string;
  /** 同时把这条会话移进新分组。 */
  conversationId?: string | undefined;
}

/**
 * 左栏对话分组的持久化（main.db `sidebar_sections` / `conversation_sidebar`，
 * design/12-ui-layout.md「对话分组」）。服务只做数据与顺序；渲染是语义化写入
 * 后重读整份投影（`layout`）。
 *
 * 语义要点：
 * - 内置「未指定」是 `sidebar_sections` 的一行（`name IS NULL`），因此它和自定义
 *   分组一样有顺序与折叠状态，但不能重命名 / 删除。
 * - 会话归属与置顶存在 `conversation_sidebar`：没有偏好时没有行。删分组由 FK
 *   `ON DELETE SET DEFAULT` 把归属落回「未指定」；删会话由 FK 级联清掉偏好。
 * - 新建分组插到最前；移进一个折叠中的分组会自动展开（与旧版 localStorage 行为一致）。
 */
export class SidebarService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  /** 完整投影：分组目录、顺序、归属、折叠、置顶、分组负责人。 */
  async layout(): Promise<SidebarLayout> {
    const sections = await this.#sections();
    const prefs = (await this.db
      .prepare('select * from conversation_sidebar order by conversation_id')
      .all()) as ConversationSidebarRow[];
    const assignments: Record<string, string> = {};
    const pinned: Record<string, boolean> = {};
    for (const row of prefs) {
      if (row.section_id !== SIDEBAR_UNASSIGNED_ID)
        assignments[row.conversation_id] = row.section_id;
      if (row.pinned === 1) pinned[row.conversation_id] = true;
    }
    const collapsed: Record<string, boolean> = {};
    const hiddenEntries: Record<string, string[]> = {};
    const leaders: Record<string, string> = {};
    for (const row of sections) {
      // 按条折叠：collapsed 与 hidden_entries 同置同清；旧版只有 collapsed=1 的行
      // （升级前整组折叠）没有隐藏集合，按展开处理。
      const hidden = parseHiddenEntries(row.hidden_entries);
      if (row.collapsed === 1 && hidden.length > 0) {
        collapsed[row.id] = true;
        hiddenEntries[row.id] = hidden;
      }
      if (
        row.id !== SIDEBAR_UNASSIGNED_ID &&
        row.name !== null &&
        typeof row.leader_bot_id === 'string' &&
        row.leader_bot_id.length > 0
      ) {
        leaders[row.id] = row.leader_bot_id;
      }
    }
    const connectRows = (await this.db
      .prepare('select * from connect_conversation_sidebar order by connect_conversation_id asc')
      .all()) as ConnectSidebarRow[];
    const connectItems: SidebarConnectItem[] = connectRows.map((row) => ({
      conversationId: row.connect_conversation_id,
      sectionId: row.section_id,
      itemKind: row.item_kind,
      title: row.title,
      lastPreview: row.last_preview,
      unreadCount: row.unread_count,
      lastActiveAt: row.last_active_at,
    }));
    return {
      sections: sections
        .filter((row) => row.id !== SIDEBAR_UNASSIGNED_ID)
        .map((row) => ({ id: row.id, name: row.name ?? '' })),
      order: sections.map((row) => row.id),
      assignments,
      collapsed,
      hiddenEntries,
      pinned,
      leaders,
      connectItems,
    };
  }

  /**
   * 同步 Connect 会话（真人 / 数字员工 / 官方来源）在左栏的最小元数据：
   * 新会话以「未指定」插入，已有会话只刷新类型标记与展示摘要，**不动**已保存的
   * 分组归属与置顶（`connect_conversation_sidebar` 的 `section_id` 保留）。
   */
  async syncConnectItems(items: readonly SyncConnectSidebarItem[]): Promise<SidebarLayout> {
    if (items.length === 0) return await this.layout();
    const now = this.clock.now();
    await this.db.transaction(async (tx) => {
      const upsert = tx.prepare(
        `insert into connect_conversation_sidebar
           (connect_conversation_id, section_id, item_kind, title, last_preview, unread_count, last_active_at, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(connect_conversation_id) do update set
           item_kind = excluded.item_kind,
           title = excluded.title,
           last_preview = excluded.last_preview,
           unread_count = excluded.unread_count,
           last_active_at = excluded.last_active_at,
           updated_at = excluded.updated_at`,
      );
      for (const item of items) {
        await upsert.run(
          item.conversationId,
          SIDEBAR_UNASSIGNED_ID,
          item.itemKind,
          item.title ?? null,
          item.lastPreview ?? null,
          Math.max(0, Math.trunc(item.unreadCount ?? 0)),
          item.lastActiveAt ?? null,
          now,
          now,
        );
      }
    });
    return await this.layout();
  }

  /**
   * 把 Connect 会话移进分组（`null` = 未指定）。与 `assign` 同语义：目标折叠时
   * 展开；目标不存在拒绝。行不存在时以默认「真人」标记插入。
   */
  async assignConnect(conversationId: string, sectionId: string | null): Promise<SidebarLayout> {
    const target = sectionId ?? SIDEBAR_UNASSIGNED_ID;
    if ((await this.#sectionRow(target)) === null) {
      throw new AppError('INVALID_INPUT', '目标分组不存在');
    }
    const now = this.clock.now();
    await this.db.transaction(async (tx) => {
      const existing = (await tx
        .prepare(
          'select section_id from connect_conversation_sidebar where connect_conversation_id = ?',
        )
        .get(conversationId)) as { section_id: string } | undefined;
      if (existing !== undefined && existing.section_id !== target) {
        // 移出源分组：从源分组的隐藏集合移除该 Connect 会话。
        await this.#removeHiddenEntry(tx, existing.section_id, conversationId, now);
      }
      await tx
        .prepare(
          `insert into connect_conversation_sidebar
             (connect_conversation_id, section_id, item_kind, title, last_preview, unread_count, last_active_at, created_at, updated_at)
           values (?, ?, 'human', null, null, 0, null, ?, ?)
           on conflict(connect_conversation_id) do update set
             section_id = excluded.section_id,
             updated_at = excluded.updated_at`,
        )
        .run(conversationId, target, now, now);
      await tx
        .prepare(
          'update sidebar_sections set collapsed = 0, hidden_entries = null where id = ? and (collapsed = 1 or hidden_entries is not null)',
        )
        .run(target);
    });
    return await this.layout();
  }

  /** 某个 Bot 的左栏分组归属与负责人（无直聊 / 未指定 → 「未指定」）。 */
  async botGroup(botId: string): Promise<SidebarBotGroup> {
    const groups = await queryBotGroups(this.db, [botId]);
    return groups.get(botId) ?? unassignedBotGroup();
  }

  /** 批量查询 Bot 的左栏分组归属（`list_bots` / 成员名片等列表用）。 */
  async botGroupsOf(botIds: readonly string[]): Promise<Map<string, SidebarBotGroup>> {
    return await queryBotGroups(this.db, botIds);
  }

  /**
   * 设置 / 取消 Bot 的分组负责人（负责人挂在左栏命名分组上）：
   * - 开启：要求 Bot active、非管家、不在初始化访谈中、其单聊就在一个命名分组里；
   *   同组已有负责人时直接替换（返回 replacedBotId）；一个 Bot 至多负责一组。
   * - 关闭：清除该 Bot 任何分组的负责人标记。
   */
  async setBotLeader(
    botId: string,
    enabled: boolean,
  ): Promise<{ layout: SidebarLayout; replacedBotId?: string }> {
    const bot = (await this.db
      .prepare('select id, status, system_role, setup_state from bots where id = ?')
      .get(botId)) as BotLeaderRow | undefined;
    if (bot === undefined) throw new AppError('NOT_FOUND', `员工 ${botId} 不存在`);
    const now = this.clock.now();
    if (!enabled) {
      await this.db.transaction(async (tx) => {
        await tx
          .prepare(
            'update sidebar_sections set leader_bot_id = null, updated_at = ? where leader_bot_id = ?',
          )
          .run(now, botId);
      });
      return { layout: await this.layout() };
    }
    if (bot.status !== 'active') {
      throw new AppError('CONVERSATION_READ_ONLY', `员工 ${botId} 已删除`);
    }
    if (bot.system_role === 'butler') {
      throw new AppError('INVALID_INPUT', '管家不能设为分组负责人');
    }
    if (bot.setup_state === 'interviewing') {
      throw new AppError('INVALID_INPUT', '访谈尚未完成的员工不能设为分组负责人');
    }
    const group = await this.botGroup(botId);
    if (group.sectionId === SIDEBAR_UNASSIGNED_ID || group.sectionName === null) {
      throw new AppError('INVALID_INPUT', '「未指定」分组不能设负责人，请先把该员工移入一个分组');
    }
    let replacedBotId: string | undefined;
    try {
      await this.db.transaction(async (tx) => {
        const section = (await tx
          .prepare('select id, name, leader_bot_id from sidebar_sections where id = ?')
          .get(group.sectionId)) as
          { id: string; name: string | null; leader_bot_id?: string | null } | undefined;
        if (section === undefined || section.name === null) {
          throw new AppError('INVALID_INPUT', '目标分组不存在');
        }
        const current = section.leader_bot_id ?? null;
        if (current === botId) return;
        if (current !== null) replacedBotId = current;
        // 一个 Bot 至多负责一组：清掉它在别组的历史标记（正常不会存在）。
        await tx
          .prepare(
            'update sidebar_sections set leader_bot_id = null, updated_at = ? where leader_bot_id = ? and id <> ?',
          )
          .run(now, botId, group.sectionId);
        await tx
          .prepare('update sidebar_sections set leader_bot_id = ?, updated_at = ? where id = ?')
          .run(botId, now, group.sectionId);
      });
    } catch (error) {
      if (isUniqueViolation(error, this.db.dialect)) {
        throw new AppError('ALREADY_EXISTS', '该分组已有负责人，请重试');
      }
      throw error;
    }
    const layout = await this.layout();
    return replacedBotId !== undefined ? { layout, replacedBotId } : { layout };
  }

  /** 新建分组并排到最前；给了 conversationId 时同事务把会话移进去。 */
  async create(
    input: CreateSidebarSectionInput,
  ): Promise<{ layout: SidebarLayout; sectionId: string }> {
    const name = cleanName(input.name);
    if (name.length === 0) throw new AppError('INVALID_INPUT', '分组名称不能为空');
    const id = input.id ?? newId('ssc');
    if (!SECTION_ID_PATTERN.test(id) || id === SIDEBAR_UNASSIGNED_ID) {
      throw new AppError('INVALID_INPUT', '分组 id 不合规');
    }
    if ((await this.#sectionRow(id)) !== null) throw new AppError('INVALID_INPUT', '分组已存在');
    if (input.conversationId !== undefined) await this.#conversationOrThrow(input.conversationId);

    const now = this.clock.now();
    await this.db.transaction(async (tx) => {
      const max = (await tx.prepare('select max(position) as p from sidebar_sections').get()) as {
        p: number | null;
      };
      await tx
        .prepare(
          'insert into sidebar_sections (id, name, position, collapsed, created_at, updated_at) values (?, ?, ?, 0, ?, ?)',
        )
        .run(id, name, (max.p ?? 0) + POSITION_OPTS.step, now, now);
      // 插到最前（旧行为）：第一行之前；没有任何行时落在末尾。
      const first = (await this.#sections(tx))[0]?.id ?? null;
      await this.#place(id, first, tx);
      if (input.conversationId !== undefined) await this.#assign(input.conversationId, id, tx);
    });
    return { layout: await this.layout(), sectionId: id };
  }

  async rename(id: string, name: string): Promise<SidebarLayout> {
    await this.#namedSectionOrThrow(id);
    const cleaned = cleanName(name);
    if (cleaned.length === 0) throw new AppError('INVALID_INPUT', '分组名称不能为空');
    await this.db
      .prepare('update sidebar_sections set name = ?, updated_at = ? where id = ?')
      .run(cleaned, this.clock.now(), id);
    return await this.layout();
  }

  /** 删除分组；组内会话回到「未指定」（FK ON DELETE SET DEFAULT）。 */
  async remove(id: string): Promise<SidebarLayout> {
    await this.#namedSectionOrThrow(id);
    await this.db.transaction(async (tx) => {
      await tx.prepare('delete from sidebar_sections where id = ?').run(id);
      // 没有自定义分组时不画组名，「未指定」也不可折叠；顺手清掉折叠标记，
      // 否则下次新建分组时它会一出现就是收起的。
      const remaining = (await tx
        .prepare('select count(*) as n from sidebar_sections where id != ?')
        .get(SIDEBAR_UNASSIGNED_ID)) as { n: number };
      if (remaining.n === 0) {
        await tx
          .prepare(
            'update sidebar_sections set collapsed = 0, hidden_entries = null, updated_at = ? where id = ?',
          )
          .run(this.clock.now(), SIDEBAR_UNASSIGNED_ID);
      }
    });
    return await this.layout();
  }

  /** 拖拽 / 键盘重排；beforeId 为 null = 末尾。内置「未指定」同样参与排序。 */
  async move(id: string, beforeId: string | null): Promise<SidebarLayout> {
    const row = await this.#sectionRow(id);
    if (row === null) throw new AppError('NOT_FOUND', '分组不存在');
    if (beforeId === id) throw new AppError('INVALID_INPUT', '不能拖到自己前面');
    if (beforeId !== null && (await this.#sectionRow(beforeId)) === null) {
      throw new AppError('INVALID_INPUT', '目标分组不存在');
    }
    await this.db.transaction(async (tx) => {
      await this.#place(id, beforeId, tx);
    });
    return await this.layout();
  }

  /**
   * 折叠 / 展开分组（按条折叠）：折叠时写入隐藏条目 id（空集合视为展开，不落折叠
   * 标记）；展开清空隐藏集合。`collapsed` 与 `hidden_entries` 同置同清。
   */
  async setCollapsed(
    id: string,
    collapsed: boolean,
    hidden: readonly string[] = [],
  ): Promise<SidebarLayout> {
    await this.#sectionOrThrow(id);
    const ids = collapsed ? normalizeHiddenIds(hidden) : [];
    await this.db
      .prepare(
        'update sidebar_sections set collapsed = ?, hidden_entries = ?, updated_at = ? where id = ?',
      )
      .run(
        ids.length > 0 ? 1 : 0,
        ids.length > 0 ? JSON.stringify(ids) : null,
        this.clock.now(),
        id,
      );
    return await this.layout();
  }

  /** 用户把会话移进分组（null = 未指定）；目标折叠时展开，方便看见移动结果。 */
  async assign(conversationId: string, sectionId: string | null): Promise<SidebarLayout> {
    await this.#conversationOrThrow(conversationId);
    const target = sectionId ?? SIDEBAR_UNASSIGNED_ID;
    if ((await this.#sectionRow(target)) === null)
      throw new AppError('INVALID_INPUT', '目标分组不存在');
    await this.db.transaction(async (tx) => {
      await this.#assign(conversationId, target, tx);
      await tx
        .prepare(
          'update sidebar_sections set collapsed = 0, hidden_entries = null where id = ? and (collapsed = 1 or hidden_entries is not null)',
        )
        .run(target);
    });
    return await this.layout();
  }

  /**
   * 后台清理：把会话移回「未指定」，不展开它（不是用户的移动操作，
   * 例如管家被移入过分组后自动纠正）。
   */
  async unassign(conversationId: string): Promise<SidebarLayout> {
    await this.#conversationOrThrow(conversationId);
    await this.db.transaction(async (tx) => {
      await this.#assign(conversationId, SIDEBAR_UNASSIGNED_ID, tx);
    });
    return await this.layout();
  }

  async setPinned(conversationId: string, pinned: boolean): Promise<SidebarLayout> {
    await this.#conversationOrThrow(conversationId);
    const existing = await this.#prefRow(conversationId);
    if (existing === null) {
      if (!pinned) return await this.layout();
      const now = this.clock.now();
      await this.db
        .prepare(
          'insert into conversation_sidebar (conversation_id, section_id, pinned, created_at, updated_at) values (?, ?, 1, ?, ?)',
        )
        .run(conversationId, SIDEBAR_UNASSIGNED_ID, now, now);
      return await this.layout();
    }
    if (!pinned && existing.section_id === SIDEBAR_UNASSIGNED_ID) {
      // 只为了置顶才存在的行：取消置顶后连行一起删掉。
      await this.db
        .prepare('delete from conversation_sidebar where conversation_id = ?')
        .run(conversationId);
      return await this.layout();
    }
    await this.db
      .prepare(
        'update conversation_sidebar set pinned = ?, updated_at = ? where conversation_id = ?',
      )
      .run(pinned ? 1 : 0, this.clock.now(), conversationId);
    return await this.layout();
  }

  /**
   * 旧版渲染层 localStorage 分组的一次性导入。只在库里还没有任何分组状态时生效
   * （否则 `imported: false` 并返回现状）。坏条目丢弃：未知 / 重复的分组 id、
   * 指向已不存在会话或分组的归属、不存在的折叠标记；顺序缺「未指定」时补到末尾。
   */
  async importLayout(layout: SidebarLayout): Promise<{ layout: SidebarLayout; imported: boolean }> {
    if (!(await this.#isEmpty())) return { layout: await this.layout(), imported: false };

    const sections: SidebarSection[] = [];
    const known = new Set<string>();
    for (const entry of layout.sections) {
      const id = entry.id;
      const name = cleanName(entry.name);
      if (id === SIDEBAR_UNASSIGNED_ID || name.length === 0) continue;
      if (!SECTION_ID_PATTERN.test(id) || known.has(id)) continue;
      if ((await this.#sectionRow(id)) !== null) continue;
      known.add(id);
      sections.push({ id, name });
    }
    const order: string[] = [];
    for (const id of layout.order) {
      if (id === SIDEBAR_UNASSIGNED_ID) {
        if (!order.includes(id)) order.push(id);
        continue;
      }
      if (known.has(id) && !order.includes(id)) order.push(id);
    }
    for (const section of sections) {
      if (!order.includes(section.id)) order.push(section.id);
    }
    if (!order.includes(SIDEBAR_UNASSIGNED_ID)) order.push(SIDEBAR_UNASSIGNED_ID);

    const collapsed = new Set<string>();
    const hiddenEntries = new Map<string, string[]>();
    // 折叠事实来源统一为 hiddenEntries（collapsed 由隐藏集合非空推出，与渲染层
    // normalizeSidebarSections 同口径）：旧版整组折叠只有 collapsed=true、没有隐藏
    // 集合，无法映射，按展开导入。
    for (const [id, value] of Object.entries(layout.hiddenEntries ?? {})) {
      if (!order.includes(id)) continue;
      if (id === SIDEBAR_UNASSIGNED_ID && sections.length === 0) continue;
      const hidden = normalizeHiddenIds(Array.isArray(value) ? value : []);
      if (hidden.length === 0) continue;
      hiddenEntries.set(id, hidden);
      collapsed.add(id);
    }

    const now = this.clock.now();
    await this.db.transaction(async (tx) => {
      const insert = tx.prepare(
        'insert into sidebar_sections (id, name, position, collapsed, hidden_entries, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const [index, id] of order.entries()) {
        const position = POSITION_OPTS.step * (index + 1);
        const hiddenJson = JSON.stringify(hiddenEntries.get(id) ?? []);
        const hiddenParam = hiddenEntries.has(id) ? hiddenJson : null;
        if (id === SIDEBAR_UNASSIGNED_ID) {
          await tx
            .prepare(
              'update sidebar_sections set position = ?, collapsed = ?, hidden_entries = ?, updated_at = ? where id = ?',
            )
            .run(position, collapsed.has(id) ? 1 : 0, hiddenParam, now, id);
          continue;
        }
        const section = sections.find((entry) => entry.id === id);
        if (section === undefined) continue;
        await insert.run(
          id,
          section.name,
          position,
          collapsed.has(id) ? 1 : 0,
          hiddenParam,
          now,
          now,
        );
      }

      const upsert = tx.prepare(
        `insert into conversation_sidebar (conversation_id, section_id, pinned, created_at, updated_at)
         values (?, ?, ?, ?, ?)
         on conflict(conversation_id) do update set
           section_id = excluded.section_id,
           pinned = excluded.pinned,
           updated_at = excluded.updated_at`,
      );
      const existingConversation = tx.prepare('select 1 as ok from conversations where id = ?');
      const conversationIds = new Set([
        ...Object.keys(layout.assignments),
        ...Object.keys(layout.pinned),
      ]);
      for (const conversationId of conversationIds) {
        if ((await existingConversation.get(conversationId)) === undefined) continue;
        const assigned = layout.assignments[conversationId];
        const sectionId =
          assigned !== undefined && order.includes(assigned) ? assigned : SIDEBAR_UNASSIGNED_ID;
        const pinned = layout.pinned[conversationId] === true;
        if (sectionId === SIDEBAR_UNASSIGNED_ID && !pinned) continue;
        await upsert.run(conversationId, sectionId, pinned ? 1 : 0, now, now);
      }
    });

    return { layout: await this.layout(), imported: true };
  }

  async #sections(db: Database = this.db): Promise<SidebarSectionRow[]> {
    return (await db
      .prepare('select * from sidebar_sections order by position asc, id asc')
      .all()) as SidebarSectionRow[];
  }

  async #sectionRow(id: string): Promise<SidebarSectionRow | null> {
    const row = (await this.db.prepare('select * from sidebar_sections where id = ?').get(id)) as
      SidebarSectionRow | undefined;
    return row ?? null;
  }

  async #sectionOrThrow(id: string): Promise<void> {
    if ((await this.#sectionRow(id)) === null) throw new AppError('NOT_FOUND', '分组不存在');
  }

  async #namedSectionOrThrow(id: string): Promise<void> {
    if (id === SIDEBAR_UNASSIGNED_ID)
      throw new AppError('INVALID_INPUT', '「未指定」不能重命名或删除');
    await this.#sectionOrThrow(id);
  }

  async #prefRow(
    conversationId: string,
    db: Database = this.db,
  ): Promise<ConversationSidebarRow | null> {
    const row = (await db
      .prepare('select * from conversation_sidebar where conversation_id = ?')
      .get(conversationId)) as ConversationSidebarRow | undefined;
    return row ?? null;
  }

  async #conversationOrThrow(conversationId: string): Promise<void> {
    const row = await this.db
      .prepare('select 1 as ok from conversations where id = ?')
      .get(conversationId);
    if (row === undefined) throw new AppError('NOT_FOUND', '会话不存在');
  }

  /**
   * 把会话放进 target 分组。没有行时只在目标不是「未指定」才落行；
   * 目标为「未指定」且没有置顶时删行（缺行即未指定）。
   */
  async #assign(conversationId: string, target: string, db: Database = this.db): Promise<void> {
    const existing = await this.#prefRow(conversationId, db);
    const now = this.clock.now();
    // 负责人的私聊被移出所在分组 → 清该组负责人（不跟着跳组）；其他会话移动不影响。
    const oldSection = existing?.section_id ?? SIDEBAR_UNASSIGNED_ID;
    if (oldSection !== target) {
      // 移出源分组：从源分组的隐藏集合移除该会话（旧 id 不残留，折叠判定与渲染交集一致）。
      await this.#removeHiddenEntry(db, oldSection, conversationId, now);
      const conv = (await db
        .prepare(
          'select type, direct_bot_id, read_only, owner_principal_id from conversations where id = ?',
        )
        .get(conversationId)) as SidebarConversationRow | undefined;
      if (
        conv !== undefined &&
        conv.type === 'direct' &&
        conv.read_only === 0 &&
        conv.owner_principal_id === null &&
        conv.direct_bot_id !== null
      ) {
        await db
          .prepare(
            'update sidebar_sections set leader_bot_id = null, updated_at = ? where id = ? and leader_bot_id = ?',
          )
          .run(now, oldSection, conv.direct_bot_id);
      }
    }
    if (existing === null) {
      if (target === SIDEBAR_UNASSIGNED_ID) return;
      await db
        .prepare(
          'insert into conversation_sidebar (conversation_id, section_id, pinned, created_at, updated_at) values (?, ?, 0, ?, ?)',
        )
        .run(conversationId, target, now, now);
      return;
    }
    if (target === SIDEBAR_UNASSIGNED_ID && existing.pinned === 0) {
      await db
        .prepare('delete from conversation_sidebar where conversation_id = ?')
        .run(conversationId);
      return;
    }
    await db
      .prepare(
        'update conversation_sidebar set section_id = ?, updated_at = ? where conversation_id = ?',
      )
      .run(target, now, conversationId);
  }

  /**
   * 从某分组的隐藏集合移除一个条目（会话被移出源分组时用）：集合空了同时清掉折叠
   * 标记（collapsed 与 hidden_entries 同置同清）。
   */
  async #removeHiddenEntry(
    db: Database,
    sectionId: string,
    entryId: string,
    now: number,
  ): Promise<void> {
    const row = (await db
      .prepare('select collapsed, hidden_entries from sidebar_sections where id = ?')
      .get(sectionId)) as { collapsed: 0 | 1; hidden_entries?: string | null } | undefined;
    if (row === undefined) return;
    const hidden = parseHiddenEntries(row.hidden_entries);
    if (!hidden.includes(entryId)) return;
    const remaining = hidden.filter((id) => id !== entryId);
    if (remaining.length === 0) {
      await db
        .prepare(
          'update sidebar_sections set collapsed = 0, hidden_entries = null, updated_at = ? where id = ?',
        )
        .run(now, sectionId);
      return;
    }
    await db
      .prepare('update sidebar_sections set hidden_entries = ?, updated_at = ? where id = ?')
      .run(JSON.stringify(remaining), now, sectionId);
  }

  /**
   * 把一行挪到 beforeId 之前（null = 末尾）。顺序键不够用时整表重排；
   * 落点和现在一致时不写库。
   */
  async #place(id: string, beforeId: string | null, db: Database = this.db): Promise<void> {
    const rows = await this.#sections(db);
    const placed = placeItem(
      rows.map((row) => ({ id: row.id, position: row.position })),
      id,
      beforeId,
      POSITION_OPTS,
    );
    if (!placed.changed) return;
    const now = this.clock.now();
    const statement = db.prepare(
      'update sidebar_sections set position = ?, updated_at = ? where id = ?',
    );
    for (const item of placed.items) {
      if (!placed.renumbered && item.id !== id) continue;
      await statement.run(item.position, now, item.id);
    }
  }

  async #isEmpty(): Promise<boolean> {
    const custom = (await this.db
      .prepare('select count(*) as n from sidebar_sections where id != ?')
      .get(SIDEBAR_UNASSIGNED_ID)) as { n: number };
    if (custom.n > 0) return false;
    const prefs = (await this.db
      .prepare('select count(*) as n from conversation_sidebar')
      .get()) as {
      n: number;
    };
    if (prefs.n > 0) return false;
    const collapsed = (await this.db
      .prepare('select count(*) as n from sidebar_sections where collapsed = 1')
      .get()) as { n: number };
    return collapsed.n === 0;
  }
}
