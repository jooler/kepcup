import type { z } from 'zod';
import {
  AppError,
  workflowsDeleteInputSchema,
  workflowsDeleteOutputSchema,
  workflowsGetInputSchema,
  workflowsGetOutputSchema,
  workflowsListInputSchema,
  workflowsListOutputSchema,
  workflowsRunInputSchema,
  workflowsRunOutputSchema,
} from '@kepcup/shared';
import type { CoreServices } from '../start.js';
import type { RpcMethodSpec } from './server.js';

function method<I extends z.ZodType, O extends z.ZodType>(
  input: I,
  output: O,
  handle: (value: z.infer<I>) => Promise<z.infer<O>>,
): RpcMethodSpec {
  return { input, output, handle: handle as (value: unknown) => Promise<unknown> };
}

/**
 * Bot 工作流管理入口（D74，docs/design/74-bot-workflows.md §3.5.3）：右栏「产物 →
 * 工作流」的列表 / 详情 / 运行 / 删除。`workflows.run` 走任务体系建任务（任务卡、
 * 可取消、占任务并发、进任务列表），返回 `{ taskId, runId }`。
 */
export function bindWorkflowsMethods(services: CoreServices): {
  app: Record<string, RpcMethodSpec>;
} {
  const wf = () => {
    if (services.workflows === null) throw new AppError('NOT_IMPLEMENTED', '工作流模块未就绪');
    return services.workflows;
  };
  return {
    app: {
      'workflows.list': method(
        workflowsListInputSchema,
        workflowsListOutputSchema,
        async (input) => ({ workflows: await wf().list(input.botId) }),
      ),
      'workflows.get': method(
        workflowsGetInputSchema,
        workflowsGetOutputSchema,
        async (input) => await wf().get(input.botId, input.workflowId),
      ),
      'workflows.run': method(workflowsRunInputSchema, workflowsRunOutputSchema, async (input) => {
        if (services.orchestrator === null) {
          throw new AppError('NOT_IMPLEMENTED', '对话与任务模块未就绪');
        }
        return await services.orchestrator.startWorkflowTask({
          botId: input.botId,
          conversationId: input.conversationId,
          workflowId: input.workflowId,
          ...(input.inputs !== undefined ? { inputs: input.inputs } : {}),
        });
      }),
      'workflows.delete': method(
        workflowsDeleteInputSchema,
        workflowsDeleteOutputSchema,
        async (input) => ({ ok: await wf().delete(input.botId, input.workflowId) }),
      ),
    },
  };
}
