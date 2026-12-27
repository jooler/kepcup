import { describe, expect, test } from 'vitest';
import { isBotChatWindowLocation, parseBotChatWindowParams } from './bot-chat-window-mode';

describe('bot-chat-window-mode', () => {
  test('kcWindow=bot 才识别为独立对话窗口（widget 不算）', () => {
    expect(isBotChatWindowLocation('?kcWindow=bot&botId=b1')).toBe(true);
    expect(isBotChatWindowLocation('?kcWindow=widget')).toBe(false);
    expect(isBotChatWindowLocation('')).toBe(false);
    expect(isBotChatWindowLocation('?botId=b1')).toBe(false);
  });

  test('解析 botId 与可选 conversationId', () => {
    expect(parseBotChatWindowParams('?kcWindow=bot&botId=b1')).toEqual({
      botId: 'b1',
      conversationId: null,
    });
    expect(parseBotChatWindowParams('?kcWindow=bot&botId=%20b1%20&conversationId=c1')).toEqual({
      botId: 'b1',
      conversationId: 'c1',
    });
    expect(parseBotChatWindowParams('?kcWindow=bot&botId=b1&conversationId=')).toEqual({
      botId: 'b1',
      conversationId: null,
    });
  });

  test('缺失 / 空白 / 过长 botId 视为无效参数', () => {
    expect(parseBotChatWindowParams('?kcWindow=bot')).toBeNull();
    expect(parseBotChatWindowParams('?kcWindow=bot&botId=%20')).toBeNull();
    expect(parseBotChatWindowParams(`?kcWindow=bot&botId=${'a'.repeat(201)}`)).toBeNull();
  });
});
