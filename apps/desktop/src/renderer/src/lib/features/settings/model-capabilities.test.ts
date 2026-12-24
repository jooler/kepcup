import { describe, expect, it } from 'vitest';
import type { ModelCapability } from '@kepcup/shared';
import {
  DECISION_CAPABILITY,
  isModelCapabilityLocked,
  seedModelDialogCapabilities,
  toggleModelCapability,
} from './model-capabilities';

describe('编辑模型弹框的决策能力互斥', () => {
  it('打开弹框：含 decision 的异常旧数据只保留 decision，其余去重', () => {
    expect(seedModelDialogCapabilities(['decision', 'chat', 'embedding'])).toEqual(['decision']);
    expect(seedModelDialogCapabilities(['chat', 'chat', 'embedding'])).toEqual([
      'chat',
      'embedding',
    ]);
    expect(seedModelDialogCapabilities(undefined)).toEqual(['chat']);
    expect(seedModelDialogCapabilities([])).toEqual(['chat']);
  });

  it('勾选 decision：取消其他全部能力', () => {
    const current: ModelCapability[] = ['chat', 'embedding', 'tts'];
    expect(toggleModelCapability(current, DECISION_CAPABILITY, true)).toEqual(['decision']);
  });

  it('decision 已勾选时其他能力被锁定，toggle 不生效', () => {
    const current: ModelCapability[] = ['decision'];
    expect(isModelCapabilityLocked('chat', current)).toBe(true);
    expect(isModelCapabilityLocked('decision', current)).toBe(false);
    expect(toggleModelCapability(current, 'chat', true)).toEqual(['decision']);
    expect(toggleModelCapability(current, 'embedding', true)).toEqual(['decision']);
  });

  it('取消 decision 后其他能力恢复可勾选，可再加入', () => {
    const unlocked = toggleModelCapability(['decision'], DECISION_CAPABILITY, false);
    expect(unlocked).toEqual([]);
    expect(isModelCapabilityLocked('chat', unlocked)).toBe(false);
    expect(toggleModelCapability(unlocked, 'chat', true)).toEqual(['chat']);
    expect(toggleModelCapability(['chat', 'decision' as ModelCapability], 'chat', true)).toEqual([
      'decision',
    ]);
  });

  it('普通能力勾选和取消保持原有行为', () => {
    expect(toggleModelCapability(['chat'], 'embedding', true)).toEqual(['chat', 'embedding']);
    expect(toggleModelCapability(['chat', 'embedding'], 'chat', false)).toEqual(['embedding']);
    expect(toggleModelCapability(['chat'], 'chat', true)).toEqual(['chat']);
  });
});
