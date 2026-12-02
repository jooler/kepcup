import {
  TRIGGER_MAX_PER_BOT,
  triggerDisplayTitle,
  type Bot,
  type Conversation,
  type HandoverAction,
  type Trigger,
} from '@kepcup/shared';
import type { HandoverAdapter, HandoverContext, HandoverEntry } from '../types.js';
import { keyId } from './common.js';

/**
 * 条件触发器（D146，todo/bot-triggers.md 开放问题 ②）：触发器算 Bot 的个人资产，
 * 移交规则同定时任务——A 私聊里的改到 B 的私聊，项目组里的留在原项目组（B 必须是
 * 成员，否则不可执行）。行就地改归属（`TriggerService.transferTo`，同一个 id）：
 * fire_count / last_fired_at 原样保留，B 不会把 A 这次启动已经触发过的一次再触发一遍。
 * 暂停 / 过期状态照搬。
 */
export interface TriggerAdapterDeps {
  triggers: {
    listLiveForBot(botId: string): Trigger[];
    get(triggerId: string): Trigger | null;
    countLiveForBot(botId: string): number;
    transferTo(triggerId: string, target: { botId: string; conversationId: string }): Trigger;
    describe(row: Trigger): string;
  };
  conversations: {
    get(conversationId: string): Conversation | null;
    memberBotIds(conversationId: string): string[];
    /**
     * The bot's direct chat id (opened when missing). `ownerPrincipalId`
     * (62.11 C3) scopes the chat to a human principal — omitted = the owner-less chat.
     */
    directIdFor(botId: string, ownerPrincipalId?: string | null): string;
  };
  /** 62.11 C3: the source conversation's owner of a handover (null = single-user). */
  ownerPrincipalOfHandover?: ((handoverId: string) => string | null) | undefined;
}

export class TriggerAdapter implements HandoverAdapter {
  readonly type = 'trigger' as const;
  readonly stage = 4;
  readonly #deps: TriggerAdapterDeps;

  constructor(deps: TriggerAdapterDeps) {
    this.#deps = deps;
  }

  owns(key: string): boolean {
    return keyId(key, 'trigger') !== null;
  }

  #isDirectOf(conversationId: string, botId: string): boolean {
    const conversation = this.#deps.conversations.get(conversationId);
    return conversation?.type === 'direct' && conversation.directBotId === botId;
  }

  #where(row: Trigger): string {
    if (this.#isDirectOf(row.conversationId, row.botId)) return '私聊';
    const conversation = this.#deps.conversations.get(row.conversationId);
    return `项目组「${conversation?.title ?? row.conversationId}」`;
  }

  #entry(row: Trigger): HandoverEntry {
    return {
      key: `trigger:${row.id}`,
      type: 'trigger',
      label: triggerDisplayTitle(row),
      detail: `${this.#deps.triggers.describe(row)}，${this.#where(row)}`,
      actions: ['move'],
      defaultAction: 'move',
      // 标题 / 说明由模型或用户写；项目组名来自用户。
      external: true,
    };
  }

  inventory(botId: string): HandoverEntry[] {
    return this.#deps.triggers.listLiveForBot(botId).map((row) => this.#entry(row));
  }

  validate(ctx: HandoverContext, key: string, action: HandoverAction): string | null {
    if (action !== 'move') return '条件触发器只能移交';
    const row = this.#deps.triggers.get(keyId(key, 'trigger') ?? '');
    if (row === null) return '这个触发器已被删除';
    if (row.status !== 'active' && row.status !== 'paused') return '这个触发器已经结束';
    if (row.botId !== ctx.fromBot.id) return `这个触发器已不属于 ${ctx.fromBot.name}`;
    if (
      ctx.toBot !== null &&
      this.#deps.triggers.countLiveForBot(ctx.toBot.id) >= TRIGGER_MAX_PER_BOT
    ) {
      return `${ctx.toName} 的触发器已达上限（每个 Bot 最多 ${TRIGGER_MAX_PER_BOT} 个）`;
    }
    if (this.#isDirectOf(row.conversationId, row.botId)) return null;
    const conversation = this.#deps.conversations.get(row.conversationId);
    if (conversation === null || conversation.readOnly) return '这个触发器所在的对话已不可用';
    const member =
      ctx.toBot !== null &&
      this.#deps.conversations.memberBotIds(row.conversationId).includes(ctx.toBot.id);
    return member
      ? null
      : `${ctx.toName} 不在项目组「${conversation.title ?? conversation.id}」里`;
  }

  async apply(
    ctx: HandoverContext & { toBot: Bot },
    key: string,
  ): Promise<{ result: Record<string, unknown> }> {
    const triggerId = keyId(key, 'trigger') ?? '';
    const row = this.#deps.triggers.get(triggerId);
    if (row === null) throw new Error('这个触发器已被删除');
    const conversationId = this.#isDirectOf(row.conversationId, row.botId)
      ? this.#deps.conversations.directIdFor(
          ctx.toBot.id,
          this.#deps.ownerPrincipalOfHandover?.(ctx.handoverId) ?? null,
        )
      : row.conversationId;
    const moved = this.#deps.triggers.transferTo(triggerId, {
      botId: ctx.toBot.id,
      conversationId,
    });
    return { result: { triggerId: moved.id, conversationId } };
  }

  isApplied(ctx: HandoverContext & { toBot: Bot }, key: string): boolean {
    const row = this.#deps.triggers.get(keyId(key, 'trigger') ?? '');
    return (
      row !== null &&
      row.status !== 'cancelled' &&
      row.status !== 'done' &&
      row.botId === ctx.toBot.id
    );
  }

  describe(entry: HandoverEntry, _action: HandoverAction, toName: string): string {
    return `把条件触发器「${entry.label}」（${entry.detail}）移交给 ${toName}`;
  }
}
