import { describe, expect, it } from 'vitest';
import type { WorkflowInputSummary } from '@kepcup/shared';
import { collectWorkflowInputs, initialWorkflowFormValues } from './workflow-form';

/**
 * 右栏工作流「运行」参数表单的纯逻辑（D74，docs/design/74-bot-workflows.md §3.5.3）：
 * 初始值、留空语义（必填报错 / 非必填不传由服务端套默认）、数字与布尔转换。
 */

function input(overrides: Partial<WorkflowInputSummary> = {}): WorkflowInputSummary {
  return {
    name: 'week',
    type: 'string',
    description: '',
    required: false,
    ...overrides,
  };
}

describe('initialWorkflowFormValues', () => {
  it('默认值预填：字符串 / 数字转字符串，布尔取声明默认或 false', () => {
    const values = initialWorkflowFormValues([
      input({ name: 'week', default: '2026-W01' }),
      input({ name: 'count', type: 'number', default: 3 }),
      input({ name: 'dry', type: 'boolean', default: true }),
      input({ name: 'force', type: 'boolean' }),
      input({ name: 'out', required: true }),
    ]);
    expect(values).toEqual({
      week: '2026-W01',
      count: '3',
      dry: true,
      force: false,
      out: '',
    });
  });
});

describe('collectWorkflowInputs', () => {
  it('无参数声明 → 空 inputs', () => {
    expect(collectWorkflowInputs([], {})).toEqual({ ok: true, inputs: {} });
  });

  it('字符串 / 数字 / 布尔按声明转换；数字去空白并校验有限数', () => {
    const decls = [
      input({ name: 'week' }),
      input({ name: 'count', type: 'number' }),
      input({ name: 'dry', type: 'boolean' }),
    ];
    expect(collectWorkflowInputs(decls, { week: ' 2026-W01 ', count: ' 12 ', dry: true })).toEqual({
      ok: true,
      inputs: { week: '2026-W01', count: 12, dry: true },
    });
    expect(collectWorkflowInputs(decls, { week: 'x', count: '1.5', dry: false })).toEqual({
      ok: true,
      inputs: { week: 'x', count: 1.5, dry: false },
    });
    expect(collectWorkflowInputs(decls, { week: 'x', count: 'abc', dry: true })).toEqual({
      ok: false,
      field: 'count',
      reason: 'invalid-number',
    });
  });

  it('必填留空报 required；非必填留空不传（服务端套用默认值 / 类型默认）', () => {
    const decls = [
      input({ name: 'out', required: true }),
      input({ name: 'note', required: false }),
      input({ name: 'count', type: 'number', required: false }),
      input({ name: 'dry', type: 'boolean' }),
    ];
    expect(collectWorkflowInputs(decls, { out: '  ', note: '', count: '', dry: false })).toEqual({
      ok: false,
      field: 'out',
      reason: 'required',
    });
    expect(collectWorkflowInputs(decls, { out: 'dir', note: ' ', count: '', dry: false })).toEqual({
      ok: true,
      inputs: { out: 'dir', dry: false },
    });
  });

  it('必填非字符串类型留空同样报 required（布尔始终有值不触发）', () => {
    const decls = [input({ name: 'count', type: 'number', required: true })];
    expect(collectWorkflowInputs(decls, { count: '' })).toEqual({
      ok: false,
      field: 'count',
      reason: 'required',
    });
    expect(collectWorkflowInputs(decls, { count: '0' })).toEqual({
      ok: true,
      inputs: { count: 0 },
    });
  });

  it('表单缺键按留空处理（旧表单值 / 动态新增声明不误传）', () => {
    const decls = [input({ name: 'required_str', required: true }), input({ name: 'opt_str' })];
    expect(collectWorkflowInputs(decls, {})).toEqual({
      ok: false,
      field: 'required_str',
      reason: 'required',
    });
    expect(collectWorkflowInputs([input({ name: 'opt_str' })], {})).toEqual({
      ok: true,
      inputs: {},
    });
  });
});
