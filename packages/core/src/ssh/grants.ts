/**
 * SSH 命令级持续授权（D152，docs/design/65-ssh-ops.md §4.5 / §9.2）。
 *
 * 键：`(bot_id, host_id, verb, action_hash, conversation_id)`。`action_hash` 对
 * `exec` 是**精确命令字符串**的 SHA-256（不归一化空白，保守）；对 P1 的 SFTP 是
 * 规范化 target 的 SHA-256。授权只覆盖「这一条命令」，不提供「该主机任意 exec」档。
 *
 * 作用域：
 * - `conversation_id` 非空 = 只在该对话内有效（`conversation` 档）；
 * - `conversation_id IS NULL` = 对该 Bot 总是允许（`bot` 档）。
 *
 * 有效期固定 `SSH_GRANT_TTL_MS`（7 天），过期视为无效；撤销写 `revoked_at`，行保留
 * 作审计。**本模块不执行命令、不判断命令是否安全**：root / sudo / 破坏性命令的
 * 资格由 `sshRoutineGate` 在创建前把关（每次执行也复检）。
 *
 * 安全：审计只写 grant id / bot / host / verb / hash 前缀 / actionPreview；命令原文
 * 不进审计（§11.1）。
 */

import { newId, SSH_GRANT_TTL_MS, type SshGrantSummary, type SshGrantVerb } from '@kepcup/shared';
import type { Clock } from '../infra/clock.js';
import type { Database } from '../data/types.js';
import { sqlIs } from '../domain/dialect.js';

export interface SshGrantRow extends SshGrantSummary {
  /** 精确动作 hash（exec = 命令字符串的 SHA-256）；用于匹配，不展示。 */
  actionHash: string;
  /** 来源审批卡（用户点击「本对话内 / 对该 Bot」的那一张）。 */
  approvalId: string | null;
}

interface SshGrantDbRow {
  id: string;
  bot_id: string;
  host_id: string;
  conversation_id: string | null;
  verb: string;
  action_hash: string;
  action_preview: string;
  approval_id: string | null;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

function toGrant(row: SshGrantDbRow): SshGrantRow {
  return {
    id: row.id,
    botId: row.bot_id,
    hostId: row.host_id,
    conversationId: row.conversation_id,
    verb: row.verb as SshGrantVerb,
    actionPreview: row.action_preview,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    actionHash: row.action_hash,
    approvalId: row.approval_id,
  };
}

/** 展示串上限（设计 §4.5：`action_preview` ≤512 字符；不参与匹配）。 */
const ACTION_PREVIEW_MAX_CHARS = 512;
/** 审计里的 hash 前缀长度：足够关联，不复制完整命令 hash。 */
const AUDIT_HASH_PREFIX_CHARS = 12;

export class SshHostGrants {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #audit:
    { recordSystem(action: string, detail: Record<string, unknown>): unknown } | undefined;
  readonly #redact: (text: string) => string;

  constructor(deps: {
    db: Database;
    clock: Clock;
    /** 可选脱敏（`SecretsService.redact`）；缺省原样。落库 / 审计前统一应用。 */
    redact?: ((text: string) => string) | undefined;
    /** 可选审计落点：创建 / 使用 / 撤销各记一条 `ssh_grant_*`。 */
    audit?: { recordSystem(action: string, detail: Record<string, unknown>): unknown } | undefined;
  }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#redact = deps.redact ?? ((text) => text);
    this.#audit = deps.audit;
  }

  /**
   * 创建授权；同一 `(bot, host, verb, action_hash, conversation 等值)` 已有 live 且
   * 未过期的授权时直接复用它（幂等，不插新行）。
   *
   * 单条 `insert … select … where not exists` 让「查 + 插」原子化：并发创建同一
   * 授权时只有一条插入成功，其余读取已存在的行（`conversation_id` 的 NULL 语义
   * 由方言 helper 处理）。
   */
  async create(input: {
    botId: string;
    hostId: string;
    conversationId?: string | null;
    verb: SshGrantVerb;
    actionHash: string;
    actionPreview: string;
    approvalId?: string | null;
  }): Promise<SshGrantRow> {
    const conversationId = input.conversationId ?? null;
    const now = this.#clock.now();
    const id = newId('sshg');
    const preview = this.#redact(input.actionPreview).slice(0, ACTION_PREVIEW_MAX_CHARS);
    const inserted = await this.#db
      .prepare(
        `insert into ssh_host_grants
           (id, bot_id, host_id, conversation_id, verb, action_hash, action_preview,
            approval_id, created_at, expires_at, last_used_at, revoked_at)
         select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, null
          where not exists (
            select 1 from ssh_host_grants
             where bot_id = ? and host_id = ? and verb = ? and action_hash = ?
               and ${sqlIs(this.#db.dialect, 'conversation_id')}
               and revoked_at is null and expires_at > ?
          )`,
      )
      .run(
        id,
        input.botId,
        input.hostId,
        conversationId,
        input.verb,
        input.actionHash,
        preview,
        input.approvalId ?? null,
        now,
        now + SSH_GRANT_TTL_MS,
        input.botId,
        input.hostId,
        input.verb,
        input.actionHash,
        conversationId,
        now,
      );
    if (inserted.changes > 0) {
      const created = await this.get(id);
      if (created === null) throw new Error(`ssh grant ${id} was not persisted`);
      await this.#record('ssh_grant_created', created);
      return created;
    }
    // Idempotent reuse (or a concurrent creator won the race): return the live row.
    const existing = await this.#findExact({
      botId: input.botId,
      hostId: input.hostId,
      verb: input.verb,
      actionHash: input.actionHash,
      conversationId,
    });
    if (existing !== null) return existing;
    throw new Error('ssh grant insert was skipped without a live existing row');
  }

  /** The live, unexpired row of one exact grant key (`conversation` 等值). */
  async #findExact(input: {
    botId: string;
    hostId: string;
    verb: SshGrantVerb;
    actionHash: string;
    conversationId: string | null;
  }): Promise<SshGrantRow | null> {
    const row = (await this.#db
      .prepare(
        `select * from ssh_host_grants
          where bot_id = ? and host_id = ? and verb = ? and action_hash = ?
            and ${sqlIs(this.#db.dialect, 'conversation_id')}
            and revoked_at is null and expires_at > ?
          order by created_at desc, id desc limit 1`,
      )
      .get(
        input.botId,
        input.hostId,
        input.verb,
        input.actionHash,
        input.conversationId,
        this.#clock.now(),
      )) as SshGrantDbRow | undefined;
    return row !== undefined ? toGrant(row) : null;
  }

  async get(id: string): Promise<SshGrantRow | null> {
    const row = (await this.#db.prepare('select * from ssh_host_grants where id = ?').get(id)) as
      SshGrantDbRow | undefined;
    return row ? toGrant(row) : null;
  }

  /**
   * 命中的有效授权：先查 conversation 精确行，再查 Bot 级（`conversation_id IS NULL`）
   * 行；两者都要求未撤销且未过期。`conversationId` 为 null 时只匹配 Bot 级。
   */
  async find(input: {
    botId: string;
    hostId: string;
    verb: SshGrantVerb;
    actionHash: string;
    conversationId: string | null;
  }): Promise<SshGrantRow | null> {
    const now = this.#clock.now();
    if (input.conversationId !== null) {
      const exact = (await this.#db
        .prepare(
          `select * from ssh_host_grants
            where bot_id = ? and host_id = ? and verb = ? and action_hash = ?
              and conversation_id = ? and revoked_at is null and expires_at > ?
            order by created_at desc, id limit 1`,
        )
        .get(
          input.botId,
          input.hostId,
          input.verb,
          input.actionHash,
          input.conversationId,
          now,
        )) as SshGrantDbRow | undefined;
      if (exact !== undefined) return toGrant(exact);
    }
    const botLevel = (await this.#db
      .prepare(
        `select * from ssh_host_grants
          where bot_id = ? and host_id = ? and verb = ? and action_hash = ?
            and conversation_id is null and revoked_at is null and expires_at > ?
          order by created_at desc, id limit 1`,
      )
      .get(input.botId, input.hostId, input.verb, input.actionHash, now)) as
      SshGrantDbRow | undefined;
    return botLevel !== undefined ? toGrant(botLevel) : null;
  }

  /**
   * 使用记录：只对 live 且未过期的行写 `last_used_at`；更新成功才审计
   * `ssh_grant_used`（过期 / 已撤销的 grant 不会因为一次调用留下使用记录）。
   */
  async noteUsed(id: string): Promise<boolean> {
    const now = this.#clock.now();
    const grant = await this.get(id);
    if (grant === null || grant.revokedAt !== null || grant.expiresAt <= now) return false;
    const changed = (
      await this.#db
        .prepare(
          `update ssh_host_grants set last_used_at = ?
            where id = ? and revoked_at is null and expires_at > ?`,
        )
        .run(now, id, now)
    ).changes;
    if (changed === 0) return false;
    await this.#record('ssh_grant_used', { ...grant, lastUsedAt: now });
    return true;
  }

  /** 撤销一条授权（写 `revoked_at`，行保留）；已撤销 / 不存在返回 false。 */
  async revoke(id: string): Promise<boolean> {
    const grant = await this.get(id);
    if (grant === null || grant.revokedAt !== null) return false;
    const changed = (
      await this.#db
        .prepare('update ssh_host_grants set revoked_at = ? where id = ? and revoked_at is null')
        .run(this.#clock.now(), id)
    ).changes;
    if (changed === 0) return false;
    await this.#record('ssh_grant_revoked', grant);
    return true;
  }

  /**
   * 主机删除 / 身份字段变更：撤销该主机的全部授权（返回撤销条数）。
   * 行保留，审计逐条记录。
   */
  async revokeForHost(hostId: string): Promise<number> {
    return await this.#revokeWhere('host_id = ?', [hostId]);
  }

  /** Bot 删除 / 插件停用：撤销该 Bot 的全部授权（返回撤销条数）。 */
  async revokeForBot(botId: string): Promise<number> {
    return await this.#revokeWhere('bot_id = ?', [botId]);
  }

  /**
   * D152 Phase 4A：绑定移除 / 移交：撤销该 `(bot, host)` 的全部授权（返回撤销
   * 条数）。同一个 Bot 在别的主机上的授权、别的 Bot 在这台主机上的授权都不动。
   */
  async revokeForBotAndHost(botId: string, hostId: string): Promise<number> {
    return await this.#revokeWhere('bot_id = ? and host_id = ?', [botId, hostId]);
  }

  /**
   * D152 Phase 4A：启动 sweep。过期授权本来就被 `find` / `list` 判为无效（lazy
   * expiry），这里只把 `revoked_at` 补写成 `expires_at`，让「过期」与「撤销」在
   * 审计视图里可区分且不再重复扫描；行保留（不删审计历史）。返回处理条数。
   */
  async sweepExpired(): Promise<number> {
    const now = this.#clock.now();
    const result = await this.#db
      .prepare(
        `update ssh_host_grants set revoked_at = expires_at
          where revoked_at is null and expires_at <= ?`,
      )
      .run(now);
    return result.changes;
  }

  /** 对话删除 / 解绑：撤销该对话作用域的授权（Bot 级授权不动）。 */
  async revokeForConversation(conversationId: string): Promise<number> {
    return await this.#revokeWhere('conversation_id = ?', [conversationId]);
  }

  /**
   * D152 4B review: project overlay lost ssh-ops for ONE Bot — revoke that Bot's
   * conversation-scoped grants only (other members / its own bot-level grants stay).
   */
  async revokeForBotAndConversation(botId: string, conversationId: string): Promise<number> {
    return await this.#revokeWhere('bot_id = ? and conversation_id = ?', [botId, conversationId]);
  }

  /** live（未撤销）且未过期的授权，按 `created_at desc`；可按 Bot / 主机过滤。 */
  async list(filter: { botId?: string; hostId?: string } = {}): Promise<SshGrantSummary[]> {
    const clauses: string[] = ['revoked_at is null', 'expires_at > ?'];
    const params: unknown[] = [this.#clock.now()];
    if (filter.botId !== undefined) {
      clauses.push('bot_id = ?');
      params.push(filter.botId);
    }
    if (filter.hostId !== undefined) {
      clauses.push('host_id = ?');
      params.push(filter.hostId);
    }
    const rows = (await this.#db
      .prepare(
        `select * from ssh_host_grants where ${clauses.join(' and ')}
          order by created_at desc, id desc`,
      )
      .all(...params)) as SshGrantDbRow[];
    return rows.map((row) => {
      const grant = toGrant(row);
      return {
        id: grant.id,
        botId: grant.botId,
        hostId: grant.hostId,
        conversationId: grant.conversationId,
        verb: grant.verb,
        actionPreview: grant.actionPreview,
        createdAt: grant.createdAt,
        expiresAt: grant.expiresAt,
        lastUsedAt: grant.lastUsedAt,
        revokedAt: grant.revokedAt,
      };
    });
  }

  async #revokeWhere(where: string, params: unknown[]): Promise<number> {
    const rows = (await this.#db
      .prepare(`select * from ssh_host_grants where ${where} and revoked_at is null`)
      .all(...params)) as SshGrantDbRow[];
    if (rows.length === 0) return 0;
    const now = this.#clock.now();
    const result = await this.#db
      .prepare(`update ssh_host_grants set revoked_at = ? where ${where} and revoked_at is null`)
      .run(now, ...params);
    for (const row of rows) {
      const grant = toGrant(row);
      await this.#record('ssh_grant_revoked', { ...grant, revokedAt: now });
    }
    return result.changes;
  }

  /**
   * 审计一条 grant 事件。**只写展示信息**：grant id / bot / host / verb / hash 前缀 /
   * actionPreview；命令原文不落审计（`actionPreview` 已由调用方脱敏 + 截断）。
   */
  async #record(action: string, grant: SshGrantRow): Promise<void> {
    await this.#audit?.recordSystem(action, {
      grantId: grant.id,
      botId: grant.botId,
      hostId: grant.hostId,
      verb: grant.verb,
      actionSha256: grant.actionHash.slice(0, AUDIT_HASH_PREFIX_CHARS),
      actionPreview: grant.actionPreview,
      ...(grant.conversationId !== null ? { conversationId: grant.conversationId } : {}),
      ...(grant.approvalId !== null ? { approvalId: grant.approvalId } : {}),
      expiresAt: grant.expiresAt,
    });
  }
}
