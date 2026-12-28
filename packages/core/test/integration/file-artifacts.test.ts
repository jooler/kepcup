import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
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
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

/**
 * A write task's files end up as artifacts on the reply that relays its
 * result, so the conversation can render file cards under the bubble.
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

describe('Bot file artifacts', () => {
  it('attaches the files written by a task to the bot reply that reports it', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '写一个文件',
        instruction: '在工作区写 notes/hello.md',
        source_message_ids: [],
        writes: true,
      }),
      step().inTurn().replyText('ACK 我去写'),
      step().inTask().replyTextAndToolCall('PROGRESS 开始写入', 'write', {
        path: 'notes/hello.md',
        content: '# hello\n',
      }),
      step().inTask().replyText('DONE notes/hello.md'),
      step().inTurn().expect(isWake).replyText('写好了，文件在下面。'),
    ]);

    await sendBatch(core, conv.id, ['帮我写个说明']);
    await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find((m) => textOf(m).includes('写好了')) ?? null,
      { label: 'final reply with artifacts', timeoutMs: 20_000 },
    );
    const reply = (await listMessages(core, conv.id)).find((m) => textOf(m).includes('写好了'))!;
    expect('artifacts' in reply.content).toBe(true);
    const artifacts = 'artifacts' in reply.content ? (reply.content.artifacts ?? []) : [];
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ name: 'hello.md', change: 'created', size: 8 });
    expect(artifacts[0]!.sourceTaskId).toEqual(expect.stringMatching(/^run_/));
    expect(artifacts[0]!.path.endsWith(path.join('notes', 'hello.md'))).toBe(true);

    const preview = (await core.rpc.call('files.preview', {
      conversationId: conv.id,
      path: artifacts[0]!.path,
    })) as { dataBase64: string; mime: string; name: string };
    expect(preview).toMatchObject({ name: 'hello.md', mime: 'text/markdown' });
    expect(Buffer.from(preview.dataBase64, 'base64').toString('utf8')).toBe('# hello\n');

    await expect(
      core.rpc.call('files.preview', { conversationId: conv.id, path: '/etc/hosts' }),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' });

    // A symlink surfaced in the card still resolves outside the conversation's
    // artifact path: the canonical target no longer matches the stored path.
    // Use a real outside file (not /etc/hosts): on Windows a dangling link's
    // canonicalPath stays the link path, which would otherwise look in-scope.
    const outsideDir = mkdtempSync(path.join(tmpdir(), 'kepcup-art-out-'));
    const outside = path.join(outsideDir, 'secret.txt');
    writeFileSync(outside, 'secret\n');
    const link = path.join(core.services.paths.home, 'link-to-outside');
    symlinkSync(outside, link);
    core.services.domain!.messages.append({
      conversationId: conv.id,
      senderType: 'bot',
      senderBotId: bot.id,
      kind: 'text',
      text: '一个链接',
      artifacts: [{ path: link, name: 'link-to-outside', change: 'created' }],
    });
    await expect(
      core.rpc.call('files.preview', { conversationId: conv.id, path: link }),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' });
  });

  it('wakes the bot for a file-only task and lands an artifacts-only reply', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '只写文件',
        instruction: '只写文件，不要报告',
        source_message_ids: [],
        writes: true,
      }),
      step().inTurn().replyText('ACK 我去写'),
      step().inTask().replyTextAndToolCall('PROGRESS 开始写入', 'write', {
        path: 'notes/quiet.md',
        content: '# quiet\n',
      }),
      step().inTask().replyText(''),
      step().inTurn().expect(isWake).replyText(''),
    ]);

    await sendBatch(core, conv.id, ['只写一个文件']);
    const reply = await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (m) =>
            m.senderType === 'bot' &&
            textOf(m) === '' &&
            'artifacts' in m.content &&
            (m.content.artifacts ?? []).some((artifact) => artifact.name === 'quiet.md'),
        ) ?? null,
      { label: 'artifacts-only reply for a quiet task', timeoutMs: 20_000 },
    );
    expect(textOf(reply)).toBe('');
    const artifacts = 'artifacts' in reply.content ? (reply.content.artifacts ?? []) : [];
    expect(artifacts[0]).toMatchObject({ name: 'quiet.md', change: 'created', size: 8 });
    // 任务结果条目不再是无正文的空结果：空文本兜底一句说明，宿主据此转述。
    const internal = await listAllMessages(core, conv.id);
    const resultEntry = internal.find(
      (m) => m.kind === 'task_event' && 'phase' in m.content && m.content.phase === 'result',
    );
    expect(resultEntry).toBeDefined();
    expect(textOf(resultEntry!)).toContain('没有输出文字总结');
    expect(textOf(resultEntry!)).toContain('共产出 1 个文件');
  });

  it('gives an empty-text task without files the fallback result and wakes the bot', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '空文本任务',
        instruction: '跑一下就结束，不写文件也不写报告',
        source_message_ids: [],
        writes: true,
      }),
      step().inTurn().replyText('ACK 我去做'),
      step().inTask().replyTextAndToolCall('PROGRESS 查一下', 'bash', { command: 'true' }),
      step().inTask().replyText(''),
      step().inTurn().expect(isWake).replyText('任务已完成，但没有文字总结。'),
    ]);

    await sendBatch(core, conv.id, ['跑个任务']);
    const resultEntry = await waitFor(
      async () =>
        (await listAllMessages(core, conv.id)).find(
          (m) =>
            m.kind === 'task_event' &&
            'phase' in m.content &&
            m.content.phase === 'result' &&
            m.taskId !== null,
        ) ?? null,
      { label: 'fallback result entry for empty task', timeoutMs: 20_000 },
    );
    expect(textOf(resultEntry)).toBe('任务已完成，但模型没有输出文字总结。');
    const reply = await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find((m) => textOf(m).includes('没有文字总结')) ?? null,
      { label: 'wake reply after empty task fallback', timeoutMs: 20_000 },
    );
    expect(textOf(reply)).toContain('没有文字总结');
    expect('artifacts' in reply.content).toBe(false);
  });

  it('previews artifacts surfaced in a bot_direct exchange conversation without widening the delegating chat scope', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core } = stack;
    const delegator = await makeBot(core, '发起方');
    const executor = await makeBot(core, '执行方');
    const direct = await openDirect(core, delegator.id);
    const exchange = await core.services.domain!.conversations.openExchange(
      delegator.id,
      executor.id,
    );
    const workspace = workspacePathFor(core.services.paths, executor.id, exchange.id);
    mkdirSync(path.join(workspace, 'notes'), { recursive: true });
    const doc = path.join(workspace, 'notes', 'exchange.md');
    writeFileSync(doc, '# exchange\n');

    // The executor's reply lands in the exchange conversation with its artifacts.
    await core.services.domain!.messages.append({
      conversationId: exchange.id,
      senderType: 'bot',
      senderBotId: executor.id,
      kind: 'text',
      text: '在交换会话里交付',
      artifacts: [{ path: doc, name: 'exchange.md', change: 'created' }],
    });

    const preview = (await core.rpc.call('files.preview', {
      conversationId: exchange.id,
      path: doc,
    })) as { name: string; dataBase64: string };
    expect(preview.name).toBe('exchange.md');
    expect(Buffer.from(preview.dataBase64, 'base64').toString('utf8')).toBe('# exchange\n');

    // Scope stays per conversation: the delegating chat (or any other
    // conversation) cannot read a file surfaced only in the exchange.
    await expect(
      core.rpc.call('files.preview', { conversationId: direct.id, path: doc }),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' });
    await expect(
      core.rpc.call('files.preview', { conversationId: exchange.id, path: '/etc/hosts' }),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' });
  });

  it('task send_message attachment lands in the reply file list (even without a write tool)', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);
    // 模拟任务用脚本生成的文件：不在文件工具账上，只能靠 send_message 登记。
    const workspace = workspacePathFor(core.services.paths, bot.id, conv.id);
    mkdirSync(path.join(workspace, 'notes'), { recursive: true });
    const doc = path.join(workspace, 'notes', 'script-made.md');
    writeFileSync(doc, '# from script\n');

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '交付文档',
        instruction: '把脚本生成的文档发给我',
        source_message_ids: [],
        writes: true,
      }),
      step().inTurn().replyText('ACK 我去发'),
      step()
        .inTask()
        .replyTextAndToolCall('已发送', 'send_message', {
          text: '文档在这里',
          attachment_paths: [doc],
        }),
      step().inTask().replyText('DONE 已交付'),
      step().inTurn().expect(isWake).replyText('文档在文件列表里。'),
    ]);

    await sendBatch(core, conv.id, ['把文档发我']);
    const reply = await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (m) =>
            m.senderType === 'bot' &&
            textOf(m) === '文档在文件列表里。' &&
            'artifacts' in m.content &&
            (m.content.artifacts ?? []).some((artifact) => artifact.name === 'script-made.md'),
        ) ?? null,
      { label: 'task send_message attachment in reply artifacts', timeoutMs: 20_000 },
    );
    const artifacts = 'artifacts' in reply.content ? (reply.content.artifacts ?? []) : [];
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      name: 'script-made.md',
      change: 'created',
      size: Buffer.byteLength('# from script\n'),
    });
    expect(artifacts[0]!.sourceTaskId).toEqual(expect.stringMatching(/^run_/));
    // 附件库持久副本：源文件被清理后仍能预览（文件卡不会变成死条目）。
    const durablePath = artifacts[0]!.durablePath!;
    expect(typeof durablePath).toBe('string');
    rmSync(doc, { force: true });
    await expect(
      core.rpc.call('files.preview', { conversationId: conv.id, path: doc }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const durable = (await core.rpc.call('files.preview', {
      conversationId: conv.id,
      path: durablePath,
    })) as { dataBase64: string };
    expect(Buffer.from(durable.dataBase64, 'base64').toString('utf8')).toBe('# from script\n');
    // 任务进度消息本身仍带着投递副本（渲染层按 sourceTaskId 去重）。
    const progress = (await listMessages(core, conv.id)).find(
      (m) =>
        m.senderType === 'bot' &&
        'origin' in m.content &&
        m.content.origin === 'task' &&
        m.attachments.length > 0,
    );
    expect(progress?.attachments[0]).toMatchObject({ fileName: 'script-made.md' });
  });
});
