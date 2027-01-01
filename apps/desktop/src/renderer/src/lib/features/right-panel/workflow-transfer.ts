import { WORKFLOW_IMPORT_CONFLICT_REASON, WORKFLOW_PACKAGE_SUFFIX } from '@kepcup/shared';
import { t } from '$lib/i18n';

/**
 * 右栏「产物 → 工作流」导出 / 导入的纯逻辑与文件对话框适配（D74 P2，node 可测）：
 * - 复用桌面 preload 既有通道 `window.kepcup.platform.saveFile` / `selectFile`
 *   （与 Bot 模板导出、插件包选择同一套），不新增 IPC；
 * - 导出默认文件名 `<workflowId>.kepworkflow`；
 * - 导入「目标已存在」由后端以 `INVALID_INPUT` + `details.reason = 'workflow_exists'`
 *   拒绝（`installWorkflowFiles`），这里按结构化标记识别冲突并转为覆盖确认；
 * - 失败文案保留后端给出的具体原因（不能只显示通用错误码文案）。
 */

export interface WorkflowSaveFileOptions {
  title?: string;
  defaultFileName?: string;
  extensions?: string[];
}

export interface WorkflowFileDialogs {
  saveFile(options: WorkflowSaveFileOptions): Promise<string | null>;
  selectFile(extensions: string[]): Promise<string | null>;
}

/** 默认文件对话框：桌面走 preload 的 `platform.saveFile` / `selectFile`；web / node 恒返回 null。 */
export function defaultWorkflowFileDialogs(): WorkflowFileDialogs {
  return {
    async saveFile(options) {
      if (typeof window === 'undefined') return null;
      const picked = await window.kepcup?.platform?.saveFile?.(options);
      return picked ?? null;
    },
    async selectFile(extensions) {
      if (typeof window === 'undefined') return null;
      const picked = await window.kepcup?.platform?.selectFile?.(extensions);
      return picked ?? null;
    },
  };
}

/** 导出对话框的默认文件名（`<workflowId>.kepworkflow`）。 */
export function workflowPackageFileName(workflowId: string): string {
  return `${workflowId}${WORKFLOW_PACKAGE_SUFFIX}`;
}

/**
 * 后端「目标已有同名工作流」的报错固定前缀：仅在错误没带结构化 `details` 时
 * （前后端版本错配）作为收紧的兜底，不按 `overwrite` 等字样宽松判定。
 */
const LEGACY_CONFLICT_MESSAGE_PREFIX = '目标 Bot 已有工作流 `';

/**
 * 导入 / 另存为失败是否属于「目标已有同名工作流」：优先看 core 在 `AppError.details` 给出的
 * 结构化标记（`reason === WORKFLOW_IMPORT_CONFLICT_REASON`，错误码仍为 INVALID_INPUT）；
 * 缺失 details 时只认后端固定的报错前缀（导入与另存为的冲突文案都以
 * 「目标 Bot 已有工作流 `」开头）。
 */
export function isWorkflowImportConflict(error: unknown): boolean {
  const { code, details, message } = (error ?? {}) as {
    code?: unknown;
    details?: unknown;
    message?: unknown;
  };
  if (code !== 'INVALID_INPUT') return false;
  if (
    typeof details === 'object' &&
    details !== null &&
    (details as { reason?: unknown }).reason === WORKFLOW_IMPORT_CONFLICT_REASON
  ) {
    return true;
  }
  return (
    typeof message === 'string' && message.trimStart().startsWith(LEGACY_CONFLICT_MESSAGE_PREFIX)
  );
}

/** 错误文案：在通用文案后附上后端给出的具体原因（已包含时不重复拼接；分隔符按当前语言）。 */
export function combineErrorDetail(mapped: string, error: unknown): string {
  const message = (error as { message?: unknown } | undefined)?.message;
  if (typeof message !== 'string') return mapped;
  const detail = message.trim();
  if (detail.length === 0 || mapped.includes(detail)) return mapped;
  return t('common.labelValue', { label: mapped, value: detail });
}
