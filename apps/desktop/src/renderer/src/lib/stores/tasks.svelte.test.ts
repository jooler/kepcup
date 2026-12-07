import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskView } from '@kepcup/shared';

/**
 * 任务执行过程页的导航状态（docs/design/42-task-run-view.md）：打开时记下
 * taskId 并确保任务视图已加载，关闭时清空；空 id 不改变当前页面。
 */

const {
  calls,
  getResult,
  injectResult,
  eventHandlers,
  teamEventHandlers,
  teamConnectedHandlers,
  failTeamGet,
  getDeferred,
  sources,
} = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; payload: Record<string, unknown> }>,
  getResult: { task: null as TaskView | null },
  injectResult: { delivery: 'delivered' as 'delivered' | 'queued' },
  eventHandlers: {} as Record<string, Array<(payload: unknown) => void>>,
  teamEventHandlers: {} as Record<string, Record<string, Array<(payload: unknown) => void>>>,
  teamConnectedHandlers: {} as Record<string, Array<() => void>>,
  failTeamGet: { value: false },
  getDeferred: { promise: null as Promise<void> | null },
  sources: [] as string[],
}));

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      (eventHandlers[event] ??= []).push(handler);
      return () => {
        eventHandlers[event] = (eventHandlers[event] ?? []).filter((item) => item !== handler);
      };
    },
    onConnected: () => () => undefined,
    call: async (method: string, payload: Record<string, unknown> = {}) => {
      calls.push({ method, payload });
      if (method === 'tasks.get') {
        if (getDeferred.promise !== null) await getDeferred.promise;
        return getResult;
      }
      if (method === 'tasks.active') return { tasks: [] };
      if (method === 'tasks.inject') return { delivery: injectResult.delivery };
      return {};
    },
  },
}));

// tasks store 的 ensure / answer 按会话来源走 connections；本机场景恒 local。
// 团队来源用独立连接对象，事件/重连处理器按来源隔离，避免污染本机用例。
vi.mock('$lib/rpc/connections.svelte', async () => {
  const { core } = await import('$lib/rpc/client.svelte');
  interface TeamConnectionStub {
    status: string;
    memberId: string;
    onEvent: (event: string, handler: (payload: unknown) => void) => () => void;
    onConnected: (handler: () => void) => () => void;
    call: (method: string, payload?: Record<string, unknown>) => Promise<unknown>;
  }
  const teamConnections = new Map<string, TeamConnectionStub>();
  return {
    refKey: (ref: { source: string; id: string }) => `${ref.source}::${ref.id}`,
    parseRefKey: (key: string) => {
      const separator = key.indexOf('::');
      if (separator <= 0) return null;
      const source = key.slice(0, separator);
      const id = key.slice(separator + 2);
      if (id.length === 0) return null;
      if (source !== 'local' && !source.startsWith('team:')) return null;
      return { source, id };
    },
    connections: {
      get: (source: string) => {
        sources.push(source);
        if (source === 'local') return core;
        let connection = teamConnections.get(source);
        if (connection === undefined) {
          connection = {
            status: 'connected',
            memberId: 'mbr_team',
            onEvent: (event: string, handler: (payload: unknown) => void) => {
              const byEvent = (teamEventHandlers[source] ??= {});
              (byEvent[event] ??= []).push(handler);
              return () => {
                byEvent[event] = (byEvent[event] ?? []).filter((item) => item !== handler);
              };
            },
            onConnected: (handler: () => void) => {
              (teamConnectedHandlers[source] ??= []).push(handler);
              return () => {
                teamConnectedHandlers[source] = (teamConnectedHandlers[source] ?? []).filter(
                  (item) => item !== handler,
                );
              };
            },
            call: async (method: string, payload: Record<string, unknown> = {}) => {
              if (method === 'tasks.get' && failTeamGet.value) throw new Error('team offline');
              return core.call(method, payload);
            },
          };
          teamConnections.set(source, connection);
        }
        return connection;
      },
    },
  };
});

const { tasks, taskViewKey } = await import('./tasks.svelte');
const localKey = (taskId: string): string => taskViewKey('local', taskId);

function taskView(taskId: string, state: TaskView['state'] = 'running'): TaskView {
  return {
    taskId,
    botId: 'bot_1',
    conversationId: 'conv_1',
    title: `任务 ${taskId}`,
    state,
    status: state === 'completed' ? 'completed' : 'running',
    background: false,
    writes: false,
    writeDomains: null,
    claims: [],
    cwdKind: 'workspace',
    queueReason: null,
    awaitingInput: false,
    questionMessageId: null,
    createdAt: 1,
    startedAt: 2,
    endedAt: state === 'completed' ? 3 : null,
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
}

describe('tasks.openDetail / closeDetail', () => {
  beforeEach(() => {
    calls.length = 0;
    sources.length = 0;
    getResult.task = null;
    getDeferred.promise = null;
    tasks.byId = {};
    tasks.closeDetail();
  });

  it('opens the task and loads its view', async () => {
    const view = taskView('task_1');
    getResult.task = view;
    tasks.openDetail('task_1');
    expect(tasks.openTaskId).toBe('task_1');
    expect(calls).toContainEqual({ method: 'tasks.get', payload: { taskId: 'task_1' } });
    await vi.waitFor(() => expect(tasks.viewOf('task_1')).toEqual(view));
  });

  it('switches to another task', () => {
    tasks.openDetail('task_1');
    tasks.openDetail('task_2');
    expect(tasks.openTaskId).toBe('task_2');
  });

  it('keeps settled views for every conversation a session still holds', async () => {
    const settled = { ...taskView('done_a', 'completed'), conversationId: 'conv_a' };
    const other = { ...taskView('done_b', 'completed'), conversationId: 'conv_b' };
    const running = { ...taskView('run_c', 'running'), conversationId: 'conv_c' };
    tasks.byId = {
      [localKey('done_a')]: settled,
      [localKey('done_b')]: other,
      [localKey('run_c')]: running,
    };
    tasks.retain('conv_a');
    tasks.retain('conv_b');
    await tasks.loadActive('conv_a');
    expect(tasks.viewOf('done_a')).toEqual(settled);
    expect(tasks.viewOf('done_b')).toEqual(other);
    expect(tasks.viewOf('run_c')).toEqual(running);

    tasks.release('conv_b');
    expect(tasks.viewOf('done_b')).toBeNull();
    expect(tasks.viewOf('done_a')).toEqual(settled);
    expect(tasks.viewOf('run_c')).toEqual(running);
    tasks.release('conv_a');
  });

  it('ignores an empty id', () => {
    tasks.openDetail('task_1');
    tasks.openDetail('');
    expect(tasks.openTaskId).toBe('task_1');
  });

  it('closes the execution view', () => {
    tasks.openDetail('task_1');
    tasks.closeDetail();
    expect(tasks.openTaskId).toBeNull();
  });

  it('remembers the task page per conversation and restores it on return', () => {
    tasks.openDetail('task_a', null, 'conv_a');
    tasks.enterConversation('conv_b');
    expect(tasks.openTaskId).toBeNull();
    tasks.enterConversation('conv_a');
    expect(tasks.openTaskId).toBe('task_a');
    // Leaving the conversation (list / workbench) hides the page but keeps the memory.
    tasks.enterConversation(null);
    expect(tasks.openTaskId).toBeNull();
    tasks.enterConversation('conv_a');
    expect(tasks.openTaskId).toBe('task_a');
    // An explicit return forgets it: switching back lands on the message list.
    tasks.closeDetail();
    expect(tasks.openTaskId).toBeNull();
    tasks.enterConversation('conv_b');
    tasks.enterConversation('conv_a');
    expect(tasks.openTaskId).toBeNull();
    tasks.enterConversation(null);
  });

  it('forgets the page when its conversation is gone', () => {
    tasks.openDetail('task_gone', null, 'conv_gone');
    tasks.forgetConversation('conv_gone');
    expect(tasks.openTaskId).toBeNull();
    tasks.enterConversation('conv_other');
    tasks.enterConversation('conv_gone');
    expect(tasks.openTaskId).toBeNull();
    tasks.enterConversation(null);
  });
});

describe('tasks 的会话来源路由（团队任务）', () => {
  beforeEach(() => {
    calls.length = 0;
    sources.length = 0;
    getResult.task = null;
    failTeamGet.value = false;
    tasks.byId = {};
  });

  it('ensure / answer / cancel / retry 走会话对应的 connection，而不是恒走本地 core', async () => {
    getResult.task = taskView('task_team');
    await tasks.ensure('task_team', 'team:h1');
    await tasks.answer('msg_q', 'A', undefined, 'team:h1');
    await tasks.cancel('task_team', 'team:h1');
    await tasks.retry('task_team', false, 'team:h1');
    expect(sources.length).toBeGreaterThanOrEqual(4);
    expect(sources.every((source) => source === 'team:h1')).toBe(true);
    expect(calls).toContainEqual({
      method: 'tasks.get',
      payload: { taskId: 'task_team' },
    });
    expect(calls).toContainEqual({
      method: 'tasks.answer',
      payload: { messageId: 'msg_q', answer: 'A' },
    });
    expect(calls).toContainEqual({
      method: 'runs.cancel',
      payload: { runId: 'task_team' },
    });
    expect(calls).toContainEqual({
      method: 'runs.retry',
      payload: { runId: 'task_team' },
    });
  });

  it('团队 task.updated 更新缓存并记录来源', async () => {
    await tasks.ensure('task_event', 'team:h1');
    const view = taskView('task_event');
    for (const handler of teamEventHandlers['team:h1']?.['task.updated'] ?? []) {
      handler({ task: view });
    }
    expect(tasks.viewOf('task_event')).toEqual(view);
    expect(tasks.sourceOf('task_event')).toBe('team:h1');
  });

  it('团队首次加载失败后，连接恢复自动重试', async () => {
    failTeamGet.value = true;
    await tasks.ensure('task_retry', 'team:h1');
    expect(tasks.viewOf('task_retry')).toBeNull();
    failTeamGet.value = false;
    getResult.task = taskView('task_retry');
    for (const handler of teamConnectedHandlers['team:h1'] ?? []) handler();
    await vi.waitFor(() => expect(tasks.viewOf('task_retry')).toBeDefined());
    expect(tasks.sourceOf('task_retry')).toBe('team:h1');
  });

  it('reload / inject 缺省沿用任务已记录的来源', async () => {
    getResult.task = taskView('task_default');
    await tasks.ensure('task_default', 'team:h1');
    sources.length = 0;
    calls.length = 0;
    tasks.reload('task_default');
    await tasks.inject('task_default', '继续');
    await vi.waitFor(() => {
      expect(sources.length).toBeGreaterThan(0);
      expect(sources.every((source) => source === 'team:h1')).toBe(true);
    });
    expect(calls).toContainEqual({
      method: 'tasks.inject',
      payload: { taskId: 'task_default', text: '继续' },
    });
  });

  it('同一 taskId 在本机 / 团队各有一份缓存，互不覆盖', async () => {
    const local = { ...taskView('same_task'), title: '本机任务' };
    const team = { ...taskView('same_task'), title: '团队任务' };
    getResult.task = local;
    await tasks.ensure('same_task', 'local');
    getResult.task = team;
    await tasks.ensure('same_task', 'team:h1');
    expect(tasks.viewOf('same_task', 'local')?.title).toBe('本机任务');
    expect(tasks.viewOf('same_task', 'team:h1')?.title).toBe('团队任务');
  });

  it('openDetail 记住页面来源，enterConversation 恢复后注入仍走团队连接', async () => {
    getResult.task = {
      ...taskView('task_pinned', 'running'),
      conversationId: 'conv_team_page',
    };
    await tasks.ensure('task_pinned', 'team:h1');
    tasks.openDetail('task_pinned', null, 'conv_team_page', 'team:h1');
    tasks.enterConversation('conv_other');
    tasks.enterConversation('conv_team_page');
    expect(tasks.openTaskId).toBe('task_pinned');
    sources.length = 0;
    await tasks.inject('task_pinned', '继续');
    expect(sources.every((source) => source === 'team:h1')).toBe(true);
  });

  it('缓存回收：被会话 retain 的团队任务保留，未 retain 的已结算视图清理', async () => {
    getResult.task = { ...taskView('task_team_keep', 'completed'), conversationId: 'conv_team' };
    tasks.retain('conv_team');
    await tasks.ensure('task_team_keep', 'team:h1');
    getResult.task = {
      ...taskView('task_team_gone', 'completed'),
      conversationId: 'conv_team_gone',
    };
    await tasks.ensure('task_team_gone', 'team:h1');
    tasks.byId = {
      ...tasks.byId,
      [localKey('task_local_done')]: {
        ...taskView('task_local_done', 'completed'),
        conversationId: 'conv_other',
      },
    };
    await tasks.loadActive('conv_active');
    expect(tasks.viewOf('task_team_keep')).toBeDefined();
    expect(tasks.viewOf('task_team_gone')).toBeNull();
    expect(tasks.viewOf('task_local_done')).toBeNull();
    tasks.release('conv_team');
  });
});

describe('tasks.inject（D115 任务直注，docs/design/56 §1）', () => {
  beforeEach(() => {
    calls.length = 0;
    injectResult.delivery = 'delivered';
  });

  it('sends tasks.inject and returns the delivery verdict', async () => {
    injectResult.delivery = 'queued';
    const delivery = await tasks.inject('task_1', '先看 README');
    expect(delivery).toBe('queued');
    expect(calls).toContainEqual({
      method: 'tasks.inject',
      payload: { taskId: 'task_1', text: '先看 README' },
    });
  });

  it('D115 附件直注：随注入携带 attachmentIds；纯附件允许空文本', async () => {
    await tasks.inject('task_1', '看看这张图', ['att_1']);
    expect(calls.at(-1)).toEqual({
      method: 'tasks.inject',
      payload: { taskId: 'task_1', text: '看看这张图', attachmentIds: ['att_1'] },
    });
    await tasks.inject('task_1', '', ['att_1']);
    expect(calls.at(-1)).toEqual({
      method: 'tasks.inject',
      payload: { taskId: 'task_1', text: '', attachmentIds: ['att_1'] },
    });
    // 无附件调用不携带 attachmentIds 字段（与既有契约兼容）。
    await tasks.inject('task_1', '纯文本');
    expect(calls.at(-1)).toEqual({
      method: 'tasks.inject',
      payload: { taskId: 'task_1', text: '纯文本' },
    });
  });
});

describe('终态 run.status 兜底刷新执行报告', () => {
  beforeEach(() => {
    calls.length = 0;
    sources.length = 0;
    getResult.task = null;
    getDeferred.promise = null;
    tasks.byId = {};
    tasks.closeDetail();
  });

  it('completed 的 run.status 会重拉任务视图（含 result），不长期停在进行中', async () => {
    const running = taskView('task_steer');
    tasks.byId = { [localKey('task_steer')]: running };
    // 注册监听：open / ensure 会 start()。
    getResult.task = running;
    tasks.openDetail('task_steer');
    const completed: TaskView = {
      ...taskView('task_steer', 'completed'),
      result: { text: 'RESULT 直注完成', status: 'completed' },
    };
    getResult.task = completed;
    for (const handler of eventHandlers['run.status'] ?? []) {
      handler({ run: { id: 'task_steer', loopType: 'task', status: 'completed' } });
    }
    await vi.waitFor(() => {
      expect(tasks.viewOf('task_steer')?.state).toBe('completed');
      expect(tasks.viewOf('task_steer')?.result?.text).toBe('RESULT 直注完成');
    });
  });

  it('重拉得到的终态视图不会被在途的运行中 task.updated 丢掉', async () => {
    const running = taskView('task_steer');
    tasks.byId = { [localKey('task_steer')]: running };
    getResult.task = running;
    tasks.openDetail('task_steer');
    const completed: TaskView = {
      ...taskView('task_steer', 'completed'),
      result: { text: 'RESULT 直注完成', status: 'completed' },
    };
    getResult.task = completed;
    let resume: () => void = () => undefined;
    getDeferred.promise = new Promise<void>((resolve) => {
      resume = resolve;
    });
    tasks.reload('task_steer');
    for (const handler of eventHandlers['task.updated'] ?? []) {
      handler({ task: running });
    }
    expect(tasks.viewOf('task_steer')?.state).toBe('running');
    resume();
    await vi.waitFor(() => {
      expect(tasks.viewOf('task_steer')?.state).toBe('completed');
      expect(tasks.viewOf('task_steer')?.result?.text).toBe('RESULT 直注完成');
    });
  });

  it('会话里来了新消息时，若任务视图仍是进行中则补拉终态报告', async () => {
    const running = taskView('task_steer');
    tasks.byId = { [localKey('task_steer')]: running };
    getResult.task = running;
    tasks.openDetail('task_steer');
    const completed: TaskView = {
      ...taskView('task_steer', 'completed'),
      result: { text: 'RESULT 直注完成', status: 'completed' },
    };
    getResult.task = completed;
    for (const handler of eventHandlers['message.created'] ?? []) {
      handler({ conversationId: 'conv_1', message: { id: 'wake' } });
    }
    await vi.waitFor(() => {
      expect(tasks.viewOf('task_steer')?.state).toBe('completed');
      expect(tasks.viewOf('task_steer')?.result?.text).toBe('RESULT 直注完成');
    });
  });

  it('conversation.updated 也会为该会话仍在进行中的任务补拉视图', async () => {
    const running = taskView('task_steer');
    tasks.byId = { [localKey('task_steer')]: running };
    getResult.task = running;
    tasks.openDetail('task_steer');
    const completed: TaskView = {
      ...taskView('task_steer', 'completed'),
      result: { text: 'RESULT 直注完成', status: 'completed' },
    };
    getResult.task = completed;
    for (const handler of eventHandlers['conversation.updated'] ?? []) {
      handler({ conversation: { id: 'conv_1' } });
    }
    await vi.waitFor(() => {
      expect(tasks.viewOf('task_steer')?.state).toBe('completed');
      expect(tasks.viewOf('task_steer')?.result?.text).toBe('RESULT 直注完成');
    });
  });

  it('唤醒已到但 tasks.get 仍返回进行中时，用时间线原文补结算报告', async () => {
    const running = taskView('task_steer');
    tasks.byId = { [localKey('task_steer')]: running };
    getResult.task = running;
    tasks.openDetail('task_steer');
    tasks.noteTerminalFromTranscript('task_steer', 'RESULT 直注完成');
    await vi.waitFor(() => {
      expect(tasks.viewOf('task_steer')?.state).toBe('completed');
      expect(tasks.viewOf('task_steer')?.result?.text).toBe('RESULT 直注完成');
    });
  });

  it('补结算后的轮询若仍拉到进行中，不会把终态视图打回去', async () => {
    const running = taskView('task_steer');
    tasks.byId = { [localKey('task_steer')]: running };
    getResult.task = running;
    tasks.openDetail('task_steer');
    tasks.noteTerminalFromTranscript('task_steer', 'RESULT 直注完成');
    await vi.waitFor(() => {
      expect(tasks.viewOf('task_steer')?.state).toBe('completed');
    });
    tasks.reload('task_steer');
    await Promise.resolve();
    await Promise.resolve();
    expect(tasks.viewOf('task_steer')?.state).toBe('completed');
    expect(tasks.viewOf('task_steer')?.result?.text).toBe('RESULT 直注完成');
  });
});
