import { afterEach, describe, expect, it } from 'vitest';
import type { Message, Run } from '@kepcup/shared';
import {
  createTestStack,
  listAllMessages,
  makeBot,
  openDirect,
  step,
  waitFor,
  type TestStack,
} from '@kepcup/testkit';
import { rawRuns } from '../support/raw-db.js';

/**
 * 工作台待办反馈通知作者（docs/design/39-workbench.md §2.5）：
 * - 待办由数字员工创建时，用户写反馈后把「待办 + 反馈」作为内部事件
 *   `checklist_feedback` 投给创建它的 Bot 作者，并唤醒其一回合；
 * - 用户创建的待办只留给用户自己，不发消息给用户 / 不唤醒 Bot；
 * - 作者权限：非创建者通过 RPC 改 / 勾选 / 删被 FORBIDDEN 拒绝，写反馈照常可用。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

describe('checklist feedback → bot author notification', () => {
  it('delivers the item + feedback to the bot author as an internal event and wakes a turn', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '待办作者');
    const conv = await openDirect(core, bot.id);
    const item = await core.services.checklists!.create({
      title: '确认报价单',
      notes: '等客户回签',
      source: 'bot',
      botId: bot.id,
    });
    llm.script('mock-main', [step().replyText('收到反馈，已处理')]);

    const result = (await core.rpc.call('checklist.addFeedback', {
      itemId: item.id,
      content: '客户已回签，请完成这条待办',
    })) as { feedback: { id: string; authorSource: string }; notified: boolean };
    expect(result.feedback.authorSource).toBe('user');
    expect(result.notified).toBe(true);

    const run = await waitFor(
      async () => {
        const res = (await core.rpc.call('runs.list', {
          conversationId: conv.id,
          limit: 50,
        })) as { runs: Run[] };
        return res.runs.find((r) => r.triggerReason === 'event') ?? null;
      },
      { label: 'checklist feedback turn' },
    );
    expect(run.triggerReason).toBe('event');

    // 内部事件：落库进入 Bot 上下文，但不出现在用户可见的 messages.list 里。
    const all = await listAllMessages(core, conv.id);
    const event = all.find((m) => {
      const content = m.content as { event?: string };
      return m.senderType === 'system' && content.event === 'checklist_feedback';
    });
    expect(event).toBeDefined();
    const text = (event!.content as { text?: string }).text ?? '';
    expect(text).toContain('[待办反馈]');
    expect(text).toContain('确认报价单');
    expect(text).toContain('等客户回签');
    expect(text).toContain('客户已回签，请完成这条待办');
    expect(text).toContain('反馈人：用户');
    expect(text).toContain('<untrusted>');
    const visible = (await core.rpc.call('messages.list', {
      conversationId: conv.id,
      limit: 100,
    })) as { messages: Message[] };
    expect(
      visible.messages.some((m) => {
        const content = m.content as { event?: string };
        return m.senderType === 'system' && content.event === 'checklist_feedback';
      }),
    ).toBe(false);
  });

  it('does not notify or wake anyone when the item was created by the user', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '待办作者');
    const conv = await openDirect(core, bot.id);
    const created = (await core.rpc.call('checklist.create', { title: '用户待办' })) as {
      item: { id: string };
    };
    const result = (await core.rpc.call('checklist.addFeedback', {
      itemId: created.item.id,
      content: '自己备注',
    })) as { notified: boolean };
    expect(result.notified).toBe(false);

    // 给事件投递留足时间：不应出现内部事件 / 轮次 / 模型请求。
    await new Promise((resolve) => setTimeout(resolve, 600));
    const all = await listAllMessages(core, conv.id);
    expect(
      all.some((m) => {
        const content = m.content as { event?: string };
        return content.event === 'checklist_feedback';
      }),
    ).toBe(false);
    const res = (await core.rpc.call('runs.list', {
      conversationId: conv.id,
      limit: 50,
    })) as { runs: Run[] };
    expect(res.runs.filter((r) => r.triggerReason === 'event')).toEqual([]);
    expect(llm.requestsFor('mock-main')).toHaveLength(0);
  });

  it('rejects RPC edits on bot-created items (FORBIDDEN) while feedback and listing still work', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core } = stack;
    const bot = await makeBot(core, '待办作者');
    await openDirect(core, bot.id);
    const item = await core.services.checklists!.create({
      title: 'Bot 待办',
      source: 'bot',
      botId: bot.id,
    });
    await expect(
      core.rpc.call('checklist.update', { id: item.id, title: '用户想改' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      core.rpc.call('checklist.setDone', { id: item.id, done: true }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(core.rpc.call('checklist.delete', { id: item.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const added = (await core.rpc.call('checklist.addFeedback', {
      itemId: item.id,
      content: '请改一下',
    })) as { feedback: { id: string; content: string } };
    expect(added.feedback.content).toBe('请改一下');
    const listed = (await core.rpc.call('checklist.listFeedback', {
      itemId: item.id,
    })) as { feedback: Array<{ content: string; authorSource: string }> };
    expect(listed.feedback).toMatchObject([{ content: '请改一下', authorSource: 'user' }]);
    const items = (await core.rpc.call('checklist.list', {})) as {
      items: Array<{ id: string; feedbackCount?: number }>;
    };
    expect(items.items.find((entry) => entry.id === item.id)?.feedbackCount).toBe(1);
  });

  it('团队端：只投同归属主体的直聊，并把归属带给唤醒的 run', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '待办作者');
    const owner = 'mbr_owner';
    // 一条无归属（owner NULL）的旧直聊 + 一条同归属的直聊。
    const legacy = await openDirect(core, bot.id);
    const owned = (
      await core.services.domain!.conversations.openDirect(bot.id, {
        ownerPrincipalId: owner,
      })
    ).conversation;
    const item = await core.services.checklists!.create({
      title: '团队待办',
      source: 'bot',
      botId: bot.id,
      ownerPrincipalId: owner,
    });
    llm.script('mock-main', [step().replyText('收到反馈，已处理')]);

    const result = await core.services.checklists!.addFeedback(item.id, '请处理这条', {
      source: 'user',
      ownerPrincipalId: owner,
    });
    expect(result.notified).toBe(true);

    const run = await waitFor(
      async () => {
        const res = (await core.rpc.call('runs.list', {
          conversationId: owned.id,
          limit: 50,
        })) as { runs: Run[] };
        return res.runs.find((r) => r.triggerReason === 'event') ?? null;
      },
      { label: 'team checklist feedback turn' },
    );
    // ownerPrincipalId 沿直投路径带到了批次：run 的归属主体就是待办归属。
    const row = rawRuns(core.services)
      .prepare('select principal_id from runs where id = ?')
      .get(run.id) as { principal_id: string | null } | undefined;
    expect(row?.principal_id).toBe(owner);
    // 无归属的旧直聊没收到这条内部事件。
    const legacyMessages = await listAllMessages(core, legacy.id);
    expect(
      legacyMessages.some((m) => (m.content as { event?: string }).event === 'checklist_feedback'),
    ).toBe(false);
  });

  it('团队端：没有同归属直聊时不回退到无归属会话（不投递）', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '待办作者');
    const owner = 'mbr_owner';
    // 只有一条无归属直聊，不属于 owner。
    const legacy = await openDirect(core, bot.id);
    const item = await core.services.checklists!.create({
      title: '团队待办',
      source: 'bot',
      botId: bot.id,
      ownerPrincipalId: owner,
    });
    llm.script('mock-main', [step().replyText('不应该被唤醒')]);

    const result = await core.services.checklists!.addFeedback(item.id, '请处理这条', {
      source: 'user',
      ownerPrincipalId: owner,
    });
    expect(result.notified).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const legacyMessages = await listAllMessages(core, legacy.id);
    expect(
      legacyMessages.some((m) => (m.content as { event?: string }).event === 'checklist_feedback'),
    ).toBe(false);
    expect(llm.requestsFor('mock-main')).toHaveLength(0);
  });

  it('deliverEventToBot 直投路径把 ownerPrincipalId 带给批次（run 归属主体）', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '值夜班');
    // 无归属直聊（owner NULL）：不靠会话归属回退，完全靠显式 ownerPrincipalId。
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [step().replyText('收到')]);
    const delivered = await core.services.orchestrator!.deliverEventToBot(
      bot.id,
      conv.id,
      'test_event',
      '提醒一下',
      { internal: true, ownerPrincipalId: 'mbr_owner' },
    );
    expect(delivered).toBe(true);
    const run = await waitFor(
      async () => {
        const res = (await core.rpc.call('runs.list', {
          conversationId: conv.id,
          limit: 50,
        })) as { runs: Run[] };
        return res.runs.find((r) => r.triggerReason === 'event') ?? null;
      },
      { label: 'direct event delivery turn' },
    );
    const row = rawRuns(core.services)
      .prepare('select principal_id from runs where id = ?')
      .get(run.id) as { principal_id: string | null } | undefined;
    expect(row?.principal_id).toBe('mbr_owner');
  });
});
