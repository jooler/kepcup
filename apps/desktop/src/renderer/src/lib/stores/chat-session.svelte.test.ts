import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message, Run, Settings, TaskView } from '@kepcup/shared';
import { ChatSession, type ChatSessionHost } from './chat-session.svelte';
import { messageVisibility } from './message-visibility.svelte';
import { composerDrafts } from '../features/chats/composer-drafts.svelte';
import { EMPTY_COMPOSER_DOC } from '../features/chats/composer-draft-persist';

/**
 * Two ChatSession instances share the event bus and keep their own views.
 * `chat.main` is wired in a later step; this file talks to the class directly.
 */

const handlers = new Map<string, Array<(payload: unknown) => void>>();
const emit = (event: string, payload: unknown): void => {
  for (const handler of handlers.get(event) ?? []) handler(payload);
};

const bridge = vi.hoisted(() => ({
  memberSnapshot: (): { mainView: string; openTaskId: string | null } => ({
    mainView: 'chats',
    openTaskId: null,
  }),
}));

const toastMock = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('svelte-sonner', () => ({ toast: toastMock }));

const state = {
  model: '',
  agentId: '',
  messages: [] as Message[],
  runs: [] as Run[],
  calls: [] as Array<{ method: string; params: unknown }>,
  membersSnapshot: null as { mainView: string; openTaskId: string | null } | null,
  conversationMetadata: {} as Record<string, { lastSeq?: number }>,
  delayGet: null as Promise<void> | null,
  messagesListHandler: null as ((params: unknown) => Message[] | Promise<Message[]>) | null,
  messagesSendHandler: null as ((params: unknown) => Promise<unknown> | unknown) | null,
};

function textMessage(
  overrides: Partial<Message> & Pick<Message, 'id' | 'conversationId' | 'seq'>,
): Message {
  return {
    senderType: 'user',
    senderBotId: null,
    kind: 'text',
    status: 'normal',
    runId: null,
    replyTo: null,
    attachments: [],
    content: { text: `text ${overrides.seq}` },
    createdAt: overrides.seq,
    ...overrides,
  } as Message;
}

function runOf(overrides: Partial<Run> & Pick<Run, 'id' | 'status' | 'conversationId'>): Run {
  return {
    botId: 'bot_1',
    loopType: 'turn',
    failureDismissed: false,
    setup: null,
    createdAt: 1,
    startedAt: 1,
    endedAt: null,
    ...overrides,
  } as Run;
}

function conversation(id: string) {
  const project = id.startsWith('proj');
  return {
    id,
    type: (project ? 'project' : 'direct') as 'project' | 'direct',
    title: project ? '项目组' : null,
    directBotId: project ? null : `bot_${id}`,
    leadBotId: project ? 'bot_lead' : null,
    parentProjectId: null,
    cardTodoId: null,
    workdirId: null,
    readOnly: false,
    summary: null,
    summaryUptoSeq: 0,
    lastSeq: state.conversationMetadata[id]?.lastSeq ?? 0,
    lastReadSeq: 0,
    lastMessageAt: null,
    createdAt: 1,
    bot: {
      id: `bot_${id}`,
      name: id,
      status: 'active',
      avatar: null,
      setupState: null,
      profile: { runtime: { model: state.model, agent: { id: state.agentId } } },
    },
  };
}

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        handlers.set(
          event,
          current.filter((item) => item !== handler),
        );
      };
    },
    call: async (method: string, params?: unknown) => {
      state.calls.push({ method, params });
      switch (method) {
        case 'conversations.get':
          if (state.delayGet) await state.delayGet;
          return { conversation: conversation((params as { id: string }).id) };
        case 'messages.list':
          return {
            messages: state.messagesListHandler
              ? await state.messagesListHandler(params)
              : state.messages,
          };
        case 'messages.send':
          return state.messagesSendHandler ? state.messagesSendHandler(params) : {};
        case 'runs.list':
          return { runs: state.runs };
        case 'tasks.active':
          return { tasks: [] };
        case 'approvals.list':
          return { approvals: [] };
        case 'grants.list': {
          const conversationId =
            (params as { conversationId?: string } | undefined)?.conversationId ?? '';
          return {
            grants: [
              {
                id: `grant_${conversationId}`,
                conversationId,
                botId: 'bot_1',
                path: '/tmp',
                access: 'read',
                duration: 'conversation',
                runId: null,
                approvalId: null,
                createdAt: 1,
                revokedAt: null,
              },
            ],
          };
        }
        case 'conversations.members':
          state.membersSnapshot = bridge.memberSnapshot();
          return { members: [] };
        default:
          return {};
      }
    },
  },
}));

const { settingsStore } = await import('./settings.svelte');
const { agentsStore } = await import('./agents.svelte');
const { shell } = await import('./shell.svelte');
const { chat } = await import('./chat.svelte');
const { tasks, taskViewKey } = await import('./tasks.svelte');
const { permissions } = await import('./permissions.svelte');
const { reportViewer } = await import('../features/present/report-viewer.svelte');
const { delegations } = await import('./delegations.svelte');
const { clearChatPaneViewCache } = await import('../features/chats/conversation-view-state');
bridge.memberSnapshot = () => ({ mainView: shell.mainView, openTaskId: tasks.openTaskId });

beforeEach(() => {
  shell.mainView = 'chats';
  state.model = '';
  state.agentId = '';
  state.messages = [];
  state.runs = [];
  state.calls = [];
  state.membersSnapshot = null;
  state.conversationMetadata = {};
  state.delayGet = null;
  state.messagesListHandler = null;
  state.messagesSendHandler = null;
  toastMock.error.mockClear();
  // Hidden-overlay state is process-global: clear every conversation these tests
  // touch so an early assertion failure cannot leak a mask into later tests.
  for (const conversationId of [
    'visibility-test',
    'preview-system-test',
    'preview-recall-edit-test',
    'preview-partial-test',
    'visibility-reply-test',
  ]) {
    messageVisibility.forget('local', conversationId);
  }
  settingsStore.settings = null;
  agentsStore.loaded = true;
  agentsStore.agents = [];
  clearChatPaneViewCache();
  tasks.closeDetail();
});

describe('ChatSession', () => {
  it('open loads the conversation, messages, runs, active tasks, and approvals', async () => {
    const session = new ChatSession();
    await session.open('c1');
    expect(state.calls.map((call) => call.method)).toEqual([
      'conversations.get',
      'messages.list',
      'runs.list',
      'runs.list',
      'tasks.active',
      'approvals.list',
      'grants.list',
      'permissions.mode.get',
    ]);
    expect(session.conversationId).toBe('c1');
    session.dispose();
  });

  it('two sessions merge only their own message and run events', async () => {
    const left = new ChatSession();
    const right = new ChatSession();
    await left.open('left');
    await right.open('right');

    emit('message.created', {
      conversationId: 'left',
      message: textMessage({ id: 'ml', conversationId: 'left', seq: 1 }),
    });
    emit('message.created', {
      conversationId: 'right',
      message: textMessage({ id: 'mr', conversationId: 'right', seq: 1 }),
    });
    expect(left.messages.map((message) => message.id)).toEqual(['ml']);
    expect(right.messages.map((message) => message.id)).toEqual(['mr']);

    emit('message.updated', {
      conversationId: 'left',
      message: textMessage({
        id: 'ml',
        conversationId: 'left',
        seq: 1,
        content: { text: 'edited' },
      }),
    });
    expect(left.messages[0]?.content).toEqual({ text: 'edited' });
    expect(right.messages[0]?.content).toEqual({ text: 'text 1' });

    emit('run.status', { run: runOf({ id: 'run-l', status: 'running', conversationId: 'left' }) });
    emit('run.progress', { runId: 'run-l', text: 'left-only' });
    expect(left.activeRuns.map((entry) => entry.progress)).toEqual(['left-only']);
    expect(left.activeRuns[0]?.narration).toBe('');
    expect(right.activeRuns).toEqual([]);

    left.dispose();
    right.dispose();
  });

  it('narration 独立于 toolName，空串不覆盖，lastProgress 恢复，onNarration 只报对话轮', async () => {
    state.runs = [
      runOf({
        id: 'run-open',
        status: 'running',
        conversationId: 'c1',
        lastProgress: '恢复的状态',
      }),
    ];
    const restored = new ChatSession();
    await restored.open('c1');
    expect(restored.activeRuns.map((entry) => entry.narration)).toEqual(['恢复的状态']);
    restored.dispose();

    state.runs = [];
    const live = new ChatSession();
    await live.open('c1');
    const notices: string[] = [];
    const stop = live.onNarration((notice) => {
      notices.push(`${notice.conversationId}:${notice.runId}:${notice.text}`);
    });
    emit('run.status', {
      run: runOf({ id: 'run-live', status: 'running', conversationId: 'c1' }),
    });
    emit('run.progress', { runId: 'run-live', narration: '我先查一下' });
    emit('run.progress', {
      runId: 'run-live',
      toolName: 'search_messages',
      text: '正在检索',
    });
    emit('run.progress', { runId: 'run-live', narration: '' });
    const entry = live.activeRuns.find((item) => item.run.id === 'run-live');
    expect(entry?.narration).toBe('我先查一下');
    expect(entry?.toolName).toBe('search_messages');
    expect(entry?.progress).toBe('正在检索');
    expect(notices).toEqual(['c1:run-live:我先查一下']);

    emit('run.status', {
      run: runOf({
        id: 'run-task',
        status: 'running',
        conversationId: 'c1',
        loopType: 'task',
        lastProgress: '任务进度',
      }),
    });
    expect(live.activeRuns.find((item) => item.run.id === 'run-task')?.narration).toBe('');
    emit('run.progress', { runId: 'run-task', narration: '任务不朗读' });
    expect(notices).toEqual(['c1:run-live:我先查一下']);

    stop();
    emit('run.progress', { runId: 'run-live', narration: '下一句' });
    expect(notices).toEqual(['c1:run-live:我先查一下']);
    expect(live.activeRuns.find((item) => item.run.id === 'run-live')?.narration).toBe('下一句');
    live.dispose();
  });

  it('dispose stops later events', async () => {
    const session = new ChatSession();
    await session.open('c1');
    session.dispose();
    emit('message.created', {
      conversationId: 'c1',
      message: textMessage({ id: 'm', conversationId: 'c1', seq: 1 }),
    });
    expect(session.messages).toEqual([]);
    expect(session.conversationId).toBeNull();
  });

  it('onIncomingMessage 透传 message.created（滤 interim），取消订阅后停收（53 号播报订阅口）', async () => {
    const session = new ChatSession();
    await session.open('c1');
    const received: Array<[string, string]> = [];
    const unsubscribe = session.onIncomingMessage((conversationId, message) => {
      received.push([conversationId, message.id]);
    });
    emit('message.created', {
      conversationId: 'c1',
      message: textMessage({ id: 'normal', conversationId: 'c1', seq: 1 }),
    });
    // interim（task 状态遮罩）在 #ingestMessage 前排就被滤掉，不透传。
    emit('message.created', {
      conversationId: 'c1',
      message: textMessage({
        id: 'interim',
        conversationId: 'c1',
        seq: 2,
        content: { text: '处理中', interim: true },
      }),
    });
    // 其它会话的消息照常透传（订阅方按 conversationId 自筛）。
    emit('message.created', {
      conversationId: 'c2',
      message: textMessage({ id: 'other', conversationId: 'c2', seq: 1 }),
    });
    expect(received).toEqual([
      ['c1', 'normal'],
      ['c2', 'other'],
    ]);

    unsubscribe();
    emit('message.created', {
      conversationId: 'c1',
      message: textMessage({ id: 'after', conversationId: 'c1', seq: 3 }),
    });
    expect(received).toEqual([
      ['c1', 'normal'],
      ['c2', 'other'],
    ]);
    session.dispose();
  });

  it('订阅方抛错不影响其他订阅方与 ingest 主流程（异常隔离，warn 留痕）', async () => {
    const session = new ChatSession();
    await session.open('c1');
    session.onIncomingMessage(() => {
      throw new Error('listener boom');
    });
    const received: string[] = [];
    session.onIncomingMessage((_conversationId, message) => {
      received.push(message.id);
    });
    // svelte-client 环境里 vi.spyOn(console) 拦不到模块侧调用，用 stubGlobal 换
    // console 来捕获 warn（错误不静默的留痕断言）。
    const warns: unknown[][] = [];
    vi.stubGlobal('console', { ...console, warn: (...args: unknown[]) => warns.push(args) });
    try {
      emit('message.created', {
        conversationId: 'c1',
        message: textMessage({ id: 'm1', conversationId: 'c1', seq: 1 }),
      });
    } finally {
      // emit 抛错也不能让打补丁的 console 泄漏到后续用例（vitest 未开 unstubGlobals）。
      vi.unstubAllGlobals();
    }
    // 抛错的订阅方之后：另一个订阅方照收，消息照常进视图（主流程不断）。
    expect(received).toEqual(['m1']);
    expect(session.view?.messages.some((message) => message.id === 'm1')).toBe(true);
    expect(warns).toEqual([
      [
        '[kepcup] incoming-message listener failed',
        { conversationId: 'c1', messageId: 'm1', error: new Error('listener boom') },
      ],
    ]);
    session.dispose();
  });

  it('open switches the view and clears replyTo', async () => {
    const session = new ChatSession();
    state.messages = [textMessage({ id: 'm1', conversationId: 'c1', seq: 1 })];
    await session.open('c1');
    session.startReply(state.messages[0]!);
    expect(session.replyTo?.id).toBe('m1');
    state.messages = [];
    await session.open('c2');
    expect(session.conversationId).toBe('c2');
    expect(session.replyTo).toBeNull();
    emit('message.created', {
      conversationId: 'c2',
      message: textMessage({ id: 'once', conversationId: 'c2', seq: 1 }),
    });
    expect(session.messages.map((message) => message.id)).toEqual(['once']);
    session.dispose();
  });

  it('startReply 引用 report 报告卡：文本取卡片内容、发送者取发卡 Bot', async () => {
    const session = new ChatSession();
    const card = textMessage({
      id: 'msg_report',
      conversationId: 'c1',
      seq: 3,
      senderType: 'system',
      senderBotId: null,
      kind: 'card',
      content: {
        cardType: 'present',
        present: {
          kind: 'report',
          title: '周报',
          botId: 'bot_1',
          data: {
            summary: '本周完成 A',
            sections: [{ heading: '进展', body: '交付 B' }],
            conclusion: '继续推进',
          },
        },
      } as Message['content'],
    });
    state.messages = [card];
    await session.open('c1');
    session.startReply(state.messages[0]!);
    expect(session.replyTo).toMatchObject({
      id: 'msg_report',
      senderType: 'system',
      senderBotId: 'bot_1',
    });
    expect(session.replyTo?.text).toContain('周报');
    expect(session.replyTo?.text).toContain('本周完成 A');
    expect(session.replyTo?.text).toContain('1. 进展\n交付 B');
    expect(session.replyTo?.text).toContain('继续推进');
    // 引用时记下快照：被引用目标不在消息窗口时消息行据此渲染引用行。
    expect(session.quoteSnapshotOf('msg_report')).toEqual(session.replyTo);
    session.dispose();
  });

  it('startReportQuote：右栏报告条目引用与对话内引用报告卡同一快照；跨会话 / 交换会话不接受', async () => {
    const session = new ChatSession();
    const card = textMessage({
      id: 'msg_report',
      conversationId: 'c1',
      seq: 3,
      senderType: 'system',
      senderBotId: null,
      kind: 'card',
      content: {
        cardType: 'present',
        present: {
          kind: 'report',
          title: '周报',
          botId: 'bot_1',
          data: {
            summary: '本周完成 A',
            sections: [{ heading: '进展', body: '交付 B' }],
            conclusion: '继续推进',
          },
        },
      } as Message['content'],
    });
    state.messages = [card];
    await session.open('c1');
    session.startReply(card);
    const fromChat = session.replyTo;
    expect(fromChat).not.toBeNull();

    const item = {
      messageId: 'msg_report',
      messageSeq: 3,
      conversationId: 'c1',
      conversationTitle: '周报会话',
      createdAt: 1,
      report: {
        title: '周报',
        summary: '本周完成 A',
        sections: [{ heading: '进展', body: '交付 B' }],
        conclusion: '继续推进',
      },
    };
    session.replyTo = null;
    expect(session.startReportQuote(item, 'bot_1')).toBe(true);
    expect(session.replyTo).toEqual(fromChat);
    expect(session.quoteSnapshotOf('msg_report')).toEqual(fromChat);

    // 其它会话的报告：core 跨会话引用只留 id 不带正文，不接受。
    expect(session.startReportQuote({ ...item, conversationId: 'c2' }, 'bot_1')).toBe(false);
    expect(session.replyTo).toEqual(fromChat);

    // 交换会话（bot_direct）没有输入框，不接受。
    session.view!.conversation = { ...session.view!.conversation, type: 'bot_direct' };
    session.replyTo = null;
    expect(session.startReportQuote(item, 'bot_1')).toBe(false);
    expect(session.replyTo).toBeNull();
    session.dispose();
  });

  it('startReportQuote：没有打开的会话（view === null）返回 false、不留快照', () => {
    const session = new ChatSession();
    const item = {
      messageId: 'msg_report',
      messageSeq: 3,
      conversationId: 'c1',
      conversationTitle: '周报会话',
      createdAt: 1,
      report: { title: '周报', summary: '', sections: [] },
    };
    expect(session.startReportQuote(item, 'bot_1')).toBe(false);
    expect(session.replyTo).toBeNull();
    expect(session.quoteSnapshotOf('msg_report')).toBeNull();
    session.dispose();
  });

  it('引用早于消息窗口的报告：发送后的用户消息引用行仍能用快照渲染', async () => {
    const session = new ChatSession();
    // 当前窗口只有用户刚发出的消息（replyTo 指向窗口外的报告 msg_report）。
    state.messages = [
      textMessage({ id: 'msg_user', conversationId: 'c1', seq: 99, replyTo: 'msg_report' }),
    ];
    await session.open('c1');
    expect(state.messages.some((message) => message.id === 'msg_report')).toBe(false);

    const item = {
      messageId: 'msg_report',
      messageSeq: 3,
      conversationId: 'c1',
      conversationTitle: '周报会话',
      createdAt: 1,
      report: {
        title: '周报',
        summary: '本周完成 A',
        sections: [{ heading: '进展', body: '交付 B' }],
      },
    };
    expect(session.startReportQuote(item, 'bot_1')).toBe(true);
    // 窗口里找不到被引用的报告，但引用快照保留（ChatMessageRow 据此渲染引用行）。
    expect(session.view?.messages.find((message) => message.id === 'msg_report')).toBeUndefined();
    expect(session.quoteSnapshotOf('msg_report')).toMatchObject({
      id: 'msg_report',
      senderType: 'system',
      senderBotId: 'bot_1',
    });
    expect(session.quoteSnapshotOf('msg_report')?.text).toContain('周报');
    session.dispose();
  });

  it('send voiceMode（53 号修订 v2 V2-1）：voiceMode: true 透传 messages.send；文字直发不带该键', async () => {
    const session = new ChatSession();
    const ok = await session.send('c1', '明天有什么安排', { voiceMode: true });
    expect(ok).toEqual({ ok: true });
    expect(state.calls.filter((call) => call.method === 'messages.send')).toEqual([
      {
        method: 'messages.send',
        params: { conversationId: 'c1', text: '明天有什么安排', voiceMode: true },
      },
    ]);

    state.calls = [];
    await session.send('c1', '普通文字');
    const [plain] = state.calls.filter((call) => call.method === 'messages.send');
    expect(plain).toEqual({
      method: 'messages.send',
      params: { conversationId: 'c1', text: '普通文字' },
    });
    session.dispose();
  });

  it('gateForSend and markRead are per session', async () => {
    const session = new ChatSession();
    const other = new ChatSession();
    state.messages = [textMessage({ id: 'm4', conversationId: 'c1', seq: 4 })];
    await session.open('c1');
    expect(state.calls.filter((call) => call.method === 'conversations.markRead')).toEqual([
      { method: 'conversations.markRead', params: { conversationId: 'c1', seq: 4 } },
    ]);
    expect(session.conversation?.lastReadSeq).toBe(4);

    settingsStore.settings = {
      defaultMainModel: '',
      agents: {},
    } as Settings;
    expect(session.gateForSend()).toBe(true);
    expect(session.setupRequirement).toEqual({ kind: 'main-model' });
    expect(other.gateForSend()).toBe(false);
    expect(other.setupRequirement).toBeNull();
    session.dispose();
    other.dispose();
  });

  it('通知已读游标：keep 随本次查看建立、切换会话丢弃、重开不再收进', async () => {
    // 会话 id 本测试专用（通知游标单例跨用例共享）。
    const convA = 'notice-keep-a';
    const mailCard = (id: string, seq: number): Message =>
      ({
        ...textMessage({ id, conversationId: convA, seq }),
        senderType: 'bot',
        kind: 'card',
        createdAt: Date.now(),
        content: { cardType: 'mail' },
      }) as Message;
    const messagesOfA = (): Message[] => [
      textMessage({ id: 't1', conversationId: convA, seq: 1 }),
      mailCard('mail1', 2),
    ];
    state.messages = messagesOfA();
    const session = new ChatSession();
    await session.open(convA);
    // 打开即 markRead：未勾选类目的未读邮件进 keep（保持可见直到切换）。
    expect(session.view?.noticeKeepIds).toEqual(new Set(['mail1']));

    // 切到别的会话：视图被替换，新视图 keep 为空。
    state.messages = [textMessage({ id: 'tb', conversationId: 'notice-keep-b', seq: 1 })];
    await session.open('notice-keep-b');
    expect(session.view?.noticeKeepIds ?? new Set()).toEqual(new Set());

    // 回到 A：游标已推进（≥ mail1.seq），mail 不再进 keep——已读条目收起。
    state.messages = messagesOfA();
    await session.open(convA);
    expect(session.view?.noticeKeepIds ?? new Set()).toEqual(new Set());
    session.dispose();
  });

  it('通知已读游标：无变化不写 keep——重复 markRead 不重建 Set（防 effect 自激死循环）', async () => {
    // MessageList 的 $effect 会同步触发 markRead，且该 effect 经 display 派生
    // 读取 noticeKeepIds：若 markRead 无条件赋新 Set 引用，写会重新触发读，
    // 形成 effect_update_depth_exceeded 死循环（回归防护）。
    const convId = 'notice-keep-idempotent';
    const mailCard = (id: string, seq: number): Message =>
      ({
        ...textMessage({ id, conversationId: convId, seq }),
        senderType: 'bot',
        kind: 'card',
        createdAt: Date.now(),
        content: { cardType: 'mail' },
      }) as Message;
    state.messages = [
      textMessage({ id: 't1', conversationId: convId, seq: 1 }),
      mailCard('mail1', 2),
    ];
    const session = new ChatSession();
    await session.open(convId);
    const keep = session.view?.noticeKeepIds;
    expect(keep).toEqual(new Set(['mail1']));

    await session.markRead();
    await session.markRead();
    expect(session.view?.noticeKeepIds).toBe(keep);
    session.dispose();
  });

  it('chat.main.open switches the main view and resets replyTo', async () => {
    chat.start();
    state.messages = [textMessage({ id: 'main-m', conversationId: 'main-a', seq: 1 })];
    expect(await chat.main.open('main-a')).toBe(true);
    chat.main.startReply(state.messages[0]!);
    expect(chat.replyTo?.id).toBe('main-m');
    state.messages = [];
    expect(await chat.main.open('main-b')).toBe(true);
    expect(chat.main.conversationId).toBe('main-b');
    expect(chat.currentId).toBe('main-b');
    expect(chat.replyTo).toBeNull();
  });

  it('shows the chat before loading project members', async () => {
    chat.start();
    shell.openWorkbench();
    await chat.select('proj1');
    expect(state.membersSnapshot).toEqual({ mainView: 'chats', openTaskId: null });
    expect(chat.currentId).toBe('proj1');
    expect(tasks.openTaskId).toBeNull();
  });

  it('keeps each conversation on the task page it was left on', async () => {
    chat.start();
    await chat.select('bot-a');
    chat.main.openTask('task_a');
    expect(tasks.openTaskId).toBe('task_a');

    await chat.select('bot-b');
    expect(tasks.openTaskId).toBeNull();

    await chat.select('bot-a');
    expect(tasks.openTaskId).toBe('task_a');

    // An explicit back forgets the page: the next visit shows the message list.
    tasks.closeDetail();
    await chat.select('bot-b');
    await chat.select('bot-a');
    expect(tasks.openTaskId).toBeNull();
    chat.close();
  });

  it('leaves the task page in memory when returning to the narrow list', async () => {
    chat.start();
    await chat.select('bot-narrow');
    chat.main.openTask('task_narrow');
    chat.leaveCurrent();
    expect(tasks.openTaskId).toBeNull();
    await chat.select('bot-narrow');
    expect(tasks.openTaskId).toBe('task_narrow');
    tasks.closeDetail();
    chat.leaveCurrent();
  });

  it('forgets the task page when the conversation closes', async () => {
    chat.start();
    await chat.select('bot-gone');
    chat.main.openTask('task_gone');
    expect(tasks.openTaskId).toBe('task_gone');
    chat.close();
    expect(tasks.openTaskId).toBeNull();
    await chat.select('bot-gone');
    expect(tasks.openTaskId).toBeNull();
    chat.close();
  });

  it('keeps each conversation on the in-pane viewer it was left on (report detail restores)', async () => {
    chat.start();
    await chat.select('bot-a');
    reportViewer.show({
      messageId: 'msg_a',
      messageSeq: 1,
      conversationId: 'bot-a',
      session: chat.main,
      host: 'chats',
      report: { title: 'A 的报告', summary: '摘要', sections: [] },
    });
    expect(reportViewer.open).toBe(true);

    // 切到 B：A 的报告收进缓存、B 没有自己的浮层。
    await chat.select('bot-b');
    expect(reportViewer.open).toBe(false);

    // 切回 A：恢复离开时打开的报告详情，而不是退回消息列表。
    await chat.select('bot-a');
    expect(reportViewer.open).toBe(true);
    expect(reportViewer.current).toMatchObject({
      conversationId: 'bot-a',
      report: { title: 'A 的报告' },
    });

    // 显式关闭后不再恢复。
    reportViewer.close();
    await chat.select('bot-b');
    await chat.select('bot-a');
    expect(reportViewer.open).toBe(false);
    chat.close();
  });

  it('keeps delegation detail per conversation and forgets it on close / archive', async () => {
    chat.start();
    await chat.select('bot-a');
    delegations.openDetail('dlg_a');
    await chat.select('bot-b');
    expect(delegations.openDetailId).toBeNull();
    await chat.select('bot-a');
    expect(delegations.openDetailId).toBe('dlg_a');

    // 窄屏返回列表只退出可见层，重进恢复；close()（会话消失）丢弃。
    chat.leaveCurrent();
    expect(delegations.openDetailId).toBeNull();
    await chat.select('bot-a');
    expect(delegations.openDetailId).toBe('dlg_a');
    chat.close();
    expect(delegations.openDetailId).toBeNull();
    await chat.select('bot-a');
    expect(delegations.openDetailId).toBeNull();
    chat.close();
  });

  it('keeps the merged unread count on the open conversation when the event omits it', async () => {
    chat.start();
    await chat.select('c1');
    const current = chat.current;
    expect(current).not.toBeNull();
    chat.conversations = chat.conversations.map((conversation) =>
      conversation.id === 'c1'
        ? { ...conversation, unreadCount: 4, lastSeq: 5, lastReadSeq: 1 }
        : conversation,
    );
    current!.conversation = {
      ...current!.conversation,
      unreadCount: 4,
      lastSeq: 5,
      lastReadSeq: 1,
    };
    const bot = current!.conversation.bot;
    emit('conversation.updated', {
      conversation: {
        id: 'c1',
        type: 'direct',
        title: 'renamed',
        directBotId: 'bot_c1',
        leadBotId: null,
        parentProjectId: null,
        cardTodoId: null,
        workdirId: null,
        readOnly: false,
        summary: null,
        summaryUptoSeq: 0,
        lastSeq: 5,
        lastReadSeq: 1,
        lastMessageAt: null,
        createdAt: 1,
        bot,
      },
    });
    expect(chat.current?.conversation.title).toBe('renamed');
    expect(chat.current?.conversation.unreadCount).toBe(4);
    expect(chat.current?.conversation.bot?.id).toBe('bot_c1');
    expect(chat.conversations.find((conversation) => conversation.id === 'c1')?.unreadCount).toBe(
      4,
    );
  });

  it('a second session does not take the main grants list, task page, or settled tasks', async () => {
    chat.start();
    await chat.select('main-a');
    const settled = {
      taskId: 'done_main',
      botId: 'bot_1',
      conversationId: 'main-a',
      title: 'done',
      state: 'completed' as const,
      status: 'completed' as const,
      background: false,
      writes: false,
      writeDomains: null,
      claims: [],
      cwdKind: 'workspace' as const,
      queueReason: null,
      awaitingInput: false,
      questionMessageId: null,
      createdAt: 1,
      startedAt: 2,
      endedAt: 3,
      error: null,
      cancelReason: null,
      injects: [],
      lastProgress: null,
      changes: null,
      setup: null,
      continuesTaskId: null,
      continuedByTaskId: null,
      capabilities: [],
    };
    tasks.byId = { [taskViewKey('local', 'done_main')]: settled as TaskView };
    tasks.openDetail('task_main');
    expect(permissions.grants.map((grant) => grant.id)).toEqual(['grant_main-a']);

    const other = new ChatSession();
    await other.open('other');
    expect(permissions.grants.map((grant) => grant.id)).toEqual(['grant_main-a']);
    expect(permissions.grantsOf('other').map((grant) => grant.id)).toEqual(['grant_other']);
    expect(tasks.openTaskId).toBe('task_main');
    other.openTask('task_other');
    expect(tasks.openTaskId).toBe('task_main');
    expect(tasks.viewOf('done_main')).toEqual(settled);

    other.dispose();
    expect(permissions.grants.map((grant) => grant.id)).toEqual(['grant_main-a']);
    expect(tasks.viewOf('done_main')).toEqual(settled);
    expect(tasks.openTaskId).toBe('task_main');
    tasks.closeDetail();
  });

  it('applies hidden overlays on open and message updates, and refuses hidden replies', async () => {
    const conversationId = 'visibility-test';
    const original = textMessage({
      id: 'hidden-open',
      conversationId,
      seq: 1,
      senderType: 'bot',
      senderBotId: 'bot_1',
      content: { text: 'original' },
    });
    messageVisibility.forget('local', conversationId);
    messageVisibility.setHidden('local', conversationId, original.id, true);
    state.messages = [original];
    const session = new ChatSession();
    await session.open(conversationId);
    expect(session.messages[0]?.hidden).toBe(true);
    session.startReply(session.messages[0]!);
    expect(session.replyTo).toBeNull();

    emit('message.updated', {
      conversationId,
      message: { ...original, content: { text: 'edited original' } },
    });
    expect(session.messages[0]?.hidden).toBe(true);
    expect(session.messages[0]?.content).toEqual({ text: 'edited original' });

    const incoming = textMessage({
      id: 'hidden-incoming',
      conversationId,
      seq: 2,
      senderType: 'bot',
      senderBotId: 'bot_1',
    });
    messageVisibility.setHidden('local', conversationId, incoming.id, true);
    const received: string[] = [];
    session.onIncomingMessage((_id, message) => received.push(message.id));
    emit('message.created', { conversationId, message: incoming });
    expect(session.messages[1]?.hidden).toBe(true);
    expect(received).toEqual([]);

    expect(session.setMessageHidden(original.id, false)).toBe(true);
    expect(session.messages[0]?.hidden).toBe(false);
    session.startReply(session.messages[0]!);
    expect(session.replyTo?.id).toBe(original.id);
    session.dispose();
    messageVisibility.forget('local', conversationId);
  });

  it('tracks the latest previewable row independently of later system events', async () => {
    const conversationId = 'preview-system-test';
    const bot = textMessage({
      id: 'preview-bot',
      conversationId,
      seq: 1,
      senderType: 'bot',
      senderBotId: 'bot_1',
      content: { text: 'hidden preview' },
    });
    const system = (seq: number) =>
      textMessage({
        id: `preview-system-${seq}`,
        conversationId,
        seq,
        senderType: 'system',
        senderBotId: null,
        kind: 'system_event',
        content: { event: 'run_done', text: 'done' },
      });
    messageVisibility.forget('local', conversationId);
    messageVisibility.setHidden('local', conversationId, bot.id, true);
    messageVisibility.setPreviewHidden('local', conversationId, true, 1, bot.id);
    state.conversationMetadata[conversationId] = { lastSeq: 2 };
    state.messages = [bot, system(2)];
    const session = new ChatSession();
    await session.open(conversationId);
    expect(session.conversation?.lastPreviewSeq).toBe(1);
    expect(messageVisibility.previewHidden('local', conversationId, 1)).toBe(true);

    session.setMessageHidden(bot.id, false);
    expect(messageVisibility.previewHidden('local', conversationId, 1)).toBe(false);
    session.setMessageHidden(bot.id, true);
    expect(messageVisibility.previewHidden('local', conversationId, 1)).toBe(true);
    emit('message.updated', {
      conversationId,
      message: { ...bot, content: { text: '   ' } },
    });
    expect(session.conversation?.lastPreviewSeq).toBeUndefined();
    expect(messageVisibility.previewHidden('local', conversationId)).toBe(false);

    const visible = textMessage({
      id: 'preview-visible',
      conversationId,
      seq: 3,
      content: { text: 'new visible preview' },
    });
    emit('message.created', { conversationId, message: visible });
    expect(session.conversation?.lastPreviewSeq).toBe(3);
    expect(messageVisibility.previewHidden('local', conversationId, 3)).toBe(false);
    emit('message.created', { conversationId, message: system(4) });
    expect(session.conversation?.lastPreviewSeq).toBe(3);
    expect(messageVisibility.previewHidden('local', conversationId, 3)).toBe(false);
    session.dispose();
    messageVisibility.forget('local', conversationId);
  });

  it('falls back to the previous preview after recall and adopts edited text on the local path', async () => {
    const conversationId = 'preview-recall-edit-test';
    const previous = textMessage({
      id: 'previous-preview',
      conversationId,
      seq: 1,
      content: { text: 'previous preview' },
    });
    const latest = textMessage({
      id: 'latest-preview',
      conversationId,
      seq: 2,
      content: { text: 'latest preview' },
    });
    const applyMessagePreview = vi.fn();
    const host: ChatSessionHost = {
      syncReadCursor: () => undefined,
      syncMemberPreviews: () => undefined,
      noteIncoming: () => undefined,
      applyMessageVisibility: () => undefined,
      applyMessagePreview,
      applyRunning: () => undefined,
      applyBot: () => undefined,
      applyConversation: () => false,
    };
    state.messages = [previous, latest];
    const session = new ChatSession(host);
    await session.open(conversationId);

    emit('message.updated', {
      conversationId,
      message: { ...latest, status: 'recalled' },
    });
    expect(session.conversation?.lastPreviewSeq).toBe(1);
    expect(applyMessagePreview).toHaveBeenLastCalledWith('local', conversationId, previous);

    const edited = { ...previous, status: 'edited' as const, content: { text: 'edited preview' } };
    emit('message.updated', { conversationId, message: edited });
    expect(session.conversation?.lastPreviewSeq).toBe(1);
    expect(applyMessagePreview).toHaveBeenLastCalledWith('local', conversationId, edited);
    expect(messageVisibility.previewHidden('local', conversationId)).toBe(false);
    session.dispose();
  });

  it('keeps lastPreviewSeq when conversation.updated omits preview metadata', async () => {
    const conversationId = 'preview-merge-test';
    const latest = textMessage({
      id: 'merge-latest',
      conversationId,
      seq: 2,
      content: { text: 'latest' },
    });
    state.messages = [latest];
    const session = new ChatSession();
    await session.open(conversationId);
    expect(session.conversation?.lastPreviewSeq).toBe(2);

    emit('conversation.updated', { conversation: conversation(conversationId) });
    expect(session.conversation?.lastPreviewSeq).toBe(2);
    session.dispose();
  });

  it('keeps preview masks fail-closed outside the loaded window and clears only full-history no-preview', async () => {
    const conversationId = 'preview-partial-test';
    const hiddenId = 'preview-outside-window';
    const systems = Array.from({ length: 60 }, (_, index) =>
      textMessage({
        id: `preview-system-${index + 2}`,
        conversationId,
        seq: index + 2,
        senderType: 'system',
        senderBotId: null,
        kind: 'system_event',
        content: { event: 'run_done', text: 'done' },
      }),
    );
    messageVisibility.forget('local', conversationId);
    messageVisibility.setHidden('local', conversationId, hiddenId, true);
    messageVisibility.setPreviewHidden('local', conversationId, true, 1, hiddenId);
    state.conversationMetadata[conversationId] = { lastSeq: 61 };
    state.messages = systems;
    const applyMessagePreview = vi.fn();
    const host: ChatSessionHost = {
      syncReadCursor: () => undefined,
      syncMemberPreviews: () => undefined,
      noteIncoming: () => undefined,
      applyMessageVisibility: () => undefined,
      applyMessagePreview,
      applyRunning: () => undefined,
      applyBot: () => undefined,
      applyConversation: () => false,
    };
    const partial = new ChatSession(host);
    await partial.open(conversationId);
    expect(partial.hasEarlier).toBe(true);
    // conversations.get does not carry preview metadata; a partial window that
    // has no previewable row cannot derive it, so the row stays conservative
    // (no seq) and the persisted fail-closed mask is kept.
    expect(partial.conversation?.lastPreviewSeq).toBeUndefined();
    expect(messageVisibility.previewHidden('local', conversationId)).toBe(true);
    expect(applyMessagePreview).not.toHaveBeenCalled();
    emit('message.updated', {
      conversationId,
      message: { ...systems[0]!, content: { event: 'run_done', text: 'edited' } },
    });
    expect(messageVisibility.previewHidden('local', conversationId)).toBe(true);
    expect(applyMessagePreview).not.toHaveBeenCalled();
    partial.dispose();

    state.conversationMetadata[conversationId] = { lastSeq: 61 };
    const oldCache = new ChatSession(host);
    await oldCache.open(conversationId);
    expect(oldCache.conversation?.lastPreviewSeq).toBeUndefined();
    expect(messageVisibility.previewHidden('local', conversationId)).toBe(true);
    oldCache.dispose();

    state.conversationMetadata[conversationId] = { lastSeq: 2 };
    state.messages = [systems[0]!];
    const complete = new ChatSession(host);
    await complete.open(conversationId);
    expect(complete.hasEarlier).toBe(false);
    expect(complete.conversation?.lastPreviewSeq).toBeUndefined();
    expect(messageVisibility.previewHidden('local', conversationId)).toBe(false);
    expect(applyMessagePreview).toHaveBeenLastCalledWith('local', conversationId, null);
    complete.dispose();
    messageVisibility.forget('local', conversationId);
  });

  it('hiding clears active and persisted reply snapshots and refreshes only the latest preview', async () => {
    const conversationId = 'visibility-reply-test';
    const older = textMessage({
      id: 'older-bot',
      conversationId,
      seq: 1,
      senderType: 'bot',
      senderBotId: 'bot_1',
    });
    const latest = textMessage({
      id: 'latest-bot',
      conversationId,
      seq: 2,
      senderType: 'bot',
      senderBotId: 'bot_1',
    });
    const applyMessageVisibility = vi.fn();
    const host: ChatSessionHost = {
      syncReadCursor: () => undefined,
      syncMemberPreviews: () => undefined,
      noteIncoming: () => undefined,
      applyMessageVisibility,
      applyMessagePreview: () => undefined,
      applyRunning: () => undefined,
      applyBot: () => undefined,
      applyConversation: () => false,
    };
    messageVisibility.forget('local', conversationId);
    state.messages = [older, latest];
    const session = new ChatSession(host);
    await session.open(conversationId);
    session.startReply(older);
    composerDrafts.setRpcSource('local');
    composerDrafts.saveComposerDoc(conversationId, EMPTY_COMPOSER_DOC, [], session.replyTo);
    expect(composerDrafts.loadDraft(conversationId).reply?.id).toBe(older.id);

    expect(session.setMessageHidden(older.id, true)).toBe(true);
    expect(session.replyTo).toBeNull();
    expect(composerDrafts.loadDraft(conversationId).reply).toBeNull();
    expect(messageVisibility.previewHidden('local', conversationId)).toBe(false);
    expect(applyMessageVisibility).toHaveBeenLastCalledWith(
      'local',
      conversationId,
      expect.objectContaining({ id: older.id, hidden: true }),
      true,
      false,
    );

    expect(session.setMessageHidden(latest.id, true)).toBe(true);
    expect(messageVisibility.previewHidden('local', conversationId)).toBe(true);
    expect(applyMessageVisibility).toHaveBeenLastCalledWith(
      'local',
      conversationId,
      expect.objectContaining({ id: latest.id, hidden: true }),
      true,
      true,
    );
    session.setMessageHidden(latest.id, false);
    expect(messageVisibility.previewHidden('local', conversationId)).toBe(false);
    session.dispose();
    messageVisibility.forget('local', conversationId);
  });

  it('open() still sets the view when constructed as dialogs do (undefined host, empty history)', async () => {
    // CardChat / TaskRunView / DelegationDetailView pass `undefined` as the host.
    const conversationId = 'dialog-undefined-host';
    state.messages = [];
    const session = new ChatSession(undefined, { foreground: false });
    await expect(session.open(conversationId)).resolves.toBe(true);
    expect(session.view).not.toBeNull();
    expect(session.view?.conversation.id).toBe(conversationId);
    expect(session.view?.messages).toEqual([]);
    session.dispose();
  });

  it('coalesces concurrent open() of the same id so a board reload cannot cancel the load', async () => {
    const conversationId = 'dialog-open-coalesce';
    let release!: () => void;
    state.delayGet = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = new ChatSession(undefined, { foreground: false });
    const first = session.open(conversationId, { markOnOpen: false });
    const second = session.open(conversationId, { markOnOpen: false });
    release();
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(session.view?.conversation.id).toBe(conversationId);
    expect(state.calls.filter((call) => call.method === 'conversations.get')).toHaveLength(1);
    session.dispose();
  });

  it('requestComposerInsertAtCursor tags cursor mode; open / clear reset the pending insertion', async () => {
    const session = new ChatSession();
    session.requestComposerInsertAtCursor('选中的文字');
    expect(session.composerInsertion).toEqual({ text: '选中的文字', nonce: 1, at: 'cursor' });
    session.requestComposerInsert('撤回的文字');
    expect(session.composerInsertion).toEqual({ text: '撤回的文字', nonce: 2, at: 'end' });
    session.requestComposerInsertAtCursor('再来一次');
    expect(session.composerInsertion).toEqual({ text: '再来一次', nonce: 3, at: 'cursor' });

    await session.open('c1');
    expect(session.composerInsertion).toBeNull();

    session.requestComposerInsertAtCursor('待插入');
    session.clear();
    expect(session.composerInsertion).toBeNull();
    session.dispose();
  });

  it('revealMessage loads a pagination window and loadLater continues it', async () => {
    const conversationId = 'reveal-window';
    const page = (from: number, count: number): Message[] =>
      Array.from({ length: count }, (_, index) =>
        textMessage({ id: `m${from + index}`, conversationId, seq: from + index }),
      );
    // Initial open gets only the latest page (seq 100); the target (seq 70) is not loaded.
    state.messages = [textMessage({ id: 'm100', conversationId, seq: 100 })];
    state.messagesListHandler = (raw) => {
      const params = raw as { beforeSeq?: number; afterSeq?: number; limit: number };
      if (params.beforeSeq !== undefined) {
        return page(params.beforeSeq - params.limit, params.limit);
      }
      if (params.afterSeq !== undefined) {
        if (params.afterSeq === 70) return page(71, params.limit);
        return page(params.afterSeq + 1, 2);
      }
      return state.messages;
    };

    const session = new ChatSession();
    await session.open(conversationId);
    expect(session.messages.map((message) => message.seq)).toEqual([100]);

    await expect(session.revealMessage('m70', 70)).resolves.toBe('ok');
    const revealed = session.messages.map((message) => message.seq);
    expect(revealed.length).toBe(30 + 60);
    expect(revealed).toContain(70);
    expect(revealed[0]).toBe(41);
    expect(revealed.at(-1)).toBe(130);
    expect(session.view?.hasEarlier).toBe(true);
    expect(session.view?.hasLater).toBe(true);

    await session.loadLater();
    expect(session.messages.at(-1)?.seq).toBe(132);
    expect(session.view?.hasLater).toBe(false);
    expect(session.view?.hasEarlier).toBe(true);
    emit('message.created', {
      conversationId,
      message: textMessage({ id: 'm133', conversationId, seq: 133 }),
    });
    expect(session.messages.at(-1)?.id).toBe('m133');
    session.dispose();
  });

  it('revealMessage reports not-found for missing/recalled and hidden targets without replacing the window', async () => {
    const conversationId = 'reveal-missing';
    const page = (from: number, count: number): Message[] =>
      Array.from({ length: count }, (_, index) =>
        textMessage({ id: `m${from + index}`, conversationId, seq: from + index }),
      );
    state.messages = [textMessage({ id: 'm100', conversationId, seq: 100 })];
    // Window ending at 70 omits m70 (as if recalled / deleted server-side).
    state.messagesListHandler = (raw) => {
      const params = raw as { beforeSeq?: number; afterSeq?: number; limit: number };
      if (params.beforeSeq !== undefined) return page(41, 29);
      if (params.afterSeq !== undefined) return page(71, 60);
      return state.messages;
    };
    const session = new ChatSession();
    await session.open(conversationId);
    await expect(session.revealMessage('m70', 70)).resolves.toBe('not-found');
    expect(session.messages.map((message) => message.id)).toEqual(['m100']);
    expect(session.view?.hasLater).toBe(false);

    // Target present in the raw window but hidden by the renderer overlay.
    messageVisibility.setHidden('local', conversationId, 'm70', true);
    state.messagesListHandler = (raw) => {
      const params = raw as { beforeSeq?: number; afterSeq?: number; limit: number };
      if (params.beforeSeq !== undefined) return page(41, 30);
      if (params.afterSeq !== undefined) return page(71, 60);
      return state.messages;
    };
    await expect(session.revealMessage('m70', 70)).resolves.toBe('not-found');
    expect(session.messages.map((message) => message.id)).toEqual(['m100']);
    messageVisibility.forget('local', conversationId);
    session.dispose();
  });

  it('revealMessage returns not-found for an already-loaded hidden target', async () => {
    const conversationId = 'reveal-loaded-hidden';
    state.messages = [textMessage({ id: 'm100', conversationId, seq: 100 })];
    messageVisibility.setHidden('local', conversationId, 'm100', true);
    const session = new ChatSession();
    try {
      await session.open(conversationId);
      expect(session.view?.messages[0]?.hidden).toBe(true);
      await expect(session.revealMessage('m100', 100)).resolves.toBe('not-found');
    } finally {
      messageVisibility.forget('local', conversationId);
      session.dispose();
    }
  });

  it('revealMessage on an already-loaded target invalidates in-flight window operations', async () => {
    const conversationId = 'reveal-loaded-race';
    const page = (from: number, count: number): Message[] =>
      Array.from({ length: count }, (_, index) =>
        textMessage({ id: `m${from + index}`, conversationId, seq: from + index }),
      );
    let releaseEarlier!: (messages: Message[]) => void;
    const earlier = new Promise<Message[]>((resolve) => {
      releaseEarlier = resolve;
    });
    state.messages = [textMessage({ id: 'm100', conversationId, seq: 100 })];
    state.messagesListHandler = (raw) => {
      const params = raw as { beforeSeq?: number; limit: number };
      if (params.beforeSeq === 100) return earlier;
      return state.messages;
    };
    const session = new ChatSession();
    await session.open(conversationId);
    const earlierLoad = session.loadEarlier();
    expect(session.view?.loadingEarlier).toBe(true);

    await expect(session.revealMessage('m100', 100)).resolves.toBe('ok');
    expect(session.view?.loadingEarlier).toBe(false);

    releaseEarlier(page(40, 60));
    await earlierLoad;
    expect(session.messages.map((message) => message.id)).toEqual(['m100']);
    expect(session.view?.loadingEarlier).toBe(false);
    session.dispose();
  });

  it('a new message beyond a history window (hasLater) returns to the latest page', async () => {
    const conversationId = 'reveal-has-later-ingest';
    const page = (from: number, count: number): Message[] =>
      Array.from({ length: count }, (_, index) =>
        textMessage({ id: `m${from + index}`, conversationId, seq: from + index }),
      );
    let latest = [textMessage({ id: 'm100', conversationId, seq: 100 })];
    state.messagesListHandler = (raw) => {
      const params = raw as { beforeSeq?: number; afterSeq?: number; limit: number };
      if (params.beforeSeq !== undefined) {
        return page(params.beforeSeq - params.limit, params.limit);
      }
      if (params.afterSeq !== undefined) {
        if (params.afterSeq === 70) return page(71, params.limit);
        return page(params.afterSeq + 1, 2);
      }
      return latest;
    };
    const session = new ChatSession();
    await session.open(conversationId);
    await expect(session.revealMessage('m70', 70)).resolves.toBe('ok');
    expect(session.view?.hasLater).toBe(true);

    latest = page(141, 60);
    emit('message.created', {
      conversationId,
      message: textMessage({ id: 'm200', conversationId, seq: 200 }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.view?.hasLater).toBe(false);
    expect(session.view?.hasEarlier).toBe(true);
    expect(session.messages[0]?.seq).toBe(141);
    expect(session.messages.at(-1)?.seq).toBe(200);
    session.dispose();
  });

  it('send() while hasLater returns the view to the latest page', async () => {
    const conversationId = 'reveal-has-later-send';
    const page = (from: number, count: number): Message[] =>
      Array.from({ length: count }, (_, index) =>
        textMessage({ id: `m${from + index}`, conversationId, seq: from + index }),
      );
    let latest = [textMessage({ id: 'm100', conversationId, seq: 100 })];
    state.messagesListHandler = (raw) => {
      const params = raw as { beforeSeq?: number; afterSeq?: number; limit: number };
      if (params.beforeSeq !== undefined) {
        return page(params.beforeSeq - params.limit, params.limit);
      }
      if (params.afterSeq !== undefined) {
        if (params.afterSeq === 70) return page(71, params.limit);
        return page(params.afterSeq + 1, 2);
      }
      return latest;
    };
    const session = new ChatSession();
    await session.open(conversationId);
    await expect(session.revealMessage('m70', 70)).resolves.toBe('ok');
    expect(session.view?.hasLater).toBe(true);

    latest = page(141, 60);
    await expect(session.send(conversationId, 'hello')).resolves.toEqual({ ok: true });
    expect(state.calls.filter((call) => call.method === 'messages.send')).toHaveLength(1);
    expect(session.view?.hasLater).toBe(false);
    expect(session.view?.hasEarlier).toBe(true);
    expect(session.messages.at(-1)?.seq).toBe(200);
    session.dispose();
  });

  it('loadEarlier and revealMessage share a window generation so a stale prepend is dropped', async () => {
    const conversationId = 'reveal-earlier-race';
    const page = (from: number, count: number): Message[] =>
      Array.from({ length: count }, (_, index) =>
        textMessage({ id: `m${from + index}`, conversationId, seq: from + index }),
      );
    let releaseEarlier!: (messages: Message[]) => void;
    const earlier = new Promise<Message[]>((resolve) => {
      releaseEarlier = resolve;
    });
    state.messages = [textMessage({ id: 'm100', conversationId, seq: 100 })];
    state.messagesListHandler = (raw) => {
      const params = raw as { beforeSeq?: number; afterSeq?: number; limit: number };
      if (params.beforeSeq === 100) return earlier;
      if (params.beforeSeq === 71) return page(41, 30);
      if (params.afterSeq === 70) return page(71, 60);
      return state.messages;
    };
    const session = new ChatSession();
    await session.open(conversationId);
    const earlierLoad = session.loadEarlier();
    expect(session.view?.loadingEarlier).toBe(true);

    await expect(session.revealMessage('m70', 70)).resolves.toBe('ok');
    const revealedSeqs = session.messages.map((message) => message.seq);
    expect(revealedSeqs[0]).toBe(41);
    expect(revealedSeqs.at(-1)).toBe(130);
    expect(session.view?.loadingEarlier).toBe(false);

    releaseEarlier(page(40, 60));
    await earlierLoad;
    expect(session.messages.map((message) => message.seq)).toEqual(revealedSeqs);
    expect(session.view?.loadingEarlier).toBe(false);
    session.dispose();
  });

  it('a superseded revealMessage returns stale and does not overwrite the newer window', async () => {
    const conversationId = 'reveal-race';
    const page = (from: number, count: number): Message[] =>
      Array.from({ length: count }, (_, index) =>
        textMessage({ id: `m${from + index}`, conversationId, seq: from + index }),
      );
    let releaseFirst!: (messages: Message[]) => void;
    const firstBefore = new Promise<Message[]>((resolve) => {
      releaseFirst = resolve;
    });
    state.messages = [textMessage({ id: 'm100', conversationId, seq: 100 })];
    state.messagesListHandler = (raw) => {
      const params = raw as { beforeSeq?: number; afterSeq?: number; limit: number };
      if (params.beforeSeq === 61) return firstBefore;
      if (params.afterSeq === 60) return page(61, 10);
      if (params.beforeSeq === 71) return page(41, 30);
      if (params.afterSeq === 70) return page(71, 60);
      return state.messages;
    };
    const session = new ChatSession();
    await session.open(conversationId);
    const firstReveal = session.revealMessage('m60', 60);
    await expect(session.revealMessage('m70', 70)).resolves.toBe('ok');
    releaseFirst(page(31, 30));
    await expect(firstReveal).resolves.toBe('stale');
    expect(session.messages[0]?.seq).toBe(41);
    expect(session.messages.at(-1)?.seq).toBe(130);
    session.dispose();
  });

  it('loadLater reports failures with a toast and keeps hasLater retryable', async () => {
    const conversationId = 'reveal-load-later-fail';
    const page = (from: number, count: number): Message[] =>
      Array.from({ length: count }, (_, index) =>
        textMessage({ id: `m${from + index}`, conversationId, seq: from + index }),
      );
    state.messages = [textMessage({ id: 'm100', conversationId, seq: 100 })];
    state.messagesListHandler = (raw) => {
      const params = raw as { beforeSeq?: number; afterSeq?: number; limit: number };
      if (params.beforeSeq !== undefined) {
        return page(params.beforeSeq - params.limit, params.limit);
      }
      if (params.afterSeq !== undefined) {
        if (params.afterSeq === 70) return page(71, params.limit);
        throw new Error('network down');
      }
      return state.messages;
    };
    const session = new ChatSession();
    await session.open(conversationId);
    await expect(session.revealMessage('m70', 70)).resolves.toBe('ok');
    expect(session.view?.hasLater).toBe(true);
    const before = session.messages.map((message) => message.id);

    await expect(session.loadLater()).resolves.toBeUndefined();
    expect(session.messages.map((message) => message.id)).toEqual(before);
    expect(session.view?.hasLater).toBe(true);
    expect(session.view?.loadingLater).toBe(false);
    expect(toastMock.error).toHaveBeenCalledTimes(1);
    session.dispose();
  });

  it('chat.jumpToMessage with seq selects the conversation, loads the context window and highlights', async () => {
    chat.start();
    const conversationId = 'jump-window';
    state.messages = [textMessage({ id: 'latest', conversationId, seq: 100 })];
    state.messagesListHandler = (raw) => {
      const params = raw as { beforeSeq?: number; afterSeq?: number; limit: number };
      if (params.beforeSeq !== undefined) {
        return [textMessage({ id: 'target', conversationId, seq: 40 })];
      }
      if (params.afterSeq !== undefined) {
        return [textMessage({ id: 'after', conversationId, seq: 41 })];
      }
      return state.messages;
    };
    await expect(chat.jumpToMessage(conversationId, 'target', { seq: 40 })).resolves.toBe(true);
    expect(chat.currentId).toBe(conversationId);
    expect(chat.main.messages.map((message) => message.id)).toEqual(['target', 'after']);
    expect(chat.highlightMessageId).toBe('target');
    chat.highlightMessageId = null;

    // A missing target keeps jumpToMessage boolean semantics while the detailed
    // entry point tells the search dialog not to confuse it with a stale jump.
    await expect(chat.jumpToMessageResult(conversationId, 'missing', { seq: 40 })).resolves.toBe(
      'not-found',
    );
    await expect(chat.jumpToMessage(conversationId, 'missing', { seq: 40 })).resolves.toBe(false);
  });
  it('pendingMessages：乐观发送条目先上屏，message.created 按预生成消息 id 对账移除', async () => {
    const conversationId = 'session-pending-ok';
    let releaseSend!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    state.messagesSendHandler = async () => {
      await gate;
      return {};
    };
    const session = new ChatSession();
    await session.open(conversationId);
    const localId = session.enqueueOptimisticSend({
      source: 'local',
      conversationId,
      text: '乐观消息',
      mentions: [],
      replyTo: null,
      client: { id: 'client_local', name: '设备' },
      uploads: [],
      restore: { doc: EMPTY_COMPOSER_DOC, mentions: [], reply: null },
    });
    const pending = session.pendingMessages;
    expect(pending).toHaveLength(1);
    expect(pending[0]?.content).toMatchObject({ text: '乐观消息' });
    expect(pending[0]?.pending).toMatchObject({ localId, state: 'sending' });
    const messageId = pending[0]!.id;

    // 真实消息落库事件（同 messageId）到达：待发条目立即让位给真实消息。
    emit('message.created', {
      conversationId,
      message: textMessage({
        id: messageId,
        conversationId,
        seq: 1,
        content: { text: '乐观消息' },
        mentions: [],
        batchId: null,
        ownerBotId: null,
        taskId: null,
      }),
    });
    expect(session.pendingMessages).toEqual([]);
    expect(session.messages.map((message) => message.id)).toEqual([messageId]);
    releaseSend();
    await new Promise((resolve) => setTimeout(resolve, 0));
    session.dispose();
  });

  it('失败待发消息可请求撤回并取出恢复信息（只允许当前视图的失败条目）', async () => {
    const conversationId = 'session-pending-failed';
    state.messagesSendHandler = () => {
      throw Object.assign(new Error('offline'), { code: 'INTERNAL' });
    };
    const session = new ChatSession();
    await session.open(conversationId);
    const localId = session.enqueueOptimisticSend({
      source: 'local',
      conversationId,
      text: '会失败',
      mentions: [],
      replyTo: null,
      client: null,
      uploads: [],
      restore: { doc: EMPTY_COMPOSER_DOC, mentions: ['bot_1'], reply: null },
    });
    await vi.waitFor(() => expect(session.pendingMessages[0]?.pending?.state).toBe('failed'));
    expect(session.retryPending('unknown')).toBe(false);
    session.requestPendingWithdraw(localId);
    expect(session.pendingWithdrawRequest?.localId).toBe(localId);
    const withdrawn = session.withdrawPending(localId);
    expect(withdrawn?.pending.localId).toBe(localId);
    expect(withdrawn?.pending.restore.mentions).toEqual(['bot_1']);
    expect(session.pendingMessages).toEqual([]);
    expect(session.withdrawPending(localId)).toBeNull();
    session.dispose();
  });
});
