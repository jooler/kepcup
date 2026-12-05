import { afterEach, describe, expect, it } from 'vitest';
import { TestClock, createTestStack, makeBot, openDirect, type TestStack } from '@kepcup/testkit';

/**
 * D116 Bot 详情「任务」tab 的 keyset 分页（`tasks.listByBot`）：
 * 游标 = 上一页最后一行的 (created_at, id)，翻页不重不漏；边界包括恰好一页、
 * 空列表、游标越界，以及翻页期间插入新任务（查询时刻与游标交错）。
 *
 * 行用可控时钟直接写 runs 表（不拉起执行），created_at 可精确构造，包括同
 * 毫秒的情况——同毫秒按 id 倒序，与 SQL 游标的 `id <` 条件同一口径。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

function runsOf(stack: TestStack) {
  return stack.core.services.domain!.runs;
}

function tasksOf(stack: TestStack) {
  return stack.core.services.orchestrator!.tasks;
}

describe('tasks.listByBot keyset pagination', () => {
  it('翻页不重不漏：恰好一页 / 空列表 / 游标越界 / 同毫秒并列', async () => {
    const clock = new TestClock(1_000);
    const stack = await createTestStack({ clock, timers: clock });
    stacks.push(stack);
    const { core } = stack;
    const bot = await makeBot(core, '分页主管');
    const other = await makeBot(core, '别的主管');
    const empty = await makeBot(core, '空主管');
    const conv = await openDirect(core, bot.id);
    const otherConv = await openDirect(core, other.id);
    const runs = runsOf(stack);
    const makeTask = async (botId: string, conversationId: string, title: string) =>
      runs.create({
        botId,
        conversationId,
        loopType: 'task',
        triggerReason: null,
        triggerMessageIds: [],
        taskTitle: title,
      });

    const a = await makeTask(bot.id, conv.id, 'A');
    clock.advance(1_000);
    const b = await makeTask(bot.id, conv.id, 'B');
    const c = await makeTask(bot.id, conv.id, 'C'); // 与 B 同毫秒：靠 id 倒序稳定
    clock.advance(1_000);
    const d = await makeTask(bot.id, conv.id, 'D');
    const otherTask = await makeTask(other.id, otherConv.id, 'E');
    expect(b.createdAt).toBe(c.createdAt);

    const first = await tasksOf(stack).listByBotPageViews(bot.id, 2, null);
    expect(first.tasks.map((view) => view.taskId)).toEqual([d.id, c.id]);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toEqual({ createdAt: c.createdAt, taskId: c.id });

    const second = await tasksOf(stack).listByBotPageViews(bot.id, 2, first.nextCursor);
    expect(second.tasks.map((view) => view.taskId)).toEqual([b.id, a.id]);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();
    // 两页拼起来 = 全量且无重复。
    expect([...first.tasks, ...second.tasks].map((view) => view.taskId)).toEqual([
      d.id,
      c.id,
      b.id,
      a.id,
    ]);

    // 恰好一页：hasMore=false，不给游标。
    const exact = await tasksOf(stack).listByBotPageViews(bot.id, 4, null);
    expect(exact.tasks.map((view) => view.taskId)).toEqual([d.id, c.id, b.id, a.id]);
    expect(exact.hasMore).toBe(false);
    expect(exact.nextCursor).toBeNull();

    // 空列表。
    expect(await tasksOf(stack).listByBotPageViews(empty.id, 2, null)).toEqual({
      tasks: [],
      hasMore: false,
      nextCursor: null,
    });

    // 游标越界（比最旧还旧）：空页、没有更多。
    expect(
      await tasksOf(stack).listByBotPageViews(bot.id, 2, { createdAt: 1, taskId: 'run_0' }),
    ).toEqual({ tasks: [], hasMore: false, nextCursor: null });

    // 其它 Bot 的序列独立。
    expect(
      (await tasksOf(stack).listByBotPageViews(other.id, 2, null)).tasks.map((view) => view.taskId),
    ).toEqual([otherTask.id]);
  }, 30_000);

  it('翻页期间插入的新任务不造成重复或漏行', async () => {
    const clock = new TestClock(2_000);
    const stack = await createTestStack({ clock, timers: clock });
    stacks.push(stack);
    const { core } = stack;
    const bot = await makeBot(core, '交错主管');
    const conv = await openDirect(core, bot.id);
    const runs = runsOf(stack);
    const makeTask = async (title: string) =>
      runs.create({
        botId: bot.id,
        conversationId: conv.id,
        loopType: 'task',
        triggerReason: null,
        triggerMessageIds: [],
        taskTitle: title,
      });

    const a = await makeTask('A');
    clock.advance(1_000);
    const b = await makeTask('B');

    const first = await tasksOf(stack).listByBotPageViews(bot.id, 1, null);
    expect(first.tasks.map((view) => view.taskId)).toEqual([b.id]);
    // 翻页途中新派的任务：created_at 更新，不会挤进下一页，也不会改变游标边界。
    clock.advance(1_000);
    const fresh = await makeTask('新任务');

    const second = await tasksOf(stack).listByBotPageViews(bot.id, 1, first.nextCursor);
    expect(second.tasks.map((view) => view.taskId)).toEqual([a.id]);
    expect(second.hasMore).toBe(false);

    const reloaded = await tasksOf(stack).listByBotPageViews(bot.id, 1, null);
    expect(reloaded.tasks.map((view) => view.taskId)).toEqual([fresh.id]);
  }, 30_000);
});
