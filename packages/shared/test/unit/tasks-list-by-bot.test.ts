import { describe, expect, it } from 'vitest';
import {
  TASKS_LIST_BY_BOT_PAGE_SIZE,
  rpcMethodSchemas,
  tasksListByBotInputSchema,
  tasksListByBotOutputSchema,
} from '../../src/index.js';

/**
 * D116 Bot 详情「任务」tab 的 keyset 分页契约（docs/design/56 §2）：
 * 默认页大小一致、游标由 (created_at, id) 组成且可空、输出必须带 hasMore /
 * nextCursor——渲染层据此决定是否继续滚动加载。
 */

describe('tasks.listByBot pagination contract', () => {
  it('defaults to the shared page size with a null cursor (first page)', () => {
    const parsed = tasksListByBotInputSchema.parse({ botId: 'bot_1' });
    expect(parsed.limit).toBe(TASKS_LIST_BY_BOT_PAGE_SIZE);
    expect(parsed.cursor).toBeNull();
    // 缺省 scope=all（兼容旧客户端）；可用 active / done 按状态过滤。
    expect(parsed.scope).toBe('all');
    expect(tasksListByBotInputSchema.parse({ botId: 'bot_1', scope: 'active' }).scope).toBe(
      'active',
    );
    expect(tasksListByBotInputSchema.parse({ botId: 'bot_1', scope: 'done' }).scope).toBe('done');
    expect(() => tasksListByBotInputSchema.parse({ botId: 'bot_1', scope: 'other' })).toThrow();
    // 页大小落在 schema 上限以内，服务端可以按 limit 精确截断。
    expect(TASKS_LIST_BY_BOT_PAGE_SIZE).toBeLessThanOrEqual(200);
  });

  it('accepts a keyset cursor and rejects malformed ones', () => {
    expect(
      tasksListByBotInputSchema.parse({
        botId: 'bot_1',
        limit: 5,
        cursor: { createdAt: 1_700_000_000_000, taskId: 'task_9' },
      }).cursor,
    ).toEqual({ createdAt: 1_700_000_000_000, taskId: 'task_9' });
    expect(() =>
      tasksListByBotInputSchema.parse({
        botId: 'bot_1',
        cursor: { createdAt: -1, taskId: 'task_9' },
      }),
    ).toThrow();
    expect(() =>
      tasksListByBotInputSchema.parse({ botId: 'bot_1', cursor: { createdAt: 1 } }),
    ).toThrow();
    expect(() => tasksListByBotInputSchema.parse({ botId: 'bot_1', limit: 0 })).toThrow();
    expect(() => tasksListByBotInputSchema.parse({ botId: 'bot_1', limit: 201 })).toThrow();
  });

  it('requires hasMore and nextCursor on the page output', () => {
    expect(
      tasksListByBotOutputSchema.parse({ tasks: [], hasMore: false, nextCursor: null }),
    ).toEqual({ tasks: [], hasMore: false, nextCursor: null });
    expect(() => tasksListByBotOutputSchema.parse({ tasks: [] })).toThrow();
    expect(() =>
      tasksListByBotOutputSchema.parse({
        tasks: [],
        hasMore: true,
        nextCursor: { createdAt: 10, taskId: 'task_1' },
      }),
    ).not.toThrow();
    // 轻量已完成总数可选（老 core 不返回）；返回时必须是非负整数。
    expect(
      tasksListByBotOutputSchema.parse({
        tasks: [],
        hasMore: false,
        nextCursor: null,
        doneCount: 3,
      }).doneCount,
    ).toBe(3);
    expect(() =>
      tasksListByBotOutputSchema.parse({
        tasks: [],
        hasMore: false,
        nextCursor: null,
        doneCount: -1,
      }),
    ).toThrow();
    // 方法表引用的是同一份 schema（绑定层不会漂移）。
    expect(rpcMethodSchemas['tasks.listByBot'].output).toBe(tasksListByBotOutputSchema);
  });
});
