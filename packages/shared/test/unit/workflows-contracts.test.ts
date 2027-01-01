import { describe, expect, it } from 'vitest';
import {
  APP_METHODS,
  WORKFLOWS_PER_BOT_MAX,
  WORKFLOW_STEPS_MAX,
  WORKFLOW_STEP_TOOL_WHITELIST,
  WORKFLOW_TIMEOUT_DEFAULT_MS,
  WORKFLOW_TIMEOUT_MAX_MS,
  isValidWorkflowId,
  loopTypeSchema,
  rpcMethodSchemas,
  workflowsDeleteInputSchema,
  workflowsGetInputSchema,
  workflowsListInputSchema,
  workflowsRunInputSchema,
} from '../../src/index.js';

describe('D74 工作流契约', () => {
  it('四个 RPC 方法进入 APP_METHODS 并注册 schema', () => {
    for (const name of ['workflows.list', 'workflows.get', 'workflows.run', 'workflows.delete']) {
      expect(APP_METHODS).toContain(name);
      expect(rpcMethodSchemas[name]).toBeDefined();
    }
    expect(workflowsListInputSchema.safeParse({ botId: 'b' }).success).toBe(true);
    expect(workflowsListInputSchema.safeParse({ botId: '' }).success).toBe(false);
    expect(workflowsGetInputSchema.safeParse({ botId: 'b', workflowId: 'w' }).success).toBe(true);
    expect(
      workflowsRunInputSchema.safeParse({
        botId: 'b',
        conversationId: 'c',
        workflowId: 'w',
        inputs: { a: 'x', b: 1, c: true },
      }).success,
    ).toBe(true);
    expect(
      workflowsRunInputSchema.safeParse({
        botId: 'b',
        conversationId: 'c',
        workflowId: 'w',
        inputs: { a: { nested: 1 } },
      }).success,
    ).toBe(false);
    expect(workflowsDeleteInputSchema.safeParse({ botId: 'b', workflowId: 'w' }).success).toBe(
      true,
    );
  });

  it('loopType 含 workflow；常量符合设计稿', () => {
    expect(loopTypeSchema.safeParse('workflow').success).toBe(true);
    expect(WORKFLOWS_PER_BOT_MAX).toBe(50);
    expect(WORKFLOW_STEPS_MAX).toBe(20);
    expect(WORKFLOW_TIMEOUT_DEFAULT_MS).toBe(600_000);
    expect(WORKFLOW_TIMEOUT_MAX_MS).toBe(3_600_000);
  });

  it('工作流 id 规则：小写字母数字连字符、以字母数字开头、≤64 字符', () => {
    expect(isValidWorkflowId('weekly-report')).toBe(true);
    expect(isValidWorkflowId('a')).toBe(true);
    expect(isValidWorkflowId('Bad')).toBe(false);
    expect(isValidWorkflowId('-bad')).toBe(false);
    expect(isValidWorkflowId('bad_name')).toBe(false);
    expect(isValidWorkflowId('a'.repeat(65))).toBe(false);
    expect(isValidWorkflowId('a'.repeat(64))).toBe(true);
    expect(isValidWorkflowId('')).toBe(false);
  });

  it('tool 步骤白名单符合 §3.1.2（排除递归 / 交互 / 派生任务 / 组件制作）', () => {
    for (const allowed of [
      'read',
      'ls',
      'find',
      'grep',
      'write',
      'edit',
      'bash',
      'web_search',
      'web_fetch',
      'present',
      'send_message',
      'remember',
      'recall_memory',
      'wiki_search',
      'wiki_read',
    ]) {
      expect(WORKFLOW_STEP_TOOL_WHITELIST as readonly string[]).toContain(allowed);
    }
    for (const denied of [
      'workflow_run',
      'ask_user',
      'start_task',
      'delegate_to_bot',
      'relay_to_bot',
      'message_bot',
      'widget_craft',
    ]) {
      expect(WORKFLOW_STEP_TOOL_WHITELIST as readonly string[]).not.toContain(denied);
    }
  });
});
