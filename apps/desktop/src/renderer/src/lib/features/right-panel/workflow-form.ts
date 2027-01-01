import type { WorkflowInputSummary, WorkflowInputValue } from '@kepcup/shared';

/**
 * 右栏工作流「运行」参数表单的纯逻辑（node 环境可测）：按 inputs 声明生成初始
 * 表单值、把表单字符串 / 布尔值收敛成 `workflows.run` 的 `inputs` 负载。
 *
 * 与 core 的 `resolveInputs` 口径对齐：
 * - boolean 始终显式传布尔值；
 * - string / number 留空时：必填报错；非必填则**不传**（由服务端套用默认值 /
 *   类型默认，而不在前端自行填充），有 `default` 的字段初始值已预填。
 */

/** 表单里单个输入的值：文本 / 数字统一按字符串编辑，布尔用开关。 */
export type WorkflowFormValue = string | boolean;

export type WorkflowFormValues = Record<string, WorkflowFormValue>;

/** 按 inputs 声明生成初始表单值：默认值预填，布尔缺省 false，其余空串。 */
export function initialWorkflowFormValues(
  inputs: readonly WorkflowInputSummary[],
): WorkflowFormValues {
  const values: WorkflowFormValues = {};
  for (const input of inputs) {
    if (input.type === 'boolean') {
      values[input.name] = typeof input.default === 'boolean' ? input.default : false;
      continue;
    }
    values[input.name] = input.default === undefined ? '' : String(input.default);
  }
  return values;
}

export type WorkflowFormResult =
  | { readonly ok: true; readonly inputs: Record<string, WorkflowInputValue> }
  | { readonly ok: false; readonly field: string; readonly reason: 'required' | 'invalid-number' };

/** 校验并收集表单值成 `workflows.run` 的 `inputs`。 */
export function collectWorkflowInputs(
  inputs: readonly WorkflowInputSummary[],
  values: Readonly<WorkflowFormValues>,
): WorkflowFormResult {
  const collected: Record<string, WorkflowInputValue> = {};
  for (const input of inputs) {
    const raw = values[input.name];
    if (input.type === 'boolean') {
      collected[input.name] = raw === true;
      continue;
    }
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (text === '') {
      if (input.required) return { ok: false, field: input.name, reason: 'required' };
      // 留空 = 不传，服务端按声明默认值 / 类型默认补齐。
      continue;
    }
    if (input.type === 'number') {
      const parsed = Number(text);
      if (!Number.isFinite(parsed)) {
        return { ok: false, field: input.name, reason: 'invalid-number' };
      }
      collected[input.name] = parsed;
      continue;
    }
    collected[input.name] = text;
  }
  return { ok: true, inputs: collected };
}
