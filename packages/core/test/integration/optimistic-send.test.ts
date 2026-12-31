import { afterEach, describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
import { newId } from '@kepcup/shared';
import {
  createTestStack,
  makeBot,
  openDirect,
  step,
  waitForMessage,
  waitForRun,
  type TestStack,
} from '@kepcup/testkit';

/**
 * 乐观发送契约（docs/design/01-conversation.md「输入与发送」）：
 * `messages.send` 接受客户端预生成的 `messageId`（落库 id 与事件对账），
 * 以及 `precedingMessages`（用户不重试 / 撤回失败消息、直接发新消息时，
 * 这些失败消息按顺序先落库，同一批次进入上下文）。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

describe('optimistic send contract', () => {
  it('uses the client-proposed messageId as the persisted id and event id', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const messageId = newId('msg');
    const created: Message[] = [];
    const off = core.onEvent('message.created', (payload) => {
      const data = payload as { conversationId: string; message: Message };
      if (data.conversationId === conv.id && data.message.senderType === 'user') {
        created.push(data.message);
      }
    });
    llm.script('mock-main', [step().replyText('收到')]);

    const result = (await core.rpc.call('messages.send', {
      conversationId: conv.id,
      text: '你好',
      messageId,
    })) as { message: Message };

    expect(result.message.id).toBe(messageId);
    expect(result.message.content).toMatchObject({ text: '你好' });
    expect(created.map((message) => message.id)).toEqual([messageId]);
    off();
    await waitForRun(core, conv.id, 'completed');
  }, 20_000);

  it('persists precedingMessages before the main message in one batch and in order', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const firstId = newId('msg');
    const secondId = newId('msg');
    const mainId = newId('msg');
    const created: string[] = [];
    const off = core.onEvent('message.created', (payload) => {
      const data = payload as { conversationId: string; message: Message };
      if (data.conversationId === conv.id && data.message.senderType === 'user') {
        created.push(data.message.id);
      }
    });
    llm.script('mock-main', [step().replyText('好的')]);

    const result = (await core.rpc.call('messages.send', {
      conversationId: conv.id,
      text: '新消息',
      messageId: mainId,
      precedingMessages: [
        { text: '失败一', mentions: [], messageId: firstId },
        { text: '失败二', messageId: secondId },
      ],
    })) as { message: Message };

    expect(result.message.id).toBe(mainId);
    expect(created).toEqual([firstId, secondId, mainId]);

    const listed = await core.services.domain!.messages.list(conv.id, { limit: 50 });
    const users = listed.filter((message) => message.senderType === 'user');
    expect(users.map((message) => message.id)).toEqual([firstId, secondId, mainId]);
    expect(users.map((message) => ('text' in message.content ? message.content.text : ''))).toEqual(
      ['失败一', '失败二', '新消息'],
    );
    expect(new Set(users.map((message) => message.batchId)).size).toBe(1);
    off();

    // 同一批次一次投递：模型上下文里按顺序包含三条用户消息。
    await waitForMessage(core, conv.id, (message) => message.senderType === 'bot');
    const request = llm.requestsFor('mock-main').at(-1)!;
    const trigger = JSON.stringify(request.body.messages.at(-1));
    expect(trigger).toContain('失败一');
    expect(trigger.indexOf('失败一')).toBeLessThan(trigger.indexOf('失败二'));
    expect(trigger.indexOf('失败二')).toBeLessThan(trigger.indexOf('新消息'));
    await waitForRun(core, conv.id, 'completed');
  }, 20_000);

  it('rejects invalid precedingMessages (empty content / malformed messageId)', async () => {
    const { core } = await start();
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const spec = core.services.appMethods['messages.send']!;

    const empty = spec.input.safeParse({
      conversationId: conv.id,
      text: '主消息',
      precedingMessages: [{ text: '   ' }],
    });
    expect(empty.success).toBe(true);
    await expect(
      (async () =>
        core.rpc.call('messages.send', {
          conversationId: conv.id,
          text: '主消息',
          precedingMessages: [{ text: '   ' }],
        }))(),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const malformed = spec.input.safeParse({
      conversationId: conv.id,
      text: '主消息',
      messageId: 'not-a-message-id',
    });
    expect(malformed.success).toBe(false);
  });
});
