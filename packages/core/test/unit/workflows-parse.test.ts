import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  findLineOf,
  isWorkflowWhenTruthy,
  parseWorkflow,
  renderWorkflowArgs,
  renderWorkflowTemplate,
  rewriteWorkflowFrontmatterId,
  shellQuote,
  summarizeStep,
  validateScriptRun,
  type ParsedWorkflow,
} from '../../src/workflows/parse.js';

const base = mkdtempSync(path.join(tmpdir(), 'kepcup-workflow-parse-'));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const VALID = `---
id: weekly-report
name: 周报汇总
description: 汇总本周各项目进展
inputs:
  - name: week
    description: 统计周期
    required: false
    default: ""
  - name: out_dir
    type: string
    required: true
timeout_ms: 600000
steps:
  - id: collect
    name: 收集提交
    type: script
    run: node scripts/collect.mjs
    args: ["{{inputs.week}}", "--out", "{{vars.tmp}}/commits.json"]
  - id: draft
    name: 生成草稿
    type: llm
    prompt: |
      根据以下记录写周报：
      {{steps.collect.output}}
    max_chars: 4000
  - id: save
    name: 写文件
    type: tool
    tool: write
    args:
      path: "{{inputs.out_dir}}/周报.md"
      content: "{{steps.draft.output}}"
---

这是自由正文，给人看的。
`;

function expectError(source: string, needle: string, slug = 'weekly-report'): void {
  const result = parseWorkflow(source, slug);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toContain(needle);
}

function expectOk(source: string, slug = 'weekly-report'): ParsedWorkflow {
  const result = parseWorkflow(source, slug);
  if (!result.ok) throw new Error(`parse failed: ${result.error}`);
  return result.workflow;
}

describe('parseWorkflow：合法定义', () => {
  it('解析完整示例：inputs / steps / timeout / body', () => {
    const workflow = expectOk(VALID);
    expect(workflow.id).toBe('weekly-report');
    expect(workflow.name).toBe('周报汇总');
    expect(workflow.description).toBe('汇总本周各项目进展');
    expect(workflow.timeoutMs).toBe(600000);
    expect(workflow.inputs).toHaveLength(2);
    expect(workflow.inputs[0]).toMatchObject({
      name: 'week',
      type: 'string',
      required: false,
      default: '',
    });
    expect(workflow.inputs[1]).toMatchObject({ name: 'out_dir', required: true });
    expect(workflow.steps.map((step) => step.id)).toEqual(['collect', 'draft', 'save']);
    const collect = workflow.steps[0]!;
    expect(collect.type).toBe('script');
    if (collect.type === 'script') {
      expect(collect.run).toBe('node scripts/collect.mjs');
      expect(collect.cwd).toBe('workflow');
      expect(collect.args).toEqual(['{{inputs.week}}', '--out', '{{vars.tmp}}/commits.json']);
    }
    const draft = workflow.steps[1]!;
    if (draft.type === 'llm') {
      expect(draft.maxChars).toBe(4000);
      expect(draft.prompt).toContain('{{steps.collect.output}}');
    }
    const save = workflow.steps[2]!;
    expect(save.type).toBe('tool');
    if (save.type === 'tool') {
      expect(save.tool).toBe('write');
      expect((save.args as { path: string }).path).toBe('{{inputs.out_dir}}/周报.md');
    }
    expect(workflow.body.trim()).toContain('自由正文');
  });

  it('缺省值：name 默认 id、description 空、timeout 10 分钟、max_chars 8000', () => {
    const workflow = expectOk(`---
steps:
  - id: only
    type: llm
    prompt: hi
---
`);
    expect(workflow.name).toBe('weekly-report');
    expect(workflow.description).toBe('');
    expect(workflow.timeoutMs).toBe(600_000);
    const step = workflow.steps[0]!;
    if (step.type === 'llm') expect(step.maxChars).toBe(8000);
    expect(step.name).toBe('only');
  });

  it('id 省略时取目录名；version 字段允许整数', () => {
    const workflow = expectOk(
      `---
version: 2
steps:
  - id: s1
    type: script
    run: echo hi
---
`,
      'demo-task',
    );
    expect(workflow.id).toBe('demo-task');
  });
});

describe('parseWorkflow：结构错误', () => {
  it('不是以 --- 开头 / 未闭合', () => {
    expectError('steps: []\n', '以 `---` 开头');
    expectError('---\nsteps:\n  - id: a\n    type: llm\n    prompt: x\n', '结束');
  });

  it('YAML 语法错误带可读原因', () => {
    const result = parseWorkflow('---\nsteps: [unclosed\n---\n', 'demo');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('YAML');
  });

  it('未知顶层字段报错', () => {
    expectError(
      `---
permissions: all
steps:
  - id: s1
    type: llm
    prompt: hi
---
`,
      '未知字段 `permissions`',
    );
  });

  it('id 与目录名不一致报错', () => {
    expectError(VALID.replace('id: weekly-report', 'id: other-flow'), '必须与目录名');
  });

  it('目录名不合法（大写 / 空 / 下划线）', () => {
    expectError(
      `---
steps:
  - id: s1
    type: llm
    prompt: hi
---
`,
      '小写字母',
      'BadSlug',
    );
    expectError(
      `---
steps:
  - id: s1
    type: llm
    prompt: hi
---
`,
      '小写字母',
      '',
    );
  });

  it('name / description 长度上限', () => {
    expectError(
      `---
name: ${'长'.repeat(61)}
steps:
  - id: s1
    type: llm
    prompt: hi
---
`,
      'name 过长',
    );
    expectError(
      `---
description: ${'长'.repeat(301)}
steps:
  - id: s1
    type: llm
    prompt: hi
---
`,
      'description 过长',
    );
  });

  it('timeout_ms 越界 / 非整数', () => {
    expectError(
      `---
timeout_ms: 0
steps:
  - id: s1
    type: llm
    prompt: hi
---
`,
      'timeout_ms',
    );
    expectError(
      `---
timeout_ms: 14400001
steps:
  - id: s1
    type: llm
    prompt: hi
---
`,
      'timeout_ms',
    );
    // 240 分钟（发版整程量级）在上限内。
    expectOk(
      `---
timeout_ms: 14400000
steps:
  - id: s1
    type: llm
    prompt: hi
---
`,
    );
    expectError(
      `---
timeout_ms: 1.5
steps:
  - id: s1
    type: llm
    prompt: hi
---
`,
      'timeout_ms',
    );
  });

  it('steps 必填、非空、≤20、id 唯一', () => {
    expectError('---\nname: x\n---\n', 'steps 必填');
    expectError('---\nsteps: []\n---\n', 'steps 必填');
    const many = Array.from(
      { length: 21 },
      (_, i) => `  - {id: s${i}, type: llm, prompt: hi}`,
    ).join('\n');
    expectError(`---\nsteps:\n${many}\n---\n`, '最多 20 步');
    expectError(
      `---
steps:
  - {id: dup, type: llm, prompt: hi}
  - {id: dup, type: llm, prompt: hi}
---
`,
      '步骤 id 重复',
    );
  });

  it('type 非法 / 步骤 id 非法', () => {
    expectError(
      `---
steps:
  - {id: s1, type: http, prompt: hi}
---
`,
      'script / llm / tool',
    );
    expectError(
      `---
steps:
  - {id: Bad_ID, type: llm, prompt: hi}
---
`,
      '不合法',
    );
  });

  it('步骤字段与类型不匹配报错', () => {
    expectError(
      `---
steps:
  - {id: s1, type: script, run: "echo hi", prompt: x}
---
`,
      '不支持字段 `prompt`',
    );
    expectError(
      `---
steps:
  - {id: s1, type: llm, prompt: hi, run: "echo hi"}
---
`,
      '不支持字段 `run`',
    );
    expectError(
      `---
steps:
  - {id: s1, type: tool, tool: read, run: "echo hi"}
---
`,
      '不支持字段 `run`',
    );
  });

  it('inputs 校验：重复名 / 非法名 / 类型 / 默认值类型不一致', () => {
    expectError(
      `---
inputs:
  - {name: Bad Name}
steps: [{id: s1, type: llm, prompt: hi}]
---
`,
      '不合法',
    );
    expectError(
      `---
inputs:
  - {name: a}
  - {name: a}
steps: [{id: s1, type: llm, prompt: hi}]
---
`,
      '重复的参数名',
    );
    expectError(
      `---
inputs:
  - {name: a, type: object}
steps: [{id: s1, type: llm, prompt: hi}]
---
`,
      'string / number / boolean',
    );
    expectError(
      `---
inputs:
  - {name: a, type: number, default: "5"}
steps: [{id: s1, type: llm, prompt: hi}]
---
`,
      '类型与 type',
    );
    expectError(
      `---
inputs:
  - {name: a, default: [1, 2]}
steps: [{id: s1, type: llm, prompt: hi}]
---
`,
      '只能是 string / number / boolean',
    );
  });
});

describe('parseWorkflow：script 校验', () => {
  it('拒绝空 run / 模板 / 绝对路径 / 上跳', () => {
    expectError(
      `---
steps: [{id: s1, type: script, run: "  "}]
---
`,
      'run 不能为空',
    );
    expectError(
      `---
steps: [{id: s1, type: script, run: "node {{inputs.x}}"}]
---
`,
      '不支持模板变量',
    );
    expectError(
      `---
steps: [{id: s1, type: script, run: "/usr/bin/env node x.mjs"}]
---
`,
      '绝对路径',
    );
    expectError(
      `---
steps: [{id: s1, type: script, run: "node ../escape.mjs"}]
---
`,
      '不能包含 `..`',
    );
    expectError(
      `---
steps: [{id: s1, type: script, run: "node scripts/a.mjs"}]
---
`.replace('scripts/a.mjs', '~/a.mjs'),
      '绝对路径',
    );
  });

  it('cwd 只能是 workflow / run；args 只接受字符串数组', () => {
    expectError(
      `---
steps: [{id: s1, type: script, run: "echo hi", cwd: "/tmp"}]
---
`,
      'cwd 只能是',
    );
    expectError(
      `---
steps: [{id: s1, type: script, run: "echo hi", args: [1]}]
---
`,
      '必须是字符串',
    );
  });

  it('cwd: run 时不做工作流目录内的路径约束，但仍然拒绝模板', () => {
    const workflow = expectOk(`---
steps:
  - id: s1
    type: script
    run: ls /tmp
    cwd: run
---
`);
    const step = workflow.steps[0]!;
    if (step.type === 'script') expect(step.cwd).toBe('run');
    expectError(
      `---
steps:
  - id: s1
    type: script
    run: ls {{vars.tmp}}
    cwd: run
---
`,
      '不支持模板变量',
    );
  });

  it('validateScriptRun 检查符号链接逃逸（工作流目录内的链接指向外部）', () => {
    const dir = path.join(base, 'flow');
    mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    const outside = path.join(base, 'outside.sh');
    writeFileSync(outside, 'echo hi\n');
    symlinkSync(outside, path.join(dir, 'scripts', 'link.sh'));
    expect(() =>
      validateScriptRun('sh scripts/link.sh', { cwd: 'workflow', workflowDir: dir, source: '' }),
    ).toThrow(/符号链接/);
    // 合法脚本不报错 / 不存在的脚本也不报错
    expect(() =>
      validateScriptRun('node scripts/missing.mjs', {
        cwd: 'workflow',
        workflowDir: dir,
        source: '',
      }),
    ).not.toThrow();
  });
});

describe('parseWorkflow：tool / llm 校验与模板引用', () => {
  it('tool 必须在白名单内，排除 workflow_run / ask_user / start_task', () => {
    for (const bad of ['workflow_run', 'ask_user', 'start_task', 'widget_craft']) {
      expectError(
        `---
steps: [{id: s1, type: tool, tool: ${bad}}]
---
`,
        '白名单',
      );
    }
    for (const good of ['read', 'bash', 'present', 'wiki_read']) {
      expectOk(`---
steps: [{id: s1, type: tool, tool: ${good}}]
---
`);
    }
  });

  it('llm：prompt 必填、max_chars 范围', () => {
    expectError(
      `---
steps: [{id: s1, type: llm, prompt: "  "}]
---
`,
      'prompt 不能为空',
    );
    expectError(
      `---
steps: [{id: s1, type: llm, prompt: hi, max_chars: 0}]
---
`,
      'max_chars',
    );
    expectError(
      `---
steps: [{id: s1, type: llm, prompt: hi, max_chars: 99999}]
---
`,
      'max_chars',
    );
  });

  it('模板只能引用已声明 inputs 与前面的步骤', () => {
    expectError(
      `---
steps:
  - {id: s1, type: llm, prompt: "{{inputs.missing}}"}
---
`,
      '未声明的输入参数',
    );
    expectError(
      `---
steps:
  - {id: s1, type: llm, prompt: "{{steps.ghost.output}}"}
---
`,
      '前面已定义的步骤',
    );
    expectError(
      `---
steps:
  - {id: s1, type: llm, prompt: "{{steps.s2.output}}"}
  - {id: s2, type: llm, prompt: hi}
---
`,
      '前面已定义的步骤',
    );
    expectError(
      `---
steps:
  - {id: s1, type: llm, prompt: "{{steps.s1.output}}"}
---
`,
      '前面已定义的步骤',
    );
    expectError(
      `---
steps:
  - {id: s1, type: llm, prompt: "{{steps.a.foo}}"}
---
`,
      '只能引用',
    );
    expectError(
      `---
steps:
  - {id: s1, type: llm, prompt: "{{unknown}}"}
---
`,
      '无法识别',
    );
    expectError(
      `---
steps:
  - {id: s1, type: llm, prompt: "{{vars.tmp"}
---
`,
      '未闭合',
    );
    // 合法引用
    expectOk(`---
inputs: [{name: x}]
steps:
  - {id: a, type: llm, prompt: "hi {{inputs.x}}"}
  - {id: b, type: tool, tool: write, args: {path: "{{vars.tmp}}/a", content: "{{steps.a.output}} {{steps.a.status}}"}}
---
`);
  });

  it('findLineOf 返回所在行号', () => {
    const source = '---\nname: x\nsteps:\n  - id: a\n    prompt: hi\n---\n';
    expect(findLineOf(source, 'prompt')).toBe(5);
    expect(findLineOf(source, 'missing')).toBeNull();
  });
});

describe('模板渲染与工具函数', () => {
  const context = {
    inputs: { week: '2026-W01', q: "it's" },
    stepOutputs: new Map([['collect', 'OUT']]),
    stepStatus: new Map([['collect', 'completed']]),
    tmpDir: '/tmp/wf-run',
  };

  it('渲染 inputs / steps / vars.tmp；未知表达式抛错', () => {
    expect(
      renderWorkflowTemplate(
        '{{inputs.week}}|{{steps.collect.output}}|{{steps.collect.status}}|{{vars.tmp}}',
        context,
      ),
    ).toBe('2026-W01|OUT|completed|/tmp/wf-run');
    expect(() => renderWorkflowTemplate('{{nope}}', context)).toThrow(/未知模板变量/);
  });

  it('wrapStepOutput 只包步骤输出；递归渲染对象参数', () => {
    const wrapped = renderWorkflowTemplate('a {{steps.collect.output}} b {{inputs.week}}', {
      ...context,
      wrapStepOutput: (id, out) => `<untrusted data-step="${id}">${out}</untrusted>`,
    });
    expect(wrapped).toBe('a <untrusted data-step="collect">OUT</untrusted> b 2026-W01');
    expect(
      renderWorkflowArgs(
        { path: '{{inputs.week}}/x', list: ['{{steps.collect.output}}', 3], nested: { s: true } },
        context,
      ),
    ).toEqual({ path: '2026-W01/x', list: ['OUT', 3], nested: { s: true } });
  });

  it('shellQuote 安全转义', () => {
    expect(shellQuote('abc-123/x.mjs')).toBe('abc-123/x.mjs');
    expect(shellQuote("it's a b")).toBe(`'it'\\''s a b'`);
  });

  it('summarizeStep 摘要', () => {
    expect(
      summarizeStep({
        id: 's',
        name: 'n',
        type: 'script',
        run: 'node x.mjs',
        args: ['a'],
        cwd: 'workflow',
      }),
    ).toBe('node x.mjs a');
    expect(summarizeStep({ id: 's', name: 'n', type: 'tool', tool: 'write', args: {} })).toBe(
      '工具 write',
    );
    expect(
      summarizeStep({
        id: 's',
        name: 'n',
        type: 'llm',
        prompt: 'first line\nsecond',
        maxChars: 8000,
      }),
    ).toBe('first line');
  });
});

describe('P1 步骤控制流字段（when / on_error / retries）', () => {
  it('解析 when / on_error / retries 并保留模板校验', () => {
    const workflow = expectOk(`---
inputs:
  - name: run_extra
    default: "0"
steps:
  - id: first
    type: script
    run: echo hi
  - id: second
    type: script
    run: echo bye
    when: "{{steps.first.status}}"
    on_error: continue
    retries: 2
  - id: third
    type: llm
    prompt: "{{inputs.run_extra}}"
    when: "{{inputs.run_extra}}"
    on_error: stop
    retries: 0
---
`);
    expect(workflow.steps[0]!.when).toBeUndefined();
    expect(workflow.steps[0]!.onError).toBeUndefined();
    expect(workflow.steps[0]!.retries).toBeUndefined();
    expect(workflow.steps[1]).toMatchObject({
      when: '{{steps.first.status}}',
      onError: 'continue',
      retries: 2,
    });
    expect(workflow.steps[2]).toMatchObject({
      when: '{{inputs.run_extra}}',
      onError: 'stop',
      retries: 0,
    });
  });

  it('when 为空 / 非法模板表达式报错；只能引用已声明 inputs 与前面的步骤', () => {
    expectError(
      `---
steps:
  - {id: s1, type: script, run: "echo hi", when: "  "}
---
`,
      'when 不能为空',
    );
    expectError(
      `---
steps:
  - {id: s1, type: script, run: "echo hi", when: "{{inputs.missing}}"}
---
`,
      '未声明的输入参数',
    );
    expectError(
      `---
steps:
  - {id: s1, type: script, run: "echo hi", when: "{{steps.s2.status}}"}
  - {id: s2, type: script, run: "echo hi"}
---
`,
      '只能引用前面已定义的步骤',
    );
  });

  it('on_error 只能是 stop / continue', () => {
    expectError(
      `---
steps:
  - {id: s1, type: script, run: "echo hi", on_error: retry}
---
`,
      '只能是 stop',
    );
  });

  it('retries 必须是 0–3 的整数', () => {
    expectError(
      `---
steps:
  - {id: s1, type: script, run: "echo hi", retries: 4}
---
`,
      '0–3',
    );
    expectError(
      `---
steps:
  - {id: s1, type: script, run: "echo hi", retries: -1}
---
`,
      '0–3',
    );
    expectError(
      `---
steps:
  - {id: s1, type: script, run: "echo hi", retries: 1.5}
---
`,
      '0–3',
    );
    expect(
      expectOk(`---
steps:
  - {id: s1, type: script, run: "echo hi", retries: 3}
---
`).steps[0]!.retries,
    ).toBe(3);
  });

  it('rewriteWorkflowFrontmatterId：普通 / 引号键 / 块标量续行 / 重复 id / 无 id', () => {
    const steps = 'steps:\n  - id: s\n    type: llm\n    prompt: hi\n---\n';
    const plain = `---\nid: report\nname: 周报\n${steps}`;
    const rewritten = rewriteWorkflowFrontmatterId(plain, 'weekly');
    expect(rewritten).toContain('id: weekly');
    expect(rewritten).not.toContain('id: report');
    expect(parseWorkflow(rewritten, 'weekly').ok).toBe(true);

    const quotedKey = `---\n"id": report\nname: 周报\n${steps}`;
    expect(rewriteWorkflowFrontmatterId(quotedKey, 'weekly')).toContain('id: weekly');

    // 块标量：续行随 id 一起被替换掉，不留孤立缩进行
    const block = `---\nid: |\n  report\nname: 周报\n${steps}`;
    const blockOut = rewriteWorkflowFrontmatterId(block, 'weekly');
    expect(blockOut).toContain('id: weekly');
    expect(blockOut).not.toContain('  report');
    expect(parseWorkflow(blockOut, 'weekly').ok).toBe(true);

    // 重复 id：只保留改写后的一条
    const dup = `---\nid: report\nid: report\nname: 周报\n${steps}`;
    const dupOut = rewriteWorkflowFrontmatterId(dup, 'weekly');
    expect(dupOut.match(/^id\s*:/gm)).toHaveLength(1);
    expect(parseWorkflow(dupOut, 'weekly').ok).toBe(true);

    // 没有显式 id：原样返回（解析时默认取目录名）
    const noId = `---\nname: 周报\n${steps}`;
    expect(rewriteWorkflowFrontmatterId(noId, 'weekly')).toBe(noId);
  });

  it('isWorkflowWhenTruthy：空 / false / 0 为假，其它非空为真', () => {
    for (const falsy of ['', '   ', 'false', 'FALSE', '0', ' 0 ']) {
      expect(isWorkflowWhenTruthy(falsy), falsy).toBe(false);
    }
    for (const truthy of ['completed', 'failed', '1', 'true', 'yes', '0.5']) {
      expect(isWorkflowWhenTruthy(truthy), truthy).toBe(true);
    }
  });
});
