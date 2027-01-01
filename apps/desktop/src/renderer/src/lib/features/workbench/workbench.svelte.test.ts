import { flushSync } from 'svelte';
import type { ChecklistFeedback, ChecklistItem, Memo, TodoEntry } from '@kepcup/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 工作台 store（D90）：挂载时拉全量并订阅四个 changed 事件，事件去抖后重拉；卸载后不再订阅；
 * focusTodo 切到工作台并打开抽屉；写操作的就地更新；待办清单（checklist）的筛选 / 增删改查与
 * 草稿 / 筛选 / tab 的跨卸载保留。真实的 Svelte 响应式运行时（desktop-svelte 项目）。
 */

const calls: Array<{ method: string; params: unknown }> = [];
const handlers = new Map<string, Set<(payload: unknown) => void>>();
let todosResult: unknown[] = [];
let checklistResult: ChecklistItem[] = [];
let failTodos = false;
let failMemos = false;
let failChecklist = false;
let checklistWriteError: unknown = null;
let feedbackResult: Record<string, ChecklistFeedback[]> = {};
let addFeedbackNotified = false;
let failFeedback = false;
let feedbackError: unknown = null;

function memoFx(id: string, patch: Partial<Memo> = {}): Memo {
  return {
    id,
    body: id,
    pinned: false,
    source: 'user',
    createdAt: 1,
    updatedAt: 1,
    sortAt: 1,
    deletedAt: null,
    groupId: null,
    position: 1,
    ...patch,
  };
}

function feedbackFx(id: string, patch: Partial<ChecklistFeedback> = {}): ChecklistFeedback {
  return {
    id,
    itemId: 'a',
    content: id,
    authorSource: 'user',
    authorBotId: null,
    createdAt: 1,
    ...patch,
  };
}

function checklistFx(id: string, patch: Partial<ChecklistItem> = {}): ChecklistItem {
  return {
    id,
    title: id,
    notes: '',
    done: false,
    doneAt: null,
    source: 'user',
    botId: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
      return () => set.delete(handler);
    },
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      switch (method) {
        case 'todos.list':
          if (failTodos) throw new Error('boom');
          return { todos: todosResult };
        case 'schedules.list':
          return { schedules: [] };
        case 'checklist.list':
          if (failChecklist) throw new Error('boom');
          return { items: checklistResult };
        case 'checklist.create': {
          if (failChecklist) throw new Error('boom');
          const p = params as { title: string; notes?: string };
          return {
            item: checklistFx('chk_new', {
              title: p.title,
              notes: p.notes ?? '',
              createdAt: 5,
            }),
          };
        }
        case 'checklist.update': {
          if (checklistWriteError !== null) throw checklistWriteError;
          if (failChecklist) throw new Error('boom');
          const p = params as { id: string; title?: string; notes?: string };
          const current = checklistResult.find((item) => item.id === p.id) ?? checklistFx(p.id);
          const next: ChecklistItem = {
            ...current,
            ...(p.title !== undefined ? { title: p.title } : {}),
            ...(p.notes !== undefined ? { notes: p.notes } : {}),
          };
          checklistResult = checklistResult.map((item) => (item.id === p.id ? next : item));
          return { item: next };
        }
        case 'checklist.setDone': {
          if (checklistWriteError !== null) throw checklistWriteError;
          if (failChecklist) throw new Error('boom');
          const p = params as { id: string; done: boolean };
          const current = checklistResult.find((item) => item.id === p.id) ?? checklistFx(p.id);
          const next: ChecklistItem = {
            ...current,
            done: p.done,
            doneAt: p.done ? 10 : null,
          };
          checklistResult = checklistResult.map((item) => (item.id === p.id ? next : item));
          return { item: next };
        }
        case 'checklist.delete':
          if (checklistWriteError !== null) throw checklistWriteError;
          if (failChecklist) throw new Error('boom');
          return { item: checklistFx((params as { id: string }).id) };
        case 'checklist.listFeedback': {
          if (failFeedback) throw new Error('boom');
          const itemId = (params as { itemId: string }).itemId;
          return { feedback: feedbackResult[itemId] ?? [] };
        }
        case 'checklist.addFeedback': {
          if (feedbackError !== null) throw feedbackError;
          if (failFeedback) throw new Error('boom');
          const p = params as { itemId: string; content: string };
          const entry = feedbackFx('cfb_new', {
            itemId: p.itemId,
            content: p.content,
            createdAt: 20,
          });
          feedbackResult[p.itemId] = [...(feedbackResult[p.itemId] ?? []), entry];
          return { feedback: entry, notified: addFeedbackNotified };
        }
        case 'memos.list':
          if (failMemos) throw new Error('boom');
          return { memos: [] };
        case 'memos.move': {
          const p = params as { id: string; groupId: string | null };
          return { memo: { ...memoFx(p.id), groupId: p.groupId, position: 0 } };
        }
        case 'memos.groups.create':
          return {
            group: {
              id: 'mmg_new',
              title: (params as { title: string }).title,
              position: 1024,
              createdAt: 1,
              updatedAt: 1,
            },
          };
        default:
          return {};
      }
    },
  },
}));

vi.mock('svelte-sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

const { workbench, WorkbenchState, REFRESH_DEBOUNCE_MS, REFRESH_MAX_WAIT_MS, useWorkbenchData } =
  await import('./workbench.svelte');
const { toast } = await import('svelte-sonner');
const { shell } = await import('$lib/stores/shell.svelte');

const count = (method: string, match?: (params: unknown) => boolean): number =>
  calls.filter((c) => c.method === method && (match === undefined || match(c.params))).length;
const emit = (event: string, payload: unknown = {}): void => {
  for (const handler of handlers.get(event) ?? []) handler(payload);
};
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const todo = (id: string) => ({ id, title: id, memoId: null }) as unknown as TodoEntry;

let detach: (() => void) | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  handlers.clear();
  todosResult = [];
  checklistResult = [];
  failTodos = false;
  failMemos = false;
  failChecklist = false;
  checklistWriteError = null;
  feedbackResult = {};
  addFeedbackNotified = false;
  failFeedback = false;
  feedbackError = null;
  workbench.todos = [];
  workbench.drawer = null;
  workbench.memoDraft = '';
  workbench.memoQuery = '';
  workbench.todoDraft = '';
  workbench.checklist = [];
  workbench.checklistFeedback = {};
  workbench.checklistDraft = '';
  workbench.checklistQuery = '';
  workbench.checklistStatus = 'all';
  workbench.leftTab = 'memos';
  shell.mainView = 'chats';
});
afterEach(() => {
  detach?.();
  detach = null;
});

describe('attach / 刷新', () => {
  it('挂载时拉四份数据并订阅事件；就绪后 loadState = ready', async () => {
    detach = workbench.attach();
    await wait(20);
    flushSync();
    expect(count('todos.list')).toBe(1);
    expect(count('schedules.list')).toBe(1);
    expect(count('memos.list', (p) => (p as { trashed?: boolean }).trashed === undefined)).toBe(1);
    expect(count('checklist.list')).toBe(1);
    expect(workbench.loadState).toBe('ready');
    expect([...handlers.keys()].sort()).toEqual([
      'checklist.changed',
      'memos.changed',
      'schedules.changed',
      'todos.changed',
    ]);
  });

  it('同类事件去抖：连发多次只重拉一次', async () => {
    detach = workbench.attach();
    await wait(20);
    calls.length = 0;
    emit('todos.changed', { todoId: 'a' });
    emit('todos.changed', { todoId: 'b' });
    emit('todos.changed', { todoId: 'c' });
    await wait(REFRESH_DEBOUNCE_MS + 60);
    expect(count('todos.list')).toBe(1);
    expect(count('memos.list')).toBe(0);
  });

  it('memos.changed 只重拉备忘；打开最近删除时同时重拉回收站；schedules.changed 重拉排期', async () => {
    detach = workbench.attach();
    await wait(20);
    await workbench.openTrash();
    calls.length = 0;
    emit('memos.changed', { memoId: 'm' });
    emit('schedules.changed', { conversationId: 'c', scheduleId: 's' });
    await wait(REFRESH_DEBOUNCE_MS + 60);
    expect(count('memos.list', (p) => (p as { trashed?: boolean }).trashed === undefined)).toBe(1);
    expect(count('memos.list', (p) => (p as { trashed?: boolean }).trashed === true)).toBe(1);
    expect(count('schedules.list')).toBe(1);
    expect(count('todos.list')).toBe(0);
  });

  it('卸载后取消订阅，挂起的去抖不再触发', async () => {
    detach = workbench.attach();
    await wait(20);
    calls.length = 0;
    emit('todos.changed');
    detach();
    detach = null;
    await wait(REFRESH_DEBOUNCE_MS + 60);
    expect(count('todos.list')).toBe(0);
    expect([...handlers.values()].every((set) => set.size === 0)).toBe(true);
  });

  it('拉取失败 → loadState = error，不抛', async () => {
    failTodos = true;
    detach = workbench.attach();
    await wait(20);
    expect(workbench.loadState).toBe('error');
  });

  it('todos.list 的结果上屏并推进 todosVersion', async () => {
    todosResult = [todo('t1')];
    const before = workbench.todosVersion;
    detach = workbench.attach();
    await wait(20);
    expect(workbench.todos.map((t) => t.id)).toEqual(['t1']);
    expect(workbench.todosVersion).toBeGreaterThan(before);
  });
});

describe('抽屉与跳转', () => {
  it('focusTodo：切到工作台并打开该事项，不清其它状态', () => {
    workbench.focusTodo('todo_1');
    expect(shell.mainView).toBe('workbench');
    expect(workbench.drawer).toEqual({ kind: 'edit', todoId: 'todo_1' });
  });

  it('newTodo 带预填；closeDrawer 关闭', () => {
    workbench.newTodo({ title: 'x', memoId: 'memo_1' });
    expect(workbench.drawer).toEqual({ kind: 'new', prefill: { title: 'x', memoId: 'memo_1' } });
    workbench.closeDrawer();
    expect(workbench.drawer).toBeNull();
  });
});

describe('待办清单（checklist）', () => {
  it('挂载时按当前筛选拉 checklist.list；checklist.changed 去抖后重拉', async () => {
    detach = workbench.attach();
    await wait(20);
    expect(count('checklist.list')).toBe(1);
    expect(calls.find((c) => c.method === 'checklist.list')?.params).toEqual({ status: 'all' });
    calls.length = 0;
    emit('checklist.changed', { itemId: 'chk_1' });
    emit('checklist.changed', { itemId: 'chk_2' });
    await wait(REFRESH_DEBOUNCE_MS + 60);
    expect(count('checklist.list')).toBe(1);
    // 只重拉清单，不动事项 / 备忘。
    expect(count('todos.list')).toBe(0);
    expect(count('memos.list')).toBe(0);
  });

  it('切换状态筛选立即重拉并带上 status；改搜索词去抖后带上 query', async () => {
    checklistResult = [checklistFx('a')];
    detach = workbench.attach();
    await wait(20);
    calls.length = 0;
    workbench.setChecklistStatus('open');
    await wait(20);
    expect(calls.filter((c) => c.method === 'checklist.list').map((c) => c.params)).toEqual([
      { status: 'open' },
    ]);
    // 重复设同一个状态不重拉。
    workbench.setChecklistStatus('open');
    expect(count('checklist.list')).toBe(1);
    calls.length = 0;
    workbench.setChecklistQuery('周报');
    workbench.setChecklistQuery('周报稿');
    await wait(REFRESH_DEBOUNCE_MS + 60);
    expect(calls.filter((c) => c.method === 'checklist.list').map((c) => c.params)).toEqual([
      { status: 'open', query: '周报稿' },
    ]);
    expect(workbench.checklist.map((item) => item.id)).toEqual(['a']);
  });

  it('createChecklist：去掉首尾空白后调用 checklist.create 并就地插入；空标题不发请求', async () => {
    checklistResult = [checklistFx('a', { createdAt: 1 })];
    detach = workbench.attach();
    await wait(20);
    expect(await workbench.createChecklist('   ')).toBe(false);
    expect(count('checklist.create')).toBe(0);
    expect(await workbench.createChecklist('  买咖啡  ')).toBe(true);
    expect(calls.find((c) => c.method === 'checklist.create')?.params).toEqual({
      title: '买咖啡',
    });
    // 新条目（createdAt 5）在旧条目（1）之前。
    expect(workbench.checklist.map((item) => item.title)).toEqual(['买咖啡', 'a']);
  });

  it('updateChecklist 只传给出的字段；setChecklistDone / deleteChecklist 传 id 并就地更新', async () => {
    checklistResult = [checklistFx('a', { title: '旧标题', notes: '旧备注' })];
    detach = workbench.attach();
    await wait(20);
    expect(await workbench.updateChecklist('a', { title: ' 新标题 ' })).toBe(true);
    expect(calls.find((c) => c.method === 'checklist.update')?.params).toEqual({
      id: 'a',
      title: '新标题',
    });
    expect(await workbench.updateChecklist('a', { notes: '新备注' })).toBe(true);
    expect(calls.filter((c) => c.method === 'checklist.update').at(-1)?.params).toEqual({
      id: 'a',
      notes: '新备注',
    });
    expect(workbench.checklist[0]).toMatchObject({ title: '新标题', notes: '新备注' });
    expect(await workbench.setChecklistDone('a', true)).toBe(true);
    expect(calls.find((c) => c.method === 'checklist.setDone')?.params).toEqual({
      id: 'a',
      done: true,
    });
    expect(workbench.checklist[0]).toMatchObject({ done: true, doneAt: 10 });
    expect(await workbench.deleteChecklist('a')).toBe(true);
    expect(calls.find((c) => c.method === 'checklist.delete')?.params).toEqual({ id: 'a' });
    expect(workbench.checklist).toEqual([]);
  });

  it('就地更新遵循当前筛选：未完成筛选下勾掉就移出；已完成筛选下新建不入列', async () => {
    checklistResult = [checklistFx('a')];
    detach = workbench.attach();
    await wait(20);
    workbench.checklistStatus = 'open';
    await workbench.setChecklistDone('a', true);
    expect(workbench.checklist).toEqual([]);
    workbench.checklistStatus = 'done';
    workbench.upsertChecklist(checklistFx('b', { done: false }));
    expect(workbench.checklist).toEqual([]);
    workbench.upsertChecklist(checklistFx('c', { done: true, createdAt: 9 }));
    expect(workbench.checklist.map((item) => item.id)).toEqual(['c']);
  });

  it('写失败时 toast 并保留原列表', async () => {
    checklistResult = [checklistFx('a')];
    detach = workbench.attach();
    await wait(20);
    failChecklist = true;
    expect(await workbench.createChecklist('新待办')).toBe(false);
    expect(await workbench.updateChecklist('a', { title: '改名' })).toBe(false);
    expect(await workbench.setChecklistDone('a', true)).toBe(false);
    expect(await workbench.deleteChecklist('a')).toBe(false);
    expect(vi.mocked(toast.error)).toHaveBeenCalledTimes(4);
    expect(workbench.checklist.map((item) => item.id)).toEqual(['a']);
    expect(workbench.checklist[0]).toMatchObject({ title: 'a', done: false });
  });
});

describe('待办反馈', () => {
  it('loadChecklistFeedback 按条目拉取并按时间缓存；卸载清空缓存', async () => {
    feedbackResult = {
      a: [feedbackFx('f2', { createdAt: 20 }), feedbackFx('f1', { createdAt: 10 })],
    };
    detach = workbench.attach();
    await wait(20);
    expect(await workbench.loadChecklistFeedback('a')).toBe(true);
    expect(calls.find((c) => c.method === 'checklist.listFeedback')?.params).toEqual({
      itemId: 'a',
    });
    expect(workbench.checklistFeedback.a?.map((entry) => entry.id)).toEqual(['f1', 'f2']);
    detach();
    detach = null;
    expect(workbench.checklistFeedback).toEqual({});
  });

  it('checklist.changed 只重拉已加载反馈的条目，未加载的不请求', async () => {
    checklistResult = [checklistFx('a'), checklistFx('b')];
    detach = workbench.attach();
    await wait(20);
    await workbench.loadChecklistFeedback('a');
    calls.length = 0;
    emit('checklist.changed', { itemId: 'b', feedbackId: 'f1' });
    await wait(REFRESH_DEBOUNCE_MS + 60);
    expect(count('checklist.listFeedback')).toBe(0);
    emit('checklist.changed', { itemId: 'a', feedbackId: 'f1' });
    await wait(REFRESH_DEBOUNCE_MS + 60);
    expect(count('checklist.listFeedback')).toBe(1);
    expect(count('checklist.list')).toBe(2);
  });

  it('addChecklistFeedback：去空白后写反馈，插入已加载列表并 +1 条数，返回 notified', async () => {
    checklistResult = [checklistFx('a', { source: 'bot', botId: 'bot_1', feedbackCount: 0 })];
    feedbackResult = { a: [feedbackFx('f1', { createdAt: 1 })] };
    addFeedbackNotified = true;
    detach = workbench.attach();
    await wait(20);
    await workbench.loadChecklistFeedback('a');
    const result = await workbench.addChecklistFeedback('a', '  请补充说明  ');
    expect(result).toEqual({ ok: true, notified: true });
    expect(calls.find((c) => c.method === 'checklist.addFeedback')?.params).toEqual({
      itemId: 'a',
      content: '请补充说明',
    });
    expect(workbench.checklistFeedback.a?.map((entry) => entry.id)).toEqual(['f1', 'cfb_new']);
    expect(workbench.checklist[0]?.feedbackCount).toBe(1);
  });

  it('addChecklistFeedback：空内容 / 超长不发请求并提示', async () => {
    detach = workbench.attach();
    await wait(20);
    calls.length = 0;
    expect(await workbench.addChecklistFeedback('a', '   ')).toEqual({
      ok: false,
      notified: false,
    });
    expect(await workbench.addChecklistFeedback('a', 'x'.repeat(2001))).toEqual({
      ok: false,
      notified: false,
    });
    expect(count('checklist.addFeedback')).toBe(0);
    expect(vi.mocked(toast.error)).toHaveBeenCalledTimes(2);
  });

  it('写反馈失败：toast 展示 core 的 FORBIDDEN 文案并重拉清单', async () => {
    checklistResult = [checklistFx('a')];
    feedbackError = Object.assign(new Error('只有创建者可以修改，其他人可以写反馈'), {
      code: 'FORBIDDEN',
    });
    detach = workbench.attach();
    await wait(20);
    calls.length = 0;
    expect(await workbench.addChecklistFeedback('a', '反馈')).toEqual({
      ok: false,
      notified: false,
    });
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith('只有创建者可以修改，其他人可以写反馈');
    await wait(20);
    expect(count('checklist.list')).toBe(1);
  });

  it('修改 / 勾选 / 删除非本人条目 FORBIDDEN：展示 core 文案并重拉清单', async () => {
    checklistResult = [checklistFx('a', { source: 'bot', botId: 'bot_1' })];
    checklistWriteError = Object.assign(new Error('只有创建者可以修改，其他人可以写反馈'), {
      code: 'FORBIDDEN',
    });
    detach = workbench.attach();
    await wait(20);
    calls.length = 0;
    expect(await workbench.updateChecklist('a', { title: 'x' })).toBe(false);
    expect(await workbench.setChecklistDone('a', true)).toBe(false);
    expect(await workbench.deleteChecklist('a')).toBe(false);
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith('只有创建者可以修改，其他人可以写反馈');
    await wait(20);
    expect(count('checklist.list')).toBe(3);
  });

  it('删除条目时丢掉已缓存的反馈', async () => {
    checklistResult = [checklistFx('a')];
    feedbackResult = { a: [feedbackFx('f1')] };
    detach = workbench.attach();
    await wait(20);
    await workbench.loadChecklistFeedback('a');
    expect(workbench.checklistFeedback.a).toHaveLength(1);
    expect(await workbench.deleteChecklist('a')).toBe(true);
    expect(workbench.checklistFeedback).toEqual({});
  });

  it('反馈加载失败记失败态（null），重试成功后恢复正常列表', async () => {
    failFeedback = true;
    detach = workbench.attach();
    await wait(20);
    expect(await workbench.loadChecklistFeedback('a')).toBe(false);
    expect(workbench.checklistFeedback.a).toBeNull();
    failFeedback = false;
    feedbackResult = { a: [feedbackFx('f1')] };
    expect(await workbench.loadChecklistFeedback('a')).toBe(true);
    expect(workbench.checklistFeedback.a?.map((entry) => entry.id)).toEqual(['f1']);
  });

  it('反馈处于失败态时写反馈：不把 null 当列表插入，清单计数照常 +1', async () => {
    checklistResult = [checklistFx('a', { source: 'bot', botId: 'bot_1', feedbackCount: 0 })];
    failFeedback = true;
    detach = workbench.attach();
    await wait(20);
    await workbench.loadChecklistFeedback('a');
    expect(workbench.checklistFeedback.a).toBeNull();
    failFeedback = false;
    const result = await workbench.addChecklistFeedback('a', '请处理');
    expect(result).toEqual({ ok: true, notified: false });
    expect(workbench.checklistFeedback.a).toBeNull();
    expect(workbench.checklist[0]?.feedbackCount).toBe(1);
  });

  it('全量刷新后丢掉已删除条目的反馈缓存', async () => {
    checklistResult = [checklistFx('a'), checklistFx('b')];
    feedbackResult = { a: [feedbackFx('f1')], b: [feedbackFx('f2', { itemId: 'b' })] };
    detach = workbench.attach();
    await wait(20);
    await workbench.loadChecklistFeedback('a');
    await workbench.loadChecklistFeedback('b');
    checklistResult = [checklistFx('a')];
    await workbench.refreshChecklist();
    expect(Object.keys(workbench.checklistFeedback)).toEqual(['a']);
  });

  it('带筛选的刷新不裁剪反馈缓存（清单本身不全）', async () => {
    checklistResult = [checklistFx('a')];
    feedbackResult = { a: [feedbackFx('f1')] };
    detach = workbench.attach();
    await wait(20);
    await workbench.loadChecklistFeedback('a');
    checklistResult = [];
    workbench.setChecklistStatus('open');
    await wait(20);
    expect(workbench.checklistFeedback.a).toHaveLength(1);
  });
});

describe('输入草稿（切到对话再切回不丢）', () => {
  it('挂载 / 卸载都不清草稿：视图整棵重挂后文本还在', () => {
    workbench.memoDraft = '买咖啡豆';
    workbench.memoQuery = '咖啡';
    workbench.todoDraft = '周五前交周报';
    workbench.checklistDraft = '给客户回邮件';
    workbench.checklistQuery = '邮件';
    workbench.checklistStatus = 'open';
    workbench.leftTab = 'checklist';
    detach = workbench.attach();
    detach();
    detach = null;
    expect(workbench.memoDraft).toBe('买咖啡豆');
    expect(workbench.memoQuery).toBe('咖啡');
    expect(workbench.todoDraft).toBe('周五前交周报');
    expect(workbench.checklistDraft).toBe('给客户回邮件');
    expect(workbench.checklistQuery).toBe('邮件');
    expect(workbench.checklistStatus).toBe('open');
    expect(workbench.leftTab).toBe('checklist');
  });
});

describe('备忘 tab 与「移动到」', () => {
  beforeEach(() => {
    workbench.memos = [];
    workbench.memoGroups = [];
    workbench.activeMemoTabId = null;
  });

  it('当前 tab 挂载 / 卸载都不清：切到对话再切回，停在原 tab', () => {
    workbench.activeMemoTabId = 'mmg_work';
    detach = workbench.attach();
    detach();
    detach = null;
    expect(workbench.activeMemoTabId).toBe('mmg_work');
  });

  it('moveMemoToGroup：落到目标组顶部（锚点 = 目标组第一条）并乐观上屏', async () => {
    workbench.memos = [
      memoFx('a', { groupId: 'g1', position: 10 }),
      memoFx('b', { groupId: 'g1', position: 20 }),
      memoFx('c', { position: 5 }),
    ];
    const moving = workbench.moveMemoToGroup('c', 'g1');
    // RPC 返回前已上屏：c 进 g1，position 落在 a 之前。
    const optimistic = workbench.memos.find((m) => m.id === 'c');
    expect(optimistic?.groupId).toBe('g1');
    expect(optimistic!.position).toBeLessThan(10);
    await moving;
    expect(calls.filter((c) => c.method === 'memos.move').map((c) => c.params)).toEqual([
      { id: 'c', groupId: 'g1', beforeId: 'a' },
    ]);
  });

  it('moveMemoToGroup：移回未分组（空组 → 锚点 null = 组尾）；已在目标组 / 不存在则不发请求', async () => {
    workbench.memos = [memoFx('a', { groupId: 'g1' })];
    await workbench.moveMemoToGroup('a', 'g1');
    await workbench.moveMemoToGroup('memo_missing', 'g1');
    expect(count('memos.move')).toBe(0);
    await workbench.moveMemoToGroup('a', null);
    expect(calls.filter((c) => c.method === 'memos.move').map((c) => c.params)).toEqual([
      { id: 'a', groupId: null, beforeId: null },
    ]);
    expect(workbench.memos.find((m) => m.id === 'a')?.groupId).toBeNull();
  });

  it('createGroup 返回新分组（调用方据此关弹框并切到新 tab），并追加到分组列表', async () => {
    const group = await workbench.createGroup('工作');
    expect(group?.id).toBe('mmg_new');
    expect(workbench.memoGroups.map((g) => g.title)).toEqual(['工作']);
  });
});

describe('就地更新', () => {
  it('upsertTodo 新增置顶、已有则替换', () => {
    workbench.upsertTodo(todo('a'));
    workbench.upsertTodo(todo('b'));
    expect(workbench.todos.map((t) => t.id)).toEqual(['b', 'a']);
    workbench.upsertTodo({ ...todo('a'), title: 'A2' });
    expect(workbench.todos.map((t) => t.title)).toEqual(['b', 'A2']);
  });

  it('upsertMemo：软删移入回收站，恢复移回列表', () => {
    const base = {
      id: 'm1',
      body: 'x',
      pinned: false,
      source: 'user',
      createdAt: 1,
      updatedAt: 1,
      sortAt: 1,
    };
    const memo = { ...base, deletedAt: null } as never;
    workbench.upsertMemo(memo);
    expect(workbench.memos.map((m) => m.id)).toEqual(['m1']);
    workbench.upsertMemo({ ...base, deletedAt: 5 } as never);
    expect(workbench.memos).toEqual([]);
    expect(workbench.trashed.map((m) => m.id)).toEqual(['m1']);
    workbench.upsertMemo(memo);
    expect(workbench.trashed).toEqual([]);
    expect(workbench.memos.map((m) => m.id)).toEqual(['m1']);
  });
});

describe('经过真实 effect 挂载（WorkbenchView 的用法）', () => {
  const settle = async (ms = 150): Promise<void> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      flushSync();
      await wait(5);
    }
  };
  const subscriptions = (): number => [...handlers.values()].reduce((n, set) => n + set.size, 0);
  let stop: (() => void) | null = null;
  const mount = (): void => {
    stop = $effect.root(() => {
      useWorkbenchData();
    });
    flushSync();
  };
  afterEach(() => {
    stop?.();
    stop = null;
  });

  it('正常打开：每份数据只拉一次、四个事件各订阅一次', async () => {
    mount();
    await settle();
    expect(count('todos.list')).toBe(1);
    expect(count('schedules.list')).toBe(1);
    expect(count('memos.list')).toBe(1);
    expect(count('checklist.list')).toBe(1);
    expect(subscriptions()).toBe(4);
    expect(workbench.loadState).toBe('ready');
  });

  it('RPC 报错：进入 error 后不循环重挂 / 重拉', async () => {
    failTodos = true;
    mount();
    await settle(300);
    expect(workbench.loadState).toBe('error');
    expect(count('todos.list')).toBe(1);
    expect(subscriptions()).toBe(4);
  });

  it('错误态自愈：失败的那份后来成功，loadState 回到 ready', async () => {
    failMemos = true;
    mount();
    await settle();
    expect(workbench.loadState).toBe('error');
    failMemos = false;
    emit('memos.changed', { memoId: 'm' });
    await settle(REFRESH_DEBOUNCE_MS + 100);
    expect(workbench.loadState).toBe('ready');
  });

  it('首次加载期间是 loading；加载过之后重拉不回到 loading', async () => {
    const fresh = new WorkbenchState();
    const off = fresh.attach();
    expect(fresh.loadState).toBe('loading');
    await settle();
    expect(fresh.loadState).toBe('ready');
    emit('todos.changed');
    await settle(REFRESH_DEBOUNCE_MS + 50);
    expect(fresh.loadState).toBe('ready');
    off();
  });

  it('卸载时关掉抽屉并取消订阅', async () => {
    mount();
    await settle();
    workbench.openTodo('todo_1');
    stop?.();
    stop = null;
    flushSync();
    expect(workbench.drawer).toBeNull();
    expect(subscriptions()).toBe(0);
  });

  it('对话里先开抽屉再切到工作台：挂载不清掉它', async () => {
    workbench.focusTodo('todo_1');
    mount();
    await settle();
    expect(workbench.drawer).toEqual({ kind: 'edit', todoId: 'todo_1' });
  });
});

describe('去抖最大等待', () => {
  it('事件持续不断时也会在最大等待内刷新', async () => {
    detach = workbench.attach();
    await wait(30);
    calls.length = 0;
    const end = Date.now() + REFRESH_MAX_WAIT_MS + 400;
    while (Date.now() < end) {
      emit('todos.changed');
      await wait(100);
    }
    expect(count('todos.list')).toBeGreaterThanOrEqual(1);
  });
});
