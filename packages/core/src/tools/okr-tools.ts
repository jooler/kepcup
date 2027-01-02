import { Type } from 'typebox';
import {
  OKR_GOAL_TITLE_MAX_CHARS,
  OKR_KEY_RESULTS_MAX,
  OKR_KEY_RESULT_TITLE_MAX_CHARS,
  type OkrGoal,
} from '@kepcup/shared';
import type { RunIdentity, ToolDefinition, ToolResult } from '../agent/types.js';
import { untrustedBlock } from '../infra/data-boundary.js';

/**
 * Bot OKR 工具（右栏 Bot 面板「任务」tab 顶部，docs/design/75-bot-okr.md）：
 * `okr_list` / `okr_create` / `okr_update` / `okr_delete` / `okr_add_key_result` /
 * `okr_update_key_result` / `okr_delete_key_result`。**所有 Bot 都能用，对话轮与任务轮
 * 都注册**。Bot 用 OKR 跟踪多阶段任务：一个目标拆成若干可勾选的关键结果，完成一个就
 * 把对应关键结果标为已完成；全部完成后目标自动转为已完成。
 *
 * 工具只能操作当前运行所属的 Bot（botId 取 identity，不接受模型传入，防越权）；
 * 归属主体（ownerPrincipalId）同 checklist 口径。工具名写成字面量（tool-effects 测试
 * 按 `name: '…'` 核对注册表）。
 */

export interface OkrToolFacade {
  list(input: {
    botId: string;
    scope?: 'all' | 'active' | 'done' | undefined;
    ownerPrincipalId?: string | null | undefined;
  }): Promise<{ goals: OkrGoal[]; doneCount: number }>;
  create(input: {
    botId: string;
    title: string;
    keyResults?: readonly string[] | undefined;
    conversationId?: string | null | undefined;
    ownerPrincipalId?: string | null | undefined;
  }): Promise<OkrGoal>;
  update(
    goalId: string,
    patch: { title?: string | undefined },
    ownerPrincipalId?: string | null,
    botId?: string | null,
  ): Promise<OkrGoal>;
  delete(goalId: string, ownerPrincipalId?: string | null, botId?: string | null): Promise<OkrGoal>;
  addKeyResult(
    goalId: string,
    title: string,
    ownerPrincipalId?: string | null,
    botId?: string | null,
  ): Promise<OkrGoal>;
  updateKeyResult(
    keyResultId: string,
    patch: { title?: string | undefined; done?: boolean | undefined },
    ownerPrincipalId?: string | null,
    botId?: string | null,
  ): Promise<OkrGoal>;
  deleteKeyResult(
    keyResultId: string,
    ownerPrincipalId?: string | null,
    botId?: string | null,
  ): Promise<OkrGoal>;
}

const LINE_CHARS = 300;
const SCOPES = ['all', 'active', 'done'] as const;

function clampText(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > LINE_CHARS ? `${chars.slice(0, LINE_CHARS).join('')}…` : chars.join('');
}

function goalLines(goals: readonly OkrGoal[]): string {
  const lines: string[] = [];
  for (const goal of goals) {
    const doneKrs = goal.keyResults.filter((kr) => kr.done).length;
    const status = goal.status === 'completed' ? '已完成' : '进行中';
    lines.push(
      `- [${goal.id}] 目标：${clampText(goal.title)}（${status}；关键结果 ${doneKrs}/${goal.keyResults.length}）`,
    );
    for (const kr of goal.keyResults) {
      lines.push(`  - [${kr.done ? 'x' : ' '}] [${kr.id}] ${clampText(kr.title)}`);
    }
  }
  return lines.join('\n');
}

function invalid(content: string): ToolResult {
  return { ok: false, content, errorCode: 'INVALID_INPUT' };
}

function failure(error: unknown, prefix: string): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  return {
    ok: false,
    content: `${prefix}：${message}`,
    errorCode: code === 'NOT_FOUND' ? code : 'INVALID_INPUT',
  };
}

export function buildOkrTools(input: {
  identity: RunIdentity;
  okr: OkrToolFacade;
  /** 62.11 C13：当前运行主体（runs.principal_id）；缺省 / null = 单用户现状（无归属）。 */
  principalId?: string | null | undefined;
}): ToolDefinition[] {
  const { identity, okr } = input;
  const owner = input.principalId ?? null;

  const okrList: ToolDefinition<{ scope?: string }> = {
    name: 'okr_list',
    description:
      '查看当前 Bot 的 OKR（目标 + 关键结果，右栏「任务」tab 顶部）：每个目标有 id、状态与关键结果（含 id 与完成状态）。更新 / 勾选 / 删除前先用它拿 id。',
    parameters: Type.Object({
      scope: Type.Optional(
        Type.String({
          description: 'all（默认，全部）/ active（只看未完成目标）/ done（只看已完成目标）',
        }),
      ),
    }),
    execute: async (params) => {
      let scope: 'all' | 'active' | 'done' = 'all';
      if (params.scope !== undefined && params.scope !== '') {
        if (!(SCOPES as readonly string[]).includes(params.scope)) {
          return invalid('scope 只能是 all / active / done');
        }
        scope = params.scope as 'all' | 'active' | 'done';
      }
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能查看 OKR');
      try {
        const { goals, doneCount } = await okr.list({
          botId,
          scope,
          ...(owner !== null ? { ownerPrincipalId: owner } : {}),
        });
        if (goals.length === 0) {
          return {
            ok: true,
            content: '当前没有符合条件的目标（OKR 为空）。',
          };
        }
        const active = goals.filter((goal) => goal.status === 'active').length;
        return {
          ok: true,
          content: [
            `共 ${goals.length} 个目标（进行中 ${active}，已完成目标总数 ${doneCount}）：`,
            untrustedBlock(goalLines(goals)),
          ].join('\n'),
        };
      } catch (error) {
        return failure(error, '查询 OKR 失败');
      }
    },
  };

  const okrCreate: ToolDefinition<{ title: string; key_results?: string[] }> = {
    name: 'okr_create',
    description:
      '创建一个 OKR 目标（可同时给出若干关键结果）。规划多阶段任务时先创建 OKR，用关键结果跟踪各阶段进度；一次性的小任务不要创建 OKR。',
    parameters: Type.Object({
      title: Type.String({ description: `目标标题（最多 ${OKR_GOAL_TITLE_MAX_CHARS} 字）` }),
      key_results: Type.Optional(
        Type.Array(Type.String(), {
          description: `关键结果标题列表（每个最多 ${OKR_KEY_RESULT_TITLE_MAX_CHARS} 字，最多 ${OKR_KEY_RESULTS_MAX} 个）`,
        }),
      ),
    }),
    execute: async (params) => {
      if (typeof params.title !== 'string' || params.title.trim() === '') {
        return invalid('title 不能为空');
      }
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能创建 OKR');
      if (params.key_results !== undefined && !Array.isArray(params.key_results)) {
        return invalid('key_results 只能是字符串数组');
      }
      const keyResults = params.key_results ?? [];
      if (keyResults.length > OKR_KEY_RESULTS_MAX) {
        return invalid(`一个目标最多 ${OKR_KEY_RESULTS_MAX} 个关键结果`);
      }
      if (keyResults.some((kr) => typeof kr !== 'string' || kr.trim() === '')) {
        return invalid('key_results 里的每一项都必须是非空字符串');
      }
      try {
        const goal = await okr.create({
          botId,
          title: params.title,
          keyResults,
          ...(identity.conversationId !== null ? { conversationId: identity.conversationId } : {}),
          ...(owner !== null ? { ownerPrincipalId: owner } : {}),
        });
        return {
          ok: true,
          content: `已创建目标（id：${goal.id}）${goal.keyResults.length > 0 ? `，包含 ${goal.keyResults.length} 个关键结果` : '（还没有关键结果，可用 okr_add_key_result 添加）'}。完成关键结果后用 okr_update_key_result 标为已完成。`,
        };
      } catch (error) {
        return failure(error, '创建 OKR 失败');
      }
    },
  };

  const okrUpdate: ToolDefinition<{ goal_id: string; title: string }> = {
    name: 'okr_update',
    description:
      '修改一个 OKR 目标的标题（keyResults 用 okr_add_key_result / okr_update_key_result 维护）。',
    parameters: Type.Object({
      goal_id: Type.String({ description: '目标 id（形如 okr_...，先用 okr_list 查）' }),
      title: Type.String({ description: `新的目标标题（最多 ${OKR_GOAL_TITLE_MAX_CHARS} 字）` }),
    }),
    execute: async (params) => {
      if (typeof params.goal_id !== 'string' || params.goal_id.trim() === '') {
        return invalid('goal_id 不能为空');
      }
      if (typeof params.title !== 'string' || params.title.trim() === '') {
        return invalid('title 不能为空');
      }
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能修改 OKR');
      try {
        const goal = await okr.update(params.goal_id, { title: params.title }, owner, botId);
        return { ok: true, content: `已更新目标（id：${goal.id}）的标题。` };
      } catch (error) {
        return failure(error, '修改 OKR 失败');
      }
    },
  };

  const okrDelete: ToolDefinition<{ goal_id: string }> = {
    name: 'okr_delete',
    description: '删除一个 OKR 目标及其全部关键结果（不可恢复）。只在目标确实作废时用。',
    parameters: Type.Object({
      goal_id: Type.String({ description: '目标 id（形如 okr_...）' }),
    }),
    execute: async (params) => {
      if (typeof params.goal_id !== 'string' || params.goal_id.trim() === '') {
        return invalid('goal_id 不能为空');
      }
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能删除 OKR');
      try {
        const goal = await okr.delete(params.goal_id, owner, botId);
        return { ok: true, content: `已删除目标（id：${goal.id}）。` };
      } catch (error) {
        return failure(error, '删除 OKR 失败');
      }
    },
  };

  const okrAddKeyResult: ToolDefinition<{ goal_id: string; title: string }> = {
    name: 'okr_add_key_result',
    description: '给一个 OKR 目标添加一个关键结果（初始为未完成；若目标原本已完成会回到进行中）。',
    parameters: Type.Object({
      goal_id: Type.String({ description: '目标 id（形如 okr_...）' }),
      title: Type.String({
        description: `关键结果标题（最多 ${OKR_KEY_RESULT_TITLE_MAX_CHARS} 字）`,
      }),
    }),
    execute: async (params) => {
      if (typeof params.goal_id !== 'string' || params.goal_id.trim() === '') {
        return invalid('goal_id 不能为空');
      }
      if (typeof params.title !== 'string' || params.title.trim() === '') {
        return invalid('title 不能为空');
      }
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能添加关键结果');
      try {
        const goal = await okr.addKeyResult(params.goal_id, params.title, owner, botId);
        const added = goal.keyResults.at(-1);
        return {
          ok: true,
          content: `已添加关键结果${added !== undefined ? `（id：${added.id}）` : ''}到目标 ${goal.id}（${goal.status === 'completed' ? '已完成' : '进行中'}）。`,
        };
      } catch (error) {
        return failure(error, '添加关键结果失败');
      }
    },
  };

  const okrUpdateKeyResult: ToolDefinition<{
    key_result_id: string;
    title?: string;
    done?: boolean;
  }> = {
    name: 'okr_update_key_result',
    description:
      '修改一个关键结果的标题，或把它标为已完成（done: true）/ 重新打开（done: false）。完成一项关键结果后立刻调用它把状态更新为已完成——全部关键结果完成后，目标会自动转为已完成。',
    parameters: Type.Object({
      key_result_id: Type.String({ description: '关键结果 id（形如 okrk_...，先用 okr_list 查）' }),
      title: Type.Optional(
        Type.String({
          description: `新的关键结果标题（最多 ${OKR_KEY_RESULT_TITLE_MAX_CHARS} 字）`,
        }),
      ),
      done: Type.Optional(Type.Boolean({ description: 'true = 已完成，false = 重新打开' })),
    }),
    execute: async (params) => {
      if (typeof params.key_result_id !== 'string' || params.key_result_id.trim() === '') {
        return invalid('key_result_id 不能为空');
      }
      if (params.title === undefined && params.done === undefined) {
        return invalid('没有要修改的内容：至少给出 title 或 done');
      }
      if (params.done !== undefined && typeof params.done !== 'boolean') {
        return invalid('done 只能是 true 或 false');
      }
      if (
        params.title !== undefined &&
        (typeof params.title !== 'string' || params.title.trim() === '')
      ) {
        return invalid('title 不能为空');
      }
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能修改关键结果');
      try {
        const goal = await okr.updateKeyResult(
          params.key_result_id,
          {
            ...(params.title !== undefined ? { title: params.title } : {}),
            ...(params.done !== undefined ? { done: params.done } : {}),
          },
          owner,
          botId,
        );
        return {
          ok: true,
          content: `已更新关键结果（目标 ${goal.id} 当前状态：${goal.status === 'completed' ? '已完成' : '进行中'}，完成 ${goal.keyResults.filter((kr) => kr.done).length}/${goal.keyResults.length}）。`,
        };
      } catch (error) {
        return failure(error, '更新关键结果失败');
      }
    },
  };

  const okrDeleteKeyResult: ToolDefinition<{ key_result_id: string }> = {
    name: 'okr_delete_key_result',
    description: '删除一个关键结果（不可恢复）。只删关键结果本身，目标保留。',
    parameters: Type.Object({
      key_result_id: Type.String({ description: '关键结果 id（形如 okrk_...）' }),
    }),
    execute: async (params) => {
      if (typeof params.key_result_id !== 'string' || params.key_result_id.trim() === '') {
        return invalid('key_result_id 不能为空');
      }
      const botId = identity.botId;
      if (botId === null) return invalid('当前运行没有所属 Bot，不能删除关键结果');
      try {
        const goal = await okr.deleteKeyResult(params.key_result_id, owner, botId);
        return {
          ok: true,
          content: `已删除关键结果（目标 ${goal.id} 当前状态：${goal.status === 'completed' ? '已完成' : '进行中'}）。`,
        };
      } catch (error) {
        return failure(error, '删除关键结果失败');
      }
    },
  };

  return [
    okrList,
    okrCreate,
    okrUpdate,
    okrDelete,
    okrAddKeyResult,
    okrUpdateKeyResult,
    okrDeleteKeyResult,
  ];
}
