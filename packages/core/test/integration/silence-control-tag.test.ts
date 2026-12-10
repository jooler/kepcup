import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message, TaskEventContent } from '@kepcup/shared';
import { workspacePathFor } from '../../src/infra/paths.js';
import {
  createTestStack,
  listMessages,
  listRuns,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  waitForMessage,
  type TestStack,
} from '@kepcup/testkit';

/**
 * 2026-12-10 现场：模型把「保持静默」写成整段正文控制标记，而不是调用
 * skip_reply 工具，结算时被原样落成可见消息（`<skip_reply>资讯订阅…
 * </skip_reply>`）。宿主现在把「整段只是一个标记」按 skip_reply 处理：
 * 对话轮不落消息（有产物时补纯文件卡）、任务 result 为空、send_message
 * 无附件时不发送（带附件时去掉正文、附件照发）；正文里的合法引用与
 * 「正文 + 标记」混写照旧原样发送。
 */

const TAG = '<skip_reply>资讯订阅（Latent Space），已标已读，无需上报。</skip_reply>';

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

function domain(stack: TestStack) {
  return stack.core.services.domain!;
}

function botTexts(messages: Message[]): string[] {
  return messages
    .filter((m) => m.senderType === 'bot' && m.kind === 'text')
    .map((m) => (m.content as { text: string }).text);
}

function loggedEvents(calls: ReadonlyArray<readonly unknown[]>): Array<Record<string, unknown>> {
  return calls
    .map(([fields]) => fields)
    .filter(
      (fields): fields is Record<string, unknown> => typeof fields === 'object' && fields !== null,
    );
}

async function waitCompletedTurn(stack: TestStack, conversationId: string) {
  return waitFor(
    async () =>
      (await listRuns(stack.core, conversationId)).find(
        (run) => run.loopType === 'turn' && run.status === 'completed',
      ) ?? null,
    { label: 'completed turn', timeoutMs: 20_000 },
  );
}

async function terminalEntry(stack: TestStack, taskId: string): Promise<TaskEventContent | null> {
  const message = await domain(stack).messages.terminalTaskEvent(taskId);
  return message === null ? null : (message.content as TaskEventContent);
}

describe('final text / send_message control tag silence', () => {
  it('对话轮最终文本整段是控制标记 → 不落消息，run 仍 completed', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '订阅助手');
    const conv = await openDirect(core, bot.id);
    const info = vi.spyOn(core.services.logger, 'info');

    llm.script('mock-main', [
      step()
        .expect((req) => req.lastUserText().includes('看看有没有新资讯'))
        .replyText(TAG),
      // 同一轮栈里的正向对照：普通文本照常落成消息（证明不是「根本没发」）。
      step()
        .expect((req) => req.lastUserText().includes('再来一条'))
        .replyText('好的，汇报：没有新资讯。'),
    ]);
    await sendBatch(core, conv.id, ['看看有没有新资讯']);
    const firstRun = await waitCompletedTurn(stack, conv.id);
    expect(firstRun.status).toBe('completed');

    const afterTag = await listMessages(core, conv.id);
    expect(botTexts(afterTag)).toEqual([]);
    expect(afterTag.filter((m) => m.senderType === 'user')).toHaveLength(1);
    expect(
      loggedEvents(info.mock.calls).some((fields) => fields.event === 'final_text_control_tag'),
    ).toBe(true);

    await sendBatch(core, conv.id, ['再来一条']);
    const reply = await waitForMessage(core, conv.id, (m) => m.senderType === 'bot');
    expect((reply.content as { text: string }).text).toBe('好的，汇报：没有新资讯。');
  }, 20_000);

  it('send_message 正文整段是控制标记 → 不发送、本轮结束', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '订阅助手');
    const conv = await openDirect(core, bot.id);
    const info = vi.spyOn(core.services.logger, 'info');

    llm.script('mock-main', [step().inTurn().replyToolCall('send_message', { text: TAG })]);
    await sendBatch(core, conv.id, ['看看有没有新资讯']);
    await waitCompletedTurn(stack, conv.id);

    const messages = await listMessages(core, conv.id);
    expect(botTexts(messages)).toEqual([]);
    // terminate：没有第二次模型请求、没有最终回复。
    expect(llm.requestsFor('mock-main')).toHaveLength(1);
    expect(
      loggedEvents(info.mock.calls).some((fields) => fields.event === 'send_message_control_tag'),
    ).toBe(true);
  }, 20_000);

  it('send_message 标记 + 附件 → 正文置空、附件照发，不结束本轮', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '订阅助手');
    const conv = await openDirect(core, bot.id);
    const workspace = workspacePathFor(core.services.paths, bot.id, conv.id);
    mkdirSync(workspace, { recursive: true });
    const file = path.join(workspace, 'digest.txt');
    writeFileSync(file, 'digest\n');
    const info = vi.spyOn(core.services.logger, 'info');

    llm.script('mock-main', [
      step()
        .inTurn()
        .replyToolCall('send_message', { text: TAG, attachment_paths: [file] }),
      // 不 terminate：模型还有一次请求，最终文本为空不再落消息。
      step().inTurn().replyText(''),
    ]);
    await sendBatch(core, conv.id, ['看看有没有新资讯']);
    await waitCompletedTurn(stack, conv.id);

    const messages = await listMessages(core, conv.id);
    const sent = messages.find((m) => m.senderType === 'bot' && m.kind === 'text');
    expect(sent).toBeDefined();
    expect((sent!.content as { text: string }).text).toBe('');
    expect(sent!.attachments.map((attachment) => attachment.fileName)).toEqual(['digest.txt']);
    expect(botTexts(messages).filter((text) => text.includes('<skip_reply>'))).toEqual([]);
    expect(
      loggedEvents(info.mock.calls).some((fields) => fields.event === 'send_message_control_tag'),
    ).toBe(true);
    expect(llm.requestsFor('mock-main')).toHaveLength(2);
  }, 20_000);

  it('任务最终文本整段是控制标记 → result 为空，不唤醒对话轮', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '订阅助手');
    const conv = await openDirect(core, bot.id);
    const isWake = (req: { lastUserText(): string }) =>
      req.lastUserText().includes('<trigger reason="task"');

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '整理资讯订阅',
        instruction: 'MAIL-TRIAGE 把订阅邮件标已读',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('我去看看'),
      step()
        .inTask()
        .expect((req) => req.lastUserText().includes('MAIL-TRIAGE'))
        .replyText(TAG),
    ]);

    await sendBatch(core, conv.id, ['看看订阅']);
    const task = await waitFor(
      async () =>
        (await listRuns(core, conv.id)).find(
          (run) => run.loopType === 'task' && run.status === 'completed',
        ) ?? null,
      { label: 'completed task', timeoutMs: 20_000 },
    );

    expect(await terminalEntry(stack, task.id)).toMatchObject({ phase: 'result', text: '' });
    // skip_reply 同语义：空结果不唤醒对话轮，用户只看到状态句。
    expect(llm.requests().some(isWake)).toBe(false);
    expect(botTexts(await listMessages(core, conv.id))).toEqual(['我去看看']);
  }, 30_000);

  it('对话轮标记 + 任务产物 → 补一条纯文件卡消息，不显示标签', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);
    const isWake = (req: { lastUserText(): string }) =>
      req.lastUserText().includes('<trigger reason="task"');

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '写个说明',
        instruction: '写 notes/hello.md',
        source_message_ids: [],
        writes: true,
      }),
      step().inTurn().replyText('ACK 我去写'),
      step().inTask().replyTextAndToolCall('PROGRESS 开始写入', 'write', {
        path: 'notes/hello.md',
        content: '# hello\n',
      }),
      step().inTask().replyText('DONE notes/hello.md'),
      step().inTurn().expect(isWake).replyText(TAG),
    ]);

    await sendBatch(core, conv.id, ['帮我写个说明']);
    const reply = await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (m) =>
            m.senderType === 'bot' &&
            'artifacts' in m.content &&
            (m.content.artifacts?.length ?? 0) > 0,
        ) ?? null,
      { label: 'artifacts-only reply', timeoutMs: 30_000 },
    );

    expect((reply.content as { text: string }).text).toBe('');
    expect((reply.content as { artifacts?: unknown[] }).artifacts).toHaveLength(1);
    const texts = botTexts(await listMessages(core, conv.id));
    expect(texts).toContain('ACK 我去写');
    expect(texts.filter((text) => text !== '')).toEqual(['ACK 我去写']);
    expect(texts.some((text) => text.includes('<skip_reply>'))).toBe(false);
  }, 30_000);

  it('「正文 + 标记」混写照旧原样发送（不误删正文）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '订阅助手');
    const conv = await openDirect(core, bot.id);
    const mixed = `处理完了。${TAG}`;

    llm.script('mock-main', [step().replyText(mixed)]);
    await sendBatch(core, conv.id, ['看看有没有新资讯']);
    await waitCompletedTurn(stack, conv.id);

    expect(botTexts(await listMessages(core, conv.id))).toEqual([mixed]);
  }, 20_000);
});
