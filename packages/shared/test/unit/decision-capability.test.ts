import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_SETTING_IDS,
  capabilityModelsSchema,
  getSettingItem,
  modelCapabilitySchema,
  normalizeModelCapabilities,
  providerModelSchema,
  settingsSchema,
} from '../../src/index.js';

/** 决策模型能力（decision）：声明与其它能力互斥，设置目录有独立能力槽位条目。 */
describe('决策模型能力（decision）', () => {
  it('modelCapabilitySchema 接受 decision', () => {
    expect(modelCapabilitySchema.parse('decision')).toBe('decision');
  });

  it('providerModelSchema 允许单独声明 decision，拒绝与其他能力混合', () => {
    const decisionOnly = providerModelSchema.parse({ id: 'd1', capabilities: ['decision'] });
    expect(decisionOnly.capabilities).toEqual(['decision']);
    for (const capabilities of [
      ['decision', 'chat'],
      ['chat', 'decision', 'embedding'],
    ]) {
      const result = providerModelSchema.safeParse({ id: 'd1', capabilities });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((issue) => issue.message.includes('互斥'))).toBe(true);
      }
    }
  });

  it('normalizeModelCapabilities：含 decision 时只保留 decision，其余原样', () => {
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
