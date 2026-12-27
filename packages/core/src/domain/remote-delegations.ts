import {
  AppError,
  type DelegationIntent,
  type RemoteDelegation,
  type RemoteDelegationDirection,
  type RemoteDelegationStatus,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';

/**
 * 团队端跨实例委派账本（main 0097 `remote_delegations`，本地 Bot ↔ 团队服务器
 * Bot 双向共用；桌面端库中空置）。id = 发起侧 requestId（幂等键）：正向下桌面
 * 本地 delegation id，反向下团队端新建的请求 id。团队端本地 `delegations` 行对
 * 远程不落 `awaiting_tasks`，该状态只记在本表。
 */
interface RemoteDelegationRow {
  id: string;
  direction: string;
  principal_id: string;
  from_bot_id: string;
  from_bot_name: string;
  from_conversation_id: string | null;
  to_bot_id: string;
  to_bot_name: string;
  task_text: string;
  intent: string;
  status: string;
  conversation_id: string | null;
  run_id: string | null;
  task_ids_json: string | null;
  result_excerpt: string | null;
  error_text: string | null;
  cancel_requested: 0 | 1;
  local_terminal_ack: 0 | 1;
  local_delegation_id: string | null;
  target_connection_id: string | null;
  created_at: number;
  updated_at: number;
}

const REMOTE_STATUSES: ReadonlySet<string> = new Set([
  'working',
  'awaiting_tasks',
  'completed',
  'failed',
  'cancelled',
]);

const ACTIVE_STATUSES: readonly RemoteDelegationStatus[] = ['working', 'awaiting_tasks'];
const ACTIVE_SQL = "('working', 'awaiting_tasks')";

function parseDirection(value: string): RemoteDelegationDirection {
  return value === 'outbound' ? 'outbound' : 'inbound';
}

function parseIntent(value: string): DelegationIntent {
  return value === 'question' || value === 'fyi' ? value : 'request';
}

function parseStatus(value: string): RemoteDelegationStatus {
  return REMOTE_STATUSES.has(value) ? (value as RemoteDelegationStatus) : 'working';
}

function parseTaskIds(json: string | null): string[] {
  if (json === null) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function rowToRemoteDelegation(row: RemoteDelegationRow): RemoteDelegation {
  return {
    id: row.id,
    direction: parseDirection(row.direction),
    principalId: row.principal_id,
    fromBotId: row.from_bot_id,
    fromBotName: row.from_bot_name,
    fromConversationId: row.from_conversation_id,
    toBotId: row.to_bot_id,
    toBotName: row.to_bot_name,
    taskText: row.task_text,
    intent: parseIntent(row.intent),
    status: parseStatus(row.status),
    conversationId: row.conversation_id,
    runId: row.run_id,
    taskIds: parseTaskIds(row.task_ids_json),
    resultExcerpt: row.result_excerpt,
    errorText: row.error_text,
    cancelRequested: row.cancel_requested === 1,
    localTerminalAck: row.local_terminal_ack === 1,
    localDelegationId: row.local_delegation_id,
    targetConnectionId: row.target_connection_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateRemoteDelegationInput {
  /** = 发起侧 requestId（幂等键）。 */
  id: string;
  direction: RemoteDelegationDirection;
  principalId: string;
  fromBotId: string;
  fromBotName: string;
  fromConversationId?: string | null;
  toBotId: string;
  toBotName: string;
  taskText: string;
  intent?: DelegationIntent;
  status?: RemoteDelegationStatus;
  conversationId?: string | null;
  runId?: string | null;
  taskIds?: string[];
  resultExcerpt?: string | null;
  errorText?: string | null;
  localDelegationId?: string | null;
  targetConnectionId?: string | null;
}

export interface RemoteDelegationPatch {
  conversationId?: string | null;
  runId?: string | null;
  taskIds?: string[];
  resultExcerpt?: string | null;
  errorText?: string | null;
  cancelRequested?: boolean;
  localTerminalAck?: boolean;
  localDelegationId?: string | null;
  targetConnectionId?: string | null;
}

export interface ListRemoteDelegationsOptions {
  direction?: RemoteDelegationDirection;
  statuses?: readonly RemoteDelegationStatus[];
  limit?: number;
}

export class RemoteDelegationsService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  /**
   * 幂等写入：同一 id（requestId）已存在时原样返回既有行（不覆盖状态 / 结果），
   * 供重复事件 / 断线重连对账使用。
   */
  async insert(
    input: CreateRemoteDelegationInput,
    db: Database = this.db,
  ): Promise<RemoteDelegation> {
    const now = this.clock.now();
    await db
      .prepare(
        `insert into remote_delegations
           (id, direction, principal_id, from_bot_id, from_bot_name, from_conversation_id,
            to_bot_id, to_bot_name, task_text, intent, status, conversation_id, run_id,
            task_ids_json, result_excerpt, error_text, local_delegation_id, target_connection_id,
            created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(id) do nothing`,
      )
      .run(
        input.id,
        input.direction,
        input.principalId,
        input.fromBotId,
        input.fromBotName,
        input.fromConversationId ?? null,
        input.toBotId,
        input.toBotName,
        input.taskText,
        input.intent ?? 'request',
        input.status ?? 'working',
        input.conversationId ?? null,
        input.runId ?? null,
        JSON.stringify(input.taskIds ?? []),
        input.resultExcerpt ?? null,
        input.errorText ?? null,
        input.localDelegationId ?? null,
        input.targetConnectionId ?? null,
        now,
        now,
      );
    const row = await this.getById(input.id, db);
    if (row === null) {
      throw new AppError('INTERNAL', `远程委派账本写入失败：${input.id}`);
    }
    return row;
  }

  async getById(id: string, db: Database = this.db): Promise<RemoteDelegation | null> {
    const row = (await db.prepare('select * from remote_delegations where id = ?').get(id)) as
      RemoteDelegationRow | undefined;
    return row ? rowToRemoteDelegation(row) : null;
  }

  async listByPrincipal(
    principalId: string,
    options: ListRemoteDelegationsOptions = {},
    db: Database = this.db,
  ): Promise<RemoteDelegation[]> {
    const clauses = ['principal_id = ?'];
    const params: unknown[] = [principalId];
    if (options.direction !== undefined) {
      clauses.push('direction = ?');
      params.push(options.direction);
    }
    if (options.statuses !== undefined) {
      if (options.statuses.length === 0) return [];
      clauses.push(`status in (${options.statuses.map(() => '?').join(', ')})`);
      params.push(...options.statuses);
    }
    let sql = `select * from remote_delegations where ${clauses.join(' and ')} order by created_at, id`;
    if (options.limit !== undefined) {
      sql += ' limit ?';
      params.push(options.limit);
    }
    const rows = (await db.prepare(sql).all(...params)) as RemoteDelegationRow[];
    return rows.map(rowToRemoteDelegation);
  }

  /** 活跃账本行（团队端启动 / 重连恢复用；可按方向过滤）。 */
  async listActive(
    direction?: RemoteDelegationDirection,
    db: Database = this.db,
  ): Promise<RemoteDelegation[]> {
    const rows =
      direction === undefined
        ? await db
            .prepare(
              `select * from remote_delegations where status in ${ACTIVE_SQL} order by created_at, id`,
            )
            .all()
        : await db
            .prepare(
              `select * from remote_delegations where direction = ? and status in ${ACTIVE_SQL} order by created_at, id`,
            )
            .all(direction);
    return (rows as RemoteDelegationRow[]).map(rowToRemoteDelegation);
  }

  #patchColumns(patch: RemoteDelegationPatch): { sets: string[]; params: unknown[] } {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.conversationId !== undefined) {
      sets.push('conversation_id = ?');
      params.push(patch.conversationId);
    }
    if (patch.runId !== undefined) {
      sets.push('run_id = ?');
      params.push(patch.runId);
    }
    if (patch.taskIds !== undefined) {
      sets.push('task_ids_json = ?');
      params.push(JSON.stringify(patch.taskIds));
    }
    if (patch.resultExcerpt !== undefined) {
      sets.push('result_excerpt = ?');
      params.push(patch.resultExcerpt);
    }
    if (patch.errorText !== undefined) {
      sets.push('error_text = ?');
      params.push(patch.errorText);
    }
    if (patch.cancelRequested !== undefined) {
      sets.push('cancel_requested = ?');
      params.push(patch.cancelRequested ? 1 : 0);
    }
    if (patch.localTerminalAck !== undefined) {
      sets.push('local_terminal_ack = ?');
      params.push(patch.localTerminalAck ? 1 : 0);
    }
    if (patch.localDelegationId !== undefined) {
      sets.push('local_delegation_id = ?');
      params.push(patch.localDelegationId);
    }
    if (patch.targetConnectionId !== undefined) {
      sets.push('target_connection_id = ?');
      params.push(patch.targetConnectionId);
    }
    return { sets, params };
  }

  /** 无条件更新状态并合并补丁列；行不存在时返回 null。 */
  async updateStatus(
    id: string,
    status: RemoteDelegationStatus,
    patch: RemoteDelegationPatch = {},
    db: Database = this.db,
  ): Promise<RemoteDelegation | null> {
    const built = this.#patchColumns(patch);
    const sets = ['status = ?', 'updated_at = ?', ...built.sets];
    const params: unknown[] = [status, this.clock.now(), ...built.params];
    await db
      .prepare(`update remote_delegations set ${sets.join(', ')} where id = ?`)
      .run(...params, id);
    // 区分「未命中」（行不存在 → null）与「无变化」（行存在但本次写未命中任何
    // 差异 → 返回当前行）：统一按存在性回读，不把幂等无变化当作不存在。
    return await this.getById(id, db);
  }

  /**
   * 只更新补丁列（不碰 status / 终态不倒退）：并发推进与关联字段同步互不覆盖。
   * 行不存在时返回 null。
   */
  async patch(
    id: string,
    patch: RemoteDelegationPatch,
    db: Database = this.db,
  ): Promise<RemoteDelegation | null> {
    const built = this.#patchColumns(patch);
    if (built.sets.length === 0) return await this.getById(id, db);
    const sets = [...built.sets, 'updated_at = ?'];
    const params: unknown[] = [...built.params, this.clock.now()];
    await db
      .prepare(`update remote_delegations set ${sets.join(', ')} where id = ?`)
      .run(...params, id);
    return await this.getById(id, db);
  }

  /**
   * 条件状态转移（`where id = ? and status in (...)`）：只有当前状态在 `from`
   * 里才写入，返回命中后的行；未命中（已终态 / 并发被推进 / 行不存在）返回 null。
   * 团队端所有「读 → 判断 → 写」路径用它保证终态单向不可倒退、并发不互盖。
   */
  async transitionStatus(
    id: string,
    from: readonly RemoteDelegationStatus[],
    status: RemoteDelegationStatus,
    patch: RemoteDelegationPatch = {},
    db: Database = this.db,
  ): Promise<RemoteDelegation | null> {
    if (from.length === 0) return null;
    const built = this.#patchColumns(patch);
    const sets = ['status = ?', 'updated_at = ?', ...built.sets];
    const params: unknown[] = [status, this.clock.now(), ...built.params];
    const placeholders = from.map(() => '?').join(', ');
    const result = await db
      .prepare(
        `update remote_delegations set ${sets.join(', ')} where id = ? and status in (${placeholders})`,
      )
      .run(...params, id, ...from);
    if (result.changes === 0) return null;
    return await this.getById(id, db);
  }

  /** 置 / 清取消请求标记（团队端取消 -> 反向下行 cancel；离线时由 pending 补达）。 */
  async setCancelRequested(
    id: string,
    requested = true,
    db: Database = this.db,
  ): Promise<RemoteDelegation | null> {
    await db
      .prepare('update remote_delegations set cancel_requested = ?, updated_at = ? where id = ?')
      .run(requested ? 1 : 0, this.clock.now(), id);
    // 未命中（行不存在）→ null；无变化（行存在）→ 返回当前行：按存在性回读。
    return await this.getById(id, db);
  }

  /** 标记桌面已确认终态（终态事件已被本地接受，避免重复唤醒团队 Bot）。 */
  async setLocalTerminalAck(
    id: string,
    acked = true,
    db: Database = this.db,
  ): Promise<RemoteDelegation | null> {
    await db
      .prepare('update remote_delegations set local_terminal_ack = ?, updated_at = ? where id = ?')
      .run(acked ? 1 : 0, this.clock.now(), id);
    // 未命中（行不存在）→ null；无变化（行存在）→ 返回当前行：按存在性回读。
    return await this.getById(id, db);
  }

  /** 活跃状态列表（供调用方按需复用）。 */
  static activeStatuses(): readonly RemoteDelegationStatus[] {
    return ACTIVE_STATUSES;
  }
}
