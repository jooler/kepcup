import {
  AppError,
  SCHEDULE_CONTEXT_MAX,
  SCHEDULE_CREATED_EVENT,
  SCHEDULE_OFFER_DECLINE_MAX,
  SCHEDULE_OFFER_DECLINE_WINDOW_MS,
  SCHEDULE_OFFER_EVENT,
  describeScheduleWhen,
  parseWorkflowActionNote,
  scheduleDisplayTitle,
  workflowActionNoteText,
  type BotProfile,
  type Message,
  type Schedule,
  type ScheduleEntry,
  type ScheduleOfferContent,
  type ScheduleOrigin,
  type ScheduleReceiptSnapshot,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import { sqlIs, sqlJsonNumber, sqlJsonSet, sqlJsonText } from '../domain/dialect.js';
import { realTimerScheduler, type Clock, type TimerScheduler } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import { localDayStart, nextLocalMidnight } from '../memory/local-date.js';
import type { BotsService } from '../domain/bots.js';
import type { ConversationsService } from '../domain/conversations.js';
import type { JobsService, JobRow } from '../domain/jobs.js';
import type { RunsService } from '../domain/runs.js';
import type { MemoryService } from '../memory/service.js';
import type { MessagesService } from '../domain/messages.js';
import { untrustedBlock } from '../infra/data-boundary.js';
import { parseIsoOrThrow } from './when.js';
import type { Orchestrator } from '../dispatch/orchestrator.js';
import { SchedulesStore, type StoredSchedule } from './store.js';
import { nextCronFireAt, isValidCron } from './cron.js';
import {
  evaluateGuard,
  guardReasonText,
  inQuietHours,
  isLateEnough,
  parseQuietHours,
  type GuardVerdict,
} from './guard.js';

export interface ScheduleServiceDeps {
  /** main.db (schedules table). */
  db: Database;
  /** runs.db (daily-cap counting over scheduled response runs). */
  runsDb: Database;
  clock: Clock;
  /** Injectable timer arming; tests drive it virtually. */
  timers?: TimerScheduler | undefined;
  logger: CoreLogger;
  timeZone: string;
  bots: BotsService;
  conversations: ConversationsService;
  jobs: JobsService;
  runs: RunsService;
  /** Commitment lookups (content + status) and item re-checks before firing. */
  memory: MemoryService;
  /** Mailbox delivery of the trigger message (reason='scheduled'). */
  orchestrator: Orchestrator;
  /**
   * D80 visibility (optional in stripped unit setups): receipt cards on
   * creation, their status write-back, offer cards.
   */
  messages?: MessagesService | undefined;
  /** RPC events (message.created / message.updated / schedules.changed). */
  publish?: ((event: string, payload: unknown) => void) | undefined;
}

export interface CreateOnceInput {
  botId: string;
  conversationId: string;
  runAt: number;
  note: string;
  /** User-facing short name (D80); '' falls back to the note in displays. */
  title?: string | undefined;
  /** D80; defaults to 'commitment' with a commitmentId, else 'tool'. */
  origin?: ScheduleOrigin | undefined;
  commitmentId?: string | null;
  /** Commitment linkage may create overdue tasks (they fire with late_by). */
  allowPast?: boolean;
  /**
   * 62.11 C13：归属主体（创建调用者 / 事项归属）。同时给 conversationId 时
   * 校验资格（直聊 owner 匹配或在册）。缺省 / null = 单用户现状（NULL 行）。
   */
  ownerPrincipalId?: string | null;
}

export interface CreateCronInput {
  botId: string;
  conversationId: string;
  expression: string;
  timezone?: string | undefined;
  note: string;
  title?: string | undefined;
  origin?: ScheduleOrigin | undefined;
  commitmentId?: string | null;
  /** 62.11 C13：归属主体（同 CreateOnceInput.ownerPrincipalId）。 */
  ownerPrincipalId?: string | null;
}

/** `schedule` tool / offer card / butler routine (D80): `when` is ISO 8601 or cron. */
export interface CreateFromWhenInput {
  botId: string;
  conversationId: string;
  when: string;
  timezone?: string | null | undefined;
  note: string;
  title?: string | undefined;
  origin: ScheduleOrigin;
  /** 62.11 C13：归属主体（同 CreateOnceInput.ownerPrincipalId）。 */
  ownerPrincipalId?: string | null;
}

/**
 * D90: what a due workbench schedule hands off to. Implemented by TodoService (wired
 * after both services exist, so the dependency stays one-directional at construction).
 */
export interface WorkbenchDispatchPort {
  /**
   * Dispatches the todo of a due schedule (visible user message, routed like a user
   * message). Throws when the todo can no longer be dispatched — the schedule is then
   * cancelled and the todo falls back to draft.
   */
  dispatchScheduled(input: {
    todoId: string;
    scheduleId: string;
    fireAt: number;
    /** >1 minute late (missed while the app was closed / asleep), else null. */
    lateByMs: number | null;
  }): Promise<void>;
}

/** Creates a workbench todo's schedule (D90): `when` is ISO 8601 or cron (never 'now'). */
export interface CreateForTodoInput {
  todoId: string;
  /** Null: group assignee without a lead bot. */
  botId: string | null;
  conversationId: string;
  when: string;
  timezone?: string | null | undefined;
  title: string;
  note: string;
  /** 62.11 C13：归属主体（TodoService 传事项归属）。 */
  ownerPrincipalId?: string | null;
}

/** A validated `when` (D80 validateWhen). */
export type ParsedWhen =
  | { kind: 'once'; runAt: number; timezone: string }
  | { kind: 'cron'; expression: string; timezone: string; nextFireAt: number };

const NOTE_MAX_CHARS = 500;
const TITLE_MAX_CHARS = 40;
const QUESTION_MAX_CHARS = 200;

/**
 * Node clamps `setTimeout` delays above 2^31-1 ms down to 1 ms — an unclamped
 * far-future schedule (e.g. a yearly cron) would hot-loop: fire, find nothing
 * due, re-arm, fire again. Capping the delay makes the timer re-arm in large
 * steps until the occurrence is actually due (触发后重新计算 semantics).
 */
const TIMER_MAX_DELAY_MS = 2 ** 31 - 1 - 60_000;

/**
 * After a failed tick (BR-P10-003: a store read or jobs write threw) the
 * failing rows keep their due `next_fire_at`, so an immediate re-arm would
 * hot-loop at delay 0 if the failure persists. The next tick runs after this
 * backoff instead; successful ticks reset it.
 */
export const TICK_ERROR_RETRY_MS = 60_000;

/**
 * Proactive messaging domain (P10): owns the schedules table, the single
 * timer pointing at the nearest `next_fire_at`, the `schedule_fire` jobs, the
 * guardrails, missed-fire catch-up and the commitment linkage.
 *
 * Firing goes through the persistent job queue (`schedule_fire`, dedupe key
 * `schedule_fire:{id}:{fireAt}`) so an enqueue is never lost across a crash:
 * either the job survives and fires on boot, or the row still shows the
 * pending occurrence and startup catch-up picks it up.
 */
export class ScheduleService {
  readonly store: SchedulesStore;
  readonly #deps: ScheduleServiceDeps;
  readonly #timers: TimerScheduler;
  #timerCancel: (() => void) | null = null;
  #started = false;
  /** Set when a tick threw (BR-P10-003): the next re-arm backs off. */
  #tickFailed = false;
  /** D90: where due workbench schedules go (null until TodoService attaches). */
  #workbench: WorkbenchDispatchPort | null = null;

  constructor(deps: ScheduleServiceDeps) {
    this.#deps = deps;
    this.#timers = deps.timers ?? realTimerScheduler;
    this.store = new SchedulesStore(deps.db, deps.clock);
  }

  // --- lifecycle -------------------------------------------------------------

  /** D90: attaches the workbench dispatcher (TodoService) after construction. */
  attachWorkbench(port: WorkbenchDispatchPort): void {
    this.#workbench = port;
  }

  /** Loads active schedules and arms the single timer (startup). */
  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    await this.#reload();
  }

  stop(): void {
    this.#started = false;
    this.#timerCancel?.();
    this.#timerCancel = null;
  }

  /** Test hook: disarms the timer without ending the service (simulates sleep). */
  disarmTimerForTest(): void {
    this.#timerCancel?.();
    this.#timerCancel = null;
  }

  /** Re-arms the single timer at the nearest next_fire_at (触发后重新计算). */
  async #reload(): Promise<void> {
    this.#timerCancel?.();
    this.#timerCancel = null;
    if (!this.#started) return;
    let next: StoredSchedule | null;
    try {
      next = await this.store.earliestActive();
    } catch (error) {
      // Even a failing store read must not kill the timer chain (BR-P10-003):
      // retry after the backoff instead of never arming again.
      this.#deps.logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        'schedule timer reload failed; retrying after backoff',
      );
      this.#arm(TICK_ERROR_RETRY_MS);
      return;
    }
    if (next === null || next.nextFireAt === null) return;
    const delay = Math.min(
      Math.max(0, next.nextFireAt - this.#deps.clock.now()),
      TIMER_MAX_DELAY_MS,
    );
    this.#arm(delay);
  }

  #arm(delay: number): void {
    // A failed tick backs off (the failing rows keep their due fire time, so
    // the naive delay would be 0 and a persistent failure would hot-loop).
    const effective = this.#tickFailed ? Math.max(delay, TICK_ERROR_RETRY_MS) : delay;
    this.#timerCancel = this.#timers.setTimer(effective, async () => {
      this.#timerCancel = null;
      try {
        await this.#onDue();
        this.#tickFailed = false;
      } catch (error) {
        // One failed pass (store read / jobs enqueue) must not stop the
        // service forever: log, back off and re-arm below (BR-P10-003).
        this.#tickFailed = true;
        this.#deps.logger.error(
          { error: error instanceof Error ? error.message : String(error) },
          'schedule tick failed; retrying after backoff',
        );
      } finally {
        await this.#reload();
      }
    });
  }

  // --- creation ---------------------------------------------------------------

  /** `schedule` tool / commitment linkage: one-shot task at an absolute time. */
  async createOnce(input: CreateOnceInput): Promise<Schedule> {
    await this.#assertFireable(input.botId, input.conversationId);
    await this.#assertOwnerEligible(input.ownerPrincipalId, input.conversationId);
    const note = this.#cleanNote(input.note);
    if (!input.allowPast && input.runAt <= this.#deps.clock.now()) {
      throw new AppError('INVALID_INPUT', '时间在过去，无法创建定时任务');
    }
    const row = await this.store.insert({
      botId: input.botId,
      conversationId: input.conversationId,
      kind: 'once',
      runAt: input.runAt,
      timezone: this.#deps.timeZone,
      note,
      title: this.#cleanTitle(input.title),
      ...(input.origin !== undefined ? { origin: input.origin } : {}),
      ...(input.commitmentId !== undefined && input.commitmentId !== null
        ? { commitmentId: input.commitmentId }
        : {}),
      ...(input.ownerPrincipalId != null ? { ownerPrincipalId: input.ownerPrincipalId } : {}),
      nextFireAt: input.runAt,
    });
    await this.#reload();
    await this.#afterCreate(row);
    return row;
  }

  /** `schedule` tool: recurring task on a cron expression in a time zone. */
  async createCron(input: CreateCronInput): Promise<Schedule> {
    await this.#assertFireable(input.botId, input.conversationId);
    await this.#assertOwnerEligible(input.ownerPrincipalId, input.conversationId);
    const expression = input.expression.trim();
    if (!isValidCron(expression)) {
      throw new AppError('INVALID_INPUT', `无法识别的 cron 表达式：${expression}`);
    }
    const timezone = input.timezone?.trim() || this.#deps.timeZone;
    if (!isValidTimeZone(timezone)) {
      throw new AppError('INVALID_INPUT', `无法识别的时区：${timezone}`);
    }
    const note = this.#cleanNote(input.note);
    const next = nextCronFireAt(expression, timezone, this.#deps.clock.now());
    if (next === null) {
      throw new AppError('INVALID_INPUT', `无法计算 cron 表达式的下次触发时间：${expression}`);
    }
    const row = await this.store.insert({
      botId: input.botId,
      conversationId: input.conversationId,
      kind: 'cron',
      cron: expression,
      timezone,
      note,
      title: this.#cleanTitle(input.title),
      ...(input.origin !== undefined ? { origin: input.origin } : {}),
      ...(input.commitmentId !== undefined && input.commitmentId !== null
        ? { commitmentId: input.commitmentId }
        : {}),
      ...(input.ownerPrincipalId != null ? { ownerPrincipalId: input.ownerPrincipalId } : {}),
      nextFireAt: next,
    });
    await this.#reload();
    await this.#afterCreate(row);
    return row;
  }

  /**
   * Parses and validates `when` without creating anything (D80): offer cards
   * and butler routines are checked when proposed, created when confirmed.
   */
  validateWhen(when: string, timezone?: string | null): ParsedWhen {
    let iso: number | null;
    try {
      iso = parseIsoOrThrow(when);
    } catch (error) {
      throw new AppError('INVALID_INPUT', error instanceof Error ? error.message : String(error));
    }
    if (iso !== null) {
      if (iso <= this.#deps.clock.now()) {
        throw new AppError('INVALID_INPUT', '时间在过去，无法创建定时任务');
      }
      return { kind: 'once', runAt: iso, timezone: this.#deps.timeZone };
    }
    const expression = when.trim();
    if (!isValidCron(expression)) {
      throw new AppError('INVALID_INPUT', `无法识别的 cron 表达式：${expression}`);
    }
    const zone = timezone?.trim() || this.#deps.timeZone;
    if (!isValidTimeZone(zone)) throw new AppError('INVALID_INPUT', `无法识别的时区：${zone}`);
    const next = nextCronFireAt(expression, zone, this.#deps.clock.now());
    if (next === null) {
      throw new AppError('INVALID_INPUT', `无法计算 cron 表达式的下次触发时间：${expression}`);
    }
    return { kind: 'cron', expression, timezone: zone, nextFireAt: next };
  }

  /** Creates from an ISO 8601 / cron `when` (D80: tool, offer card, butler routine). */
  async createFromWhen(input: CreateFromWhenInput): Promise<Schedule> {
    const parsed = this.validateWhen(input.when, input.timezone);
    const common = {
      botId: input.botId,
      conversationId: input.conversationId,
      note: input.note,
      ...(input.title !== undefined ? { title: input.title } : {}),
      origin: input.origin,
      ...(input.ownerPrincipalId != null ? { ownerPrincipalId: input.ownerPrincipalId } : {}),
    };
    return parsed.kind === 'once'
      ? await this.createOnce({ ...common, runAt: parsed.runAt })
      : await this.createCron({
          ...common,
          expression: parsed.expression,
          timezone: parsed.timezone,
        });
  }

  /**
   * D90 workbench: the schedule of a todo (origin 'workbench'). The caller (TodoService)
   * validated the assignee — bot active, group writable, lead bot a member — so none of
   * `#assertFireable`'s checks run here (a group without a lead bot has no bot id at all).
   * The receipt card in the target conversation reads 「工作台安排：「标题」· 时间」.
   */
  async createForTodo(input: CreateForTodoInput): Promise<Schedule> {
    const parsed = this.validateWhen(input.when, input.timezone);
    const conversation = await this.#deps.conversations.get(input.conversationId);
    if (!conversation || conversation.readOnly) {
      throw new AppError('NOT_FOUND', '对话不存在或已删除');
    }
    await this.#assertOwnerEligible(input.ownerPrincipalId, input.conversationId);
    const title = input.title.trim().replace(/\s+/g, ' ');
    if (title.length === 0) throw new AppError('INVALID_INPUT', '事项标题不能为空');
    const row = await this.store.insert({
      botId: input.botId,
      conversationId: input.conversationId,
      kind: parsed.kind,
      ...(parsed.kind === 'once'
        ? { runAt: parsed.runAt, nextFireAt: parsed.runAt }
        : { cron: parsed.expression, nextFireAt: parsed.nextFireAt }),
      timezone: parsed.timezone,
      note: workbenchNote(input.note, title),
      title,
      origin: 'workbench',
      todoId: input.todoId,
      ...(input.ownerPrincipalId != null ? { ownerPrincipalId: input.ownerPrincipalId } : {}),
    });
    await this.#reload();
    await this.#afterCreate(row);
    return row;
  }

  /**
   * D90: moves an active workbench schedule to a new time in place (no cancel + rebuild:
   * the timeline keeps one receipt card), then rewrites the card's time and text.
   */
  async reschedule(id: string, when: string, timezone?: string | null): Promise<Schedule> {
    const row = await this.store.get(id);
    if (row === null) throw new AppError('NOT_FOUND', `定时任务 ${id} 不存在`);
    if (row.status !== 'active') throw new AppError('INVALID_INPUT', '该任务已结束，无法改期');
    const parsed = this.validateWhen(when, timezone);
    const updated = await this.store.updateTiming(
      id,
      parsed.kind === 'once'
        ? {
            kind: 'once',
            runAt: parsed.runAt,
            cron: null,
            timezone: parsed.timezone,
            nextFireAt: parsed.runAt,
          }
        : {
            kind: 'cron',
            runAt: null,
            cron: parsed.expression,
            timezone: parsed.timezone,
            nextFireAt: parsed.nextFireAt,
          },
    );
    if (updated === null) throw new AppError('NOT_FOUND', `定时任务 ${id} 不存在`);
    // An occurrence of the OLD time may already sit in the job queue (the timer enqueued it,
    // the runner has not picked it up): it must not fire after the move (cf. transferTo).
    for (const job of await this.#deps.jobs.pendingByDedupePrefix(`schedule_fire:${id}:`)) {
      if (job.type === 'schedule_fire') await this.#deps.jobs.cancelPending(job.id);
    }
    await this.#syncCards(updated);
    await this.#reload();
    return updated;
  }

  /** D90: the todo was renamed — the schedule title (and its receipt card) follows. */
  async retitle(id: string, title: string, note?: string): Promise<Schedule | null> {
    const row = await this.store.get(id);
    if (row === null) return null;
    const cleaned = title.trim().replace(/\s+/g, ' ');
    if (cleaned.length === 0) return row;
    const updated = await this.store.updateTiming(id, {
      title: cleaned,
      ...(note !== undefined ? { note: workbenchNote(note, cleaned) } : {}),
    });
    if (updated !== null && updated.status === 'active') await this.#syncCards(updated);
    return updated;
  }

  /** The schedule's timing in words (「每个工作日 09:00」), in the user's zone. */
  describeWhen(row: Pick<Schedule, 'kind' | 'runAt' | 'cron' | 'timezone'>): string {
    return describeScheduleWhen(row, {
      localTimeZone: this.#deps.timeZone,
      now: this.#deps.clock.now(),
    });
  }

  /**
   * Why a schedule will not fire as the user expects (D80): the bot's
   * proactive switch is off, or the first occurrence falls in quiet hours
   * (deferred to the quiet end). The tool result relays these to the user.
   */
  async fireabilityWarnings(row: Schedule): Promise<string[]> {
    const bot = row.botId === null ? null : await this.#deps.bots.get(row.botId);
    if (bot === null) return [];
    const behavior = bot.profile.behavior;
    const warnings: string[] = [];
    // Workbench dispatches are the user's own instruction (D90): the proactive switch and
    // quiet hours do not hold them back — quiet hours only get a heads-up.
    const workbench = row.origin === 'workbench';
    if (!behavior.proactive && !workbench) {
      warnings.push('该员工已关闭主动消息：到点不会发消息，需要用户在员工设置里打开「主动消息」。');
    }
    const window = parseQuietHours(behavior.quiet_hours);
    if (
      window !== null &&
      row.nextFireAt !== null &&
      inQuietHours(row.nextFireAt, window, this.#deps.timeZone)
    ) {
      const [start, end] = behavior.quiet_hours ?? ['', ''];
      warnings.push(
        workbench
          ? `触发时间落在该员工的免打扰时段（${start}–${end}）：工作台派发不受免打扰限制，会照常在这个时间发出。`
          : `触发时间落在免打扰时段（${start}–${end}），会推迟到免打扰结束后再发。`,
      );
    }
    return warnings;
  }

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

  /**
   * 62.11 C13：归属主体对该会话是否有资格——直聊 owner 匹配、dm / 项目组在册
   * （`conversation_principals`，未离开）、看板卡按其父项目在册。排期 / 监看同时
   * 带 owner 与 conversation_id 时必须一致（到期 run 的主体应能在该会话看到结果）。
   */
  async #ownerEligible(ownerPrincipalId: string, conversationId: string): Promise<boolean> {
    const conversation = await this.#deps.conversations.get(conversationId);
    if (conversation === null) return false;
    if (conversation.ownerPrincipalId === ownerPrincipalId) return true;
    if (await this.#deps.conversations.hasPrincipal(conversationId, ownerPrincipalId)) return true;
    return (
      conversation.type === 'card' &&
      conversation.parentProjectId !== null &&
      (await this.#deps.conversations.hasPrincipal(conversation.parentProjectId, ownerPrincipalId))
    );
  }

  async #assertOwnerEligible(
    ownerPrincipalId: string | null | undefined,
    conversationId: string,
  ): Promise<void> {
    if (ownerPrincipalId == null || ownerPrincipalId.length === 0) return;
    if (!(await this.#ownerEligible(ownerPrincipalId, conversationId))) {
      // 从该主体的视角这个会话不可见：NOT_FOUND（不泄露存在性，与会话资格校验同口径）。
      throw new AppError('NOT_FOUND', '对话不存在或无访问权限');
    }
  }

  /**
   * 62.11 C13：按 id 写操作的归属校验（传入且不符 → NOT_FOUND）；
   * 不传 / null = 现状零校验。
   */
  async #assertOwned(scheduleId: string, ownerPrincipalId?: string | null): Promise<void> {
    if (ownerPrincipalId == null || ownerPrincipalId.length === 0) return;
    const row = await this.store.get(scheduleId);
    if (row === null || row.ownerPrincipalId !== ownerPrincipalId) {
      throw new AppError('NOT_FOUND', `定时任务 ${scheduleId} 不存在`);
    }
  }

  #cleanNote(note: string): string {
    const cleaned = note.trim();
    if (cleaned.length === 0) throw new AppError('INVALID_INPUT', '定时任务说明不能为空');
    return cleaned.slice(0, NOTE_MAX_CHARS);
  }

  #cleanTitle(title: string | undefined): string {
    return (title ?? '').trim().replace(/\s+/g, ' ').slice(0, TITLE_MAX_CHARS);
  }

  // --- visibility (D80, todo/schedule-nudges.md §3.3) ---------------------------

  /**
   * After a creation: the receipt card (offers turn their own card into the
   * receipt instead) and the list refresh event.
   */
  async #afterCreate(row: Schedule): Promise<void> {
    if (row.origin !== 'offer') {
      // The user said yes in words and the bot scheduled it directly: the
      // pending offer for the same thing must not create a second one later.
      // (A workbench row is the user's own todo, not a bot's answer to an offer.)
      if (row.botId !== null && row.origin !== 'workbench') {
        await this.#resolvePendingOffers(
          row.botId,
          row.conversationId,
          'superseded',
          scheduleDisplayTitle(row),
        );
      }
      await this.#appendReceipt(row);
    }
    await this.#publishChanged(row);
  }

  #snapshot(row: Schedule): ScheduleReceiptSnapshot {
    return {
      id: row.id,
      botId: row.botId,
      title: scheduleDisplayTitle(row),
      // 展示用的快照：剥离工作流动作标记（含 inputs），不把原始 marker 落到卡片里。
      note: workflowActionNoteText(row.note),
      kind: row.kind,
      runAt: row.runAt,
      cron: row.cron,
      timezone: row.timezone,
      origin: row.origin,
      status: row.status,
      ...(row.todoId !== null ? { todoId: row.todoId } : {}),
    };
  }

  /** The card's text: what the bot's context (and search) sees of it. */
  #receiptText(row: Schedule, status: Schedule['status']): string {
    const title = scheduleDisplayTitle(row);
    const when = this.describeWhen(row);
    if (row.origin === 'workbench') {
      const suffix = status === 'cancelled' ? '（已取消）' : status === 'done' ? '（已完成）' : '';
      return `工作台安排：「${title}」· ${when}${suffix}`;
    }
    if (status === 'cancelled') return `定时任务「${title}」（${when}）已取消`;
    if (status === 'done') return `定时任务「${title}」（${when}）已完成`;
    if (parseWorkflowActionNote(row.note) !== null) {
      return `已设置定时任务「${title}」：${when}（到点运行工作流）`;
    }
    return row.origin === 'commitment'
      ? `记下了：${when}提醒「${title}」`
      : `已设置定时任务「${title}」：${when}`;
  }

  async #appendReceipt(row: Schedule): Promise<void> {
    const messages = this.#deps.messages;
    if (messages === undefined) return;
    try {
      const message = await messages.append({
        conversationId: row.conversationId,
        senderType: 'system',
        kind: 'system_event',
        event: SCHEDULE_CREATED_EVENT,
        text: this.#receiptText(row, row.status),
        schedule: this.#snapshot(row),
      });
      this.#deps.publish?.('message.created', { conversationId: row.conversationId, message });
      await this.#publishConversation(row.conversationId);
    } catch (error) {
      // The schedule exists either way; a missing card is cosmetic.
      this.#deps.logger.warn(
        { scheduleId: row.id, error: error instanceof Error ? error.message : String(error) },
        'schedule receipt card failed',
      );
    }
  }

  /** Status change of one row: persists, then writes back the receipt / offer card. */
  async #setStatus(row: Schedule, status: 'done' | 'cancelled'): Promise<void> {
    await this.store.update(row.id, { status, nextFireAt: null });
    await this.#syncCards({ ...row, status });
  }

  /** Receipt and accepted-offer cards carry `schedule.id`; their status follows the row. */
  async #syncCards(row: Schedule, cardText?: string): Promise<void> {
    await this.#publishChanged(row);
    if (this.#deps.messages === undefined) return;
    const dialect = this.#deps.db.dialect;
    try {
      const ids = (await this.#deps.db
        .prepare(
          `select id from messages
           where conversation_id = ? and kind = 'system_event'
             and ${sqlJsonText(dialect, 'content_json', '$.schedule.id')} = ?`,
        )
        .all(row.conversationId, row.id)) as Array<{ id: string }>;
      for (const { id } of ids) {
        const card = await this.#deps.messages.getById(id);
        const isOffer =
          (card?.content as { event?: string } | undefined)?.event === SCHEDULE_OFFER_EVENT;
        await this.#deps.db
          .prepare(
            `update messages set content_json = ${sqlJsonSet(dialect, 'content_json', [
              { path: '$.schedule.status', value: '?', type: 'text' },
              { path: '$.schedule.kind', value: '?', type: 'text' },
              { path: '$.schedule.runAt', value: '?', type: 'bigint' },
              { path: '$.schedule.cron', value: '?', type: 'text' },
              { path: '$.schedule.timezone', value: '?', type: 'text' },
              { path: '$.schedule.title', value: '?', type: 'text' },
              { path: '$.text', value: '?', type: 'text' },
            ])}
             where id = ?`,
          )
          .run(
            row.status,
            row.kind,
            row.runAt,
            row.cron,
            row.timezone,
            scheduleDisplayTitle(row),
            isOffer
              ? this.#offerText(row, 'accepted', row.status)
              : (cardText ?? this.#receiptText(row, row.status)),
            id,
          );
        await this.#publishMessageUpdated(id);
      }
    } catch (error) {
      this.#deps.logger.warn(
        { scheduleId: row.id, error: error instanceof Error ? error.message : String(error) },
        'schedule card write-back failed',
      );
    }
  }

  async #publishMessageUpdated(messageId: string): Promise<void> {
    const updated = (await this.#deps.messages?.getById(messageId)) ?? null;
    if (updated !== null) {
      this.#deps.publish?.('message.updated', {
        conversationId: updated.conversationId,
        message: updated,
      });
    }
  }

  /** Sidebar preview / ordering follow a new card (orchestrator #publishConversation). */
  async #publishConversation(conversationId: string): Promise<void> {
    const conversation = await this.#deps.conversations.get(conversationId);
    if (conversation !== null) this.#deps.publish?.('conversation.updated', { conversation });
  }

  async #publishChanged(row: Schedule): Promise<void> {
    // 62.11 C13：有归属才带 ownerPrincipalId（团队层据此只下发给归属成员）；
    // 无归属 = 单用户现状载荷不变。
    const ownerPrincipalId = (await this.store.get(row.id))?.ownerPrincipalId ?? null;
    this.#deps.publish?.('schedules.changed', {
      conversationId: row.conversationId,
      scheduleId: row.id,
      ...(ownerPrincipalId !== null ? { ownerPrincipalId } : {}),
    });
  }

  /**
   * `<schedules>` context section (D80 §3.4): this bot's active schedules in
   * this conversation, plus recent declined offers. '' = nothing to say.
   */
  async contextSection(botId: string, conversationId: string): Promise<string> {
    const rows = await this.store.listActiveForBotInConversation(botId, conversationId);
    const declined = await this.recentDeclinedOffers(botId, conversationId);
    if (rows.length === 0 && declined === 0) return '';
    const lines: string[] = [];
    if (rows.length > 0) {
      const shown = rows.slice(0, SCHEDULE_CONTEXT_MAX);
      // Titles / notes originate from model output and user material.
      lines.push(
        '你在本对话中的有效定时任务（已有的不要重复提议或创建）：',
        untrustedBlock(
          shown
            .map(
              (row) =>
                `- [${row.id}] ${scheduleDisplayTitle(row)}：${this.describeWhen(row)}${row.origin === 'workbench' ? '（工作台派给你的，不能自行取消）' : ''}`,
            )
            .join('\n'),
        ),
      );
      if (rows.length > shown.length)
        lines.push(`（另有 ${rows.length - shown.length} 个，用 list_schedules 查看）`);
    } else {
      lines.push('你在本对话中没有有效的定时任务。');
    }
    if (declined > 0) {
      lines.push(
        declined >= SCHEDULE_OFFER_DECLINE_MAX
          ? `用户最近 7 天在本对话拒绝过 ${declined} 次你的定时提议：除非用户主动要求，不要再提议定时或提醒。`
          : `用户最近 7 天在本对话拒绝过 ${declined} 次你的定时提议，提议前多想想用户是否真的需要。`,
      );
    }
    return lines.join('\n');
  }

  // --- offer cards (D80 §3.5) --------------------------------------------------

  /** Offers of this bot in this conversation the user declined within the window. */
  async recentDeclinedOffers(botId: string, conversationId: string): Promise<number> {
    const since = this.#deps.clock.now() - SCHEDULE_OFFER_DECLINE_WINDOW_MS;
    const dialect = this.#deps.db.dialect;
    const row = (await this.#deps.db
      .prepare(
        `select count(*) as n from messages
         where conversation_id = ? and kind = 'system_event'
           and ${sqlJsonText(dialect, 'content_json', '$.event')} = ?
           and ${sqlJsonText(dialect, 'content_json', '$.offer.botId')} = ?
           and ${sqlJsonText(dialect, 'content_json', '$.offer.status')} = 'declined'
           and coalesce(${sqlJsonNumber(dialect, 'content_json', '$.offer.decidedAt')}, created_at) >= ?`,
      )
      .get(conversationId, SCHEDULE_OFFER_EVENT, botId, since)) as { n: number };
    return row.n;
  }

  #offerText(
    offer: Pick<ScheduleOfferContent, 'title'> | Pick<Schedule, 'title' | 'note'>,
    status: ScheduleOfferContent['status'],
    scheduleStatus?: Schedule['status'],
  ): string {
    const title = 'note' in offer ? scheduleDisplayTitle(offer) : offer.title;
    switch (status) {
      case 'accepted':
        return scheduleStatus === 'cancelled'
          ? `定时提议「${title}」：用户设置过，后来取消了`
          : scheduleStatus === 'done'
            ? `定时提议「${title}」：已设置，已完成`
            : `定时提议「${title}」：用户点了「设置」，已创建`;
      case 'declined':
        return `定时提议「${title}」：用户点了「不用了」`;
      case 'superseded':
        return `定时提议「${title}」：已被新的提议取代`;
      case 'expired':
        return `定时提议「${title}」：时间已过，未设置`;
      default:
        return `定时提议「${title}」：等用户决定`;
    }
  }

  /**
   * offer_schedule tool: validates, enforces the decline back-off and the
   * duplicate check, supersedes this bot's pending offers here, then posts
   * the card. The card is the question — the model must not ask again in text.
   */
  async createOffer(input: {
    botId: string;
    conversationId: string;
    when: string;
    timezone?: string | null | undefined;
    title: string;
    note: string;
    question: string;
  }): Promise<{ ok: boolean; message: string }> {
    const messages = this.#deps.messages;
    if (messages === undefined) return { ok: false, message: '当前环境不支持定时提议卡' };
    await this.#assertFireable(input.botId, input.conversationId);
    const declined = await this.recentDeclinedOffers(input.botId, input.conversationId);
    if (declined >= SCHEDULE_OFFER_DECLINE_MAX) {
      return {
        ok: false,
        message: `用户最近 7 天已在本对话拒绝 ${declined} 次你的定时提议：不要再提议；用户明确要求提醒时直接用 schedule 创建。`,
      };
    }
    const title = this.#cleanTitle(input.title);
    if (title.length === 0) return { ok: false, message: 'title 不能为空' };
    const note = this.#cleanNote(input.note);
    const question = input.question.trim().slice(0, QUESTION_MAX_CHARS);
    if (question.length === 0) return { ok: false, message: 'question 不能为空' };
    const parsed = this.validateWhen(input.when, input.timezone);
    const duplicate = (
      await this.store.listActiveForBotInConversation(input.botId, input.conversationId)
    ).find((row) => scheduleDisplayTitle(row) === title);
    if (duplicate !== undefined) {
      return {
        ok: false,
        message: `本对话已有同名的定时任务「${title}」（${duplicate.id}，${this.describeWhen(duplicate)}），不要重复提议。`,
      };
    }
    await this.#supersedePendingOffers(input.botId, input.conversationId);
    const offer: ScheduleOfferContent = {
      botId: input.botId,
      title,
      note,
      when: input.when.trim(),
      timezone: parsed.kind === 'cron' ? parsed.timezone : null,
      question,
      status: 'pending',
    };
    const message = await messages.append({
      conversationId: input.conversationId,
      senderType: 'system',
      kind: 'system_event',
      event: SCHEDULE_OFFER_EVENT,
      text: this.#offerText(offer, 'pending'),
      offer,
    });
    this.#deps.publish?.('message.created', { conversationId: input.conversationId, message });
    await this.#publishConversation(input.conversationId);
    const when =
      parsed.kind === 'once'
        ? this.describeWhen({
            kind: 'once',
            runAt: parsed.runAt,
            cron: null,
            timezone: parsed.timezone,
          })
        : this.describeWhen({
            kind: 'cron',
            runAt: null,
            cron: parsed.expression,
            timezone: parsed.timezone,
          });
    return {
      ok: true,
      message: `提议卡已展示给用户（${when}）。不要再用文字重复问；用户点「设置」或「不用了」后卡片会显示结果，你下一轮从时间线看到。用户想换时间会直接回复你，届时再提一次或直接用 schedule 创建。`,
    };
  }

  async #supersedePendingOffers(botId: string, conversationId: string): Promise<void> {
    await this.#resolvePendingOffers(botId, conversationId, 'superseded');
  }

  /**
   * Closes this bot's pending offers in the conversation (optionally only the
   * one with `title`): superseded by a new offer / a direct creation, or
   * expired once the bot can no longer act on them (removed / deleted).
   * `conversationId` null = every conversation (bot deletion).
   */
  async #resolvePendingOffers(
    botId: string,
    conversationId: string | null,
    status: 'superseded' | 'expired',
    title?: string,
  ): Promise<void> {
    if (this.#deps.messages === undefined) return;
    const dialect = this.#deps.db.dialect;
    // `? is null` predicates are dropped by value: PostgreSQL cannot infer the
    // type of a bare parameter in `(? is null)`.
    const conversationFilter = conversationId === null ? '' : ' and conversation_id = ?';
    const titleFilter =
      title === undefined
        ? ''
        : ` and ${sqlJsonText(dialect, 'content_json', '$.offer.title')} = ?`;
    try {
      const ids = (await this.#deps.db
        .prepare(
          `select id from messages
           where kind = 'system_event'
             and ${sqlJsonText(dialect, 'content_json', '$.event')} = ?
             and ${sqlJsonText(dialect, 'content_json', '$.offer.botId')} = ?
             and ${sqlJsonText(dialect, 'content_json', '$.offer.status')} = 'pending'${titleFilter}${conversationFilter}`,
        )
        .all(
          ...[
            SCHEDULE_OFFER_EVENT,
            botId,
            ...(title === undefined ? [] : [title]),
            ...(conversationId === null ? [] : [conversationId]),
          ],
        )) as Array<{ id: string }>;
      for (const { id } of ids) await this.#setOfferStatus(id, status);
    } catch (error) {
      this.#deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'resolving pending schedule offers failed',
      );
    }
  }

  async #setOfferStatus(
    messageId: string,
    status: ScheduleOfferContent['status'],
    extra: { schedule?: Schedule } = {},
  ): Promise<void> {
    const card = (await this.#deps.messages?.getById(messageId)) ?? null;
    const offer = (card?.content as { offer?: ScheduleOfferContent } | undefined)?.offer;
    if (card === null || offer === undefined) return;
    const now = this.#deps.clock.now();
    const schedule = extra.schedule;
    const assignments = [
      { path: '$.offer.status', value: '?', type: 'text' as const },
      { path: '$.offer.decidedAt', value: '?', type: 'bigint' as const },
      { path: '$.text', value: '?', type: 'text' as const },
      ...(schedule === undefined
        ? []
        : [
            { path: '$.offer.scheduleId', value: '?', type: 'text' as const },
            { path: '$.schedule', value: '?', json: true },
          ]),
    ];
    await this.#deps.db
      .prepare(
        `update messages set content_json = ${sqlJsonSet(this.#deps.db.dialect, 'content_json', assignments)} where id = ?`,
      )
      .run(
        ...(schedule !== undefined
          ? [
              status,
              now,
              this.#offerText(offer, status, schedule.status),
              schedule.id,
              JSON.stringify(this.#snapshot(schedule)),
              messageId,
            ]
          : [status, now, this.#offerText(offer, status), messageId]),
      );
    await this.#publishMessageUpdated(messageId);
  }

  async #pendingOffer(messageId: string): Promise<{ card: Message; offer: ScheduleOfferContent }> {
    const card = (await this.#deps.messages?.getById(messageId)) ?? null;
    const content = card?.content as { event?: string; offer?: ScheduleOfferContent } | undefined;
    if (card === null || content?.event !== SCHEDULE_OFFER_EVENT || content.offer === undefined) {
      throw new AppError('INVALID_INPUT', '不是定时提议卡');
    }
    if (content.offer.status !== 'pending') {
      throw new AppError('INVALID_INPUT', '这张提议卡已经处理过了');
    }
    return { card, offer: content.offer };
  }

  /**
   * 「设置」 on an offer card: deterministic creation (origin 'offer'); the
   * card itself becomes the receipt. Does not wake the bot (§3.5).
   */
  /**
   * 62.11 C13：`ownerPrincipalId`（RPC 调用者）传入时落到新建的排期上并做
   * 会话资格校验；缺省 = 现状（无归属）。
   */
  async acceptOffer(messageId: string, ownerPrincipalId?: string | null): Promise<Schedule> {
    const { card, offer } = await this.#pendingOffer(messageId);
    // Already scheduled under the same name (e.g. via the schedule tool after
    // the user agreed in words): point the card at it instead of duplicating.
    const existing = (
      await this.store.listActiveForBotInConversation(offer.botId, card.conversationId)
    ).find((row) => scheduleDisplayTitle(row) === offer.title);
    if (existing !== undefined) {
      await this.#setOfferStatus(messageId, 'accepted', { schedule: existing });
      return existing;
    }
    let created: Schedule;
    try {
      created = await this.createFromWhen({
        botId: offer.botId,
        conversationId: card.conversationId,
        when: offer.when,
        timezone: offer.timezone,
        title: offer.title,
        note: offer.note,
        origin: 'offer',
        ...(ownerPrincipalId != null ? { ownerPrincipalId } : {}),
      });
    } catch (error) {
      // Past time, bot gone / no longer a member, conversation read-only: the
      // offer can never be honoured — close the card instead of leaving live buttons.
      if (error instanceof AppError) await this.#setOfferStatus(messageId, 'expired');
      throw error;
    }
    await this.#setOfferStatus(messageId, 'accepted', { schedule: created });
    this.#deps.logger.info({ scheduleId: created.id, origin: 'offer' }, 'schedule offer accepted');
    return created;
  }

  /** 「不用了」 on an offer card: counts towards the decline back-off. */
  async declineOffer(messageId: string): Promise<void> {
    const { offer } = await this.#pendingOffer(messageId);
    await this.#setOfferStatus(messageId, 'declined');
    this.#deps.logger.info({ botId: offer.botId, title: offer.title }, 'schedule offer declined');
  }

  // --- firing -----------------------------------------------------------------

  /** Enqueues `schedule_fire` jobs for every due occurrence, then re-arms. */
  async #onDue(): Promise<number> {
    const now = this.#deps.clock.now();
    let enqueued = 0;
    for (const row of await this.store.due(now)) {
      const fireAt = row.nextFireAt;
      if (fireAt === null) continue;
      await this.#enqueueFireJob(row, fireAt);
      enqueued += 1;
      // Advance the row in the same synchronous step as the enqueue: the job
      // (persisted) and the row (advanced) together leave no fire window.
      if (row.kind === 'cron') {
        await this.store.update(row.id, {
          nextFireAt: nextCronFireAt(row.cron ?? '', row.timezone, now),
        });
      } else {
        await this.store.update(row.id, { nextFireAt: null });
      }
    }
    await this.#reload();
    return enqueued;
  }

  async #enqueueFireJob(
    row: Schedule,
    fireAt: number,
    db: Database = this.#deps.db,
  ): Promise<void> {
    await this.#deps.jobs.enqueue(
      {
        type: 'schedule_fire',
        botId: row.botId,
        conversationId: row.conversationId,
        payload: { scheduleId: row.id, fireAt },
        priority: 2,
        dedupeKey: `schedule_fire:${row.id}:${fireAt}`,
        runAfter: Math.min(fireAt, this.#deps.clock.now()),
      },
      db,
    );
  }

  /** jobs-runner `schedule_fire` branch. */
  async runFireJob(job: JobRow): Promise<void> {
    const payload = JSON.parse(job.payload_json) as { scheduleId?: unknown; fireAt?: unknown };
    if (typeof payload.scheduleId !== 'string' || typeof payload.fireAt !== 'number') {
      this.#deps.logger.warn({ jobId: job.id }, 'schedule_fire job with malformed payload');
      return;
    }
    const row = await this.store.get(payload.scheduleId);
    if (row === null || row.status !== 'active') return;
    await this.#fire(row, payload.fireAt);
  }

  /**
   * D90: a due workbench schedule hands the todo to TodoService, which appends the visible
   * dispatch message. No guardrail (the user's own instruction), no internal
   * `schedule_fired` event; the once → done / cron → next-occurrence advance is the same.
   * Must run before the null-bot check below: a group todo without a lead bot has no bot id.
   */
  async #fireWorkbench(row: StoredSchedule, fireAt: number): Promise<void> {
    const port = this.#workbench;
    if (port === null || row.todoId === null) {
      this.#deps.logger.warn(
        { scheduleId: row.id },
        'workbench schedule fired without a dispatcher or todo; cancelling',
      );
      await this.#setStatus(row, 'cancelled');
      await this.#reload();
      return;
    }
    const now = this.#deps.clock.now();
    const lateByMs = now - fireAt;
    try {
      await port.dispatchScheduled({
        todoId: row.todoId,
        scheduleId: row.id,
        fireAt,
        lateByMs: isLateEnough(lateByMs) ? lateByMs : null,
      });
    } catch (error) {
      // The todo can no longer be dispatched (gone / cancelled / executor deleted):
      // TodoService already moved it back to draft; this schedule can never fire again.
      this.#deps.logger.warn(
        {
          scheduleId: row.id,
          todoId: row.todoId,
          error: error instanceof Error ? error.message : String(error),
        },
        'workbench dispatch failed; cancelling schedule',
      );
      await this.#setStatus(row, 'cancelled');
      await this.#reload();
      return;
    }
    await this.store.update(row.id, { lastFiredAt: now });
    if (row.kind === 'once') {
      await this.#setStatus(row, 'done');
    } else {
      await this.store.update(row.id, {
        nextFireAt: nextCronFireAt(row.cron ?? '', row.timezone, now),
      });
    }
    await this.#reload();
  }

  async #fire(row: StoredSchedule, fireAt: number): Promise<void> {
    try {
      if (row.origin === 'workbench') {
        await this.#fireWorkbench(row, fireAt);
        return;
      }
      const botId = row.botId;
      const bot = botId === null ? null : await this.#deps.bots.get(botId);
      const conversation = await this.#deps.conversations.get(row.conversationId);
      const isMember =
        conversation !== null &&
        botId !== null &&
        (await this.#deps.conversations.memberBotIds(row.conversationId)).includes(botId);
      if (
        botId === null ||
        bot === null ||
        bot.status !== 'active' ||
        conversation === null ||
        conversation.readOnly ||
        !isMember
      ) {
        // The target is gone for good (deleted bot / removed from group /
        // deleted conversation): the task can never fire again.
        await this.#setStatus(row, 'cancelled');
        await this.#reload();
        return;
      }

      // 承诺作废/撤回后任务取消（任务 6；事件之外的双查兜底）。
      if (row.commitmentId !== null) {
        const commitment = await this.#deps.memory.getItemFor(botId, row.commitmentId);
        if (commitment === null || commitment.status !== 'active') {
          await this.#setStatus(row, 'cancelled');
          await this.#reload();
          return;
        }
      }

      const now = this.#deps.clock.now();
      const verdict = evaluateGuard({
        behavior: bot.profile.behavior,
        now,
        timeZone: this.#deps.timeZone,
        // 62.11 C13：每日上限按 (Bot, 排期归属主体) 计数（一个成员的排期不挤占
        // 他人的配额）；无归属 = 按 Bot 全量（单用户现状）。
        sentToday: await this.sentProactiveCount(botId, row.ownerPrincipalId),
        isEvent: false,
      });
      if (verdict.kind === 'defer') {
        const retryAt = Math.max(verdict.retryAt, now + 1);
        await this.store.update(row.id, { nextFireAt: retryAt });
        await this.#reload();
        this.#deps.logger.info(
          { scheduleId: row.id, reason: verdict.reason, retryAt },
          'schedule fire deferred by guardrails',
        );
        return;
      }

      // D74 P1：note 带工作流动作标记时，到点走任务体系运行工作流（与右栏运行同一套），
      // 不唤醒对话轮。启动失败记日志并在对话里落一条可见提示（不再静默），并照常推进排期
      // （不让 cron 每 15 分钟重试卡死）。
      const workflowAction = parseWorkflowActionNote(row.note);
      if (workflowAction !== null) {
        try {
          await this.#deps.orchestrator.startWorkflowTask({
            botId,
            conversationId: row.conversationId,
            workflowId: workflowAction.spec.workflowId,
            inputs: workflowAction.spec.inputs,
            // 计入每日主动上限（与普通排期触发同一口径）。
            triggerReason: 'scheduled',
            principalId: row.ownerPrincipalId ?? null,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.#deps.logger.warn(
            {
              scheduleId: row.id,
              workflowId: workflowAction.spec.workflowId,
              error: message,
            },
            'scheduled workflow run failed to start',
          );
          try {
            await this.#deps.orchestrator.appendHostSystemMessage?.(
              row.conversationId,
              `定时任务「${scheduleDisplayTitle(row)}」到点未能运行工作流「${workflowAction.spec.workflowId}」：${message}`,
            );
          } catch {
            // 提示落库失败不影响排期推进
          }
        }
        await this.store.update(row.id, { lastFiredAt: now });
        if (row.kind === 'once') {
          await this.#setStatus(row, 'done');
        } else {
          await this.store.update(row.id, {
            nextFireAt: nextCronFireAt(row.cron ?? '', row.timezone, now),
          });
        }
        await this.#reload();
        return;
      }

      const lateByMs = now - fireAt;
      const commitmentContent =
        row.commitmentId !== null
          ? ((await this.#deps.memory.getItemFor(botId, row.commitmentId))?.content ?? null)
          : null;
      const text =
        row.commitmentId !== null
          ? `承诺到期：${commitmentContent ?? row.note}`
          : `定时任务触发：${row.note}`;
      await this.#deps.orchestrator.deliverScheduleToBot({
        botId,
        conversationId: row.conversationId,
        scheduleId: row.id,
        text,
        lateByMs: isLateEnough(lateByMs) ? lateByMs : null,
        // 62.11 C13：到期 run 的主体 = 排期归属。
        ...(row.ownerPrincipalId != null ? { ownerPrincipalId: row.ownerPrincipalId } : {}),
      });
      await this.store.update(row.id, { lastFiredAt: now });
      if (row.kind === 'once') {
        await this.#setStatus(row, 'done');
      } else {
        await this.store.update(row.id, {
          nextFireAt: nextCronFireAt(row.cron ?? '', row.timezone, now),
        });
      }
      await this.#reload();
    } catch (error) {
      // A fire that throws repeatedly would leave an invisible zombie row
      // (once tasks sit with next_fire_at = null); cancel it visibly instead.
      this.#deps.logger.error(
        { scheduleId: row.id, error: error instanceof Error ? error.message : String(error) },
        'schedule fire failed; cancelling task',
      );
      await this.#setStatus(row, 'cancelled');
      await this.#reload();
    }
  }

  /**
   * Startup + power.resume (docs/dev/phases/P10-proactive.md 范围): fires the
   * jobs missed while the app was closed or asleep. Cron tasks that missed
   * several occurrences fire once and resume from the first occurrence after
   * now. Returns the number of catch-up jobs enqueued.
   */
  async catchUpMissed(): Promise<number> {
    return await this.#onDue();
  }

  /**
   * Proactive executions of this bot that sent a message today (local day),
   * plus scheduled runs of today that are still in flight. The in-flight part
   * reserves a slot at fire time — the run row is created synchronously by the
   * delivery, long before its output exists — so same-instant fires cannot all
   * slip past the cap (BR-P10-005). The reservation dissolves when the run
   * settles without output (skip_reply and failed runs never count, P10 任务 5).
   *
   * 62.11 C13：`principalId` 传入时按 (Bot, 主体) 计数（一个成员的排期不挤占
   * 他人的配额）；缺省 / null = 按 Bot 全量（单用户现状）。
   */
  async sentProactiveCount(botId: string, principalId?: string | null): Promise<number> {
    const now = this.#deps.clock.now();
    const timeZone = this.#deps.timeZone;
    const dayStart = localDayStart(now, timeZone);
    const dayEnd = nextLocalMidnight(now, timeZone);
    const row = (await this.#deps.runsDb
      .prepare(
        `select count(*) as n from runs
         where bot_id = ? and trigger_reason = 'scheduled'
           and created_at >= ? and created_at < ?
           ${principalId != null && principalId.length > 0 ? 'and principal_id = ?' : ''}
           and (output_message_ids_json is not null and output_message_ids_json != '[]'
                or status in ('queued', 'running', 'waiting_approval', 'waiting_lease')
                -- D74 P1：带工作流动作的排期直接起 workflow 子 run（不走对话轮，无 output 消息）；
                -- 它完成后会在对话里落一条任务结果卡，同样计入当天的主动配额。
                or (loop_type = 'workflow' and status in ('completed', 'failed')))`,
      )
      .get(
        ...(principalId != null && principalId.length > 0
          ? [botId, dayStart, dayEnd, principalId]
          : [botId, dayStart, dayEnd]),
      )) as { n: number };
    return row.n;
  }

  // --- commitment linkage (docs/design/04-memory.md, P10 任务 6) ---------------

  /** Event-bus subscriber: a commitment with a due date creates a one-shot task. */
  async onCommitmentCreated(input: {
    botId: string;
    conversationId: string | null;
    item: { id: string; kind: string; dueAt: number | null; content: string };
  }): Promise<Schedule | null> {
    if (input.item.kind !== 'commitment' || input.item.dueAt === null) return null;
    if (input.conversationId === null) return null;
    const conversation = await this.#deps.conversations.get(input.conversationId);
    if (!conversation || conversation.readOnly) return null;
    if (
      !(await this.#deps.conversations.memberBotIds(input.conversationId)).includes(input.botId)
    ) {
      return null;
    }
    // An explicit remember may emit again after a dedupe hit (e.g. reflection
    // stored the same commitment first): keep one active task per commitment.
    const existing = (
      await this.store.listActiveForBotInConversation(input.botId, input.conversationId)
    ).find((row) => row.commitmentId === input.item.id);
    if (existing !== undefined) {
      if (existing.runAt === input.item.dueAt) return existing;
      // Explicit remember refreshed the commitment's due date: move the
      // existing one-shot task in place instead of creating a duplicate.
      const updated = await this.store.updateTiming(existing.id, {
        kind: 'once',
        runAt: input.item.dueAt,
        cron: null,
        timezone: this.#deps.timeZone,
        nextFireAt: input.item.dueAt,
        title: this.#cleanTitle(input.item.content),
        note: this.#cleanNote(input.item.content),
      });
      if (updated === null) return null;
      for (const job of await this.#deps.jobs.pendingByDedupePrefix(
        `schedule_fire:${existing.id}:`,
      )) {
        if (job.type === 'schedule_fire') await this.#deps.jobs.cancelPending(job.id);
      }
      await this.#syncCards(updated);
      await this.#reload();
      return updated;
    }
    try {
      return await this.createOnce({
        botId: input.botId,
        conversationId: input.conversationId,
        runAt: input.item.dueAt,
        note: input.item.content,
        title: input.item.content,
        origin: 'commitment',
        commitmentId: input.item.id,
        allowPast: true,
      });
    } catch (error) {
      this.#deps.logger.warn(
        {
          botId: input.botId,
          item: input.item.id,
          error: error instanceof Error ? error.message : String(error),
        },
        'commitment schedule creation failed',
      );
      return null;
    }
  }

  /** Event-bus subscriber: void / retracted commitments cancel their tasks. */
  async onCommitmentInvalidated(botId: string, commitmentId: string): Promise<number> {
    const cancelled = await this.store.cancelByCommitment(botId, commitmentId);
    if (cancelled.length > 0) {
      this.#deps.logger.info(
        { botId, commitmentId, cancelled: cancelled.length },
        'commitment schedules cancelled',
      );
      for (const row of cancelled) await this.#syncCards(row);
      await this.#reload();
    }
    return cancelled.length;
  }

  // --- lifecycle (03-data-model.md 删除级联) -----------------------------------

  /** 删除对话：任务删除。 */
  async deleteForConversation(conversationId: string): Promise<number> {
    const deleted = await this.store.deleteForConversation(conversationId);
    if (deleted > 0) await this.#reload();
    return deleted;
  }

  /** 删除 Bot：任务删除（schedule_fire jobs 已由 jobs.cancelByBot 取消）。 */
  async prepareBotDeletion(botId: string): Promise<number> {
    await this.#resolvePendingOffers(botId, null, 'expired');
    const deleted = await this.store.deleteForBot(botId);
    if (deleted > 0) await this.#reload();
    return deleted;
  }

  /** 移出项目组：该 Bot 在此项目组的任务取消。 */
  async cancelForBotInConversation(botId: string, conversationId: string): Promise<number> {
    await this.#resolvePendingOffers(botId, conversationId, 'expired');
    const cancelled = await this.store.cancelForBotInConversation(botId, conversationId);
    if (cancelled.length > 0) {
      for (const row of cancelled) await this.#syncCards(row);
      await this.#reload();
    }
    return cancelled.length;
  }

  // --- queries & RPC -----------------------------------------------------------

  async cancel(
    id: string,
    options: { reassigned?: boolean } = {},
    ownerPrincipalId?: string | null,
  ): Promise<Schedule> {
    await this.#assertOwned(id, ownerPrincipalId);
    const row = await this.store.get(id);
    if (row === null) throw new AppError('NOT_FOUND', `定时任务 ${id} 不存在`);
    if (row.status !== 'active') throw new AppError('INVALID_INPUT', '该任务已结束，无法取消');
    if (options.reassigned === true && row.origin === 'workbench') {
      // D90: a reassigned todo's old receipt card reads 「已改派」, not 「已取消」.
      await this.store.update(row.id, { status: 'cancelled', nextFireAt: null });
      await this.#syncCards(
        { ...row, status: 'cancelled' },
        `工作台安排：「${scheduleDisplayTitle(row)}」· ${this.describeWhen(row)}（已改派）`,
      );
    } else {
      await this.#setStatus(row, 'cancelled');
    }
    await this.#reload();
    return (await this.store.get(id)) ?? row;
  }

  /**
   * D88 移交：把一条 active 定时任务改由另一个 Bot 负责——在 `conversationId`（B 的私聊，
   * 或 B 也在的项目组）里按原字段重建（title / note / kind / cron / run_at / timezone / origin，
   * 待触发的那一次照旧），出一张新回执卡；原任务取消，其回执卡快照标「已移交给 {B}」。
   * 重建、取消、新回执卡与已排队的触发作业改投在同一事务里：崩溃后不会两边都有、也不会
   * 两边都没有，接手方也不会缺回执卡；已经排进队列（`schedule_fire:{旧 id}:*`）的那一次
   * 改由新任务触发，只触发一次。
   *
   * 承诺联动的任务（D88 P1，设计 37 §3.1）：调用方先把承诺复制给接手方，`commitmentId`
   * 传接手方的那一条，重建的任务接到它上面；原任务的承诺由调用方在之后作废。没给
   * `commitmentId` 的承诺任务拒绝移交（不能让重建的任务指向别人的记忆）。
   */
  async transferTo(
    scheduleId: string,
    target: { botId: string; botName: string; conversationId: string; commitmentId?: string },
  ): Promise<Schedule> {
    const row = await this.store.get(scheduleId);
    if (row === null) throw new AppError('NOT_FOUND', `定时任务 ${scheduleId} 不存在`);
    if (row.status !== 'active') throw new AppError('INVALID_INPUT', '该任务已结束，无法移交');
    if (row.commitmentId !== null && (target.commitmentId ?? '').length === 0) {
      throw new AppError('INVALID_INPUT', '与承诺联动的定时任务要连同承诺一起移交');
    }
    if (row.commitmentId === null && target.commitmentId !== undefined) {
      throw new AppError('INVALID_INPUT', '这条定时任务没有关联承诺');
    }
    if (row.botId === target.botId) throw new AppError('INVALID_INPUT', '任务已经属于该员工');
    await this.#assertFireable(target.botId, target.conversationId);
    // D74 P1：带工作流动作的排期随 note 一起移交，接手方必须有可运行的同一工作流；
    // 缺的话拒绝移交（否则到点只会反复静默失败）。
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
    const handedOverTo = { botId: target.botId, name: target.botName };
    // The handover keeps the owner only while the target chat still sees that principal.
    // Looked up before the transaction: it reads conversations through a root handle.
    const keepOwner =
      row.ownerPrincipalId != null &&
      (await this.#ownerEligible(row.ownerPrincipalId, target.conversationId));
    let created: Schedule | null = null;
    let cardIds: string[] = [];
    let receipt: Message | null = null;
    await this.#deps.db.transaction(async (tx) => {
      // 到期时 #onDue 先入队作业、再推进 next_fire_at：已入队的那一次跟着作业走。
      const queued = (
        await this.#deps.jobs.pendingByDedupePrefix(`schedule_fire:${row.id}:`, tx)
      ).filter((job) => job.type === 'schedule_fire');
      const nextFireAt =
        row.nextFireAt ??
        (queued.length > 0
          ? null
          : row.kind === 'cron' && row.cron !== null
            ? nextCronFireAt(row.cron, row.timezone, this.#deps.clock.now())
            : row.runAt);
      const inserted = await this.store.insert(
        {
          botId: target.botId,
          conversationId: target.conversationId,
          kind: row.kind,
          runAt: row.runAt,
          cron: row.cron,
          timezone: row.timezone,
          note: row.note,
          title: row.title,
          origin: row.origin,
          commitmentId: target.commitmentId ?? null,
          todoId: row.todoId,
          nextFireAt,
          // 62.11 C13：归属随行——但接手方会话必须仍对该主体可见（D88 移交的接手
          // 对话不经建立时校验）；不可见时降为无归属（宁可无归属也不错归属）。
          ...(keepOwner && row.ownerPrincipalId != null
            ? { ownerPrincipalId: row.ownerPrincipalId }
            : {}),
        },
        tx,
      );
      created = inserted;
      for (const job of queued) {
        const fireAt = (JSON.parse(job.payload_json) as { fireAt?: unknown }).fireAt;
        if (typeof fireAt === 'number') await this.#enqueueFireJob(inserted, fireAt, tx);
        await this.#deps.jobs.cancelPending(job.id, tx);
      }
      await this.store.update(row.id, { status: 'cancelled', nextFireAt: null }, tx);
      if (this.#deps.messages !== undefined) {
        cardIds = (
          (await tx
            .prepare(
              `select id from messages
               where conversation_id = ? and kind = 'system_event'
                 and ${sqlJsonText(tx.dialect, 'content_json', '$.schedule.id')} = ?`,
            )
            .all(row.conversationId, row.id)) as Array<{ id: string }>
        ).map((entry) => entry.id);
        const text = `定时任务「${scheduleDisplayTitle(row)}」（${this.describeWhen(row)}）已移交给 ${target.botName}`;
        const cardAssignments = [
          { path: '$.schedule.status', value: `'cancelled'`, type: 'text' as const },
          { path: '$.schedule.handedOverTo', value: '?', json: true },
          { path: '$.text', value: '?', type: 'text' as const },
        ];
        for (const id of cardIds) {
          await tx
            .prepare(
              `update messages set content_json = ${sqlJsonSet(tx.dialect, 'content_json', cardAssignments)}
               where id = ?`,
            )
            .run(JSON.stringify(handedOverTo), text, id);
        }
        // 接手方的回执卡（总是出，含 offer 来源）：与重建同一事务，恢复时不会缺。
        receipt = await this.#deps.messages.append(
          {
            conversationId: target.conversationId,
            senderType: 'system',
            kind: 'system_event',
            event: SCHEDULE_CREATED_EVENT,
            text: this.#receiptText(inserted, inserted.status),
            schedule: this.#snapshot(inserted),
          },
          tx,
        );
      }
    });
    const fresh = created as Schedule | null;
    if (fresh === null) throw new AppError('INTERNAL', '定时任务移交失败');
    for (const id of cardIds) await this.#publishMessageUpdated(id);
    await this.#publishChanged({ ...row, status: 'cancelled' });
    const card = receipt as Message | null;
    if (card !== null) {
      this.#deps.publish?.('message.created', {
        conversationId: card.conversationId,
        message: card,
      });
      await this.#publishConversation(card.conversationId);
    }
    await this.#publishChanged(fresh);
    await this.#reload();
    return fresh;
  }

  /**
   * D88 恢复：这条任务是否已经移交给了 `botId`。移交在一个事务里完成，崩溃在事务提交与
   * 记账之间时据此判定「已完成」，不重复重建。依据：原回执卡带 `handedOverTo`；没有回执卡
   * 的老任务 / offer 卡任务，退而看 B 名下是否有一条原字段一致、在原任务之后建的任务。
   */
  async transferredTo(scheduleId: string, botId: string): Promise<boolean> {
    const row = await this.store.get(scheduleId);
    if (row === null || row.status !== 'cancelled') return false;
    const dialect = this.#deps.db.dialect;
    const marked = await this.#deps.db
      .prepare(
        `select 1 from messages
         where conversation_id = ? and kind = 'system_event'
           and ${sqlJsonText(dialect, 'content_json', '$.schedule.id')} = ?
           and ${sqlJsonText(dialect, 'content_json', '$.schedule.handedOverTo.botId')} = ?
         limit 1`,
      )
      .get(row.conversationId, row.id, botId);
    if (marked !== undefined) return true;
    const rebuilt = await this.#deps.db
      .prepare(
        `select 1 from schedules
         where bot_id = ? and id != ? and kind = ? and note = ? and title = ? and origin = ?
           and ${sqlIs(this.#deps.db.dialect, 'run_at')} and ${sqlIs(this.#deps.db.dialect, 'cron')} and timezone = ? and created_at >= ?
         limit 1`,
      )
      .get(
        botId,
        row.id,
        row.kind,
        row.note,
        row.title,
        row.origin,
        row.runAt,
        row.cron,
        row.timezone,
        row.createdAt,
      );
    return rebuilt !== undefined;
  }

  /** D88 盘点：一个 Bot 在所有对话里的 active 定时任务。 */
  async listActiveForBot(botId: string): Promise<Schedule[]> {
    return await this.store.listActiveForBot(botId);
  }

  /** cancel_schedule tool: a bot may only cancel its own tasks. */
  async cancelOwn(
    botId: string,
    scheduleId: string,
    ownerPrincipalId?: string | null,
  ): Promise<{ ok: boolean; message: string }> {
    const row = await this.store.get(scheduleId);
    if (row === null || row.botId !== botId) {
      return { ok: false, message: '定时任务不存在，或不是你创建的任务' };
    }
    // 62.11 C13：运行主体的归属校验（不符 = 对该主体不存在）。
    if (
      ownerPrincipalId != null &&
      ownerPrincipalId.length > 0 &&
      row.ownerPrincipalId !== ownerPrincipalId
    ) {
      return { ok: false, message: '定时任务不存在，或不是你创建的任务' };
    }
    // D90: a todo the user dispatched from the workbench is the user's, not the bot's.
    if (row.origin === 'workbench') {
      return { ok: false, message: '这是用户在工作台派的事项，不能自行取消' };
    }
    if (row.status !== 'active') return { ok: false, message: '该任务已结束' };
    await this.#setStatus(row, 'cancelled');
    await this.#reload();
    return { ok: true, message: '已取消该定时任务' };
  }

  async listEntries(
    conversationId?: string | undefined,
    ownerPrincipalId?: string,
  ): Promise<ScheduleEntry[]> {
    const rows =
      conversationId === undefined
        ? await this.store.listActive(ownerPrincipalId)
        : (await this.#deps.conversations.get(conversationId))?.type === 'project'
          ? await this.store.listActiveForConversationScope(conversationId, ownerPrincipalId)
          : await this.store.listActiveForConversation(conversationId, ownerPrincipalId);
    const now = this.#deps.clock.now();
    const entries: ScheduleEntry[] = [];
    for (const row of rows) {
      const bot = row.botId === null ? null : await this.#deps.bots.get(row.botId);
      entries.push({
        ...row,
        botName: bot?.profile.identity.name ?? bot?.name ?? null,
        deferredReason: await this.#deferredReason(row, bot?.profile ?? null, now),
      });
    }
    return entries;
  }

  /** Display title of a schedule (D80: the 「⏰ 标题」 tag of a scheduled turn's reply). */
  async displayTitle(scheduleId: string): Promise<string | null> {
    const row = await this.store.get(scheduleId);
    return row === null ? null : scheduleDisplayTitle(row);
  }

  /** list_schedules tool: the bot's own active tasks in one conversation. */
  async listForBotInConversation(botId: string, conversationId: string): Promise<Schedule[]> {
    return await this.store.listActiveForBotInConversation(botId, conversationId);
  }

  /** Live guard verdict for an active task that cannot fire right now. */
  async #deferredReason(
    row: StoredSchedule,
    profile: BotProfile | null,
    now: number,
  ): Promise<string | null> {
    // Workbench rows are not held back by the proactive guardrails (D90).
    if (row.status !== 'active' || profile === null || row.botId === null) return null;
    if (row.origin === 'workbench') return null;
    const verdict = await this.#verdictFor(profile, row.botId, now, row.ownerPrincipalId ?? null);
    return verdict.kind === 'defer' ? guardReasonText(verdict.reason) : null;
  }

  async #verdictFor(
    profile: BotProfile,
    botId: string,
    now: number,
    ownerPrincipalId?: string | null,
  ): Promise<GuardVerdict> {
    return evaluateGuard({
      behavior: profile.behavior,
      now,
      timeZone: this.#deps.timeZone,
      // 62.11 C13：上限预检与实际触发同一 (Bot, 主体) 口径。
      sentToday: await this.sentProactiveCount(botId, ownerPrincipalId ?? null),
      isEvent: false,
    });
  }
}

/** The schedule `note` of a workbench row: the todo's notes (clipped), else its title. */
function workbenchNote(note: string, title: string): string {
  const cleaned = note.trim();
  return (cleaned.length > 0 ? cleaned : title).slice(0, NOTE_MAX_CHARS);
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}
