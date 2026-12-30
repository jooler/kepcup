import { describe, expect, it } from 'vitest';
import type { Run, TaskView } from '@kepcup/shared';
import {
  activeRunsOf,
  applyFetchedViews,
  clipLine,
  effectBadge,
  isActiveTask,
  isBackgroundTask,
  pruneTaskViews,
  taskCardModel,
  taskStatusLineVisible,
  taskStatusSummary,
  visibleActiveRunsOf,
} from './task-view';

/** 任务卡 / 状态行的展示逻辑（D75 W3，design 30 §4.3 / §6.3）。 */

function view(overrides: Partial<TaskView> = {}): TaskView {
  return {
    taskId: 'run_t1',
    botId: 'bot_a',
    conversationId: 'conv',
    title: '补全测试',
    state: 'running',
    status: 'running',
    background: false,
    writes: true,
    writeDomains: null,
    claims: [],
    cwdKind: 'workdir',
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
    ...overrides,
  };
}

describe('taskCardModel capabilities (D91)', () => {
  it('shows the declared capability ids; an undeclared task has none', () => {
    expect(taskCardModel(view()).capabilities).toEqual([]);
    expect(taskCardModel(view({ capabilities: ['app:github', 'mcp:notes'] })).capabilities).toEqual(
      ['app:github', 'mcp:notes'],
    );
  });
});

describe('taskCardModel', () => {
  it('a submitted task shows its queue reason and can be cancelled', () => {
    const model = taskCardModel(
      view({ state: 'submitted', status: 'queued', queueReason: '等写入租约（任务 run_x 持有）' }),
    );
    expect(model.queueReason).toBe('等写入租约（任务 run_x 持有）');
    expect(model.canCancel).toBe(true);
    expect(model.canRetry).toBe(false);
    expect(model.changes).toBeNull();
    // No reason known yet → '' (the card says "即将开始").
    expect(taskCardModel(view({ state: 'submitted', status: 'queued' })).queueReason).toBe('');
  });

  it('a running task shows its latest progress; no change summary while it runs', () => {
    const model = taskCardModel(view({ lastProgress: '正在运行 pnpm test' }));
    expect(model.progress).toBe('正在运行 pnpm test');
    expect(model.queueReason).toBeNull();
    expect(model.changes).toBeNull();
    expect(model.canCancel).toBe(true);
  });

  it('an incomplete stop keeps the last status line; a completed task does not', () => {
    expect(
      taskCardModel(
        view({
          state: 'cancelled',
          status: 'cancelled',
          lastProgress: '停在跑测试',
        }),
      ).progress,
    ).toBe('停在跑测试');
    expect(
      taskCardModel(
        view({
          state: 'completed',
          status: 'completed',
          lastProgress: '不应再显示',
        }),
      ).progress,
    ).toBeNull();
  });

  it('a running task keeps lastProgress over live tool progress; live is the fallback', () => {
    expect(
      taskCardModel(view({ lastProgress: '先写第一份笔记' }), { progress: '正在写入 notes/a.md' })
        .progress,
    ).toBe('先写第一份笔记');
    expect(
      taskCardModel(view({ lastProgress: null }), { progress: '正在执行命令 echo x' }).progress,
    ).toBe('正在执行命令 echo x');
    expect(taskCardModel(view({ lastProgress: '我先看看文件' }), { progress: '  ' }).progress).toBe(
      '我先看看文件',
    );
    // 中途失败 / 取消只保留状态句，不被仍在飞的工具自报盖住。
    expect(
      taskCardModel(view({ state: 'failed', status: 'failed', lastProgress: '我先看看文件' }), {
        progress: 'Read a.md',
      }).progress,
    ).toBe('我先看看文件');
  });

  it('exposes the full progress text for the tooltip and falls back to the clipped line', () => {
    const clipped = `${'字'.repeat(120)}…`;
    const full = `${'字'.repeat(120)}以及后面被截断的完整内容`;
    // 新版 core：lastProgress 仍是 120 字截断行，lastProgressFull 是完整文本。
    const withFull = taskCardModel(view({ lastProgress: clipped, lastProgressFull: full }));
    expect(withFull.progress).toBe(clipped);
    expect(withFull.progressFull).toBe(full);
    // 只有完整文本比卡面长时才挂 tooltip（短文本悬停不弹同文）。
    expect(withFull.progressTooltip).toBe(full);
    // 旧 core / 旧行 / 空字符串：回退到卡片正文同文本，且不挂 tooltip。
    const short = taskCardModel(view({ lastProgress: '正在跑测试' }));
    expect(short.progressFull).toBe('正在跑测试');
    expect(short.progressTooltip).toBeNull();
    const blankFull = taskCardModel(view({ lastProgress: clipped, lastProgressFull: '   ' }));
    expect(blankFull.progressFull).toBe(clipped);
    expect(blankFull.progressTooltip).toBeNull();
    // 完整文本与截断行恰好相同：不挂 tooltip。
    const sameFull = taskCardModel(
      view({ lastProgress: '正在跑测试', lastProgressFull: '正在跑测试' }),
    );
    expect(sameFull.progressTooltip).toBeNull();
    // 只有 live 工具自报时，tooltip 与正文一致 → 不挂 tooltip。
    const live = taskCardModel(view({ lastProgress: null }), { progress: '正在执行命令 echo x' });
    expect(live.progressFull).toBe('正在执行命令 echo x');
    expect(live.progressTooltip).toBeNull();
    // 没有进度行（完成 / 排队）时没有 tooltip 文本。
    const completed = taskCardModel(
      view({ state: 'completed', status: 'completed', lastProgress: '不应再显示' }),
    );
    expect(completed.progressFull).toBeNull();
    expect(completed.progressTooltip).toBeNull();
    const queued = taskCardModel(view({ state: 'submitted', status: 'queued' }));
    expect(queued.progressFull).toBeNull();
    expect(queued.progressTooltip).toBeNull();
  });

  it('only a running task shimmers its progress line', () => {
    expect(taskCardModel(view({ lastProgress: '正在跑测试' })).progressShimmer).toBe(true);
    // 没有进度行 / 还没真正开跑：没有可流光的文字。
    expect(taskCardModel(view()).progressShimmer).toBe(false);
    expect(
      taskCardModel(view({ state: 'submitted', status: 'queued', lastProgress: '还没开始' }))
        .progressShimmer,
    ).toBe(false);
    // 提前结束保留的最后一行是静止说明，不流光。
    for (const state of ['cancelled', 'failed', 'interrupted'] as const) {
      const model = taskCardModel(view({ state, status: state, lastProgress: '停在跑测试' }));
      expect(model.progress).toBe('停在跑测试');
      expect(model.progressShimmer).toBe(false);
    }
  });

  it('cancelled write tasks no longer show a change summary or revert', () => {
    const workdir = taskCardModel(
      view({
        state: 'cancelled',
        status: 'cancelled',
        cancelReason: '用户改主意',
        changes: { kind: 'workdir', added: 1, modified: 2, deleted: 0, reverted: false },
      }),
    );
    expect(workdir.cancelReason).toBe('用户改主意');
    expect(workdir.changes).toBeNull();
    expect(workdir.canRevert).toBe(false);
    expect(workdir.canCancel).toBe(false);

    const workspace = taskCardModel(
      view({
        state: 'cancelled',
        status: 'cancelled',
        cwdKind: 'workspace',
        changes: { kind: 'workspace', files: ['notes/a.txt'], more: 0 },
      }),
    );
    expect(workspace.changes).toBeNull();
    expect(workspace.canRevert).toBe(false);
    expect(taskCardModel(view({ state: 'cancelled', status: 'cancelled' })).changes).toBeNull();
    expect(
      taskCardModel(view({ state: 'cancelled', status: 'cancelled', writes: false })).changes,
    ).toBeNull();
  });

  it('D154：cwdKind home 是普通卡片（view 保留 cwdKind，不产生改动摘要）', () => {
    const home = view({ cwdKind: 'home' });
    expect(home.cwdKind).toBe('home');
    expect(taskCardModel(home)).toMatchObject({
      tone: 'normal',
      changes: null,
      canCancel: true,
      canRetry: false,
    });
  });

  it('a failed task can be retried once; a setup failure defers to the setup card', () => {
    const failed = taskCardModel(
      view({ state: 'failed', status: 'failed', error: '模型认证失败' }),
    );
    expect(failed).toMatchObject({ tone: 'error', canRetry: true, errorLine: '模型认证失败' });
    expect(
      taskCardModel(view({ state: 'failed', status: 'failed', continuedByTaskId: 'run_t2' }))
        .canRetry,
    ).toBe(false);
    const setup = taskCardModel(
      view({ state: 'failed', status: 'failed', setup: { kind: 'main-model' } }),
    );
    expect(setup.canRetry).toBe(false);
    expect(setup.setupHint).toBe(true);
  });

  it('W3: an interrupted task can be retried; with external effects the retry needs a review', () => {
    // Old interrupted tasks (no ledger rows) → plain retry.
    const plain = taskCardModel(
      view({ state: 'interrupted', status: 'interrupted', error: '应用退出，任务中断' }),
    );
    expect(plain).toMatchObject({
      tone: 'error',
      canRetry: true,
      needsReview: false,
      revoked: false,
      errorLine: '应用退出，任务中断',
    });
    // External effects left behind → 检查后重试.
    const review = taskCardModel(
      view({ state: 'interrupted', status: 'interrupted', reviewRequired: true }),
    );
    expect(review).toMatchObject({ canRetry: true, needsReview: true });
    // Already retried / waiting on a setup → no retry at all.
    expect(
      taskCardModel(
        view({
          state: 'interrupted',
          status: 'interrupted',
          reviewRequired: true,
          continuedByTaskId: 'run_t2',
        }),
      ),
    ).toMatchObject({ canRetry: false, needsReview: false });
    // A failed task never needs the review (the gate is for interruptions).
    expect(
      taskCardModel(view({ state: 'failed', status: 'failed', reviewRequired: true })).needsReview,
    ).toBe(false);
  });

  it('W3: a task interrupted by a revoked permission shows the fixed reason', () => {
    const model = taskCardModel(
      view({
        state: 'interrupted',
        status: 'interrupted',
        error: '授权已被撤销，任务已中断。请检查已完成的操作后再重试',
        errorReason: 'permission_revoked',
      }),
    );
    expect(model.revoked).toBe(true);
    expect(model.errorLine).toBeNull();
    expect(model.canRetry).toBe(true);
  });

  it('W8: a task interrupted by a browser profile switch shows its own fixed reason', () => {
    const model = taskCardModel(
      view({
        state: 'interrupted',
        status: 'interrupted',
        error: '浏览器资料已切换，任务已中断。请检查已完成的操作后再重试',
        errorReason: 'browser_profile_changed',
      }),
    );
    expect(model.revoked).toBe(true);
    expect(model.interruptReason).toBe('browser_profile_changed');
    expect(model.errorLine).toBeNull();
    expect(model.canRetry).toBe(true);
  });

  it('D152: a task interrupted by an SSH revocation shows its own fixed reason', () => {
    const model = taskCardModel(
      view({
        state: 'interrupted',
        status: 'interrupted',
        error: 'SSH 授权已撤销，任务已中断。请检查已完成的操作后再重试',
        errorReason: 'ssh_revoked',
      }),
    );
    expect(model.revoked).toBe(true);
    expect(model.interruptReason).toBe('ssh_revoked');
    // 卡片必须走本地化固定文案，不能回退显示 core 的中文 error（英文界面会漏中文）。
    expect(model.errorLine).toBeNull();
    expect(model.canRetry).toBe(true);
  });

  it('W3 / W4: ledger statuses map to the review badges', () => {
    expect(effectBadge('completed')).toBe('completed');
    expect(effectBadge('uncertain')).toBe('uncertain');
    expect(effectBadge('executing')).toBe('uncertain');
    // W4: intended = waiting on its approval, never ran — not 结果未知.
    expect(effectBadge('intended')).toBe('pending');
    expect(effectBadge('failed')).toBe('failed');
    expect(effectBadge('denied')).toBe('denied');
  });

  it('a completed task has no change summary', () => {
    const model = taskCardModel(
      view({
        state: 'completed',
        status: 'completed',
        changes: { kind: 'workdir', added: 1, modified: 0, deleted: 0, reverted: false },
      }),
    );
    expect(model.changes).toBeNull();
    expect(model.canCancel || model.canRetry || model.canRevert).toBe(false);
  });
});

describe('status line helpers', () => {
  it('isActiveTask covers submitted and running only', () => {
    expect(isActiveTask({ state: 'submitted' })).toBe(true);
    expect(isActiveTask({ state: 'running' })).toBe(true);
    expect(isActiveTask({ state: 'completed' })).toBe(false);
    expect(isActiveTask({ state: 'cancelled' })).toBe(false);
  });

  it('summarizes several tasks by count and the most recent activity', () => {
    const summary = taskStatusSummary([
      { taskId: 'a', title: 'A', activity: '正在读取文件…', queued: false, at: 10 },
      { taskId: 'b', title: 'B', activity: '正在执行命令…', queued: false, at: 30 },
      { taskId: 'c', title: 'C', activity: '排队中', queued: true, at: 20 },
    ]);
    expect(summary.count).toBe(3);
    expect(summary.latest?.taskId).toBe('b');
    expect(taskStatusSummary([])).toEqual({ count: 0, latest: null });
  });

  // 2026-12 去重：任务卡已有同一口径的流光进度，单任务时底部状态行让位；
  // 只剩多任务汇总与租约等待（唯一入口：持有者原因 + 停止写入）需要它。
  it('hides the bottom status line for a single task that is not waiting for a lease', () => {
    expect(taskStatusLineVisible({ count: 1, hasLease: false })).toBe(false);
    expect(taskStatusLineVisible({ count: 0, hasLease: false })).toBe(false);
  });

  it('keeps the bottom status line for several tasks or a lease wait', () => {
    expect(taskStatusLineVisible({ count: 2, hasLease: false })).toBe(true);
    expect(taskStatusLineVisible({ count: 1, hasLease: true })).toBe(true);
    expect(taskStatusLineVisible({ count: 3, hasLease: true })).toBe(true);
  });

  it('clips long inject / progress lines to one line', () => {
    expect(clipLine('  a\n b  ')).toBe('a b');
    expect(clipLine('x'.repeat(200), 10)).toBe(`${'x'.repeat(10)}…`);
  });
});

describe('background transactions (D153)', () => {
  it('isBackgroundTask only matches an explicit true; missing / false stays foreground', () => {
    expect(isBackgroundTask({ background: true })).toBe(true);
    expect(isBackgroundTask({ background: false })).toBe(false);
    expect(isBackgroundTask({})).toBe(false);
  });

  it('the card model is unchanged by the new background field', () => {
    // taskCardModel never reads background: a foreground card renders exactly
    // the same when the field is present (byte-for-byte behavior guard).
    const base = taskCardModel(view());
    const withBackground = taskCardModel(view({ background: true }));
    expect({ ...withBackground, clip: undefined }).toEqual({ ...base, clip: undefined });
  });

  it('visibleActiveRunsOf keeps every foreground entry in order', () => {
    const entries = [
      { run: { id: 'turn', background: false } },
      { run: { id: 'task', background: undefined } },
    ];
    expect(visibleActiveRunsOf(entries)).toEqual(entries);
  });

  it('visibleActiveRunsOf drops background entries and keeps the foreground order', () => {
    const foregroundTurn = { run: { id: 'turn', background: false } };
    const foregroundTask = { run: { id: 'task', background: undefined } };
    const entries = [
      { run: { id: 'bg-turn', background: true } },
      foregroundTurn,
      { run: { id: 'bg-task', background: true } },
      foregroundTask,
    ];
    expect(visibleActiveRunsOf(entries)).toEqual([foregroundTurn, foregroundTask]);
  });

  it('visibleActiveRunsOf returns an empty list when only background runs are active', () => {
    expect(visibleActiveRunsOf([{ run: { id: 'bg', background: true } }])).toEqual([]);
  });
});

describe('task view cache (审查 L2 / L3)', () => {
  it('a fetched view does not overwrite a newer task.updated push', () => {
    const pushed = view({ taskId: 'run_a', state: 'completed', status: 'completed' });
    const other = view({ taskId: 'run_b' });
    const byId = { run_a: pushed };
    // tasks.active answered with a stale running view of run_a (pushed meanwhile)
    // and a view of run_b nobody pushed.
    const next = applyFetchedViews(
      byId,
      [view({ taskId: 'run_a' }), other],
      (taskId) => taskId === 'run_a',
    );
    expect(next['run_a']).toBe(pushed);
    expect(next['run_b']).toBe(other);
    // Without a newer push the fetched view replaces the cached one.
    const fresh = view({ taskId: 'run_a', lastProgress: '新进度' });
    expect(applyFetchedViews(byId, [fresh], () => false)['run_a']).toBe(fresh);
    // Nothing applicable: the same object (no reactive churn).
    expect(applyFetchedViews(byId, [view({ taskId: 'run_a' })], () => true)).toBe(byId);
  });

  it('pruning keeps the open conversation and in-flight tasks only', () => {
    const byId = {
      here: view({ taskId: 'here', conversationId: 'c1', state: 'completed', status: 'completed' }),
      live: view({ taskId: 'live', conversationId: 'c2' }),
      old: view({ taskId: 'old', conversationId: 'c2', state: 'failed', status: 'failed' }),
    };
    expect(Object.keys(pruneTaskViews(byId, 'c1')).sort()).toEqual(['here', 'live']);
    const kept = { here: byId.here };
    expect(pruneTaskViews(kept, 'c1')).toBe(kept);
  });

  it('the status line seed includes active runs older than the latest page', () => {
    const run = (id: string, status: Run['status']) => ({ id, status }) as unknown as Run;
    const active = (r: Run) => r.status === 'running' || r.status === 'queued';
    const latest = [run('turn_new', 'completed'), run('task_new', 'running')];
    const all = [run('task_old', 'running'), run('task_new', 'running')];
    expect(activeRunsOf(latest, all, active).map((r) => r.id)).toEqual(['task_new', 'task_old']);
  });
});
