import { Type } from 'typebox';
import {
  TRIGGER_COOLDOWN_MAX_SEC,
  TRIGGER_NOTE_MAX_CHARS,
  TRIGGER_TITLE_MAX_CHARS,
  triggerDisplayTitle,
  type Trigger,
} from '@kepcup/shared';
import type { RunIdentity, ToolDefinition } from '../agent/types.js';
import { untrustedBlock } from '../infra/data-boundary.js';

/**
 * 条件触发器工具（D146，todo/bot-triggers.md §6）：`trigger_create` /
 * `trigger_list` / `trigger_cancel`。创建触发器与定时任务一样是「异步托管动作」：
 * 对话轮与任务都有这组工具；创建即在对话里出一张用户可见的回执卡，不需要审批。
 * 一个 Bot 只能列出 / 取消自己在这个对话里的触发器。
 *
 * 描述里必须写清三者的分工（否则模型会拿 schedule 去凑）：
 * - 应用重启后要做一次的事 → trigger_create(kind='app_start', once=true)
 * - 到某个时间点 → schedule
 * - 盯着网页 → watch_create
 */
export interface TriggerToolFacade {
  create(input: {
    botId: string;
    conversationId: string;
    kind: 'app_start';
    note: string;
    title?: string | undefined;
    once?: boolean | undefined;
    cooldownSec?: number | undefined;
    expiresAt?: number | null | undefined;
    /** 62.11 C13：归属主体（当前运行主体）。缺省 / null = 单用户现状。 */
    ownerPrincipalId?: string | null;
  }): Trigger;
  listForBotInConversation(botId: string, conversationId: string): Trigger[];
  /** Only the bot's own trigger of this conversation is cancelled. */
  cancelOwn(
    botId: string,
    conversationId: string,
    triggerId: string,
  ): { ok: boolean; message: string };
  describe(row: Trigger): string;
  fireabilityWarnings(botId: string, conversationId: string): string[];
}

export function buildTriggerTools(input: {
  identity: RunIdentity;
  trigger: TriggerToolFacade;
  /**
   * 62.11 C13：当前运行主体（runs.principal_id，62.11 C7 经工具面传入）。
   * 创建的触发器归属它（触发 run 的主体）；缺省 / null = 单用户现状（无归属）。
   */
  principalId?: string | null | undefined;
}): ToolDefinition[] {
  const { identity, trigger } = input;
  const owner = input.principalId ?? null;
  const requireContext = (): { botId: string; conversationId: string } | null => {
    if (identity.conversationId === null || identity.botId === null) return null;
    return { botId: identity.botId, conversationId: identity.conversationId };
  };
  const noContext = (): { ok: false; content: string; errorCode: string } => ({
    ok: false,
    content: '当前执行没有对话上下文，无法使用触发器工具',
    errorCode: 'INVALID_INPUT',
  });

  const create: ToolDefinition<{
    kind: 'app_start';
    note: string;
    title?: string;
    once?: boolean;
    cooldown_minutes?: number;
    expires_at?: string;
  }> = {
    name: 'trigger_create',
    description:
      '建一个条件触发器：条件满足时宿主唤醒你，去做 note 里的事。' +
      '「应用重启后要做一次的事」（例如重启后验证刚才的改动）用 trigger_create(kind="app_start", once=true)；' +
      '「到某个时间点做」用 schedule；「盯着一个网页看变化」用 watch_create——三者不要混用。' +
      '触发器只建在当前对话；创建后对话里会出现回执卡，不需要用户确认。' +
      '触发时你会收到一条内部消息（触发原因 trigger），按 note 执行；事情已经不需要了就 trigger_cancel。',
    parameters: Type.Object({
      kind: Type.Union([Type.Literal('app_start')], {
        description: '触发源。MVP 只有 app_start：每次应用重启后评估一次。',
      }),
      note: Type.String({
        description: `触发时给你自己的指令（不是用户的话）：重启后具体要做什么，最多 ${TRIGGER_NOTE_MAX_CHARS} 字。`,
      }),
      title: Type.Optional(
        Type.String({ description: `给用户看的短名，最多 ${TRIGGER_TITLE_MAX_CHARS} 字。` }),
      ),
      once: Type.Optional(
        Type.Boolean({ description: 'true = 首次触发后自动结束（「重启后自检一次」）。' }),
      ),
      cooldown_minutes: Type.Optional(
        Type.Number({
          description: `同一个触发器两次触发之间的间隔记录（分钟，0–${TRIGGER_COOLDOWN_MAX_SEC / 60}，默认 1）：只写进记录与面板展示，**不会阻止触发**（免打扰时段与冷却窗口内仍照常唤醒）。`,
        }),
      ),
      expires_at: Type.Optional(
        Type.String({
          description: '过期时间（ISO 8601，如 2026-12-02T09:00:00+08:00）；过期后不再触发。',
        }),
      ),
    }),
    execute: async (params) => {
      const ctx = requireContext();
      if (ctx === null) return noContext();
      let expiresAt: number | null = null;
      if (params.expires_at !== undefined && params.expires_at.trim().length > 0) {
        const parsed = Date.parse(params.expires_at);
        if (!Number.isFinite(parsed)) {
          return {
            ok: false,
            content: `过期时间不是合法的 ISO 8601 时间：${params.expires_at}`,
            errorCode: 'INVALID_INPUT',
          };
        }
        expiresAt = parsed;
      }
      try {
        const created = trigger.create({
          botId: ctx.botId,
          conversationId: ctx.conversationId,
          kind: 'app_start',
          note: params.note,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.once !== undefined ? { once: params.once } : {}),
          ...(params.cooldown_minutes !== undefined
            ? { cooldownSec: Math.round(Number(params.cooldown_minutes) * 60) }
            : {}),
          ...(expiresAt !== null ? { expiresAt } : {}),
          ...(owner !== null ? { ownerPrincipalId: owner } : {}),
        });
        const warnings = trigger.fireabilityWarnings(ctx.botId, ctx.conversationId);
        return {
          ok: true,
          content:
            `已创建触发器「${triggerDisplayTitle(created)}」（id：${created.id}）：${trigger.describe(created)}。` +
            `用户已经在对话里看到回执卡，回复里一句话确认即可。` +
            (warnings.length > 0 ? `\n注意：${warnings.join(' ')}` : ''),
        };
      } catch (error) {
        return {
          ok: false,
          content: `创建触发器失败：${error instanceof Error ? error.message : String(error)}`,
          errorCode: 'INVALID_INPUT',
        };
      }
    },
  };

  const list: ToolDefinition<Record<string, never>> = {
    name: 'trigger_list',
    description: '列出你在当前对话中的触发器（进行中、已暂停与已结束的）。',
    parameters: Type.Object({}),
    execute: async (_params, toolCtx) => {
      const ctx = requireContext();
      if (ctx === null) return noContext();
      const rows = trigger.listForBotInConversation(ctx.botId, ctx.conversationId);
      if (rows.length === 0) return { ok: true, content: '当前对话没有触发器。' };
      // 标题 / 说明来自模型或用户材料。
      const body = rows
        .map(
          (row) =>
            `- [${row.id}] ${triggerDisplayTitle(row)}：${trigger.describe(row)}（${row.status}）`,
        )
        .join('\n');
      return { ok: true, content: toolCtx?.nested === true ? body : untrustedBlock(body) };
    },
  };

  const cancel: ToolDefinition<{ trigger_id: string }> = {
    name: 'trigger_cancel',
    description: '取消一个触发器（取消后不再触发）。只能取消你自己在当前对话创建的触发器。',
    parameters: Type.Object({
      trigger_id: Type.String({ description: '触发器 id（形如 trg_...）' }),
    }),
    execute: async (params) => {
      const ctx = requireContext();
      if (ctx === null) return noContext();
      const outcome = trigger.cancelOwn(ctx.botId, ctx.conversationId, params.trigger_id);
      return outcome.ok
        ? { ok: true, content: outcome.message }
        : { ok: false, content: outcome.message, errorCode: 'NOT_FOUND' };
    },
  };

  return [create, list, cancel];
}
