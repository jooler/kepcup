import { describe, expect, test } from 'vitest';
import { detachedBotWindowRequest } from './detached-bot-window';

function conversation(
  overrides: Partial<Parameters<typeof detachedBotWindowRequest>[0]> = {},
): Parameters<typeof detachedBotWindowRequest>[0] {
  return {
    id: 'conv-1',
    type: 'direct',
    directBotId: 'bot-1',
    bot: { id: 'bot-1', name: '小助手', status: 'active' } as never,
    ...overrides,
  };
}

describe('detachedBotWindowRequest', () => {
  test('桌面端单 Bot 直聊：返回 botId / conversationId / 标题', () => {
    expect(detachedBotWindowRequest(conversation(), 'desktop')).toEqual({
      botId: 'bot-1',
      conversationId: 'conv-1',
      title: '小助手',
    });
  });

  test('非桌面端点（web / 手机壳）不开独立窗口', () => {
    expect(detachedBotWindowRequest(conversation(), 'remote')).toBeNull();
  });

  test('只接受 direct：项目组 / dm / card / bot_direct 都不开窗', () => {
    for (const type of ['project', 'dm', 'card', 'bot_direct'] as const) {
      expect(detachedBotWindowRequest(conversation({ type }), 'desktop')).toBeNull();
    }
  });

  test('已删除 Bot 占位行或缺失 botId 拒绝', () => {
    expect(
      detachedBotWindowRequest(
        conversation({ bot: { id: 'bot-1', name: '旧', status: 'deleted' } as never }),
        'desktop',
      ),
    ).toBeNull();
    expect(
      detachedBotWindowRequest(conversation({ directBotId: null, bot: null }), 'desktop'),
    ).toBeNull();
  });

  test('标题回退：空名用 botId；directBotId 缺失时取 bot.id', () => {
    expect(
      detachedBotWindowRequest(
        conversation({ bot: { id: 'bot-1', name: '  ', status: 'active' } as never }),
        'desktop',
      ),
    ).toEqual({ botId: 'bot-1', conversationId: 'conv-1', title: 'bot-1' });
    expect(
      detachedBotWindowRequest(
        conversation({
          directBotId: null,
          bot: { id: 'bot-2', name: 'B', status: 'active' } as never,
        }),
        'desktop',
      ),
    ).toEqual({ botId: 'bot-2', conversationId: 'conv-1', title: 'B' });
  });
});
