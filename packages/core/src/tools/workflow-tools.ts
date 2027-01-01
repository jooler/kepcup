import { Type } from 'typebox';
import {
  WORKFLOW_MD_MAX_BYTES,
  WORKFLOW_RUN_SUMMARY_MAX_CHARS,
  type WorkflowInputValue,
  type WorkflowsGetOutput,
  type WorkflowsListItem,
} from '@kepcup/shared';
import type { RunIdentity, ToolDefinition, ToolResult } from '../agent/types.js';
import { untrustedBlock } from '../infra/data-boundary.js';

/**
 * Bot 工作流工具（D74，docs/design/74-bot-workflows.md §3.3.1）：
 * - 只读 `workflow_list` / `workflow_get`：对话轮 + 任务轮；
 * - 写 / 跑 `workflow_save` / `workflow_delete` / `workflow_run`：仅任务轮。
 *
 * 工作流定义是 Bot 员工文件夹下的文件（`workflows/{slug}/workflow.md` + `scripts/`），
 * 权限完全沿用现有工具路径：`workflow_run` 的脚本走沙箱 / 审批，tool 步骤走原工具，
 * 工作流本身不拥有任何权限。
 */

export const WORKFLOW_LIST_TOOL = 'workflow_list';
export const WORKFLOW_GET_TOOL = 'workflow_get';
export const WORKFLOW_SAVE_TOOL = 'workflow_save';
export const WORKFLOW_DELETE_TOOL = 'workflow_delete';
export const WORKFLOW_RUN_TOOL = 'workflow_run';

export interface WorkflowToolFacade {
  list(input: { botId: string }): Promise<WorkflowsListItem[]>;
  get(input: { botId: string; workflowId: string }): Promise<WorkflowsGetOutput>;
  save(input: {
    botId: string;
    workflowId: string;
    content: string;
  }): Promise<{ ok: boolean; workflowId: string; valid: boolean; error?: string }>;
  delete(input: { botId: string; workflowId: string }): Promise<boolean>;
  /** 同步嵌套执行（任务内调用）：创建子 run、执行步骤，返回摘要 / 失败原因。 */
  run(input: {
    identity: RunIdentity;
    workflowId: string;
    inputs?: Record<string, WorkflowInputValue>;
    signal: AbortSignal;
    progress: (text: string) => void;
  }): Promise<ToolResult>;
}

const workflowInputsParam = Type.Optional(
  Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]), {
    description: '工作流输入参数（按 workflow_get 声明的 inputs 填；未声明的参数会被拒绝）',
  }),
);

function requireBotId(identity: RunIdentity): string | null {
  return identity.botId;
}

export function buildWorkflowTools(input: {
  identity: RunIdentity;
  workflows: WorkflowToolFacade;
  /** 只在任务轮注册写 / 跑工具；对话轮只给只读两件套。 */
  includeWrites: boolean;
}): ToolDefinition[] {
  const { identity, workflows, includeWrites } = input;

  const listTool: ToolDefinition = {
    name: WORKFLOW_LIST_TOOL,
    description:
      '列出你的工作流（固定处理流程的声明式定义，存在你员工文件夹的 workflows/ 下）：id、名称、描述、输入参数、步骤数、是否有效。只读。',
    parameters: Type.Object({}),
    execute: async () => {
      const botId = requireBotId(identity);
      if (botId === null) {
        return {
          ok: false,
          content: '当前没有员工身份，不能列出工作流',
          errorCode: 'INVALID_INPUT',
        };
      }
      const items = await workflows.list({ botId });
      if (items.length === 0) {
        return {
          ok: true,
          content:
            '还没有工作流。可以用 workflow_save 写入 workflow.md（YAML frontmatter 声明 inputs/steps + Markdown 说明），脚本放 workflows/<id>/scripts/ 下。',
        };
      }
      const lines = items.map((item) => {
        const status = item.valid ? '' : `（无效：${item.error ?? '解析失败'}）`;
        const inputs = item.inputs
          .map((param) => `${param.name}${param.required ? '*' : ''}:${param.type}`)
          .join(', ');
        return `- ${item.workflowId}${status} — ${item.name}${item.description ? `：${item.description}` : ''}［${item.stepCount} 步${inputs ? `；参数 ${inputs}` : ''}］`;
      });
      return { ok: true, content: `你的工作流（${items.length} 个）：\n${lines.join('\n')}` };
    },
  };

  const getTool: ToolDefinition<{ workflow_id?: string }> = {
    name: WORKFLOW_GET_TOOL,
    description:
      '读取一个工作流的 workflow.md 原文（YAML frontmatter + 说明正文）与解析后的输入参数、步骤摘要。只读。',
    parameters: Type.Object({
      workflow_id: Type.String({ description: '工作流 id（workflow_list 里的 id）' }),
    }),
    execute: async (params) => {
      const botId = requireBotId(identity);
      if (botId === null) {
        return {
          ok: false,
          content: '当前没有员工身份，不能读取工作流',
          errorCode: 'INVALID_INPUT',
        };
      }
      const workflowId = (params.workflow_id ?? '').trim();
      if (workflowId === '') {
        return { ok: false, content: '需要提供 workflow_id', errorCode: 'INVALID_INPUT' };
      }
      try {
        const detail = await workflows.get({ botId, workflowId });
        const parts: string[] = [
          `工作流 \`${detail.workflowId}\`（${detail.name}）${detail.valid ? '' : `无效：${detail.error ?? '解析失败'}`}`,
        ];
        if (detail.description.length > 0) parts.push(`描述：${detail.description}`);
        if (detail.inputs.length > 0) {
          parts.push(
            `输入参数：\n${detail.inputs
              .map(
                (param) =>
                  `- ${param.name}（${param.type}${param.required ? '，必填' : ''}${param.default !== undefined ? `，默认 ${JSON.stringify(param.default)}` : ''}）${param.description ? `：${param.description}` : ''}`,
              )
              .join('\n')}`,
          );
        }
        if (detail.steps.length > 0) {
          parts.push(
            `步骤（${detail.steps.length}）：\n${detail.steps
              .map(
                (step, index) =>
                  `${index + 1}. ${step.id}（${step.type}）${step.name}：${step.summary}`,
              )
              .join('\n')}`,
          );
        }
        if (detail.scripts.length > 0) {
          parts.push(`scripts/ 文件：${detail.scripts.join('、')}`);
        }
        parts.push(
          `原文（≤${Math.floor(WORKFLOW_MD_MAX_BYTES / 1024)}KiB）：\n${untrustedBlock(detail.content)}`,
        );
        return { ok: true, content: parts.join('\n') };
      } catch (error) {
        return {
          ok: false,
          content: error instanceof Error ? error.message : String(error),
          errorCode: 'NOT_FOUND',
        };
      }
    },
  };

  const tools: ToolDefinition[] = [listTool, getTool];
  if (!includeWrites) return tools;

  const saveTool: ToolDefinition<{ workflow_id?: string; content?: string }> = {
    name: WORKFLOW_SAVE_TOOL,
    description:
      '新建或更新一个工作流的 workflow.md（完整文件正文：`---` 开头结束的 YAML frontmatter 声明 inputs / timeout_ms / steps，后面是给人看的 Markdown 说明）。工作流 id 必须是小写字母、数字与连字符。校验失败不会写入（旧文件保留），返回原因。脚本文件用 write 工具放到 workflows/<id>/scripts/。',
    parameters: Type.Object({
      workflow_id: Type.String({ description: '工作流 id（= workflows/ 下的目录名）' }),
      content: Type.String({
        description: 'workflow.md 的完整文本（YAML frontmatter + Markdown 说明）',
      }),
    }),
    execute: async (params) => {
      const botId = requireBotId(identity);
      if (botId === null) {
        return {
          ok: false,
          content: '当前没有员工身份，不能保存工作流',
          errorCode: 'INVALID_INPUT',
        };
      }
      const workflowId = (params.workflow_id ?? '').trim();
      const content = params.content ?? '';
      if (workflowId === '') {
        return { ok: false, content: '需要提供 workflow_id', errorCode: 'INVALID_INPUT' };
      }
      const result = await workflows.save({ botId, workflowId, content });
      if (!result.ok) {
        return {
          ok: false,
          content: `工作流保存失败（未写入）：${result.error ?? '校验未通过'}`,
          errorCode: 'INVALID_INPUT',
        };
      }
      return { ok: true, content: `已保存工作流 \`${result.workflowId}\`（校验通过）。` };
    },
  };

  const deleteTool: ToolDefinition<{ workflow_id?: string }> = {
    name: WORKFLOW_DELETE_TOOL,
    description: '删除一个工作流（会删除它的 workflow.md 与 scripts/ 目录，不可恢复）。',
    parameters: Type.Object({
      workflow_id: Type.String({ description: '工作流 id' }),
    }),
    execute: async (params) => {
      const botId = requireBotId(identity);
      if (botId === null) {
        return {
          ok: false,
          content: '当前没有员工身份，不能删除工作流',
          errorCode: 'INVALID_INPUT',
        };
      }
      const workflowId = (params.workflow_id ?? '').trim();
      if (workflowId === '') {
        return { ok: false, content: '需要提供 workflow_id', errorCode: 'INVALID_INPUT' };
      }
      try {
        const removed = await workflows.delete({ botId, workflowId });
        return removed
          ? { ok: true, content: `已删除工作流 \`${workflowId}\`。` }
          : { ok: false, content: `找不到工作流 \`${workflowId}\``, errorCode: 'NOT_FOUND' };
      } catch (error) {
        return {
          ok: false,
          content: error instanceof Error ? error.message : String(error),
          errorCode: 'INVALID_INPUT',
        };
      }
    },
  };

  const runTool: ToolDefinition<{
    workflow_id?: string;
    inputs?: Record<string, WorkflowInputValue>;
  }> = {
    name: WORKFLOW_RUN_TOOL,
    description:
      '运行一个工作流并同步等待结果：按 workflow.md 的 steps 顺序执行脚本 / LLM / 工具步骤，失败即停（fail-fast）。脚本走沙箱与审批（与 bash 同路径），工具步骤走原工具。返回最后一步的输出摘要（≤4000 字）或失败步骤与原因。运行期间会阻塞到结束；要后台运行请让用户从右栏手动运行。',
    parameters: Type.Object({
      workflow_id: Type.String({ description: '工作流 id' }),
      inputs: workflowInputsParam,
    }),
    execute: async (params, ctx) => {
      const workflowId = (params.workflow_id ?? '').trim();
      if (workflowId === '') {
        return { ok: false, content: '需要提供 workflow_id', errorCode: 'INVALID_INPUT' };
      }
      return await workflows.run({
        identity,
        workflowId,
        ...(params.inputs !== undefined ? { inputs: params.inputs } : {}),
        signal: ctx.signal,
        progress: (text) => ctx.progress(text),
      });
    },
  };

  return [...tools, saveTool, deleteTool, runTool];
}

/** 汇总一次运行失败 / 成功给模型的文本（≤4000 字）。 */
export function formatWorkflowRunResult(result: {
  ok: boolean;
  summary: string;
  error?: string;
  failedStepId?: string;
  runId: string;
  status: string;
}): ToolResult {
  if (result.ok) {
    const summary =
      result.summary.length <= WORKFLOW_RUN_SUMMARY_MAX_CHARS
        ? result.summary
        : `${result.summary.slice(0, WORKFLOW_RUN_SUMMARY_MAX_CHARS)}\n…（已截断）`;
    return {
      ok: true,
      content: `工作流运行完成（runId: ${result.runId}）：\n${untrustedBlock(summary)}`,
    };
  }
  if (result.status === 'cancelled') {
    return {
      ok: false,
      content: `工作流运行已取消：${untrustedBlock(result.error ?? result.summary)}`,
    };
  }
  // 失败原因可能带脚本 stderr / 工具输出 / 模型返回文本——按不可信内容包裹。
  return {
    ok: false,
    content: `工作流运行失败${result.failedStepId !== undefined ? `（步骤 ${result.failedStepId}）` : ''}：${untrustedBlock(result.error ?? result.summary)}`,
    errorCode: 'WORKFLOW_FAILED',
  };
}
