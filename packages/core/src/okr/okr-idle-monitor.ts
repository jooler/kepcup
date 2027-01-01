import { OKR_IDLE_REMINDER_DELAY_MS, type Conversation } from '@kepcup/shared';
import type { CoreLogger } from '../infra/logger.js';
import type { OkrService, OkrReminderTarget } from './okr-service.js';
import { formatOkrReminderText } from './okr-service.js';

/** Minimal view fields the monitor needs from `task.updated` (`TaskView`). */
export interface OkrTaskViewLike {
  botId: string | null;
  state: string;
}

export interface OkrIdleTimerHooks {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface OkrIdleMonitorDeps {
  okr: Pick<OkrService, 'listReminderTargets' | 'markReminded' | 'clearReminderMarksForBot'>;
  runs: {
    countTasksByBot(botId: string, scope: 'active'): Promise<number>;
  };
  conversations: {
    get(id: string): Promise<Conversation | null>;
    listDirectByBot(botId: string): Promise<Conversation[]>;
    memberBotIds(conversationId: string): Promise<string[]>;
  };
  /** Delivers the internal reminder to one bot in one conversation. */
  deliver(input: {
    botId: string;
    conversationId: string;
    text: string;
    ownerPrincipalId?: string | null;
  }): Promise<boolean>;
  /**
   * True when the bot currently has an in-flight conversation turn in that
   * conversation (start.ts wires this to `!orchestrator.isMailboxIdle`). When
   * busy the reminder is deferred without writing the marker, and re-checked
   * after another delay. Absent = never busy (tests / minimal harnesses).
   */
  isConversationBusy?:
    ((botId: string, conversationId: string) => boolean | Promise<boolean>) | undefined;
  logger: CoreLogger;
  /** Default OKR_IDLE_REMINDER_DELAY_MS (30 s); tests inject fakes. */
  delayMs?: number | undefined;
  timers?: OkrIdleTimerHooks | undefined;
  now?: (() => number) | undefined;
}

const DEFAULT_TIMERS: OkrIdleTimerHooks = {
  setTimeout(fn, ms) {
    const handle = setTimeout(fn, ms);
    // Never hold the process open for a pending reminder check.
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function isActiveTaskState(state: string): boolean {
  // TaskStateView: submitted (= queued) and running are the in-flight states;
  // completed / failed / cancelled / interrupted are terminal.
  return state === 'submitted' || state === 'running';
}

/**
 * 空闲 30 秒 OKR 提醒状态机（docs/design/75-bot-okr.md）：
 *
 * - 某 Bot 的任务清零（进行中任务计数归零）后计时 30 秒；期间又有任务活动
 *   （task.updated 进入 submitted / running）就取消计时，并清空该 Bot 所有目标的
 *   `last_reminded_at`（新任务活动重新允许提醒）。
 * - 30 秒到点后再确认一次仍无进行中任务，挑出「active + 有未完成关键结果 +
 *   last_reminded_at 为空」的目标，向该 Bot 注入一次内部提醒，并把这些目标的
 *   `last_reminded_at` 置为当前时刻（同一轮空闲只提醒一次；进程重启后也不重复）。
 * - 投递前若该 Bot 在该对话还有进行中的对话轮（`isConversationBusy`），本轮跳过、
 *   不写标记，并重新计时等对话轮结束后再评估（避免提醒插进正在进行的对话轮）。
 * - 关键结果增删或 done 状态变化（服务已清掉目标标记）会重置计时，Bot 仍在空闲
 *   且还有未完成关键结果时 30 秒后会再次检查；仅改标题等 no-op 写入不清标记。
 * - `recover()` 在启动时按 DB 状态重建：还有可提醒目标且当前没有进行中任务的
 *   Bot 开始计时；已提醒过的目标（last_reminded_at 非空）不会重复提醒。
 */
export class OkrIdleMonitor {
  readonly #deps: OkrIdleMonitorDeps;
  readonly #delayMs: number;
  readonly #timers: OkrIdleTimerHooks;
  readonly #pending = new Map<string, unknown>();
  /** Bots currently known to have in-flight tasks (in-memory optimization). */
  readonly #busy = new Set<string>();
  #disposed = false;

  constructor(deps: OkrIdleMonitorDeps) {
    this.#deps = deps;
    this.#delayMs = deps.delayMs ?? OKR_IDLE_REMINDER_DELAY_MS;
    this.#timers = deps.timers ?? DEFAULT_TIMERS;
  }

  /** Feed every `task.updated` view here (start.ts subscribes to the event bus). */
  noteTaskView(view: OkrTaskViewLike): void {
    const botId = view.botId;
    if (botId === null || this.#disposed) return;
    if (isActiveTaskState(view.state)) {
      this.#cancel(botId);
      if (!this.#busy.has(botId)) {
        this.#busy.add(botId);
        // New task activity re-arms reminders for this bot's goals.
        void this.#deps.okr.clearReminderMarksForBot(botId).catch((error: unknown) => {
          this.#deps.logger.warn(
            { botId, error: error instanceof Error ? error.message : String(error) },
            'clearing okr reminder marks on task activity failed',
          );
        });
      }
      return;
    }
    void this.#afterTaskSettled(botId);
  }

  /** The OkrService changed something for this bot: restart its idle countdown. */
  noteOkrChanged(botId: string): void {
    if (this.#disposed) return;
    this.#cancel(botId);
    void (async () => {
      try {
        const active = await this.#deps.runs.countTasksByBot(botId, 'active');
        if (this.#disposed) return;
        if (active > 0) {
          this.#busy.add(botId);
          return;
        }
        this.#busy.delete(botId);
        this.#arm(botId);
      } catch (error) {
        this.#deps.logger.warn(
          { botId, error: error instanceof Error ? error.message : String(error) },
          'scheduling okr idle check after okr change failed',
        );
      }
    })();
  }

  /**
   * Startup recovery: rebuild in-memory timers from persisted state. Bots with
   * remindable goals and no in-flight tasks get a fresh 30-second countdown;
   * goals already reminded keep their mark so nothing repeats after a restart.
   */
  async recover(): Promise<void> {
    if (this.#disposed) return;
    const targets = await this.#deps.okr.listReminderTargets();
    const botIds = [...new Set(targets.map((target) => target.botId))];
    for (const botId of botIds) {
      if (this.#disposed) return;
      try {
        const active = await this.#deps.runs.countTasksByBot(botId, 'active');
        if (active > 0) {
          this.#busy.add(botId);
          continue;
        }
        this.#busy.delete(botId);
        if (!this.#pending.has(botId)) this.#arm(botId);
      } catch (error) {
        this.#deps.logger.warn(
          { botId, error: error instanceof Error ? error.message : String(error) },
          'okr idle startup recovery failed for bot',
        );
      }
    }
  }

  /** Stop tracking a deleted bot (cancel its pending timer and busy flag). */
  forgetBot(botId: string): void {
    this.#cancel(botId);
    this.#busy.delete(botId);
  }

  /** Clear all pending timers (core shutdown / tests). */
  dispose(): void {
    this.#disposed = true;
    for (const botId of [...this.#pending.keys()]) this.#cancel(botId);
    this.#busy.clear();
  }

  async #afterTaskSettled(botId: string): Promise<void> {
    try {
      const active = await this.#deps.runs.countTasksByBot(botId, 'active');
      if (this.#disposed) return;
      if (active > 0) {
        this.#busy.add(botId);
        return;
      }
      this.#busy.delete(botId);
      if (!this.#pending.has(botId)) this.#arm(botId);
    } catch (error) {
      this.#deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'checking okr idle state after task settlement failed',
      );
    }
  }

  #arm(botId: string): void {
    if (this.#disposed) return;
    this.#cancel(botId);
    const handle = this.#timers.setTimeout(() => {
      this.#pending.delete(botId);
      void this.#check(botId);
    }, this.#delayMs);
    this.#pending.set(botId, handle);
  }

  #cancel(botId: string): void {
    const handle = this.#pending.get(botId);
    if (handle === undefined) return;
    this.#pending.delete(botId);
    this.#timers.clearTimeout(handle);
  }

  async #check(botId: string): Promise<void> {
    if (this.#disposed) return;
    try {
      // Confirm again: a task may have started during the 30-second wait.
      const active = await this.#deps.runs.countTasksByBot(botId, 'active');
      if (this.#disposed) return;
      if (active > 0) {
        this.#busy.add(botId);
        return;
      }
      this.#busy.delete(botId);
      const targets = await this.#deps.okr.listReminderTargets(botId);
      if (targets.length === 0) return;
      let deferredBusy = false;
      for (const target of targets) {
        if (this.#disposed) return;
        const outcome = await this.#deliverTarget(botId, target);
        if (outcome === 'busy') deferredBusy = true;
      }
      // A conversation turn was in progress: keep checking (no marker was
      // written) so the reminder still fires once the bot is idle again.
      if (deferredBusy && !this.#disposed) this.#arm(botId);
    } catch (error) {
      this.#deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'okr idle reminder check failed',
      );
    }
  }

  async #deliverTarget(
    botId: string,
    target: OkrReminderTarget,
  ): Promise<'delivered' | 'skipped' | 'busy'> {
    const conversationId = await this.#resolveConversation(botId, target);
    if (conversationId === null) {
      this.#deps.logger.warn(
        { botId, ownerPrincipalId: target.ownerPrincipalId },
        'okr reminder skipped: no usable conversation',
      );
      return 'skipped';
    }
    // 进行中的对话轮（用户刚发消息 / Bot 正在回复）：跳过本轮且不写标记，
    // #check 会重新计时，等对话轮结束后再提醒（每个目标仍只提醒一次）。
    let busy = false;
    try {
      busy = (await this.#deps.isConversationBusy?.(botId, conversationId)) === true;
    } catch (error) {
      this.#deps.logger.warn(
        { botId, conversationId, error: error instanceof Error ? error.message : String(error) },
        'checking okr reminder conversation busy state failed',
      );
    }
    if (busy) {
      this.#deps.logger.info?.(
        { botId, conversationId },
        'okr reminder deferred: a conversation turn is in progress',
      );
      return 'busy';
    }
    // Mark before delivering: a new task activity during the delivery await
    // clears the markers, and that clear must not be overwritten afterwards.
    try {
      await this.#deps.okr.markReminded(
        target.goals.map((goal) => goal.id),
        this.#deps.now?.(),
      );
    } catch (error) {
      this.#deps.logger.warn(
        { botId, conversationId, error: error instanceof Error ? error.message : String(error) },
        'marking okr reminder failed',
      );
    }
    const text = formatOkrReminderText(target.goals);
    let delivered = false;
    try {
      delivered = await this.#deps.deliver({
        botId,
        conversationId,
        text,
        ...(target.ownerPrincipalId !== null ? { ownerPrincipalId: target.ownerPrincipalId } : {}),
      });
    } catch (error) {
      this.#deps.logger.warn(
        { botId, conversationId, error: error instanceof Error ? error.message : String(error) },
        'okr reminder delivery failed',
      );
    }
    if (!delivered) {
      this.#deps.logger.warn(
        { botId, conversationId },
        'okr reminder was not delivered (bot missing / inactive or left the conversation)',
      );
    }
    return 'delivered';
  }

  async #resolveConversation(botId: string, target: OkrReminderTarget): Promise<string | null> {
    for (const goal of target.goals) {
      if (goal.conversationId === null) continue;
      try {
        const conversation = await this.#deps.conversations.get(goal.conversationId);
        if (conversation === null || conversation.readOnly) continue;
        const members = await this.#deps.conversations.memberBotIds(conversation.id);
        if (members.includes(botId)) return conversation.id;
      } catch {
        // Try the next candidate / direct conversation.
      }
    }
    try {
      const directs = await this.#deps.conversations.listDirectByBot(botId);
      const usable = directs.filter(
        (conversation) =>
          !conversation.readOnly &&
          (target.ownerPrincipalId === null ||
            conversation.ownerPrincipalId == null ||
            conversation.ownerPrincipalId === target.ownerPrincipalId),
      );
      const preferred =
        target.ownerPrincipalId === null
          ? usable[0]
          : (usable.find((c) => c.ownerPrincipalId === target.ownerPrincipalId) ?? usable[0]);
      return preferred?.id ?? null;
    } catch {
      return null;
    }
  }
}
