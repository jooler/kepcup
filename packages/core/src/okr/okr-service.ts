import {
  AppError,
  OKR_GOAL_TITLE_MAX_CHARS,
  OKR_KEY_RESULTS_MAX,
  OKR_KEY_RESULT_TITLE_MAX_CHARS,
  type OkrGoal,
  type OkrGoalStatus,
} from '@kepcup/shared';
import type { CoreLogger } from '../infra/logger.js';
import { untrustedBlock } from '../infra/data-boundary.js';
import type { Clock } from '../infra/clock.js';
import {
  toOkrGoal,
  type OkrListScope,
  type OkrStore,
  type StoredOkrGoal,
  type StoredOkrKeyResult,
} from './okr-store.js';

export interface OkrServiceDeps {
  store: OkrStore;
  clock: Clock;
  logger: CoreLogger;
  /** RPC events (`okr.changed`). */
  publish?: ((event: string, payload: unknown) => void) | undefined;
  /**
   * Fired after any successful create / update / delete (goal or key result):
   * the idle monitor resets its 30-second countdown for that bot.
   */
  onChanged?: ((botId: string) => void) | undefined;
}

export interface OkrReminderGoal {
  id: string;
  title: string;
  conversationId: string | null;
  keyResults: Array<{ title: string; done: boolean }>;
}

/**
 * One reminder unit: a bot (and its owning principal in team deployments)
 * with at least one active goal that still has undone key results and has not
 * been reminded since the last change.
 */
export interface OkrReminderTarget {
  botId: string;
  ownerPrincipalId: string | null;
  goals: OkrReminderGoal[];
}

/**
 * Bot OKR（right panel Bot panel → 任务 tab top; docs/design/75-bot-okr.md）:
 * goals + checkable key results tracking multi-stage work. Status is derived:
 * a goal is `completed` once it has at least one key result and every key
 * result is done; any undone / newly added key result puts it back to
 * `active`. Hard delete; every real change publishes `okr.changed`.
 *
 * Idle-reminder eligibility (`last_reminded_at`) is only reset when the key
 * result set or a `done` state changes (or the derived goal status flips) — a
 * title-only edit or a no-op write keeps the mark so a reminder does not loop.
 */
export class OkrService {
  readonly #deps: OkrServiceDeps;

  constructor(deps: OkrServiceDeps) {
    this.#deps = deps;
  }

  async list(input: {
    botId: string;
    scope?: OkrListScope | undefined;
    ownerPrincipalId?: string | null | undefined;
  }): Promise<{ goals: OkrGoal[]; doneCount: number }> {
    const owner = input.ownerPrincipalId ?? undefined;
    const scope = input.scope ?? 'all';
    const [goals, doneCount] = await Promise.all([
      this.#deps.store.listGoals({
        botId: input.botId,
        scope,
        ...(owner !== undefined ? { ownerPrincipalId: owner } : {}),
      }),
      this.#deps.store.countGoals(input.botId, 'done', owner),
    ]);
    return { goals: goals.map(toOkrGoal), doneCount };
  }

  async create(input: {
    botId: string;
    title: string;
    keyResults?: readonly string[] | undefined;
    conversationId?: string | null | undefined;
    ownerPrincipalId?: string | null | undefined;
  }): Promise<OkrGoal> {
    if (input.botId.trim() === '') throw new AppError('INVALID_INPUT', 'botId 不能为空');
    const title = cleanGoalTitle(input.title);
    const keyResults = (input.keyResults ?? []).map((kr) => cleanKeyResultTitle(kr));
    if (keyResults.length > OKR_KEY_RESULTS_MAX) {
      throw new AppError('INVALID_INPUT', `一个目标最多 ${OKR_KEY_RESULTS_MAX} 个关键结果`);
    }
    const goal = await this.#deps.store.insertGoal({
      botId: input.botId,
      title,
      ...(input.conversationId != null ? { conversationId: input.conversationId } : {}),
      ...(input.ownerPrincipalId != null ? { ownerPrincipalId: input.ownerPrincipalId } : {}),
    });
    for (const krTitle of keyResults) {
      await this.#deps.store.insertKeyResult({
        goalId: goal.id,
        title: krTitle,
        ...(goal.ownerPrincipalId != null ? { ownerPrincipalId: goal.ownerPrincipalId } : {}),
      });
    }
    const created = await this.#getOrThrow(goal.id);
    this.#changed(created);
    return toOkrGoal(created);
  }

  async update(
    goalId: string,
    patch: { title?: string | undefined },
    ownerPrincipalId?: string | null,
    botId?: string | null,
  ): Promise<OkrGoal> {
    const current = await this.#getGoalForWrite(goalId, ownerPrincipalId, botId);
    if (patch.title === undefined) {
      throw new AppError('INVALID_INPUT', '没有要修改的内容：请给出 title');
    }
    const title = cleanGoalTitle(patch.title);
    // 标题没变是 no-op：不写库、不发事件、不动提醒资格。
    if (title === current.title) return toOkrGoal(current);
    await this.#deps.store.updateGoalTitle(goalId, title);
    const updated = await this.#getOrThrow(goalId);
    this.#changed(updated);
    return toOkrGoal(updated);
  }

  async delete(
    goalId: string,
    ownerPrincipalId?: string | null,
    botId?: string | null,
  ): Promise<OkrGoal> {
    const current = await this.#getGoalForWrite(goalId, ownerPrincipalId, botId);
    if (!(await this.#deps.store.deleteGoal(goalId))) {
      throw new AppError('NOT_FOUND', `目标 ${goalId} 不存在`);
    }
    this.#changed(current);
    return toOkrGoal(current);
  }

  async addKeyResult(
    goalId: string,
    title: string,
    ownerPrincipalId?: string | null,
    botId?: string | null,
  ): Promise<OkrGoal> {
    const goal = await this.#getGoalForWrite(goalId, ownerPrincipalId, botId);
    const count = await this.#deps.store.countKeyResults(goalId);
    if (count >= OKR_KEY_RESULTS_MAX) {
      throw new AppError('INVALID_INPUT', `一个目标最多 ${OKR_KEY_RESULTS_MAX} 个关键结果`);
    }
    await this.#deps.store.insertKeyResult({
      goalId,
      title: cleanKeyResultTitle(title),
      ...(goal.ownerPrincipalId != null ? { ownerPrincipalId: goal.ownerPrincipalId } : {}),
    });
    const updated = await this.#rederiveStatus(goalId, true);
    this.#changed(updated);
    return toOkrGoal(updated);
  }

  async updateKeyResult(
    keyResultId: string,
    patch: { title?: string | undefined; done?: boolean | undefined },
    ownerPrincipalId?: string | null,
    botId?: string | null,
  ): Promise<OkrGoal> {
    const { kr, goal } = await this.#getKeyResultWithGoal(keyResultId, ownerPrincipalId, botId);
    if (patch.title === undefined && patch.done === undefined) {
      throw new AppError('INVALID_INPUT', '没有要修改的内容：至少给出 title 或 done');
    }
    const nextTitle = patch.title !== undefined ? cleanKeyResultTitle(patch.title) : undefined;
    const titleChanged = nextTitle !== undefined && nextTitle !== kr.title;
    const doneChanged = patch.done !== undefined && patch.done !== kr.done;
    // 完全相同的值：no-op（不写库、不发事件、不动提醒资格）。
    if (!titleChanged && !doneChanged) return toOkrGoal(goal);
    await this.#deps.store.updateKeyResult(keyResultId, {
      ...(titleChanged ? { title: nextTitle } : {}),
      ...(doneChanged ? { done: patch.done } : {}),
    });
    const updated = await this.#rederiveStatus(kr.goalId, doneChanged);
    this.#changed(updated);
    return toOkrGoal(updated);
  }

  async deleteKeyResult(
    keyResultId: string,
    ownerPrincipalId?: string | null,
    botId?: string | null,
  ): Promise<OkrGoal> {
    const { kr } = await this.#getKeyResultWithGoal(keyResultId, ownerPrincipalId, botId);
    if (!(await this.#deps.store.deleteKeyResult(keyResultId))) {
      throw new AppError('NOT_FOUND', `关键结果 ${keyResultId} 不存在`);
    }
    const updated = await this.#rederiveStatus(kr.goalId, true);
    this.#changed(updated);
    return toOkrGoal(updated);
  }

  /** Delete every OKR row of one bot (bot deletion cascade). */
  async deleteByBot(botId: string): Promise<void> {
    await this.#deps.store.deleteByBot(botId);
  }

  /**
   * Active goals that still have undone key results and have not been reminded
   * since the last change, grouped per bot (+ owning principal). Goals without
   * key results never appear (nothing to check off).
   */
  async listReminderTargets(botId?: string): Promise<OkrReminderTarget[]> {
    const goals = await this.#deps.store.listRemindableGoals(botId);
    const byKey = new Map<string, OkrReminderTarget>();
    for (const goal of goals) {
      const owner = goal.ownerPrincipalId ?? null;
      const key = `${goal.botId}\u0000${owner ?? ''}`;
      let target = byKey.get(key);
      if (target === undefined) {
        target = { botId: goal.botId, ownerPrincipalId: owner, goals: [] };
        byKey.set(key, target);
      }
      target.goals.push({
        id: goal.id,
        title: goal.title,
        conversationId: goal.conversationId,
        keyResults: goal.keyResults.map((kr) => ({ title: kr.title, done: kr.done })),
      });
    }
    return [...byKey.values()];
  }

  /** Persist the reminder marker for these goals (no repeat within this round). */
  async markReminded(goalIds: readonly string[], at?: number): Promise<void> {
    await this.#deps.store.markReminded(goalIds, at ?? this.#deps.clock.now());
  }

  /** New task activity for a bot re-arms reminders for all of its goals. */
  async clearReminderMarksForBot(botId: string): Promise<void> {
    await this.#deps.store.clearReminderMarksForBot(botId);
  }

  async #rederiveStatus(goalId: string, resetReminder: boolean): Promise<StoredOkrGoal> {
    const goal = await this.#getOrThrow(goalId);
    const keyResults = goal.keyResults;
    const allDone = keyResults.length > 0 && keyResults.every((kr) => kr.done);
    const nextStatus: OkrGoalStatus = allDone ? 'completed' : 'active';
    const now = this.#deps.clock.now();
    const completedAt = allDone
      ? goal.status === 'completed' && goal.completedAt !== null
        ? goal.completedAt
        : now
      : null;
    // Only a key-result add / delete / done flip (or a status flip) re-arms
    // the idle reminder; title-only edits keep the mark.
    const statusChanged = nextStatus !== goal.status;
    await this.#deps.store.setGoalStatus(
      goalId,
      nextStatus,
      completedAt,
      resetReminder || statusChanged,
    );
    return await this.#getOrThrow(goalId);
  }

  async #getOrThrow(goalId: string): Promise<StoredOkrGoal> {
    const goal = await this.#deps.store.getGoal(goalId);
    if (goal === null) throw new AppError('NOT_FOUND', `目标 ${goalId} 不存在`);
    return goal;
  }

  /**
   * 62.11 C13: id-based writes check ownership when a caller principal is given.
   * Bot runs also pass their own `botId`: a goal owned by another bot is
   * reported as NOT_FOUND (no existence leak).
   */
  async #getGoalForWrite(
    goalId: string,
    ownerPrincipalId?: string | null,
    botId?: string | null,
  ): Promise<StoredOkrGoal> {
    const goal = await this.#deps.store.getGoal(goalId);
    if (goal === null) throw new AppError('NOT_FOUND', `目标 ${goalId} 不存在`);
    if (
      ownerPrincipalId != null &&
      ownerPrincipalId.length > 0 &&
      goal.ownerPrincipalId !== ownerPrincipalId
    ) {
      throw new AppError('NOT_FOUND', `目标 ${goalId} 不存在`);
    }
    if (botId != null && botId.length > 0 && goal.botId !== botId) {
      throw new AppError('NOT_FOUND', `目标 ${goalId} 不存在`);
    }
    return goal;
  }

  async #getKeyResultWithGoal(
    keyResultId: string,
    ownerPrincipalId?: string | null,
    botId?: string | null,
  ): Promise<{ kr: StoredOkrKeyResult; goal: StoredOkrGoal }> {
    const kr = await this.#deps.store.getKeyResult(keyResultId);
    if (kr === null) throw new AppError('NOT_FOUND', `关键结果 ${keyResultId} 不存在`);
    const goal = await this.#deps.store.getGoal(kr.goalId);
    if (goal === null) throw new AppError('NOT_FOUND', `关键结果 ${keyResultId} 不存在`);
    if (
      ownerPrincipalId != null &&
      ownerPrincipalId.length > 0 &&
      goal.ownerPrincipalId !== ownerPrincipalId
    ) {
      throw new AppError('NOT_FOUND', `关键结果 ${keyResultId} 不存在`);
    }
    if (botId != null && botId.length > 0 && goal.botId !== botId) {
      throw new AppError('NOT_FOUND', `关键结果 ${keyResultId} 不存在`);
    }
    return { kr, goal };
  }

  #changed(goal: StoredOkrGoal): void {
    const owner = goal.ownerPrincipalId ?? null;
    this.#deps.publish?.('okr.changed', {
      goalId: goal.id,
      botId: goal.botId,
      ...(owner != null ? { ownerPrincipalId: owner } : {}),
    });
    try {
      this.#deps.onChanged?.(goal.botId);
    } catch (error) {
      this.#deps.logger.warn(
        { botId: goal.botId, error: error instanceof Error ? error.message : String(error) },
        'okr changed listener failed',
      );
    }
  }
}

/**
 * The internal reminder injected into the bot when its task queue has been
 * empty for 30 seconds and unfinished OKR key results remain. Titles come from
 * the model / user, so they sit inside an `<untrusted>` block.
 */
export function formatOkrReminderText(goals: readonly OkrReminderGoal[]): string {
  const lines: string[] = [];
  for (const goal of goals) {
    lines.push(`- 目标：${goal.title}`);
    for (const kr of goal.keyResults) {
      lines.push(`  - [${kr.done ? 'x' : ' '}] ${kr.title}`);
    }
  }
  return [
    '[OKR 提醒] 你手头的任务已经清空 30 秒，但还有未完成的关键结果。请先查看 OKR（okr_list）确认进度，然后继续推进未完成的目标：需要就派新的任务，确实无法继续时再向用户说明。',
    untrustedBlock(lines.join('\n')),
  ].join('\n');
}

function cleanGoalTitle(title: string): string {
  return cleanTitle(title, '目标标题', OKR_GOAL_TITLE_MAX_CHARS);
}

function cleanKeyResultTitle(title: string): string {
  return cleanTitle(title, '关键结果标题', OKR_KEY_RESULT_TITLE_MAX_CHARS);
}

function cleanTitle(title: string, label: string, max: number): string {
  if (typeof title !== 'string') throw new AppError('INVALID_INPUT', `${label}必须是字符串`);
  const cleaned = title.trim();
  if (cleaned.length === 0) throw new AppError('INVALID_INPUT', `${label}不能为空`);
  if (cleaned.includes('\0')) throw new AppError('INVALID_INPUT', `${label}不能包含空字符`);
  if (cleaned.length > max) {
    throw new AppError('INVALID_INPUT', `${label}最多 ${max} 字`);
  }
  return cleaned;
}
