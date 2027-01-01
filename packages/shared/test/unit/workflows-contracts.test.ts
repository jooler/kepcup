import { describe, expect, it } from 'vitest';
import {
  APP_METHODS,
  WORKFLOWS_PER_BOT_MAX,
  WORKFLOW_IMPORT_CONFLICT_REASON,
  WORKFLOW_STEPS_MAX,
  WORKFLOW_STEP_TOOL_WHITELIST,
  WORKFLOW_TIMEOUT_DEFAULT_MS,
  WORKFLOW_TIMEOUT_MAX_MS,
  isValidWorkflowId,
  loopTypeSchema,
  rpcMethodSchemas,
  buildWorkflowActionNote,
  jobTypeSchema,
  parseWorkflowActionNote,
  workflowActionNoteText,
  workflowsDeleteInputSchema,
  workflowsDuplicateInputSchema,
  workflowsDuplicateOutputSchema,
  workflowsExportInputSchema,
  workflowsGetInputSchema,
  workflowsImportInputSchema,
  workflowsListInputSchema,
  workflowsRestoreVersionInputSchema,
  workflowsRunInputSchema,
  workflowsRunsInputSchema,
  workflowsSaveInputSchema,
  workflowsSaveOutputSchema,
  workflowsVersionGetInputSchema,
  workflowsVersionsInputSchema,
} from '../../src/index.js';

describe('D74 工作流契约', () => {
  it('工作流 RPC 方法进入 APP_METHODS 并注册 schema（P0 + P1）', () => {
    for (const name of [
      'workflows.list',
      'workflows.get',
      'workflows.run',
      'workflows.delete',
      'workflows.save',
      'workflows.runs',
      'workflows.versions',
      'workflows.versionGet',
      'workflows.restoreVersion',
    ]) {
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
    expect(WORKFLOW_TIMEOUT_MAX_MS).toBe(14_400_000);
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
      'git_remote',
      'list_tasks',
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

describe('D74 P1 工作流契约', () => {
  it('workflows.save 输入校验与输出形状（与前端 WorkflowSaveOutput 一致）', () => {
    expect(
      workflowsSaveInputSchema.safeParse({ botId: 'b', workflowId: 'w', content: '' }).success,
    ).toBe(true);
    expect(
      workflowsSaveInputSchema.safeParse({ botId: '', workflowId: 'w', content: 'x' }).success,
    ).toBe(false);
    expect(
      workflowsSaveInputSchema.safeParse({ botId: 'b', workflowId: '', content: 'x' }).success,
    ).toBe(false);
    expect(workflowsSaveInputSchema.safeParse({ botId: 'b', workflowId: 'w' }).success).toBe(false);
    expect(
      workflowsSaveOutputSchema.safeParse({ ok: false, workflowId: 'w', valid: false, error: '坏' })
        .success,
    ).toBe(true);
    expect(
      workflowsSaveOutputSchema.safeParse({ ok: true, workflowId: 'w', valid: true }).success,
    ).toBe(true);
  });

  it('运行历史 / 版本 RPC 的输入校验', () => {
    expect(workflowsRunsInputSchema.safeParse({ botId: 'b', workflowId: 'w' }).success).toBe(true);
    expect(
      workflowsRunsInputSchema.safeParse({
        botId: 'b',
        workflowId: 'w',
        limit: 20,
        before: { createdAt: 10, runId: 'run_1' },
      }).success,
    ).toBe(true);
    expect(
      workflowsRunsInputSchema.safeParse({ botId: 'b', workflowId: 'w', limit: 101 }).success,
    ).toBe(false);
    expect(
      workflowsVersionsInputSchema.safeParse({ botId: 'b', workflowId: 'w', limit: 10 }).success,
    ).toBe(true);
    expect(
      workflowsVersionGetInputSchema.safeParse({ botId: 'b', workflowId: 'w', commit: 'abc' })
        .success,
    ).toBe(true);
    expect(
      workflowsRestoreVersionInputSchema.safeParse({ botId: 'b', workflowId: 'w', commit: '' })
        .success,
    ).toBe(false);
  });

  it('JobType 含 workflow_run', () => {
    expect(jobTypeSchema.safeParse('workflow_run').success).toBe(true);
  });

  it('工作流动作 note 标记：构造 / 解析 / 展示文本', () => {
    const note = buildWorkflowActionNote(
      { workflowId: 'weekly-report', inputs: { week: 'W01', n: 1, ok: true } },
      '生成周报',
    );
    expect(note.startsWith('<!--kepcup-run-workflow:')).toBe(true);
    const parsed = parseWorkflowActionNote(note);
    expect(parsed).toEqual({
      spec: { workflowId: 'weekly-report', inputs: { week: 'W01', n: 1, ok: true } },
      text: '生成周报',
    });
    expect(workflowActionNoteText(note)).toBe('生成周报');
    // 普通 note / 损坏标记 / 非法 id 都不识别为动作。
    expect(parseWorkflowActionNote('普通说明')).toBeNull();
    expect(parseWorkflowActionNote('<!--kepcup-run-workflow:{bad}-->')).toBeNull();
    expect(
      parseWorkflowActionNote('<!--kepcup-run-workflow:{"workflowId":"Bad_Id"}-->'),
    ).toBeNull();
    // 只接受首行标记（中间出现的标记不是动作）。
    expect(
      parseWorkflowActionNote('说明\n<!--kepcup-run-workflow:{"workflowId":"w"}-->'),
    ).toBeNull();
    expect(workflowActionNoteText('普通说明')).toBe('普通说明');
  });
});

describe('D74 P2 工作流契约（导出 / 导入）', () => {
  it('workflows.export / workflows.import 进入 APP_METHODS 并注册 schema', () => {
    for (const name of ['workflows.export', 'workflows.import']) {
      expect(APP_METHODS).toContain(name);
      expect(rpcMethodSchemas[name]).toBeDefined();
    }
    expect(
      workflowsExportInputSchema.safeParse({
        botId: 'b',
        workflowId: 'w',
        path: '/tmp/a.kepworkflow',
      }).success,
    ).toBe(true);
    expect(
      workflowsExportInputSchema.safeParse({ botId: 'b', workflowId: 'w', path: '' }).success,
    ).toBe(false);
    expect(
      workflowsImportInputSchema.safeParse({ botId: 'b', path: '/tmp/a.kepworkflow' }).success,
    ).toBe(true);
    expect(
      workflowsImportInputSchema.safeParse({
        botId: 'b',
        path: '/tmp/a.kepworkflow',
        workflowId: 'other',
        overwrite: true,
      }).success,
    ).toBe(true);
    expect(workflowsImportInputSchema.safeParse({ botId: 'b' }).success).toBe(false);
  });

  it('导入冲突的结构化标记常量为 workflow_exists', () => {
    expect(WORKFLOW_IMPORT_CONFLICT_REASON).toBe('workflow_exists');
  });

  it('workflows.duplicate（另存为新工作流）进入 APP_METHODS 并注册 schema；输入输出形状', () => {
    expect(APP_METHODS).toContain('workflows.duplicate');
    expect(rpcMethodSchemas['workflows.duplicate']).toBeDefined();
    expect(
      workflowsDuplicateInputSchema.safeParse({
        botId: 'b',
        workflowId: 'w',
        newWorkflowId: 'w2',
      }).success,
    ).toBe(true);
    expect(
      workflowsDuplicateInputSchema.safeParse({
        botId: 'b',
        workflowId: 'w',
        newWorkflowId: 'w2',
        content: '---\nsteps: []\n---\n',
      }).success,
    ).toBe(true);
    expect(
      workflowsDuplicateInputSchema.safeParse({ botId: 'b', workflowId: 'w', newWorkflowId: '' })
        .success,
    ).toBe(false);
    expect(workflowsDuplicateInputSchema.safeParse({ botId: 'b', workflowId: 'w' }).success).toBe(
      false,
    );
    expect(
      workflowsDuplicateOutputSchema.safeParse({
        workflowId: 'w2',
        name: '周报',
        scripts: ['scripts/collect.mjs'],
      }).success,
    ).toBe(true);
    expect(
      workflowsDuplicateOutputSchema.safeParse({ workflowId: 'w2', name: '周报' }).success,
    ).toBe(false);
  });
});
