import {
  AppError,
  TRIGGER_BACKOFF_MAX_MINUTES,
  TRIGGER_CARD_TYPE,
  TRIGGER_CONTEXT_MAX,
  TRIGGER_MAX_PER_BOT,
  TRIGGER_MAX_PER_DAY,
  TRIGGER_MAX_PER_HOUR,
  TRIGGER_NOTE_MAX_CHARS,
  TRIGGER_PAUSE_AFTER_FAILURES,
  TRIGGER_STORM_BOOT_THRESHOLD,
  TRIGGER_STORM_WINDOW_MS,
  TRIGGER_TITLE_MAX_CHARS,
  parseWorkflowActionNote,
  triggerDisplayTitle,
  type Trigger,
  type TriggerEntry,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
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
  db: Database;
  /** runs.db (per-day / per-hour wake counting over trigger-reason runs). */
  runsDb: Database;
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
 * 看的功能——触发时不落卡（只有创建时落一张回执卡，暂时保留），免打扰时段
 * **不阻止执行**（照常唤醒、Bot 正常回复，用户回来自行读未读）。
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
  async recordBoot(): Promise<string> {
    const boot = await this.boots.record(this.#deps.version ?? null);
    this.#bootId = boot.id;
    const now = this.#deps.clock.now();
    // Housekeeping: boot rows only matter for the storm window and diagnostics.
    try {
      await this.boots.pruneBefore(now - 30 * 24 * 60 * 60 * 1000);
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'host_boots prune failed',
      );
    }
    const recent = await this.boots.since(now - TRIGGER_STORM_WINDOW_MS);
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
  async markCleanExit(): Promise<void> {
    if (this.#bootId === null) return;
    try {
      await this.boots.markCleanExit(this.#bootId);
    } catch {
      // Diagnostics only; a closed db must not fail shutdown.
    }
  }

  #armStormRelease(boot: HostBoot): void {
    this.#stormTimer?.();
    this.#stormTimer = this.#timers.setTimer(TRIGGER_STORM_WINDOW_MS, async () => {
      this.#stormTimer = null;
      if (this.#bootId !== boot.id) return;
      this.#stormSuppressed = false;
      this.#deps.logger.info(
        { bootId: boot.id },
        'app_start triggers resumed after a stable run window',
      );
      try {
        await this.evaluateAppStart(boot.id);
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
  async evaluateAppStart(bootId: string): Promise<number> {
    if (this.#stormSuppressed) {
      this.#deps.logger.warn({ bootId }, 'app_start evaluation suppressed (crash loop)');
      return 0;
    }
    const boot = await this.boots.get(bootId);
    if (boot === null) return 0;
    const now = this.#deps.clock.now();
    let enqueued = 0;
    for (const row of await this.store.listActiveByKind('app_start')) {
      try {
        if (row.expiresAt !== null && row.expiresAt <= now) {
          await this.#setStatus(row, 'done');
          continue;
        }
        if (row.lastFiredAt !== null && row.lastFiredAt >= boot.startedAt) continue;
        await this.#enqueueFire(row, bootId);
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
   * retry (§5.4 backoff) — execution never parks for quiet hours.
   */
  async #enqueueFire(
    row: Trigger,
    bootId: string,
    runAfter?: number,
    dedupeKeyOverride?: string,
  ): Promise<void> {
    await this.#deps.jobs.enqueue({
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
    const row = await this.store.get(payload.triggerId);
    if (row === null || row.status !== 'active') return;
    const boot = await this.boots.get(payload.bootId);
    if (boot === null) return;
    try {
      await this.#fire(row, boot);
    } catch (error) {
      await this.#fail(row, error);
    }
  }

  async #fire(row: StoredTrigger, boot: HostBoot): Promise<void> {
    const now = this.#deps.clock.now();
    // Idempotency: one trigger per boot (a crashed replay finds lastFiredAt set).
    if (row.lastFiredAt !== null && row.lastFiredAt >= boot.startedAt) return;
    if (row.expiresAt !== null && row.expiresAt <= now) {
      await this.#setStatus(row, 'done');
      return;
    }
    // 唯一会推迟执行的是**失败退避**（§5.4）：上一轮投递失败过、退避未结束 →
    // 排一次重试，而不是投递（否则连续失败会把每次启动都变成一次新的失败）。
    // `nextEligibleAt` 只由失败退避写入（冷却字段已于 2026-12-01 删除）。
    if (row.failures > 0 && row.nextEligibleAt !== null && row.nextEligibleAt > now) {
      await this.#enqueueFire(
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

    const bot = await this.#deps.bots.get(row.botId);
    const conversation = await this.#deps.conversations.get(row.conversationId);
    const isMember =
      conversation !== null &&
      (await this.#deps.conversations.memberBotIds(row.conversationId)).includes(row.botId);
    if (
      bot === null ||
      bot.status !== 'active' ||
      conversation === null ||
      conversation.readOnly ||
      !isMember
    ) {
      // The target is gone for good (deleted bot / removed from group / deleted
      // conversation): the trigger can never fire again.
      await this.#setStatus(row, 'cancelled');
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
    if ((await this.sentCount(row.botId, hourAgo, null)) >= TRIGGER_MAX_PER_HOUR) {
      this.#deps.logger.warn(
        { triggerId: row.id, botId: row.botId },
        'trigger fire dropped: hourly wake cap reached',
      );
      return;
    }
    const dayStart = localDayStart(now, this.#deps.timeZone);
    if (
      (await this.sentCount(row.botId, dayStart, row.ownerPrincipalId ?? null)) >=
      TRIGGER_MAX_PER_DAY
    ) {
      this.#deps.logger.info(
        { triggerId: row.id, botId: row.botId },
        'trigger fire skipped: daily wake cap reached',
      );
      return;
    }

    // D74 P1：note 带工作流动作标记时，触发动作走任务体系运行工作流（与右栏运行同一套，
    // 不唤醒对话轮）。启动失败抛给 #fire 的 catch → #fail 退避。
    const workflowAction = parseWorkflowActionNote(row.note);
    if (workflowAction !== null) {
      await this.#deps.orchestrator.startWorkflowTask({
        botId: row.botId,
        conversationId: row.conversationId,
        workflowId: workflowAction.spec.workflowId,
        inputs: workflowAction.spec.inputs,
        // 计入触发器自己的每日 / 每小时唤醒上限（与普通触发同一口径）。
        triggerReason: 'trigger',
        principalId: row.ownerPrincipalId ?? null,
      });
    } else {
      await this.#deps.orchestrator.deliverTriggerToBot({
        botId: row.botId,
        conversationId: row.conversationId,
        triggerId: row.id,
        triggerKind: row.kind,
        title: triggerDisplayTitle(row),
        note: row.note,
        ...(row.ownerPrincipalId != null ? { ownerPrincipalId: row.ownerPrincipalId } : {}),
      });
    }
    await this.store.update(row.id, {
      lastFiredAt: now,
      fireCount: row.fireCount + 1,
      failures: 0,
      lastError: null,
      ...(row.once ? { status: 'done' as const } : {}),
    });
    const updated = await this.store.get(row.id);
    if (updated !== null) this.#publishChanged(updated);
  }

  async #fail(row: StoredTrigger, error: unknown): Promise<void> {
    const failures = row.failures + 1;
    const message = error instanceof Error ? error.message : String(error);
    const now = this.#deps.clock.now();
    this.#deps.logger.error({ triggerId: row.id, failures, error: message }, 'trigger fire failed');
    const updated = await this.store.update(row.id, {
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
  async sentCount(botId: string, since: number, principalId: string | null): Promise<number> {
    const now = this.#deps.clock.now();
    const row = (await this.#deps.runsDb
      .prepare(
        `select count(*) as n from runs
         where bot_id = ? and trigger_reason = 'trigger'
           and created_at >= ? and created_at <= ?
           ${principalId != null && principalId.length > 0 ? 'and principal_id = ?' : ''}
           and (output_message_ids_json is not null and output_message_ids_json != '[]'
                or status in ('queued', 'running', 'waiting_approval', 'waiting_lease')
                -- D74 P1：带工作流动作的触发器直接起 workflow 子 run（完成后落一条任务结果卡），同样计入。
                or (loop_type = 'workflow' and status in ('completed', 'failed')))`,
      )
      .get(
        ...(principalId != null && principalId.length > 0
          ? [botId, since, now, principalId]
          : [botId, since, now]),
      )) as { n: number };
    return row.n;
  }

  // --- CRUD -----------------------------------------------------------------------

  async create(input: CreateTriggerInput): Promise<Trigger> {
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
    await this.#assertFireable(input.botId, input.conversationId);
    if ((await this.store.countLiveForBot(input.botId)) >= TRIGGER_MAX_PER_BOT) {
      throw new AppError(
        'INVALID_INPUT',
        `这个员工的触发器已达上限（最多 ${TRIGGER_MAX_PER_BOT} 个）`,
      );
    }
    const row = await this.store.insert({
      botId: input.botId,
      conversationId: input.conversationId,
      kind: input.kind,
      sourceJson: JSON.stringify({ kind: 'app_start' }),
      ...(title.length > 0 ? { title } : {}),
      note: note.slice(0, TRIGGER_NOTE_MAX_CHARS),
      once: input.once === true,
      expiresAt,
      ownerPrincipalId: input.ownerPrincipalId ?? null,
    });
    await this.#appendReceipt(row);
    this.#publishChanged(row);
    return publicTrigger(row);
  }

  /** One row with the bot name (RPC shape). */
  async #entry(row: StoredTrigger): Promise<TriggerEntry> {
    return { ...publicTrigger(row), botName: (await this.#deps.bots.get(row.botId))?.name ?? null };
  }

  async get(id: string): Promise<TriggerEntry | null> {
    const row = await this.store.get(id);
    return row === null ? null : await this.#entry(row);
  }

  async listForBotInConversation(botId: string, conversationId: string): Promise<Trigger[]> {
    return (await this.store.listLiveForBotInConversation(botId, conversationId)).map((row) =>
      publicTrigger(row),
    );
  }

  /** triggers.list: live rows with the bot name (panel). */
  async listEntries(conversationId?: string, ownerPrincipalId?: string): Promise<TriggerEntry[]> {
    const rows = await this.store.listLive(conversationId, ownerPrincipalId);
    return await Promise.all(rows.map(async (row) => this.#entry(row)));
  }

  /** 62.11 C13：按 id 写操作的归属校验（传入且不符 → NOT_FOUND）。 */
  async #assertOwned(id: string, ownerPrincipalId?: string | null): Promise<StoredTrigger> {
    const row = await this.store.get(id);
    if (row === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    if (ownerPrincipalId != null && ownerPrincipalId.length > 0) {
      if (row.ownerPrincipalId !== ownerPrincipalId) {
        throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
      }
    }
    return row;
  }

  async pause(id: string, ownerPrincipalId?: string | null): Promise<TriggerEntry> {
    const row = await this.#assertOwned(id, ownerPrincipalId);
    if (row.status !== 'active') throw new AppError('INVALID_INPUT', '这个触发器当前不在进行中');
    const updated = await this.store.update(id, { status: 'paused' });
    if (updated === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    this.#publishChanged(updated);
    return await this.#entry(updated);
  }

  async resume(id: string, ownerPrincipalId?: string | null): Promise<TriggerEntry> {
    const row = await this.#assertOwned(id, ownerPrincipalId);
    if (row.status !== 'paused') throw new AppError('INVALID_INPUT', '这个触发器当前不是暂停状态');
    if (row.expiresAt !== null && row.expiresAt <= this.#deps.clock.now()) {
      throw new AppError('INVALID_INPUT', '这个触发器已过期');
    }
    const updated = await this.store.update(id, { status: 'active' });
    if (updated === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    this.#publishChanged(updated);
    return await this.#entry(updated);
  }

  async cancel(id: string, ownerPrincipalId?: string | null): Promise<TriggerEntry> {
    await this.#assertOwned(id, ownerPrincipalId);
    const updated = await this.store.update(id, { status: 'cancelled' });
    if (updated === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    this.#publishChanged(updated);
    return await this.#entry(updated);
  }

  /** `trigger_cancel` tool: only this bot's own trigger of this conversation. */
  async cancelOwn(
    botId: string,
    conversationId: string,
    triggerId: string,
  ): Promise<{ ok: boolean; message: string }> {
    const row = await this.store.get(triggerId);
    if (row === null || row.botId !== botId || row.conversationId !== conversationId) {
      return { ok: false, message: `触发器 ${triggerId} 不存在或不属于你` };
    }
    if (row.status === 'cancelled' || row.status === 'done') {
      return { ok: false, message: `触发器 ${triggerId} 已经结束（${row.status}）` };
    }
    await this.store.update(triggerId, { status: 'cancelled' });
    const updated = await this.store.get(triggerId);
    if (updated !== null) this.#publishChanged(updated);
    return { ok: true, message: `已取消触发器「${triggerDisplayTitle(row)}」` };
  }

  // --- delivery cascades / handover ----------------------------------------------

  async deleteForConversation(conversationId: string): Promise<number> {
    const deleted = await this.store.deleteForConversation(conversationId);
    if (deleted > 0) this.#deps.publish?.('triggers.changed', { conversationId, triggerId: '' });
    return deleted;
  }

  /** 删除 Bot 前的清理（03-data-model 删除级联）。 */
  async prepareBotDeletion(botId: string): Promise<number> {
    return await this.store.deleteForBot(botId);
  }

  /** 移出项目组：该 Bot 在此对话的触发器取消。 */
  async cancelForBotInConversation(botId: string, conversationId: string): Promise<number> {
    const changed = await this.store.cancelForBotInConversation(botId, conversationId);
    if (changed > 0) this.#deps.publish?.('triggers.changed', { conversationId, triggerId: '' });
    return changed;
  }

  /** D88 移交：就地改归属（同一 id）。 */
  async transferTo(
    id: string,
    target: { botId: string; conversationId: string },
  ): Promise<Trigger> {
    const row = await this.store.get(id);
    if (row === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    if (row.botId === target.botId && row.conversationId === target.conversationId) {
      return publicTrigger(row);
    }
    await this.#assertFireable(target.botId, target.conversationId);
    // D74 P1：带工作流动作的触发器随 note 改归属，接手方必须有可运行的同一工作流；
    // 缺的话拒绝移交（否则每次启动只会反复失败直至暂停）。
    const workflowAction = parseWorkflowActionNote(row.note);
    if (workflowAction !== null) {
      const check = await this.#deps.orchestrator.validateWorkflowRun({
        botId: target.botId,
        workflowId: workflowAction.spec.workflowId,
        inputs: workflowAction.spec.inputs,
      });
      if (!check.ok) {
        throw new AppError(
          'INVALID_INPUT',
          `目标员工没有可运行的工作流「${workflowAction.spec.workflowId}」（${check.error}）：先让目标员工有这份工作流再移交`,
        );
      }
    }
    const updated = await this.store.reassign(id, target);
    if (updated === null) throw new AppError('NOT_FOUND', `触发器 ${id} 不存在`);
    this.#publishChanged(updated);
    return publicTrigger(updated);
  }

  async listLiveForBot(botId: string): Promise<Trigger[]> {
    return (await this.store.listLiveForBot(botId)).map((row) => publicTrigger(row));
  }

  async countLiveForBot(botId: string): Promise<number> {
    return await this.store.countLiveForBot(botId);
  }

  // --- context ---------------------------------------------------------------------

  /** `<triggers>` context section: this bot's live triggers here. '' = nothing to say. */
  async contextSection(botId: string, conversationId: string): Promise<string> {
    const rows = await this.store.listLiveForBotInConversation(botId, conversationId);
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
  async fireabilityWarnings(botId: string, conversationId: string): Promise<string[]> {
    const bot = await this.#deps.bots.get(botId);
    if (bot === null) return [];
    const warnings: string[] = [];
    if (!bot.profile.behavior.proactive) {
      warnings.push(
        '该员工已关闭主动消息：触发器到点不会唤醒，需要用户在员工设置里打开「主动消息」。',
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

  async #assertFireable(botId: string, conversationId: string): Promise<void> {
    const bot = await this.#deps.bots.get(botId);
    if (!bot || bot.status !== 'active') {
      throw new AppError('NOT_FOUND', '员工不存在或已删除');
    }
    const conversation = await this.#deps.conversations.get(conversationId);
    if (!conversation || conversation.readOnly) {
      throw new AppError('NOT_FOUND', '对话不存在或已删除');
    }
    if (!(await this.#deps.conversations.memberBotIds(conversationId)).includes(botId)) {
      throw new AppError('INVALID_INPUT', '员工不在该对话中');
    }
  }

  async #setStatus(row: StoredTrigger, status: 'done' | 'cancelled'): Promise<void> {
    const updated = await this.store.update(row.id, { status });
    if (updated !== null) this.#publishChanged(updated);
  }

  async #appendReceipt(row: StoredTrigger): Promise<void> {
    const messages = this.#deps.messages;
    if (messages === undefined) return;
    try {
      const card = await messages.append({
        conversationId: row.conversationId,
        senderType: 'system',
        kind: 'card',
        cardType: TRIGGER_CARD_TYPE,
        cardOwnerBotId: row.botId,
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
