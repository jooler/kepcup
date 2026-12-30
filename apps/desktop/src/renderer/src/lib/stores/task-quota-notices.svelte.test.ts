import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskView } from '@kepcup/shared';

/**
 * 模型额度耗尽排队通知（task.quotaQueueNotice）：`task.updated` 里
 * `queueCode === 'quota_exhausted'` 的任务进入通知堆叠——不自动关闭（没有计时器，
 * 只能手动关闭）、多条按任务叠加、同一任务只弹一次、手动关闭后不再弹出。
 */

type Handler = (payload: unknown) => void;
const handlers = new Map<string, Handler>();

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    onEvent: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => undefined;
    },
  },
}));

import { taskQuotaNotices } from './task-quota-notices.svelte';

function taskPayload(taskId: string, overrides: Partial<TaskView> = {}): { task: TaskView } {
  return {
    task: {
      taskId,
      title: '耗额度的任务',
      state: 'submitted',
      status: 'queued',
      queueReason: '第 1 次执行失败，约 1 分钟后自动重试',
      queueCode: 'quota_exhausted',
      ...overrides,
    } as TaskView,
  };
}

function emit(payload: { task: TaskView }): void {
  handlers.get('task.updated')!(payload);
}

describe('taskQuotaNotices', () => {
  beforeEach(() => {
    taskQuotaNotices.notices.splice(0);
    taskQuotaNotices.start();
  });

  it('额度耗尽排队任务进入通知堆叠，标题取任务标题', () => {
    emit(taskPayload('run_quota_single', { title: '整理发行说明' }));
    expect(taskQuotaNotices.notices).toEqual([
      { taskId: 'run_quota_single', title: '整理发行说明' },
    ]);
  });

  it('多个任务同时额度耗尽排队：各自独立叠加', () => {
    emit(taskPayload('run_quota_multi_1', { title: '任务一' }));
    emit(taskPayload('run_quota_multi_2', { title: '任务二' }));
    expect(taskQuotaNotices.notices.map((notice) => notice.taskId)).toEqual([
      'run_quota_multi_1',
      'run_quota_multi_2',
    ]);
  });

  it('同一任务反复推送只弹一次（重试反复入队不刷屏）', () => {
    emit(taskPayload('run_quota_same'));
    emit(
      taskPayload('run_quota_same', {
        queueReason: '第 2 次执行失败，约 2 分钟后自动重试',
      }),
    );
    expect(taskQuotaNotices.notices).toHaveLength(1);
  });

  it('手动关闭只移除对应任务，关闭后同一任务不再重新弹出', () => {
    emit(taskPayload('run_quota_close_1', { title: '任务一' }));
    emit(taskPayload('run_quota_close_2', { title: '任务二' }));
    taskQuotaNotices.dismiss('run_quota_close_1');
    expect(taskQuotaNotices.notices.map((notice) => notice.taskId)).toEqual(['run_quota_close_2']);
    // 同一任务继续推送（重试继续失败入队）不会把已关闭的通知复活。
    emit(taskPayload('run_quota_close_1', { queueReason: '第 3 次执行失败' }));
    expect(taskQuotaNotices.notices.map((notice) => notice.taskId)).toEqual(['run_quota_close_2']);
    // 关闭不存在的任务是无操作。
    taskQuotaNotices.dismiss('run_quota_missing');
    expect(taskQuotaNotices.notices).toHaveLength(1);
  });

  it('其它排队原因 / 非排队状态不弹', () => {
    emit(taskPayload('run_quota_other', { queueCode: null, queueReason: '等写入租约' }));
    emit(taskPayload('run_quota_undef', { queueCode: undefined }));
    emit(
      taskPayload('run_quota_running', { state: 'running', status: 'running', queueCode: null }),
    );
    expect(taskQuotaNotices.notices).toEqual([]);
  });

  it('任务没有标题时用任务 id 兜底', () => {
    emit(taskPayload('run_quota_untitled', { title: '  ' }));
    expect(taskQuotaNotices.notices[0]?.title).toBe('run_quota_untitled');
  });
});
