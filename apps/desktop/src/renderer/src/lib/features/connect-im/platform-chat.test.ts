import { describe, expect, it } from 'vitest';
import { formatBytes, getPlatformChatApi, parseChatError } from './platform-chat';

describe('platform.chat 访问口', () => {
  it('解析主进程 JSON 错误载荷，非 JSON 透出原文', () => {
    const wrapped = new Error(
      JSON.stringify({ code: 'IM_MUTED', message: 'muted', status: 403, details: { x: 1 } }),
    );
    expect(parseChatError(wrapped)).toEqual({
      code: 'IM_MUTED',
      message: 'muted',
      status: 403,
    });
    expect(parseChatError(new Error('plain failure'))).toEqual({
      code: null,
      message: 'plain failure',
      status: null,
    });
    expect(parseChatError(new Error('{"code":"CHAT_NOT_OPEN"}')).message).toBe('CHAT_NOT_OPEN');
  });

  it('方法齐全才返回 API，缺失必要方法返回 null', () => {
    const scope = globalThis as { window?: unknown };
    const previous = scope.window;
    try {
      scope.window = { kepcup: { platform: {} } };
      expect(getPlatformChatApi()).toBeNull();

      const required = [
        'open',
        'logout',
        'clearLocalData',
        'getConversations',
        'getConversation',
        'refreshConversation',
        'createConversation',
        'searchImUsers',
        'getImUserProfile',
        'updateConversation',
        'addConversationMembers',
        'removeConversationMember',
        'updateConversationMemberRole',
        'leaveConversation',
        'getMessages',
        'sendText',
        'sendAttachment',
        'retryMessage',
        'flushOutbox',
        'sync',
        'loadOlderMessages',
        'syncConversation',
        'downloadAttachment',
        'getAttachmentLocalPath',
        'getAttachmentUrl',
        'getAttachment',
        'readAttachment',
        'markRead',
        'queuePendingAction',
        'flushPendingActions',
        'clearConversation',
        'setAttachmentLimit',
        'usage',
        'realtimeStart',
        'realtimeStop',
        'onSyncHint',
        'onRealtimeStatus',
      ];
      const chat: Record<string, unknown> = {};
      for (const name of required) chat[name] = () => undefined;
      scope.window = { kepcup: { platform: { chat } } };
      expect(getPlatformChatApi()).not.toBeNull();

      delete chat.readAttachment;
      expect(getPlatformChatApi()).toBeNull();
    } finally {
      if (previous === undefined) delete scope.window;
      else scope.window = previous;
    }
  });

  it('字节格式化', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
  });
});
