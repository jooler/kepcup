import type { z } from 'zod';
import {
  AppError,
  workflowsDeleteInputSchema,
  workflowsDeleteOutputSchema,
  workflowsDuplicateInputSchema,
  workflowsDuplicateOutputSchema,
  workflowsGetInputSchema,
  workflowsGetOutputSchema,
  workflowsListInputSchema,
  workflowsListOutputSchema,
  workflowsExportInputSchema,
  workflowsExportOutputSchema,
  workflowsImportInputSchema,
  workflowsImportOutputSchema,
  workflowsRestoreVersionInputSchema,
  workflowsRestoreVersionOutputSchema,
  workflowsRunInputSchema,
  workflowsRunOutputSchema,
  workflowsRunsInputSchema,
  workflowsRunsOutputSchema,
  workflowsSaveInputSchema,
  workflowsSaveOutputSchema,
  workflowsVersionGetInputSchema,
  workflowsVersionGetOutputSchema,
  workflowsVersionsInputSchema,
  workflowsVersionsOutputSchema,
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
      // 与 Bot 工具 `workflow_save` 同一实现：校验 / 路径守卫 / 每 Bot 上限 / 版本快照；
      // 校验失败不抛错，返回 `{ ok: false, valid: false, error }`（旧文件保留）。
      'workflows.save': method(
        workflowsSaveInputSchema,
        workflowsSaveOutputSchema,
        async (input) => await wf().save(input.botId, input.workflowId, input.content),
      ),
      // 桌面端「另存为新工作流」：连同 scripts/ 一起复制为新 id（不含 .git / .runs）；
      // 目标已存在（含与源同 id）与源无效 / 新内容无效都抛 AppError（INVALID_INPUT）。
      'workflows.duplicate': method(
        workflowsDuplicateInputSchema,
        workflowsDuplicateOutputSchema,
        async (input) =>
          input.content !== undefined
            ? await wf().duplicate(
                input.botId,
                input.workflowId,
                input.newWorkflowId,
                input.content,
              )
            : await wf().duplicate(input.botId, input.workflowId, input.newWorkflowId),
      ),
      'workflows.runs': method(
        workflowsRunsInputSchema,
        workflowsRunsOutputSchema,
        async (input) =>
          await wf().history(input.botId, input.workflowId, {
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.before !== undefined ? { before: input.before } : {}),
          }),
      ),
      'workflows.versions': method(
        workflowsVersionsInputSchema,
        workflowsVersionsOutputSchema,
        async (input) => ({
          versions: await wf().versions(input.botId, input.workflowId, input.limit ?? 20),
        }),
      ),
      'workflows.versionGet': method(
        workflowsVersionGetInputSchema,
        workflowsVersionGetOutputSchema,
        async (input) => await wf().versionGet(input.botId, input.workflowId, input.commit),
      ),
      'workflows.restoreVersion': method(
        workflowsRestoreVersionInputSchema,
        workflowsRestoreVersionOutputSchema,
        async (input) => await wf().restoreVersion(input.botId, input.workflowId, input.commit),
      ),
      // P2：导出 / 导入 `.kepworkflow` 包（ZIP：manifest.json + workflow.md + scripts/**）。
      'workflows.export': method(
        workflowsExportInputSchema,
        workflowsExportOutputSchema,
        async (input) => await wf().exportPackage(input.botId, input.workflowId, input.path),
      ),
      'workflows.import': method(
        workflowsImportInputSchema,
        workflowsImportOutputSchema,
        async (input) => await wf().importPackage(input.botId, input),
      ),
    },
  };
}
