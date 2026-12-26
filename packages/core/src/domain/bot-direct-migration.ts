import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { MAIN_DB_BACKUPS_TO_KEEP } from '@kepcup/shared';
import type { Database, DatabaseProvider } from '../data/types.js';
import { backupFileName, pruneBackups } from '../infra/backup.js';
import { botMemoryDbPath, type AppPaths } from '../infra/paths.js';
import { pairConversationKey } from './conversations.js';

/**
 * D157 阶段 3（存量数据迁移）：把历史上「每委托一次新建一个 `bot_direct`
 * 交换会话」的存量数据，按 Bot 对（含 owner 分桶，口径与
 * {@linkcode pairConversationKey} 完全一致）合并到该 Bot 对最早创建的会话中。
 *
 * - 迁移是一次数性启动数据回填（与 media-migration 同形：JS 侧执行、幂等、
 *   带 marker），并在 SQLite 上先做一次 main.db 备份；
 * - 分组口径：`bot_direct` 会话（已有 `pair_key` 的按 `pair_key`，遗留无
 *   `pair_key` 的按 from/to + 从关联 delegation 源会话推导的 owner）——已存在
 *   的持久配对会话与遗留交换会话会归到同一组，取 `created_at` 最早者（同值按
 *   id）为保留会话，写入/转移 `pair_key`；
 * - 其它同组会话的消息按 `(created_at, 原会话顺序, seq, id)` 重排为连续 seq
 *   后改挂到保留会话；所有引用 `conversation_id` 的表一并改指（含 runs.db 与
 *   各 Bot 的 memory.db 中的 `origin_conversation_id`）；
 * - 旧会话壳在最后删除（外键级联清理残余关联行）；v1 存量（消息混在 B 用户
 *   私聊里的旧委托，非 `bot_direct`）不搬；无任何 delegation 引用的孤儿遗留
 *   会话不碰，交给 `DelegationHost.recover` 里的 `#cleanupOrphanExchanges`；
 * - 幂等：完成后在 main.db `settings` 写独立 marker 键；再次启动直接返回。
 * - 事务：main.db 的全部改写在单个事务内完成，失败整体回滚（marker 也在事务
 *   内）；runs.db / memory.db 的改指在 main 提交前执行且只指向保留会话，崩溃
 *   后重跑会收敛到同一结果；若 main 事务失败，按改指前记录的原值把 runs.db /
 *   memory.db 补偿回旧会话 id（补偿失败只告警，下次启动重跑仍会收敛）。
 */

const MIGRATION_MARKER_KEY = '__data_migration:bot_direct_pairs_v1';
const IN_CHUNK = 400;

export interface BotDirectMigrationLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface BotDirectMigrationSummary {
  /** 实际处理（回填 pair_key 或合并）的 Bot 对组数。 */
  pairsMigrated: number;
  /** 被合并/删除的旧会话数。 */
  conversationsMerged: number;
  /** 从被合并会话改挂到保留会话的消息数。 */
  messagesMoved: number;
  /** 本次迁移前创建的 main.db 备份文件名；PostgreSQL/无迁移时为 null。 */
  backupFile: string | null;
}

export interface BotDirectMigrationOptions {
  mainDb: Database;
  runsDb?: Database | null | undefined;
  /** 用于更新各 Bot memory_items.origin_conversation_id（可省略，省略则跳过）。 */
  provider?: Pick<DatabaseProvider, 'openMemory'> | null | undefined;
  paths: AppPaths;
  logger?: BotDirectMigrationLogger | null | undefined;
  nowMs?: (() => number) | undefined;
}

interface ConversationRow {
  id: string;
  from_bot_id: string | null;
  to_bot_id: string | null;
  owner_principal_id: string | null;
  pair_key: string | null;
  created_at: number;
  summary: string | null;
  summary_upto_seq: number;
  last_read_seq: number;
  last_message_at: number | null;
}

interface DelegationRefRow {
  exchange_id: string;
  from_conversation_id: string;
  source_owner: string | null;
  from_bot_id: string;
  to_bot_id: string;
  created_at: number;
  id: string;
}

interface PairGroup {
  key: string;
  owner: string | null;
  fromBot: string;
  toBot: string;
  rows: ConversationRow[];
  hasLegacy: boolean;
}

interface MessageRefRow {
  id: string;
  conversation_id: string;
  seq: number;
  created_at: number;
}

interface BoundaryMapper {
  (conversationId: string, boundary: number): number;
}

function placeholders(count: number): string {
  return new Array(count).fill('?').join(', ');
}

function chunkIds(ids: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += IN_CHUNK) {
    chunks.push(ids.slice(index, index + IN_CHUNK));
  }
  return chunks;
}

async function allIn<T>(tx: Database, sqlTemplate: string, ids: readonly string[]): Promise<T[]> {
  if (ids.length === 0) return [];
  const out: T[] = [];
  for (const chunk of chunkIds(ids)) {
    const sql = sqlTemplate.replace('%IDS%', placeholders(chunk.length));
    out.push(...(await tx.prepare(sql).all<T>(...chunk)));
  }
  return out;
}

function normalizeBots(a: string, b: string): [string, string] {
  return a.localeCompare(b) <= 0 ? [a, b] : [b, a];
}

async function hasMarker(mainDb: Database): Promise<boolean> {
  const row = await mainDb
    .prepare('select value_json from settings where key = ?')
    .get<{ value_json: string }>(MIGRATION_MARKER_KEY);
  if (row === undefined) return false;
  try {
    return (JSON.parse(row.value_json) as { done?: unknown }).done === true;
  } catch {
    return false;
  }
}

async function writeMarker(
  db: Database,
  summary: BotDirectMigrationSummary,
  done: boolean,
): Promise<void> {
  await db
    .prepare(
      'insert into settings (key, value_json, updated_at) values (?, ?, ?) ' +
        'on conflict(key) do update set value_json = excluded.value_json, updated_at = excluded.updated_at',
    )
    .run(MIGRATION_MARKER_KEY, JSON.stringify({ done, version: 1, ...summary }), Date.now());
}

async function checkpointSqlite(
  db: Database,
  logger?: BotDirectMigrationLogger | null,
): Promise<void> {
  try {
    const rows = await db
      .prepare('PRAGMA wal_checkpoint(TRUNCATE)')
      .all<{ busy?: number | bigint; log?: number | bigint; checkpointed?: number | bigint }>();
    const row = rows[0];
    // busy 非 0 表示 WAL 仍被占用，随后的整文件拷贝可能漏掉尚未回写的 WAL 帧。
    // 这里只告警不中断：最坏情况是备份略旧，迁移本身仍可继续完成。
    if (row !== undefined && Number(row.busy ?? 0) !== 0) {
      logger?.warn(
        {
          busy: Number(row.busy ?? 0),
          log: Number(row.log ?? 0),
          checkpointed: Number(row.checkpointed ?? 0),
        },
        'wal_checkpoint(TRUNCATE) was busy before bot direct migration backup; the backup copy may miss recent WAL frames',
      );
    }
  } catch (error) {
    logger?.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'wal_checkpoint(TRUNCATE) failed before bot direct migration backup; continuing with a raw copy',
    );
  }
}

async function backupMainDb(
  mainDb: Database,
  paths: AppPaths,
  nowMs: () => number,
  logger?: BotDirectMigrationLogger | null,
): Promise<string> {
  await checkpointSqlite(mainDb, logger);
  let version = 0;
  try {
    const row = await mainDb.prepare('PRAGMA user_version').get<Record<string, unknown>>();
    const raw = row?.['user_version'] ?? row?.['userVersion'];
    if (typeof raw === 'number') version = raw;
  } catch {
    // 版本号只用于备份文件名，读不到按 0 处理。
  }
  mkdirSync(paths.backupsDir, { recursive: true });
  const dbFileName = path.basename(paths.mainDbPath);
  let stamp = nowMs();
  let fileName = backupFileName(dbFileName, version, stamp);
  let destination = path.join(paths.backupsDir, fileName);
  while (existsSync(destination)) {
    stamp += 1;
    fileName = backupFileName(dbFileName, version, stamp);
    destination = path.join(paths.backupsDir, fileName);
  }
  copyFileSync(paths.mainDbPath, destination);
  pruneBackups(paths.backupsDir, dbFileName, MAIN_DB_BACKUPS_TO_KEEP);
  return fileName;
}

/** 解析持久配对键 `owner:<principalId>|<a>:<b>` 里的 owner 段；无 owner 或格式不符返回 null。 */
function parsePairKeyOwner(
  pairKey: string | null,
): { owner: string; fromBot: string; toBot: string } | null {
  if (pairKey === null || !pairKey.startsWith('owner:')) return null;
  const separator = pairKey.indexOf('|');
  if (separator < 0) return null;
  const owner = pairKey.slice('owner:'.length, separator);
  if (owner === '') return null;
  const bots = pairKey.slice(separator + 1).split(':');
  if (bots.length !== 2 || bots[0] === '' || bots[1] === '') return null;
  return { owner, fromBot: bots[0]!, toBot: bots[1]! };
}

function pairBotsKey(botA: string, botB: string): string {
  const [a, b] = normalizeBots(botA, botB);
  return `${a}\u0000${b}`;
}

async function collectPairable(
  mainDb: Database,
  logger?: BotDirectMigrationLogger | null,
): Promise<{ groups: PairGroup[]; legacyOrphans: number }> {
  const conversations = await mainDb
    .prepare(
      `select id, from_bot_id, to_bot_id, owner_principal_id, pair_key, created_at,
              summary, summary_upto_seq, last_read_seq, last_message_at
         from conversations
        where type = 'bot_direct'
        order by created_at, id`,
    )
    .all<ConversationRow>();
  if (conversations.length === 0) return { groups: [], legacyOrphans: 0 };

  const delegationRefs = await mainDb
    .prepare(
      `select d.exchange_conversation_id as exchange_id,
              d.from_conversation_id as from_conversation_id,
              c2.owner_principal_id as source_owner,
              d.from_bot_id as from_bot_id,
              d.to_bot_id as to_bot_id,
              d.created_at as created_at,
              d.id as id
         from delegations d
         left join conversations c2 on c2.id = d.from_conversation_id
        where d.exchange_conversation_id is not null
        order by d.created_at, d.id`,
    )
    .all<DelegationRefRow>();
  const byExchange = new Map<string, DelegationRefRow[]>();
  for (const ref of delegationRefs) {
    const list = byExchange.get(ref.exchange_id);
    if (list === undefined) byExchange.set(ref.exchange_id, [ref]);
    else list.push(ref);
  }

  // 团队部署下遗留交换会话的 owner 通常来自 delegation 源会话；源会话已被删除时
  // source_owner 为 null，按同一 Bot 对已有的 owner 信息（owner_principal_id /
  // pair_key 的 owner 段 / 其它 delegation 的源会话 owner）回填，避免落进
  // `owner:|a:b` 分组后对任何成员都不可见。
  const ownersByPair = new Map<string, Set<string>>();
  const recordPairOwner = (
    fromBot: string | null,
    toBot: string | null,
    owner: string | null,
  ): void => {
    if (fromBot === null || toBot === null || owner === null || owner === '') return;
    const key = pairBotsKey(fromBot, toBot);
    let set = ownersByPair.get(key);
    if (set === undefined) {
      set = new Set<string>();
      ownersByPair.set(key, set);
    }
    set.add(owner);
  };
  let hasAnyOwner = false;
  for (const row of conversations) {
    if (row.owner_principal_id !== null && row.owner_principal_id !== '') {
      hasAnyOwner = true;
      recordPairOwner(row.from_bot_id, row.to_bot_id, row.owner_principal_id);
    }
    const parsed = parsePairKeyOwner(row.pair_key);
    if (parsed !== null) {
      hasAnyOwner = true;
      recordPairOwner(
        row.from_bot_id ?? parsed.fromBot,
        row.to_bot_id ?? parsed.toBot,
        parsed.owner,
      );
    }
  }
  for (const ref of delegationRefs) {
    if (ref.source_owner !== null && ref.source_owner !== '') {
      hasAnyOwner = true;
      recordPairOwner(ref.from_bot_id, ref.to_bot_id, ref.source_owner);
    }
  }

  const groupMap = new Map<string, PairGroup>();
  let legacyOrphans = 0;
  const addToGroup = (
    key: string,
    owner: string | null,
    fromBot: string,
    toBot: string,
    row: ConversationRow,
    legacy: boolean,
  ): void => {
    const existing = groupMap.get(key);
    if (existing === undefined) {
      groupMap.set(key, {
        key,
        owner,
        fromBot,
        toBot,
        rows: [row],
        hasLegacy: legacy,
      });
      return;
    }
    existing.rows.push(row);
    if (legacy) existing.hasLegacy = true;
  };

  for (const row of conversations) {
    if (row.pair_key !== null) {
      if (row.from_bot_id === null || row.to_bot_id === null) continue;
      addToGroup(row.pair_key, row.owner_principal_id, row.from_bot_id, row.to_bot_id, row, false);
      continue;
    }
    const refs = byExchange.get(row.id);
    if (refs === undefined || refs.length === 0) {
      // 无 delegation 引用的遗留孤儿：交给 startup 既有的清理逻辑删除。
      legacyOrphans += 1;
      continue;
    }
    const fromBot = row.from_bot_id ?? refs[0]!.from_bot_id;
    const toBot = row.to_bot_id ?? refs[0]!.to_bot_id;
    if (fromBot === null || toBot === null || fromBot === toBot) {
      legacyOrphans += 1;
      continue;
    }
    let owner = row.owner_principal_id;
    if (owner === null) {
      const withOwner = refs.find((ref) => ref.source_owner !== null && ref.source_owner !== '');
      owner = withOwner?.source_owner ?? null;
    }
    if (owner === null) {
      const candidates = ownersByPair.get(pairBotsKey(fromBot, toBot));
      if (candidates !== undefined && candidates.size === 1) {
        owner = [...candidates][0]!;
      } else if (hasAnyOwner) {
        // 团队部署但无法唯一回填（多个 owner 或该 Bot 对没有任何 owner 痕迹）。
        logger?.warn(
          {
            conversationId: row.id,
            fromBot,
            toBot,
            candidateOwners: candidates === undefined ? [] : [...candidates],
          },
          'legacy bot_direct conversation has no resolvable owner; keeping the ownerless pair bucket',
        );
      }
    }
    const key = pairConversationKey(fromBot, toBot, owner);
    addToGroup(key, owner, fromBot, toBot, row, true);
  }

  const groups = [...groupMap.values()]
    .filter((group) => group.hasLegacy)
    .map((group) => ({
      ...group,
      rows: [...group.rows].sort(
        (left, right) =>
          left.created_at - right.created_at ||
          (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
      ),
    }));
  return { groups, legacyOrphans };
}

async function reassignColumn(
  tx: Database,
  table: string,
  column: string,
  oldIds: readonly string[],
  keeperId: string,
): Promise<void> {
  const statement = tx.prepare(`update ${table} set ${column} = ? where ${column} = ?`);
  for (const oldId of oldIds) {
    await statement.run(keeperId, oldId);
  }
}

async function mergeMembersAndPrincipals(
  tx: Database,
  keeper: ConversationRow,
  allIds: readonly string[],
  bots: readonly [string, string],
): Promise<void> {
  const members = await allIn<{ conversation_id: string; bot_id: string; joined_at: number }>(
    tx,
    'select conversation_id, bot_id, joined_at from conversation_members where conversation_id in (%IDS%)',
    allIds,
  );
  const joinedAt = new Map<string, number>();
  for (const member of members) {
    const current = joinedAt.get(member.bot_id);
    if (current === undefined || member.joined_at < current) {
      joinedAt.set(member.bot_id, member.joined_at);
    }
  }
  for (const bot of bots) {
    if (!joinedAt.has(bot)) joinedAt.set(bot, keeper.created_at);
  }
  for (const [botId, at] of joinedAt) {
    await tx
      .prepare(
        'insert into conversation_members (conversation_id, bot_id, joined_at) values (?, ?, ?) ' +
          'on conflict(conversation_id, bot_id) do nothing',
      )
      .run(keeper.id, botId, at);
  }

  const principals = await allIn<{
    conversation_id: string;
    principal_id: string;
    role: string;
    joined_at: number;
    left_at: number | null;
  }>(
    tx,
    'select conversation_id, principal_id, role, joined_at, left_at from conversation_principals where conversation_id in (%IDS%)',
    allIds,
  );
  for (const principal of principals) {
    await tx
      .prepare(
        'insert into conversation_principals (conversation_id, principal_id, role, joined_at, left_at) values (?, ?, ?, ?, ?) ' +
          'on conflict(conversation_id, principal_id) do nothing',
      )
      .run(
        keeper.id,
        principal.principal_id,
        principal.role,
        principal.joined_at,
        principal.left_at,
      );
    if (principal.left_at === null) {
      await tx
        .prepare(
          'update conversation_principals set left_at = null where conversation_id = ? and principal_id = ? and left_at is not null',
        )
        .run(keeper.id, principal.principal_id);
    }
  }
}

async function mergeReads(
  tx: Database,
  keeper: ConversationRow,
  allIds: readonly string[],
  oldIds: readonly string[],
  mapBoundary: BoundaryMapper,
): Promise<number> {
  const reads = await allIn<{
    conversation_id: string;
    principal_id: string;
    last_read_seq: number;
  }>(
    tx,
    'select conversation_id, principal_id, last_read_seq from conversation_reads where conversation_id in (%IDS%)',
    allIds,
  );
  const byPrincipal = new Map<string, number>();
  for (const read of reads) {
    const mapped = mapBoundary(read.conversation_id, read.last_read_seq);
    const current = byPrincipal.get(read.principal_id) ?? 0;
    if (mapped > current) byPrincipal.set(read.principal_id, mapped);
  }
  for (const oldId of oldIds) {
    await tx.prepare('delete from conversation_reads where conversation_id = ?').run(oldId);
  }
  for (const [principalId, lastReadSeq] of byPrincipal) {
    await tx
      .prepare(
        'insert into conversation_reads (conversation_id, principal_id, last_read_seq) values (?, ?, ?) ' +
          'on conflict(conversation_id, principal_id) do update set last_read_seq = excluded.last_read_seq',
      )
      .run(keeper.id, principalId, lastReadSeq);
  }
  return byPrincipal.size;
}

async function mergeCompactions(
  tx: Database,
  keeperId: string,
  allIds: readonly string[],
  mapBoundary: BoundaryMapper,
): Promise<{ summary: string; upto: number } | null> {
  const compactions = await allIn<{
    id: string;
    conversation_id: string;
    seq: number;
    start_seq: number;
    end_seq: number;
    summary: string;
    created_at: number;
  }>(
    tx,
    'select id, conversation_id, seq, start_seq, end_seq, summary, created_at from conversation_compactions where conversation_id in (%IDS%) order by created_at, id',
    allIds,
  );
  if (compactions.length === 0) return null;
  const planned = compactions.map((row) => ({
    ...row,
    newStart: mapBoundary(row.conversation_id, row.start_seq),
    newEnd: mapBoundary(row.conversation_id, row.end_seq),
  }));
  // 两阶段：先改成互不冲突的负 seq，再按时间顺序落 1..K，避免 (conversation_id, seq) 冲突。
  const move = tx.prepare(
    'update conversation_compactions set conversation_id = ?, seq = ? where id = ?',
  );
  for (let index = 0; index < planned.length; index += 1) {
    await move.run(keeperId, -(index + 1), planned[index]!.id);
  }
  const finalize = tx.prepare(
    'update conversation_compactions set seq = ?, start_seq = ?, end_seq = ? where id = ?',
  );
  for (let index = 0; index < planned.length; index += 1) {
    const item = planned[index]!;
    await finalize.run(index + 1, item.newStart, item.newEnd, item.id);
  }
  const latest = planned[planned.length - 1]!;
  return { summary: latest.summary, upto: latest.newEnd };
}

async function mergeDrafts(
  tx: Database,
  keeperId: string,
  allIds: readonly string[],
  oldIds: readonly string[],
): Promise<void> {
  if (oldIds.length === 0) return;
  const drafts = await allIn<{
    conversation_id: string;
    principal_key: string;
    doc_json: string;
    mentions_json: string;
    reply_to: string | null;
    attachments_json: string;
    version: number;
    updated_at: number;
  }>(
    tx,
    'select conversation_id, principal_key, doc_json, mentions_json, reply_to, attachments_json, version, updated_at from composer_drafts where conversation_id in (%IDS%)',
    allIds,
  );
  if (drafts.length === 0) return;
  const winners = new Map<string, (typeof drafts)[number]>();
  for (const draft of drafts) {
    const existing = winners.get(draft.principal_key);
    if (
      existing === undefined ||
      draft.updated_at > existing.updated_at ||
      (draft.updated_at === existing.updated_at && draft.version > existing.version)
    ) {
      winners.set(draft.principal_key, draft);
    }
  }
  for (const oldId of oldIds) {
    await tx.prepare('delete from composer_drafts where conversation_id = ?').run(oldId);
  }
  await tx.prepare('delete from composer_drafts where conversation_id = ?').run(keeperId);
  for (const draft of winners.values()) {
    await tx
      .prepare(
        'insert into composer_drafts (conversation_id, principal_key, doc_json, mentions_json, reply_to, attachments_json, version, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        keeperId,
        draft.principal_key,
        draft.doc_json,
        draft.mentions_json,
        draft.reply_to,
        draft.attachments_json,
        draft.version,
        draft.updated_at,
      );
  }
}

async function mergeEgressAllows(
  tx: Database,
  keeperId: string,
  allIds: readonly string[],
  oldIds: readonly string[],
): Promise<void> {
  if (oldIds.length === 0) return;
  const rows = await allIn<{ conversation_id: string; scope: string; expires_at: number }>(
    tx,
    'select conversation_id, scope, expires_at from egress_allows where conversation_id in (%IDS%)',
    allIds,
  );
  if (rows.length === 0) return;
  const maxExpiry = new Map<string, number>();
  for (const row of rows) {
    const current = maxExpiry.get(row.scope) ?? 0;
    if (row.expires_at > current) maxExpiry.set(row.scope, row.expires_at);
  }
  for (const oldId of oldIds) {
    await tx.prepare('delete from egress_allows where conversation_id = ?').run(oldId);
  }
  await tx.prepare('delete from egress_allows where conversation_id = ?').run(keeperId);
  for (const [scope, expiresAt] of maxExpiry) {
    await tx
      .prepare('insert into egress_allows (conversation_id, scope, expires_at) values (?, ?, ?)')
      .run(keeperId, scope, expiresAt);
  }
}

async function mergePermissionModes(
  tx: Database,
  keeperId: string,
  allIds: readonly string[],
  oldIds: readonly string[],
): Promise<void> {
  if (oldIds.length === 0) return;
  const rows = await allIn<{
    conversation_id: string;
    mode: string;
    enabled_at: number;
    until: number | null;
    updated_at: number;
  }>(
    tx,
    'select conversation_id, mode, enabled_at, until, updated_at from permission_modes where conversation_id in (%IDS%)',
    allIds,
  );
  if (rows.length === 0) return;
  let winner = rows[0]!;
  for (const row of rows) {
    if (row.updated_at > winner.updated_at) winner = row;
  }
  for (const oldId of oldIds) {
    await tx.prepare('delete from permission_modes where conversation_id = ?').run(oldId);
  }
  await tx.prepare('delete from permission_modes where conversation_id = ?').run(keeperId);
  await tx
    .prepare(
      'insert into permission_modes (conversation_id, mode, enabled_at, until, updated_at) values (?, ?, ?, ?, ?)',
    )
    .run(keeperId, winner.mode, winner.enabled_at, winner.until, winner.updated_at);
}

async function mergeAppTaint(
  tx: Database,
  keeperId: string,
  allIds: readonly string[],
  oldIds: readonly string[],
): Promise<void> {
  if (oldIds.length === 0) return;
  const rows = await allIn<{
    bot_id: string;
    conversation_id: string;
    first_at: number;
    expires_at: number;
  }>(
    tx,
    'select bot_id, conversation_id, first_at, expires_at from app_taint where conversation_id in (%IDS%)',
    allIds,
  );
  if (rows.length === 0) return;
  const merged = new Map<string, { firstAt: number; expiresAt: number }>();
  for (const row of rows) {
    const current = merged.get(row.bot_id);
    if (current === undefined) {
      merged.set(row.bot_id, { firstAt: row.first_at, expiresAt: row.expires_at });
    } else {
      current.firstAt = Math.min(current.firstAt, row.first_at);
      current.expiresAt = Math.max(current.expiresAt, row.expires_at);
    }
  }
  for (const oldId of oldIds) {
    await tx.prepare('delete from app_taint where conversation_id = ?').run(oldId);
  }
  await tx.prepare('delete from app_taint where conversation_id = ?').run(keeperId);
  for (const [botId, value] of merged) {
    await tx
      .prepare(
        'insert into app_taint (bot_id, conversation_id, first_at, expires_at) values (?, ?, ?, ?)',
      )
      .run(botId, keeperId, value.firstAt, value.expiresAt);
  }
}

async function mergeAgentSessions(
  tx: Database,
  keeperId: string,
  allIds: readonly string[],
  oldIds: readonly string[],
): Promise<void> {
  if (oldIds.length === 0) return;
  const rows = await allIn<{
    id: string;
    bot_id: string;
    conversation_id: string;
    agent_id: string;
    task_id: string;
    agent_session_id: string;
    fingerprint: string;
    last_run_id: string | null;
    last_used_at: number;
    created_at: number;
  }>(
    tx,
    'select id, bot_id, conversation_id, agent_id, task_id, agent_session_id, fingerprint, last_run_id, last_used_at, created_at from agent_sessions where conversation_id in (%IDS%)',
    allIds,
  );
  if (rows.length === 0) return;
  const winners = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const key = `${row.bot_id}\u0000${row.agent_id}\u0000${row.task_id}`;
    const existing = winners.get(key);
    if (existing === undefined || row.last_used_at > existing.last_used_at) {
      winners.set(key, row);
    }
  }
  for (const oldId of oldIds) {
    await tx.prepare('delete from agent_sessions where conversation_id = ?').run(oldId);
  }
  await tx.prepare('delete from agent_sessions where conversation_id = ?').run(keeperId);
  for (const row of winners.values()) {
    await tx
      .prepare(
        'insert into agent_sessions (id, bot_id, conversation_id, agent_id, task_id, agent_session_id, fingerprint, last_run_id, last_used_at, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        row.id,
        row.bot_id,
        keeperId,
        row.agent_id,
        row.task_id,
        row.agent_session_id,
        row.fingerprint,
        row.last_run_id,
        row.last_used_at,
        row.created_at,
      );
  }
}

async function copyConflictKeyed(
  tx: Database,
  keeperId: string,
  oldIds: readonly string[],
  selectSql: string,
  insertSql: string,
  rowMapper: (row: Record<string, unknown>, keeperId: string) => unknown[],
): Promise<void> {
  if (oldIds.length === 0) return;
  const rows = await allIn<Record<string, unknown>>(tx, selectSql, oldIds);
  for (const row of rows) {
    await tx.prepare(insertSql).run(...rowMapper(row, keeperId));
  }
}

async function mergeSidebar(
  tx: Database,
  keeperId: string,
  oldIds: readonly string[],
): Promise<void> {
  if (oldIds.length === 0) return;
  const rows = await allIn<{
    conversation_id: string;
    section_id: string;
    pinned: number;
    created_at: number;
    updated_at: number;
  }>(
    tx,
    'select conversation_id, section_id, pinned, created_at, updated_at from conversation_sidebar where conversation_id in (%IDS%)',
    [keeperId, ...oldIds],
  );
  if (rows.length === 0) return;
  // 冲突以最新（updated_at 最大）的一行为准；保留会话自己的行也参与比较，
  // 时间戳相同则保留会话优先，再按 conversation_id 定序保证确定性。
  const winner = [...rows].sort((left, right) => {
    if (left.updated_at !== right.updated_at) return right.updated_at - left.updated_at;
    if (left.created_at !== right.created_at) return right.created_at - left.created_at;
    const leftKeeper = left.conversation_id === keeperId ? 0 : 1;
    const rightKeeper = right.conversation_id === keeperId ? 0 : 1;
    if (leftKeeper !== rightKeeper) return leftKeeper - rightKeeper;
    if (left.conversation_id === right.conversation_id) return 0;
    return left.conversation_id < right.conversation_id ? 1 : -1;
  })[0]!;
  await tx.prepare('delete from conversation_sidebar where conversation_id = ?').run(keeperId);
  await tx
    .prepare(
      'insert into conversation_sidebar (conversation_id, section_id, pinned, created_at, updated_at) values (?, ?, ?, ?, ?)',
    )
    .run(keeperId, winner.section_id, winner.pinned, winner.created_at, winner.updated_at);
}

async function mergeProjectPlugins(
  tx: Database,
  keeperId: string,
  oldIds: readonly string[],
): Promise<void> {
  await copyConflictKeyed(
    tx,
    keeperId,
    oldIds,
    'select conversation_id, plugin_id from project_plugins where conversation_id in (%IDS%)',
    'insert into project_plugins (conversation_id, plugin_id) values (?, ?) on conflict(conversation_id, plugin_id) do nothing',
    (row, keeper) => [keeper, row['plugin_id']],
  );
  await copyConflictKeyed(
    tx,
    keeperId,
    oldIds,
    'select conversation_id, plugin_id, kind, ref_id, created_at from project_plugin_connections where conversation_id in (%IDS%)',
    'insert into project_plugin_connections (conversation_id, plugin_id, kind, ref_id, created_at) values (?, ?, ?, ?, ?) on conflict(conversation_id, plugin_id, kind, ref_id) do nothing',
    (row, keeper) => [keeper, row['plugin_id'], row['kind'], row['ref_id'], row['created_at']],
  );
}

function buildBoundaryMapper(
  messages: readonly MessageRefRow[],
  convOrder: ReadonlyMap<string, number>,
): { mapper: BoundaryMapper; ordered: MessageRefRow[] } {
  const ordered = [...messages].sort((left, right) => {
    if (left.created_at !== right.created_at) return left.created_at - right.created_at;
    const leftConv = convOrder.get(left.conversation_id) ?? 0;
    const rightConv = convOrder.get(right.conversation_id) ?? 0;
    if (leftConv !== rightConv) return leftConv - rightConv;
    if (left.seq !== right.seq) return left.seq - right.seq;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  const byConv = new Map<string, Array<{ oldSeq: number; newSeq: number }>>();
  ordered.forEach((message, index) => {
    const list = byConv.get(message.conversation_id);
    const entry = { oldSeq: message.seq, newSeq: index + 1 };
    if (list === undefined) byConv.set(message.conversation_id, [entry]);
    else list.push(entry);
  });
  const sortedMaps = new Map<string, Array<{ oldSeq: number; newSeq: number }>>();
  for (const [conversationId, list] of byConv) {
    sortedMaps.set(
      conversationId,
      [...list].sort((left, right) => left.oldSeq - right.oldSeq),
    );
  }
  const mapper: BoundaryMapper = (conversationId, boundary) => {
    if (boundary <= 0) return 0;
    const list = sortedMaps.get(conversationId);
    if (list === undefined || list.length === 0) return 0;
    let low = 0;
    let high = list.length - 1;
    let found: { oldSeq: number; newSeq: number } | null = null;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const item = list[mid]!;
      if (item.oldSeq <= boundary) {
        found = item;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return found?.newSeq ?? 0;
  };
  return { mapper, ordered };
}

async function applyGroup(
  tx: Database,
  group: PairGroup,
  counts: BotDirectMigrationSummary,
): Promise<void> {
  const keeper = group.rows[0]!;
  const others = group.rows.slice(1);
  const oldIds = others.map((row) => row.id);
  const allIds = [keeper.id, ...oldIds];
  const [fromBot, toBot] = normalizeBots(group.fromBot, group.toBot);
  const bots: [string, string] = [fromBot, toBot];

  await tx
    .prepare(
      "update conversations set pair_key = null where type = 'bot_direct' and pair_key = ? and id <> ?",
    )
    .run(group.key, keeper.id);

  if (oldIds.length === 0) {
    await tx
      .prepare(
        'update conversations set from_bot_id = ?, to_bot_id = ?, owner_principal_id = ?, pair_key = ?, workdir_id = null where id = ?',
      )
      .run(fromBot, toBot, group.owner, group.key, keeper.id);
    await tx.prepare('delete from conversation_workdirs where conversation_id = ?').run(keeper.id);
    await mergeMembersAndPrincipals(tx, keeper, allIds, bots);
    counts.pairsMigrated += 1;
    return;
  }

  const convOrder = new Map<string, number>();
  group.rows.forEach((row, index) => convOrder.set(row.id, index));

  const messages = await allIn<MessageRefRow>(
    tx,
    'select id, conversation_id, seq, created_at from messages where conversation_id in (%IDS%)',
    allIds,
  );
  const { mapper: mapBoundary, ordered } = buildBoundaryMapper(messages, convOrder);

  // 两阶段：先把 seq 改成互不冲突的负数，再按时间顺序落 1..N，避免
  // (conversation_id, seq) 唯一约束冲突。注意这里只更新 conversation_id / seq，
  // 不会触发 `messages_touch_updated_at`（该触发器只在 content_json / status /
  // edited_at 变更时触发），所以消息的 updated_at 保持原值；这是有意的取舍——
  // 迁移没有改变消息内容，不应把旧消息伪装成刚被编辑过，依赖 updated_at 的
  // 增量读取也就不会被整批旧消息淹没。
  const moveMessage = tx.prepare('update messages set conversation_id = ?, seq = ? where id = ?');
  for (let index = 0; index < ordered.length; index += 1) {
    await moveMessage.run(keeper.id, -(index + 1), ordered[index]!.id);
  }
  const sequenceMessage = tx.prepare('update messages set seq = ? where id = ?');
  for (let index = 0; index < ordered.length; index += 1) {
    await sequenceMessage.run(index + 1, ordered[index]!.id);
  }
  let messagesMoved = 0;
  for (const message of ordered) {
    if (message.conversation_id !== keeper.id) messagesMoved += 1;
  }

  for (const oldId of oldIds) {
    if (tx.dialect === 'postgres') {
      await tx
        .prepare('update messages_search set conversation_id = ? where conversation_id = ?')
        .run(keeper.id, oldId);
    } else {
      await tx
        .prepare('update messages_fts set conversation_id = ? where conversation_id = ?')
        .run(keeper.id, oldId);
    }
  }

  await mergeMembersAndPrincipals(tx, keeper, allIds, bots);
  const readPrincipals = await mergeReads(tx, keeper, allIds, oldIds, mapBoundary);

  let chosenSummary: { summary: string; upto: number } | null = null;
  for (const row of group.rows) {
    if (row.summary === null) continue;
    const mapped = mapBoundary(row.id, row.summary_upto_seq);
    if (chosenSummary === null || mapped >= chosenSummary.upto) {
      chosenSummary = { summary: row.summary, upto: mapped };
    }
  }
  const latestCompaction = await mergeCompactions(tx, keeper.id, allIds, mapBoundary);
  if (latestCompaction !== null) chosenSummary = latestCompaction;

  let lastRead = 0;
  for (const row of group.rows) {
    lastRead = Math.max(lastRead, mapBoundary(row.id, row.last_read_seq));
  }
  // conversation_reads 的映射可能比 conversations.last_read_seq 大。
  if (readPrincipals > 0) {
    const maxRead = await tx
      .prepare(
        'select max(last_read_seq) as max_read from conversation_reads where conversation_id = ?',
      )
      .get<{ max_read: number | null }>(keeper.id);
    if (maxRead?.max_read != null) lastRead = Math.max(lastRead, maxRead.max_read);
  }
  let lastMessageAt: number | null = null;
  for (const row of group.rows) {
    if (row.last_message_at !== null) {
      lastMessageAt =
        lastMessageAt === null ? row.last_message_at : Math.max(lastMessageAt, row.last_message_at);
    }
  }

  await tx
    .prepare(
      `update conversations
          set from_bot_id = ?, to_bot_id = ?, owner_principal_id = ?, pair_key = ?,
              workdir_id = null, last_seq = ?, last_read_seq = ?, last_message_at = ?,
              summary = ?, summary_upto_seq = ?
        where id = ?`,
    )
    .run(
      fromBot,
      toBot,
      group.owner,
      group.key,
      ordered.length,
      lastRead,
      lastMessageAt,
      chosenSummary?.summary ?? null,
      chosenSummary?.upto ?? 0,
      keeper.id,
    );

  await mergeSidebar(tx, keeper.id, oldIds);
  await reassignColumn(tx, 'conversation_notes', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'attachments', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'message_reactions', 'conversation_id', oldIds, keeper.id);
  await mergeDrafts(tx, keeper.id, allIds, oldIds);
  await reassignColumn(tx, 'approvals', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'audit_log', 'conversation_id', oldIds, keeper.id);
  for (const oldId of oldIds) {
    await tx
      .prepare(
        'update delegations set exchange_conversation_id = ? where exchange_conversation_id = ?',
      )
      .run(keeper.id, oldId);
    await tx
      .prepare('update delegations set from_conversation_id = ? where from_conversation_id = ?')
      .run(keeper.id, oldId);
    await tx
      .prepare('update delegations set to_conversation_id = ? where to_conversation_id = ?')
      .run(keeper.id, oldId);
  }
  await mergeEgressAllows(tx, keeper.id, allIds, oldIds);
  await reassignColumn(tx, 'episodes', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'grants', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'git_remote_grants', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'jobs', 'conversation_id', oldIds, keeper.id);
  await mergePermissionModes(tx, keeper.id, allIds, oldIds);
  await reassignColumn(tx, 'ssh_host_grants', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'todo_runs', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'schedules', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'stickies', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'tool_usage_ledger', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'usage_ledger', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'triggers', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'watches', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'widgets', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'micro_app_context', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'bot_handovers', 'conversation_id', oldIds, keeper.id);
  await mergeAppTaint(tx, keeper.id, allIds, oldIds);
  await reassignColumn(tx, 'app_tool_grants', 'conversation_id', oldIds, keeper.id);
  await mergeProjectPlugins(tx, keeper.id, oldIds);
  await reassignColumn(tx, 'report_outbox', 'conversation_id', oldIds, keeper.id);
  await mergeAgentSessions(tx, keeper.id, allIds, oldIds);
  await reassignColumn(tx, 'run_changes', 'conversation_id', oldIds, keeper.id);
  await reassignColumn(tx, 'share_intakes', 'conversation_id', oldIds, keeper.id);

  for (const id of allIds) {
    await tx.prepare('delete from conversation_workdirs where conversation_id = ?').run(id);
  }

  for (const oldId of oldIds) {
    await tx.prepare('delete from conversations where id = ?').run(oldId);
  }
  counts.pairsMigrated += 1;
  counts.conversationsMerged += oldIds.length;
  counts.messagesMoved += messagesMoved;
}

/**
 * runs.db 改指前记录的原值：旧会话 id → 被改指的 run id 列表，用于 main.db
 * 事务失败时把 run 改回旧会话。
 */
type RunsReassignBackup = Map<string, string[]>;

async function reassignRuns(
  runsDb: Database,
  remap: ReadonlyMap<string, string>,
): Promise<RunsReassignBackup> {
  const backup: RunsReassignBackup = new Map();
  if (remap.size === 0) return backup;
  await runsDb.transaction(
    async (tx) => {
      const rows = await allIn<{ id: string; conversation_id: string }>(
        tx,
        'select id, conversation_id from runs where conversation_id in (%IDS%)',
        [...remap.keys()],
      );
      if (rows.length === 0) return;
      const update = tx.prepare('update runs set conversation_id = ? where id = ?');
      for (const row of rows) {
        const keeperId = remap.get(row.conversation_id);
        if (keeperId === undefined) continue;
        const ids = backup.get(row.conversation_id);
        if (ids === undefined) backup.set(row.conversation_id, [row.id]);
        else ids.push(row.id);
        await update.run(keeperId, row.id);
      }
    },
    { mode: 'immediate' },
  );
  return backup;
}

async function restoreRuns(runsDb: Database, backup: RunsReassignBackup): Promise<void> {
  if (backup.size === 0) return;
  await runsDb.transaction(
    async (tx) => {
      const update = tx.prepare('update runs set conversation_id = ? where id = ?');
      for (const [oldId, ids] of backup) {
        for (const id of ids) await update.run(oldId, id);
      }
    },
    { mode: 'immediate' },
  );
}

interface MemoryRowBackup {
  id: string;
  originConversationId: string | null;
  evidenceJson: string;
}

interface MemoryBackup {
  botId: string;
  rows: MemoryRowBackup[];
}

interface MemoryItemScanRow {
  id: string;
  origin_conversation_id: string | null;
  evidence_json: string;
}

/**
 * 把 evidence_json（`[{ messageId, conversationId, runId }]`）里的 conversationId
 * 按 remap 改指保留会话；没有变化或解析失败返回 null。SQLite 与 PostgreSQL 的
 * evidence_json 都是 TEXT 列，这里在 JS 侧重序列化。
 */
function rewriteEvidenceConversationIds(
  raw: string,
  remap: ReadonlyMap<string, string>,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  let changed = false;
  const next = parsed.map((entry: unknown) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const record = entry as Record<string, unknown>;
    const conversationId = record['conversationId'];
    if (typeof conversationId !== 'string') return entry;
    const mapped = remap.get(conversationId);
    if (mapped === undefined || mapped === conversationId) return entry;
    changed = true;
    return { ...record, conversationId: mapped };
  });
  return changed ? JSON.stringify(next) : null;
}

async function reassignMemoryOrigins(options: {
  mainDb: Database;
  provider: Pick<DatabaseProvider, 'openMemory'>;
  paths: AppPaths;
  botIds: readonly string[];
  remap: ReadonlyMap<string, string>;
  /** 收集每个 Bot 实际改动的行（改前原值），供 main.db 事务失败时补偿。 */
  backups: MemoryBackup[];
}): Promise<void> {
  const { mainDb, provider, paths, botIds, remap, backups } = options;
  if (remap.size === 0 || botIds.length === 0) return;
  const isPostgres = mainDb.dialect === 'postgres';
  for (const botId of botIds) {
    if (!isPostgres && !existsSync(botMemoryDbPath(paths, botId))) continue;
    const memoryDb = await provider.openMemory(botId);
    try {
      const rows = isPostgres
        ? await memoryDb
            .prepare(
              'select id, origin_conversation_id, evidence_json from memory_items where bot_id = ?',
            )
            .all<MemoryItemScanRow>(botId)
        : await memoryDb
            .prepare('select id, origin_conversation_id, evidence_json from memory_items')
            .all<MemoryItemScanRow>();
      const changed: MemoryRowBackup[] = [];
      const plans: Array<{ id: string; origin: string | null; evidence: string }> = [];
      for (const row of rows) {
        const origin = row.origin_conversation_id;
        const mappedOrigin = origin === null ? null : (remap.get(origin) ?? origin);
        let mappedEvidence = row.evidence_json;
        if (row.evidence_json.includes('conversationId')) {
          const rewritten = rewriteEvidenceConversationIds(row.evidence_json, remap);
          if (rewritten !== null) mappedEvidence = rewritten;
        }
        if (mappedOrigin === origin && mappedEvidence === row.evidence_json) continue;
        changed.push({
          id: row.id,
          originConversationId: origin,
          evidenceJson: row.evidence_json,
        });
        plans.push({ id: row.id, origin: mappedOrigin, evidence: mappedEvidence });
      }
      if (plans.length === 0) continue;
      await memoryDb.transaction(
        async (tx) => {
          const update = isPostgres
            ? tx.prepare(
                'update memory_items set origin_conversation_id = ?, evidence_json = ? where id = ? and bot_id = ?',
              )
            : tx.prepare(
                'update memory_items set origin_conversation_id = ?, evidence_json = ? where id = ?',
              );
          for (const plan of plans) {
            if (isPostgres) {
              await update.run(plan.origin, plan.evidence, plan.id, botId);
            } else {
              await update.run(plan.origin, plan.evidence, plan.id);
            }
          }
        },
        { mode: 'immediate' },
      );
      backups.push({ botId, rows: changed });
    } finally {
      await memoryDb.close().catch(() => undefined);
    }
  }
}

async function restoreMemoryOrigins(options: {
  mainDb: Database;
  provider: Pick<DatabaseProvider, 'openMemory'>;
  backups: readonly MemoryBackup[];
}): Promise<void> {
  const { mainDb, provider, backups } = options;
  const isPostgres = mainDb.dialect === 'postgres';
  for (const backup of backups) {
    if (backup.rows.length === 0) continue;
    const memoryDb = await provider.openMemory(backup.botId);
    try {
      await memoryDb.transaction(
        async (tx) => {
          const update = isPostgres
            ? tx.prepare(
                'update memory_items set origin_conversation_id = ?, evidence_json = ? where id = ? and bot_id = ?',
              )
            : tx.prepare(
                'update memory_items set origin_conversation_id = ?, evidence_json = ? where id = ?',
              );
          for (const row of backup.rows) {
            if (isPostgres) {
              await update.run(row.originConversationId, row.evidenceJson, row.id, backup.botId);
            } else {
              await update.run(row.originConversationId, row.evidenceJson, row.id);
            }
          }
        },
        { mode: 'immediate' },
      );
    } finally {
      await memoryDb.close().catch(() => undefined);
    }
  }
}

/**
 * main.db 事务失败后的补偿：把已经改指的 runs.db / memory.db 恢复回旧会话 id。
 * 两者各自是独立事务，无法随 main.db 一起回滚；补偿失败只告警——下次启动重跑
 * 时，已经指向保留会话的数据会被跳过、其余会继续改指，最终收敛。
 */
async function compensateSideStores(options: {
  mainDb: Database;
  runsDb: Database | null | undefined;
  runsBackup: RunsReassignBackup;
  provider: Pick<DatabaseProvider, 'openMemory'> | null | undefined;
  memoryBackups: readonly MemoryBackup[];
  logger?: BotDirectMigrationLogger | null;
}): Promise<void> {
  const { mainDb, runsDb, runsBackup, provider, memoryBackups, logger } = options;
  if (runsDb !== undefined && runsDb !== null && runsBackup.size > 0) {
    try {
      await restoreRuns(runsDb, runsBackup);
    } catch (error) {
      logger?.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'failed to restore runs.db conversation ids after bot direct migration rolled back',
      );
    }
  }
  if (provider !== undefined && provider !== null && memoryBackups.length > 0) {
    try {
      await restoreMemoryOrigins({ mainDb, provider, backups: memoryBackups });
    } catch (error) {
      logger?.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'failed to restore memory.db conversation ids after bot direct migration rolled back',
      );
    }
  }
}

/**
 * main.db 里的 profile_items.evidence_json 同样带 conversationId；在同一事务内
 * 把指向旧会话的值改指保留会话（SQLite / PostgreSQL 均为 TEXT 列）。
 */
async function refreshProfileEvidence(
  tx: Database,
  remap: ReadonlyMap<string, string>,
): Promise<void> {
  if (remap.size === 0) return;
  const rows = await tx
    .prepare('select id, evidence_json from profile_items')
    .all<{ id: string; evidence_json: string }>();
  if (rows.length === 0) return;
  const update = tx.prepare('update profile_items set evidence_json = ? where id = ?');
  for (const row of rows) {
    if (!row.evidence_json.includes('conversationId')) continue;
    const rewritten = rewriteEvidenceConversationIds(row.evidence_json, remap);
    if (rewritten === null) continue;
    await update.run(rewritten, row.id);
  }
}

export async function migrateBotDirectConversationsAtStartup(
  options: BotDirectMigrationOptions,
): Promise<BotDirectMigrationSummary | null> {
  const { mainDb, runsDb, provider, paths, logger } = options;
  if (await hasMarker(mainDb)) return null;

  const { groups } = await collectPairable(mainDb, logger);
  const emptySummary: BotDirectMigrationSummary = {
    pairsMigrated: 0,
    conversationsMerged: 0,
    messagesMoved: 0,
    backupFile: null,
  };
  if (groups.length === 0) {
    await writeMarker(mainDb, emptySummary, true);
    return null;
  }

  let backupFile: string | null = null;
  if (mainDb.dialect === 'sqlite') {
    backupFile = await backupMainDb(mainDb, paths, options.nowMs ?? (() => Date.now()), logger);
  }

  const remap = new Map<string, string>();
  const affectedBots = new Set<string>();
  for (const group of groups) {
    const keeper = group.rows[0]!;
    for (const row of group.rows.slice(1)) {
      remap.set(row.id, keeper.id);
    }
    for (const row of group.rows) {
      if (row.from_bot_id !== null) affectedBots.add(row.from_bot_id);
      if (row.to_bot_id !== null) affectedBots.add(row.to_bot_id);
    }
  }
  const oldIds = [...remap.keys()];
  if (oldIds.length > 0) {
    const memberRows = await allIn<{ bot_id: string }>(
      mainDb,
      'select distinct bot_id from conversation_members where conversation_id in (%IDS%)',
      oldIds,
    );
    for (const row of memberRows) affectedBots.add(row.bot_id);
  }

  const summary: BotDirectMigrationSummary = {
    pairsMigrated: 0,
    conversationsMerged: 0,
    messagesMoved: 0,
    backupFile,
  };

  let runsBackup: RunsReassignBackup = new Map();
  const memoryBackups: MemoryBackup[] = [];
  try {
    if (runsDb !== undefined && runsDb !== null) {
      runsBackup = await reassignRuns(runsDb, remap);
    }
    if (provider !== undefined && provider !== null) {
      await reassignMemoryOrigins({
        mainDb,
        provider,
        paths,
        botIds: [...affectedBots],
        remap,
        backups: memoryBackups,
      });
    }

    await mainDb.transaction(
      async (tx) => {
        for (const group of groups) {
          await applyGroup(tx, group, summary);
        }
        await refreshProfileEvidence(tx, remap);
        await writeMarker(tx, summary, true);
      },
      { mode: 'immediate' },
    );
  } catch (error) {
    // main.db 没有提交成功：把已改指的 runs.db / memory.db 改回旧会话 id。
    await compensateSideStores({
      mainDb,
      runsDb,
      runsBackup,
      provider,
      memoryBackups,
      logger,
    });
    throw error;
  }

  if (summary.pairsMigrated > 0) {
    logger?.info(
      {
        pairsMigrated: summary.pairsMigrated,
        conversationsMerged: summary.conversationsMerged,
        messagesMoved: summary.messagesMoved,
        backupFile: summary.backupFile,
      },
      'bot direct conversations migrated into persistent pairs',
    );
  }
  return summary;
}
