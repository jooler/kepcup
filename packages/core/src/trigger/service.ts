import {
  AppError,
  TRIGGER_BACKOFF_MAX_MINUTES,
  TRIGGER_CARD_TYPE,
  TRIGGER_CONTEXT_MAX,
  TRIGGER_COOLDOWN_MAX_SEC,
  TRIGGER_DEFAULT_COOLDOWN_SEC,
  TRIGGER_MAX_PER_BOT,
  TRIGGER_MAX_PER_DAY,
  TRIGGER_MAX_PER_HOUR,
  TRIGGER_NOTE_MAX_CHARS,
  TRIGGER_PAUSE_AFTER_FAILURES,
  TRIGGER_STORM_BOOT_THRESHOLD,
  TRIGGER_STORM_WINDOW_MS,
  TRIGGER_TITLE_MAX_CHARS,
  triggerDisplayTitle,
  type Trigger,
  type TriggerEntry,
} from '@kepcup/shared';
import type { SqliteDatabase } from '../infra/db.js';
import { realTimerScheduler, type Clock, type TimerScheduler } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import { localDayStart } from '../memory/local-date.js';
import type { BotsService } from '../domain/bots.js';
import type { ConversationsService } from '../domain/conversations.js';
import type { JobsService, JobRow } from '../domain/jobs.js';
import type { MessagesService } from '../domain/messages.js';
import type { Orchestrator } from '../dispatch/orchestrator.js';
import { untrustedBlock } from '../infra/data-boundary.js';
import { evaluateGuard, inQuietHours, parseQuietHours } from '../schedule/guard.js';
import { HostBootsStore, TriggersStore, type HostBoot, type StoredTrigger } from './store.js';

export interface TriggerServiceDeps {
  /** main.db (triggers / host_boots). */
  db: SqliteDatabase;
  /** runs.db (per-day / per-hour wake counting over trigger-reason runs). */
  runsDb: SqliteDatabase;
  clock: Clock;
  logger: CoreLogger;
  timeZone: string;
  bots: BotsService;
  conversations: ConversationsService;
  jobs: JobsService;
  /** Mailbox delivery of the trigger message (reason='trigger'). */
  orchestrator: Orchestrator;
  /** D146 §8: receipt cards. Optional in stripped unit setups. */
  messages?: MessagesService | undefined;
  /** RPC events (triggers.changed). */
  publish?: ((event: string, payload: unknown) => void) | undefined;
  /** Injectable timer arming (storm release); tests drive it virtually. */
  timers?: TimerScheduler | undefined;
  /** App version written to host_boots (diagnostics only). */
  version?: string | null | undefined;
}

export interface CreateTriggerInput {
  botId: string;
  conversationId: string;
  /** MVP: only 'app_start' (the tool / RPC schema already narrows it). */
  kind: 'app_start';
  note: string;
  title?: string | undefined;
  once?: boolean | undefined;
  cooldownSec?: number | undefined;
  expiresAt?: number | null | undefined;
  /** 62.11 C13：归属主体（创建调用者）。缺省 / null = 单用户现状。 */
  ownerPrincipalId?: string | null;
}

/** A trigger row plus its ownership column (62.11 C13), for RPC entries. */
export function publicTrigger(row: StoredTrigger): Trigger {
  const { ownerPrincipalId: _owner, ...rest } = row;
  return rest;
}

/** Failure backoff, `failures` counted after this failure: 1 / 2 / 4 / 8 / 16 / 60 minutes. */
export function triggerFailureBackoffMs(failures: number): number {
  const minutes = Math.min(TRIGGER_BACKOFF_MAX_MINUTES, 2 ** Math.max(0, failures - 1));
  return Math.max(60_000, minutes * 60_000);
}

/**
 * Bot 条件触发器（D146，todo/bot-triggers.md）：把非时间触发源编译成一条
 * `trigger_fire` 持久作业，复用 jobs 去重、主动消息护栏与 orchestrator 投递。
 *
 * MVP 只有 `app_start`：进程启动、`jobsRunner.start()` 之后评估一次；同一个
 * 触发器每次启动最多触发一次（作业 dedupeKey + `last_fired_at >= boot.startedAt`
 * 双保险）。重启风暴抑制（D7）：窗口内启动次数达标时本轮全部抑制，稳定运行满
 * 窗口时长后同一 boot 内补评一次。
 *
 * 设计原则（用户 2026-12-01 拍板）：触发器是 Bot 自己给自己定的闹钟，不是给用户
 * 看的功能——触发时不落卡（只有创建时落一张回执卡，暂时保留），免打扰时段与冷却
 * 窗口都**不阻止执行**（照常唤醒、Bot 正常回复，用户回来自行读未读）。
 */
export class TriggerService {
  readonly store: TriggersStore;
  readonly boots: HostBootsStore;
  readonly #deps: TriggerServiceDeps;
  readonly #timers: TimerScheduler;
  #bootId: string | null = null;
  /** D7: this boot's app_start evaluation is suppressed (crash loop). */
  #stormSuppressed = false;
  #stormTimer: (() => void) | null = null;

  constructor(deps: TriggerServiceDeps) {
    this.#deps = deps;
    this.#timers = deps.timers ?? realTimerScheduler;
    this.store = new TriggersStore(deps.db, deps.clock);
    this.boots = new HostBootsStore(deps.db, deps.clock);
  }

  // --- lifecycle -------------------------------------------------------------

  /** Records this process start; returns the boot id used by app_start dedupe keys. */
  recordBoot(): string {
    const boot = this.boots.record(this.#deps.version ?? null);
    this.#bootId = boot.id;
    const now = this.#deps.clock.now();
    // Housekeeping: boot rows only matter for the storm window and diagnostics.
    try {
      this.boots.pruneBefore(now - 30 * 24 * 60 * 60 * 1000);
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'host_boots prune failed',
      );
    }
    const recent = this.boots.since(now - TRIGGER_STORM_WINDOW_MS);
    if (recent.length >= TRIGGER_STORM_BOOT_THRESHOLD) {
      this.#stormSuppressed = true;
      this.#deps.logger.warn(
        { bootId: boot.id, bootsInWindow: recent.length },
        'app_start triggers suppressed: crash loop detected; re-evaluating after a stable window',
      );
      this.#armStormRelease(boot);
    }
    return boot.id;
  }

  /** Test hook / close(): ends the storm timer. */
  stop(): void {
    this.#stormTimer?.();
    this.#stormTimer = null;
  }

  /** close(): writes host_boots.clean_exit = 1 for this process start. */
  markCleanExit(): void {
    if (this.#bootId === null) return;
    try {
      this.boots.markCleanExit(this.#bootId);
    } catch {
      // Diagnostics only; a closed db must not fail shutdown.
    }
  }

  #armStormRelease(boot: HostBoot): void {
    this.#stormTimer?.();
    this.#stormTimer = this.#timers.setTimer(TRIGGER_STORM_WINDOW_MS, () => {
      this.#stormTimer = null;
      if (this.#bootId !== boot.id) return;
      this.#stormSuppressed = false;
      this.#deps.logger.info(
        { bootId: boot.id },
        'app_start triggers resumed after a stable run window',
      );
      try {
        this.evaluateAppStart(boot.id);
      } catch (error) {
        this.#deps.logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'app_start trigger evaluation after storm release failed',
        );
      }
    });
  }

  // --- app_start evaluation ---------------------------------------------------

  /**
   * Startup: enqueues `trigger_fire` jobs for every active app_start row that has not
   * fired during this boot. Only enqueues — the wake itself runs in jobs-runner, so a
   * failing evaluation never blocks startup (callers still wrap it in try/catch).
   */
  evaluateAppStart(bootId: string): number {
    if (this.#stormSuppressed) {
      this.#deps.logger.warn({ bootId }, 'app_start evaluation suppressed (crash loop)');
      return 0;
    }
    const boot = this.boots.get(bootId);
    if (boot === null) return 0;
    const now = this.#deps.clock.now();
    let enqueued = 0;
    for (const row of this.store.listActiveByKind('app_start')) {
      try {
        if (row.expiresAt !== null && row.expiresAt <= now) {
          this.#setStatus(row, 'done');
          continue;
        }
        if (row.lastFiredAt !== null && row.lastFiredAt >= boot.startedAt) continue;
        this.#enqueueFire(row, bootId);
        enqueued += 1;
      } catch (error) {
        // One broken row (or a failed enqueue) must not stop the others.
        this.#deps.logger.warn(
          {
            triggerId: row.id,
            error: error instanceof Error ? error.message : String(error),
          },
          'app_start trigger enqueue failed',
        );
      }
    }
    if (enqueued > 0) {
      this.#deps.logger.info({ bootId, enqueued }, 'app_start triggers enqueued');
    }
    return enqueued;
  }

  /**
   * Enqueues a fire job. `runAfter` / `dedupeKeyOverride` are only used by the failure
   * retry (§5.4 backoff) — execution never parks for quiet hours or cooldown.
   */
  #enqueueFire(row: Trigger, bootId: string, runAfter?: number, dedupeKeyOverride?: string): void {
    this.#deps.jobs.enqueue({
      type: 'trigger_fire',
      botId: row.botId,
      conversationId: row.conversationId,
      payload: { triggerId: row.id, bootId },
      priority: 2,
      dedupeKey: dedupeKeyOverride ?? `trigger_fire:${row.id}:boot:${bootId}`,
      runAfter: runAfter ?? this.#deps.clock.now(),
    });
  }

  // --- firing -----------------------------------------------------------------

  /** jobs-runner `trigger_fire` branch. */
  async runFireJob(job: JobRow): Promise<void> {
    const payload = JSON.parse(job.payload_json) as { triggerId?: unknown; bootId?: unknown };
    if (typeof payload.triggerId !== 'string' || typeof payload.bootId !== 'string') {
      this.#deps.logger.warn({ jobId: job.id }, 'trigger_fire job with malformed payload');
      return;
    }
    const row = this.store.get(payload.triggerId);
    if (row === null || row.status !== 'active') return;
    const boot = this.boots.get(payload.bootId);
    if (boot === null) return;
    try {
      this.#fire(row, boot);
    } catch (error) {
      this.#fail(row, error);
    }
  }

  #fire(row: StoredTrigger, boot: HostBoot): void {
    const now = this.#deps.clock.now();
    // Idempotency: one trigger per boot (a crashed replay finds lastFiredAt set).
    if (row.lastFiredAt !== null && row.lastFiredAt >= boot.startedAt) return;
    if (row.expiresAt !== null && row.expiresAt <= now) {
      this.#setStatus(row, 'done');
      return;
    }
    // 冷却（`cooldownSec`）不阻止执行：它只是记录 `nextEligibleAt` 给面板看。唯一还会
    // 推迟执行的是**失败退避**（§5.4）：上一轮投递失败过、退避未结束 → 排一次重试，
    // 而不是投递（否则连续失败会把每次启动都变成一次新的失败）。
    if (row.failures > 0 && row.nextEligibleAt !== null && row.nextEligibleAt > now) {
      this.#enqueueFire(
        row,
        boot.id,
        row.nextEligibleAt,
        `trigger_fire:${row.id}:boot:${boot.id}:retry:${row.failures}`,
      );
      this.#deps.logger.info(
        { triggerId: row.id, failures: row.failures, retryAt: row.nextEligibleAt },
        'trigger fire deferred by failure backoff',
      );
      return;
    }

    const bot = this.#deps.bots.get(row.botId);
    const conversation = this.#deps.conversations.get(row.conversationId);
    const isMember =
      conversation !== null &&
      this.#deps.conversations.memberBotIds(row.conversationId).includes(row.botId);
    if (
      bot === null ||
      bot.status !== 'active' ||
      conversation === null ||
      conversation.readOnly ||
      !isMember
    ) {
      // The target is gone for good (deleted bot / removed from group / deleted
      // conversation): the trigger can never fire again.
      this.#setStatus(row, 'cancelled');
      return;
    }

    // 护栏：主动开关仍然生效（用户显式关掉主动消息 = 不要 Bot 自己开口），每日上限用
    // 触发器自己的计数（D5，见下）。**免打扰不阻止触发**——触发器是 Bot 自己的闹钟，
    // 静音时段照常唤醒、照常回复，用户回来自行读未读（2026-12-01 决策）。
    const verdict = evaluateGuard({
      behavior: bot.profile.behavior,
      now,
      timeZone: this.#deps.timeZone,
      sentToday: 0,
      isEvent: true,
    });
    if (verdict.kind === 'defer' && verdict.reason !== 'quiet-hours') {
      this.#deps.logger.info(
        { triggerId: row.id, reason: verdict.reason },
        'trigger fire skipped by guardrails',
      );
      return;
    }

    const hourAgo = now - 60 * 60 * 1000;
    if (this.sentCount(row.botId, hourAgo, null) >= TRIGGER_MAX_PER_HOUR) {
      this.#deps.logger.warn(
        { triggerId: row.id, botId: row.botId },
        'trigger fire dropped: hourly wake cap reached',
      );
      return;
    }
    const dayStart = localDayStart(now, this.#deps.timeZone);
    if (this.sentCount(row.botId, dayStart, row.ownerPrincipalId ?? null) >= TRIGGER_MAX_PER_DAY) {
      this.#deps.logger.info(
        { triggerId: row.id, botId: row.botId },
        'trigger fire skipped: daily wake cap reached',
      );
      return;
    }

    this.#deps.orchestrator.deliverTriggerToBot({
      botId: row.botId,
      conversationId: row.conversationId,
      triggerId: row.id,
      triggerKind: row.kind,
      title: triggerDisplayTitle(row),
      note: row.note,
      ...(row.ownerPrincipalId != null ? { ownerPrincipalId: row.ownerPrincipalId } : {}),
    });
    this.store.update(row.id, {
      lastFiredAt: now,
      fireCount: row.fireCount + 1,
      nextEligibleAt: now + row.cooldownSec * 1000,
      failures: 0,
      lastError: null,
      ...(row.once ? { status: 'done' as const } : {}),
    });
    const updated = this.store.get(row.id);
    if (updated !== null) this.#publishChanged(updated);
  }

  #fail(row: StoredTrigger, error: unknown): void {
    const failures = row.failures + 1;
    const message = error instanceof Error ? error.message : String(error);
    const now = this.#deps.clock.now();
    this.#deps.logger.error({ triggerId: row.id, failures, error: message }, 'trigger fire failed');
    const updated = this.store.update(row.id, {
      failures,
      lastError: message.slice(0, 500),
      nextEligibleAt: now + triggerFailureBackoffMs(failures),
      ...(failures >= TRIGGER_PAUSE_AFTER_FAILURES ? { status: 'paused' as const } : {}),
    });
    if (updated !== null) this.#publishChanged(updated);
  }

  // --- caps ---------------------------------------------------------------------

  /**
   * Trigger-reason wake runs since `since`. In-flight runs reserve a slot (the run row
   * is created synchronously by the delivery), same convention as the proactive cap.
   * `principalId` scopes the daily count per owner; the hourly cap passes null.
   */
  sentCount(botId: string, since: number, principalId: string | null): number {
    const now = this.#deps.clock.now();
    const row = this.#deps.runsDb
      .prepare(
        `select count(*) as n from runs
         where bot_id = ? and trigger_reason = 'trigger'
           and created_at >= ? and created_at <= ?
           ${principalId != null && principalId.length > 0 ? 'and principal_id = ?' : ''}
           and (output_message_ids_json is not null and output_message_ids_json != '[]'
                or status in ('queued', 'running', 'waiting_approval', 'waiting_lease'))`,
      )
      .get(
        ...(principalId != null && principalId.length > 0
          ? [botId, since, now, principalId]
          : [botId, since, now]),
      ) as { n: number };
    return row.n;
  }

  // --- CRUD -----------------------------------------------------------------------

  create(input: CreateTriggerInput): Trigger {
    const note = input.note.trim();
    if (note.length === 0) throw new AppError('INVALID_INPUT', '触发器的说明不能为空');
    if (input.kind !== 'app_start') {
      throw new AppError('INVALID_INPUT', '目前只支持应用重启触发器（kind = app_start）');
    }
    const title = (input.title ?? '').trim().slice(0, TRIGGER_TITLE_MAX_CHARS);
    const now = this.#deps.clock.now();
    const expiresAt = input.expiresAt ?? null;
    if (expiresAt !== null && expiresAt <= now) {
      throw new AppError('INVALID_INPUT', '过期时间必须晚于现在');
    }
    this.#assertFireable(input.botId, input.conversationId);
    if (this.store.countLiveForBot(input.botId) >= TRIGGER_MAX_PER_BOT) {
      throw new AppError(
        'INVALID_INPUT',
        `这个 Bot 的触发器已达上限（最多 ${TRIGGER_MAX_PER_BOT} 个）`,
      );
    }
    // `cooldownSec` 只记录（面板展示 / 事后诊断），不阻止执行：同一个触发器本来每次
    // 启动最多触发一次，冷却窗口不影响唤醒。字段与迁移保持不变，仅为契约兼容。
    const cooldownSec = Math.max(
      0,
      Math.min(
        TRIGGER_COOLDOWN_MAX_SEC,
        Math.round(input.cooldownSec ?? TRIGGER_DEFAULT_COOLDOWN_SEC),
      ),
    );
    const row = this.store.insert({
      botId: input.botId,
      conversationId: input.conversationId,
      kind: input.kind,
      sourceJson: JSON.stringify({ kind: 'app_start' }),
      ...(title.length > 0 ? { title } : {}),
      note: note.slice(0, TRIGGER_NOTE_MAX_CHARS),
      once: input.once === true,
      cooldownSec,
      expiresAt,
      ownerPrincipalId: input.ownerPrincipalId ?? null,
    });
    this.#appendReceipt(row);
    this.#publishChanged(row);
    return publicTrigger(row);
  }

  /** One row with the bot name (RPC shape). */
  #entry(row: StoredTrigger): TriggerEntry {
    return { ...publicTrigger(row), botName: this.#deps.bots.get(row.botId)?.name ?? null };
  }

  get(id: string): TriggerEntry | null {
    const row = this.store.get(id);
    return row === null ? null : this.#entry(row);
  }

  listForBotInConversation(botId: string, conversationId: string): Trigger[] {
    return this.store
      .listLiveForBotInConversation(botId, conversationId)
      .map((row) => publicTrigger(row));
  }

  /** triggers.list: live rows with the bot name (panel). */
  listEntries(conversationId?: string, ownerPrincipalId?: string): TriggerEntry[] {
    return this.store.listLive(conversationId, ownerPrincipalId).map((row) => this.#entry(row));
  }

  /** 62.11 C13：按 id 写操作的归属校验（传入且不符 → NOT_FOUND）。 */
  #assertOwned(id: string, ownerPrincipalId?: string | null): StoredTrigger {
    const row = this.store.get(id);
    if (row === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    if (ownerPrincipalId != null && ownerPrincipalId.length > 0) {
      if (row.ownerPrincipalId !== ownerPrincipalId) {
        throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
      }
    }
    return row;
  }

  pause(id: string, ownerPrincipalId?: string | null): TriggerEntry {
    const row = this.#assertOwned(id, ownerPrincipalId);
    if (row.status !== 'active') throw new AppError('INVALID_INPUT', '这个触发器当前不在进行中');
    const updated = this.store.update(id, { status: 'paused' });
    if (updated === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    this.#publishChanged(updated);
    return this.#entry(updated);
  }

  resume(id: string, ownerPrincipalId?: string | null): TriggerEntry {
    const row = this.#assertOwned(id, ownerPrincipalId);
    if (row.status !== 'paused') throw new AppError('INVALID_INPUT', '这个触发器当前不是暂停状态');
    if (row.expiresAt !== null && row.expiresAt <= this.#deps.clock.now()) {
      throw new AppError('INVALID_INPUT', '这个触发器已过期');
    }
    const updated = this.store.update(id, { status: 'active' });
    if (updated === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    this.#publishChanged(updated);
    return this.#entry(updated);
  }

  cancel(id: string, ownerPrincipalId?: string | null): TriggerEntry {
    this.#assertOwned(id, ownerPrincipalId);
    const updated = this.store.update(id, { status: 'cancelled' });
    if (updated === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    this.#publishChanged(updated);
    return this.#entry(updated);
  }

  /** `trigger_cancel` tool: only this bot's own trigger of this conversation. */
  cancelOwn(
    botId: string,
    conversationId: string,
    triggerId: string,
  ): { ok: boolean; message: string } {
    const row = this.store.get(triggerId);
    if (row === null || row.botId !== botId || row.conversationId !== conversationId) {
      return { ok: false, message: `触发器 ${triggerId} 不存在或不属于你` };
    }
    if (row.status === 'cancelled' || row.status === 'done') {
      return { ok: false, message: `触发器 ${triggerId} 已经结束（${row.status}）` };
    }
    this.store.update(triggerId, { status: 'cancelled' });
    const updated = this.store.get(triggerId);
    if (updated !== null) this.#publishChanged(updated);
    return { ok: true, message: `已取消触发器「${triggerDisplayTitle(row)}」` };
  }

  // --- delivery cascades / handover ----------------------------------------------

  deleteForConversation(conversationId: string): number {
    const deleted = this.store.deleteForConversation(conversationId);
    if (deleted > 0) this.#deps.publish?.('triggers.changed', { conversationId, triggerId: '' });
    return deleted;
  }

  /** 删除 Bot 前的清理（03-data-model 删除级联）。 */
  prepareBotDeletion(botId: string): number {
    return this.store.deleteForBot(botId);
  }

  /** 移出项目组：该 Bot 在此对话的触发器取消。 */
  cancelForBotInConversation(botId: string, conversationId: string): number {
    const changed = this.store.cancelForBotInConversation(botId, conversationId);
    if (changed > 0) this.#deps.publish?.('triggers.changed', { conversationId, triggerId: '' });
    return changed;
  }

  /** D88 移交：就地改归属（同一 id）。 */
  transferTo(id: string, target: { botId: string; conversationId: string }): Trigger {
    const row = this.store.get(id);
    if (row === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    if (row.botId === target.botId && row.conversationId === target.conversationId) {
      return publicTrigger(row);
    }
    this.#assertFireable(target.botId, target.conversationId);
    const updated = this.store.reassign(id, target);
    if (updated === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    this.#publishChanged(updated);
    return publicTrigger(updated);
  }

  listLiveForBot(botId: string): Trigger[] {
    return this.store.listLiveForBot(botId).map((row) => publicTrigger(row));
  }

  countLiveForBot(botId: string): number {
    return this.store.countLiveForBot(botId);
  }

  // --- context ---------------------------------------------------------------------

  /** `<triggers>` context section: this bot's live triggers here. '' = nothing to say. */
  contextSection(botId: string, conversationId: string): string {
    const rows = this.store.listLiveForBotInConversation(botId, conversationId);
    if (rows.length === 0) return '';
    const shown = rows.slice(0, TRIGGER_CONTEXT_MAX);
    const lines = [
      '你在本对话中的触发器（应用重启后由宿主评估，不需要你盯）：',
      untrustedBlock(
        shown
          .map((row) => `- [${row.id}] ${triggerDisplayTitle(row)}：${this.describe(row)}`)
          .join('\n'),
      ),
    ];
    if (rows.length > shown.length) {
      lines.push(`（另有 ${rows.length - shown.length} 个，用 trigger_list 查看）`);
    }
    return lines.join('\n');
  }

  /** One-line human description of a trigger (tools / cards / context). */
  describe(row: Trigger): string {
    const when = row.once ? '应用重启后触发一次' : '每次应用重启后触发';
    const parts = [when];
    if (row.expiresAt !== null) {
      parts.push(
        `过期时间 ${new Date(row.expiresAt).toISOString().slice(0, 16).replace('T', ' ')}`,
      );
    }
    if (row.status === 'paused') parts.push('已暂停');
    return parts.join('，');
  }

  /** 护栏提示（创建时给 Bot 一句提醒；不阻断创建）。 */
  fireabilityWarnings(botId: string, conversationId: string): string[] {
    const bot = this.#deps.bots.get(botId);
    if (bot === null) return [];
    const warnings: string[] = [];
    if (!bot.profile.behavior.proactive) {
      warnings.push(
        '该 Bot 已关闭主动消息：触发器到点不会唤醒，需要用户在 Bot 设置里打开「主动消息」。',
      );
    }
    const window = parseQuietHours(bot.profile.behavior.quiet_hours);
    if (window !== null && inQuietHours(this.#deps.clock.now(), window, this.#deps.timeZone)) {
      warnings.push('当前处在免打扰时段：照样会唤醒你并正常回复，用户回来自行读未读。');
    }
    if (conversationId.length === 0) warnings.push('没有对话上下文，触发器无法投递。');
    return warnings;
  }

  // --- internals ---------------------------------------------------------------------

  #assertFireable(botId: string, conversationId: string): void {
    const bot = this.#deps.bots.get(botId);
    if (!bot || bot.status !== 'active') {
      throw new AppError('NOT_FOUND', 'Bot 不存在或已删除');
    }
    const conversation = this.#deps.conversations.get(conversationId);
    if (!conversation || conversation.readOnly) {
      throw new AppError('NOT_FOUND', '对话不存在或已删除');
    }
    if (!this.#deps.conversations.memberBotIds(conversationId).includes(botId)) {
      throw new AppError('INVALID_INPUT', 'Bot 不在该对话中');
    }
  }

  #setStatus(row: StoredTrigger, status: 'done' | 'cancelled'): void {
    const updated = this.store.update(row.id, { status });
    if (updated !== null) this.#publishChanged(updated);
  }

  #appendReceipt(row: StoredTrigger): void {
    const messages = this.#deps.messages;
    if (messages === undefined) return;
    try {
      const card = messages.append({
        conversationId: row.conversationId,
        senderType: 'system',
        kind: 'card',
        cardType: TRIGGER_CARD_TYPE,
        cardTrigger: { triggerId: row.id, triggerEvent: 'created' },
      });
      this.#deps.publish?.('message.created', {
        conversationId: card.conversationId,
        message: card,
      });
    } catch (error) {
      this.#deps.logger.warn(
        { triggerId: row.id, error: error instanceof Error ? error.message : String(error) },
        'trigger receipt card failed',
      );
    }
  }

  #publishChanged(row: StoredTrigger | Trigger): void {
    this.#deps.publish?.('triggers.changed', {
      conversationId: row.conversationId,
      triggerId: row.id,
      ...('ownerPrincipalId' in row && row.ownerPrincipalId != null
        ? { ownerPrincipalId: row.ownerPrincipalId }
        : {}),
    });
  }
}
