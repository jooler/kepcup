import { WORKFLOW_MD_MAX_BYTES } from '@kepcup/shared';

/**
 * 右栏工作流详情「编辑」的草稿校验纯逻辑（D74 P1，node 可测）：
 * - 保存前基础校验只做确定性检查（非空 / 字节上限 / frontmatter 起止 / steps 非空）；
 *   frontmatter 的 YAML 语义（id 一致性、name / description 长度等）以服务端
 *   `workflows.save` 返回的 `error` 为准——前端不重复造 YAML 解析，行内注释
 *   （`id: wf-a # 备注`）、引号内含冒号、块标量等合法写法不会被误拦。
 * - 另存为新工作流走 `workflows.duplicate`：frontmatter 顶层 `id:` 由服务端改写为目标 id
 *   （口径与导入另存同一实现），前端不再自己改写。
 */

export type WorkflowDraftErrorKey =
  | 'workflowsTab.draftRequired'
  | 'workflowsTab.draftTooLarge'
  | 'workflowsTab.draftBadFrontmatter'
  | 'workflowsTab.draftMissingSteps';

export type WorkflowDraftValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly key: WorkflowDraftErrorKey;
      readonly params?: Record<string, string | number>;
    };

/** 拆出 YAML frontmatter 文本（不含首尾 `---`）；缺失或未闭合返回 null。 */
export function splitWorkflowFrontmatter(content: string): string | null {
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!text.startsWith('---')) return null;
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '---') return null;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === '---') return lines.slice(1, i).join('\n');
  }
  return null;
}

/** 保存前基础校验（不通过时返回待翻译的文案键与参数）。 */
export function validateWorkflowDraft(content: string): WorkflowDraftValidation {
  if (content.trim().length === 0) return { ok: false, key: 'workflowsTab.draftRequired' };
  if (new TextEncoder().encode(content).length > WORKFLOW_MD_MAX_BYTES) {
    return {
      ok: false,
      key: 'workflowsTab.draftTooLarge',
      params: { n: Math.round(WORKFLOW_MD_MAX_BYTES / 1024) },
    };
  }
  const frontmatter = splitWorkflowFrontmatter(content);
  if (frontmatter === null) return { ok: false, key: 'workflowsTab.draftBadFrontmatter' };
  const stepsMatch = /^steps\s*:(.*)$/m.exec(frontmatter);
  if (stepsMatch === null || (stepsMatch[1] ?? '').trim() === '[]') {
    return { ok: false, key: 'workflowsTab.draftMissingSteps' };
  }
  return { ok: true };
}
