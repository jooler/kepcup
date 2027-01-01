import type { MessageKey } from '$lib/i18n';

/** 工作流步骤类型文案键（未知类型回落通用文案，兼容未来新增类型）。 */
export function workflowStepTypeKey(type: string): MessageKey {
  if (type === 'script') return 'workflowsTab.stepType.script';
  if (type === 'llm') return 'workflowsTab.stepType.llm';
  if (type === 'tool') return 'workflowsTab.stepType.tool';
  return 'workflowsTab.stepType.tool';
}

/** 最近运行状态文案键；未知状态返回 null（调用方原样显示状态字符串）。 */
export function workflowRunStatusKey(status: string): MessageKey | null {
  if (status === 'completed') return 'workflowsTab.runStatus.completed';
  if (status === 'failed') return 'workflowsTab.runStatus.failed';
  if (status === 'running') return 'workflowsTab.runStatus.running';
  if (status === 'cancelled') return 'workflowsTab.runStatus.cancelled';
  return null;
}

/** 是否允许运行（无效定义禁用运行按钮）。 */
export function canRunWorkflow(workflow: { valid: boolean }): boolean {
  return workflow.valid;
}
