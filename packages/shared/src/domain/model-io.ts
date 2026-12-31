import type { ModelCapability } from './vendors.js';

/**
 * 模型能力的「输入支持 / 输出支持」两区模型（docs/design/16-capability-models.md）。
 *
 * 能力槽位（对话 / 向量 / 重排 / 图片理解 / 语音识别 / 语音合成 / 实时语音 / 决策）不再是
 * 模型上互斥的枚举标签，而是由模型声明的输入能力与输出能力共同派生的谓词：
 * - 对话 = 输入含 text ∧ 输出含 text
 * - 图片理解 = 输入含 image ∧ 输出含 text
 * - 决策 = 输出含 decision（决策模型不输出文本）
 * - 向量 = 输出含 vector；重排 = 输出含 rerank；语音合成 = 输出含 audio；
 *   语音识别 = 输入含 audio ∧ 输出含 text；
 *   实时语音 = 输出含 realtime（双向流式，单独声明，与其它输出互斥）。
 */

export const MODEL_INPUT_VALUES = ['text', 'image', 'video', 'audio'] as const;
export type ModelInput = (typeof MODEL_INPUT_VALUES)[number];

export const MODEL_OUTPUT_VALUES = [
  'text',
  'image',
  'video',
  'audio',
  'realtime',
  'vector',
  'rerank',
  'decision',
] as const;

/** 只能单独声明的输出类型（与其它输出互斥）：决策 / 实时语音。 */
export const EXCLUSIVE_MODEL_OUTPUTS = ['decision', 'realtime'] as const;
export type ExclusiveModelOutput = (typeof EXCLUSIVE_MODEL_OUTPUTS)[number];
export type ModelOutput = (typeof MODEL_OUTPUT_VALUES)[number];

/** 决策模型可用的协议 id（`auto` 表示按实例 / 内置目录推断）。 */
export const KNOWN_DECISION_PROTOCOLS = [
  'typesafe-system-one',
  'openai-decisions',
  'cloudflare-workers-ai-system-one',
  'pi-decision',
  'llama-cpp-classify',
  'chat-json',
] as const;
export type KnownDecisionProtocol = (typeof KNOWN_DECISION_PROTOCOLS)[number];
export type DecisionApi = 'auto' | KnownDecisionProtocol | (string & {});

export const MODEL_CAPABILITY_SLOT_KEYS = [
  'chat',
  'embedding',
  'rerank',
  'multimodal',
  'decision',
  'tts',
  'asr',
  'realtime',
] as const;

export function isModelInput(value: unknown): value is ModelInput {
  return typeof value === 'string' && (MODEL_INPUT_VALUES as readonly string[]).includes(value);
}

export function isModelOutput(value: unknown): value is ModelOutput {
  return typeof value === 'string' && (MODEL_OUTPUT_VALUES as readonly string[]).includes(value);
}

function uniqueInOrder<T extends string>(values: readonly T[], order: readonly T[]): T[] {
  const set = new Set(values);
  return order.filter((value) => set.has(value));
}

function hasInput(values: readonly ModelInput[] | undefined, input: ModelInput): boolean {
  return values?.includes(input) === true;
}

function hasOutput(values: readonly ModelOutput[] | undefined, output: ModelOutput): boolean {
  return values?.includes(output) === true;
}

/**
 * 能力槽位匹配谓词（三端共用唯一判定）：
 * - chat：input∋text ∧ output∋text
 * - embedding：output∋vector
 * - rerank：output∋rerank
 * - multimodal：input∋image ∧ output∋text（决策模型输出 decision，不匹配）
 * - asr：input∋audio ∧ output∋text
 * - tts：output∋audio
 * - realtime：output∋realtime（实时语音模型单独声明 output=['realtime']，
 *   因此天然不落进 chat / tts / asr 等候选）
 * - decision：output∋decision
 * - image / video（插件条目能力）：output∋image / video
 */
export function matchesCapabilitySlot(
  slot: ModelCapability,
  input: readonly ModelInput[] | undefined,
  output: readonly ModelOutput[] | undefined,
): boolean {
  switch (slot) {
    case 'chat':
      return hasInput(input, 'text') && hasOutput(output, 'text');
    case 'embedding':
      return hasOutput(output, 'vector');
    case 'rerank':
      return hasOutput(output, 'rerank');
    case 'multimodal':
      return hasInput(input, 'image') && hasOutput(output, 'text');
    case 'decision':
      return hasOutput(output, 'decision');
    case 'tts':
      return hasOutput(output, 'audio');
    case 'asr':
      return hasInput(input, 'audio') && hasOutput(output, 'text');
    case 'realtime':
      return hasOutput(output, 'realtime');
    case 'image':
      return hasOutput(output, 'image');
    case 'video':
      return hasOutput(output, 'video');
    default:
      return false;
  }
}

/** 对话模型：能吃文本并输出文本。 */
export function isChatModel(
  input: readonly ModelInput[] | undefined,
  output: readonly ModelOutput[] | undefined,
): boolean {
  return matchesCapabilitySlot('chat', input, output);
}

const DERIVED_CAPABILITY_ORDER: readonly ModelCapability[] = [
  'chat',
  'embedding',
  'rerank',
  'multimodal',
  'decision',
  'image',
  'tts',
  'asr',
  'realtime',
  'video',
];

/** 从两区声明派生旧消费方使用的 `capabilities` 只读视图（按固定顺序，不重复）。 */
export function deriveCapabilities(
  input: readonly ModelInput[] | undefined,
  output: readonly ModelOutput[] | undefined,
): ModelCapability[] {
  const derived: ModelCapability[] = [];
  for (const capability of DERIVED_CAPABILITY_ORDER) {
    if (matchesCapabilitySlot(capability, input, output)) derived.push(capability);
  }
  return derived;
}

/** 两区声明自身的合法性校验（写入 / 解析共用）：输出含 decision 时不得再含其它输出。 */
export function modelIoIssues(
  input: readonly ModelInput[],
  output: readonly ModelOutput[],
): string[] {
  const issues: string[] = [];
  if (input.length === 0) issues.push('输入类型至少选择 1 项');
  if (output.length === 0) issues.push('输出类型至少选择 1 项');
  if (
    output.length > 0 &&
    output.includes('decision') &&
    output.some((value) => value !== 'decision')
  ) {
    issues.push('「决策模型」与其他输出类型互斥，只能单独作为输出');
  }
  if (
    output.length > 0 &&
    output.includes('realtime') &&
    output.some((value) => value !== 'realtime')
  ) {
    issues.push('「实时语音」与其他输出类型互斥，只能单独作为输出');
  }
  return issues;
}

/** 旧 `capabilities` → 两区声明的映射（仅用于存量数据迁移，幂等）。 */
export function migrateLegacyModel(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const row = raw as Record<string, unknown>;
  const hasOutputArray = Array.isArray(row.output);
  const hasInputArray = Array.isArray(row.input);
  const hasCapabilities = 'capabilities' in row;

  if (hasOutputArray && !hasCapabilities) {
    if (hasInputArray) return raw;
    const outputs = Array.isArray(row.output) ? row.output : [];
    return { ...row, input: outputs.includes('realtime') ? ['text', 'audio'] : ['text'] };
  }
  if (hasOutputArray && hasCapabilities) {
    // 新形状已存在：只丢掉 legacy `capabilities` 字段。
    const { capabilities: _legacy, ...rest } = row;
    if (hasInputArray) return rest;
    return { ...rest, input: ['text'] };
  }

  const legacyInput = Array.isArray(row.input)
    ? uniqueInOrder(row.input.filter(isModelInput), MODEL_INPUT_VALUES)
    : [];
  const rawCapabilities = Array.isArray(row.capabilities)
    ? row.capabilities.filter((cap): cap is ModelCapability => typeof cap === 'string')
    : [];
  const capabilities: ModelCapability[] = rawCapabilities.length > 0 ? rawCapabilities : ['chat'];
  const { capabilities: _legacy, ...rest } = row;

  // 旧的「决策优先」归一化：只要声明了 decision，就按决策模型处理。
  if (capabilities.includes('decision')) {
    const input = legacyInput.length > 0 ? legacyInput : (['text'] as ModelInput[]);
    return { ...rest, input, output: ['decision'] };
  }

  const inputs = new Set<ModelInput>();
  const outputs = new Set<ModelOutput>();
  for (const capability of capabilities) {
    switch (capability) {
      case 'chat':
        inputs.add('text');
        if (legacyInput.includes('image')) inputs.add('image');
        outputs.add('text');
        break;
      case 'multimodal':
        inputs.add('text');
        inputs.add('image');
        outputs.add('text');
        break;
      case 'embedding':
        if (legacyInput.length > 0) for (const value of legacyInput) inputs.add(value);
        else inputs.add('text');
        outputs.add('vector');
        break;
      case 'rerank':
        inputs.add('text');
        outputs.add('rerank');
        break;
      case 'asr':
        inputs.add('audio');
        outputs.add('text');
        break;
      case 'tts':
        inputs.add('text');
        outputs.add('audio');
        break;
      case 'realtime':
        inputs.add('text');
        inputs.add('audio');
        outputs.add('realtime');
        break;
      case 'image':
        inputs.add('text');
        outputs.add('image');
        break;
      case 'video':
        inputs.add('text');
        outputs.add('video');
        break;
      default:
        break;
    }
  }
  if (inputs.size === 0) inputs.add('text');
  if (outputs.size === 0) outputs.add('text');
  return {
    ...rest,
    input: uniqueInOrder([...inputs], MODEL_INPUT_VALUES),
    output: uniqueInOrder([...outputs], MODEL_OUTPUT_VALUES),
  };
}

/** 实例形状的最小子集（避免与 providerInstanceSchema 形成运行时循环依赖）。 */
export interface ModelIoInstanceLike {
  builtinCatalog?: boolean;
  vendor?: string | null;
  api?: string;
}

/**
 * 弹框允许的输入选项：输入区完全放开（video/audio 当前仅作元数据，
 * 运行时暂未接入，桌面端 UI 会标注）。
 */
export function allowedInputsForInstance(_instance?: ModelIoInstanceLike): ModelInput[] {
  return [...MODEL_INPUT_VALUES];
}

/**
 * 弹框允许的输出选项（按实际适配器能力收口，不放开无适配器的组合）：
 * - pi 内置目录实例：文本（classifier 模型为决策）；
 * - 阿里云百炼 / 火山方舟：各描述符能力矩阵对应的输出；
 * - Anthropic 协议端点：文本 / 决策；
 * - 其余自定义 OpenAI 兼容端点：文本 / 决策 / 向量 / 语音。
 * 图像 / 视频生成不走供应商模型能力（由能力模型插件条目提供）。
 */
export function allowedOutputsForInstance(instance?: ModelIoInstanceLike): ModelOutput[] {
  if (instance?.builtinCatalog === true) return ['text', 'decision'];
  if (instance?.vendor === 'dashscope')
    return ['text', 'vector', 'rerank', 'audio', 'realtime', 'decision'];
  if (instance?.vendor === 'volcengine') return ['text', 'vector', 'decision'];
  if (instance?.api === 'anthropic-messages') return ['text', 'decision'];
  return ['text', 'vector', 'audio', 'decision'];
}
