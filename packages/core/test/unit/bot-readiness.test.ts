import { describe, expect, it } from 'vitest';
import { botProfileSchema, isSparseBotProfile, type Bot, type BotProfile } from '@kepcup/shared';
import { hasValidBotProfile, isBotDiscoverable } from '../../src/domain/bot-readiness.js';

function botWith(setupState: Bot['setupState'], bio: string): Pick<Bot, 'setupState' | 'profile'> {
  return {
    setupState,
    profile: botProfileSchema.parse({ identity: { name: '测试员工', bio } }),
  };
}

describe('Bot 可发现性判定（有效 profile 不再依赖访谈状态）', () => {
  it('hasValidBotProfile：空壳 vs 写了任一画像字段，且与 isSparseBotProfile 同口径', () => {
    const profiles = [
      botProfileSchema.parse({}),
      botProfileSchema.parse({ identity: { name: '空壳' } }),
      botProfileSchema.parse({ identity: { name: '员工', bio: '有简介' } }),
      botProfileSchema.parse({ role: { responsibilities: '整理资料' } }),
      botProfileSchema.parse({ persona: { tone: '简洁' } }),
      botProfileSchema.parse({ boundaries: ['不要泄露隐私'] }),
    ];
    for (const profile of profiles) {
      expect(hasValidBotProfile(profile)).toBe(!isSparseBotProfile(profile));
    }
  });

  it('hasValidBotProfile：未解析 / 缺段的运行时形状按空壳防御，不抛 TypeError', () => {
    expect(hasValidBotProfile(undefined)).toBe(false);
    expect(hasValidBotProfile(null)).toBe(false);
    expect(hasValidBotProfile({} as unknown as BotProfile)).toBe(false);
    expect(hasValidBotProfile({ identity: { name: '残缺' } } as unknown as BotProfile)).toBe(false);
    expect(hasValidBotProfile({ identity: { bio: 123 } } as unknown as BotProfile)).toBe(false);
    expect(
      hasValidBotProfile({ persona: null, boundaries: ['不要泄露隐私'] } as unknown as BotProfile),
    ).toBe(true);
    expect(
      hasValidBotProfile({
        identity: null,
        persona: {},
        role: { responsibilities: '整理资料' },
        boundaries: {},
      } as unknown as BotProfile),
    ).toBe(true);
  });

  it('isBotDiscoverable：interviewing 空壳隐藏，有效 profile 的 interviewing 可发现', () => {
    expect(isBotDiscoverable(botWith('interviewing', ''))).toBe(false);
    expect(isBotDiscoverable(botWith('interviewing', '已经写下定位'))).toBe(true);
    expect(isBotDiscoverable(botWith(null, ''))).toBe(true);
    expect(isBotDiscoverable(botWith(undefined, '有简介'))).toBe(true);
    expect(
      isBotDiscoverable({
        setupState: 'interviewing',
        profile: undefined as unknown as Bot['profile'],
      }),
    ).toBe(false);
  });
});
