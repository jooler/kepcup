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
    listLiveForBot(botId: string): Promise<Trigger[]>;
    get(triggerId: string): Promise<Trigger | null>;
    countLiveForBot(botId: string): Promise<number>;
    transferTo(
      triggerId: string,
      target: { botId: string; conversationId: string },
    ): Promise<Trigger>;
    describe(row: Trigger): string;
  };
  conversations: {
    get(conversationId: string): Promise<Conversation | null>;
    memberBotIds(conversationId: string): Promise<string[]>;
    /**
     * The bot's direct chat id (opened when missing). `ownerPrincipalId`
     * (62.11 C3) scopes the chat to a human principal — omitted = the owner-less chat.
     */
    directIdFor(botId: string, ownerPrincipalId?: string | null): Promise<string>;
  };
  /** 62.11 C3: the source conversation's owner of a handover (null = single-user). */
  ownerPrincipalOfHandover?: ((handoverId: string) => Promise<string | null>) | undefined;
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

  async #isDirectOf(conversationId: string, botId: string): Promise<boolean> {
    const conversation = await this.#deps.conversations.get(conversationId);
    return conversation?.type === 'direct' && conversation.directBotId === botId;
  }

  async #where(row: Trigger): Promise<string> {
    if (await this.#isDirectOf(row.conversationId, row.botId)) return '私聊';
    const conversation = await this.#deps.conversations.get(row.conversationId);
    return `项目组「${conversation?.title ?? row.conversationId}」`;
  }

  async #entry(row: Trigger): Promise<HandoverEntry> {
    return {
      key: `trigger:${row.id}`,
      type: 'trigger',
      label: triggerDisplayTitle(row),
      detail: `${this.#deps.triggers.describe(row)}，${await this.#where(row)}`,
      actions: ['move'],
      defaultAction: 'move',
      // 标题 / 说明由模型或用户写；项目组名来自用户。
      external: true,
    };
  }

  async inventory(botId: string): Promise<HandoverEntry[]> {
    const entries: HandoverEntry[] = [];
    for (const row of await this.#deps.triggers.listLiveForBot(botId)) {
      entries.push(await this.#entry(row));
    }
    return entries;
  }

  async validate(
    ctx: HandoverContext,
    key: string,
    action: HandoverAction,
  ): Promise<string | null> {
    if (action !== 'move') return '条件触发器只能移交';
    const row = await this.#deps.triggers.get(keyId(key, 'trigger') ?? '');
    if (row === null) return '这个触发器已被删除';
    if (row.status !== 'active' && row.status !== 'paused') return '这个触发器已经结束';
    if (row.botId !== ctx.fromBot.id) return `这个触发器已不属于 ${ctx.fromBot.name}`;
    if (
      ctx.toBot !== null &&
      (await this.#deps.triggers.countLiveForBot(ctx.toBot.id)) >= TRIGGER_MAX_PER_BOT
    ) {
      return `${ctx.toName} 的触发器已达上限（每个 Bot 最多 ${TRIGGER_MAX_PER_BOT} 个）`;
    }
    if (await this.#isDirectOf(row.conversationId, row.botId)) return null;
    const conversation = await this.#deps.conversations.get(row.conversationId);
    if (conversation === null || conversation.readOnly) return '这个触发器所在的对话已不可用';
    const member =
      ctx.toBot !== null &&
      (await this.#deps.conversations.memberBotIds(row.conversationId)).includes(ctx.toBot.id);
    return member ? null : `${ctx.toName} 不在项目组「${conversation.title ?? conversation.id}」里`;
  }

  async apply(
    ctx: HandoverContext & { toBot: Bot },
    key: string,
  ): Promise<{ result: Record<string, unknown> }> {
    const triggerId = keyId(key, 'trigger') ?? '';
    const row = await this.#deps.triggers.get(triggerId);
    if (row === null) throw new Error('这个触发器已被删除');
    const conversationId = (await this.#isDirectOf(row.conversationId, row.botId))
      ? await this.#deps.conversations.directIdFor(
          ctx.toBot.id,
          (await this.#deps.ownerPrincipalOfHandover?.(ctx.handoverId)) ?? null,
        )
      : row.conversationId;
    const moved = await this.#deps.triggers.transferTo(triggerId, {
      botId: ctx.toBot.id,
      conversationId,
    });
    return { result: { triggerId: moved.id, conversationId } };
  }

  async isApplied(ctx: HandoverContext & { toBot: Bot }, key: string): Promise<boolean> {
    const row = await this.#deps.triggers.get(keyId(key, 'trigger') ?? '');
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
