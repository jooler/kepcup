import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  listAllMessages,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

/**
 * 展示卡全文读取（D87 P4 L1 / D75 §2.4.5）：上下文窗口里的回放维持 1200 字截断投影
 * （设计 32 §12.1 预算保护），消息工具（get_messages_around）取回完整卡文本——
 * 上下文截断提示「全文用 get_messages_around 查看」对展示卡必须兑现，报告卡后半截
 * （sections / conclusion）不能再是读不回的。
 */

const stacks: TestStack[] = [];
afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

const body = (req: MockChatRequest): string => JSON.stringify(req.body);

describe('present full-text replay', () => {
  it('message tools fetch a long report card in full while the window keeps the compact cut', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const bot = await makeBot(stack.core, '小展示三');
    const conv = await openDirect(stack.core, bot.id);
    // report schema 限 sections ≤10：10 节长文把全文渲染撑过 1200 字截断线。
    const sections = Array.from({ length: 10 }, (_, i) => ({
      heading: `第 ${i + 1} 节`,
      body: `第 ${i + 1} 节的正文内容，写足一些字数以撑过上下文截断上限。${'内容填充。'.repeat(40)}`,
    }));
    stack.llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('发一份长报告'))
        .replyToolCall('present', {
          kind: 'report',
          title: '超长报告',
          data: { summary: '总结要点', sections, conclusion: '结论放在最后一段' },
        }),
      step()
        .inTurn()
        .expect((req) => body(req).includes('已发进对话'))
        .replyText('报告发好了。'),
    ]);
    await sendBatch(stack.core, conv.id, ['发一份长报告']);
    const card = await waitFor(
      async () =>
        (await listAllMessages(stack.core, conv.id)).find(
          (m) => m.kind === 'card' && (m.content as { cardType?: string }).cardType === 'present',
        ) ?? null,
      { label: 'present card' },
    );
    await waitFor(
      async () =>
        (await listAllMessages(stack.core, conv.id)).some(
          (m) => 'text' in m.content && m.content.text === '报告发好了。',
        ) || null,
      { label: 'first reply' },
    );
    // 第二轮：窗口里的回放仍是 1200 字截断投影；get_messages_around（full）取回全文。
    stack.llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('读回全文'))
        .expect((req) => body(req).includes('（已截断）'))
        .replyToolCall('get_messages_around', { message_id: card.id, n: 2 }),
      step()
        .inTurn()
        .expect((req) => body(req).includes('第 10 节的正文内容'))
        .expect((req) => body(req).includes('结论放在最后一段'))
        .replyText('全文读回来了。'),
    ]);
    await sendBatch(stack.core, conv.id, ['读回全文']);
    await waitFor(
      async () =>
        (await listAllMessages(stack.core, conv.id)).some(
          (m) => 'text' in m.content && m.content.text === '全文读回来了。',
        ) || null,
      { label: 'full-text round-trip reply' },
    );
    // 全文取回的显式证据（mock expect 不匹配时上面早已失败）：第二轮请求里能看到
    // 尾部 section 与 conclusion——修复前这里只有 1200 字截断投影，永远读不回。
    const readBack = stack.llm
      .requests()
      .find(
        (req) => body(req).includes('第 10 节的正文内容') && body(req).includes('结论放在最后一段'),
      );
    expect(readBack).toBeDefined();
  });
});
