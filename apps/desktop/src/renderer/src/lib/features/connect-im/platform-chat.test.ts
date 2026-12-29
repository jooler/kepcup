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

  it('基础方法齐全即返回 API；阶段 C 新增方法缺失不判整体不可用', () => {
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
      // 旧 preload / 主进程未重启：阶段 C 新增方法全缺，仍应拿到基础 API，由调用方探测能力。
      const baseOnly = getPlatformChatApi();
      expect(baseOnly).not.toBeNull();
      expect(baseOnly?.searchImUsers).toBeUndefined();
      expect(baseOnly?.updateConversation).toBeUndefined();

      const optional = [
        'searchImUsers',
        'searchImMessages',
        'getMessagesAround',
        'getImUserProfile',
        'updateSelfProfile',
        'pruneMessages',
        'updateConversation',
        'addConversationMembers',
        'removeConversationMember',
        'updateConversationMemberRole',
        'leaveConversation',
        'listImFriendRequests',
        'createImFriendRequest',
        'acceptImFriendRequest',
        'rejectImFriendRequest',
      ];
      for (const name of optional) chat[name] = () => undefined;
      const full = getPlatformChatApi();
      expect(full?.searchImUsers).toBeTypeOf('function');
      expect(full?.leaveConversation).toBeTypeOf('function');
      expect(full?.updateSelfProfile).toBeTypeOf('function');
      expect(full?.pruneMessages).toBeTypeOf('function');
      expect(full?.listImFriendRequests).toBeTypeOf('function');
      expect(full?.acceptImFriendRequest).toBeTypeOf('function');
      expect(full?.searchImMessages).toBeTypeOf('function');
      expect(full?.getMessagesAround).toBeTypeOf('function');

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
