import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 右栏「产物 → 工作流」模板接线守卫（2027-01-01 审查 S7）——只守行为测试覆盖不到的模板 /
 * 样式接线：返回入口走草稿守卫、编辑区 textarea 在保存中禁用、离开确认与覆盖确认弹框、
 * 另存为走 `workflows.duplicate`（不再拦截含 scripts 的工作流）、运行历史「加载更多」
 * 错误行、当前版本禁用回滚、版本上限提示。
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

  it('另存为对话框：含 scripts 的工作流不再被拦截，确认按钮只受 saving 限制', () => {
    const controller = read('./bot-workflows-tab.svelte.ts');
    expect(source).not.toContain('saveAsScriptsBlocked');
    expect(source).not.toContain('workflow-save-as-scripts-blocked');
    expect(source).toContain('data-testid="workflow-save-as-confirm"');
    expect(source).toContain('disabled={tab.saving}');
    expect(source).toContain('onclick={() => void tab.confirmSaveAs()}');
    expect(controller).not.toContain('saveAsScriptsBlocked');
    expect(controller).toContain("'workflows.duplicate'");
    expect(controller).not.toContain("'workflowsTab.saveAsScriptsBlocked'");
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

  it('P2：列表页有导入按钮与搜索 / 标签筛选，卡片与详情展示 tags', () => {
    expect(source).toContain('onclick={() => tab.openImport()}');
    expect(source).toContain('data-testid={`${testid}-search`}');
    expect(source).toContain('oninput={(event) => tab.setListQuery(event.currentTarget.value)}');
    expect(source).toContain('onclick={() => tab.toggleListTag(tag)}');
    expect(source).toContain('onclick={() => tab.clearListFilter()}');
    expect(source).toContain('{#each tab.filteredWorkflows as entry (entry.workflowId)}');
    expect(source).toContain('data-testid={`workflow-tags-${entry.workflowId}`}');
    expect(source).toContain('data-testid="workflow-detail-tags"');
    expect(source).toContain('data-testid={`${testid}-no-match`}');
  });

  it('P2：详情页导出、导入对话框与覆盖确认都接控制器', () => {
    expect(source).toContain('onclick={() => void tab.exportCurrent()}');
    expect(source).toContain('data-testid="workflow-detail-export"');
    expect(source).toContain('data-testid="workflow-import-dialog"');
    expect(source).toContain('onclick={() => void tab.pickImportFile()}');
    expect(source).toContain('onclick={() => void tab.confirmImport()}');
    // 覆盖确认是导入对话框的第二步（同一弹框内切换），不叠第二层 Dialog。
    expect(source).toContain('data-testid="workflow-import-conflict-step"');
    expect(source).not.toContain('workflow-import-conflict-dialog');
    expect(source).toContain('onclick={() => void tab.confirmImportOverwrite()}');
    expect(source).toContain('onclick={() => tab.cancelImportConflict()}');
    expect(source).toContain(
      'disabled={!desktop || tab.exporting || tab.saving || tab.editing || tab.restoring}',
    );
    expect(source).toContain("endpointSupports('local-file-dialog')");
  });

  it('P2：导入按钮与弹框内选文件按钮在 web 端点 / 导入中禁用', () => {
    const buttonBefore = (testid: string): string => {
      const end = source.indexOf(testid);
      expect(end).toBeGreaterThan(-1);
      const start = source.lastIndexOf('<Button', end);
      const close = source.indexOf('>', end);
      return source.slice(start, close + 1);
    };
    expect(buttonBefore('data-testid={`${testid}-import`}')).toContain(
      'disabled={!desktop || tab.importing}',
    );
    expect(buttonBefore('data-testid="workflow-import-pick"')).toContain(
      'disabled={!desktop || tab.importing}',
    );
  });
});
