import {
  AppError,
  BUILTIN_ENGINE,
  newId,
  runStepSchema,
  type LoopType,
  type Run,
  type RunIsolation,
  type RunStatus,
  type RunStep,
  type RunStepType,
  type SetupRequirement,
  type TriggerReason,
  type WorkflowLastRun,
  type WorkflowRunHistoryItem,
  type WorkflowsRunsOutput,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import {
  collectRequestPayloadPathsForRuns,
  storedRequestPayloadPath,
  type RunRequestPayloadStore,
  type StoredRequestPayloadRef,
} from '../infra/run-payload-store.js';
import { sqlJsonArrayLength, sqlJsonText, sqlLikeInsensitive, sqlStrPos } from './dialect.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';

interface RunRow {
  id: string;
  bot_id: string | null;
  conversation_id: string | null;
  loop_type: LoopType;
  status: RunStatus;
  trigger_reason: TriggerReason | null;
  background: number;
  trigger_message_ids_json: string;
  episode_id: string | null;
  episode_hop: number | null;
  parent_run_id: string | null;
  engine: string;
  agent_session_id: string | null;
  provider: string | null;
  model: string | null;
  output_message_ids_json: string;
  summary: string | null;
  last_progress: string | null;
  continued_from_run_ids_json: string | null;
  error_json: string | null;
  task_title: string | null;
  task_writes: number | null;
  task_cwd: string | null;
  task_write_domains: string | null;
  task_capabilities: string | null;
  task_isolation: string | null;
  task_worktree_path: string | null;
  task_worktree_base: string | null;
  task_retry_attempts: number;
  task_retry_at: number | null;
  origin_run_id: string | null;
  result_consumed_at: number | null;
  awaiting_input: number;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  principal_id: string | null;
}

/**
 * 非终态 run 状态（进行中）：与 `TerminalRunStatus` 互斥穷尽 `RunStatus`。
 * 导出给跨包消费方（team-server 按可见会话重算任务计数）共用同一口径，
 * 避免各处硬编码状态列表后随枚举扩展静默漂移。
 */
export const ACTIVE_RUN_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'waiting_lease',
] as const;
/** 终态 run 状态（已完成）：与 {@link ACTIVE_RUN_STATUSES} 互斥穷尽。 */
export const TERMINAL_RUN_STATUSES = ['completed', 'failed', 'cancelled', 'interrupted'] as const;
const statusSqlList = (statuses: readonly string[]): string =>
  `(${statuses.map((status) => `'${status}'`).join(', ')})`;
const ACTIVE_STATUSES_SQL = statusSqlList(ACTIVE_RUN_STATUSES);
const TERMINAL_STATUSES_SQL = statusSqlList(TERMINAL_RUN_STATUSES);

interface StepRow {
  id: string;
  run_id: string;
  seq: number;
  type: RunStep['type'];
  payload_json: string | null;
  created_at: number;
}

/**
 * 单条 request 载荷的读取上限。正常请求经 stripImageBlocks 脱敏后只有文本与
 * 工具定义（几十 KB 级）；历史脏数据（未脱敏的 base64 图片）可能有几十 MB，
 * 读取时直接替换成占位，避免 JSON.parse 把 core 堆打爆。
 */
const MAX_REQUEST_STEP_PAYLOAD_CHARS = 2_000_000;

/**
 * 读 run_steps 的统一列投影：超限的 request 行在 SQL 侧就返回 NULL，不把巨型
 * 字符串搬进 JS（megabytes 级的 payload 在 JS 侧解析会占用数倍内存）。
 */
const STEP_SELECT_COLUMNS = `id, run_id, seq, type, created_at,
  case when type = 'request' and length(payload_json) > ${MAX_REQUEST_STEP_PAYLOAD_CHARS}
       then null else payload_json end as payload_json`;

const STEPS_EXCEPT_REQUEST: readonly RunStepType[] = [
  'assistant',
  'tool_call',
  'tool_result',
  'steer',
  'progress',
  'system',
];

export interface StepsForOptions {
  /** false = 只读非 request 步骤（摘要 / 时序 / 展示不需要完整模型请求）。 */
  includeRequest?: boolean;
}

/** One `run_steps` row → domain step (payload parsed once; local refs hydrated). */
function stepRowToRunStep(row: StepRow, requestPayloadStore?: RunRequestPayloadStore): RunStep {
  let payload: unknown;
  if (row.payload_json === null) {
    payload = { omitted: true, note: '请求载荷过大，已省略' };
  } else {
    payload = JSON.parse(row.payload_json) as unknown;
    if (row.type === 'request' && requestPayloadStore !== undefined) {
      let storedPath = storedRequestPayloadPath(payload);
      const seen = new Set<string>();
      // 正常只有一层引用；容忍历史嵌套引用但限制深度防环。
      for (let depth = 0; storedPath !== null && depth < 4 && !seen.has(storedPath); depth += 1) {
        seen.add(storedPath);
        const text = requestPayloadStore.readText(storedPath);
        if (text === null) {
          payload = { localPayload: { path: storedPath }, unavailable: true };
          storedPath = null;
          break;
        }
        try {
          payload = JSON.parse(text) as unknown;
        } catch {
          payload = { localPayload: { path: storedPath }, invalid: true };
          storedPath = null;
          break;
        }
        storedPath = storedRequestPayloadPath(payload);
      }
      if (storedPath !== null) {
        payload = { localPayload: { path: storedPath }, unavailable: true };
      }
    }
  }
  return {
    id: row.id,
    runId: row.run_id,
    seq: row.seq,
    type: row.type,
    payload,
    createdAt: row.created_at,
  };
}

/** error_json 落盘形态：错误文案 + 结构化的设置前置需求（docs/design/18-inline-setup.md）。 */
interface RunErrorJson {
  message?: string;
  setup?: SetupRequirement;
  /** 机器可读原因（W3：`permission_revoked`）。 */
  reason?: string;
  /** 用户已关闭失败横幅 / 设置卡，刷新后不再恢复。 */
  dismissed?: boolean;
}

/**
 * error_json 的下一个值：error / setup 任一被补丁触及即整体重写（未触及的
 * 一侧沿用已存值）；两者都未触及且本无错误时保持 null（不无中生有）。
 */
function nextErrorJson(
  patch: {
    error?: string | null;
    setup?: SetupRequirement;
    errorReason?: string | null;
    failureDismissed?: boolean;
  },
  existing: Run,
): string | null {
  const reason =
    (patch.errorReason !== undefined ? patch.errorReason : existing.errorReason) ?? null;
  const dismissed =
    patch.failureDismissed !== undefined
      ? patch.failureDismissed
      : existing.failureDismissed === true;
  const withMeta = (json: RunErrorJson): string => {
    const next: RunErrorJson = { ...json };
    if (reason !== null) next.reason = reason;
    if (dismissed) next.dismissed = true;
    return JSON.stringify(next);
  };
  if (patch.error === undefined && patch.setup === undefined) {
    if (existing.error !== null) {
      return withMeta(
        existing.setup !== null
          ? { message: existing.error, setup: existing.setup }
          : { message: existing.error },
      );
    }
    if (!dismissed) return null;
    const body: RunErrorJson = {};
    if (existing.setup !== null) body.setup = existing.setup;
    return withMeta(body);
  }
  const message = (patch.error !== undefined ? patch.error : existing.error) ?? '';
  const setup = patch.setup ?? existing.setup ?? null;
  // 显式清空（error: null / ''）且无 setup：整段移除，不留 `{"message":""}` 空壳。
  if (message === '' && setup === null) return null;
  return withMeta(setup !== null ? { message, setup } : { message });
}

/** `runs.task_capabilities`（JSON 字符串数组，D91）；NULL / 损坏 = 未声明（null）。 */
function parseCapabilities(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.every((id) => typeof id === 'string')
      ? (parsed as string[])
      : null;
  } catch {
    return null;
  }
}

/** `runs.task_write_domains` (JSON string[], D123). NULL = undeclared; a
 * non-NULL value that cannot be parsed is reported so enforcement fails
 * closed instead of silently widening to the whole cwd. */
function parseWriteDomains(raw: string | null): {
  domains: string[] | null;
  corrupt: boolean;
} {
  if (raw === null) return { domains: null, corrupt: false };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      parsed.some((pattern) => typeof pattern !== 'string')
    ) {
      return { domains: null, corrupt: true };
    }
    return { domains: parsed as string[], corrupt: false };
  } catch {
    return { domains: null, corrupt: true };
  }
}

function rowToRun(row: RunRow): Run {
  const error = row.error_json ? (JSON.parse(row.error_json) as RunErrorJson) : null;
  const writeDomains = parseWriteDomains(row.task_write_domains);
  return {
    id: row.id,
    botId: row.bot_id,
    conversationId: row.conversation_id,
    loopType: row.loop_type,
    status: row.status,
    triggerReason: row.trigger_reason,
    background: row.background === 1,
    triggerMessageIds: JSON.parse(row.trigger_message_ids_json) as string[],
    episodeId: row.episode_id,
    episodeHop: row.episode_hop,
    parentRunId: row.parent_run_id,
    engine: row.engine,
    agentSessionId: row.agent_session_id,
    provider: row.provider,
    model: row.model,
    outputMessageIds: JSON.parse(row.output_message_ids_json) as string[],
    summary: row.summary,
    lastProgress: row.last_progress ?? null,
    continuedFromRunIds:
      row.continued_from_run_ids_json !== null
        ? (JSON.parse(row.continued_from_run_ids_json) as string[])
        : [],
    error: error?.message ?? null,
    setup: error?.setup ?? null,
    errorReason: error?.reason ?? null,
    ...(error?.dismissed === true ? { failureDismissed: true } : {}),
    taskTitle: row.task_title,
    taskWrites: row.task_writes === null ? null : row.task_writes === 1,
    taskCwd: row.task_cwd,
    taskWriteDomains: writeDomains.domains,
    ...(writeDomains.corrupt ? { taskWriteDomainsCorrupt: true } : {}),
    taskCapabilities: parseCapabilities(row.task_capabilities),
    // D140: a bad isolation value reads as null (fail-open to "not isolated";
    // W5's gateway branch treats only 'worktree' specially).
    isolation: row.task_isolation === 'worktree' ? 'worktree' : null,
    worktreePath: row.task_worktree_path,
    worktreeBase: row.task_worktree_base,
    taskRetryAttempts: row.task_retry_attempts,
    taskRetryAt: row.task_retry_at,
    originRunId: row.origin_run_id,
    resultConsumedAt: row.result_consumed_at,
    awaitingInput: row.awaiting_input === 1,
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

/**
 * One source part of a supervisor turn's trigger batch as stored on its run
 * (`trigger_parts_json`, D75 审查 L3): enough to rebuild the batch on retry.
 */
export interface StoredTriggerPart {
  reason: TriggerReason;
  messageIds: string[];
  extraAttributes?: Record<string, string | number>;
}

/** runs.db persistence: run rows and their (redacted) steps. */
export class RunsService {
  /** LRU cap for {@link principalOf} lookups (62.11 C7). */
  static readonly #PRINCIPAL_CACHE_MAX = 512;
  readonly #principalCache = new Map<string, string | null>();

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    /**
     * Logs every transition into `failed`, whatever the loop (turn / task /
     * reflection / summary …): run.error is otherwise only in runs.db and the
     * failure banner, never in the log or the dev terminal.
     */
    private readonly logger?: Pick<CoreLogger, 'warn'>,
    /**
     * Local-file store for `run_steps.request` payloads (writes on append, reads
     * back transparently on stepsFor / stepsPage). Optional: unit tests without a
     * data home keep the legacy inline payload path.
     */
    private readonly requestPayloadStore?: RunRequestPayloadStore,
  ) {}

  async create(input: {
    botId: string | null;
    conversationId: string | null;
    loopType: LoopType;
    triggerReason: TriggerReason | null;
    triggerMessageIds: string[];
    /** D153: run-level background transaction (silent towards the user; default false). */
    background?: boolean;
    episodeId?: string | null;
    episodeHop?: number | null;
    /** SubAgent ownership (D66/D67): the delegating parent run, sub runs only. */
    parentRunId?: string | null;
    provider?: string | null;
    model?: string | null;
    /** D72: 'builtin' (default) | 'agent:{id}'. */
    engine?: string;
    /** Task fields (D75 §3.4, loop_type 'task'); a task's submitted state is `queued`. */
    taskTitle?: string | null;
    taskWrites?: boolean | null;
    taskCwd?: string | null;
    /** D123: declared write-domain globs relative to `taskCwd`; omitted = undeclared. */
    taskWriteDomains?: string[] | null;
    /** D91: external capability ids the task declared (`start_task.capabilities`); omitted = none. */
    taskCapabilities?: string[] | null;
    /**
     * D140-4 worktree isolation. `worktreePath` / `worktreeBase` are written by
     * `setWorktree` right after the host created the tree; a row created before
     * that step stores nulls (and a retry names the main workdir, never another
     * run's tree). TaskView projects both (dispatch/tasks.ts `view()`).
     */
    isolation?: RunIsolation | null;
    worktreePath?: string | null;
    worktreeBase?: string | null;
    /** The supervisor turn that started the task. */
    originRunId?: string | null;
    /** Replay sources (`start_task({continues_task_id})`, D56). */
    continuedFromRunIds?: string[];
    /** A turn's trigger parts (D75 审查 L3); omitted = single part. */
    triggerParts?: StoredTriggerPart[];
    /** A retried turn: the failed turn it re-runs (D75 审查 L6). */
    retryOfRunId?: string | null;
    /**
     * 62.11 C7: the human principal the run is attributed to (dialogue turn =
     * speaker, task = inherited from the initiating turn, background job =
     * source run's principal or NULL). Null / omitted = single-user status
     * quo. When omitted but the input references a parent run
     * (`originRunId` / `parentRunId`), the principal is inherited from it —
     * so task / subagent / widget call sites need no change.
     */
    principalId?: string | null;
  }): Promise<Run> {
    const id = newId('run');
    const now = this.clock.now();
    // 62.11 C7 inheritance: an explicit principalId wins (null included);
    // otherwise a parent reference (the supervisor turn that started a task,
    // the delegating run of a subagent / widget) lends its own.
    const principalId =
      input.principalId !== undefined
        ? input.principalId
        : (input.originRunId ?? input.parentRunId) !== undefined &&
            (input.originRunId ?? input.parentRunId) !== null
          ? await this.principalOf((input.originRunId ?? input.parentRunId) as string)
          : null;
    await this.db
      .prepare(
        'insert into runs (id, bot_id, conversation_id, loop_type, status, trigger_reason, background, trigger_message_ids_json, episode_id, episode_hop, parent_run_id, provider, model, engine, task_title, task_writes, task_cwd, task_write_domains, task_capabilities, task_isolation, task_worktree_path, task_worktree_base, origin_run_id, continued_from_run_ids_json, trigger_parts_json, retry_of_run_id, principal_id, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        input.botId,
        input.conversationId,
        input.loopType,
        'queued',
        input.triggerReason,
        input.background === true ? 1 : 0,
        JSON.stringify(input.triggerMessageIds),
        input.episodeId ?? null,
        input.episodeHop ?? null,
        input.parentRunId ?? null,
        input.provider ?? null,
        input.model ?? null,
        input.engine ?? BUILTIN_ENGINE,
        input.taskTitle ?? null,
        input.taskWrites === undefined || input.taskWrites === null
          ? null
          : input.taskWrites
            ? 1
            : 0,
        input.taskCwd ?? null,
        input.taskWriteDomains !== undefined &&
          input.taskWriteDomains !== null &&
          input.taskWriteDomains.length > 0
          ? JSON.stringify(input.taskWriteDomains)
          : null,
        input.taskCapabilities !== undefined &&
          input.taskCapabilities !== null &&
          input.taskCapabilities.length > 0
          ? JSON.stringify(input.taskCapabilities)
          : null,
        input.isolation ?? null,
        input.isolation === 'worktree' ? (input.worktreePath ?? null) : null,
        input.isolation === 'worktree' ? (input.worktreeBase ?? null) : null,
        input.originRunId ?? null,
        input.continuedFromRunIds !== undefined && input.continuedFromRunIds.length > 0
          ? JSON.stringify(input.continuedFromRunIds)
          : null,
        input.triggerParts !== undefined && input.triggerParts.length > 0
          ? JSON.stringify(input.triggerParts)
          : null,
        input.retryOfRunId ?? null,
        principalId,
        now,
      );
    return await this.getOrThrow(id);
  }

  /**
   * The principal the run is attributed to (62.11 C7), or null. The column is
   * write-once, so a small LRU keeps the per-usage-record lookups cheap
   * (UsageService resolves it inside `record`; both databases are local).
   */
  async principalOf(runId: string): Promise<string | null> {
    const cached = this.#principalCache.get(runId);
    if (cached !== undefined) {
      // Re-insert to keep the LRU order fresh.
      this.#principalCache.delete(runId);
      this.#principalCache.set(runId, cached);
      return cached;
    }
    const row = (await this.db.prepare('select principal_id from runs where id = ?').get(runId)) as
      { principal_id: string | null } | undefined;
    const principalId = row?.principal_id ?? null;
    this.#principalCache.set(runId, principalId);
    if (this.#principalCache.size > RunsService.#PRINCIPAL_CACHE_MAX) {
      const oldest = this.#principalCache.keys().next().value;
      if (oldest !== undefined) this.#principalCache.delete(oldest);
    }
    return principalId;
  }

  /**
   * A supervisor turn absorbed batches buffered for its mailbox when it began
   * (D75 审查 M1): its trigger becomes the merged batch.
   */
  /**
   * D74 工作流：补写子 run 的 `parent_run_id`（RPC `workflows.run` 先建子 run 行
   * 作为任务的 origin、任务行创建后再回填父子关系）。
   */
  async setParent(runId: string, parentRunId: string): Promise<void> {
    await this.db.prepare('update runs set parent_run_id = ? where id = ?').run(parentRunId, runId);
  }

  async setTrigger(
    id: string,
    trigger: {
      reason: TriggerReason;
      messageIds: string[];
      parts: StoredTriggerPart[];
      /** An absorbed retry batch (null / omitted = keep the stored one). */
      retryOfRunId?: string | null;
      /**
       * An absorbed @-mention episode binding (D75 审查 M1; omitted = keep the
       * stored one): the turn continues that episode at that hop.
       */
      episode?: { id: string; hop: number };
    },
  ): Promise<Run> {
    await this.db
      .prepare(
        'update runs set trigger_reason = ?, trigger_message_ids_json = ?, trigger_parts_json = ?, retry_of_run_id = coalesce(?, retry_of_run_id), episode_id = coalesce(?, episode_id), episode_hop = coalesce(?, episode_hop) where id = ?',
      )
      .run(
        trigger.reason,
        JSON.stringify(trigger.messageIds),
        trigger.parts.length > 0 ? JSON.stringify(trigger.parts) : null,
        trigger.retryOfRunId ?? null,
        trigger.episode?.id ?? null,
        trigger.episode?.hop ?? null,
        id,
      );
    return await this.getOrThrow(id);
  }

  /** The stored trigger parts of a turn (null = none stored: a single-part batch). */
  async triggerPartsOf(id: string): Promise<StoredTriggerPart[] | null> {
    const row = (await this.db
      .prepare('select trigger_parts_json from runs where id = ?')
      .get(id)) as { trigger_parts_json: string | null } | undefined;
    if (row?.trigger_parts_json == null) return null;
    try {
      const parsed = JSON.parse(row.trigger_parts_json) as unknown;
      return Array.isArray(parsed) ? (parsed as StoredTriggerPart[]) : null;
    } catch {
      return null;
    }
  }

  /** The turn a retried turn re-runs (null = not a retry). */
  async retryOfRunId(id: string): Promise<string | null> {
    const row = (await this.db.prepare('select retry_of_run_id from runs where id = ?').get(id)) as
      { retry_of_run_id: string | null } | undefined;
    return row?.retry_of_run_id ?? null;
  }

  async get(id: string): Promise<Run | null> {
    const row = (await this.db.prepare('select * from runs where id = ?').get(id)) as
      RunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  async getOrThrow(id: string): Promise<Run> {
    const run = await this.get(id);
    if (!run) throw new AppError('RUN_NOT_FOUND', `Run ${id} does not exist`);
    return run;
  }

  async update(
    id: string,
    patch: Partial<
      Pick<
        Run,
        | 'status'
        | 'background'
        | 'provider'
        | 'model'
        | 'summary'
        | 'lastProgress'
        | 'error'
        | 'outputMessageIds'
        | 'continuedFromRunIds'
        | 'episodeId'
        | 'episodeHop'
        | 'engine'
        | 'agentSessionId'
        | 'resultConsumedAt'
        | 'awaitingInput'
        | 'taskRetryAttempts'
        | 'taskRetryAt'
      >
    > & {
      /** Structured setup requirement stored inside error_json (inline setup). */
      setup?: SetupRequirement;
      /** Machine-readable reason stored inside error_json (W3 `permission_revoked`). */
      errorReason?: string | null;
      /** User closed the failure banner; stored inside error_json. */
      failureDismissed?: boolean;
    },
  ): Promise<Run> {
    const existing = await this.getOrThrow(id);
    const status = patch.status ?? existing.status;
    const now = this.clock.now();
    // 任务失败自动重试：这两列显式 `!== undefined` 合并（不是 `??`），让
    // `taskRetryAt: null` 能清掉退避计时（任务重新启动 / 最终结算时）。
    const taskRetryAttempts =
      patch.taskRetryAttempts !== undefined
        ? patch.taskRetryAttempts
        : (existing.taskRetryAttempts ?? 0);
    const taskRetryAt =
      patch.taskRetryAt !== undefined ? patch.taskRetryAt : (existing.taskRetryAt ?? null);
    await this.db
      .prepare(
        "update runs set status = ?, background = ?, provider = ?, model = ?, engine = ?, agent_session_id = ?, summary = ?, last_progress = ?, continued_from_run_ids_json = ?, error_json = ?, output_message_ids_json = ?, episode_id = ?, episode_hop = ?, result_consumed_at = ?, awaiting_input = ?, task_retry_attempts = ?, task_retry_at = ?, started_at = coalesce(started_at, ?), ended_at = case when ? in ('completed','failed','cancelled','interrupted') then ? else ended_at end where id = ?",
      )
      .run(
        status,
        (patch.background ?? existing.background) ? 1 : 0,
        patch.provider ?? existing.provider,
        patch.model ?? existing.model,
        patch.engine ?? existing.engine,
        patch.agentSessionId ?? existing.agentSessionId,
        patch.summary ?? existing.summary,
        patch.lastProgress !== undefined ? patch.lastProgress : (existing.lastProgress ?? null),
        patch.continuedFromRunIds !== undefined
          ? JSON.stringify(patch.continuedFromRunIds)
          : existing.continuedFromRunIds.length > 0
            ? JSON.stringify(existing.continuedFromRunIds)
            : null,
        nextErrorJson(patch, existing),
        JSON.stringify(patch.outputMessageIds ?? existing.outputMessageIds),
        patch.episodeId ?? existing.episodeId,
        patch.episodeHop ?? existing.episodeHop,
        patch.resultConsumedAt !== undefined ? patch.resultConsumedAt : existing.resultConsumedAt,
        (patch.awaitingInput ?? existing.awaitingInput) ? 1 : 0,
        taskRetryAttempts,
        taskRetryAt,
        now,
        status,
        now,
        id,
      );
    const updated = await this.getOrThrow(id);
    if (updated.status === 'failed' && existing.status !== 'failed') {
      this.logger?.warn(
        {
          runId: id,
          loopType: updated.loopType,
          botId: updated.botId,
          conversationId: updated.conversationId,
          error: updated.error,
          ...(updated.setup !== null ? { setup: updated.setup } : {}),
        },
        'run failed',
      );
    }
    return updated;
  }

  /**
   * 用户关闭失败横幅：在 error_json 里标已读。run 行、步骤和重试来源都保留。
   * 非失败 run 原样返回（没有横幅可关）；不存在则 null。重复关闭是空操作。
   */
  async dismissFailure(id: string): Promise<Run | null> {
    const existing = await this.get(id);
    if (existing === null) return null;
    if (existing.status !== 'failed' || existing.failureDismissed === true) return existing;
    return await this.update(id, { failureDismissed: true });
  }

  async listByConversation(conversationId: string, limit = 20): Promise<Run[]> {
    const rows = (await this.db
      .prepare('select * from runs where conversation_id = ? order by created_at desc limit ?')
      .all(conversationId, limit)) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * One bot's newest runs of the given loop types in a conversation. Filtered
   * in SQL (not after a conversation-wide LIMIT) so other members' and
   * background runs cannot crowd the bot's own out of the window.
   */
  async listByBotInConversation(
    conversationId: string,
    botId: string,
    loopTypes: LoopType[],
    limit = 20,
  ): Promise<Run[]> {
    if (loopTypes.length === 0) return [];
    const rows = (await this.db
      .prepare(
        `select * from runs where conversation_id = ? and bot_id = ? and loop_type in (${loopTypes.map(() => '?').join(', ')}) order by created_at desc limit ?`,
      )
      .all(conversationId, botId, ...loopTypes, limit)) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * One bot's newest runs of the given loop types across ALL conversations
   * (独立主体跨对话执行记录). Team principal scoping is applied by the caller.
   */
  async listByBot(
    botId: string,
    loopTypes: LoopType[],
    limit = 20,
    opts?: { excludeNullConversation?: boolean },
  ): Promise<Run[]> {
    if (loopTypes.length === 0) return [];
    const conversationClause =
      opts?.excludeNullConversation === true ? ' and conversation_id is not null' : '';
    const rows = (await this.db
      .prepare(
        `select * from runs where bot_id = ? and loop_type in (${loopTypes.map(() => '?').join(', ')})${conversationClause} order by created_at desc, id desc limit ?`,
      )
      .all(botId, ...loopTypes, limit)) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * 团队多成员部署下的一页执行记录（P3-3）：由调用方先经 main.db 取出主体
   * 可访问的对话 id（`ConversationsService.readableConversationIdsForBot`），再在
   * runs.db 按对话 id 集合过滤并分页（两库分离，不能跨库 JOIN）；limit 在过滤
   * 之后生效。按 500 id 分块查询并合并取全局前 limit 条。主体 / 会话为空返回 []。
   */
  async listByBotInConversations(
    botId: string,
    loopTypes: LoopType[],
    conversationIds: readonly string[],
    limit = 50,
  ): Promise<Run[]> {
    if (loopTypes.length === 0 || conversationIds.length === 0) return [];
    const ids = [...new Set(conversationIds)];
    const merged: Run[] = [];
    const CHUNK_SIZE = 500;
    for (let offset = 0; offset < ids.length; offset += CHUNK_SIZE) {
      const chunk = ids.slice(offset, offset + CHUNK_SIZE);
      const rows = (await this.db
        .prepare(
          `select * from runs
            where bot_id = ?
              and loop_type in (${loopTypes.map(() => '?').join(', ')})
              and conversation_id in (${chunk.map(() => '?').join(', ')})
            order by created_at desc, id desc
            limit ?`,
        )
        .all(botId, ...loopTypes, ...chunk, limit)) as RunRow[];
      merged.push(...rows.map(rowToRun));
    }
    return merged
      .sort((left, right) =>
        right.createdAt !== left.createdAt
          ? right.createdAt - left.createdAt
          : left.id < right.id
            ? 1
            : left.id > right.id
              ? -1
              : 0,
      )
      .slice(0, limit);
  }

  /**
   * D74 P1：某 Bot 每个工作流的最近一次运行（`workflows.list` 的 `lastRun`）。
   * 归属依据是 workflow run 的第一条 `system` 步骤（`kind: 'workflow_start'` 带
   * workflowId，零迁移）；同一 workflow 取最新一条，SQL 窗口函数一次取回。
   */
  async latestWorkflowRuns(botId: string): Promise<Map<string, WorkflowLastRun>> {
    const workflowIdExpr = sqlJsonText(this.db.dialect, 's.payload_json', '$.workflowId');
    const kindExpr = sqlJsonText(this.db.dialect, 's.payload_json', '$.kind');
    const rows = (await this.db
      .prepare(
        `select r.id, r.status, r.ended_at, r.conversation_id, ${workflowIdExpr} as workflow_id,
                row_number() over (partition by ${workflowIdExpr} order by r.created_at desc, r.id desc) as rn
           from runs r join run_steps s on s.run_id = r.id
          where r.loop_type = 'workflow' and r.bot_id = ? and s.type = 'system'
            and ${kindExpr} = 'workflow_start'`,
      )
      .all(botId)) as Array<{
      id: string;
      status: string;
      ended_at: number | null;
      conversation_id: string | null;
      workflow_id: string | null;
      rn: number | string;
    }>;
    const map = new Map<string, WorkflowLastRun>();
    for (const row of rows) {
      if (Number(row.rn) !== 1 || row.workflow_id === null) continue;
      map.set(row.workflow_id, {
        runId: row.id,
        status: row.status,
        finishedAt: row.ended_at,
        conversationId: row.conversation_id,
      });
    }
    return map;
  }

  /**
   * D74 P1：单个工作流的运行历史（键集分页，最新在前）。数据来自 runs 表 +
   * workflow_start 标记步骤；不建新表、零迁移。
   */
  async workflowRunHistory(
    botId: string,
    workflowId: string,
    opts: { limit: number; before?: { createdAt: number; runId: string } },
  ): Promise<WorkflowsRunsOutput> {
    const workflowIdExpr = sqlJsonText(this.db.dialect, 's.payload_json', '$.workflowId');
    const kindExpr = sqlJsonText(this.db.dialect, 's.payload_json', '$.kind');
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit)));
    const clauses = [
      "r.loop_type = 'workflow'",
      'r.bot_id = ?',
      "s.type = 'system'",
      `${kindExpr} = 'workflow_start'`,
      `${workflowIdExpr} = ?`,
    ];
    const params: Array<string | number> = [botId, workflowId];
    if (opts.before !== undefined) {
      clauses.push('(r.created_at < ? or (r.created_at = ? and r.id < ?))');
      params.push(opts.before.createdAt, opts.before.createdAt, opts.before.runId);
    }
    const rows = (await this.db
      .prepare(
        `select r.* from runs r join run_steps s on s.run_id = r.id
          where ${clauses.join(' and ')}
          order by r.created_at desc, r.id desc limit ?`,
      )
      .all(...params, limit + 1)) as RunRow[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const runs: WorkflowRunHistoryItem[] = page.map((row) => {
      const run = rowToRun(row);
      return {
        runId: run.id,
        taskId: run.parentRunId,
        status: run.status,
        createdAt: run.createdAt,
        startedAt: run.startedAt,
        finishedAt: run.endedAt,
        errorSummary: run.error !== null ? run.error.slice(0, 2000) : null,
        conversationId: run.conversationId,
      };
    });
    return { runs, hasMore };
  }

  async listActiveByConversation(conversationId: string): Promise<Run[]> {
    const rows = (await this.db
      .prepare(
        "select * from runs where conversation_id = ? and status in ('queued', 'running', 'waiting_approval', 'waiting_lease')",
      )
      .all(conversationId)) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * Task rows (`loop_type='task'`, D75 §3.4), oldest first, optionally narrowed
   * by conversation / bot / statuses.
   */
  async listTasks(
    filter: { conversationId?: string; botId?: string; statuses?: RunStatus[] } = {},
  ): Promise<Run[]> {
    const clauses = ["loop_type = 'task'"];
    const params: string[] = [];
    if (filter.conversationId !== undefined) {
      clauses.push('conversation_id = ?');
      params.push(filter.conversationId);
    }
    if (filter.botId !== undefined) {
      clauses.push('bot_id = ?');
      params.push(filter.botId);
    }
    if (filter.statuses !== undefined) {
      if (filter.statuses.length === 0) return [];
      clauses.push(`status in (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    const rows = (await this.db
      .prepare(`select * from runs where ${clauses.join(' and ')} order by created_at asc, id asc`)
      .all(...params)) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * 该 Bot 拉起的任务全集（跨对话，D116 Bot 详情「任务」tab），最新在前、
   * 截断到 `limit`。
   */
  async listTasksByBotRecent(botId: string, limit: number): Promise<Run[]> {
    return (await this.listTasksByBotPage(botId, limit)).runs;
  }

  /**
   * 某个对话轮（`origin_run_id`）在本轮派出的任务（含接续任务；P1 消费门据此
   * 判定本轮是否显式 `start_task({continues_task_id})` 接续了结果任务）。
   */
  async listTasksByOriginRun(originRunId: string): Promise<Run[]> {
    const rows = (await this.db
      .prepare(
        "select * from runs where loop_type = 'task' and origin_run_id = ? order by created_at asc, id asc",
      )
      .all(originRunId)) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * 同一序列的 keyset 分页：游标 = 上一页最后一行的 (created_at, id)，取严格
   * 更旧的行（`created_at` 更小，或同毫秒时 `id` 更小）。多取一行只用于判定
   * `hasMore`，不返回给调用方；游标由调用方按返回行的最后一行构造，因此两页
   * 之间插入的新任务（created_at 更大）不会造成漏行或重复。
   */
  async listTasksByBotPage(
    botId: string,
    limit: number,
    cursor: { createdAt: number; taskId: string } | null = null,
    scope: 'all' | 'active' | 'done' = 'all',
  ): Promise<{ runs: Run[]; hasMore: boolean }> {
    const scopeSql =
      scope === 'active'
        ? ` and status in ${ACTIVE_STATUSES_SQL}`
        : scope === 'done'
          ? ` and status in ${TERMINAL_STATUSES_SQL}`
          : '';
    const rows = (
      cursor === null
        ? await this.db
            .prepare(
              `select * from runs where loop_type = 'task' and bot_id = ?${scopeSql} order by created_at desc, id desc limit ?`,
            )
            .all(botId, limit + 1)
        : await this.db
            .prepare(
              `select * from runs where loop_type = 'task' and bot_id = ?${scopeSql} and (created_at < ? or (created_at = ? and id < ?)) order by created_at desc, id desc limit ?`,
            )
            .all(botId, cursor.createdAt, cursor.createdAt, cursor.taskId, limit + 1)
    ) as RunRow[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return { runs: page.map(rowToRun), hasMore };
  }

  /**
   * 该 Bot 任务计数（轻量 COUNT，不构视图）：已完成总数（「已完成」条目右侧
   * 总数，2027-01-02）与进行中计数复用同一遍历口径（loop_type='task'）。
   */
  async countTasksByBot(botId: string, scope: 'all' | 'active' | 'done' = 'all'): Promise<number> {
    const scopeSql =
      scope === 'active'
        ? ` and status in ${ACTIVE_STATUSES_SQL}`
        : scope === 'done'
          ? ` and status in ${TERMINAL_STATUSES_SQL}`
          : '';
    const row = (await this.db
      .prepare(`select count(*) as n from runs where loop_type = 'task' and bot_id = ?${scopeSql}`)
      .get(botId)) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * 一组会话里的任务全集（项目组「任务」页，`tasks.listByProject`）：项目会话
   * 与其看板卡片的 card 会话（调用方解析 projectScopeOf 后给出 id 集合），最新
   * 在前、截断到 `limit`。空集合直接返回 []（不拼 `in ()`）。
   */
  async listTasksByConversationsRecent(
    conversationIds: readonly string[],
    limit: number,
  ): Promise<Run[]> {
    if (conversationIds.length === 0) return [];
    const placeholders = conversationIds.map(() => '?').join(', ');
    const rows = (await this.db
      .prepare(
        `select * from runs where loop_type = 'task' and conversation_id in (${placeholders}) order by created_at desc, id desc limit ?`,
      )
      .all(...conversationIds, limit)) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * Bots whose supervisor turn was triggered by the message (any part of a merged batch) — in a
   * group: who took a workbench dispatch, so its update notice can @ them.
   */
  async turnBotIdsTriggeredBy(conversationId: string, messageId: string): Promise<string[]> {
    const needle = JSON.stringify(messageId);
    const dialect = this.db.dialect;
    const rows = (await this.db
      .prepare(
        `select bot_id from runs
         where conversation_id = ? and loop_type = 'turn' and bot_id is not null
           and (${sqlStrPos(dialect, 'trigger_message_ids_json', '?')} > 0 or ${sqlStrPos(dialect, "coalesce(trigger_parts_json, '')", '?')} > 0)
         group by bot_id order by min(created_at) asc`,
      )
      .all(conversationId, needle, needle)) as Array<{ bot_id: string }>;
    return rows.map((row) => row.bot_id);
  }

  /** Whether any task was started by one of these turns (workbench round tracking). */
  async hasTasksOriginatingFrom(runIds: readonly string[]): Promise<boolean> {
    if (runIds.length === 0) return false;
    const row = await this.db
      .prepare(
        `select 1 as found from runs where loop_type = 'task' and origin_run_id in (${runIds.map(() => '?').join(', ')}) limit 1`,
      )
      .get(...runIds);
    return row !== undefined;
  }

  /**
   * Whether an earlier turn of the same bot in this conversation already
   * produced visible output messages for any of the given user message ids.
   */
  async hasRepliedTurnForUserMessage(
    conversationId: string,
    botId: string,
    userMessageIds: readonly string[],
    excludeRunId: string,
  ): Promise<boolean> {
    if (userMessageIds.length === 0) return false;
    const dialect = this.db.dialect;
    const matchClauses = userMessageIds
      .map(
        () =>
          `(${sqlStrPos(dialect, 'trigger_message_ids_json', '?')} > 0 or ${sqlStrPos(dialect, "coalesce(trigger_parts_json, '')", '?')} > 0)`,
      )
      .join(' or ');
    const params: string[] = [conversationId, botId, excludeRunId];
    for (const id of userMessageIds) {
      const needle = JSON.stringify(id);
      params.push(needle, needle);
    }
    const row = await this.db
      .prepare(
        `select 1 as found from runs
         where conversation_id = ? and bot_id = ? and loop_type = 'turn' and id != ?
           and ${sqlJsonArrayLength(dialect, 'output_message_ids_json')} > 0
           and (${matchClauses})
         limit 1`,
      )
      .get(...params);
    return row !== undefined;
  }

  /** Tasks not yet settled (startup repair, §3.2 / §7.4). */
  async listNonTerminalTasks(): Promise<Run[]> {
    const rows = (await this.db
      .prepare(
        `select * from runs where loop_type = 'task' and status in ${ACTIVE_STATUSES_SQL} order by created_at asc, id asc`,
      )
      .all()) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * 进行中任务的 bot 归属（左栏 Bot 条目「进行中任务数」徽标，
   * `tasks.activeByBot`）：跨对话聚合，只查 id / bot_id——徽标只需要计数，
   * 渲染层再用 `task.updated` 增量维护。口径与 `listNonTerminalTasks` 一致
   * （submitted / running / 等待审批 / 等待租约）；D153：后台任务不进徽标。
   */
  async listActiveTaskBots(): Promise<Array<{ taskId: string; botId: string }>> {
    const rows = (await this.db
      .prepare(
        `select id, bot_id from runs where loop_type = 'task' and bot_id is not null and background = 0 and status in ${ACTIVE_STATUSES_SQL} order by created_at asc, id asc`,
      )
      .all()) as Array<{ id: string; bot_id: string }>;
    return rows.map((row) => ({ taskId: row.id, botId: row.bot_id }));
  }

  /**
   * 进行中任务全集（跨 Bot / 跨对话，`list_tasks` 的 `include_other_bots` 视图，
   * 一次聚合查询而非逐 Bot 串行查）：与 `listActiveTaskBots` 同口径（submitted /
   * running / 等待审批 / 等待租约），排除无主任务与后台任务（D153：后台事务是
   * Bot 内部执行，不对其它 Bot 可见）。
   */
  async listActiveTasks(): Promise<Run[]> {
    const rows = (await this.db
      .prepare(
        `select * from runs where loop_type = 'task' and bot_id is not null and background = 0 and status in ${ACTIVE_STATUSES_SQL} order by created_at asc, id asc`,
      )
      .all()) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * D140-4: records the task's worktree right after the host created it — the
   * tree becomes the execution root (`task_cwd`). A row that never reaches
   * this call keeps nulls and fails with WORKTREE_CREATE_FAILED instead.
   */
  async setWorktree(
    id: string,
    input: {
      worktreePath: string;
      worktreeBase: string;
      /** The tree replaces the task cwd; null = keep the current cwd. */
      taskCwd?: string | null;
    },
  ): Promise<Run> {
    await this.db
      .prepare(
        'update runs set task_isolation = ?, task_worktree_path = ?, task_worktree_base = ?, task_cwd = coalesce(?, task_cwd) where id = ?',
      )
      .run('worktree', input.worktreePath, input.worktreeBase, input.taskCwd ?? null, id);
    return await this.getOrThrow(id);
  }

  /** Settled tasks whose result no supervisor turn has consumed yet (§3.2 reconciliation). */
  async listUnconsumedTerminalTasks(): Promise<Run[]> {
    const rows = (await this.db
      .prepare(
        `select * from runs where loop_type = 'task' and status in ${TERMINAL_STATUSES_SQL} and result_consumed_at is null order by created_at asc, id asc`,
      )
      .all()) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * 未 settle 的子 run（D66/D67 ownership，docs/design/24-durable-execution.md
   * 「父 resume 先收束或恢复子 run」）：按委派父 run 查询，恢复/收束入口的契约
   * 查询；今天启动恢复仍走整批 markAllActiveInterrupted（D49 ephemeral 路径）。
   */
  async listActiveByParent(parentRunId: string): Promise<Run[]> {
    const rows = (await this.db
      .prepare(
        "select * from runs where parent_run_id = ? and status in ('queued', 'running', 'waiting_approval', 'waiting_lease')",
      )
      .all(parentRunId)) as RunRow[];
    return rows.map(rowToRun);
  }

  async listActiveByBot(botId: string): Promise<Run[]> {
    const rows = (await this.db
      .prepare(
        "select * from runs where bot_id = ? and status in ('queued', 'running', 'waiting_approval', 'waiting_lease')",
      )
      .all(botId)) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * Every in-flight execution across bots (P13 任务 2): the update gate waits
   * for this to drain before installing — a run in any of these statuses must
   * never be force-interrupted by an update without the user's confirmation.
   */
  async listActive(): Promise<Run[]> {
    const rows = (await this.db
      .prepare(
        "select * from runs where status in ('queued', 'running', 'waiting_approval', 'waiting_lease') order by created_at asc",
      )
      .all()) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * Startup recovery: unfinished runs -> interrupted (docs/dev/02-architecture.md).
   * `exceptLoopTypes` leaves those rows alone — tasks (D75 §3.2 / §7.4) are
   * repaired by TaskHost first and their submitted (`queued`) rows re-queued.
   */
  async markAllActiveInterrupted(options: { exceptLoopTypes?: LoopType[] } = {}): Promise<Run[]> {
    const except = options.exceptLoopTypes ?? [];
    const exceptSql =
      except.length > 0 ? ` and loop_type not in (${except.map(() => '?').join(', ')})` : '';
    const rows = (await this.db
      .prepare(`select * from runs where status in ${ACTIVE_STATUSES_SQL}${exceptSql}`)
      .all(...except)) as RunRow[];
    const now = this.clock.now();
    await this.db
      .prepare(
        `update runs set status = 'interrupted', ended_at = ? where status in ${ACTIVE_STATUSES_SQL}${exceptSql}`,
      )
      .run(now, ...except);
    return rows.map(rowToRun);
  }

  async deleteByConversation(conversationId: string): Promise<void> {
    const paths =
      this.requestPayloadStore === undefined
        ? []
        : await collectRequestPayloadPathsForRuns(this.db, 'r.conversation_id = ?', conversationId);
    await this.db.prepare('delete from runs where conversation_id = ?').run(conversationId);
    for (const path of paths) this.requestPayloadStore?.remove(path);
  }

  async deleteByBot(botId: string): Promise<void> {
    const paths =
      this.requestPayloadStore === undefined
        ? []
        : await collectRequestPayloadPathsForRuns(this.db, 'r.bot_id = ?', botId);
    await this.db.prepare('delete from runs where bot_id = ?').run(botId);
    for (const path of paths) this.requestPayloadStore?.remove(path);
  }

  /**
   * Removes one run row with its steps (BR-P07-006): a reflection run created
   * just before its conversation was deleted mid-flight must not survive as an
   * orphan row pointing at a deleted conversation.
   */
  async remove(id: string): Promise<void> {
    const paths =
      this.requestPayloadStore === undefined
        ? []
        : await collectRequestPayloadPathsForRuns(this.db, 'rs.run_id = ?', id);
    await this.db.prepare('delete from run_steps where run_id = ?').run(id);
    await this.db.prepare('delete from runs where id = ?').run(id);
    for (const path of paths) this.requestPayloadStore?.remove(path);
  }

  // --- steps ---------------------------------------------------------------

  async appendStep(input: {
    runId: string;
    type: RunStep['type'];
    payload: unknown;
  }): Promise<RunStep> {
    const step: RunStep = {
      id: newId('stp'),
      runId: input.runId,
      seq: (
        (await this.db
          .prepare('select coalesce(max(seq), -1) + 1 as s from run_steps where run_id = ?')
          .get(input.runId)) as { s: number }
      ).s,
      type: input.type,
      payload: input.payload,
      createdAt: this.clock.now(),
    };
    const parsed = runStepSchema.parse(step);
    const payloadJson = JSON.stringify(parsed.payload);
    let storedPayloadJson = payloadJson;
    let localPath: string | null = null;
    if (parsed.type === 'request' && this.requestPayloadStore !== undefined) {
      localPath = this.requestPayloadStore.write(parsed.id, payloadJson);
      if (localPath !== null) {
        storedPayloadJson = JSON.stringify({
          localPayload: { path: localPath },
        } satisfies StoredRequestPayloadRef);
      }
    }
    try {
      await this.db
        .prepare(
          'insert into run_steps (id, run_id, seq, type, payload_json, created_at) values (?, ?, ?, ?, ?, ?)',
        )
        .run(parsed.id, parsed.runId, parsed.seq, parsed.type, storedPayloadJson, parsed.createdAt);
    } catch (error) {
      if (localPath !== null) this.requestPayloadStore?.remove(localPath);
      throw error;
    }
    return step;
  }

  /**
   * Rewrites one step's payload in place. The run log is otherwise append-
   * only; the single caller is W1 sensitive-input redaction (a browser_type
   * into a password field turns out sensitive only after its tool_call step
   * was written — agent/step-persistence.ts).
   */
  async replaceStepPayload(stepId: string, payload: unknown): Promise<void> {
    const payloadJson = JSON.stringify(payload);
    if (this.requestPayloadStore !== undefined) {
      const row = await this.db
        .prepare('select type from run_steps where id = ?')
        .get<{ type: string }>(stepId);
      if (row?.type === 'request') {
        const localPath = this.requestPayloadStore.write(stepId, payloadJson);
        if (localPath !== null) {
          await this.db.prepare('update run_steps set payload_json = ? where id = ?').run(
            JSON.stringify({
              localPayload: { path: localPath },
            } satisfies StoredRequestPayloadRef),
            stepId,
          );
          return;
        }
      }
    }
    await this.db
      .prepare('update run_steps set payload_json = ? where id = ?')
      .run(payloadJson, stepId);
  }

  /**
   * W8: whether any of these runs recorded a tool call whose name starts with
   * `prefix` (e.g. `browser_` — the run used the browser). tool_call steps are
   * written before the tool executes, so an in-flight call counts.
   */
  async hasToolCallWithPrefix(runIds: readonly string[], prefix: string): Promise<boolean> {
    if (runIds.length === 0) return false;
    const escaped = prefix.replace(/[\\%_]/g, (char) => `\\${char}`);
    const toolName = sqlJsonText(this.db.dialect, 'payload_json', '$.toolName');
    const row = await this.db
      .prepare(
        `select 1 from run_steps where run_id in (${runIds.map(() => '?').join(', ')}) and type = 'tool_call' and ${sqlLikeInsensitive(this.db.dialect, toolName)} ? escape '\\' limit 1`,
      )
      .get(...runIds, `${escaped}%`);
    return row !== undefined;
  }

  /**
   * D152 (SSH revocation): whether any of these runs recorded an SSH tool call
   * (`ssh_exec` or `ssh_sftp_*`) on `hostId` (`payload_json.args.host_id`; the
   * remote command / reason are redacted in the step, the host id is not).
   * tool_call steps are written before the tool executes, so a call waiting on
   * its approval counts.
   */
  async hasSshExecOnHost(runIds: readonly string[], hostId: string): Promise<boolean> {
    if (runIds.length === 0) return false;
    const toolName = sqlJsonText(this.db.dialect, 'payload_json', '$.toolName');
    const hostIdExpr = sqlJsonText(this.db.dialect, 'payload_json', '$.args.host_id');
    const name = `lower(${toolName})`;
    const row = await this.db
      .prepare(
        `select 1 from run_steps
          where run_id in (${runIds.map(() => '?').join(', ')})
            and type = 'tool_call'
            and (${name} = 'ssh_exec' or ${sqlLikeInsensitive(this.db.dialect, name)} ? escape '\\')
            and ${hostIdExpr} = ?
          limit 1`,
      )
      .get(...runIds, 'ssh\\_sftp%', hostId);
    return row !== undefined;
  }

  /**
   * D152 (conversation-scoped SSH revocation): whether any of these runs recorded
   * an SSH tool call (`ssh_exec` or a P1 `ssh_sftp_*`) in that conversation. Used
   * when a project overlay drops ssh-ops: only tasks that actually used SSH in
   * the project conversation are interrupted.
   */
  async hasSshExecInConversation(
    runIds: readonly string[],
    conversationId: string,
  ): Promise<boolean> {
    if (runIds.length === 0) return false;
    const toolName = sqlJsonText(this.db.dialect, 'payload_json', '$.toolName');
    const name = `lower(${toolName})`;
    const row = await this.db
      .prepare(
        `select 1 from run_steps s
           join runs r on r.id = s.run_id
          where s.run_id in (${runIds.map(() => '?').join(', ')})
            and s.type = 'tool_call'
            and r.conversation_id = ?
            and (${name} = 'ssh_exec' or ${sqlLikeInsensitive(this.db.dialect, name)} ? escape '\\')
          limit 1`,
      )
      .get(...runIds, conversationId, 'ssh\\_sftp%');
    return row !== undefined;
  }

  async stepsFor(runId: string, options?: StepsForOptions): Promise<RunStep[]> {
    if (options?.includeRequest === false) {
      return await this.stepsForTypes(runId, STEPS_EXCEPT_REQUEST);
    }
    const rows = (await this.db
      .prepare(`select ${STEP_SELECT_COLUMNS} from run_steps where run_id = ? order by seq`)
      .all(runId)) as StepRow[];
    return rows.map((row) => stepRowToRunStep(row, this.requestPayloadStore));
  }

  /**
   * Steps of the given types, in seq order. Request steps are the expensive
   * ones to parse, so callers that only need text steps exclude them.
   */
  async stepsForTypes(runId: string, types: readonly RunStepType[]): Promise<RunStep[]> {
    if (types.length === 0) return [];
    const placeholders = types.map(() => '?').join(', ');
    const rows = (await this.db
      .prepare(
        `select ${STEP_SELECT_COLUMNS} from run_steps where run_id = ? and type in (${placeholders}) order by seq`,
      )
      .all(runId, ...types)) as StepRow[];
    return rows.map((row) => stepRowToRunStep(row, this.requestPayloadStore));
  }

  /**
   * One page of a run's steps plus the totals an inspection view needs. The
   * page itself is read in SQL (`seq >= fromSeq`, `limit`), so a task with
   * thousands of large request steps is not parsed in full on every call.
   *
   * `nextSeq` is the first step after the page (null = no more); `remaining`
   * excludes the returned page and counts every step from `fromSeq` onward.
   */
  async stepsPage(
    runId: string,
    fromSeq: number,
    limit: number,
  ): Promise<{
    steps: RunStep[];
    total: number;
    counts: Array<{ type: RunStepType; count: number }>;
    nextSeq: number | null;
    remaining: number;
  }> {
    const stats = (await this.db
      .prepare(
        'select type, count(*) as n from run_steps where run_id = ? group by type order by min(seq)',
      )
      .all(runId)) as Array<{ type: RunStepType; n: number }>;
    const counts = stats.map((row) => ({ type: row.type, count: Number(row.n) }));
    const total = counts.reduce((sum, entry) => sum + entry.count, 0);
    const remainingRow = (await this.db
      .prepare('select count(*) as n from run_steps where run_id = ? and seq >= ?')
      .get(runId, fromSeq)) as { n: number } | undefined;
    // limit + 1 tells us whether a next page exists without another query.
    const rows = (await this.db
      .prepare(
        `select ${STEP_SELECT_COLUMNS} from run_steps where run_id = ? and seq >= ? order by seq limit ?`,
      )
      .all(runId, fromSeq, limit + 1)) as StepRow[];
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const steps = pageRows.map((row) => stepRowToRunStep(row, this.requestPayloadStore));
    return {
      steps,
      total,
      counts,
      nextSeq: hasMore ? (rows[limit]?.seq ?? null) : null,
      remaining: Math.max(0, Number(remainingRow?.n ?? 0) - steps.length),
    };
  }
}
