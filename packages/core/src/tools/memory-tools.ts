import { Type } from 'typebox';
import {
  AppError,
  botIdentitySchema,
  type MemoryKind,
  type Message,
  type ProfileCategory,
} from '@kepcup/shared';
import type { RunIdentity, ToolDefinition } from '../agent/types.js';
import type { RetrievedMemories } from '../memory/retrieve.js';
import type { RememberResult } from '../memory/service.js';
import type { MemoryItem, ProfileItem } from '@kepcup/shared';

/**
 * The seven memory tools (docs/dev/phases/P07-memory.md 任务 4). All writes
 * go through MemoryService, where the code-enforced validation runs; the
 * model's cooperation is never required for correctness.
 */

/** The slice of MemoryService (plus approvals) the tools need. */
export interface MemoryToolFacade {
  writeMemory(
    botId: string,
    conversationId: string | null,
    input: {
      content: string;
      kind: MemoryKind;
      dueAt?: string;
      validUntil?: string;
      /** C12: the writing run's principal (null = single-user shared bucket). */
      sourcePrincipalId?: string | null;
      triggerMessages: Message[];
    },
  ): Promise<RememberResult>;
  recall(
    botId: string,
    conversationId: string,
    query: string,
    kind?: MemoryKind,
    /** C12: the speaking run's principal (audience scoping for retrieval). */
    principalId?: string | null,
    /** 团队多成员部署：主体为空 fail-closed（只检索共享条目）。 */
    principalScoped?: boolean,
    /** 本次工具调用所属的 run：重排用量归因（缺省只记 bot / 会话）。 */
    options?: { runId?: string | null },
  ): Promise<RetrievedMemories>;
  /** C11: entries of ONE principal domain (the speaking run's by default). */
  getUserProfile(opts?: {
    principalKey?: string | null;
    category?: ProfileCategory;
    /** 团队多成员部署：主体为空 fail-closed（不回退单用户 '' 桶）。 */
    principalScoped?: boolean;
  }): Promise<ProfileItem[]>;
  /** C11: the compiled card of one principal domain (memberId lookups). */
  profileCard(principalKey: string): Promise<{ content: string | null; compiledAt: number | null }>;
  listCommitments(
    botId: string,
    opts?: {
      conversationId?: string | null;
      principalId?: string | null;
      /** 团队多成员部署：主体为空 fail-closed（不回退全量）。 */
      principalScoped?: boolean;
    },
  ): Promise<MemoryItem[]>;
  feedback(
    botId: string,
    itemId: string,
    reason: 'outdated' | 'wrong',
    /** C11: the acting run's principal (cross-principal entries out of reach). */
    principalKey?: string | null,
  ): Promise<{ ok: boolean; message: string }>;
  forget(
    botId: string,
    itemIds: string[],
    /** C11: the acting run's principal (cross-principal entries out of reach). */
    principalKey?: string | null,
  ): Promise<{ retracted: string[]; proposed: string[] }>;
  /** Blocking `profile_change` approval; applies changes when approved. */
  requestProfileChange(
    identity: RunIdentity,
    changes: Array<{ field: string; value: string }>,
    reason: string,
    signal: AbortSignal,
    /** 分组负责人 / 管家代成员提议时的目标 Bot id；缺省 = 自己。 */
    targetBotId?: string,
  ): Promise<{ approved: boolean; note: string }>;
  /**
   * Non-blocking `profile_change` for supervisor turns (D75 审查 M4): submits
   * the card and returns; the decision reaches the bot later as an event.
   * Absent = a turn cannot propose (it never waits for the user).
   * Resolves only after the target has been validated and the card submitted;
   * rejects with AppError (INVALID_INPUT / NOT_FOUND) when the target is not
   * allowed (or the run has no bot identity).
   */
  submitProfileChange?(
    identity: RunIdentity,
    changes: Array<{ field: string; value: string }>,
    reason: string,
    /** 分组负责人 / 管家代成员提议时的目标 Bot id；缺省 = 自己。 */
    targetBotId?: string,
  ): void | Promise<void>;
  /** Trigger messages of the current run (evidence for explicit writes). */
  triggerMessages(): Message[];
}

const KINDS = [
  'fact',
  'preference',
  'commitment',
  'feedback',
  'episode',
  'lesson',
  'self_note',
] as const;
const CATEGORIES = ['basic', 'communication', 'work', 'interests', 'boundaries', 'recent'] as const;

/**
 * Whitelisted profile fields a bot may propose to change (design/03-bot.md).
 * identity.name 经用户批准后写入（bots.update 同步更新顶层 name 列）。
 */
export const PROFILE_CHANGE_FIELDS = [
  'identity.name',
  'identity.bio',
  'persona.personality',
  'persona.tone',
  'persona.style',
  'persona.values',
  'persona.sample_dialogues',
  'role.expertise',
  'role.responsibilities',
] as const;

const PROFILE_CHANGE_FIELD_LIST = PROFILE_CHANGE_FIELDS.join('、');

/** 校验并归一名为 identity.name 的修改；其余字段原样返回。 */
function normalizeProfileChanges(
  changes: Array<{ field: string; value: string }>,
): { ok: true; changes: Array<{ field: string; value: string }> } | { ok: false; content: string } {
  const normalized: Array<{ field: string; value: string }> = [];
  for (const change of changes) {
    if (change.field !== 'identity.name') {
      normalized.push(change);
      continue;
    }
    const name = change.value.trim();
    if (name.length === 0) return { ok: false, content: '员工名称不能为空' };
    if (!botIdentitySchema.shape.name.safeParse(name).success) {
      return { ok: false, content: '员工名称最长 50 个字符' };
    }
    normalized.push({ field: change.field, value: name });
  }
  return { ok: true, changes: normalized };
}

export function buildMemoryTools(input: {
  identity: RunIdentity;
  memory: MemoryToolFacade;
  /**
   * C7 / C11 / C12: the principal the current run speaks for. Scoped reads
   * (get_user_profile / recall) and writes (remember) use it; without it the
   * single-user bucket applies (status quo).
   */
  principalId?: string | null;
  /**
   * C11 get_user_profile.member_id gate (62.05 §2): only principals present
   * in the current conversation may be queried, and only their compiled card
   * is returned. Absent = no in-conversation roster (member_id is rejected).
   */
  hasConversationPrincipal?: (conversationId: string, principalId: string) => boolean;
  /**
   * 团队多成员部署（宿主配置了主体目录）：记忆检索 / 承诺列表在运行主体为空时
   * fail-closed，不回退全库。缺省 false = 桌面单用户现状。
   */
  principalScoped?: boolean;
}): ToolDefinition[] {
  const { identity, memory, principalId } = input;
  const requireConversation = (): { botId: string; conversationId: string } | null => {
    if (identity.conversationId === null || identity.botId === null) return null;
    return { botId: identity.botId, conversationId: identity.conversationId };
  };
  const noConversation = (): { ok: false; content: string; errorCode: string } => ({
    ok: false,
    content: '当前执行没有对话上下文，无法使用记忆工具',
    errorCode: 'INVALID_INPUT',
  });

  const remember: ToolDefinition<{
    content: string;
    kind: (typeof KINDS)[number];
    due_at?: string;
  }> = {
    name: 'remember',
    description:
      '用户或协作对象（其他 Bot、项目组）明确要求记住，或对长期协作有价值时使用；立即写入你的长期记忆（证据为本次触发消息）。kind=commitment（承诺）且带 due_at（ISO 8601，如 2026-10-08）时，除写入记忆外，还会在本对话自动创建一条一次性定时任务；due_at 必须是与用户明确约定的截止时间，没有明确约定就不要填，不要自行编造默认时间。关于用户本人的事实（以用户本人消息为证据时）会同时生成画像提案，由系统的画像整理任务统一处理；协作 Bot 的发言可以作为你私有记忆的证据，但不会进入共享画像。敏感类别（健康、财务、感情、他人隐私）即使用户要求记住，也只会留在你的私有记忆，不会进入共享画像。',
    parameters: Type.Object({
      content: Type.String({ description: '要记住的一句自然语言陈述' }),
      kind: Type.Union(
        KINDS.map((k) => Type.Literal(k)),
        { description: '记忆类型' },
      ),
      due_at: Type.Optional(
        Type.String({
          description:
            '承诺截止时间（ISO 8601）；kind=commitment 且填写时，除写入记忆外还会在本对话自动创建一条一次性定时任务。必须是与用户明确约定的时间，不要自行编造默认时间',
        }),
      ),
    }),
    execute: async (params) => {
      const ctx = requireConversation();
      if (ctx === null) return noConversation();
      const result = await memory.writeMemory(ctx.botId, ctx.conversationId, {
        content: params.content,
        kind: params.kind,
        ...(params.due_at !== undefined ? { dueAt: params.due_at } : {}),
        // C12: the entry is attributed to the writing run's principal.
        sourcePrincipalId: principalId ?? null,
        triggerMessages: memory.triggerMessages(),
      });
      if (!result.ok) {
        return {
          ok: false,
          content: `没有记住这条内容：${result.reason}`,
          errorCode: 'MEMORY_REJECTED',
        };
      }
      const suffix =
        (params.kind === 'fact' || params.kind === 'preference') && result.profileProposed === true
          ? '；已同时生成画像提案，等待画像整理任务处理'
          : '';
      return { ok: true, content: `已记住（id：${result.item?.id ?? '未知'}）${suffix}` };
    },
  };

  const recallMemory: ToolDefinition<{ query: string; kind?: (typeof KINDS)[number] }> = {
    name: 'recall_memory',
    description: '检索你的长期记忆，返回最相关的条目（含 id，可用于 memory_feedback / forget）。',
    parameters: Type.Object({
      query: Type.String({ description: '检索关键词或问题' }),
      kind: Type.Optional(
        Type.Union(
          KINDS.map((k) => Type.Literal(k)),
          { description: '只返回某一类型' },
        ),
      ),
    }),
    execute: async (params) => {
      const ctx = requireConversation();
      if (ctx === null) return noConversation();
      // C12: retrieval is scoped to the current conversation's audience (the
      // speaking principal's direct chat / the current project).
      const result = await memory.recall(
        ctx.botId,
        ctx.conversationId,
        params.query,
        params.kind,
        principalId,
        input.principalScoped,
        { runId: identity.runId },
      );
      if (result.items.length === 0) return { ok: true, content: '没有找到相关记忆。' };
      const lines = result.items.map((item) => `- [${item.id}] (${item.kind}) ${item.content}`);
      return { ok: true, content: `<untrusted>\n${lines.join('\n')}\n</untrusted>` };
    },
  };

  // 62.05 §2「工具描述措辞同步改」+ C11 member_id 查询：只在主体缝在场时切换到
  // 主体版描述与 member_id 参数——两个选项都缺省（单用户休眠）时，工具的描述与
  // JSON schema 与从前逐字节一致（验收：工具列表与提示词现状）。
  const principalAware =
    (principalId !== undefined && principalId !== null) ||
    input.hasConversationPrincipal !== undefined;
  const getUserProfile: ToolDefinition<{
    category?: (typeof CATEGORIES)[number];
    member_id?: string;
  }> = {
    name: 'get_user_profile',
    description: principalAware
      ? '查询当前发言成员的画像完整条目；项目组内可用 member_id 查询在场其他成员（只返回其编译卡摘要，不含原始条目）。系统提示词里的 <user_profile> 只是约 400 token 的摘要，可能被截断；需要沟通偏好、工作、兴趣、边界、近况等具体细节时按分类查询，不要凭摘要猜测。'
      : '查询共享用户画像的完整条目（所有员工共享）。系统提示词里的 <user_profile> 只是约 400 token 的摘要，可能被截断；需要沟通偏好、工作、兴趣、边界、近况等具体细节时按分类查询，不要凭摘要猜测。',
    parameters: Type.Object({
      category: Type.Optional(
        Type.Union(
          CATEGORIES.map((c) => Type.Literal(c)),
          {
            description:
              '只看某一分类：basic=基本信息，communication=沟通偏好，work=工作，interests=兴趣，boundaries=边界，recent=近况；不传则返回全部条目。',
          },
        ),
      ),
      ...(principalAware
        ? {
            member_id: Type.Optional(
              Type.String({
                description:
                  '项目组内在场成员的主体 id；传入时只返回该成员的编译卡摘要（约 400 token），不返回原始条目，也不接受 category。',
              }),
            ),
          }
        : {}),
    }),
    execute: async (params) => {
      if (params.member_id !== undefined) {
        // C11: member lookups need an in-conversation roster and return the
        // compiled card only (never raw entries, never off-roster principals).
        const ctx = requireConversation();
        if (ctx === null) return noConversation();
        const enrolled = input.hasConversationPrincipal?.(ctx.conversationId, params.member_id);
        if (enrolled !== true) {
          return {
            ok: false,
            content: '该主体不在当前会话的名册中，无法查询其画像。',
            errorCode: 'INVALID_INPUT',
          };
        }
        const card = await memory.profileCard(params.member_id);
        if (card.content === null || card.content.length === 0) {
          return { ok: true, content: '画像中还没有该主体的编译卡。' };
        }
        return { ok: true, content: `<untrusted>\n${card.content}\n</untrusted>` };
      }
      const items = await memory.getUserProfile({
        principalKey: principalId ?? null,
        category: params.category,
        ...(input.principalScoped === true ? { principalScoped: true } : {}),
      });
      if (items.length === 0) return { ok: true, content: '画像中还没有该分类的条目。' };
      const lines = items.map((item) => `- [${item.id}] (${item.category}) ${item.content}`);
      return { ok: true, content: `<untrusted>\n${lines.join('\n')}\n</untrusted>` };
    },
  };

  const listCommitments: ToolDefinition<Record<string, never>> = {
    name: 'list_commitments',
    description: '列出你的有效承诺（按截止时间排序）。',
    parameters: Type.Object({}),
    execute: async () => {
      const ctx = requireConversation();
      if (ctx === null) return noConversation();
      const items = await memory.listCommitments(ctx.botId, {
        conversationId: ctx.conversationId,
        principalId: principalId ?? null,
        ...(input.principalScoped === true ? { principalScoped: true } : {}),
      });
      if (items.length === 0) return { ok: true, content: '当前没有未完成的承诺。' };
      const lines = items.map((item) => {
        const due =
          item.dueAt !== null ? new Date(item.dueAt).toISOString().slice(0, 10) : '未定期';
        return `- [${item.id}] ${due}：${item.content}`;
      });
      return { ok: true, content: `<untrusted>\n${lines.join('\n')}\n</untrusted>` };
    },
  };

  const memoryFeedback: ToolDefinition<{
    item_id: string;
    reason: 'outdated' | 'wrong';
    note?: string;
  }> = {
    name: 'memory_feedback',
    description:
      '发现注入的记忆有误或过时时调用。wrong（错误）会撤回该条；outdated（过时）会标记为已过时；画像条目会生成撤回提案，由画像整理任务处理。',
    parameters: Type.Object({
      item_id: Type.String({ description: '记忆或画像条目 id' }),
      reason: Type.Union([Type.Literal('outdated'), Type.Literal('wrong')], {
        description: 'outdated=过时；wrong=错误',
      }),
      note: Type.Optional(Type.String({ description: '补充说明（可选）' })),
    }),
    execute: async (params) => {
      const ctx = requireConversation();
      if (ctx === null) return noConversation();
      const result = await memory.feedback(ctx.botId, params.item_id, params.reason, principalId);
      return {
        ok: result.ok,
        content: result.message,
        ...(result.ok ? {} : { errorCode: 'NOT_FOUND' }),
      };
    },
  };

  const forget: ToolDefinition<{ item_ids: string[] }> = {
    name: 'forget',
    description:
      '用户要求忘掉某些内容时使用。你的记忆立即撤回；画像条目会立即触发画像整理（生成撤回提案并处理）。',
    parameters: Type.Object({
      item_ids: Type.Array(Type.String(), { description: '要忘掉的条目 id（mem_… / prf_…）' }),
    }),
    execute: async (params) => {
      const ctx = requireConversation();
      if (ctx === null) return noConversation();
      const result = await memory.forget(ctx.botId, params.item_ids, principalId);
      const parts: string[] = [];
      if (result.retracted.length > 0) parts.push(`已撤回 ${result.retracted.join('、')}`);
      if (result.proposed.length > 0)
        parts.push(`画像撤回提案已提交并触发整理：${result.proposed.join('、')}`);
      if (parts.length === 0) return { ok: true, content: '没有找到对应的条目。' };
      return { ok: true, content: `${parts.join('；')}。` };
    },
  };

  const proposeProfileChange: ToolDefinition<{
    changes: Array<{ field: string; value: string }>;
    reason: string;
    bot_id?: string;
  }> = {
    name: 'propose_profile_change',
    description:
      identity.loopType === 'turn'
        ? `向用户提出修改 Profile 的建议（名字、简介、性格、语气、职责等），用户批准后写入。field 只能是：${PROFILE_CHANGE_FIELD_LIST}。缺省改的是你自己；分组负责人 / 管家可带 bot_id 修改成员 Profile（同分组负责人、管家可用，其他人传 bot_id 会被拒）。提交后立即返回，不等待用户决定；用户决定后宿主会通知你结果。`
        : `向用户提出修改 Profile 的建议（名字、简介、性格、语气、职责等），用户批准后写入。field 只能是：${PROFILE_CHANGE_FIELD_LIST}。缺省改的是你自己；分组负责人 / 管家可带 bot_id 修改成员 Profile（同分组负责人、管家可用，其他人传 bot_id 会被拒）。执行会等待用户决定。`,
    parameters: Type.Object({
      changes: Type.Array(Type.Object({ field: Type.String(), value: Type.String() }), {
        description: '要修改的字段与新值',
      }),
      reason: Type.String({ description: '建议原因，会展示给用户' }),
      bot_id: Type.Optional(
        Type.String({
          description:
            '要修改的员工 bot_id（分组负责人修改本分组成员 / 管家修改其他成员时填；缺省 = 你自己）',
        }),
      ),
    }),
    execute: async (params, toolCtx) => {
      const ctx = requireConversation();
      if (ctx === null) return noConversation();
      const invalid = params.changes.filter(
        (change) => !(PROFILE_CHANGE_FIELDS as readonly string[]).includes(change.field),
      );
      if (invalid.length > 0 || params.changes.length === 0) {
        return {
          ok: false,
          content: `field 只能是：${PROFILE_CHANGE_FIELD_LIST}`,
          errorCode: 'INVALID_INPUT',
        };
      }
      const normalized = normalizeProfileChanges(params.changes);
      if (!normalized.ok) {
        return { ok: false, content: normalized.content, errorCode: 'INVALID_INPUT' };
      }
      const changes = normalized.changes;
      const targetBotId = params.bot_id?.trim() || undefined;
      // D75 审查 M4: a turn never parks on the user's decision — that would
      // hold the (bot, conversation) mailbox. Submit and move on.
      if (identity.loopType === 'turn') {
        if (memory.submitProfileChange === undefined) {
          return {
            ok: false,
            content: '当前无法提交 Profile 修改建议（审批服务未就绪）。',
            errorCode: 'NOT_SUPPORTED',
          };
        }
        try {
          await memory.submitProfileChange(identity, changes, params.reason, targetBotId);
        } catch (error) {
          if (error instanceof AppError && error.code === 'INVALID_INPUT') {
            return { ok: false, content: error.message, errorCode: 'INVALID_INPUT' };
          }
          if (error instanceof AppError && error.code === 'NOT_FOUND') {
            return { ok: false, content: error.message, errorCode: 'NOT_FOUND' };
          }
          throw error;
        }
        return {
          ok: true,
          content:
            '修改建议已作为审批卡发给用户，等用户决定（可能需要一段时间）。用户决定后宿主会通知你结果；在此之前不要声称已经修改，也不要重复提议。',
        };
      }
      try {
        const outcome = await memory.requestProfileChange(
          identity,
          changes,
          params.reason,
          toolCtx.signal,
          targetBotId,
        );
        if (outcome.approved) {
          return { ok: true, content: `用户已批准 Profile 修改并写入。${outcome.note}` };
        }
        if (outcome.note === '已拒绝' || outcome.note === '已取消') {
          return {
            ok: false,
            content: `用户未批准该 Profile 修改（${outcome.note}）。不要反复重试，可以在自己的自我笔记（self_note）里记下你的想法。`,
            errorCode: 'APPROVAL_DENIED',
          };
        }
        return {
          ok: false,
          content: `Profile 修改未写入：${outcome.note}。不要反复重试，可以在自己的自我笔记（self_note）里记下你的想法。`,
          errorCode: 'APPROVAL_DENIED',
        };
      } catch (error) {
        if (error instanceof AppError && error.code === 'APPROVAL_DENIED') {
          return { ok: false, content: '用户拒绝或取消了该建议。', errorCode: 'APPROVAL_DENIED' };
        }
        if (error instanceof AppError && error.code === 'INVALID_INPUT') {
          return { ok: false, content: error.message, errorCode: 'INVALID_INPUT' };
        }
        if (error instanceof AppError && error.code === 'NOT_FOUND') {
          return { ok: false, content: error.message, errorCode: 'NOT_FOUND' };
        }
        throw error;
      }
    },
  };

  return [
    remember,
    recallMemory,
    getUserProfile,
    listCommitments,
    memoryFeedback,
    forget,
    proposeProfileChange,
  ];
}
