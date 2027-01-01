import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  combineErrorDetail,
  defaultWorkflowFileDialogs,
  isWorkflowImportConflict,
  workflowPackageFileName,
} from './workflow-transfer';

/** 工作流导出 / 导入的纯逻辑与文件对话框适配（D74 P2）。 */

vi.mock('$lib/i18n', () => ({
  t: (key: string, params?: Record<string, string | number>) =>
    key === 'common.labelValue' ? `${params?.label}：${params?.value}` : key,
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('workflowPackageFileName', () => {
  it('默认文件名是 <workflowId>.kepworkflow', () => {
    expect(workflowPackageFileName('daily-report')).toBe('daily-report.kepworkflow');
  });
});

describe('isWorkflowImportConflict', () => {
  it('按结构化 details.reason 判冲突（不依赖 message 文案）', () => {
    const conflict = Object.assign(new Error('目标已存在'), {
      code: 'INVALID_INPUT',
      details: { reason: 'workflow_exists', workflowId: 'wf-a' },
    });
    expect(isWorkflowImportConflict(conflict)).toBe(true);
    const legacyDetailsOnly = Object.assign(new Error('目标 Bot 已有工作流 `wf-a`'), {
      code: 'INVALID_INPUT',
      details: { reason: 'workflow_exists' },
    });
    expect(isWorkflowImportConflict(legacyDetailsOnly)).toBe(true);
  });

  it('details.reason 不匹配时不算冲突（即使 message 提到 overwrite）', () => {
    const otherReason = Object.assign(new Error('wrap overwrite flag is invalid'), {
      code: 'INVALID_INPUT',
      details: { reason: 'other_reason' },
    });
    expect(isWorkflowImportConflict(otherReason)).toBe(false);
    const overwriteOnly = Object.assign(new Error('invalid overwrite option value'), {
      code: 'INVALID_INPUT',
    });
    expect(isWorkflowImportConflict(overwriteOnly)).toBe(false);
    const noDetailsOverwrite = Object.assign(new Error('请显式带上 overwrite: true'), {
      code: 'INVALID_INPUT',
    });
    expect(isWorkflowImportConflict(noDetailsOverwrite)).toBe(false);
  });

  it('缺 details（版本错配）时只认后端固定报错前缀', () => {
    const legacy = Object.assign(
      new Error('目标 Bot 已有工作流 `wf-a`（如需覆盖请显式带上 overwrite: true）'),
      { code: 'INVALID_INPUT' },
    );
    expect(isWorkflowImportConflict(legacy)).toBe(true);
    const lookalike = Object.assign(new Error('脚本里包含 目标 Bot 已有工作流 文本'), {
      code: 'INVALID_INPUT',
    });
    expect(isWorkflowImportConflict(lookalike)).toBe(false);
  });

  it('其它 INVALID_INPUT、非 INVALID_INPUT、空值都不算冲突', () => {
    expect(
      isWorkflowImportConflict(
        Object.assign(new Error('manifest.json 校验失败'), { code: 'INVALID_INPUT' }),
      ),
    ).toBe(false);
    expect(
      isWorkflowImportConflict(
        Object.assign(new Error('目标 Bot 已有工作流 `wf-a`'), {
          code: 'NOT_FOUND',
          details: { reason: 'workflow_exists' },
        }),
      ),
    ).toBe(false);
    expect(isWorkflowImportConflict(new Error('boom'))).toBe(false);
    expect(isWorkflowImportConflict(null)).toBe(false);
    expect(isWorkflowImportConflict(undefined)).toBe(false);
  });
});

describe('combineErrorDetail', () => {
  it('在后端文案后附上具体原因，不吞掉 message', () => {
    const error = Object.assign(new Error('工作流包缺少 manifest.json'), {
      code: 'INVALID_INPUT',
    });
    expect(combineErrorDetail('导入工作流失败', error)).toBe(
      '导入工作流失败：工作流包缺少 manifest.json',
    );
  });

  it('已包含原因 / 空 message / 非 Error 时只返回通用文案', () => {
    expect(combineErrorDetail('导入失败：细节', new Error('细节'))).toBe('导入失败：细节');
    expect(combineErrorDetail('导入工作流失败', new Error('   '))).toBe('导入工作流失败');
    expect(combineErrorDetail('导入工作流失败', 'raw')).toBe('导入工作流失败');
  });
});

describe('defaultWorkflowFileDialogs', () => {
  it('走 preload 的 platform.saveFile / selectFile，空结果回落 null', async () => {
    const saveFile = vi.fn(async () => '/tmp/wf.kepworkflow');
    const selectFile = vi.fn(async () => null);
    vi.stubGlobal('window', { kepcup: { platform: { saveFile, selectFile } } });
    const dialogs = defaultWorkflowFileDialogs();
    expect(
      await dialogs.saveFile({
        title: 't',
        defaultFileName: 'wf.kepworkflow',
        extensions: ['kepworkflow'],
      }),
    ).toBe('/tmp/wf.kepworkflow');
    expect(saveFile).toHaveBeenCalledWith({
      title: 't',
      defaultFileName: 'wf.kepworkflow',
      extensions: ['kepworkflow'],
    });
    expect(await dialogs.selectFile(['kepworkflow'])).toBeNull();
    expect(selectFile).toHaveBeenCalledWith(['kepworkflow']);
  });

  it('没有 preload（web / node）时静默返回 null', async () => {
    vi.stubGlobal('window', undefined);
    const dialogs = defaultWorkflowFileDialogs();
    expect(await dialogs.saveFile({ title: 't' })).toBeNull();
    expect(await dialogs.selectFile(['kepworkflow'])).toBeNull();
  });
});
