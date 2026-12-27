import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WidgetCard } from '@kepcup/shared';

/**
 * 会话内二级视图的按会话缓存（docs/design/12-ui-layout.md「会话内二级视图与状态缓存」）：
 * 离开会话（park）收进缓存、回到会话（restore）恢复、显式关闭 / 会话消失（forget）丢弃。
 * 覆盖报告阅读、消息全屏、表格全屏、文件预览、组件运行、委派详情、Bot 配对会话详情、
 * Git diff、任务详情，以及清空（身份切换 / 登出）与临时会话浮层的处理。
 */

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: () => () => undefined,
    onConnected: () => () => undefined,
    call: async (method: string) => {
      if (method === 'tasks.get') return { task: null };
      if (method === 'delegations.get') return { delegation: null };
      if (method === 'tasks.active') return { tasks: [] };
      return {};
    },
  },
}));

const { ConversationViewStash } = await import('$lib/stores/conversation-view-stash');
const { reportViewer } = await import('$lib/features/present/report-viewer.svelte');
const { messageViewer } = await import('./message-viewer.svelte');
const { tableViewer } = await import('./table-viewer.svelte');
const { fileViewer } = await import('$lib/features/files/file-viewer.svelte');
const { widgetViewer } = await import('$lib/features/widgets/widget-viewer.svelte');
const { mediaViewer } = await import('./media-viewer.svelte');
const { delegations } = await import('$lib/stores/delegations.svelte');
const { botPairs } = await import('$lib/stores/bot-pairs.svelte');
const { gitDiff } = await import('$lib/stores/git-diff.svelte');
const { tasks } = await import('$lib/stores/tasks.svelte');
const {
  clearChatPaneViewCache,
  forgetChatPaneViewState,
  parkChatPaneViewState,
  restoreChatPaneViewState,
} = await import('./conversation-view-state');

function reportDoc(conversationId = 'conv-a', host: 'chats' | 'card' = 'chats') {
  return {
    messageId: `msg_${conversationId}`,
    messageSeq: 1,
    conversationId,
    session: { conversationId, view: { messages: [{ id: `msg_${conversationId}`, seq: 1 }] } },
    host,
    report: { title: `报告 ${conversationId}`, summary: '摘要', sections: [] },
  };
}

function messageDoc(conversationId = 'conv-a', host: 'chats' | 'card' = 'chats') {
  return {
    messageId: `msg_${conversationId}`,
    conversationId,
    session: { conversationId },
    host,
    title: '数字员工',
    role: 'bot' as const,
    content: `正文 ${conversationId}`,
    mentions: [],
  };
}

function tableDoc(conversationId = 'conv-a', host: 'chats' | 'card' = 'chats') {
  return {
    conversationId,
    session: { conversationId },
    host,
    markdown: `| ${conversationId} |\n| --- |\n| 1 |`,
    userMessage: false,
    mentions: [],
  };
}

function gitStatusTarget(conversationId = 'conv-a', path = 'src/a.ts') {
  return {
    kind: 'status' as const,
    source: 'local' as const,
    conversationId,
    path,
    originalPath: null,
    status: 'modified' as const,
    staged: false,
  };
}

function widgetCard(): WidgetCard {
  return { id: 'w1' } as unknown as WidgetCard;
}

function resetAll(): void {
  clearChatPaneViewCache();
  reportViewer.close();
  messageViewer.close();
  tableViewer.close();
  fileViewer.close();
  widgetViewer.close();
  mediaViewer.close();
  delegations.closeDetail();
  botPairs.close();
  gitDiff.close();
  tasks.closeDetail();
  tasks.forgetConversation('conv-a');
  tasks.forgetConversation('conv-b');
}

describe('ConversationViewStash', () => {
  it('put / take（取出即移除）/ forget / clear', () => {
    const stash = new ConversationViewStash<number>();
    stash.put('a', 1);
    stash.put('b', 2);
    expect(stash.has('a')).toBe(true);
    expect(stash.size).toBe(2);

    expect(stash.take('a')).toBe(1);
    expect(stash.take('a')).toBeNull();
    // 取出即移除：再次 take 不会重复恢复。
    expect(stash.has('a')).toBe(false);

    stash.forget('b');
    expect(stash.size).toBe(0);

    stash.put('c', 3);
    stash.clear();
    expect(stash.size).toBe(0);
  });

  it('ignores null conversation ids', () => {
    const stash = new ConversationViewStash<number>();
    expect(stash.take(null)).toBeNull();
    stash.forget(null);
    expect(stash.size).toBe(0);
  });
});

describe('会话内二级视图按会话缓存', () => {
  beforeEach(resetAll);
  afterEach(resetAll);

  it('切走时会话 A 打开的报告收起，切回 A 恢复；切到 B 不影响 A', () => {
    reportViewer.show(reportDoc('conv-a'));
    expect(reportViewer.current?.conversationId).toBe('conv-a');

    parkChatPaneViewState('conv-a');
    expect(reportViewer.open).toBe(false);

    restoreChatPaneViewState('conv-b', 'local');
    expect(reportViewer.open).toBe(false);

    // 在 B 里打开并离开另一份报告：两份各归各的会话。
    reportViewer.show(reportDoc('conv-b'));
    parkChatPaneViewState('conv-b');
    expect(reportViewer.open).toBe(false);

    restoreChatPaneViewState('conv-a', 'local');
    expect(reportViewer.current).toMatchObject({
      conversationId: 'conv-a',
      report: { title: '报告 conv-a' },
    });

    parkChatPaneViewState('conv-a');
    restoreChatPaneViewState('conv-b', 'local');
    expect(reportViewer.current).toMatchObject({
      conversationId: 'conv-b',
      report: { title: '报告 conv-b' },
    });
  });

  it('消息全屏、表格全屏、文件预览、组件运行、Git diff 同一规则恢复', () => {
    messageViewer.show(messageDoc('conv-a'));
    parkChatPaneViewState('conv-a');
    expect(messageViewer.open).toBe(false);
    restoreChatPaneViewState('conv-b', 'local');
    expect(messageViewer.open).toBe(false);
    restoreChatPaneViewState('conv-a', 'local');
    expect(messageViewer.current?.messageId).toBe('msg_conv-a');

    tableViewer.show(tableDoc('conv-a'));
    parkChatPaneViewState('conv-a');
    restoreChatPaneViewState('conv-a', 'local');
    expect(tableViewer.current?.markdown).toContain('conv-a');

    fileViewer.showPath('/tmp/a.md', { conversationId: 'conv-a' }, 'file');
    parkChatPaneViewState('conv-a');
    expect(fileViewer.open).toBe(false);
    restoreChatPaneViewState('conv-a', 'local');
    expect(fileViewer.current?.conversationId).toBe('conv-a');

    widgetViewer.show('msg_w', widgetCard(), 'conv-a');
    parkChatPaneViewState('conv-a');
    expect(widgetViewer.open).toBe(false);
    restoreChatPaneViewState('conv-a', 'local');
    expect(widgetViewer.current?.messageId).toBe('msg_w');

    gitDiff.open(gitStatusTarget('conv-a', 'src/a.ts'));
    parkChatPaneViewState('conv-a');
    expect(gitDiff.target).toBeNull();
    restoreChatPaneViewState('conv-a', 'local');
    expect(gitDiff.target).toMatchObject({ conversationId: 'conv-a', path: 'src/a.ts' });
  });

  it('委派详情 / Bot 配对会话详情 / 任务详情按会话恢复（任务页只对本机来源）', () => {
    delegations.openDetail('dlg_a');
    parkChatPaneViewState('conv-a');
    expect(delegations.openDetailId).toBeNull();
    restoreChatPaneViewState('conv-b', 'local');
    expect(delegations.openDetailId).toBeNull();
    restoreChatPaneViewState('conv-a', 'local');
    expect(delegations.openDetailId).toBe('dlg_a');

    parkChatPaneViewState('conv-a');
    botPairs.open('pair_a');
    parkChatPaneViewState('conv-a');
    expect(botPairs.openConversationId).toBeNull();
    restoreChatPaneViewState('conv-a', 'local');
    expect(botPairs.openConversationId).toBe('pair_a');

    tasks.openDetail('task_a', null, 'conv-a');
    expect(tasks.openTaskId).toBe('task_a');
    parkChatPaneViewState('conv-a');
    expect(tasks.openTaskId).toBeNull();
    // 团队来源的会话不进本机任务 store 的按会话记忆（口径同 chat.select）。
    restoreChatPaneViewState('conv-a', 'team:srv_1');
    expect(tasks.openTaskId).toBeNull();
    restoreChatPaneViewState('conv-a', 'local');
    expect(tasks.openTaskId).toBe('task_a');
  });

  it('显式关闭后不再恢复（该会话不再记忆）', () => {
    reportViewer.show(reportDoc('conv-a'));
    reportViewer.close();

    parkChatPaneViewState('conv-a');
    restoreChatPaneViewState('conv-a', 'local');
    expect(reportViewer.open).toBe(false);

    messageViewer.show(messageDoc('conv-a'));
    messageViewer.close();
    parkChatPaneViewState('conv-a');
    restoreChatPaneViewState('conv-a', 'local');
    expect(messageViewer.open).toBe(false);

    delegations.openDetail('dlg_a');
    delegations.closeDetail();
    parkChatPaneViewState('conv-a');
    restoreChatPaneViewState('conv-a', 'local');
    expect(delegations.openDetailId).toBeNull();
  });

  it('临时会话的浮层不缓存：离开会话时直接关闭', () => {
    // 委派交换会话（host 仍是 chats，但 conversationId 是交换会话自己的 id）。
    messageViewer.show(messageDoc('conv-exchange'));
    parkChatPaneViewState('conv-a');
    expect(messageViewer.open).toBe(false);
    restoreChatPaneViewState('conv-exchange', 'local');
    expect(messageViewer.open).toBe(false);

    // 看板卡片对话（host='card'）由 CardChat 自己管理，主会话 park 不碰它。
    reportViewer.show(reportDoc('conv-card', 'card'));
    parkChatPaneViewState('conv-a');
    expect(reportViewer.current?.conversationId).toBe('conv-card');
  });

  it('会话消失（forgetConversation）丢弃它的缓存；当前正显示的是它则一并关闭', () => {
    reportViewer.show(reportDoc('conv-a'));
    parkChatPaneViewState('conv-a');
    restoreChatPaneViewState('conv-b', 'local');
    reportViewer.show(reportDoc('conv-b'));

    // 归档 / 删除非当前会话：只丢缓存，不影响当前会话的浮层。
    forgetChatPaneViewState('conv-a');
    expect(reportViewer.current?.conversationId).toBe('conv-b');
    parkChatPaneViewState('conv-b');
    restoreChatPaneViewState('conv-a', 'local');
    expect(reportViewer.open).toBe(false);

    // 删除当前会话（active）：当前浮层与无会话归属的详情层一并关闭。
    reportViewer.show(reportDoc('conv-b'));
    delegations.openDetail('dlg_b');
    botPairs.open('pair_b');
    forgetChatPaneViewState('conv-b', true);
    expect(reportViewer.open).toBe(false);
    expect(delegations.openDetailId).toBeNull();
    expect(botPairs.openConversationId).toBeNull();
  });

  it('身份切换 / 登出（clearChatPaneViewCache）清空所有缓存并关闭当前浮层', () => {
    reportViewer.show(reportDoc('conv-a'));
    parkChatPaneViewState('conv-a');
    restoreChatPaneViewState('conv-b', 'local');
    messageViewer.show(messageDoc('conv-b'));
    delegations.openDetail('dlg_b');

    clearChatPaneViewCache();
    expect(messageViewer.open).toBe(false);
    expect(delegations.openDetailId).toBeNull();
    restoreChatPaneViewState('conv-a', 'local');
    expect(reportViewer.open).toBe(false);
  });

  it('媒体灯箱不做恢复：离开会话即关闭', () => {
    mediaViewer.show([{ id: 'att_1', fileName: 'a.png', mime: 'image/png', size: 1 } as never], 0);
    expect(mediaViewer.open).toBe(true);
    parkChatPaneViewState('conv-a');
    expect(mediaViewer.open).toBe(false);
    restoreChatPaneViewState('conv-a', 'local');
    expect(mediaViewer.open).toBe(false);
  });
});
