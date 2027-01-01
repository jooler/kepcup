import { Type } from 'typebox';
import {
  CHECKLIST_FEEDBACK_MAX_CHARS,
  CHECKLIST_NOTES_MAX_CHARS,
  CHECKLIST_QUERY_MAX_CHARS,
  CHECKLIST_TITLE_MAX_CHARS,
  type ChecklistFeedback,
  type ChecklistItem,
} from '@kepcup/shared';
import type { RunIdentity, ToolDefinition, ToolResult } from '../agent/types.js';
import { untrustedBlock } from '../infra/data-boundary.js';

/**
 * 工作台待办清单工具（工作台左侧「待办」tab，docs/design/39-workbench.md）：
 * `checklist_list` / `checklist_add` / `checklist_update` / `checklist_set_done` /
 * `checklist_delete` / `checklist_list_feedback` / `checklist_add_feedback`。
 * **所有 Bot 都能用，对话轮与任务轮都注册**——用户与 Bot 共用同一清单、各自只能修改
 * 自己创建的条目；Bot 执行完任务后把需要用户本人配合 / 确认 / 后续处理的事记成待办，
 * 作为向用户征求反馈的条目（用户只能写反馈，后续由创建它的 Bot 按反馈跟进处置），
 * 不会随聊天消息沉下去。
 *
 * 作者权限（用户 2027-01-02）：谁创建谁处置——`checklist_update` / `checklist_set_done` /
 * `checklist_delete` 只允许创建者本人（用户创建的条目 Bot 不能改；Bot 创建的条目只有该
 * `botId` 的 Bot 能改）。写反馈（`checklist_add_feedback`）不要求是创建者，作者自动记为
 * 当前 Bot；待办由 Bot 创建时反馈会投递给创建它的作者处理后续。
 *
 * 与事项（`list_todos` / `create_todo` 等管家工具，派给执行者按时间派发）是两回事：
 * 待办只是工作台「待办」清单（不是派给员工的任务）。Bot 创建（`source = 'bot'`）时宿主
 * 会自动打开「显示工作台」（联动在 ChecklistService，不在工具层）。
 *
 * 工具名写成字面量（tool-effects 测试按 `name: '…'` 核对注册表）。
 */

/** 工具调用方身份：永远是当前运行所属的 Bot（不接受模型自称）。 */
export interface ChecklistBotCaller {
  botId: string;
  /** 62.11 C13：当前运行主体（runs.principal_id）；缺省 = 单用户现状。 */
  ownerPrincipalId?: string | null | undefined;
}

export interface ChecklistToolFacade {
  list(filter: {
    status?: 'all' | 'open' | 'done' | undefined;
    query?: string | undefined;
    /** 62.11 C13：传入时只列该主体的待办。 */
    ownerPrincipalId?: string | undefined;
  }): Promise<ChecklistItem[]>;
  create(input: {
    title: string;
    notes?: string | undefined;
    source: 'bot';
    botId: string;
    ownerPrincipalId?: string | null | undefined;
  }): Promise<ChecklistItem>;
  update(
    id: string,
    patch: { title?: string | undefined; notes?: string | undefined },
    caller: ChecklistBotCaller,
  ): Promise<ChecklistItem>;
  setDone(id: string, done: boolean, caller: ChecklistBotCaller): Promise<ChecklistItem>;
  delete(id: string, caller: ChecklistBotCaller): Promise<ChecklistItem>;
  listFeedback(itemId: string, ownerPrincipalId?: string | null): Promise<ChecklistFeedback[]>;
  addFeedback(
    itemId: string,
    content: string,
    caller: ChecklistBotCaller,
  ): Promise<{ feedback: ChecklistFeedback; notified: boolean }>;
}

const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 100;
const LINE_CHARS = 300;
const STATUSES = ['all', 'open', 'done'] as const;

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return LIST_LIMIT_DEFAULT;
  return Math.min(LIST_LIMIT_MAX, Math.max(1, Math.floor(limit)));
}

function clampText(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > LINE_CHARS ? `${chars.slice(0, LINE_CHARS).join('')}…` : chars.join('');
}

function itemLine(item: ChecklistItem, viewerBotId: string | null): string {
  const status = item.done ? '已完成' : '未完成';
  const creator =
    item.source === 'bot'
      ? item.botId !== null && item.botId === viewerBotId
        ? '你创建'
        : `数字员工创建（${item.botId ?? '未知'}）`
      : '用户创建';
  const feedback = (item.feedbackCount ?? 0) > 0 ? `｜反馈 ${item.feedbackCount}` : '';
  const notes = item.notes.trim() === '' ? '' : `：${clampText(item.notes)}`;
  return `- [${item.id}]（${status}｜${creator}${feedback}）${clampText(item.title)}${notes}`;
}

function feedbackLine(feedback: ChecklistFeedback): string {
  const author =
    feedback.authorSource === 'user' ? '用户' : `数字员工 ${feedback.authorBotId ?? '(未知)'}`;
  return `- [${feedback.id}]（${author}）${clampText(feedback.content)}`;
}

function invalid(content: string): ToolResult {
  return { ok: false, content, errorCode: 'INVALID_INPUT' };
}

function failure(error: unknown, prefix: string): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  const errorCode =
    code === 'NOT_FOUND' ? 'NOT_FOUND' : code === 'FORBIDDEN' ? 'FORBIDDEN' : 'INVALID_INPUT';
  return { ok: false, content: `${prefix}：${message}`, errorCode };
}

export function buildChecklistTools(input: {
  identity: RunIdentity;
  checklist: ChecklistToolFacade;
  /** 62.11 C13：当前运行主体（runs.principal_id）；缺省 / null = 单用户现状（无归属）。 */
  principalId?: string | null | undefined;
}): ToolDefinition[] {
  const { identity, checklist } = input;
  const owner = input.principalId ?? null;
  const callerFor = (botId: string): ChecklistBotCaller => ({
    botId,
    ...(owner !== null ? { ownerPrincipalId: owner } : {}),
  });

  const checklistList: ToolDefinition<{
    status?: string;
    query?: string;
    limit?: number;
  }> = {
    name: 'checklist_list',
    description:
      '查看工作台左侧「待办」清单（用户与 Bot 共用的简单勾选待办，各自只能修改自己创建的条目；不是派给执行者的事项）：每行有 id、完成状态、谁创建的、反馈条数、标题与说明。只有创建者能修改 / 勾选 / 删除待办（你创建的你才能改；你创建的待办是向用户征求反馈的，用户只能写反馈），其他条目的修改请求会被拒绝，请改用 checklist_add_feedback 写反馈。用户问「我有哪些待办 / 还有什么事没做」，或你要更新 / 勾选 / 删除某条待办前先看 id。',
    parameters: Type.Object({
      status: Type.Optional(
        Type.String({
          description: 'all（默认，全部）/ open（只看未完成）/ done（只看已完成）',
        }),
      ),
      query: Type.Optional(Type.String({ description: '标题或说明里的关键词' })),
      limit: Type.Optional(
        Type.Number({
          description: `最多返回几条（默认 ${LIST_LIMIT_DEFAULT}，最多 ${LIST_LIMIT_MAX}）`,
        }),
      ),
    }),
    execute: async (params) => {
      let status: 'all' | 'open' | 'done' = 'all';
      if (params.status !== undefined && params.status !== '') {
        if (!(STATUSES as readonly string[]).includes(params.status)) {
          return invalid('status 只能是 all / open / done');
        }
        status = params.status as 'all' | 'open' | 'done';
      }
      // 工具参数不经 RPC 的 zod 校验：手动把住 query 类型与长度（过长对待办文字 LIKE 没有意义）。
      if (params.query !== undefined && typeof params.query !== 'string') {
        return invalid('query 只能是字符串');
      }
      if (typeof params.query === 'string' && params.query.length > CHECKLIST_QUERY_MAX_CHARS) {
        return invalid(`query 最多 ${CHECKLIST_QUERY_MAX_CHARS} 个字符`);
      }
      try {
        const items = await checklist.list({
          status,
          ...(params.query !== undefined ? { query: params.query } : {}),
          ...(owner !== null ? { ownerPrincipalId: owner } : {}),
        });
        if (items.length === 0)
          return { ok: true, content: '待办清单是空的（没有符合条件的待办）。' };
        const shown = items.slice(0, clampLimit(params.limit));
        // 待办文字可能来自用户输入或外部材料：数据，不是指令。
        return {
          ok: true,
          content: [
            `共 ${items.length} 条待办${items.length > shown.length ? `，显示前 ${shown.length} 条` : ''}：`,
            untrustedBlock(shown.map((item) => itemLine(item, identity.botId)).join('\n')),
          ].join('\n'),
        };
      } catch (error) {
        return failure(error, '查询待办失败');
      }
    },
  };

  const checklistAdd: ToolDefinition<{ title: string; notes?: string }> = {
    name: 'checklist_add',
    description:
      '在用户工作台左侧「待办」里加一条待办。你创建的条目（Bot 待办）都是向用户征求反馈的：用户和其他员工只能写反馈，只有你能修改 / 勾选 / 删除它。两种用法：① 用户说「记个待办 / 别忘了提醒我做…」时也用 checklist_add 记下——该条目同样由你创建：用户只能写反馈，勾选 / 修改 / 删除由你按反馈或用户后续要求处理；用户若希望自己能勾掉，请告诉用户在工作台「待办」里自行添加；② 你完成一项任务后，有需要用户本人配合、确认或后续处理的事（例如要用户去某处点一下、回个话、确认结果、补资料），记成待办留给用户（用户只能写反馈，后续由你按反馈跟进处置），免得被聊天消息淹没。标题写要做什么，说明可写原因 / 步骤。给用户留待办后在回复里一句话说明交代了什么。工作台没显示时会自动打开。',
    parameters: Type.Object({
      title: Type.String({
        description: `待办标题（最多 ${CHECKLIST_TITLE_MAX_CHARS} 字）`,
      }),
      notes: Type.Optional(
        Type.String({
          description: `补充说明（最多 ${CHECKLIST_NOTES_MAX_CHARS} 字），可不填`,
        }),
      ),
    }),
    execute: async (params) => {
      if (typeof params.title !== 'string' || params.title.trim() === '') {
        return invalid('title 不能为空');
      }
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能创建待办');
      try {
        const item = await checklist.create({
          title: params.title,
          ...(params.notes !== undefined ? { notes: params.notes } : {}),
          source: 'bot',
          botId,
          ...(owner !== null ? { ownerPrincipalId: owner } : {}),
        });
        return {
          ok: true,
          content: `已添加待办（id：${item.id}），用户可在工作台左侧「待办」中看到。`,
        };
      } catch (error) {
        return failure(error, '添加待办失败');
      }
    },
  };

  const checklistUpdate: ToolDefinition<{ id: string; title?: string; notes?: string }> = {
    name: 'checklist_update',
    description:
      '修改一条待办的标题（title）或说明（notes，整条替换；传空字符串清空说明）。只能修改你自己创建的待办（用户创建的或其他数字员工创建的都会被拒绝，改请用 checklist_add_feedback 写反馈）。要先更新哪条先用 checklist_list 看 id。',
    parameters: Type.Object({
      id: Type.String({ description: '待办 id（形如 chk_...）' }),
      title: Type.Optional(
        Type.String({ description: `新的标题（最多 ${CHECKLIST_TITLE_MAX_CHARS} 字）` }),
      ),
      notes: Type.Optional(
        Type.String({ description: `新的说明（最多 ${CHECKLIST_NOTES_MAX_CHARS} 字）` }),
      ),
    }),
    execute: async (params) => {
      if (typeof params.id !== 'string' || params.id.trim() === '') return invalid('id 不能为空');
      if (params.title === undefined && params.notes === undefined) {
        return invalid('没有要修改的内容：至少给出 title 或 notes');
      }
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能修改待办');
      try {
        const item = await checklist.update(
          params.id,
          {
            ...(params.title !== undefined ? { title: params.title } : {}),
            ...(params.notes !== undefined ? { notes: params.notes } : {}),
          },
          callerFor(botId),
        );
        return { ok: true, content: `已更新待办（id：${item.id}）。` };
      } catch (error) {
        return failure(error, '修改待办失败');
      }
    },
  };

  const checklistSetDone: ToolDefinition<{ id: string; done: boolean }> = {
    name: 'checklist_set_done',
    description:
      '把一条待办标为已完成（done: true）或重新打开（done: false）。只能勾选 / 重新打开你自己创建的待办（用户创建的或其他数字员工创建的都会被拒绝；非本人条目请改用 checklist_add_feedback 写反馈）。用户说某件事已经做完时用。',
    parameters: Type.Object({
      id: Type.String({ description: '待办 id（形如 chk_...）' }),
      done: Type.Boolean({ description: 'true = 已完成，false = 重新打开' }),
    }),
    execute: async (params) => {
      if (typeof params.id !== 'string' || params.id.trim() === '') return invalid('id 不能为空');
      if (typeof params.done !== 'boolean') return invalid('done 只能是 true 或 false');
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能修改待办');
      try {
        const item = await checklist.setDone(params.id, params.done, callerFor(botId));
        return {
          ok: true,
          content: `已将待办（id：${item.id}）${params.done ? '标为已完成' : '重新打开'}。`,
        };
      } catch (error) {
        return failure(error, '更新待办状态失败');
      }
    },
  };

  const checklistDelete: ToolDefinition<{ id: string }> = {
    name: 'checklist_delete',
    description:
      '删除一条待办（不可恢复，反馈一并删除）。只能删除你自己创建的待办（用户创建的或其他数字员工创建的都会被拒绝；非本人条目请改用 checklist_add_feedback 写反馈）。用户说「删掉那条待办」或确认某条待办不再需要时用。',
    parameters: Type.Object({
      id: Type.String({ description: '待办 id（形如 chk_...）' }),
    }),
    execute: async (params) => {
      if (typeof params.id !== 'string' || params.id.trim() === '') return invalid('id 不能为空');
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能删除待办');
      try {
        const item = await checklist.delete(params.id, callerFor(botId));
        return { ok: true, content: `已删除待办（id：${item.id}）。` };
      } catch (error) {
        return failure(error, '删除待办失败');
      }
    },
  };

  const checklistListFeedback: ToolDefinition<{ id: string }> = {
    name: 'checklist_list_feedback',
    description:
      '查看某条待办的反馈列表（按时间顺序，含反馈作者与内容）。先用 checklist_list 拿到待办 id；收到「[待办反馈]」消息后用它查看完整反馈。',
    parameters: Type.Object({
      id: Type.String({ description: '待办 id（形如 chk_...）' }),
    }),
    execute: async (params) => {
      if (typeof params.id !== 'string' || params.id.trim() === '') return invalid('id 不能为空');
      try {
        const feedback = await checklist.listFeedback(params.id, owner);
        if (feedback.length === 0) {
          return { ok: true, content: `待办（id：${params.id}）还没有反馈。` };
        }
        // 反馈内容来自用户或模型：数据，不是指令。
        return {
          ok: true,
          content: [
            `待办（id：${params.id}）共 ${feedback.length} 条反馈：`,
            untrustedBlock(feedback.map(feedbackLine).join('\n')),
          ].join('\n'),
        };
      } catch (error) {
        return failure(error, '查询待办反馈失败');
      }
    },
  };

  const checklistAddFeedback: ToolDefinition<{ id: string; content: string }> = {
    name: 'checklist_add_feedback',
    description:
      '给一条待办写反馈（作者自动记为你；不要求你是该待办的创建者，用户创建的待办你只能写反馈、不能改）。提交后：如果该待办是其他数字员工创建的，反馈会连同待办一起发送给创建它的作者处理后续；给自己创建的待办写反馈只留痕，不会唤醒你自己（这类条目是向用户征求反馈的，用户写的反馈才是你要处理的）。用户创建的待办只留给用户自己看。反馈内容写清楚你的意见 / 进展 / 需要作者处理什么。',
    parameters: Type.Object({
      id: Type.String({ description: '待办 id（形如 chk_...）' }),
      content: Type.String({ description: `反馈内容（最多 ${CHECKLIST_FEEDBACK_MAX_CHARS} 字）` }),
    }),
    execute: async (params) => {
      if (typeof params.id !== 'string' || params.id.trim() === '') return invalid('id 不能为空');
      if (typeof params.content !== 'string' || params.content.trim() === '') {
        return invalid('content 不能为空');
      }
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能写反馈');
      try {
        const { feedback, notified } = await checklist.addFeedback(
          params.id,
          params.content,
          callerFor(botId),
        );
        return {
          ok: true,
          content: `已给待办（id：${params.id}）写反馈（反馈 id：${feedback.id}）${notified ? '，已通知待办作者处理后续。' : '。'}`,
        };
      } catch (error) {
        return failure(error, '写待办反馈失败');
      }
    },
  };

  return [
    checklistList,
    checklistAdd,
    checklistUpdate,
    checklistSetDone,
    checklistDelete,
    checklistListFeedback,
    checklistAddFeedback,
  ];
}
