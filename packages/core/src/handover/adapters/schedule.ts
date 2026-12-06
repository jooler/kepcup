import {
  scheduleDisplayTitle,
  type Bot,
  type Conversation,
  type HandoverAction,
  type MemoryItem,
  type Schedule,
} from '@kepcup/shared';
import type { HandoverAdapter, HandoverContext, HandoverEntry } from '../types.js';
import { keyId } from './common.js';
import { embedBestEffort, handoverMemoryCopy, type HandoverMemoryPort } from './memory.js';

/**
 * 定时任务（D88 §3）：只能移交。A 私聊里的 → 在 B 私聊重建；项目组里的 → B 是该组成员则在
 * 项目组里改为 B，否则不可执行。保留 title / note / kind / cron / run_at / timezone / origin；
 * 重建出新回执卡，A 侧取消、原回执卡标「已移交给 {B}」（`ScheduleService.transferTo`，
 * 一个事务）。
 *
 * 承诺联动的任务（P1，§3.1 的唯一例外）：承诺随任务迁移——B 得到承诺副本（新 id，来源
 * 记录同记忆复制），重建的任务接到这条副本上；A 的承诺置 `void`，不再进 A 的
 * `<my_state>`，也不会再提醒。顺序「复制承诺 → 移交任务（事务）→ 作废 A 的承诺」，每步
 * 可重入：崩溃后重跑时副本按来源记录找回、已移交的任务不再重建，只补做剩下的作废。
 * 承诺已失效的不可执行。
 */

export interface ScheduleAdapterDeps {
  schedules: {
    listActiveForBot(botId: string): Promise<Schedule[]>;
    get(scheduleId: string): Promise<Schedule | null>;
    transferTo(
      scheduleId: string,
      target: { botId: string; botName: string; conversationId: string; commitmentId?: string },
    ): Promise<Schedule>;
    transferredTo(scheduleId: string, botId: string): Promise<boolean>;
    describeWhen(row: Schedule): string;
  };
  conversations: {
    get(conversationId: string): Promise<Conversation | null>;
    memberBotIds(conversationId: string): Promise<string[]>;
    /**
     * The bot's direct chat id (opened when missing). `ownerPrincipalId`
     * (62.11 C3) scopes the chat to a human principal — the handover's source
     * conversation owner; omitted = the single-user (owner-less) chat.
     */
    directIdFor(botId: string, ownerPrincipalId?: string | null): Promise<string>;
  };
  /** 62.11 C3: the source conversation's owner of a handover (null = single-user). Absent in stripped setups = the owner-less chat. */
  ownerPrincipalOfHandover?: ((handoverId: string) => Promise<string | null>) | undefined;
  /**
   * D90：工作台事项的排期随移交搬走（`origin` 与 `todo_id` 原样保留，见
   * `ScheduleService.transferTo`），事项的执行者改到接手方。
   */
  todos?:
    | {
        onScheduleTransferred(moved: Schedule): Promise<void>;
        /** Board-card schedules stay with the card. They are not handover items. */
        isBoardTodo?(todoId: string): Promise<boolean>;
      }
    | undefined;
  /** 承诺联动（缺省 = 承诺联动的任务不可执行）。 */
  memory?: Pick<HandoverMemoryPort, 'get' | 'findCopy' | 'insertCopy' | 'embed' | 'voidCommitment'>;
}

const WITH_COMMITMENT = '；连同承诺「';

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
}

export class ScheduleAdapter implements HandoverAdapter {
  readonly type = 'schedule' as const;
  readonly stage = 4;
  readonly #deps: ScheduleAdapterDeps;

  constructor(deps: ScheduleAdapterDeps) {
    this.#deps = deps;
  }

  owns(key: string): boolean {
    return keyId(key, 'schedule') !== null;
  }

  /** A 私聊里的任务（null = 项目组里的，或对话已不存在）。 */
  async #isDirectOf(conversationId: string, botId: string | null): Promise<boolean> {
    if (botId === null) return false;
    const conversation = await this.#deps.conversations.get(conversationId);
    return conversation?.type === 'direct' && conversation.directBotId === botId;
  }

  async #where(row: Schedule): Promise<string> {
    if (await this.#isDirectOf(row.conversationId, row.botId)) return '私聊';
    const conversation = await this.#deps.conversations.get(row.conversationId);
    return `项目组「${conversation?.title ?? row.conversationId}」`;
  }

  async #commitment(row: Schedule): Promise<MemoryItem | null> {
    if (row.commitmentId === null || row.botId === null || this.#deps.memory === undefined) {
      return null;
    }
    return await this.#deps.memory.get(row.botId, row.commitmentId);
  }

  /** Why a commitment-linked task cannot move (null = it can, or it has no commitment). */
  async #commitmentBlocked(row: Schedule): Promise<string | null> {
    if (row.commitmentId === null) return null;
    if (this.#deps.memory === undefined)
      return '这条定时任务与一条承诺联动，当前环境不支持迁移承诺';
    const commitment = await this.#commitment(row);
    if (commitment === null || commitment.status !== 'active') {
      return '这条定时任务关联的承诺已失效';
    }
    return null;
  }

  async #isBoardSchedule(row: Schedule): Promise<boolean> {
    return row.todoId !== null && (await this.#deps.todos?.isBoardTodo?.(row.todoId)) === true;
  }

  async inventory(botId: string): Promise<HandoverEntry[]> {
    const entries: HandoverEntry[] = [];
    for (const row of await this.#deps.schedules.listActiveForBot(botId)) {
      if (await this.#isBoardSchedule(row)) continue;
      const commitment = await this.#commitment(row);
      // 敏感承诺：任务标题 / 说明就是承诺原文，卡上标「敏感」且默认不勾（仍可执行）。
      const sensitive = commitment?.sensitivity === 'sensitive';
      const where = `${row.origin === 'workbench' ? '工作台事项，' : ''}${this.#deps.schedules.describeWhen(row)}，${await this.#where(row)}`;
      entries.push({
        key: `schedule:${row.id}`,
        type: 'schedule' as const,
        label: scheduleDisplayTitle(row),
        detail: `${where}${commitment !== null ? `${WITH_COMMITMENT}${clip(commitment.content)}」` : ''}`,
        actions: ['move'],
        defaultAction: 'move',
        blocked: (await this.#commitmentBlocked(row)) ?? undefined,
        // 标题 / 说明 / 承诺内容来自模型或用户；项目组名来自用户。
        external: true,
        // 敏感承诺跟记忆一样：卡上标「敏感」、默认不勾。
        ...(sensitive ? { marks: ['sensitive' as const], defaultSelected: false } : {}),
      });
    }
    return entries;
  }

  async validate(
    ctx: HandoverContext,
    key: string,
    action: HandoverAction,
  ): Promise<string | null> {
    if (action !== 'move') return '定时任务只能移交';
    const scheduleId = keyId(key, 'schedule') ?? '';
    const row = await this.#deps.schedules.get(scheduleId);
    if (row === null) return '这条定时任务已被删除';
    // 崩溃恢复：本次移交已经把任务交给 B、只差作废 A 的承诺——继续执行（apply 只补剩下的）。
    if (ctx.toBot !== null && (await this.#resumable(ctx, row))) return null;
    if (row.status !== 'active') return '这条定时任务已结束或已取消';
    if (row.botId !== ctx.fromBot.id) return `这条定时任务已不属于 ${ctx.fromBot.name}`;
    if (await this.#isBoardSchedule(row)) return '看板卡片的排期不随移交带走';
    const blocked = await this.#commitmentBlocked(row);
    if (blocked !== null) return blocked;
    if (await this.#isDirectOf(row.conversationId, row.botId)) return null;
    const conversation = await this.#deps.conversations.get(row.conversationId);
    if (conversation === null || conversation.readOnly) return '这条定时任务所在的对话已不可用';
    const member =
      ctx.toBot !== null &&
      (await this.#deps.conversations.memberBotIds(row.conversationId)).includes(ctx.toBot.id);
    return member ? null : `${ctx.toName} 不在项目组「${conversation.title ?? conversation.id}」里`;
  }

  async apply(
    ctx: HandoverContext & { toBot: Bot },
    key: string,
  ): Promise<{ result: Record<string, unknown> }> {
    const scheduleId = keyId(key, 'schedule') ?? '';
    const row = await this.#deps.schedules.get(scheduleId);
    if (row === null) throw new Error('这条定时任务已被删除');
    if (await this.#isBoardSchedule(row)) throw new Error('看板卡片的排期不随移交带走');
    const memory = this.#deps.memory;
    if (await this.#resumable(ctx, row)) {
      // Resumed after a crash between the transfer and voiding A's commitment.
      if (row.commitmentId !== null && row.botId !== null && memory !== undefined) {
        await memory.voidCommitment(row.botId, row.commitmentId);
      }
      return { result: { resumed: true } };
    }
    const conversationId = (await this.#isDirectOf(row.conversationId, row.botId))
      ? await this.#deps.conversations.directIdFor(
          ctx.toBot.id,
          (await this.#deps.ownerPrincipalOfHandover?.(ctx.handoverId)) ?? null,
        )
      : row.conversationId;
    let commitmentId: string | undefined;
    if (row.commitmentId !== null) {
      if (memory === undefined) throw new Error('当前环境不支持迁移承诺');
      if (row.botId === null) throw new Error('这条定时任务关联的承诺已失效');
      // 1. B 的承诺副本（按来源记录幂等；上一次没移交成而被作废的不复用，重新复制）。
      let copy = await memory.findCopy(ctx.toBot.id, ctx.handoverId, row.commitmentId);
      if (copy === null || copy.status !== 'active') {
        const commitment = await memory.get(row.botId, row.commitmentId);
        if (commitment === null || commitment.status !== 'active') {
          throw new Error('这条定时任务关联的承诺已失效');
        }
        copy = await memory.insertCopy(
          ctx.toBot.id,
          handoverMemoryCopy(
            commitment,
            { handoverId: ctx.handoverId, fromBotId: ctx.fromBot.id },
            // 承诺随任务所在的对话走（删除对话 / 移出项目组时按它作废，P07 级联）。
            conversationId,
          ),
        );
        await embedBestEffort(memory, ctx.toBot.id, copy);
      }
      commitmentId = copy.id;
    }
    // 2. 重建 + 取消 + 回执卡（一个事务）。没成（用户在 embed 期间取消了任务、B 退出项目组、
    //    对话变只读……）就作废刚才给 B 的承诺副本，否则 B 的 <my_state> 里会多一条没有
    //    任务、A 也照旧负责的承诺。
    let created: Schedule;
    try {
      created = await this.#deps.schedules.transferTo(scheduleId, {
        botId: ctx.toBot.id,
        botName: ctx.toBot.name,
        conversationId,
        ...(commitmentId !== undefined ? { commitmentId } : {}),
      });
    } catch (error) {
      if (row.commitmentId !== null) await this.#dropOrphanCopy(ctx, row.commitmentId);
      throw error;
    }
    // 工作台事项：执行者改到接手方（崩溃后重跑时由 TodoService 对账兜底）。
    if (created.todoId !== null) await this.#deps.todos?.onScheduleTransferred(created);
    // 3. A 的承诺作废（不再进 <my_state>、不再提醒）。
    if (row.commitmentId !== null && row.botId !== null && memory !== undefined) {
      await memory.voidCommitment(row.botId, row.commitmentId);
    }
    return {
      result: {
        scheduleId: created.id,
        conversationId,
        ...(commitmentId !== undefined ? { commitmentId } : {}),
      },
    };
  }

  async isApplied(ctx: HandoverContext & { toBot: Bot }, key: string): Promise<boolean> {
    const scheduleId = keyId(key, 'schedule') ?? '';
    if (!(await this.#deps.schedules.transferredTo(scheduleId, ctx.toBot.id))) return false;
    const row = await this.#deps.schedules.get(scheduleId);
    if (row === null || row.commitmentId === null || row.botId === null) return true;
    // 承诺联动的：本次移交确实给了 B 承诺副本，且 A 的承诺也作废了才算完成。
    if (!(await this.#resumable(ctx, row))) return false;
    const commitment = (await this.#deps.memory?.get(row.botId, row.commitmentId)) ?? null;
    return commitment === null || commitment.status !== 'active';
  }

  /** 没做成的一项（跳过 / 失败）：作废本次移交留给 B 的、没接上任务的承诺副本。 */
  async abandon(ctx: HandoverContext & { toBot: Bot }, key: string): Promise<void> {
    const row = await this.#deps.schedules.get(keyId(key, 'schedule') ?? '');
    if (row !== null && row.commitmentId !== null)
      await this.#dropOrphanCopy(ctx, row.commitmentId);
  }

  /**
   * 崩溃恢复的捷径只在**本次移交**确实做过第 1 步时走：任务已移交给 B（回执卡标记，或
   * 字段比对兜底），且承诺联动的任务在 B 那里有本次移交的承诺副本——不单靠宽松的字段比对。
   */
  async #resumable(ctx: HandoverContext & { toBot: Bot | null }, row: Schedule): Promise<boolean> {
    if (ctx.toBot === null) return false;
    if (row.commitmentId === null) return false;
    const memory = this.#deps.memory;
    if (memory === undefined || ctx.handoverId.length === 0) return false;
    if ((await memory.findCopy(ctx.toBot.id, ctx.handoverId, row.commitmentId)) === null)
      return false;
    return await this.#deps.schedules.transferredTo(row.id, ctx.toBot.id);
  }

  /**
   * 本次移交给 B 的承诺副本若没有接上 B 的任何 active 任务，就作废它（可重入；已接上的不动——
   * 同一承诺的另一条任务可能已经移交成功）。
   */
  async #dropOrphanCopy(
    ctx: HandoverContext & { toBot: Bot },
    commitmentId: string,
  ): Promise<void> {
    const memory = this.#deps.memory;
    if (memory === undefined) return;
    const copy = await memory.findCopy(ctx.toBot.id, ctx.handoverId, commitmentId);
    if (copy === null || copy.status !== 'active') return;
    const linked = (await this.#deps.schedules.listActiveForBot(ctx.toBot.id)).some(
      (schedule) => schedule.commitmentId === copy.id,
    );
    if (!linked) await memory.voidCommitment(ctx.toBot.id, copy.id);
  }

  describe(entry: HandoverEntry, _action: HandoverAction, toName: string): string {
    return entry.detail.includes(WITH_COMMITMENT)
      ? `把定时任务「${entry.label}」（${entry.detail}）移交给 ${toName}：${toName} 接手这条承诺并按时提醒，原来的承诺作废、不再提醒`
      : `把定时任务「${entry.label}」（${entry.detail}）移交给 ${toName}`;
  }
}
