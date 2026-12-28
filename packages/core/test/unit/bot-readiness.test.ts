import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot } from '@kepcup/shared';
import { hasValidBotProfile, isBotDiscoverable } from '../../src/domain/bot-readiness.js';

function botWith(setupState: Bot['setupState'], bio: string): Pick<Bot, 'setupState' | 'profile'> {
  return {
    setupState,
    profile: botProfileSchema.parse({ identity: { name: '测试员工', bio } }),
  };
}

describe('Bot 可发现性判定（有效 profile 不再依赖访谈状态）', () => {
  it('hasValidBotProfile：空壳 vs 写了任一画像字段', () => {
    expect(hasValidBotProfile(botProfileSchema.parse({}))).toBe(false);
    expect(hasValidBotProfile(botProfileSchema.parse({ identity: { name: '空壳' } }))).toBe(false);
    expect(
      hasValidBotProfile(botProfileSchema.parse({ identity: { name: '员工', bio: '有简介' } })),
    ).toBe(true);
    expect(
      hasValidBotProfile(botProfileSchema.parse({ role: { responsibilities: '整理资料' } })),
    ).toBe(true);
  });

  it('isBotDiscoverable：interviewing 空壳隐藏，有效 profile 的 interviewing 可发现', () => {
    expect(isBotDiscoverable(botWith('interviewing', ''))).toBe(false);
    expect(isBotDiscoverable(botWith('interviewing', '已经写下定位'))).toBe(true);
    expect(isBotDiscoverable(botWith(null, ''))).toBe(true);
    expect(isBotDiscoverable(botWith(undefined, '有简介'))).toBe(true);
  });
});
