import { describe, expect, it } from 'vitest';
import { splitWorkflowFrontmatter, validateWorkflowDraft } from './workflow-edit';

const VALID = `---
name: 周报流程
description: 汇总本周工作
steps:
  - id: s1
    type: tool
    tool: read
---
说明文本`;

describe('splitWorkflowFrontmatter', () => {
  it('拆出 frontmatter；缺起始 / 未闭合返回 null', () => {
    expect(splitWorkflowFrontmatter(VALID)).toBe(
      'name: 周报流程\ndescription: 汇总本周工作\nsteps:\n  - id: s1\n    type: tool\n    tool: read',
    );
    expect(splitWorkflowFrontmatter('name: x')).toBeNull();
    expect(splitWorkflowFrontmatter('---\nname: x\n')).toBeNull();
  });

  it('兼容 BOM 与 CRLF', () => {
    const content = '\uFEFF---\r\nname: x\r\nsteps:\r\n  - id: s1\r\n---\r\n正文';
    expect(splitWorkflowFrontmatter(content)).toContain('steps:');
  });
});

describe('validateWorkflowDraft', () => {
  it('合法内容通过', () => {
    expect(validateWorkflowDraft(VALID)).toEqual({ ok: true });
  });

  it('空内容 / 超字节上限 / frontmatter 缺失 / 缺 steps 逐项报错', () => {
    expect(validateWorkflowDraft('   \n')).toEqual({
      ok: false,
      key: 'workflowsTab.draftRequired',
    });
    const huge = `---\nsteps:\n  - id: s1\n---\n${'x'.repeat(64 * 1024)}`;
    expect(validateWorkflowDraft(huge)).toEqual({
      ok: false,
      key: 'workflowsTab.draftTooLarge',
      params: { n: 64 },
    });
    expect(validateWorkflowDraft('无 frontmatter')).toEqual({
      ok: false,
      key: 'workflowsTab.draftBadFrontmatter',
    });
    expect(validateWorkflowDraft('---\nname: x\n---\n')).toEqual({
      ok: false,
      key: 'workflowsTab.draftMissingSteps',
    });
    expect(validateWorkflowDraft('---\nsteps: []\n---\n')).toEqual({
      ok: false,
      key: 'workflowsTab.draftMissingSteps',
    });
  });

  it('不做 YAML 语义校验：行内注释 / 引号含冒号 / 带 BOM 的合法内容都放行', () => {
    const inlineComment = `---\nid: wf_a # 顶层 id\nname: "周报: 汇总"\nsteps:\n  - id: s1\n---\n`;
    expect(validateWorkflowDraft(inlineComment)).toEqual({ ok: true });
    const bom = `\uFEFF---\nid: wf_other\nsteps:\n  - id: s1\n---\n`;
    expect(validateWorkflowDraft(bom)).toEqual({ ok: true });
    // id 一致性 / 长度等语义以服务端 workflows.save 的 error 为准。
    const mismatchedId = `---\nid: wf_other\nsteps:\n  - id: s1\n---\n`;
    expect(validateWorkflowDraft(mismatchedId)).toEqual({ ok: true });
  });
});
