import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskView } from '@kepcup/shared';

/**
 * 项目组「任务」页 store：`tasks.listByProject` 拉取 + `task.updated` 增量续期
 * ——已有行原位替换（不打破倒序）；已知会话（项目会话 / 见过的卡片会话）的新行
 * 直接插入；未知会话的推送去抖重拉（新卡片的第一条任务靠它出现）；换项目清空。
 */

const { calls, listResult, handlers, state } = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; payload: Record<string, unknown> }>,
  listResult: { tasks: [] as TaskView[] },
  handlers: {} as Record<string, (payload: unknown) => void>,
  state: { failNext: false },
}));

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      handlers[event] = handler;
      return () => undefined;
    },
    call: async (method: string, payload: Record<string, unknown> = {}) => {
      calls.push({ method, payload });
      if (state.failNext) {
        state.failNext = false;
        throw new Error('boom');
      }
      if (method === 'tasks.listByProject') return listResult;
      return {};
    },
  },
}));

const { projectTasks } = await import('./project-tasks.svelte');

function taskView(taskId: string, overrides: Partial<TaskView> = {}): TaskView {
  return {
    taskId,
    botId: 'bot_a',
    conversationId: 'conv_project',
    title: `任务 ${taskId}`,
    state: 'running',
    status: 'running',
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
    endedAt: null,
    error: null,
    cancelReason: null,
    injects: [],
    lastProgress: null,
    changes: null,
    setup: null,
    continuesTaskId: null,
    continuedByTaskId: null,
    capabilities: [],
    ...overrides,
  };
}

describe('projectTasks（项目组任务页数据源）', () => {
  beforeEach(() => {
    calls.length = 0;
    listResult.tasks = [];
    state.failNext = false;
    projectTasks.projectId = null;
    projectTasks.items = [];
    projectTasks.loading = false;
  });

  it('按项目拉全量任务（含终态），created_at 倒序', async () => {
    listResult.tasks = [
      taskView('new', { createdAt: 30 }),
      taskView('done', { createdAt: 10, state: 'completed', status: 'completed' }),
    ];
    await projectTasks.load('conv_project');
    expect(calls).toContainEqual({
      method: 'tasks.listByProject',
      payload: { projectId: 'conv_project' },
    });
    expect(projectTasks.projectId).toBe('conv_project');
    expect(projectTasks.items.map((task) => task.taskId)).toEqual(['new', 'done']);
    expect(projectTasks.loading).toBe(false);
  });

  it('已知会话的推送：已有行原位替换、新任务按时间插入正确位置', async () => {
    listResult.tasks = [taskView('older', { createdAt: 10 })];
    await projectTasks.load('conv_project');
    handlers['task.updated']?.({ task: taskView('older', { createdAt: 10, state: 'completed' }) });
    expect(projectTasks.items[0]?.state).toBe('completed');

    handlers['task.updated']?.({ task: taskView('newest', { createdAt: 40 }) });
    expect(projectTasks.items.map((task) => task.taskId)).toEqual(['newest', 'older']);
  });

  it('见过的卡片会话里的新任务直接并入列表', async () => {
    listResult.tasks = [taskView('card_task', { conversationId: 'conv_card', createdAt: 10 })];
    await projectTasks.load('conv_project');
    handlers['task.updated']?.({ task: taskView('card_later', { conversationId: 'conv_card', createdAt: 20 }) });
    expect(projectTasks.items.map((task) => task.taskId)).toEqual(['card_later', 'card_task']);
  });

  it('未知会话的推送触发一次去抖重拉（不立刻改列表）', async () => {
    vi.useFakeTimers();
    try {
      listResult.tasks = [taskView('known', { createdAt: 10 })];
      await projectTasks.load('conv_project');
      const before = calls.length;
      handlers['task.updated']?.({ task: taskView('other', { conversationId: 'conv_other', createdAt: 20 }) });
      expect(projectTasks.items.map((task) => task.taskId)).toEqual(['known']);
      expect(calls.length).toBe(before);
      listResult.tasks = [taskView('known', { createdAt: 10 }), taskView('other', { conversationId: 'conv_other', createdAt: 20 })];
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls.filter((call) => call.method === 'tasks.listByProject')).toHaveLength(2);
      expect(projectTasks.items.map((task) => task.taskId)).toEqual(['other', 'known']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('换项目先清空，响应只落在当前项目上', async () => {
    listResult.tasks = [taskView('a', { createdAt: 10 })];
    await projectTasks.load('conv_project');
    listResult.tasks = [taskView('b', { createdAt: 20 })];
    await projectTasks.load('conv_next');
    expect(projectTasks.projectId).toBe('conv_next');
    expect(projectTasks.items.map((task) => task.taskId)).toEqual(['b']);
  });

  it('拉取失败保留当前列表并退出 loading（页面不清空）', async () => {
    listResult.tasks = [taskView('kept', { createdAt: 10 })];
    await projectTasks.load('conv_project');
    state.failNext = true;
    await projectTasks.load('conv_project');
    expect(projectTasks.items.map((task) => task.taskId)).toEqual(['kept']);
    expect(projectTasks.loading).toBe(false);
  });
});
