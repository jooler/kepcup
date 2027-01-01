import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Run } from '@kepcup/shared';
import type { TeamConversationRow } from './chat-team.svelte';

/**
 * 侧栏会话缓存的事件路径（v2.3）：bot_direct 委派交换会话只经药丸详情的
 * dialog session 呈现——conversation.updated 推送不得把它插进左栏（启动拉
 * 取的列表 core 侧已排除 bot_direct，这里是事件路径的对应过滤）。
 */

const { handlers, state } = vi.hoisted(() => ({
  handlers: new Map<string, Set<(payload: unknown) => void>>(),
  state: { calls: [] as string[] },
}));

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: (name: string, handler: (payload: unknown) => void) => {
      const set = handlers.get(name) ?? new Set();
      set.add(handler);
      handlers.set(name, set);
      return () => set.delete(handler);
    },
    call: async (method: string) => {
      state.calls.push(method);
      return { conversations: [], conversation: null, messages: [], ok: true };
    },
  },
}));

const { chat } = await import('./chat.svelte');

function conversationRow(type: string, id: string): Record<string, unknown> {
  return {
    id,
    type,
    title: null,
    directBotId: type === 'direct' ? 'bot_a' : null,
    workdirId: null,
    readOnly: false,
    archivedAt: null,
    summary: null,
    summaryUptoSeq: 0,
    lastSeq: 0,
    lastReadSeq: 0,
    lastMessageAt: null,
    createdAt: 1,
    unreadCount: 0,
    runningBotIds: [],
    ...(type === 'direct' ? { bot: { id: 'bot_a', name: '甲', status: 'active' } } : {}),
  };
}

const emit = (event: string, payload: unknown): void => {
  for (const handler of handlers.get(event) ?? []) handler(payload);
};

function runOf(overrides: Partial<Run>): Run {
  return {
    id: 'run_1',
    conversationId: 'conv_a',
    botId: 'bot_a',
    status: 'running',
    createdAt: 1,
    ...overrides,
  } as Run;
}

/** Seed one left-column row plus the running-marker map (as conversation load does). */
function seedRunning(conversationId: string, runningBotIds: string[]): void {
  chat.conversations = [
    {
      ...conversationRow('direct', conversationId),
      runningBotIds,
    } as unknown as (typeof chat.conversations)[number],
  ];
  chat.runningByConversation = { [conversationId]: [...runningBotIds] };
}

beforeEach(() => {
  state.calls.length = 0;
  chat.conversations = [];
  chat.cancelTeamBotCreate();
  chat.cancelProjectCompose();
  chat.runningByConversation = {};
  chat.team.slices = {};
  chat.start();
});

describe('侧栏绿点（D153）', () => {
  it('后台 run 的 active / terminal 事件都不点亮或熄灭绿点', () => {
    seedRunning('conv_a', ['bot_fg']);
    emit('run.status', { run: runOf({ id: 'run_bg', botId: 'bot_fg', background: true }) });
    expect(chat.conversations[0]?.runningBotIds).toEqual(['bot_fg']);
    expect(chat.runningByConversation.conv_a).toEqual(['bot_fg']);

    // 后台终态不得误删同一 Bot 的前台标记。
    emit('run.status', {
      run: runOf({ id: 'run_bg', botId: 'bot_fg', status: 'completed', background: true }),
    });
    expect(chat.conversations[0]?.runningBotIds).toEqual(['bot_fg']);
    expect(chat.runningByConversation.conv_a).toEqual(['bot_fg']);
  });

  it('前台 run 照常点亮与熄灭（对照）', () => {
    seedRunning('conv_a', []);
    emit('run.status', { run: runOf({ id: 'run_fg', botId: 'bot_fg' }) });
    expect(chat.conversations[0]?.runningBotIds).toEqual(['bot_fg']);
    expect(chat.runningByConversation.conv_a).toEqual(['bot_fg']);

    emit('run.status', { run: runOf({ id: 'run_fg', botId: 'bot_fg', status: 'completed' }) });
    expect(chat.conversations[0]?.runningBotIds).toEqual([]);
    expect(chat.runningByConversation.conv_a).toEqual([]);
  });
});

describe('团队切片侧栏绿点（D153）', () => {
  const TEAM = 'team:hash1';
  const teamRunning = (): string[] => chat.team.slices.hash1?.conversations[0]?.runningBotIds ?? [];

  function seedTeam(runningBotIds: string[]): void {
    chat.team.slices = {
      hash1: {
        serverHash: 'hash1',
        conversations: [{ id: 'conv_t', runningBotIds } as unknown as TeamConversationRow],
        lastMessageText: {},
      },
    };
  }

  it('后台 run 的 active / terminal 事件都不改 runningBotIds', () => {
    seedTeam(['bot_fg']);
    chat.team.applyRunning(TEAM, runOf({ conversationId: 'conv_t', background: true }));
    expect(teamRunning()).toEqual(['bot_fg']);

    // 后台终态不得误删同一 Bot 的前台标记。
    chat.team.applyRunning(
      TEAM,
      runOf({ conversationId: 'conv_t', status: 'completed', background: true }),
    );
    expect(teamRunning()).toEqual(['bot_fg']);
  });

  it('前台 run 照常点亮与熄灭（对照）', () => {
    seedTeam([]);
    chat.team.applyRunning(TEAM, runOf({ conversationId: 'conv_t', botId: 'bot_fg' }));
    expect(teamRunning()).toEqual(['bot_fg']);

    chat.team.applyRunning(
      TEAM,
      runOf({ conversationId: 'conv_t', botId: 'bot_fg', status: 'completed' }),
    );
    expect(teamRunning()).toEqual([]);
  });
});

describe('侧栏事件路径（v2.3）', () => {
  it('bot_direct 交换会话的更新不进左榜', () => {
    emit('conversation.updated', { conversation: conversationRow('bot_direct', 'conv_ex') });
    expect(chat.conversations.map((c) => c.id)).not.toContain('conv_ex');
  });

  it('跨实例委派隐藏会话（remote_delegation）的更新也不进左栏', () => {
    emit('conversation.updated', {
      conversation: conversationRow('remote_delegation', 'conv_remote'),
    });
    expect(chat.conversations.map((c) => c.id)).not.toContain('conv_remote');
  });

  it('普通直聊的更新照常进左栏（对照）', () => {
    emit('conversation.updated', { conversation: conversationRow('direct', 'conv_a') });
    expect(chat.conversations.map((c) => c.id)).toContain('conv_a');
  });

  it('归档对话收到新消息恢复（archivedAt 变回 null）后重新进入左栏', () => {
    const archived = conversationRow('direct', 'conv_restore');
    emit('conversation.updated', { conversation: { ...archived, archivedAt: 123 } });
    expect(chat.conversations.map((c) => c.id)).not.toContain('conv_restore');

    emit('conversation.updated', { conversation: { ...archived, archivedAt: null } });
    expect(chat.conversations.map((c) => c.id)).toContain('conv_restore');
  });
});

describe('多团队服务器新建 Bot 的选择态', () => {
  it('begin 置起 / cancel 清空，且与项目组草稿互斥', () => {
    chat.beginTeamBotCreate('private');
    expect(chat.teamBotCreate).toEqual({ mode: 'private' });
    expect(chat.activeId).toBe(null);

    chat.beginProjectCompose();
    expect(chat.teamBotCreate).toBe(null);
    expect(chat.composingProject).toBe(true);

    chat.beginTeamBotCreate('public');
    expect(chat.composingProject).toBe(false);
    expect(chat.teamBotCreate).toEqual({ mode: 'public' });

    chat.cancelTeamBotCreate();
    expect(chat.teamBotCreate).toBe(null);
  });

  it('显式切换会话 / close / leaveCurrent 都会清掉选择态', async () => {
    chat.beginTeamBotCreate('private');
    await chat.select('conv_missing');
    expect(chat.teamBotCreate).toBe(null);

    chat.beginTeamBotCreate('private');
    chat.close();
    expect(chat.teamBotCreate).toBe(null);

    chat.beginTeamBotCreate('private');
    chat.leaveCurrent();
    expect(chat.teamBotCreate).toBe(null);
  });
});
