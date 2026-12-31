import {
  allowedInputsForInstance,
  allowedOutputsForInstance,
  isModelInput,
  isModelOutput,
  migrateLegacyModel,
  MODEL_INPUT_VALUES,
  MODEL_OUTPUT_VALUES,
  type ModelInput,
  type ModelIoInstanceLike,
  type ModelOutput,
} from '@kepcup/shared';

/**
 * 模型编辑弹框的输入 / 输出两区草稿逻辑（docs/design/16-capability-models.md）：
 * 唯一事实源是 `input`（文本 / 图片 / 视频 / 音频）与 `output`（文本 / 图片 / 视频 /
 * 音频 / 实时语音 / 向量 / 重排 / 决策）两区声明，不再写 `capabilities`；判定与允许集
 * 全部复用 shared `model-io.ts`，本文件只做弹框草稿态的归一与勾选。
 */

/** 决策模型输出：与其他输出互斥，只能单独声明。 */
export const DECISION_OUTPUT = 'decision' as const satisfies ModelOutput;

/** 实时语音输出：与其他输出互斥，只能单独声明（不与决策混选）。 */
export const REALTIME_OUTPUT = 'realtime' as const satisfies ModelOutput;

function exclusiveOutputOf(values: readonly ModelOutput[]): ModelOutput | undefined {
  return values.find((value) => value === DECISION_OUTPUT || value === REALTIME_OUTPUT);
}

/** 模型形状的最小面（登记模型 / ProviderInfo 投影 / 旧 capabilities 数据）。 */
export interface ModelIoLike {
  input?: readonly string[];
  output?: readonly string[];
  /** 旧形状（仅兼容迁移）。 */
  capabilities?: readonly string[];
}

/** 弹框两区草稿。 */
export interface ModelIoDraft {
  input: ModelInput[];
  output: ModelOutput[];
}

function toInputs(values: readonly unknown[] | undefined): ModelInput[] {
  const present = new Set((values ?? []).filter(isModelInput));
  return MODEL_INPUT_VALUES.filter((value) => present.has(value));
}

function toOutputs(values: readonly unknown[] | undefined): ModelOutput[] {
  const present = new Set((values ?? []).filter(isModelOutput));
  return MODEL_OUTPUT_VALUES.filter((value) => present.has(value));
}

/** 历史异常混合输出（如 `['decision', 'text']`）按互斥类型优先归一（决策优先，其次实时语音）。 */
function normalizeOutputs(values: readonly unknown[] | undefined): ModelOutput[] {
  const output = toOutputs(values);
  const exclusive = exclusiveOutputOf(output);
  return exclusive !== undefined ? [exclusive] : output;
}

/** 归一模型的输入 / 输出两区（旧 capabilities 形状经 shared 幂等迁移；缺省文本/文本）。 */
export function normalizeModelIo(model?: ModelIoLike | null): ModelIoDraft {
  if (model === undefined || model === null) return { input: ['text'], output: ['text'] };
  if (Array.isArray(model.input) && Array.isArray(model.output)) {
    const input = toInputs(model.input);
    const output = normalizeOutputs(model.output);
    return {
      input: input.length > 0 ? input : ['text'],
      output: output.length > 0 ? output : ['text'],
    };
  }
  const migrated = migrateLegacyModel(model) as { input?: unknown; output?: unknown };
  const input = toInputs(Array.isArray(migrated.input) ? migrated.input : undefined);
  const output = normalizeOutputs(Array.isArray(migrated.output) ? migrated.output : undefined);
  return {
    input: input.length > 0 ? input : ['text'],
    output: output.length > 0 ? output : ['text'],
  };
}

/** 打开编辑弹框时从已存模型播种草稿（null = 新增：仅文本输入 / 文本输出）。 */
export function seedModelDialogIo(model?: ModelIoLike | null): ModelIoDraft {
  return normalizeModelIo(model);
}

/** 弹框允许的输入选项：所有实例放开四选项（视频 / 音频输入当前仅元数据）。 */
export function modelDialogInputs(instance?: ModelIoInstanceLike | null): ModelInput[] {
  return allowedInputsForInstance(instance ?? undefined);
}

/** 弹框允许的输出选项：按实例适配器收口（见 shared allowedOutputsForInstance）。 */
export function modelDialogOutputs(instance?: ModelIoInstanceLike | null): ModelOutput[] {
  return allowedOutputsForInstance(instance ?? undefined);
}

/** 勾选 / 取消输入类型（输入区独立于输出，无互斥）。 */
export function toggleModelInput(
  current: readonly ModelInput[],
  value: ModelInput,
  checked: boolean,
): ModelInput[] {
  if (checked) return toInputs([...current, value]);
  return toInputs(current.filter((entry) => entry !== value));
}

/** 互斥输出（决策 / 实时语音）已勾选时，其他输出都锁定不可勾选（互斥项本身仍可取消勾选）。 */
export function isModelOutputLocked(current: readonly ModelOutput[], value: ModelOutput): boolean {
  const exclusive = exclusiveOutputOf(current);
  return exclusive !== undefined && value !== exclusive;
}

/** 勾选 / 取消输出类型：勾选「决策」或「实时语音」会清空其他全部输出；勾选期间其他输出锁定。 */
export function toggleModelOutput(
  current: readonly ModelOutput[],
  value: ModelOutput,
  checked: boolean,
): ModelOutput[] {
  if (value === DECISION_OUTPUT || value === REALTIME_OUTPUT) {
    return checked ? [value] : toOutputs(current.filter((entry) => entry !== value));
  }
  if (isModelOutputLocked(current, value)) return toOutputs(current);
  return checked
    ? toOutputs([...current, value])
    : toOutputs(current.filter((entry) => entry !== value));
}

/** 保存前校验（与 shared modelIoIssues 同口径，返回 i18n key 后缀）。 */
export type ModelIoIssue =
  'inputRequired' | 'outputRequired' | 'decisionExclusive' | 'realtimeExclusive';

export function modelDialogIssues(
  input: readonly ModelInput[],
  output: readonly ModelOutput[],
): ModelIoIssue[] {
  const issues: ModelIoIssue[] = [];
  if (input.length === 0) issues.push('inputRequired');
  if (output.length === 0) issues.push('outputRequired');
  if (
    output.length > 0 &&
    output.includes(DECISION_OUTPUT) &&
    output.some((value) => value !== DECISION_OUTPUT)
  ) {
    issues.push('decisionExclusive');
  }
  if (
    output.length > 0 &&
    output.includes(REALTIME_OUTPUT) &&
    output.some((value) => value !== REALTIME_OUTPUT)
  ) {
    issues.push('realtimeExclusive');
  }
  return issues;
}
