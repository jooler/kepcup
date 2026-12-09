import { describe, expect, it } from 'vitest';
import type { TaskView } from '@kepcup/shared';
import { appendPage, mergeFirstPage, newestFirst, shouldLoadMore } from './bot-tasks-pagination';

/**
 * D116 右栏任务列表分页的纯逻辑：页合并 / 去重与滚动触发放行条件。
 * IntersectionObserver 本身只能靠真机目视（无 DOM 测试环境），这里覆盖它
 * 触发后是否该发请求的判定。
 */

function taskView(taskId: string, createdAt: number, overrides: Partial<TaskView> = {}): TaskView {
  return {
    taskId,
    botId: 'bot_1',
    conversationId: 'conv_1',
    title: taskId,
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
    createdAt,
    startedAt: createdAt,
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

describe('mergeFirstPage', () => {
  it('以服务端第一页为准，丢弃更旧的深页行', () => {
    const current = [taskView('task_3', 3), taskView('task_2', 2), taskView('task_1', 1)];
    const merged = mergeFirstPage(current, [taskView('task_3', 3), taskView('task_2', 2)]);
    expect(merged.map((entry) => entry.taskId)).toEqual(['task_3', 'task_2']);
  });

  it('保留拉取期间推送进来的新任务（比第一页最新一行还新）', () => {
    const current = [taskView('task_4', 4), taskView('task_1', 1)];
    const merged = mergeFirstPage(current, [taskView('task_3', 3), taskView('task_2', 2)]);
    expect(merged.map((entry) => entry.taskId)).toEqual(['task_4', 'task_3', 'task_2']);
  });

  it('空的第一页清空旧深页，但保留请求开始后推送的新任务', () => {
    expect(mergeFirstPage([taskView('task_1', 1)], [])).toEqual([]);
    // since = 请求开始时刻：比它新的推送行不应因为空页被抹掉。
    const kept = mergeFirstPage([taskView('task_9', 9), taskView('task_1', 1)], [], 5);
    expect(kept.map((entry) => entry.taskId)).toEqual(['task_9']);
  });

  it('非空首页：同 since 口径保留推送行（createdAt 与首页最新一行相同时也不掉）', () => {
    const kept = mergeFirstPage([taskView('task_9', 9)], [taskView('task_8', 9)], 5);
    expect(kept.map((entry) => entry.taskId)).toEqual(['task_9', 'task_8']);
  });

  it('同毫秒按 taskId 倒序（与服务端 keyset 同序）', () => {
    const merged = mergeFirstPage(
      [],
      [taskView('task_b', 5), taskView('task_c', 5), taskView('task_a', 4)],
    );
    expect(merged.map((entry) => entry.taskId)).toEqual(['task_c', 'task_b', 'task_a']);
  });
});

describe('appendPage', () => {
  it('追加更旧的一页并保持 createdAt 倒序', () => {
    const merged = appendPage(
      [taskView('task_3', 3)],
      [taskView('task_2', 2), taskView('task_1', 1)],
    );
    expect(merged.map((entry) => entry.taskId)).toEqual(['task_3', 'task_2', 'task_1']);
  });

  it('同 taskId 不重复插入，已存在的行不被旧快照覆盖', () => {
    const updated = taskView('task_2', 2, { state: 'completed' });
    const merged = appendPage(
      [taskView('task_3', 3), updated],
      [taskView('task_2', 2), taskView('task_1', 1)],
    );
    expect(merged.map((entry) => entry.taskId)).toEqual(['task_3', 'task_2', 'task_1']);
    expect(merged[1]!.state).toBe('completed');
  });

  it('推送进来但不在页内的较新任务保持原位', () => {
    const merged = appendPage(
      [taskView('task_9', 9), taskView('task_3', 3)],
      [taskView('task_2', 2)],
    );
    expect(merged.map((entry) => entry.taskId)).toEqual(['task_9', 'task_3', 'task_2']);
  });
});

describe('newestFirst', () => {
  it('createdAt 倒序，同毫秒 taskId 倒序', () => {
    expect(newestFirst(taskView('a', 1), taskView('b', 2))).toBeGreaterThan(0);
    expect(newestFirst(taskView('task_b', 2), taskView('task_a', 2))).toBeLessThan(0);
    expect(newestFirst(taskView('same', 2), taskView('same', 2))).toBe(0);
  });
});

describe('shouldLoadMore', () => {
  const ready = { botLoaded: true, hasMore: true, loading: false, loadingMore: false };

  it('同 Bot、有下一页、无在途请求时放行', () => {
    expect(shouldLoadMore(ready)).toBe(true);
  });

  it('切 Bot / 没有更多 / 首页在途 / 追加在途 / 上次失败时都不放行', () => {
    expect(shouldLoadMore({ ...ready, botLoaded: false })).toBe(false);
    expect(shouldLoadMore({ ...ready, hasMore: false })).toBe(false);
    expect(shouldLoadMore({ ...ready, loading: true })).toBe(false);
    expect(shouldLoadMore({ ...ready, loadingMore: true })).toBe(false);
    expect(shouldLoadMore({ ...ready, failed: true })).toBe(false);
  });
});
