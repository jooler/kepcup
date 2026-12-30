import { AppError, newId, type Conversation, type ConversationType } from '@kepcup/shared';
import { isUniqueViolation } from '../data/sql-errors.js';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';
import { sqlMax } from './dialect.js';

interface ConversationRow {
  id: string;
  type: ConversationType;
  title: string | null;
  goal: string | null;
  direct_bot_id: string | null;
  lead_bot_id: string | null;
  workdir_id: string | null;
  read_only: 0 | 1;
  archived_at: number | null;
  summary: string | null;
  summary_upto_seq: number;
  last_seq: number;
  last_read_seq: number;
  last_message_at: number | null;
  created_at: number;
  parent_project_id: string | null;
  card_todo_id: string | null;
  from_bot_id: string | null;
  to_bot_id: string | null;
  owner_principal_id: string | null;
  pair_key: string | null;
}

/** In-conversation participant role of a human principal (fixed vocabulary). */
export type ConversationPrincipalRole = 'member' | 'lead';

/** One active (not yet left) principal roster row of a conversation. */
export interface ConversationPrincipal {
  conversationId: string;
  principalId: string;
  role: ConversationPrincipalRole;
  joinedAt: number;
}

/**
 * One `conversation_principals` row INCLUDING left ones (T9 read seam, 62.03
 * D137 / 62.09 §2): the host splits usage by the principals enrolled at the
 * row's consumption time (`joined_at <= t < coalesce(left_at, ∞)`), so the
 * history (left_at non-null) must stay readable — the active-only
 * {@link ConversationsService.principals} is not enough. Core never interprets
 * the window; it only keeps the rows.
 */
export interface ConversationPrincipalRecord extends ConversationPrincipal {
  /** Epoch ms the principal left, or null while still enrolled. */
  leftAt: number | null;
}

interface PrincipalRow {
  conversation_id: string;
  principal_id: string;
  role: ConversationPrincipalRole;
  joined_at: number;
}

export function conversationRowToConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    ...(row.goal !== null ? { goal: row.goal } : {}),
    directBotId: row.direct_bot_id,
    leadBotId: row.lead_bot_id,
    parentProjectId: row.parent_project_id,
    cardTodoId: row.card_todo_id,
    fromBotId: row.from_bot_id,
    toBotId: row.to_bot_id,
    workdirId: row.workdir_id,
    readOnly: row.read_only === 1,
    archivedAt: row.archived_at ?? null,
    summary: row.summary,
    summaryUptoSeq: row.summary_upto_seq,
    lastSeq: row.last_seq,
    lastReadSeq: row.last_read_seq,
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at,
    // 62.11 C3: owner of a `direct` conversation (null / absent on single-user
    // installs and on dm / project rows). Omitted when null so dormant
    // conversation payloads stay byte-identical.
    ...(row.owner_principal_id !== null ? { ownerPrincipalId: row.owner_principal_id } : {}),
    // D157: deterministic pair key of a persistent `bot_direct` conversation.
    ...(row.pair_key !== null && row.pair_key !== undefined ? { pairKey: row.pair_key } : {}),
  };
}

/**
 * D157: deterministic key of a persistent Bot↔Bot pair conversation. The bot
 * ids are stored in lexicographic order (direction lives on each message's
 * `senderBotId`), and the owner principal buckets principals in team installs
 * (`owner:` + empty string on single-user installs).
 */
export function pairConversationKey(
  botA: string,
  botB: string,
  ownerPrincipalId: string | null = null,
  remoteScope: string | null = null,
): string {
  const [a, b] = botA.localeCompare(botB) <= 0 ? [botA, botB] : [botB, botA];
  const scope = remoteScope !== null && remoteScope.length > 0 ? `|remote:${remoteScope}` : '';
  return `owner:${ownerPrincipalId ?? ''}|${a}:${b}${scope}`;
}

export interface EnsureCardConversationInput {
  projectId: string;
  todoId: string;
  botId: string;
  title: string;
}

export interface EnsureCardConversationResult {
  conversation: Conversation;
  /** True when this call inserted the row. */
  created: boolean;
  /** Rows whose read-only bit or title changed, including a newly inserted row. */
  updated: Conversation[];
}

/** One of `todoId` / `botId` / `projectId` narrows the card-conversation query. */
export interface CardConversationFilter {
  todoId?: string;
  botId?: string;
  projectId?: string;
}

export interface ConversationsHooks {
  /**
   * Fired after a card-conversation write commits. A write that joined a
   * caller's transaction (it was given a transaction handle) fires nothing:
   * that caller publishes the rows it got back with
   * {@linkcode ConversationsService.publishUpdated} once its transaction has
   * committed.
   */
  onUpdated?: ((conversation: Conversation) => void) | undefined;
}

/**
 * SQL predicate for team-scoped bot conversation reads (alias default `c`):
 * bot membership AND principal accessibility (mirrors `accessibleBy` +
 * `accessibleByForBotRead`; see `listReadableForBot`). Returns `?` placeholders
 * + params in order.
 */
export function principalScopedBotConversationWhere(
  botId: string,
  principalId: string,
  alias = 'c',
): { sql: string; params: string[] } {
  const a = alias;
  // 与 TS 侧 listForBot + accessibleByForBotRead 同口径：
  // - 参与关系：direct 只认 direct_bot_id；其它类型看 conversation_members；
  // - 可访问性：direct owner / dm·project 在册 / card 所属项目在册 / bot_direct：
  //   本地（非 `|remote:`）配对会话只按「本 Bot 参与」放行（团队多成员部署下
  //   项目组发起的纯 message_bot 配对会话 owner 为空且没有委派行，否则参与
  //   Bot 读不到自己的对话）；隐藏远端配对仍按 pair_key 远程后缀 / owner /
  //   委派来源判定；
  // - pair_key 后缀用双方言可移植的 length + substr 写法（SQLite 的负起点 substr
  //   在 PostgreSQL 语义不同，不能用）。
  const sql = `(
    (
      (${a}.type = 'direct' and ${a}.direct_bot_id = ?)
      or (
        ${a}.type <> 'direct'
        and exists (
          select 1 from conversation_members m
           where m.conversation_id = ${a}.id and m.bot_id = ?
        )
      )
    )
    and (
      (${a}.type = 'direct' and ${a}.owner_principal_id = ?)
      or (
        ${a}.type in ('dm', 'project')
        and exists (
          select 1 from conversation_principals p
           where p.conversation_id = ${a}.id
             and p.principal_id = ?
             and p.left_at is null
        )
      )
      or (
        ${a}.type = 'card'
        and ${a}.parent_project_id is not null
        and exists (
          select 1 from conversation_principals p
           where p.conversation_id = ${a}.parent_project_id
             and p.principal_id = ?
             and p.left_at is null
        )
      )
      or (
        ${a}.type = 'bot_direct'
        and (
          (
            (
              ${a}.pair_key is null
              or ${a}.pair_key not like '%|remote:%'
            )
            and ${a}.owner_principal_id is null
          )
          or (
            ${a}.pair_key is not null
            and length(${a}.pair_key) >= length(?)
            and substr(${a}.pair_key, length(${a}.pair_key) - length(?) + 1) = ?
          )
          or (${a}.owner_principal_id is not null and ${a}.owner_principal_id = ?)
          or (
            ${a}.owner_principal_id is null
            and (
              exists (
                select 1 from delegations d
                join conversations s on s.id = d.from_conversation_id
                 where d.exchange_conversation_id = ${a}.id
                   and d.remote_direction is null
                   and (
                     (s.type = 'direct' and s.owner_principal_id = ?)
                     or (
                       s.type = 'project'
                       and exists (
                         select 1 from conversation_principals sp
                          where sp.conversation_id = s.id
                            and sp.principal_id = ?
                            and sp.left_at is null
                       )
                     )
                   )
              )
              or exists (
                select 1 from delegations d
                 where d.exchange_conversation_id = ${a}.id
                   and d.remote_principal_id = ?
              )
            )
          )
        )
      )
    )
  )`;
  const remoteLocalSuffix = `|remote:local:${principalId}`;
  const params = [
    botId,
    botId,
    principalId,
    principalId,
    principalId,
    remoteLocalSuffix,
    remoteLocalSuffix,
    remoteLocalSuffix,
    principalId,
    principalId,
    principalId,
    principalId,
  ];
  return { sql, params };
}

export class ConversationsService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly hooks?: ConversationsHooks,
  ) {}

  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async get(id: string, db: Database = this.db): Promise<Conversation | null> {
    const row = (await db.prepare('select * from conversations where id = ?').get(id)) as
      ConversationRow | undefined;
    return row ? ((await this.#hydrate([row], db))[0] ?? null) : null;
  }

  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async getOrThrow(id: string, db: Database = this.db): Promise<Conversation> {
    const conv = await this.get(id, db);
    if (!conv) throw new AppError('NOT_FOUND', `Conversation ${id} does not exist`);
    return conv;
  }

  /**
   * Every conversation, archived ones included. Used where the whole roster
   * matters (mention labels, mounted workdirs) — the chat list uses
   * {@link listVisible} instead.
   */
  async list(db: Database = this.db): Promise<Conversation[]> {
    const rows = (await db
      .prepare(
        // D113: `bot_direct` (per-delegation exchange conversations) stays off
        // the roster, same as `card` — the pill detail view reads it by id.
        // 跨实例委派的隐藏 `remote_delegation` 会话同样不上名册。
        "select * from conversations where type not in ('card', 'bot_direct', 'remote_delegation') order by coalesce(last_message_at, created_at) desc",
      )
      .all()) as ConversationRow[];
    return await this.#hydrate(rows, db);
  }

  /**
   * Conversations of the chat list: archived ones (removed from the list but
   * kept in the address book) are excluded.
   */
  async listVisible(db: Database = this.db): Promise<Conversation[]> {
    const rows = (await db
      .prepare(
        "select * from conversations where archived_at is null and type not in ('card', 'bot_direct', 'remote_delegation') order by coalesce(last_message_at, created_at) desc",
      )
      .all()) as ConversationRow[];
    return await this.#hydrate(rows, db);
  }

  /**
   * Conversations a human principal may see (62.11 C3): those they own (their
   * `direct` chats) plus those they are an active participant of (`dm` /
   * `project` rosters). Card and exchange conversations resolve through their
   * parent (see {@link accessibleBy}) and stay off the roster, like
   * {@link list}. `visibleOnly` applies the {@link listVisible} filter
   * (archived rows dropped); omitted / false = the {@link list} roster.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async listForPrincipal(
    principalId: string,
    opts?: { visibleOnly?: boolean } | undefined,
    db: Database = this.db,
  ): Promise<Conversation[]> {
    const visibleOnly = opts?.visibleOnly === true;
    const rows = (await db
      .prepare(
        `select * from conversations c
          where c.type not in ('card', 'bot_direct', 'remote_delegation')
            ${visibleOnly ? 'and c.archived_at is null' : ''}
            and (
              (c.type = 'direct' and c.owner_principal_id = ?)
              or exists (
                select 1 from conversation_principals p
                 where p.conversation_id = c.id and p.principal_id = ? and p.left_at is null
              )
            )
          order by coalesce(c.last_message_at, c.created_at) desc`,
      )
      .all(principalId, principalId)) as ConversationRow[];
    return await this.#hydrate(rows, db);
  }

  /**
   * Whether the principal may touch this conversation (62.04 §2 会话资格,
   * core-side seam): direct = its owner; dm / project = active roster member;
   * card / bot_direct resolve through their parent project / the delegation's
   * source chat. Missing conversation = false (never leak existence).
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async accessibleBy(
    conversationId: string,
    principalId: string,
    db: Database = this.db,
  ): Promise<boolean> {
    const conversation = await this.get(conversationId, db);
    if (conversation === null) return false;
    switch (conversation.type) {
      case 'direct':
        return conversation.ownerPrincipalId === principalId;
      case 'dm':
      case 'project':
        return this.hasPrincipal(conversationId, principalId, db);
      case 'card': {
        const parent = conversation.parentProjectId;
        return parent !== null && (await this.hasPrincipal(parent, principalId, db));
      }
      case 'bot_direct': {
        // D157: a persistent pair conversation is owner-bucketed (pair_key
        // carries the owner principal and the row keeps it in
        // owner_principal_id): the owner may touch it. Legacy single-turn
        // exchange rows have no owner recorded — resolve through ALL
        // delegations that pointed at the conversation (multiple delegations
        // now share one pair conversation, so no `limit 1`): a direct source
        // chat by owner, a project chat by roster.
        const owner = conversation.ownerPrincipalId ?? null;
        if (owner !== null) {
          return owner === principalId;
        }
        // 只认本地委派：入站远程委派的 from_conversation_id 是调用方提供的远端 id，
        // 若拿它去查本地会话会把成员自己的直聊当成来源、把隐藏配对会话放给它读。
        const rows = (await db
          .prepare(
            'select from_conversation_id as id from delegations where exchange_conversation_id = ? and remote_direction is null',
          )
          .all(conversationId)) as Array<{ id: string }>;
        for (const row of rows) {
          const source = await this.get(row.id, db);
          if (source === null) continue;
          if (source.type === 'direct' && source.ownerPrincipalId === principalId) return true;
          if (source.type === 'project' && (await this.hasPrincipal(source.id, principalId, db))) {
            return true;
          }
        }
        return false;
      }
      case 'remote_delegation':
        // 跨实例委派的隐藏会话只供系统内部执行，不对真人主体开放。
        return false;
    }
  }

  /**
   * Archives a conversation (removed from the chat list, data kept) or brings
   * it back. Archiving is a soft delete: messages, runs, attachments,
   * workspaces and the project wiki stay on disk; the address book keeps the
   * entry so it can be restored.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async setArchived(
    conversationId: string,
    archived: boolean,
    db: Database = this.db,
  ): Promise<Conversation> {
    const conversation = await this.getOrThrow(conversationId, db);
    if (archived) {
      if (conversation.archivedAt !== null && conversation.archivedAt !== undefined) {
        return conversation;
      }
      await db
        .prepare('update conversations set archived_at = ? where id = ?')
        .run(this.clock.now(), conversationId);
    } else {
      if (conversation.archivedAt === null || conversation.archivedAt === undefined) {
        return conversation;
      }
      await db
        .prepare('update conversations set archived_at = null where id = ?')
        .run(conversationId);
    }
    return await this.getOrThrow(conversationId, db);
  }

  /**
   * Opens the single conversation with a bot, creating it (plus the member
   * row) when missing. Read-only past conversations are never reopened — a
   * deleted bot's chat stays closed and a new bot instance gets a new id.
   * An archived chat (removed from the chat list) is returned as-is: the
   * domain never resurrects it. Restoring is a user action and lives in the
   * RPC layer (`conversations.openDirect` / `conversations.unarchive`), so
   * background deliveries (mail, workbench) don't pull it back into the list.
   *
   * `opts.ownerPrincipalId` (62.11 C3) scopes the chat per human principal —
   * one conversation per (bot, owner), matching the unique index
   * `conversations_one_direct_per_bot`. Omitted / null = the single-user chat
   * (owner NULL, exactly the pre-team-server rows and lookup).
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async openDirect(
    botId: string,
    opts?: { ownerPrincipalId?: string | null } | undefined,
    db: Database = this.db,
  ): Promise<{ conversation: Conversation; created: boolean }> {
    const ownerPrincipalId = opts?.ownerPrincipalId ?? null;
    // SQLite keeps the historical `ifnull` text; PostgreSQL has no `ifnull`, so
    // both spell the same null-safe lookup with their own function.
    const ownerKey =
      db.dialect === 'postgres'
        ? "coalesce(owner_principal_id, '')"
        : "ifnull(owner_principal_id, '')";
    const existing = (await db
      .prepare(
        "select * from conversations where type = 'direct' and direct_bot_id = ? and read_only = 0 " +
          `and ${ownerKey} = ?`,
      )
      .get(botId, ownerPrincipalId ?? '')) as ConversationRow | undefined;
    if (existing) {
      return { conversation: (await this.#hydrate([existing], db))[0]!, created: false };
    }

    const id = newId('conv');
    const now = this.clock.now();
    await db.transaction(
      async (tx) => {
        await tx
          .prepare(
            'insert into conversations (id, type, direct_bot_id, owner_principal_id, created_at) values (?, ?, ?, ?, ?)',
          )
          .run(id, 'direct', botId, ownerPrincipalId, now);
        await tx
          .prepare(
            'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, ?)',
          )
          .run(id, botId, now);
      },
      { mode: 'immediate' },
    );
    return { conversation: await this.getOrThrow(id, db), created: true };
  }

  /**
   * Opens (or reuses) a human-to-human `dm` conversation (62.11 C3 / 62.04 §2):
   * no bot, no lead, no dispatch — participants live in
   * `conversation_principals`. A single id opens the principal's self
   * conversation. Idempotent on the unordered id pair: the lookup compares the
   * full active roster, so a left participant rejoining matches a fresh
   * conversation, never a stale one. Every participant joins as
   * `role = 'member'` (`'lead'` is reserved for project leads).
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async openDm(
    principalIds: string[],
    db: Database = this.db,
  ): Promise<{ conversation: Conversation; created: boolean }> {
    const ids = [
      ...new Set(principalIds.map((id) => id.trim()).filter((id) => id.length > 0)),
    ].sort();
    if (ids.length === 0) {
      throw new AppError('INVALID_INPUT', 'dm conversation requires at least one principal');
    }
    const placeholders = ids.map(() => '?').join(', ');
    const candidates = (await db
      .prepare(
        `select conversation_id as id from conversation_principals
          where left_at is null and principal_id in (${placeholders})
          group by conversation_id
          having count(distinct principal_id) = ?`,
      )
      .all(...ids, ids.length)) as Array<{ id: string }>;
    for (const candidate of candidates) {
      const roster = await this.#activePrincipalIds(candidate.id, db);
      if (roster.length !== ids.length) continue;
      if (!ids.every((id) => roster.includes(id))) continue;
      const conversation = await this.get(candidate.id, db);
      if (conversation !== null && conversation.type === 'dm') {
        return { conversation, created: false };
      }
    }

    const id = newId('conv');
    const now = this.clock.now();
    await db.transaction(
      async (tx) => {
        // dm rows carry neither a bot nor a lead (every 0077 CHECK holds with
        // those columns NULL).
        await tx
          .prepare("insert into conversations (id, type, created_at) values (?, 'dm', ?)")
          .run(id, now);
        for (const principalId of ids) {
          await tx
            .prepare(
              "insert into conversation_principals (conversation_id, principal_id, role, joined_at) values (?, ?, 'member', ?)",
            )
            .run(id, principalId, now);
        }
      },
      { mode: 'immediate' },
    );
    return { conversation: await this.getOrThrow(id, db), created: true };
  }

  /** Active (not left) principals of a conversation, in join order. */
  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async principals(
    conversationId: string,
    db: Database = this.db,
  ): Promise<ConversationPrincipal[]> {
    const rows = (await db
      .prepare(
        'select conversation_id, principal_id, role, joined_at from conversation_principals where conversation_id = ? and left_at is null order by joined_at, principal_id',
      )
      .all(conversationId)) as PrincipalRow[];
    return rows.map((row) => ({
      conversationId: row.conversation_id,
      principalId: row.principal_id,
      role: row.role,
      joinedAt: row.joined_at,
    }));
  }

  /**
   * T9（62.03 D137）只读历史行：`conversation_principals` 全部行（含 left_at
   * 非空的离开行），按 joined_at 排序。宿主按「消耗时点在册名单」分摊用量
   * （`joined_at <= t < coalesce(left_at, ∞)`）；纯 SELECT，无行为变化——
   * 不调用 = 与从前完全一致。
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async principalHistory(
    conversationId: string,
    db: Database = this.db,
  ): Promise<ConversationPrincipalRecord[]> {
    interface HistoryRow extends PrincipalRow {
      left_at: number | null;
    }
    const rows = (await db
      .prepare(
        'select conversation_id, principal_id, role, joined_at, left_at from conversation_principals where conversation_id = ? order by joined_at, principal_id',
      )
      .all(conversationId)) as HistoryRow[];
    return rows.map((row) => ({
      conversationId: row.conversation_id,
      principalId: row.principal_id,
      role: row.role,
      joinedAt: row.joined_at,
      leftAt: row.left_at,
    }));
  }

  /** Whether the principal is an active participant (left rows excluded). */
  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async hasPrincipal(
    conversationId: string,
    principalId: string,
    db: Database = this.db,
  ): Promise<boolean> {
    const row = (await db
      .prepare(
        'select 1 as hit from conversation_principals where conversation_id = ? and principal_id = ? and left_at is null limit 1',
      )
      .get(conversationId, principalId)) as { hit: number } | undefined;
    return row !== undefined;
  }

  /**
   * D157: opens (or reuses) the persistent `bot_direct` conversation of one
   * Bot pair under `ownerPrincipalId`. Idempotent on the deterministic
   * `pair_key` (unique partial index `conversations_one_pair_per_bots`
   * backstops concurrent callers; the loser re-reads the winner's row).
   * `from_bot_id` / `to_bot_id` are stored in lexicographic order; members are
   * both bots. Workdir bindings are NOT copied — a delegated turn resolves its
   * workdir dynamically from the executing bot's direct chat (resolveCwd /
   * WorkdirService).
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async openPair(
    fromBotId: string,
    toBotId: string,
    ownerPrincipalId: string | null = null,
    db: Database = this.db,
    remoteScope: string | null = null,
  ): Promise<Conversation> {
    const pairKey = pairConversationKey(fromBotId, toBotId, ownerPrincipalId, remoteScope);
    const existing = await this.#findPairByKey(pairKey, db);
    if (existing !== null) return existing;
    let memberFrom = fromBotId;
    let memberTo = toBotId;
    let members = [...new Set([fromBotId, toBotId])];
    if (remoteScope !== null) {
      // 跨实例配对会话的远端 Bot id（fromBotId）来自调用方，可能与本地 Bot 撞名：
      // 只登记本机执行方（toBotId）作为会话成员与成员列，绝不把远端 id 当本地 Bot
      // 写进 conversations / conversation_members（两者均有 bots FK，撞名时会误把
      // 无关本地 Bot 挂进隐藏会话）。真实 pair key 已在 pair_key（含 remoteScope）。
      const exists = await db
        .prepare('select 1 as hit from bots where id = ? limit 1')
        .get(toBotId);
      members = exists !== undefined ? [toBotId] : [];
      memberFrom = toBotId;
      memberTo = toBotId;
    }
    const [a, b] =
      memberFrom.localeCompare(memberTo) <= 0 ? [memberFrom, memberTo] : [memberTo, memberFrom];
    const id = newId('conv');
    const now = this.clock.now();
    try {
      await db.transaction(
        async (tx) => {
          await tx
            .prepare(
              'insert into conversations (id, type, from_bot_id, to_bot_id, owner_principal_id, pair_key, created_at) values (?, ?, ?, ?, ?, ?, ?)',
            )
            .run(id, 'bot_direct', a, b, ownerPrincipalId, pairKey, now);
          for (const botId of members) {
            await tx
              .prepare(
                'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, ?)',
              )
              .run(id, botId, now);
          }
        },
        { mode: 'immediate' },
      );
    } catch (error) {
      // A concurrent caller created the same pair first: reuse its row.
      if (!isUniqueViolation(error, db.dialect)) throw error;
      const winner = await this.#findPairByKey(pairKey, db);
      if (winner !== null) return winner;
      throw error;
    }
    return await this.getOrThrow(id, db);
  }

  /**
   * D157: persistent Bot↔Bot pair conversations (`pair_key IS NOT NULL`), newest
   * activity first. Owner-scoped and fail-closed: with a principal only their
   * own pairs; without one (single-user desktop) only owner-null rows — a team
   * deployment that somehow loses its caller sees nothing rather than leaking
   * other members' pairs.
   */
  async listPairs(
    principalId: string | null = null,
    db: Database = this.db,
  ): Promise<Conversation[]> {
    const rows = (await db
      .prepare(
        "select * from conversations where type = 'bot_direct' and pair_key is not null and pair_key not like '%|remote:%' and " +
          (principalId === null ? 'owner_principal_id is null' : 'owner_principal_id = ?') +
          ' order by coalesce(last_message_at, created_at) desc, created_at desc, id asc',
      )
      .all(...(principalId === null ? [] : [principalId]))) as ConversationRow[];
    return await this.#hydrate(rows, db);
  }

  /** D157: looks up a persistent pair conversation by pair key (or bots + owner). */
  async findPair(
    fromBotId: string,
    toBotId: string,
    ownerPrincipalId: string | null = null,
    db: Database = this.db,
    remoteScope: string | null = null,
  ): Promise<Conversation | null> {
    return await this.#findPairByKey(
      pairConversationKey(fromBotId, toBotId, ownerPrincipalId, remoteScope),
      db,
    );
  }

  async #findPairByKey(pairKey: string, db: Database): Promise<Conversation | null> {
    const row = (await db
      .prepare("select * from conversations where type = 'bot_direct' and pair_key = ? limit 1")
      .get(pairKey)) as ConversationRow | undefined;
    if (row === undefined) return null;
    return (await this.#hydrate([row], db))[0] ?? null;
  }

  /**
   * D113 compatibility alias (D157): opens or reuses the persistent pair
   * conversation of `fromBotId` / `toBotId` under the default (null) owner.
   * Callers that need the owner bucket use {@linkcode openPair}.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async openExchange(
    fromBotId: string,
    toBotId: string,
    db: Database = this.db,
  ): Promise<Conversation> {
    return await this.openPair(fromBotId, toBotId, null, db);
  }

  /**
   * Marks messages read up to `seq`. With `principalId` (62.11 C5) the write
   * goes only to the per-principal `conversation_reads` row (upsert max); the
   * conversation-wide `last_read_seq` stays untouched. Without one this is the
   * single-user path exactly as before (the old column).
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async markRead(
    conversationId: string,
    seq: number,
    principalId?: string | null | undefined,
    db: Database = this.db,
  ): Promise<void> {
    if (principalId != null && principalId.length > 0) {
      // PostgreSQL treats the unqualified `last_read_seq` in ON CONFLICT DO
      // UPDATE as ambiguous with `excluded.last_read_seq`; qualify the target
      // column there (SQLite keeps the shorter form).
      const currentReadSeq =
        db.dialect === 'postgres' ? 'conversation_reads.last_read_seq' : 'last_read_seq';
      await db
        .prepare(
          `insert into conversation_reads (conversation_id, principal_id, last_read_seq)
           values (?, ?, ?)
           on conflict(conversation_id, principal_id) do update set
             last_read_seq = ${sqlMax(db.dialect, currentReadSeq, 'excluded.last_read_seq')}`,
        )
        .run(conversationId, principalId, seq);
      return;
    }
    await db
      .prepare(
        `update conversations set last_read_seq = ${sqlMax(db.dialect, 'last_read_seq', '?')} where id = ?`,
      )
      .run(seq, conversationId);
  }

  /**
   * The principal's stored read position (62.11 C5, read by the binding layer's
   * conversation view). Missing row = 0 (never read anything).
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async lastReadSeqOf(
    conversationId: string,
    principalId: string,
    db: Database = this.db,
  ): Promise<number> {
    const row = (await db
      .prepare(
        'select last_read_seq as seq from conversation_reads where conversation_id = ? and principal_id = ?',
      )
      .get(conversationId, principalId)) as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async setReadOnly(
    conversationId: string,
    readOnly: boolean,
    db: Database = this.db,
  ): Promise<void> {
    await db
      .prepare('update conversations set read_only = ? where id = ?')
      .run(readOnly ? 1 : 0, conversationId);
  }

  /**
   * Binds or unbinds the conversation's workdir (P04; null clears).
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async setWorkdir(
    conversationId: string,
    workdirId: string | null,
    db: Database = this.db,
  ): Promise<void> {
    // 多工作目录（main 0094）：`workdir_id` 是主目录的兼容镜像，写入时同步
    // `conversation_workdirs`（非空 = 设为主目录；null = 清空全部绑定），
    // 直接调用旧路径的装配 / 测试与运行时的多目录绑定保持同一不变量。
    const apply = async (handle: Database): Promise<void> => {
      await handle
        .prepare('update conversations set workdir_id = ? where id = ?')
        .run(workdirId, conversationId);
      await handle
        .prepare('delete from conversation_workdirs where conversation_id = ? and is_primary = 1')
        .run(conversationId);
      if (workdirId === null) {
        await handle
          .prepare('delete from conversation_workdirs where conversation_id = ?')
          .run(conversationId);
        return;
      }
      const existing = (await handle
        .prepare(
          'select 1 as hit from conversation_workdirs where conversation_id = ? and workdir_id = ?',
        )
        .get(conversationId, workdirId)) as { hit: number } | undefined;
      if (existing !== undefined) {
        await handle
          .prepare(
            'update conversation_workdirs set is_primary = 1 where conversation_id = ? and workdir_id = ?',
          )
          .run(conversationId, workdirId);
      } else {
        await handle
          .prepare(
            'insert into conversation_workdirs (conversation_id, workdir_id, is_primary, created_at) values (?, ?, 1, ?)',
          )
          .run(conversationId, workdirId, this.clock.now());
      }
    };
    if (db === this.db) {
      await db.transaction(apply, { mode: 'immediate' });
    } else {
      await apply(db);
    }
  }

  /**
   * The open card conversation for this executor, or a new one. Another open
   * conversation of the same card becomes read-only first, so the unique
   * index `conversations_one_open_per_card` holds under concurrent callers.
   *
   * Joined a caller's transaction (through `db`): the retry on a conflict
   * rolls back to the savepoint, and nothing is published — the caller
   * publishes `updated` with {@linkcode ConversationsService.publishUpdated}
   * after commit.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async ensureCardConversation(
    input: EnsureCardConversationInput,
    db: Database = this.db,
  ): Promise<EnsureCardConversationResult> {
    try {
      return await this.#ensureCardConversation(input, db);
    } catch (error) {
      // Another writer won the insert on `conversations_one_open_per_card`
      // (the retry re-reads and turns the loser's row read-only). SQLite
      // reports the constraint text / code, PostgreSQL reports the index name
      // inside SQLSTATE 23505; `isUniqueViolation` accepts either evidence.
      if (!isUniqueViolation(error, db.dialect)) throw error;
      return await this.#ensureCardConversation(input, db);
    }
  }

  /** Current open card conversation of a todo, if any. */
  async openCardConversation(todoId: string, db: Database = this.db): Promise<Conversation | null> {
    const row = (await db
      .prepare(
        "select * from conversations where type = 'card' and card_todo_id = ? and read_only = 0",
      )
      .get(todoId)) as ConversationRow | undefined;
    return row ? conversationRowToConversation(row) : null;
  }

  /**
   * Card conversations of a todo, a bot, or a project. At least one filter
   * is required; an empty filter returns nothing.
   */
  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async cardConversations(
    filter: CardConversationFilter,
    db: Database = this.db,
  ): Promise<Conversation[]> {
    return await this.#cardConversations(filter, undefined, db);
  }

  /**
   * Read-only card conversations of a todo, a bot, or a project.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async readOnlyCardConversationsOf(
    filter: CardConversationFilter,
    db: Database = this.db,
  ): Promise<Conversation[]> {
    return await this.#cardConversations(filter, true, db);
  }

  /**
   * Writes the derived card title onto every conversation of that card.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async setCardTitle(
    todoId: string,
    title: string,
    db: Database = this.db,
  ): Promise<Conversation[]> {
    const changed = await db.transaction(async (tx) => {
      const rows = (await tx
        .prepare("select * from conversations where type = 'card' and card_todo_id = ?")
        .all(todoId)) as ConversationRow[];
      const updated: Conversation[] = [];
      for (const row of rows) {
        if (row.title === title) continue;
        await tx.prepare('update conversations set title = ? where id = ?').run(title, row.id);
        updated.push(await this.getOrThrow(row.id, tx));
      }
      return updated;
    });
    this.#publishUpdated(changed, db);
    return changed;
  }

  /**
   * Every open card conversation of the todo becomes read-only.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async closeOpenCardConversations(
    todoId: string,
    db: Database = this.db,
  ): Promise<Conversation[]> {
    const changed = await db.transaction(async (tx) => {
      const rows = (await tx
        .prepare(
          "select id from conversations where type = 'card' and card_todo_id = ? and read_only = 0",
        )
        .all(todoId)) as Array<{ id: string }>;
      const updated: Conversation[] = [];
      for (const row of rows) {
        await this.setReadOnly(row.id, true, tx);
        updated.push(await this.getOrThrow(row.id, tx));
      }
      return updated;
    });
    this.#publishUpdated(changed, db);
    return changed;
  }

  /** Direct conversations of a bot (read-only ones included). Card chats are not direct. */
  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async listDirectByBot(botId: string, db: Database = this.db): Promise<Conversation[]> {
    const rows = (await db
      .prepare("select * from conversations where type = 'direct' and direct_bot_id = ?")
      .all(botId)) as ConversationRow[];
    return rows.map(conversationRowToConversation);
  }

  /**
   * Conversations the bot participates in (any type: direct chats where it is
   * the direct bot, plus every conversation whose member roster includes it —
   * project groups, dm? no, cards, bot_direct pairs and hidden remote pairs).
   * Newest activity first, capped at `limit`.
   *
   * Principal scoping (team deployment) is applied by the caller via
   * {@link accessibleByForBotRead}; this method only answers membership.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async listForBot(botId: string, limit = 200, db: Database = this.db): Promise<Conversation[]> {
    const rows = (await db
      .prepare(
        `select c.* from conversations c
          where (c.type = 'direct' and c.direct_bot_id = ?)
             or exists (
               select 1 from conversation_members m
                where m.conversation_id = c.id and m.bot_id = ?
             )
          order by coalesce(c.last_message_at, c.created_at) desc, c.created_at desc, c.id asc
          limit ?`,
      )
      .all(botId, botId, limit)) as ConversationRow[];
    return await this.#hydrate(rows, db);
  }

  /**
   * 团队多成员部署下的「本 Bot 参与且当前主体可访问」对话列表（P3-3 查询下推）：
   * 成员资格与主体可访问性在 SQL 里一次过滤后再 `limit`，避免固定前窗截断把当前
   * 成员自己的对话挤掉，也避免逐条 N+1 读取。主体为空 fail-closed 返回 []。
   * 判定与 {@link accessibleBy} + {@link accessibleByForBotRead} 一致。
   */
  async listReadableForBot(
    botId: string,
    principalId: string | null | undefined,
    limit = 200,
    db: Database = this.db,
  ): Promise<Conversation[]> {
    if (principalId === null || principalId === undefined || principalId.length === 0) return [];
    const filter = principalScopedBotConversationWhere(botId, principalId);
    const rows = (await db
      .prepare(
        `select c.* from conversations c
          where ${filter.sql}
          order by coalesce(c.last_message_at, c.created_at) desc, c.created_at desc, c.id asc
          limit ?`,
      )
      .all(...filter.params, limit)) as ConversationRow[];
    return await this.#hydrate(rows, db);
  }

  /**
   * 团队多成员部署下「本 Bot 参与且当前主体可访问」的对话 id 列表（P3-3）：
   * 与 {@link listReadableForBot} 同一 SQL 判定，供跨库的 runs 查询做两步过滤
   * （conversations 在 main.db，runs 在 runs.db，无法跨库 JOIN）。主体为空
   * fail-closed 返回 []。
   */
  async readableConversationIdsForBot(
    botId: string,
    principalId: string | null | undefined,
    db: Database = this.db,
  ): Promise<string[]> {
    if (principalId === null || principalId === undefined || principalId.length === 0) return [];
    const filter = principalScopedBotConversationWhere(botId, principalId);
    const rows = (await db
      .prepare(
        `select c.id as id from conversations c
          where ${filter.sql}
          order by coalesce(c.last_message_at, c.created_at) desc, c.created_at desc, c.id asc`,
      )
      .all(...filter.params)) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /**
   * Whether a bot-scoped reader speaking for `principalId` may read another
   * conversation (team deployment): the existing principal accessibility rule,
   * plus hidden remote-pair conversations the principal owns:
   * - a team-side hidden pair with a member's local bot (`|remote:local:<id>`);
   * - an inbound/outbound remote delegation hidden pair tied to the principal via
   *   a delegation row (`remote_principal_id`).
   * The bot-membership check stays with the caller (fail-closed).
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async accessibleByForBotRead(
    conversationId: string,
    principalId: string,
    db: Database = this.db,
  ): Promise<boolean> {
    const conversation = await this.get(conversationId, db);
    if (conversation === null) return false;
    if (await this.accessibleBy(conversationId, principalId, db)) return true;
    if (conversation.type !== 'bot_direct') return false;
    const pairKey = conversation.pairKey ?? '';
    // 本地（非 `|remote:`）且 owner 为空的配对会话：只按「本 Bot 参与」放行
    // （成员资格由调用方先校验：resolveBotReadableConversation / SQL 首半段）。
    // 团队多成员部署下项目组发起的纯 message_bot 配对会话 owner_principal_id
    // 为空且没有委派行，旧规则会让参与 Bot 读不到自己的对话；owner 非空的配对
    // 会话仍走上面的 accessibleBy owner 隔离。
    if (!pairKey.includes('|remote:') && (conversation.ownerPrincipalId ?? null) === null) {
      return true;
    }
    if (pairKey.endsWith(`|remote:local:${principalId}`)) return true;
    if ((conversation.ownerPrincipalId ?? null) === null) {
      const row = (await db
        .prepare(
          'select 1 as hit from delegations where exchange_conversation_id = ? and remote_principal_id = ? limit 1',
        )
        .get(conversationId, principalId)) as { hit: number } | undefined;
      if (row !== undefined) return true;
    }
    return false;
  }

  /** Member bot ids of a conversation. */
  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async memberBotIds(conversationId: string, db: Database = this.db): Promise<string[]> {
    const rows = (await db
      .prepare('select bot_id from conversation_members where conversation_id = ?')
      .all(conversationId)) as Array<{ bot_id: string }>;
    return rows.map((r) => r.bot_id);
  }

  async #ensureCardConversation(
    input: EnsureCardConversationInput,
    db: Database,
  ): Promise<EnsureCardConversationResult> {
    const title = input.title;
    const result = await db.transaction(
      async (tx) => {
        const same = (await tx
          .prepare(
            "select * from conversations where type = 'card' and card_todo_id = ? and direct_bot_id = ?",
          )
          .get(input.todoId, input.botId)) as ConversationRow | undefined;
        const others = (await tx
          .prepare(
            "select id from conversations where type = 'card' and card_todo_id = ? and read_only = 0 and direct_bot_id != ?",
          )
          .all(input.todoId, input.botId)) as Array<{ id: string }>;
        const updated: Conversation[] = [];
        for (const other of others) {
          await this.setReadOnly(other.id, true, tx);
          updated.push(await this.getOrThrow(other.id, tx));
        }
        if (same) {
          let changed = false;
          if (same.read_only === 1) {
            await this.setReadOnly(same.id, false, tx);
            changed = true;
          }
          if (same.title !== title) {
            await tx.prepare('update conversations set title = ? where id = ?').run(title, same.id);
            changed = true;
          }
          const conversation = await this.getOrThrow(same.id, tx);
          if (changed) updated.push(conversation);
          return { conversation, created: false, updated };
        }
        const id = newId('conv');
        const now = this.clock.now();
        await tx
          .prepare(
            `insert into conversations
             (id, type, title, direct_bot_id, parent_project_id, card_todo_id, created_at)
           values (?, 'card', ?, ?, ?, ?, ?)`,
          )
          .run(id, title, input.botId, input.projectId, input.todoId, now);
        await tx
          .prepare(
            'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, ?)',
          )
          .run(id, input.botId, now);
        const conversation = await this.getOrThrow(id, tx);
        updated.push(conversation);
        return { conversation, created: true, updated };
      },
      { mode: 'immediate' },
    );
    this.#publishUpdated(result.updated, db);
    return result;
  }

  async #cardConversations(
    filter: CardConversationFilter,
    readOnly: boolean | undefined,
    db: Database,
  ): Promise<Conversation[]> {
    const clauses = ["type = 'card'"];
    const params: Array<string | number> = [];
    if (filter.todoId !== undefined) {
      clauses.push('card_todo_id = ?');
      params.push(filter.todoId);
    }
    if (filter.botId !== undefined) {
      clauses.push('direct_bot_id = ?');
      params.push(filter.botId);
    }
    if (filter.projectId !== undefined) {
      clauses.push('parent_project_id = ?');
      params.push(filter.projectId);
    }
    if (clauses.length === 1) return [];
    if (readOnly !== undefined) {
      clauses.push('read_only = ?');
      params.push(readOnly ? 1 : 0);
    }
    const rows = (await db
      .prepare(
        `select * from conversations where ${clauses.join(' and ')} order by created_at asc, id asc`,
      )
      .all(...params)) as ConversationRow[];
    return rows.map(conversationRowToConversation);
  }

  /**
   * Publishes rows a card-conversation write changed, unless the write joined
   * a caller's transaction: rows that may still roll back are not published,
   * the caller publishes them after its commit. "Joined" is read off the
   * handle the write was given and never off this service's own handle: the
   * root handle of a pooled adapter reports `inTransaction === false` while
   * a transaction is open, so it cannot tell the two cases apart.
   */
  #publishUpdated(conversations: readonly Conversation[], db: Database): void {
    const joined = db !== this.db && db.inTransaction;
    if (joined) return;
    this.publishUpdated(conversations);
  }

  /**
   * Fires {@link ConversationsHooks.onUpdated} for the rows a
   * card-conversation write ({@linkcode setCardTitle},
   * {@linkcode closeOpenCardConversations}, {@linkcode ensureCardConversation})
   * returned when it was given a transaction handle. Call it once that
   * transaction has committed; rows of a transaction that rolled back are
   * never published.
   */
  publishUpdated(conversations: readonly Conversation[]): void {
    for (const conversation of conversations) this.hooks?.onUpdated?.(conversation);
  }

  /**
   * Maps rows and enriches `dm` rows with their active principal roster
   * (62.11 C3 `peerPrincipalIds`; the binding layer's conversation view reads
   * the same roster). Non-dm rows pass through untouched — and with no dm rows
   * at all (every single-user database) this is a pure map.
   */
  async #hydrate(rows: ConversationRow[], db: Database): Promise<Conversation[]> {
    const conversations = rows.map(conversationRowToConversation);
    const dmIds = conversations.filter((c) => c.type === 'dm').map((c) => c.id);
    if (dmIds.length === 0) return conversations;
    const placeholders = dmIds.map(() => '?').join(', ');
    const roster = (await db
      .prepare(
        `select conversation_id, principal_id from conversation_principals
          where left_at is null and conversation_id in (${placeholders})
          order by joined_at, principal_id`,
      )
      .all(...dmIds)) as Array<{ conversation_id: string; principal_id: string }>;
    const peers = new Map<string, string[]>();
    for (const row of roster) {
      const list = peers.get(row.conversation_id) ?? [];
      list.push(row.principal_id);
      peers.set(row.conversation_id, list);
    }
    return conversations.map((conversation) =>
      conversation.type === 'dm'
        ? { ...conversation, peerPrincipalIds: peers.get(conversation.id) ?? [] }
        : conversation,
    );
  }

  /** Active principal ids of a conversation (raw list, no ordering guarantee). */
  async #activePrincipalIds(conversationId: string, db: Database): Promise<string[]> {
    const rows = (await db
      .prepare(
        'select principal_id as id from conversation_principals where conversation_id = ? and left_at is null',
      )
      .all(conversationId)) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /**
   * Internal: bump last_message_at (called by the messages service).
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async touchLastMessage(
    conversationId: string,
    at: number,
    db: Database = this.db,
  ): Promise<void> {
    await db
      .prepare(
        `update conversations set last_message_at = ${sqlMax(db.dialect, 'coalesce(last_message_at, 0)', '?')} where id = ?`,
      )
      .run(at, conversationId);
  }
}
