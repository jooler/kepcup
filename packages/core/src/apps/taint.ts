import { createHash } from 'node:crypto';
import { AppError, APP_TAINT_TTL_MS, type EgressChannel } from '@kepcup/shared';
import type { ToolResult } from '../agent/types.js';
import { sqlMax, sqlMin } from '../domain/dialect.js';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';
import type { SettingsService } from '../domain/settings.js';

/**
 * 污点外发控制的状态（D73 P2，design 29 §8.3 / §12）。
 *
 * Bot 在某对话里**成功读取过连接应用（目录连接）的数据**后，该 (Bot, 对话) 进入污点状态，
 * 持续 {@link APP_TAINT_TTL_MS}（60 分钟滑动，D140-3），每次成功读取续期。按 (Bot, 对话) 计而不按 run
 * 计：`runs.retry` 的新 run、该对话后续的对话轮与任务（D75）自然共用同一行，无法绕过。
 *
 * 来源只有目录连接的应用工具（`app_*`，`wrapMcpTool` 在成功返回后置位）；自定义 MCP 工具
 * 是**通道**不是来源——它们由用户自己配置，读它们不算「读取过连接应用数据」，但它们的非只读
 * 工具在污点期间是外发通道（网关 `mcpToolCall`）。
 *
 * 状态只在这里读写；是否生效还受 `settings.apps.taintGuard`（默认开）约束——关闭时仍会置位
 * （重新打开后立即生效，且关闭期间的读取不丢），只是 `guard()` 不再报告污点。
 */

/** 污点期间的外发确认写进审计的 action（无人值守自动批准时尤其重要）。 */
export const EGRESS_TAINTED_AUDIT_ACTION = 'egress_tainted';

/**
 * D140-3：`egress_allows.scope` 里网络放行行的编码（scope 列无 CHECK，不加迁移）：
 *
 * - `all`：本对话（沿用 D73 的行——其他外发通道选「本对话内」写入的就是它，网络放行也读它）。
 * - `task:<runId>`：本任务（到该 run 结束，由 `expireNetworkForRun` 清理）。
 * - `once:<runId>`：仅一次（网关在下一条命令启动前 `consumeOnceNetwork` 删除）。
 *
 * 申请时带了主机限制的行在 scope 末尾追加 `|<host1>,<host2>`（主机名经过网关校验，
 * 只含 `a-z0-9*.-`，不含分隔符）。`cmd:<sha256>` 行（D73 bash「相同命令」，W3 后已无
 * 写入方）不是网络放行，解析时忽略。
 */
export type NetworkAllowScope = 'all' | { command: string } | { task: string } | { once: string };

/** Parsed network-allow row: `kind` + the run a task/once row belongs to + optional hosts. */
interface ParsedNetworkScope {
  kind: 'all' | 'task' | 'once';
  runId: string | null;
  hosts: string[] | null;
}

function parseNetworkScope(scope: string): ParsedNetworkScope | null {
  const [head, hostList] = scope.split('|', 2) as [string, string | undefined];
  const hosts =
    hostList !== undefined
      ? hostList
          .split(',')
          .map((host) => host.trim())
          .filter((host) => host.length > 0)
      : null;
  if (head === 'all') return { kind: 'all', runId: null, hosts };
  if (head.startsWith('task:')) return { kind: 'task', runId: head.slice(5), hosts };
  if (head.startsWith('once:')) return { kind: 'once', runId: head.slice(5), hosts };
  return null;
}

export interface TaintState {
  /** 本次污点首次置位的时间（毫秒）。 */
  firstAt: number;
  expiresAt: number;
}

interface TaintRow {
  first_at: number;
  expires_at: number;
}

export interface TaintDeps {
  db: Database;
  clock: Clock;
  settings: Pick<SettingsService, 'get'>;
}

export class TaintService {
  readonly #deps: TaintDeps;

  constructor(deps: TaintDeps) {
    this.#deps = deps;
  }

  /**
   * 置位 / 续期：已有未过期的行保留 `first_at` 并顺延 `expires_at`；过期的行当作新的污点
   * 重新开始。顺带清掉所有已过期的行（有索引，便宜）。污点每次（重新）出现都会清掉该对话的
   * 外发放行（`egress_allows`）——「本对话内一直允许」等只对批准时的那个污点窗口有效，
   * 应用数据被再次读取后需要重新确认。
   */
  async mark(botId: string, conversationId: string): Promise<void> {
    const now = this.#deps.clock.now();
    await this.sweepExpired();
    await this.#deps.db
      .prepare(
        `insert into app_taint (bot_id, conversation_id, first_at, expires_at) values (?, ?, ?, ?)
         on conflict(bot_id, conversation_id) do update set
           first_at = case when app_taint.expires_at > ? then app_taint.first_at else excluded.first_at end,
           expires_at = excluded.expires_at`,
      )
      .run(botId, conversationId, now, now + APP_TAINT_TTL_MS, now);
    await this.#deps.db
      .prepare('delete from egress_allows where conversation_id = ?')
      .run(conversationId);
  }

  /** 该 (Bot, 对话) 此刻是否处于未过期的污点状态（不看开关）。 */
  async isTainted(
    botId: string,
    conversationId: string,
    now: number = this.#deps.clock.now(),
  ): Promise<boolean> {
    return (await this.state(botId, conversationId, now)) !== null;
  }

  /** 未过期的污点状态；没有 / 已过期 = null（不看开关）。 */
  async state(
    botId: string,
    conversationId: string,
    now: number = this.#deps.clock.now(),
  ): Promise<TaintState | null> {
    const row = (await this.#deps.db
      .prepare(
        'select first_at, expires_at from app_taint where bot_id = ? and conversation_id = ? and expires_at > ?',
      )
      .get(botId, conversationId, now)) as TaintRow | undefined;
    return row === undefined ? null : { firstAt: row.first_at, expiresAt: row.expires_at };
  }

  /**
   * 对话级污点：该对话里**任一** Bot 的行未过期即算（最早的 `first_at`、最晚的 `expires_at`）。
   * 项目组里 Bot B 会读到 Bot A 的输出（上下文、@ 转交），按 (Bot, 对话) 单看会被「洗掉」污点；
   * 私聊只有一个 Bot，两者等价。
   */
  async conversationState(
    conversationId: string,
    now: number = this.#deps.clock.now(),
  ): Promise<TaintState | null> {
    const row = (await this.#deps.db
      .prepare(
        'select min(first_at) as first_at, max(expires_at) as expires_at from app_taint where conversation_id = ? and expires_at > ?',
      )
      .get(conversationId, now)) as { first_at: number | null; expires_at: number | null };
    return row.first_at === null || row.expires_at === null
      ? null
      : { firstAt: row.first_at, expiresAt: row.expires_at };
  }

  /**
   * 对话级外发放行（D73 P2 后续）：用户在 `egress` 卡上选了更长时长时由网关写入。
   * `scope` 为 `'all'`（本对话所有外发通道）或 bash 通道的同一命令（按命令原文哈希）。
   * `expiresAt` 传批准时刻的污点窗口到期时间；`mark()`（应用数据再次读取，污点置位或
   * 续期）会清掉该对话的全部放行——放行不会越过任何一个污点窗口。
   */
  async allowEgress(
    conversationId: string,
    scope: 'all' | { command: string },
    expiresAt: number,
  ): Promise<void> {
    await this.#deps.db
      .prepare(
        `insert into egress_allows (conversation_id, scope, expires_at) values (?, ?, ?)
         on conflict(conversation_id, scope) do update set
           expires_at = ${sqlMax(this.#deps.db.dialect, 'egress_allows.expires_at', 'excluded.expires_at')}`,
      )
      .run(
        conversationId,
        scope === 'all' ? 'all' : `cmd:${createHash('sha256').update(scope.command).digest('hex')}`,
        expiresAt,
      );
  }

  /**
   * 该对话此刻是否已有覆盖这次外发的放行（`'all'` 行，或 bash 通道的同一命令行，均未过期）。
   * 只看放行表本身；调用方（网关 `egressCheck`）已先确认污点与开关。
   */
  async egressAllowed(
    conversationId: string,
    channel: EgressChannel,
    target: string,
    now: number = this.#deps.clock.now(),
  ): Promise<boolean> {
    const rows = (await this.#deps.db
      .prepare('select scope from egress_allows where conversation_id = ? and expires_at > ?')
      .all(conversationId, now)) as Array<{ scope: string }>;
    if (rows.some((row) => row.scope === 'all')) return true;
    if (channel !== 'bash') return false;
    const commandScope = `cmd:${createHash('sha256').update(target).digest('hex')}`;
    return rows.some((row) => row.scope === commandScope);
  }

  /**
   * D140-3：写入一条网络放行（`request_network` 卡批准后由网关调用）。`scope` 按所选
   * 时长：`conversation` 沿用 `all` 行（同时也放行其他外发通道，与 D73「本对话内一直
   * 允许」同义）；`task` / `once` 编码 runId，只对该 run 生效。`hosts` 非空时该放行限定
   * 为主机白名单（追加在 scope 里，见 {@link NetworkAllowScope}）。`expiresAt` 由调用方
   * 给出（批准时刻的污点窗口），这里再向该对话当前的污点窗口夹紧——放行不越过任何污点
   * 窗口；`mark()`（应用数据再次读取）仍会清空全部行（D73 语义保留）。
   */
  async allowNetwork(
    identity: { runId: string; conversationId: string | null },
    scope: 'once' | 'task' | 'conversation',
    hosts: readonly string[],
    expiresAt: number,
  ): Promise<void> {
    const conversationId = identity.conversationId;
    if (conversationId === null) return;
    const base = scope === 'conversation' ? 'all' : `${scope}:${identity.runId}`;
    const scopeValue = hosts.length > 0 ? `${base}|${hosts.join(',')}` : base;
    const window = await this.conversationState(conversationId);
    const effective = window === null ? expiresAt : Math.min(expiresAt, window.expiresAt);
    await this.#deps.db
      .prepare(
        `insert into egress_allows (conversation_id, scope, expires_at) values (?, ?, ?)
         on conflict(conversation_id, scope) do update set
           expires_at = ${sqlMax(this.#deps.db.dialect, 'egress_allows.expires_at', 'excluded.expires_at')}`,
      )
      .run(conversationId, scopeValue, effective);
  }

  /**
   * D140-3：该 run 此刻可用的网络放行，null = 未允许。命中行：`all`（含其他外发通道
   * 写入的「本对话内」）、`task:<runId>`、`once:<runId>`，均未过期。多行命中时合并：
   * 任一行不限主机 → 不带 `hosts`（放开全部外网）；否则 `hosts` 为各行主机的并集。
   * 不含主机信息的旧行（`cmd:`）忽略。
   */
  async networkAllowed(
    identity: { runId: string; conversationId: string | null },
    now: number = this.#deps.clock.now(),
  ): Promise<{ hosts?: string[] } | null> {
    const conversationId = identity.conversationId;
    if (conversationId === null) return null;
    const rows = (await this.#deps.db
      .prepare('select scope from egress_allows where conversation_id = ? and expires_at > ?')
      .all(conversationId, now)) as Array<{ scope: string }>;
    let open = false;
    const hosts = new Set<string>();
    for (const row of rows) {
      const parsed = parseNetworkScope(row.scope);
      if (parsed === null) continue;
      if (parsed.kind !== 'all' && parsed.runId !== identity.runId) continue;
      if (parsed.hosts === null) {
        open = true;
      } else {
        for (const host of parsed.hosts) hosts.add(host);
      }
    }
    if (!open && hosts.size === 0) return null;
    return open ? {} : { hosts: [...hosts] };
  }

  /**
   * D140-3：消费「仅一次」的网络放行——网关在下一条命令启动前调用（`once:<runId>` 行
   * 只对一条命令有效）。删除该 run 的全部 once 行（不同主机集合的多次批准一并消费，
   * 安全侧：用过的放行不得继续可用）。
   */
  async consumeOnceNetwork(identity: {
    runId: string;
    conversationId: string | null;
  }): Promise<void> {
    const conversationId = identity.conversationId;
    if (conversationId === null) return;
    const rows = (await this.#deps.db
      .prepare('select scope from egress_allows where conversation_id = ?')
      .all(conversationId)) as Array<{ scope: string }>;
    const del = this.#deps.db.prepare(
      'delete from egress_allows where conversation_id = ? and scope = ?',
    );
    for (const row of rows) {
      const parsed = parseNetworkScope(row.scope);
      if (parsed !== null && parsed.kind === 'once' && parsed.runId === identity.runId) {
        await del.run(conversationId, row.scope);
      }
    }
  }

  /**
   * D140-3：run 终态清理——`task:<runId>` / `once:<runId>` 的网络放行随该 run 结束失效
   * （编排器在 `expireForRun` 的同一位置调用）。`all` 行是对话级的，不在这里动。
   */
  async expireNetworkForRun(runId: string): Promise<void> {
    const rows = (await this.#deps.db
      .prepare(
        "select conversation_id, scope from egress_allows where scope like 'task:%' or scope like 'once:%'",
      )
      .all()) as Array<{ conversation_id: string; scope: string }>;
    const del = this.#deps.db.prepare(
      'delete from egress_allows where conversation_id = ? and scope = ?',
    );
    for (const row of rows) {
      const parsed = parseNetworkScope(row.scope);
      if (parsed !== null && parsed.runId === runId) await del.run(row.conversation_id, row.scope);
    }
  }

  /**
   * 外发拦截点的统一入口：开关开着且该对话处于污点状态才返回状态，否则 null。判定按**对话**
   * （见 {@link conversationState}）：项目组里任一成员读过应用数据，所有成员的外发都要确认。
   */
  async guard(botId: string | null, conversationId: string | null): Promise<TaintState | null> {
    if (botId === null || conversationId === null) return null;
    if (!(await this.#deps.settings.get()).apps.taintGuard) return null;
    return await this.conversationState(conversationId);
  }

  /**
   * 污点随跨 Bot 交接传递（委派投递 / 结果贴回）：来源对话此刻有污点 → 目标 (Bot, 对话) 继承它
   * （保留来源的 `first_at`，`expires_at` 取两者较晚者——不因传递而延长）。不看开关。
   */
  async inherit(
    from: { botId: string; conversationId: string },
    to: { botId: string; conversationId: string },
  ): Promise<boolean> {
    const source =
      (await this.state(from.botId, from.conversationId)) ??
      (await this.conversationState(from.conversationId));
    if (source === null) return false;
    await this.#deps.db
      .prepare(
        `insert into app_taint (bot_id, conversation_id, first_at, expires_at) values (?, ?, ?, ?)
         on conflict(bot_id, conversation_id) do update set
           first_at = ${sqlMin(this.#deps.db.dialect, 'app_taint.first_at', 'excluded.first_at')},
           expires_at = ${sqlMax(this.#deps.db.dialect, 'app_taint.expires_at', 'excluded.expires_at')}`,
      )
      .run(to.botId, to.conversationId, source.firstAt, source.expiresAt);
    return true;
  }

  /** 对话删除：该对话所有 Bot 的污点行与外发放行一并删除。 */
  async deleteForConversation(conversationId: string): Promise<number> {
    await this.#deps.db
      .prepare('delete from egress_allows where conversation_id = ?')
      .run(conversationId);
    return (
      await this.#deps.db
        .prepare('delete from app_taint where conversation_id = ?')
        .run(conversationId)
    ).changes;
  }

  /**
   * Bot 删除：只删它在 `conversationIds`（它自己的私聊）里的行。它在项目组里的行保留到过期——
   * 项目组里其他成员读到过它的输出，对话级污点不能因它被删而消失。
   */
  async deleteForBotInConversations(
    botId: string,
    conversationIds: readonly string[],
  ): Promise<number> {
    let removed = 0;
    for (const conversationId of conversationIds) {
      removed += (
        await this.#deps.db
          .prepare('delete from app_taint where bot_id = ? and conversation_id = ?')
          .run(botId, conversationId)
      ).changes;
    }
    return removed;
  }

  /** 删除已过期的污点行与放行行，返回污点行删除数。 */
  async sweepExpired(now: number = this.#deps.clock.now()): Promise<number> {
    await this.#deps.db.prepare('delete from egress_allows where expires_at <= ?').run(now);
    return (await this.#deps.db.prepare('delete from app_taint where expires_at <= ?').run(now))
      .changes;
  }
}

/**
 * 外发闸门（`ToolGateway.egressCheck` 绑定了身份后的形态）：没有污点 → 立即返回；有污点 →
 * 等用户确认，拒绝 / 取消 / 对话轮不能等待时抛 `AppError`。工具层只依赖这个函数类型。
 */
export type EgressCheck = (
  input: { channel: EgressChannel; target: string; summary: string },
  options?: { signal?: AbortSignal | undefined },
) => Promise<unknown>;

/** 外发闸门抛出的错误 → 工具失败结果（拒绝要可继续：模型能调整做法）。 */
export function egressFailureResult(error: unknown): ToolResult {
  const code = error instanceof AppError ? error.code : undefined;
  if (code === 'APPROVAL_DENIED') {
    return {
      ok: false,
      content:
        '用户拒绝或取消了这次外发操作（本对话读取过连接应用的数据，外发需要逐次确认）。不要反复重试；调整做法或询问用户。',
      errorCode: 'APPROVAL_DENIED',
      outcome: 'not_started',
    };
  }
  return {
    ok: false,
    content: error instanceof Error ? error.message : String(error),
    errorCode: code ?? 'INTERNAL',
    outcome: 'not_started',
  };
}
