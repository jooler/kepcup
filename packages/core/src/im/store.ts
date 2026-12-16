import type { ImStatus, ImTransport } from '@kepcup/shared';
import type { Database } from '../data/types.js';

/**
 * IM 账号与绑定（D107，54 号文档 §3）。一个插件实例 = 一个 IM 账号（卸载级联：
 * instance_id FK ON DELETE CASCADE）；绑定独占——一个微信账号最多归属一个 Bot
 * （主键 `account_id`），`forward_enabled` 是 D111 的「同步消息到此微信」开关
 * （绑定即入站，勾选才出站，永不自动取消）。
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
   * 独占设定某账号的归属 Bot（`botIds` 长度 0 = 解除绑定，1 = 归属该 Bot）。
   *
   * 单条写入语句原子完成「移除旧归属 + 写入新归属」（主键 `account_id` 从
   * 结构上保证一个账号最多一行）：
   * - 归属为空：`DELETE`；
   * - 首次绑定：`INSERT`；
   * - 改绑到另一个 Bot：`ON CONFLICT(account_id) DO UPDATE` 覆盖 bot_id，并
   *   把同步开关 / 告警状态重置为默认态；
   * - 重复指定同一 Bot：`WHERE bot_id <> excluded.bot_id` 跳过更新，保持幂等
   *   并保留原开关状态。
   * 返回是否真的改了归属（幂等调用不写库）。
   */
  async replaceBots(accountId: string, botIds: readonly string[], now: number): Promise<boolean> {
    const next = [...new Set(botIds)];
    if (next.length > 1) {
      throw new Error('im_account_bots is exclusive: at most one bot per account');
    }
    const nextBotId = next[0] ?? null;
    if (nextBotId === null) {
      const result = await this.db
        .prepare('delete from im_account_bots where account_id = ?')
        .run(accountId);
      return result.changes > 0;
    }
    const result = await this.db
      .prepare(
        `insert into im_account_bots (account_id, bot_id, forward_enabled, forward_updated_at, alerts_paused, alert_times_json, created_at)
         values (?, ?, 0, null, 0, '[]', ?)
         on conflict(account_id) do update set
           bot_id = excluded.bot_id,
           forward_enabled = 0,
           forward_updated_at = null,
           alerts_paused = 0,
           alert_times_json = '[]',
           created_at = excluded.created_at
         where im_account_bots.bot_id <> excluded.bot_id`,
      )
      .run(accountId, nextBotId, now);
    return result.changes > 0;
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
}
