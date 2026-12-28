import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

const read = (name: string): string => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');

const view = read('ConnectImView.svelte');
const chatWindow = read('ConnectChatWindow.svelte');
const messageItem = read('ConnectMessageItem.svelte');
const attachment = read('ConnectAttachment.svelte');
const state = read('connect-im.svelte.ts');

describe('Connect IM UI（静态守卫）', () => {
  it('全部经 platform.chat.* 访问仓储，不直连 SQLite / Connect API', () => {
    for (const source of [state, view, chatWindow, messageItem, attachment]) {
      expect(source).not.toMatch(/better-sqlite3|fetch\(|new WebSocket/);
    }
    expect(state).toContain('getPlatformChatApi');
    expect(state).toContain('platform.chat');
    expect(state).toContain('realtimeStart');
    expect(state).toContain('onSyncHint');
    expect(state).toContain('POLL_INTERVAL_MS = 30_000');
    expect(state).toContain('flushOutbox');
    expect(state).toContain("addEventListener('online'");
  });

  it('会话列表、聊天窗口、发送/重试/撤回/附件/占位渲染所需元素齐全', () => {
    for (const id of [
      'connect-im-view',
      'connect-im-conversation-list',
      'connect-im-new-direct',
      'connect-im-new-group',
      'connect-im-conversation',
      'connect-im-conversation-title',
      'connect-im-preview',
      'connect-im-unread',
      'connect-im-clear-local',
      'connect-im-clear-confirm',
      'connect-im-go-settings',
    ]) {
      expect(view, id).toContain(`data-testid="${id}"`);
    }
    for (const id of [
      'connect-im-chat',
      'connect-im-chat-title',
      'connect-im-realtime-status',
      'connect-im-offline-banner',
      'connect-im-reconnecting-banner',
      'connect-im-sync-error',
      'connect-im-pending-banner',
      'connect-im-messages',
      'connect-im-load-older',
      'connect-im-composer',
      'connect-im-send',
      'connect-im-attach-input',
    ]) {
      expect(chatWindow, id).toContain(`data-testid="${id}"`);
    }
    for (const id of [
      'connect-im-message',
      'connect-im-system-message',
      'connect-im-unknown-message',
      'connect-im-recalled',
      'connect-im-message-status',
      'connect-im-message-failed',
      'connect-im-retry',
      'connect-im-recall',
      'connect-im-message-read',
    ]) {
      expect(messageItem, id).toContain(`data-testid="${id}"`);
    }
    for (const id of [
      'connect-im-image-preview',
      'connect-im-image-placeholder',
      'connect-im-image-loading',
      'connect-im-file-attachment',
      'connect-im-file-download',
      'connect-im-file-open',
      'connect-im-attachment-error',
      'connect-im-attachment-retry',
    ]) {
      expect(attachment, id).toContain(`data-testid="${id}"`);
    }
  });

  it('组件用到的文案 key 在 zh-CN / en-US 都存在', () => {
    const keys = new Set<string>();
    for (const source of [view, chatWindow, messageItem, attachment, state]) {
      for (const match of source.matchAll(/\bt\('([^']+)'/g)) {
        if (match[1] !== undefined) keys.add(match[1]);
      }
    }
    expect(keys.size).toBeGreaterThan(0);
    for (const key of keys) {
      expect(zhCN, `zh-CN missing ${key}`).toHaveProperty(key);
      expect(enUS, `en-US missing ${key}`).toHaveProperty(key);
    }
  });
});
