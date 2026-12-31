import { describe, expect, it } from 'vitest';
import {
  allowedInputsForInstance,
  allowedOutputsForInstance,
  CAPABILITY_SETTING_IDS,
  capabilityModelsSchema,
  deriveCapabilities,
  getSettingItem,
  isChatModel,
  matchesCapabilitySlot,
  migrateLegacyModel,
  modelCapabilitySchema,
  normalizeModelCapabilities,
  providerModelSchema,
  settingsSchema,
  type ModelInput,
  type ModelOutput,
} from '../../src/index.js';

/** 决策模型能力（decision）与输入 / 输出两区模型（docs/design/16-capability-models.md）。 */
describe('决策模型能力（decision）', () => {
  it('modelCapabilitySchema 接受 decision', () => {
    expect(modelCapabilitySchema.parse('decision')).toBe('decision');
  });

  it('providerModelSchema 接受 input/output 两区声明，并拒绝 decision 与其他输出混合', () => {
    const decisionOnly = providerModelSchema.parse({
      id: 'd1',
      input: ['text', 'image'],
      output: ['decision'],
    });
    expect(decisionOnly.input).toEqual(['text', 'image']);
    expect(decisionOnly.output).toEqual(['decision']);
    expect('capabilities' in decisionOnly).toBe(false);

    const mixed = providerModelSchema.safeParse({
      id: 'd1',
      input: ['text'],
      output: ['decision', 'text'],
    });
    expect(mixed.success).toBe(false);
    if (!mixed.success) {
      expect(mixed.error.issues.some((issue) => issue.message.includes('互斥'))).toBe(true);
    }

    // output 必填（新形状不再默认补 chat）。
    expect(providerModelSchema.safeParse({ id: 'd1', input: ['text'] }).success).toBe(false);
  });

  it('providerModelSchema 兼容旧 capabilities 形状（读路径迁移，幂等）', () => {
    const migrated = providerModelSchema.parse({
      id: 'd1',
      capabilities: ['decision'],
      input: ['text', 'image'],
    });
    expect(migrated.input).toEqual(['text', 'image']);
    expect(migrated.output).toEqual(['decision']);
    expect('capabilities' in migrated).toBe(false);

    const legacyChat = providerModelSchema.parse({ id: 'm1', capabilities: ['chat'] });
    expect(legacyChat.input).toEqual(['text']);
    expect(legacyChat.output).toEqual(['text']);
  });

  it('normalizeModelCapabilities：含 decision 时只保留 decision，其余原样（legacy helper）', () => {
    expect(normalizeModelCapabilities(['chat', 'decision'])).toEqual(['decision']);
    expect(normalizeModelCapabilities(['decision'])).toEqual(['decision']);
    expect(normalizeModelCapabilities(['chat', 'embedding'])).toEqual(['chat', 'embedding']);
  });

  it('settingsSchema 的 capabilityModels 默认含 decision，可解析已存配置', () => {
    expect(settingsSchema.parse({}).capabilityModels.decision).toBeNull();
    expect(capabilityModelsSchema.parse({}).decision).toBeNull();
    const settings = settingsSchema.parse({
      capabilityModels: { decision: { provider: 'deepseek', model: 'deepseek-v4' } },
    });
    expect(settings.capabilityModels.decision).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4',
    });
  });

  it('设置目录登记 capability.decision 能力槽位条目', () => {
    expect(CAPABILITY_SETTING_IDS.decision).toBe('capability.decision');
    const decisionItem = getSettingItem('capability.decision');
    expect(decisionItem?.title).toBe('决策模型');
    expect(decisionItem?.store).toEqual({
      kind: 'settings',
      paths: ['capabilityModels.decision'],
    });
    expect(decisionItem?.card).toBe('capability-model');
  });
});

describe('输入 / 输出两区谓词（matchesCapabilitySlot / deriveCapabilities）', () => {
  const slot = (
    slotName: Parameters<typeof matchesCapabilitySlot>[0],
    input: ModelInput[],
    output: ModelOutput[],
  ) => matchesCapabilitySlot(slotName, input, output);

  it('按输入条件 ∧ 输出条件判定各能力槽位', () => {
    expect(slot('chat', ['text'], ['text'])).toBe(true);
    expect(slot('chat', ['image'], ['text'])).toBe(false);
    expect(slot('multimodal', ['text', 'image'], ['text'])).toBe(true);
    expect(slot('multimodal', ['text', 'image'], ['decision'])).toBe(false);
    expect(slot('decision', ['text', 'image'], ['decision'])).toBe(true);
    expect(slot('embedding', ['text', 'image'], ['vector'])).toBe(true);
    expect(slot('rerank', ['text'], ['rerank'])).toBe(true);
    expect(slot('asr', ['audio'], ['text'])).toBe(true);
    expect(slot('asr', ['audio'], ['audio'])).toBe(false);
    expect(slot('tts', ['text'], ['audio'])).toBe(true);
    expect(isChatModel(['text'], ['text'])).toBe(true);
    expect(isChatModel(['text'], ['vector'])).toBe(false);
  });

  it('deriveCapabilities 只派生满足谓词的能力，决策模型只得到 decision', () => {
    expect(deriveCapabilities(['text', 'image'], ['decision'])).toEqual(['decision']);
    expect(deriveCapabilities(['text', 'image'], ['text'])).toEqual(['chat', 'multimodal']);
    expect(deriveCapabilities(['text', 'image'], ['vector'])).toEqual(['embedding']);
    expect(deriveCapabilities(['audio'], ['text'])).toEqual(['asr']);
    expect(deriveCapabilities(['text'], ['audio'])).toEqual(['tts']);
  });
});

describe('migrateLegacyModel 旧 capabilities → input / output', () => {
  const migrate = (raw: Record<string, unknown>) =>
    migrateLegacyModel({ id: 'm', ...raw }) as Record<string, unknown>;

  it('按映射表迁移各能力并保持幂等', () => {
    expect(migrate({ capabilities: ['chat'] })).toMatchObject({
      input: ['text'],
      output: ['text'],
    });
    expect(migrate({ capabilities: ['chat'], input: ['text', 'image'] })).toMatchObject({
      input: ['text', 'image'],
      output: ['text'],
    });
    expect(migrate({ capabilities: ['multimodal'] })).toMatchObject({
      input: ['text', 'image'],
      output: ['text'],
    });
    expect(migrate({ capabilities: ['embedding'], input: ['text', 'image'] })).toMatchObject({
      input: ['text', 'image'],
      output: ['vector'],
    });
    expect(migrate({ capabilities: ['rerank'] })).toMatchObject({
      input: ['text'],
      output: ['rerank'],
    });
    expect(migrate({ capabilities: ['asr'] })).toMatchObject({
      input: ['audio'],
      output: ['text'],
    });
    expect(migrate({ capabilities: ['tts'] })).toMatchObject({
      input: ['text'],
      output: ['audio'],
    });
    expect(migrate({ capabilities: ['decision'], input: ['text', 'image'] })).toMatchObject({
      input: ['text', 'image'],
      output: ['decision'],
    });
    expect(migrate({ capabilities: ['image'] })).toMatchObject({
      input: ['text'],
      output: ['image'],
    });
    const once = migrate({ capabilities: ['chat'], input: ['text'] });
    expect('capabilities' in once).toBe(false);
    expect(migrateLegacyModel(once)).toBe(once);
  });

  it('旧混合异常组合按决策优先归一化，不崩溃', () => {
    expect(migrate({ capabilities: ['chat', 'decision', 'embedding'] })).toMatchObject({
      input: ['text'],
      output: ['decision'],
    });
    expect(migrate({ capabilities: ['chat', 'embedding'] })).toMatchObject({
      input: ['text'],
      output: ['text', 'vector'],
    });
    expect(migrate({ capabilities: ['chat'], input: ['text', 'image'] })).toMatchObject({
      input: ['text', 'image'],
      output: ['text'],
    });
  });
});

describe('弹框允许集', () => {
  it('所有实例输入含 video / audio；输出按适配器能力收口', () => {
    for (const instance of [
      undefined,
      { builtinCatalog: true },
      { vendor: 'dashscope' },
      { vendor: 'volcengine' },
      { api: 'anthropic-messages' },
      { api: 'openai-completions' },
    ]) {
      expect(allowedInputsForInstance(instance)).toEqual(['text', 'image', 'video', 'audio']);
    }
    expect(allowedOutputsForInstance({ builtinCatalog: true })).toEqual(['text', 'decision']);
    expect(allowedOutputsForInstance({ vendor: 'dashscope' })).toContain('rerank');
    expect(allowedOutputsForInstance({ vendor: 'volcengine' })).not.toContain('rerank');
    expect(allowedOutputsForInstance({ api: 'anthropic-messages' })).toEqual(['text', 'decision']);
    expect(allowedOutputsForInstance({ api: 'openai-completions' })).toEqual([
      'text',
      'vector',
      'audio',
      'decision',
    ]);
  });
});

describe('实时语音能力（realtime）', () => {
  const slot = (
    slotName: Parameters<typeof matchesCapabilitySlot>[0],
    input: ModelInput[],
    output: ModelOutput[],
  ) => matchesCapabilitySlot(slotName, input, output);

  it('capabilityModelsSchema 含 realtime 槽位，可保存并校验配置', () => {
    expect(capabilityModelsSchema.parse({}).realtime).toBeNull();
    const settings = settingsSchema.parse({
      capabilityModels: { realtime: { provider: 'dashscope', model: 'qwen-audio-4-live' } },
    });
    expect(settings.capabilityModels.realtime).toEqual({
      provider: 'dashscope',
      model: 'qwen-audio-4-live',
    });
    expect(CAPABILITY_SETTING_IDS.realtime).toBe('capability.realtime');
    expect(getSettingItem('capability.realtime')?.store).toEqual({
      kind: 'settings',
      paths: ['capabilityModels.realtime'],
    });
  });

  it('谓词：output∋realtime 匹配 realtime，且不落进 chat / tts / asr', () => {
    expect(slot('realtime', ['text', 'audio'], ['realtime'])).toBe(true);
    expect(slot('chat', ['text', 'audio'], ['realtime'])).toBe(false);
    expect(slot('tts', ['text', 'audio'], ['realtime'])).toBe(false);
    expect(slot('asr', ['text', 'audio'], ['realtime'])).toBe(false);
    expect(slot('realtime', ['text'], ['text'])).toBe(false);
    expect(deriveCapabilities(['text', 'audio'], ['realtime'])).toEqual(['realtime']);
  });

  it('providerModelSchema 接受纯 realtime 输出，拒绝 realtime 与其它输出混合', () => {
    const pure = providerModelSchema.parse({
      id: 'qwen-audio-4-live',
      input: ['text', 'audio'],
      output: ['realtime'],
    });
    expect(pure.output).toEqual(['realtime']);
    const mixed = providerModelSchema.safeParse({
      id: 'qwen-audio-4-live',
      input: ['text', 'audio'],
      output: ['realtime', 'audio'],
    });
    expect(mixed.success).toBe(false);
    if (!mixed.success) {
      expect(mixed.error.issues.some((issue) => issue.message.includes('互斥'))).toBe(true);
    }
  });

  it('allowedOutputsForInstance：仅 dashscope 开放 realtime 输出', () => {
    expect(allowedOutputsForInstance({ vendor: 'dashscope' })).toContain('realtime');
    expect(allowedOutputsForInstance({ vendor: 'volcengine' })).not.toContain('realtime');
    expect(allowedOutputsForInstance({ api: 'openai-completions' })).not.toContain('realtime');
    expect(allowedOutputsForInstance({ builtinCatalog: true })).not.toContain('realtime');
  });
});
