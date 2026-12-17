import { newId, type ImStatus, type ImTransport } from '@kepcup/shared';
import type { Database } from '../data/types.js';
import { isUniqueViolation } from '../data/sql-errors.js';

/**
 * IM 账号与绑定（D107，54 号文档 §3；D156 多 Bot 绑定 + 双向历史）。一个插件实例
 * = 一个 IM 账号（卸载级联：instance_id FK ON DELETE CASCADE）；同一个微信账号
 * 可以绑定多个 Bot（主键 `(account_id, bot_id)`），每条绑定有独立的
 * `forward_enabled`（D111「同步消息到此微信」：绑定即入站，勾选才出站，永不自动
 * 取消）。`im_history` 保存通道视角的双向历史（入站全文 + 出站实际发送串），
 * 供后台路由 Agent 读取与审计。
 * bot_token 不在这里——单一事实来源是实例 secrets。
 */

export interface ImAccountRecord {
  id: string;
  instanceId: string;
  transport: ImTransport;
  apiBase: string;
  label: string;
  status: ImStatus;
  lastError: string | null;
  lastInboundAt: number | null;
  lastOutboundAt: number | null;
  /** 非敏感会话元数据：ilink_bot_id、登录时间、getUpdates 游标、转发限流窗口。 */
  configJson: string;
  createdAt: number;
  updatedAt: number;
}

export interface ImBindingRecord {
  accountId: string;
  botId: string;
  forwardEnabled: boolean;
  forwardUpdatedAt: number | null;
  alertsPaused: boolean;
  alertTimes: number[];
  createdAt: number;
}

export interface ImHistoryRecord {
  id: string;
  accountId: string;
  /** 账号内单调序号（事务内从 im_accounts.history_seq 分配）。 */
  seq: number;
  direction: 'in' | 'out';
  /** 出站条目所属 Bot；入站为 null。 */
  botId: string | null;
  /** 入站 = ilink message_id；出站 = messages.id。 */
  refId: string;
  /** 入站 = 全文；出站 = 实际发送串（含前缀）。 */
  text: string;
  /** 入站行路由到的 Bot（审计 / 幂等）。 */
  routedBotId: string | null;
  createdAt: number;
}

interface AccountSqlRow {
  id: string;
  instance_id: string;
  transport: string;
  api_base: string;
  label: string;
  status: string;
  last_error: string | null;
  last_inbound_at: number | null;
  last_outbound_at: number | null;
  config_json: string;
  created_at: number;
  updated_at: number;
}

interface BindingSqlRow {
  account_id: string;
  bot_id: string;
  forward_enabled: number;
  forward_updated_at: number | null;
  alerts_paused: number;
  alert_times_json: string;
  created_at: number;
}

interface HistorySqlRow {
  id: string;
  account_id: string;
  seq: number;
  direction: string;
  bot_id: string | null;
  ref_id: string;
  text: string;
  routed_bot_id: string | null;
  created_at: number;
}

function accountFromRow(row: AccountSqlRow): ImAccountRecord {
  return {
    id: row.id,
    instanceId: row.instance_id,
    transport: row.transport as ImTransport,
    apiBase: row.api_base,
    label: row.label,
    status: row.status as ImStatus,
    lastError: row.last_error,
    lastInboundAt: row.last_inbound_at,
    lastOutboundAt: row.last_outbound_at,
    configJson: row.config_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function historyFromRow(row: HistorySqlRow): ImHistoryRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    seq: Number(row.seq),
    direction: row.direction === 'out' ? 'out' : 'in',
    botId: row.bot_id,
    refId: row.ref_id,
    text: row.text,
    routedBotId: row.routed_bot_id,
    createdAt: row.created_at,
  };
}

function bindingFromRow(row: BindingSqlRow): ImBindingRecord {
  let times: number[] = [];
  try {
    const parsed = JSON.parse(row.alert_times_json) as unknown;
    if (Array.isArray(parsed)) {
      times = parsed.filter((item): item is number => typeof item === 'number');
    }
  } catch {
    times = [];
  }
  return {
    accountId: row.account_id,
    botId: row.bot_id,
    forwardEnabled: row.forward_enabled !== 0,
    forwardUpdatedAt: row.forward_updated_at,
    alertsPaused: row.alerts_paused !== 0,
    alertTimes: times,
    createdAt: row.created_at,
  };
}

const ACCOUNT_COLUMNS = `id, instance_id, transport, api_base, label, status, last_error, last_inbound_at,
  last_outbound_at, config_json, created_at, updated_at`;
const BINDING_COLUMNS = `account_id, bot_id, forward_enabled, forward_updated_at, alerts_paused,
  alert_times_json, created_at`;
const HISTORY_COLUMNS = `id, account_id, seq, direction, bot_id, ref_id, text, routed_bot_id, created_at`;

export class ImStore {
  constructor(private readonly db: Database) {}

  async listActive(): Promise<ImAccountRecord[]> {
    const rows = (await this.db
      .prepare(`select ${ACCOUNT_COLUMNS} from im_accounts order by created_at`)
      .all()) as AccountSqlRow[];
    return rows.map(accountFromRow);
  }

  /**
   * `PluginSummary.instanceCounts.im` 的口径：im 账号全部挂实例（无遗留账号），
   * 按归属本插件的活跃实例行计数。
   */
  async countActiveForPlugin(pluginId: string): Promise<number> {
    const row = (await this.db
      .prepare(
        `select count(*) as n from im_accounts
         where instance_id in (select id from plugin_instances where plugin_id = ? and kind = 'im')`,
      )
      .get(pluginId)) as { n: number };
    return row.n;
  }

  /** 一个插件实例落地的账号 id（materializer 拆除 / 更新时定位）；无则 null。 */
  async idByInstance(instanceId: string): Promise<string | null> {
    const row = (await this.db
      .prepare('select id from im_accounts where instance_id = ? limit 1')
      .get(instanceId)) as { id: string } | undefined;
    return row === undefined ? null : row.id;
  }

  async get(id: string): Promise<ImAccountRecord | null> {
    const row = (await this.db
      .prepare(`select ${ACCOUNT_COLUMNS} from im_accounts where id = ?`)
      .get(id)) as AccountSqlRow | undefined;
    return row === undefined ? null : accountFromRow(row);
  }

  async insert(row: ImAccountRecord): Promise<void> {
    await this.db
      .prepare(
        `insert into im_accounts (
           id, instance_id, transport, api_base, label, status, last_error, last_inbound_at,
           last_outbound_at, config_json, created_at, updated_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.instanceId,
        row.transport,
        row.apiBase,
        row.label,
        row.status,
        row.lastError,
        row.lastInboundAt,
        row.lastOutboundAt,
        row.configJson,
        row.createdAt,
        row.updatedAt,
      );
  }

  /** 局部更新；只写给出的列。 */
  async patch(
    id: string,
    patch: Partial<
      Pick<
        ImAccountRecord,
        | 'label'
        | 'status'
        | 'lastError'
        | 'lastInboundAt'
        | 'lastOutboundAt'
        | 'configJson'
        | 'updatedAt'
      >
    >,
  ): Promise<void> {
    const columns: Record<string, unknown> = {
      label: patch.label,
      status: patch.status,
      last_error: patch.lastError,
      last_inbound_at: patch.lastInboundAt,
      last_outbound_at: patch.lastOutboundAt,
      config_json: patch.configJson,
      updated_at: patch.updatedAt,
    };
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [column, value] of Object.entries(columns)) {
      if (value !== undefined) {
        sets.push(`${column} = ?`);
        values.push(value);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    await this.db.prepare(`update im_accounts set ${sets.join(', ')} where id = ?`).run(...values);
  }

  async delete(id: string): Promise<void> {
    await this.db.prepare('delete from im_accounts where id = ?').run(id);
  }

  // --- 绑定 -----------------------------------------------------------------------

  async bindings(accountId: string): Promise<ImBindingRecord[]> {
    const rows = (await this.db
      .prepare(
        `select ${BINDING_COLUMNS} from im_account_bots where account_id = ? order by created_at`,
      )
      .all(accountId)) as BindingSqlRow[];
    return rows.map(bindingFromRow);
  }

  async bindingsForBot(botId: string): Promise<ImBindingRecord[]> {
    const rows = (await this.db
      .prepare(
        `select ${BINDING_COLUMNS} from im_account_bots where bot_id = ? order by created_at`,
      )
      .all(botId)) as BindingSqlRow[];
    return rows.map(bindingFromRow);
  }

  /**
   * D156 以完整绑定集合覆盖某账号的绑定（diff）：
   * - 不在集合里的行删除；
   * - 新集合里的新 Bot 插入默认态（forward_enabled=0、alerts_paused=0、新 created_at）；
   * - 仍绑定的行原样保留（`forward_enabled` / `forward_updated_at` / 告警状态 /
   *   `created_at` 都不动），重复指定同一集合是幂等的。
   * 返回是否真的改了绑定集合。
   */
  async replaceBots(accountId: string, botIds: readonly string[], now: number): Promise<boolean> {
    const next = [...new Set(botIds)];
    const wanted = new Set(next);
    return await this.db.transaction(
      async (tx) => {
        // 串行化同账号的并发替换（审查 M2）：PostgreSQL 对 im_accounts 行加锁，
        // 后到事务排队后再读集合；否则两个并发 setBots 会基于同一旧快照得出并集。
        // SQLite 由 BEGIN IMMEDIATE 写锁 / 单连接事务排队。
        const lockSql =
          tx.dialect === 'postgres'
            ? 'select id from im_accounts where id = ? for update'
            : 'select id from im_accounts where id = ?';
        await tx.prepare(lockSql).get(accountId);
        const rows = (await tx
          .prepare('select bot_id from im_account_bots where account_id = ?')
          .all(accountId)) as Array<{ bot_id: string }>;
        const existing = new Set(rows.map((row) => row.bot_id));
        let changed = false;
        for (const botId of existing) {
          if (wanted.has(botId)) continue;
          await tx
            .prepare('delete from im_account_bots where account_id = ? and bot_id = ?')
            .run(accountId, botId);
          changed = true;
        }
        for (const botId of next) {
          if (existing.has(botId)) continue;
          await tx
            .prepare(
              `insert into im_account_bots (account_id, bot_id, forward_enabled, forward_updated_at, alerts_paused, alert_times_json, created_at)
               values (?, ?, 0, null, 0, '[]', ?)`,
            )
            .run(accountId, botId, now);
          changed = true;
        }
        return changed;
      },
      { mode: 'immediate' },
    );
  }

  /**
   * D111 开关写入。返回是否真的改了值（幂等调用不更新 forward_updated_at）。
   * 条件更新以 `bot_id` 为守卫：归属已转走（并发切换）时影响 0 行、返回 false。
   */
  async setForward(
    accountId: string,
    botId: string,
    enabled: boolean,
    now: number,
  ): Promise<boolean> {
    const value = enabled ? 1 : 0;
    const result = await this.db
      .prepare(
        `update im_account_bots set forward_enabled = ?, forward_updated_at = ?
         where account_id = ? and bot_id = ? and forward_enabled <> ?`,
      )
      .run(value, now, accountId, botId, value);
    return result.changes > 0;
  }

  async setAlertState(
    accountId: string,
    botId: string,
    paused: boolean,
    times: readonly number[],
  ): Promise<void> {
    await this.db
      .prepare(
        'update im_account_bots set alerts_paused = ?, alert_times_json = ? where account_id = ? and bot_id = ?',
      )
      .run(paused ? 1 : 0, JSON.stringify(times), accountId, botId);
  }

  async deleteBindingsForBot(botId: string): Promise<number> {
    return (await this.db.prepare('delete from im_account_bots where bot_id = ?').run(botId))
      .changes;
  }

  async deleteBindings(accountId: string): Promise<void> {
    await this.db.prepare('delete from im_account_bots where account_id = ?').run(accountId);
  }

  // --- 通道双向历史（D156） ----------------------------------------------------------

  /**
   * 追加一条历史：`(account_id, direction, ref_id)` 已存在时幂等返回 null（不推进
   * 序号）；否则事务内推进 `im_accounts.history_seq` 并写入。
   */
  async appendHistory(input: {
    accountId: string;
    direction: 'in' | 'out';
    botId?: string | null;
    refId: string;
    text: string;
    routedBotId?: string | null;
    now: number;
  }): Promise<ImHistoryRecord | null> {
    try {
      return await this.db.transaction(
        async (tx) => {
          const existing = (await tx
            .prepare(
              `select ${HISTORY_COLUMNS} from im_history where account_id = ? and direction = ? and ref_id = ? limit 1`,
            )
            .get(input.accountId, input.direction, input.refId)) as HistorySqlRow | undefined;
          if (existing !== undefined) return null;
          // 原子分配序号（审查 M2）：UPDATE ... RETURNING 由数据库串行化——PostgreSQL
          // 对 im_accounts 行加锁（并发事务排队，不会两个事务读到同一旧值），SQLite 由
          // 写事务串行。之前「先 SELECT 再 +1 UPDATE」在 PG read committed 下会撞
          // UNIQUE(account_id, seq)。
          const allocated = (await tx
            .prepare(
              'update im_accounts set history_seq = history_seq + 1 where id = ? returning history_seq',
            )
            .all(input.accountId)) as Array<{ history_seq: number | string }>;
          if (allocated.length === 0) return null;
          const seq = Number(allocated[0]!.history_seq);
          const record: ImHistoryRecord = {
            id: newId('imh'),
            accountId: input.accountId,
            seq,
            direction: input.direction,
            botId: input.botId ?? null,
            refId: input.refId,
            text: input.text,
            routedBotId: input.routedBotId ?? null,
            createdAt: input.now,
          };
          await tx
            .prepare(
              `insert into im_history (${HISTORY_COLUMNS}) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              record.id,
              record.accountId,
              record.seq,
              record.direction,
              record.botId,
              record.refId,
              record.text,
              record.routedBotId,
              record.createdAt,
            );
          return record;
        },
        { mode: 'immediate' },
      );
    } catch (error) {
      // 并发写同一 (account, direction, ref) 时唯一键兜底：事务整体回滚（含 seq 自增），
      // 幂等返回 null（与「已有行优先」语义一致）。
      if (isUniqueViolation(error, this.db.dialect)) return null;
      throw error;
    }
  }

  async historyByRef(
    accountId: string,
    direction: 'in' | 'out',
    refId: string,
    db: Database = this.db,
  ): Promise<ImHistoryRecord | null> {
    const row = (await db
      .prepare(
        `select ${HISTORY_COLUMNS} from im_history where account_id = ? and direction = ? and ref_id = ? limit 1`,
      )
      .get(accountId, direction, refId)) as HistorySqlRow | undefined;
    return row === undefined ? null : historyFromRow(row);
  }

  /**
   * 最近 `maxRows` 条历史（seq 升序返回），窗口起点对齐到轮边界（审查建议 ③）：
   * 固定行数窗口会把一轮的 in/out 或同一块切半，导致最近轮计数与翻页游标偏差。
   */
  async recentHistory(accountId: string, maxRows = 500): Promise<ImHistoryRecord[]> {
    const rows = await this.#historyWindow(accountId, maxRows, undefined);
    return rows.map(historyFromRow);
  }

  /** `beforeSeq` 之前最近的 `maxRows` 条历史（seq 升序返回），窗口起点对齐到轮边界。 */
  async historyBefore(
    accountId: string,
    beforeSeq: number,
    maxRows = 500,
  ): Promise<ImHistoryRecord[]> {
    const rows = await this.#historyWindow(accountId, maxRows, beforeSeq);
    return rows.map(historyFromRow);
  }

  /**
   * 取一页历史（seq 升序），起点落在轮起点上：一条 `in` 且它前一条是 `out`
   * （或对话起点 seq=1）。窗口内没有轮起点（整页都是同一轮的中段）时扩张窗口
   * 再取（有界 4 倍），最多退到对话起点。
   */
  async #historyWindow(
    accountId: string,
    maxRows: number,
    beforeSeq: number | undefined,
  ): Promise<HistorySqlRow[]> {
    let limit = maxRows;
    let lastAsc: HistorySqlRow[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const rows = (beforeSeq === undefined
        ? await this.db
            .prepare(
              `select ${HISTORY_COLUMNS} from im_history where account_id = ? order by seq desc limit ?`,
            )
            .all(accountId, limit)
        : await this.db
            .prepare(
              `select ${HISTORY_COLUMNS} from im_history where account_id = ? and seq < ? order by seq desc limit ?`,
            )
            .all(accountId, beforeSeq, limit)) as HistorySqlRow[];
      if (rows.length === 0) return [];
      const asc = [...rows].reverse();
      lastAsc = asc;
      // 窗口最旧一条的前一条（用于判断窗口起点是否正好是轮起点）。
      const oldestSeq = Number(asc[0]!.seq);
      const prev = (await this.db
        .prepare(
          'select direction from im_history where account_id = ? and seq < ? order by seq desc limit 1',
        )
        .get(accountId, oldestSeq)) as { direction: string } | undefined;
      let prevDirection: string | null = prev === undefined ? null : prev.direction;
      for (let index = 0; index < asc.length; index++) {
        const row = asc[index]!;
        if (row.direction === 'in' && (prevDirection === null || prevDirection === 'out')) {
          return asc.slice(index);
        }
        prevDirection = row.direction;
      }
      // 整页都在同一轮里（或全是 out）：没到对话起点就继续往前扩窗。
      if (prev === undefined) return asc;
      limit *= 2;
    }
    return lastAsc;
  }

  /** 是否还有比 `beforeSeq` 更早的历史（翻页提示）。 */
  async hasHistoryBefore(accountId: string, beforeSeq: number): Promise<boolean> {
    const row = await this.db
      .prepare('select 1 from im_history where account_id = ? and seq < ? limit 1')
      .get(accountId, beforeSeq);
    return row !== undefined;
  }

  /**
   * 原子占位路由结果（审查 M3 / I2）：仅当 `routed_bot_id` 为空时写入。
   * 返回 true = 本次占位成功；false = 已被并发投递占位或已经路由过。
   *
   * 传入事务句柄 `db` 时与 im_alert 作业入队同一事务（要么同时在要么同时不在）；
   * 事务回滚即撤销占位，不再有「占位后单独释放」的窗口。
   */
  async claimHistoryRouted(
    accountId: string,
    direction: 'in' | 'out',
    refId: string,
    botId: string,
    db: Database = this.db,
  ): Promise<boolean> {
    const result = await db
      .prepare(
        `update im_history set routed_bot_id = ?
         where account_id = ? and direction = ? and ref_id = ? and routed_bot_id is null`,
      )
      .run(botId, accountId, direction, refId);
    return result.changes > 0;
  }
}
