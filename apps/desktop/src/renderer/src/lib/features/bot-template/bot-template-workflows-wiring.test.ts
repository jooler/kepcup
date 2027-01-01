import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * D74 P2：Bot 模板导出 / 导入界面的工作流接线（模板预览 / 检视清单 + 导入结果提示）。
 * 行为测试覆盖不到组件模板，这里守住关键接线：预览 / 检视显示「工作流」清单（名称 + 文件数），
 * 导入结果 toast 体现已安装工作流数与失败工作流（点名）。
 */
const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('Bot 模板界面：工作流清单与导入结果', () => {
  it('导出模板预览列出工作流清单（名称 + 文件数）', () => {
    const source = read('./ExportBotTemplateButton.svelte');
    expect(source).toContain('preview.workflows !== undefined && preview.workflows.length > 0');
    expect(source).toContain(
      "t('botTemplate.includeWorkflows', { count: preview.workflows.length })",
    );
    expect(source).toContain('data-testid="bot-export-template-workflows"');
    expect(source).toContain('files: workflow.files');
  });

  it('导入模板检视列出工作流清单', () => {
    const source = read('./BotTemplateImportDialog.svelte');
    expect(source).toContain('info.workflows !== undefined && info.workflows.length > 0');
    expect(source).toContain('data-testid="bot-import-template-workflows"');
    expect(source).toContain("t('botTemplate.includeWorkflows', { count: info.workflows.length })");
  });

  it('导入结果 toast 体现已安装工作流数与失败工作流（点名到 workflowId）', () => {
    const source = read('./BotTemplateImportDialog.svelte');
    expect(source).toContain('result.installedWorkflows ?? []');
    expect(source).toContain(
      "t('botTemplate.workflowsInstalled', { count: installedWorkflows.length })",
    );
    expect(source).toContain('result.failedWorkflows ?? []');
    expect(source).toContain("t('botTemplate.workflowInstallFailures'");
    expect(source).toContain('workflow.workflowId');
  });
});
