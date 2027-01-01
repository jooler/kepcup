import type { WorkflowInputValue } from '@kepcup/shared';

/**
 * 工作流任务（RPC `workflows.run` 建的任务）的 brief 标记：把 workflowId 与输入
 * 持久化在任务简报里，orchestrator 在 `#executeRun` 读 `exec.brief.instruction`
 * 即知这是工作流任务（重启恢复后仍能识别，不依赖进程内状态）。
 */
export const WORKFLOW_TASK_MARKER_PREFIX = '<!--kepcup-workflow-run:';
export const WORKFLOW_TASK_MARKER_SUFFIX = '-->';

export interface WorkflowTaskSpec {
  workflowId: string;
  inputs: Record<string, WorkflowInputValue>;
  /**
   * RPC `workflows.run` 预建的 `loop_type='workflow'` 子 run id：执行时按 id 复用这一行
   * （不靠 `parent_run_id` 反查——`setParent` 与任务启动并发，存在竞态）。
   */
  runId?: string;
}

export function buildWorkflowTaskInstruction(spec: WorkflowTaskSpec, workflowName: string): string {
  const json = JSON.stringify({
    workflowId: spec.workflowId,
    inputs: spec.inputs,
    ...(spec.runId !== undefined ? { runId: spec.runId } : {}),
  });
  return `${WORKFLOW_TASK_MARKER_PREFIX}${json}${WORKFLOW_TASK_MARKER_SUFFIX}\n运行工作流「${workflowName}」（${spec.workflowId}）。`;
}

/** 从任务 instruction 解析工作流规格；不是工作流任务或标记损坏返回 null。 */
export function parseWorkflowTaskInstruction(instruction: string): WorkflowTaskSpec | null {
  const firstLine = instruction.split('\n', 1)[0] ?? '';
  if (!firstLine.startsWith(WORKFLOW_TASK_MARKER_PREFIX)) return null;
  if (!firstLine.endsWith(WORKFLOW_TASK_MARKER_SUFFIX)) return null;
  const json = firstLine.slice(
    WORKFLOW_TASK_MARKER_PREFIX.length,
    firstLine.length - WORKFLOW_TASK_MARKER_SUFFIX.length,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const workflowId = record['workflowId'];
  if (typeof workflowId !== 'string' || workflowId.length === 0) return null;
  const rawInputs = record['inputs'];
  const inputs: Record<string, WorkflowInputValue> = {};
  if (rawInputs !== null && typeof rawInputs === 'object' && !Array.isArray(rawInputs)) {
    for (const [key, value] of Object.entries(rawInputs as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        inputs[key] = value;
      }
    }
  }
  const runId = record['runId'];
  return {
    workflowId,
    inputs,
    ...(typeof runId === 'string' && runId.length > 0 ? { runId } : {}),
  };
}
