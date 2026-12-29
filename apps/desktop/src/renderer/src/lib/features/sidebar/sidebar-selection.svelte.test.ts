import { flushSync } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  conversationRowActiveId,
  isConnectRowActive,
  isWorkbenchNavActive,
  resolveSidebarSelection,
} from './sidebar-selection';

/**
 * 左栏选中态互斥：主区同一时刻只被设置页 / Connect 聊天页 / 工作台 / 普通会话
 * 之一占用。回归用户反馈的序列：其它条目高亮 → 点真人条目 → 真人条目高亮但
 * 其它条目仍亮 → 再点其它条目 → 只剩最后点的那条。
 */

const handlers = new Map<string, (payload: unknown) => void>();

const conversation = (id: string) => ({
  id,
  type: 'direct',
  title: null,
  directBotId: `bot_${id}`,
  parentProjectId: null,
  cardTodoId: null,
  workdirId: null,
  readOnly: false,
  summary: null,
  summaryUptoSeq: 0,
  lastSeq: 0,
  lastReadSeq: 0,
  unreadCount: 0,
  lastMessageAt: null,
  createdAt: 1,
  bot: { id: `bot_${id}`, name: id, status: 'active', avatar: null },
});

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    call: async (method: string, params?: { id?: string }) => {
      switch (method) {
        case 'conversations.get':
          return { conversation: conversation(params?.id ?? '') };
        case 'messages.list':
          return { messages: [] };
        case 'runs.list':
          return { runs: [] };
        case 'tasks.active':
          return { tasks: [] };
        case 'approvals.list':
          return { approvals: [] };
        case 'grants.list':
          return { grants: [] };
        case 'conversations.members':
          return { members: [] };
        default:
          return {};
      }
    },
  },
}));

const { chat } = await import('$lib/stores/chat.svelte');
const { shell } = await import('$lib/stores/shell.svelte');

function selection(connectConversationId: string | null = null) {
  return resolveSidebarSelection({
    settingsOpen: shell.settingsOpen,
    imOpen: shell.imOpen,
    workbenchShown: shell.workbenchShown,
    chatActiveId: chat.activeId,
    connectConversationId,
  });
}

beforeEach(() => {
  shell.showChats();
  shell.closeSettings();
  flushSync();
});

describe('左栏选中态互斥（sidebar-selection）', () => {
  it('主区优先级：设置页 > Connect > 工作台 > 普通会话，同一时刻只有一个选中项', () => {
    const chatActiveId = 'c1';
    const connectConversationId = 'cc1';

    const workbench = resolveSidebarSelection({
      settingsOpen: false,
      imOpen: false,
      workbenchShown: true,
      chatActiveId,
      connectConversationId,
    });
    expect(isWorkbenchNavActive(workbench)).toBe(true);
    expect(conversationRowActiveId(workbench)).toBeNull();
    expect(isConnectRowActive(workbench, connectConversationId)).toBe(false);

    const connect = resolveSidebarSelection({
      settingsOpen: false,
      imOpen: true,
      workbenchShown: true,
      chatActiveId,
      connectConversationId,
    });
    expect(isConnectRowActive(connect, connectConversationId)).toBe(true);
    expect(isConnectRowActive(connect, 'other')).toBe(false);
    expect(conversationRowActiveId(connect)).toBeNull();
    expect(isWorkbenchNavActive(connect)).toBe(false);

    const settings = resolveSidebarSelection({
      settingsOpen: true,
      imOpen: true,
      workbenchShown: true,
      chatActiveId,
      connectConversationId,
    });
    expect(settings?.kind).toBe('settings');
    expect(conversationRowActiveId(settings)).toBeNull();
    expect(isConnectRowActive(settings, connectConversationId)).toBe(false);
    expect(isWorkbenchNavActive(settings)).toBe(false);
  });

  it('其它条目高亮 → 点真人条目 → 只剩真人条目 → 再点其它条目 → 只剩最后点的条目', async () => {
    // 1. 普通 Bot 会话高亮。
    await chat.select('c1');
    flushSync();
    expect(conversationRowActiveId(selection('cc1'))).toBe('c1');
    expect(isConnectRowActive(selection('cc1'), 'cc1')).toBe(false);

    // 2. 点真人条目：Connect 聊天页占用主区，chat.activeId 仍停在 c1，但普通条目
    //    必须立即失活（修复前这里会同时高亮 c1 与 cc1）。
    shell.openConnectIm('cc1');
    flushSync();
    expect(isConnectRowActive(selection('cc1'), 'cc1')).toBe(true);
    expect(conversationRowActiveId(selection('cc1'))).toBeNull();
    expect(isConnectRowActive(selection('cc1'), 'cc2')).toBe(false);
    expect(isWorkbenchNavActive(selection('cc1'))).toBe(false);

    // 3. 再点其它条目：chat.select 收口回普通会话（onReady → shell.showChats），
    //    真人条目失活，只剩最后点的 c2。
    await chat.select('c2');
    flushSync();
    expect(conversationRowActiveId(selection('cc1'))).toBe('c2');
    expect(isConnectRowActive(selection('cc1'), 'cc1')).toBe(false);
    expect(isConnectRowActive(selection('cc1'), 'cc2')).toBe(false);
  });

  it('工作台 → 点真人条目：工作台入口失活，只高亮真人条目；回工作台恢复', async () => {
    shell.openWorkbench();
    flushSync();
    expect(selection('cc1')?.kind).toBe('workbench');

    shell.openConnectIm('cc1');
    flushSync();
    expect(isConnectRowActive(selection('cc1'), 'cc1')).toBe(true);
    expect(isWorkbenchNavActive(selection('cc1'))).toBe(false);

    shell.openWorkbench();
    flushSync();
    expect(isWorkbenchNavActive(selection('cc1'))).toBe(true);
    expect(isConnectRowActive(selection('cc1'), 'cc1')).toBe(false);
  });

  it('Connect 下打开设置页：左栏选中项切到设置；退出设置后回到 Connect', () => {
    shell.openConnectIm('cc1');
    shell.openSettings('general');
    flushSync();
    expect(selection('cc1')?.kind).toBe('settings');

    shell.closeSettings();
    flushSync();
    expect(isConnectRowActive(selection('cc1'), 'cc1')).toBe(true);
  });
});
