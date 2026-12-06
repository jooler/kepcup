import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestStack, makeBot, makeProject, openDirect, type TestStack } from '@kepcup/testkit';

/**
 * 项目组「任务」页的数据源（`tasks.listByProject`）：项目会话 + 其看板卡片的
 * card 会话里的全部任务（含终态），最新在前；别的会话（成员私聊 / 别的项目）
 * 不混进来；非项目会话返回空。
 */

let stack: TestStack;
let leadId: string;
let memberId: string;
let projectId: string;
let cardConversationId: string;
let directConversationId: string;

beforeAll(async () => {
  stack = await createTestStack();
  const lead = await makeBot(stack.core, 'Lead');
  const member = await makeBot(stack.core, 'Member');
  leadId = lead.id;
  memberId = member.id;
  projectId = (
    await makeProject(stack.core, 'Task page project', [leadId, memberId], {
      leadBotId: leadId,
    })
  ).id;
  const columnId = (await stack.core.services.board!.get(projectId, ['Todo'], 'user')).columns[0]!
    .id;
  const card = await stack.core.services.board!.createCard(
    projectId,
    columnId,
    'Card work',
    undefined,
    'user',
  );
  cardConversationId = (
    await stack.core.services.domain!.conversations.ensureCardConversation({
      projectId,
      todoId: card.id,
      botId: memberId,
      title: 'Card work',
    })
  ).conversation.id;
  directConversationId = (await openDirect(stack.core, memberId)).id;
}, 60_000);

afterAll(() => stack.cleanup());

async function createTask(botId: string, conversationId: string, title: string) {
  return stack.core.services.domain!.runs.create({
    botId,
    conversationId,
    loopType: 'task',
    triggerReason: null,
    triggerMessageIds: [],
    taskTitle: title,
    taskWrites: false,
    originRunId: null,
  });
}

describe('tasks.listByProject', () => {
  it('只收项目会话与卡片子会话的任务（含终态），成员私聊的任务不进来，最新在前', async () => {
    const projectTask = await createTask(leadId, projectId, '项目里派的任务');
    const cardTask = await createTask(memberId, cardConversationId, '卡片里派的任务');
    const directTask = await createTask(memberId, directConversationId, '私聊里派的任务');
    const otherProjectId = (
      await makeProject(stack.core, 'Another project', [memberId, leadId], {
        leadBotId: memberId,
      })
    ).id;
    const otherProjectTask = await createTask(memberId, otherProjectId, '别的项目的任务');

    const result = (await stack.core.rpc.call('tasks.listByProject', {
      projectId,
      limit: 50,
    })) as { tasks: Array<{ taskId: string; botId: string | null; createdAt: number }> };

    const ids = result.tasks.map((task) => task.taskId);
    expect(ids.sort()).toEqual([projectTask.id, cardTask.id].sort());
    expect(ids).not.toContain(directTask.id);
    expect(ids).not.toContain(otherProjectTask.id);
    // 成员归属：卡片任务归到卡片执行成员，项目会话任务归到发起 Bot。
    expect(result.tasks.find((task) => task.taskId === cardTask.id)?.botId).toBe(memberId);
    expect(result.tasks.find((task) => task.taskId === projectTask.id)?.botId).toBe(leadId);
    // 时间倒序（同毫秒时按 id 兜底，这里只断非递增）。
    const stamps = result.tasks.map((task) => task.createdAt);
    expect([...stamps].sort((a, b) => b - a)).toEqual(stamps);

    // 终结的任务同样在列表里（不是只有进行中）。
    await stack.core.services.domain!.runs.update(projectTask.id, { status: 'completed' });
    const afterSettle = (await stack.core.rpc.call('tasks.listByProject', {
      projectId,
      limit: 50,
    })) as { tasks: Array<{ taskId: string; status: string }> };
    expect(afterSettle.tasks.find((task) => task.taskId === projectTask.id)?.status).toBe(
      'completed',
    );
  });

  it('limit 截断；非项目会话 / 未知 id 返回空列表', async () => {
    const limited = (await stack.core.rpc.call('tasks.listByProject', {
      projectId,
      limit: 1,
    })) as { tasks: unknown[] };
    expect(limited.tasks).toHaveLength(1);

    for (const id of [directConversationId, 'conv_missing']) {
      const empty = (await stack.core.rpc.call('tasks.listByProject', {
        projectId: id,
      })) as { tasks: unknown[] };
      expect(empty.tasks).toEqual([]);
    }
  });
});
