import { describe, expect, it } from 'vitest';
import {
  botProfileSchema,
  isSparseBotProfile,
  type Bot,
  type BotProfile,
  type Message,
} from '@kepcup/shared';
import {
  hasValidBotProfile,
  isBotDiscoverable,
  isSetupAutoFinishTriggerMessage,
} from '../../src/domain/bot-readiness.js';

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

type TriggerMessage = Pick<Message, 'senderType' | 'kind' | 'content' | 'senderPrincipalId'>;

function triggerMessage(overrides: Partial<TriggerMessage> = {}): TriggerMessage {
  return {
    senderType: 'user',
    kind: 'text',
    content: { text: '你好' } as Message['content'],
    ...overrides,
  };
}

describe('setup 自动收口触发消息判定', () => {
  it('允许用户本人直聊文本（含语音 / 访谈与提问卡作答），主体一致或都为空', () => {
    expect(isSetupAutoFinishTriggerMessage(triggerMessage(), null)).toBe(true);
    expect(
      isSetupAutoFinishTriggerMessage(triggerMessage({ senderPrincipalId: 'mbr_a' }), 'mbr_a'),
    ).toBe(true);
    expect(
      isSetupAutoFinishTriggerMessage(
        triggerMessage({
          content: { text: '语音', origin: 'voice' } as Message['content'],
        }),
        null,
      ),
    ).toBe(true);
    expect(
      isSetupAutoFinishTriggerMessage(
        triggerMessage({
          content: { text: '回答', setupAnswer: true } as Message['content'],
        }),
        null,
      ),
    ).toBe(true);
    expect(
      isSetupAutoFinishTriggerMessage(
        triggerMessage({
          content: { text: '选项', questionAnswer: true } as Message['content'],
        }),
        null,
      ),
    ).toBe(true);
  });

  it('拒绝其他来源（组件 / 工作台 / 代发 / 委派 / 头像 / relay 标记）与非用户文本', () => {
    for (const origin of ['widget', 'workbench', 'relay', 'delegation', 'avatar']) {
      expect(
        isSetupAutoFinishTriggerMessage(
          triggerMessage({
            content: { text: '来自他处', origin } as Message['content'],
          }),
          null,
        ),
      ).toBe(false);
    }
    expect(
      isSetupAutoFinishTriggerMessage(
        triggerMessage({
          content: {
            text: '代发',
            relay: { fromBotId: 'bot_a', fromRunId: 'run_1' },
          } as Message['content'],
        }),
        null,
      ),
    ).toBe(false);
    expect(isSetupAutoFinishTriggerMessage(triggerMessage({ senderType: 'bot' }), null)).toBe(
      false,
    );
    expect(
      isSetupAutoFinishTriggerMessage(
        triggerMessage({ kind: 'system_event', content: { text: '事件' } as Message['content'] }),
        null,
      ),
    ).toBe(false);
  });

  it('多主体：发送主体须与会话归属主体一致，缺失按不一致保守跳过', () => {
    expect(
      isSetupAutoFinishTriggerMessage(triggerMessage({ senderPrincipalId: 'mbr_b' }), 'mbr_a'),
    ).toBe(false);
    expect(isSetupAutoFinishTriggerMessage(triggerMessage(), 'mbr_a')).toBe(false);
    expect(
      isSetupAutoFinishTriggerMessage(triggerMessage({ senderPrincipalId: 'mbr_a' }), null),
    ).toBe(false);
  });
});
