import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Message, Run } from '@kepcup/shared';
import { workspacePathFor } from '../../src/infra/paths.js';
import {
  createTestStack,
  isTaskRequest,
  listAllMessages,
  listMessages,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  type CoreHarness,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * 任务空正文兜底（2026-12 空消息修复）的边界：
 * - 已用 send_message（纯文本或带附件）交付过可见内容的前台任务、skip_reply
 *   静默结束、后台任务都不写兜底结果、不额外唤醒对话轮；
 * - terminate 工具（start_task 等）在对话轮中按 skipReply 静默结算，needsFinalReply
 *   不落多余的空消息。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

const isWake = (req: MockChatRequest) =>
  !isTaskRequest(req) && req.lastUserText().includes('<trigger reason="task"');

function textOf(message: Message): string {
  return 'text' in message.content ? message.content.text : '';
}

function turnIdentity(botId: string, conversationId: string): RunIdentity {
  return { runId: 'run_turn_empty_result_driver', botId, conversationId, loopType: 'turn' };
}

function waitTask(core: CoreHarness, id: string): Promise<Run> {
  return waitFor(
    async () => {
      const run = await core.services.domain!.runs.get(id);
      return run !== null && run.status === 'completed' ? run : null;
    },
    { label: `task ${id} completed`, timeoutMs: 20_000 },
  );
}

function waitResultEntry(core: CoreHarness, conversationId: string, taskId: string) {
  return waitFor(
    async () => {
      const all = await listAllMessages(core, conversationId);
      return (
        all.find(
          (m) =>
            m.kind === 'task_event' &&
            m.taskId === taskId &&
            'phase' in m.content &&
            m.content.phase === 'result',
        ) ?? null
      );
    },
    { label: `result entry for ${taskId}`, timeoutMs: 20_000 },
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('任务空正文兜底边界', () => {
  it('已用 send_message 交付后空正文结束：不写兜底、不唤醒额外对话轮', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '交付者');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '发消息任务',
        instruction: '用 send_message 交付结论',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 我去发'),
      step().inTask().replyTextAndToolCall('已发送', 'send_message', {
        text: 'DELIVERED 结论就在消息里',
      }),
      step().inTask().replyText(''),
    ]);

    await sendBatch(core, conv.id, ['把结论发我']);
    const task = await waitFor(
      async () =>
        (await core.services.domain!.runs.listByConversation(conv.id, 50)).find(
          (run) => run.loopType === 'task',
        ) ?? null,
      { label: 'task created', timeoutMs: 20_000 },
    );
    await waitTask(core, task.id);
    const entry = await waitResultEntry(core, conv.id, task.id);
    // 兜底不写：结果条目保持空结果。
    expect(textOf(entry)).toBe('');
    // 用户已经看到任务发出的交付消息。
    const visible = await listMessages(core, conv.id);
    expect(visible.some((m) => textOf(m).includes('DELIVERED 结论就在消息里'))).toBe(true);
    await sleep(200);
    expect(llm.requestsFor('mock-main').filter(isWake)).toEqual([]);
  }, 40_000);

  it('已用 send_message 带附件交付后空正文结束：不写兜底、不因已露面文件额外唤醒', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '附件交付者');
    const conv = await openDirect(core, bot.id);
    const workspace = workspacePathFor(core.services.paths, bot.id, conv.id);
    mkdirSync(path.join(workspace, 'notes'), { recursive: true });
    const doc = path.join(workspace, 'notes', 'delivered.md');
    writeFileSync(doc, '# delivered\n');

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '发附件任务',
        instruction: '把文档发给用户',
        source_message_ids: [],
        writes: true,
      }),
      step().inTurn().replyText('ACK 我去发'),
      step()
        .inTask()
        .replyTextAndToolCall('', 'send_message', {
          text: '',
          attachment_paths: [doc],
        }),
      step().inTask().replyText(''),
    ]);

    await sendBatch(core, conv.id, ['把文档发我']);
    const task = await waitFor(
      async () =>
        (await core.services.domain!.runs.listByConversation(conv.id, 50)).find(
          (run) => run.loopType === 'task',
        ) ?? null,
      { label: 'task created', timeoutMs: 20_000 },
    );
    await waitTask(core, task.id);
    const entry = await waitResultEntry(core, conv.id, task.id);
    // 已交付可见内容：不写兜底，结果保持为空。
    expect(textOf(entry)).toBe('');
    // 附件消息已经在对话里露面。
    const visible = await listMessages(core, conv.id);
    expect(
      visible.some(
        (m) => m.attachments.length > 0 && m.attachments.some((a) => a.fileName === 'delivered.md'),
      ),
    ).toBe(true);
    await sleep(200);
    // 文件已经通过附件气泡露过面：不再因终态条目的 artifacts 唤醒消费轮，
    // 避免消费轮只看到空结果又落一条空正文文件卡消息。
    expect(llm.requestsFor('mock-main').filter(isWake)).toEqual([]);
  }, 40_000);

  it('既有已露面又有未露面文件时仍唤醒消费轮（结果不写兜底）', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '混合交付者');
    const conv = await openDirect(core, bot.id);
    const workspace = workspacePathFor(core.services.paths, bot.id, conv.id);
    mkdirSync(path.join(workspace, 'notes'), { recursive: true });
    const shownDoc = path.join(workspace, 'notes', 'shown.md');
    writeFileSync(shownDoc, '# shown\n');

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '混合文件任务',
        instruction: '先发一份文档，再写一份未露面的笔记',
        source_message_ids: [],
        writes: true,
      }),
      step().inTurn().replyText('ACK 我去做'),
      step()
        .inTask()
        .replyTextAndToolCall('', 'send_message', {
          text: '',
          attachment_paths: [shownDoc],
        }),
      step().inTask().replyTextAndToolCall('', 'write', {
        path: 'notes/unshown.md',
        content: '# unshown\n',
      }),
      step().inTask().replyText(''),
      step().inTurn().expect(isWake).replyText('已收到未露面文件，转入文件清单。'),
    ]);

    await sendBatch(core, conv.id, ['先发一份再写一份']);
    const task = await waitFor(
      async () =>
        (await core.services.domain!.runs.listByConversation(conv.id, 50)).find(
          (run) => run.loopType === 'task',
        ) ?? null,
      { label: 'task created', timeoutMs: 20_000 },
    );
    await waitTask(core, task.id);
    const entry = await waitResultEntry(core, conv.id, task.id);
    // 已交付过可见内容（附件气泡）：不写兜底，结果正文保持为空。
    expect(textOf(entry)).toBe('');
    const entryContent = entry.content as {
      artifacts?: Array<{ name: string }>;
      shownAttachments?: string[];
    };
    expect(entryContent.artifacts?.map((artifact) => artifact.name)).toEqual(
      expect.arrayContaining(['shown.md', 'unshown.md']),
    );
    expect(entryContent.shownAttachments).toEqual(['shown.md']);

    const reply = await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (m) => m.senderType === 'bot' && textOf(m).includes('转入文件清单'),
        ) ?? null,
      { label: 'wake reply for mixed shown/unshown artifacts', timeoutMs: 20_000 },
    );
    expect(textOf(reply)).toContain('转入文件清单');
    expect(llm.requestsFor('mock-main').filter(isWake)).toHaveLength(1);
    const visible = await listMessages(core, conv.id);
    expect(visible.some((m) => m.attachments.some((a) => a.fileName === 'shown.md'))).toBe(true);
  }, 40_000);

  it('任务 skip_reply 空结果：不写兜底、不唤醒', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '静默者');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '静默任务',
        instruction: '无需交回任何内容',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 我去看'),
      step().inTask().replyToolCall('skip_reply', { reason: '没有可交回的内容' }),
    ]);

    await sendBatch(core, conv.id, ['去看一下']);
    const task = await waitFor(
      async () =>
        (await core.services.domain!.runs.listByConversation(conv.id, 50)).find(
          (run) => run.loopType === 'task',
        ) ?? null,
      { label: 'task created', timeoutMs: 20_000 },
    );
    await waitTask(core, task.id);
    const entry = await waitResultEntry(core, conv.id, task.id);
    expect(textOf(entry)).toBe('');
    await sleep(200);
    expect(llm.requestsFor('mock-main').filter(isWake)).toEqual([]);
  }, 40_000);

  it('后台任务空正文：不写兜底、不唤醒', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '幕后');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().inTask().replyTextAndToolCall('PROGRESS 查一下', 'bash', { command: 'true' }),
      step().inTask().replyText(''),
    ]);
    const started = await core.services.orchestrator!.tasks.start(turnIdentity(bot.id, conv.id), {
      title: '后台空报告',
      instruction: '查一下但不要写报告',
      sourceMessageIds: [],
      writes: false,
      background: true,
    });
    await waitTask(core, started.taskId);
    const entry = await waitResultEntry(core, conv.id, started.taskId);
    expect(textOf(entry)).toBe('');
    await sleep(200);
    expect(llm.requestsFor('mock-main').filter(isWake)).toEqual([]);
    const turns = (await core.services.domain!.runs.listByConversation(conv.id, 50)).filter(
      (run) => run.loopType === 'turn',
    );
    expect(turns).toEqual([]);
  }, 40_000);

  it('对话轮 terminate（start_task continue_turn:false）静默结束：不落空消息，任务照常推进', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '派发者');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '派发任务',
        instruction: '跑完给结论',
        source_message_ids: [],
        writes: false,
        continue_turn: false,
      }),
      step().inTask().replyText('TASK-DONE 做完了'),
      step().inTurn().expect(isWake).replyText('结论已转述'),
    ]);

    await sendBatch(core, conv.id, ['派个任务']);
    const reply = await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find((m) => textOf(m) === '结论已转述') ?? null,
      { label: 'wake reply after terminate-tool turn', timeoutMs: 20_000 },
    );
    expect(reply.senderType).toBe('bot');
    // 派发轮 terminate 静默结束：needsFinalReply 不落任何空消息，对话里只有
    // 用户原话与结果转述这一条 Bot 消息。
    const botMessages = (await listMessages(core, conv.id)).filter((m) => m.senderType === 'bot');
    expect(botMessages.map(textOf)).toEqual(['结论已转述']);
  }, 40_000);
});
