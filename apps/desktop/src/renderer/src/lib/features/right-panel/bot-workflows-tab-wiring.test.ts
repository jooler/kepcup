import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 右栏「产物 → 工作流」模板接线守卫（2027-01-01 审查 S7）——只守行为测试覆盖不到的模板 /
 * 样式接线：返回入口走草稿守卫、编辑区 textarea 在保存中禁用、离开确认与覆盖确认弹框、
 * 另存为的含脚本拦截、运行历史「加载更多」错误行、当前版本禁用回滚、版本上限提示。
 * 行为（保存 / 冲突 / 草稿守卫 / 分页 / 回滚）见 `bot-workflows-tab.svelte.test.ts`。
 */
const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('BotWorkflowsTab 模板接线', () => {
  const source = read('./BotWorkflowsTab.svelte');

  it('返回列表走草稿守卫 requestBack，不直接 backToList', () => {
    expect(source).toContain('onBack={() => tab.requestBack()}');
    expect(source).toContain('onJump: () => tab.requestBack()');
    expect(source).not.toContain('tab.backToList()');
  });

  it('编辑区：textarea 在保存中禁用，保存 / 取消 / 另存为按钮接控制器', () => {
    expect(source).toContain('data-testid="workflow-detail-editor"');
    const textarea =
      /<textarea[\s\S]*?data-testid="workflow-edit-draft"[\s\S]*?<\/textarea>/.exec(source)?.[0] ??
      '';
    expect(textarea).toContain('disabled={tab.saving}');
    expect(textarea).toContain('oninput={(event) => tab.setDraft(event.currentTarget.value)}');
    expect(source).toContain('onclick={() => tab.cancelEdit()}');
    expect(source).toContain('onclick={() => tab.openSaveAs()}');
    expect(source).toContain('onclick={() => void tab.saveEdit()}');
    expect(source).toContain('disabled={tab.saving || !tab.dirty}');
  });

  it('离开确认弹框与覆盖确认弹框都绑定控制器状态与动作', () => {
    expect(source).toContain('() => tab.pendingDiscard !== null');
    expect(source).toContain('data-testid="workflow-discard-dialog"');
    expect(source).toContain('onclick={() => tab.cancelDiscard()}');
    expect(source).toContain('onclick={() => tab.confirmDiscard()}');
    expect(source).toContain("t('workflowsTab.discardTitle')");
    expect(source).toContain('() => tab.saveConflict');
    expect(source).toContain('data-testid="workflow-save-conflict-dialog"');
    expect(source).toContain('onclick={() => tab.cancelOverwriteSave()}');
    expect(source).toContain('onclick={() => void tab.confirmOverwriteSave()}');
    expect(source).toContain("t('workflowsTab.saveConflictTitle')");
  });

  it('另存为对话框：含 scripts 时显示阻止说明并禁用确认', () => {
    expect(source).toContain('tab.saveAsScriptsBlocked');
    expect(source).toContain('data-testid="workflow-save-as-scripts-blocked"');
    expect(source).toContain('disabled={tab.saving || tab.saveAsScriptsBlocked}');
    expect(source).toContain("t('workflowsTab.saveAsScriptsBlocked')");
  });

  it('运行历史：加载更多失败时在列表下方显示错误行', () => {
    expect(source).toContain('{#if tab.runsError !== null && tab.runs.length > 0}');
    expect(source).toContain('data-testid="workflow-runs-more-error"');
  });

  it('版本区：当前版本禁用回滚按钮；到达上限时提示只显示最近 100 个版本', () => {
    expect(source).toContain(
      'disabled={tab.restoring || tab.saving || tab.running || version.current}',
    );
    expect(source).toContain('import { BotWorkflowsTabController, WORKFLOW_VERSIONS_LIMIT }');
    expect(source).toContain('tab.versions.length >= WORKFLOW_VERSIONS_LIMIT');
    expect(source).toContain("t('workflowsTab.versionsLimitHint'");
  });

  it('控制器：版本列表带 limit、回滚校验当前版本并复查 saving / running', () => {
    const controller = read('./bot-workflows-tab.svelte.ts');
    expect(controller).toContain('export const WORKFLOW_VERSIONS_LIMIT = 100;');
    expect(controller).toContain('limit: WORKFLOW_VERSIONS_LIMIT');
    expect(controller).toContain('if (version.current) return;');
    expect(controller).toContain("'workflows.restoreVersion'");
  });
});
