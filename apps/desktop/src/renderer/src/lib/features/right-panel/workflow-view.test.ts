import { describe, expect, it } from 'vitest';
import { canRunWorkflow, workflowRunStatusKey, workflowStepTypeKey } from './workflow-view';

/** 工作流详情 / 列表的展示映射（D74）：步骤类型、最近运行状态与能否运行。 */
describe('workflowStepTypeKey', () => {
  it('三种 P0 步骤类型映射到各自文案键', () => {
    expect(workflowStepTypeKey('script')).toBe('workflowsTab.stepType.script');
    expect(workflowStepTypeKey('llm')).toBe('workflowsTab.stepType.llm');
    expect(workflowStepTypeKey('tool')).toBe('workflowsTab.stepType.tool');
  });

  it('未知类型回落通用文案键（兼容未来新增类型）', () => {
    expect(workflowStepTypeKey('http')).toBe('workflowsTab.stepType.tool');
  });
});

describe('workflowRunStatusKey', () => {
  it('已知状态映射文案键，未知状态返回 null（调用方原样显示）', () => {
    expect(workflowRunStatusKey('completed')).toBe('workflowsTab.runStatus.completed');
    expect(workflowRunStatusKey('failed')).toBe('workflowsTab.runStatus.failed');
    expect(workflowRunStatusKey('running')).toBe('workflowsTab.runStatus.running');
    expect(workflowRunStatusKey('cancelled')).toBe('workflowsTab.runStatus.cancelled');
    expect(workflowRunStatusKey('queued')).toBeNull();
  });
});

describe('canRunWorkflow', () => {
  it('无效定义不允许运行，有效定义允许', () => {
    expect(canRunWorkflow({ valid: true })).toBe(true);
    expect(canRunWorkflow({ valid: false })).toBe(false);
  });
});
