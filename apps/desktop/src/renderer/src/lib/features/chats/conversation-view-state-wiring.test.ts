import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 会话内二级视图按会话缓存的接线守卫（docs/design/12-ui-layout.md「会话内二级视图与状态缓存」）：
 * - ChatsArea 离开主区时 park、重新挂载时 restore（不再直接 close 丢掉）；
 * - ChatSession 装上新视图 / clear 时 park、restore、forget；
 * - chat 存储：窄屏返回保留记忆，关闭 / 删除 / 归档 / 身份切换丢弃。
 */
describe('会话内视图按会话缓存的接线', () => {
  it('ChatsArea 离开主区时 park、挂载时 restore', () => {
    const area = readFileSync(new URL('./ChatsArea.svelte', import.meta.url), 'utf8');
    expect(area).toContain('parkChatPaneViewState');
    expect(area).toContain('restoreChatPaneViewState');
    expect(area).toContain('if (conversationId !== null) restoreChatPaneViewState(');
  });

  it('ChatSession 装上新视图 / clear 时 park、restore、forget 会话内视图', () => {
    const session = readFileSync(
      new URL('../../stores/chat-session.svelte.ts', import.meta.url),
      'utf8',
    );
    expect(session).toContain('this.#onViewInstalled(previousConversationId, id);');
    expect(session).toContain('parkChatPaneViewState(previousConversationId)');
    expect(session).toContain('restoreChatPaneViewState(nextConversationId, this.#viewSource)');
    expect(session).toContain('parkChatPaneViewState(conversationId)');
    expect(session).toContain('forgetChatPaneViewState(conversationId, true)');
    expect(session).toContain('clearChatPaneViewCache()');
  });

  it('chat 存储：窄屏返回保留视图记忆、关闭 / 删除 / 归档 / 身份切换丢弃', () => {
    const chat = readFileSync(new URL('../../stores/chat.svelte.ts', import.meta.url), 'utf8');
    expect(chat).toContain('clearChatPaneViewCache()');
    expect(chat).toContain('this.main.clear({ keepPaneViews: true })');
    expect(chat).toContain('forgetChatPaneViewState(data.id)');
    expect(chat).toContain('forgetChatPaneViewState(conversation.id)');
  });
});
