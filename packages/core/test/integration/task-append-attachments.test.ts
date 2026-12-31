import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Run, TaskEventContent } from '@kepcup/shared';
import {
  createTestStack,
  isTaskRequest,
  listMessages,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import { workspacePathFor } from '../../src/infra/paths.js';
import type { RunIdentity } from '../../src/agent/types.js';
import { buildTaskBriefSegment, TaskHost, type TaskRunControl } from '../../src/dispatch/tasks.js';
import { rawMain } from '../support/raw-db.js';

/**
 * 向任务追加消息携带附件 / 图片：
 * - `inject_task.attachment_paths` 上传到对话并 claim 到注入条目，图片进任务视觉通道；
 * - `inject_task.source_message_ids` 源消息里的图片也进视觉通道；
 * - `send_to_task` 的附件随 peer_message 落库 / claim，运行中 steer 带图，
 *   未启动任务在启动简报时回读附件并进视觉通道。
 */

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

function host(stack: TestStack) {
  return stack.core.services.orchestrator!.tasks;
}

function turnIdentity(botId: string, conversationId: string): RunIdentity {
  return { runId: 'run_turn_1', botId, conversationId, loopType: 'turn' };
}

function taskIdentity(taskId: string, botId: string, conversationId: string): RunIdentity {
  return { runId: taskId, botId, conversationId, loopType: 'task' };
}

const body = (req: MockChatRequest) => JSON.stringify(req.body);

const messageText = (message: { content: unknown }): string => {
  const content = message.content as { text?: unknown };
  return typeof content.text === 'string' ? content.text : '';
};

async function waitBotReply(stack: TestStack, conversationId: string, text: string): Promise<void> {
  await waitFor(
    async () =>
      (await listMessages(stack.core, conversationId)).find(
        (message) => message.senderType === 'bot' && messageText(message) === text,
      ) ?? null,
    { label: `bot reply ${text}`, timeoutMs: 20_000 },
  );
}

const wantsTask = (marker: string) => (req: MockChatRequest) =>
  isTaskRequest(req) && body(req).includes(marker);

async function taskEntries(stack: TestStack, taskId: string): Promise<TaskEventContent[]> {
  return (await domain(stack).messages.taskEvents(taskId)).map(
    (message) => message.content as TaskEventContent,
  );
}

function waitStatus(stack: TestStack, taskId: string, statuses: Run['status'][], label: string) {
  return waitFor(
    async () => {
      const run = await domain(stack).runs.get(taskId);
      return run !== null && statuses.includes(run.status) ? run : null;
    },
    { label, timeoutMs: 20_000 },
  );
}

function countAttachments(stack: TestStack, conversationId: string): number {
  return (
    rawMain(stack.core.services)
      .prepare('select count(*) as n from attachments where conversation_id = ?')
      .get(conversationId) as { n: number }
  ).n;
}

async function uploadImage(
  stack: TestStack,
  conversationId: string,
  fileName: string,
  text: string,
): Promise<string> {
  const uploaded = (await stack.core.rpc.call('attachments.upload', {
    conversationId,
    fileName,
    mime: 'image/png',
    bytesBase64: Buffer.from(text).toString('base64'),
  })) as { attachment: { id: string } };
  return uploaded.attachment.id;
}

describe('inject_task 附件与源消息图片', () => {
  it('attachment_paths 只带附件（text 空）注入并 claim；source_message_ids 图片并入视觉；失败路径不留孤儿', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const workspace = workspacePathFor(core.services.paths, bot.id, conv.id);
    mkdirSync(workspace, { recursive: true });
    const shot = path.join(workspace, 'shot.png');
    writeFileSync(shot, Buffer.from('hello'));
    const badShot = path.join(workspace, 'bad-shot.png');
    writeFileSync(badShot, Buffer.from('bad'));
    // 应用数据目录不可读（fail-closed、不可授权），用来验证上传中途失败后清理已上传附件。
    const forbiddenShot = path.join(core.services.paths.home, 'main.db');

    let taskId = '';
    let sourceId = '';
    const held = step()
      .inTask()
      .expect(wantsTask('TASK-INJECT-ATTACHMENTS'))
      .hold()
      .replyText('held');
    const afterSteers = step()
      .inTask()
      .expect(wantsTask('TASK-INJECT-ATTACHMENTS'))
      .expect(
        (req) =>
          body(req).includes(Buffer.from('hello').toString('base64')) &&
          body(req).includes(Buffer.from('second').toString('base64')) &&
          body(req).includes('shot.png') &&
          body(req).includes('SOURCE_INJECT_TEXT'),
      )
      .replyText('INJECT_DONE');
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('先把截图转给任务'))
        .replyToolCall('inject_task', () => ({
          task_id: taskId,
          text: '',
          attachment_paths: [shot],
        })),
      step()
        .inTurn()
        .expect((req) => body(req).includes('已转给任务'))
        .replyText('已转入附件。'),
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('再把原话转给任务'))
        .replyToolCall('inject_task', () => ({
          task_id: taskId,
          text: '参考用户原话',
          source_message_ids: [sourceId],
        })),
      step()
        .inTurn()
        .expect((req) => body(req).includes('已转给任务'))
        .replyText('已转入原话。'),
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('失败注入'))
        .replyToolCall('inject_task', () => ({
          task_id: taskId,
          text: '不该成功',
          attachment_paths: [badShot, forbiddenShot],
        })),
      step()
        .inTurn()
        .expect((req) => body(req).includes('附件不在'))
        .replyText('失败并已清理。'),
      held,
      afterSteers,
    ]);

    const started = await host(stack).start(turnIdentity(bot.id, conv.id), {
      title: '注入附件',
      instruction: 'TASK-INJECT-ATTACHMENTS',
      sourceMessageIds: [],
      writes: false,
    });
    taskId = started.taskId;
    await waitStatus(stack, taskId, ['running'], 'task running');
    await waitFor(() => (held.consumed ? true : null), { label: 'task held' });

    // 源消息：带图片附件（视觉通道字节与 shot.png 不同）。
    const sourceAtt = await uploadImage(stack, conv.id, 'source.png', 'second');
    const source = await domain(stack).messages.append({
      conversationId: conv.id,
      senderType: 'user',
      kind: 'text',
      text: 'SOURCE_INJECT_TEXT 原图在这里',
      attachmentIds: [sourceAtt],
    });
    sourceId = source.id;

    await sendBatch(core, conv.id, ['先把截图转给任务']);
    await waitBotReply(stack, conv.id, '已转入附件。');
    await waitFor(
      async () => {
        const entries = await taskEntries(stack, taskId);
        return entries.filter((entry) => entry.phase === 'inject').length >= 1 ? true : null;
      },
      { label: 'first inject entry', timeoutMs: 20_000 },
    );
    await sendBatch(core, conv.id, ['再把原话转给任务']);
    await waitBotReply(stack, conv.id, '已转入原话。');
    await waitFor(
      async () => {
        const entries = await taskEntries(stack, taskId);
        return entries.filter((entry) => entry.phase === 'inject').length >= 2 ? true : null;
      },
      { label: 'second inject entry', timeoutMs: 20_000 },
    );

    const injectEvents = (await domain(stack).messages.taskEvents(taskId)).filter(
      (message) => (message.content as TaskEventContent).phase === 'inject',
    );
    const firstAttachments = await domain(stack).messages.attachmentsFor(injectEvents[0]!.id);
    expect(firstAttachments).toHaveLength(1);
    expect(firstAttachments[0]!.fileName).toBe('shot.png');
    const status = (await core.rpc.call('attachments.status', {
      conversationId: conv.id,
      ids: [firstAttachments[0]!.id],
    })) as { statuses: Array<{ state: string }> };
    expect(status.statuses[0]?.state).toBe('sent');
    const secondContent = injectEvents[1]!.content as TaskEventContent;
    expect(secondContent.sourceMessageIds).toEqual([sourceId]);

    // 失败注入：第一份已上传的文件被回收，不留下孤儿行。
    const beforeBad = countAttachments(stack, conv.id);
    await sendBatch(core, conv.id, ['失败注入']);
    await waitBotReply(stack, conv.id, '失败并已清理。');
    expect(
      llm.requestsFor('mock-main').some((req) => body(req).includes('附件不在可访问范围内')),
    ).toBe(true);
    expect(countAttachments(stack, conv.id)).toBe(beforeBad);

    held.release();
    await waitStatus(stack, taskId, ['completed'], 'task completed');
    expect(afterSteers.consumed).toBe(true);
    const steerRequest = llm
      .requestsFor('mock-main')
      .find(
        (req) =>
          wantsTask('TASK-INJECT-ATTACHMENTS')(req) &&
          body(req).includes('SOURCE_INJECT_TEXT') &&
          body(req).includes('参考用户原话'),
      );
    expect(steerRequest).toBeDefined();
  }, 60_000);
});

describe('send_to_task 附件：运行中 steer 带图 + 未启动任务简报回读', () => {
  it('运行中目标：attachmentIds claim 到 peer_message 条目并进视觉通道；来源越权拒绝', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const other = await makeBot(core, '小丁');
    const otherConv = await openDirect(core, other.id);
    const foreign = await domain(stack).messages.append({
      conversationId: otherConv.id,
      senderType: 'user',
      kind: 'text',
      text: '别人的消息',
    });
    const attachmentId = await uploadImage(stack, conv.id, 'peer.png', 'peer');

    const holdA = step().inTask().expect(wantsTask('TASK-PEER-A')).hold().replyText('A_DONE');
    const holdB = step().inTask().expect(wantsTask('TASK-PEER-B')).hold().replyText('B_DONE');
    const bAfterSteer = step()
      .inTask()
      .expect(wantsTask('TASK-PEER-B'))
      .expect(
        (req) =>
          body(req).includes('看这张图') &&
          body(req).includes('peer.png') &&
          body(req).includes(Buffer.from('peer').toString('base64')),
      )
      .replyText('B_STEER_DONE');
    llm.script('mock-main', [holdA, holdB, bAfterSteer]);

    const a = await host(stack).start(turnIdentity(bot.id, conv.id), {
      title: 'A',
      instruction: 'TASK-PEER-A',
      sourceMessageIds: [],
      writes: false,
    });
    const b = await host(stack).start(turnIdentity(bot.id, conv.id), {
      title: 'B',
      instruction: 'TASK-PEER-B',
      sourceMessageIds: [],
      writes: false,
    });
    await waitStatus(stack, a.taskId, ['running'], 'A running');
    await waitStatus(stack, b.taskId, ['running'], 'B running');
    await waitFor(() => (holdA.consumed && holdB.consumed ? true : null), {
      label: 'both tasks held',
    });

    // 来源归属校验：别的对话的消息拒绝。
    await expect(
      host(stack).send(taskIdentity(a.taskId, bot.id, conv.id), {
        taskId: b.taskId,
        text: '看这张图',
        sourceMessageIds: [foreign.id],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const sent = await host(stack).send(taskIdentity(a.taskId, bot.id, conv.id), {
      taskId: b.taskId,
      text: '看这张图',
      attachmentIds: [attachmentId],
    });
    expect(sent.delivery).toBe('delivered');
    const peerEntries = (await domain(stack).messages.taskEvents(b.taskId)).filter(
      (message) => (message.content as TaskEventContent).phase === 'peer_message',
    );
    expect(peerEntries).toHaveLength(1);
    const peerAttachments = await domain(stack).messages.attachmentsFor(peerEntries[0]!.id);
    expect(peerAttachments).toHaveLength(1);
    expect(peerAttachments[0]!.id).toBe(attachmentId);
    const status = (await core.rpc.call('attachments.status', {
      conversationId: conv.id,
      ids: [attachmentId],
    })) as { statuses: Array<{ state: string }> };
    expect(status.statuses[0]?.state).toBe('sent');

    holdA.release();
    holdB.release();
    await waitStatus(stack, b.taskId, ['completed'], 'B completed');
    await waitStatus(stack, a.taskId, ['completed'], 'A completed');
    expect(bAfterSteer.consumed).toBe(true);
  }, 60_000);

  it('未启动目标（并发排队）：peer_message 附件进入启动简报并进视觉通道', async () => {
    const stack = await start();
    const { core, llm } = stack;
    await core.rpc.call('settings.update', {
      providerConcurrency: { default: 4, 'custom:mock': 1 },
    });
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const attachmentId = await uploadImage(stack, conv.id, 'brief-peer.png', 'briefpeer');

    const holdA = step().inTask().expect(wantsTask('TASK-BRIEF-A')).hold().replyText('A_DONE');
    const bBrief = step()
      .inTask()
      .expect(wantsTask('TASK-BRIEF-B'))
      .expect(
        (req) =>
          body(req).includes('简报看附件') &&
          body(req).includes('brief-peer.png') &&
          body(req).includes(Buffer.from('briefpeer').toString('base64')),
      )
      .replyText('B_DONE');
    llm.script('mock-main', [holdA, bBrief]);

    const a = await host(stack).start(turnIdentity(bot.id, conv.id), {
      title: 'A',
      instruction: 'TASK-BRIEF-A',
      sourceMessageIds: [],
      writes: false,
    });
    await waitStatus(stack, a.taskId, ['running'], 'A running');
    await waitFor(() => (holdA.consumed ? true : null), { label: 'A held' });
    const b = await host(stack).start(turnIdentity(bot.id, conv.id), {
      title: 'B',
      instruction: 'TASK-BRIEF-B',
      sourceMessageIds: [],
      writes: false,
    });
    const bRun = await domain(stack).runs.getOrThrow(b.taskId);
    expect(bRun.status).toBe('queued');

    const sent = await host(stack).send(taskIdentity(a.taskId, bot.id, conv.id), {
      taskId: b.taskId,
      text: '简报看附件',
      attachmentIds: [attachmentId],
    });
    expect(['queued', 'delivered']).toContain(sent.delivery);
    const peer = (await domain(stack).messages.taskEvents(b.taskId)).find(
      (message) => (message.content as TaskEventContent).phase === 'peer_message',
    );
    expect(peer).toBeDefined();
    expect(await domain(stack).messages.attachmentsFor(peer!.id)).toHaveLength(1);

    holdA.release();
    await waitStatus(stack, a.taskId, ['completed'], 'A completed');
    await waitStatus(stack, b.taskId, ['completed'], 'B completed');
    expect(bBrief.consumed).toBe(true);
  }, 60_000);
});

describe('source_message_ids 已撤回校验', () => {
  it('start_task / inject_task / send_to_task 拒绝已撤回源消息，不读取其附件进视觉通道', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const sourceAtt = await uploadImage(stack, conv.id, 'recall.png', 'recallimage');
    const source = await domain(stack).messages.append({
      conversationId: conv.id,
      senderType: 'user',
      kind: 'text',
      text: 'RECALL_SRC_TEXT 待撤回原话',
      attachmentIds: [sourceAtt],
    });
    await domain(stack).messages.recall(source.id);

    // start_task 拒绝已撤回的源消息（不落行）。
    await expect(
      host(stack).start(turnIdentity(bot.id, conv.id), {
        title: 'R',
        instruction: 'TASK-RECALL-START',
        sourceMessageIds: [source.id],
        writes: false,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('已撤回'),
    });

    const holdA = step().inTask().expect(wantsTask('TASK-RECALL-A')).hold().replyText('A_DONE');
    const holdB = step().inTask().expect(wantsTask('TASK-RECALL-B')).hold().replyText('B_DONE');
    llm.script('mock-main', [holdA, holdB]);
    const a = await host(stack).start(turnIdentity(bot.id, conv.id), {
      title: 'A',
      instruction: 'TASK-RECALL-A',
      sourceMessageIds: [],
      writes: false,
    });
    const b = await host(stack).start(turnIdentity(bot.id, conv.id), {
      title: 'B',
      instruction: 'TASK-RECALL-B',
      sourceMessageIds: [],
      writes: false,
    });
    await waitStatus(stack, a.taskId, ['running'], 'A running');
    await waitStatus(stack, b.taskId, ['running'], 'B running');
    await waitFor(() => (holdA.consumed && holdB.consumed ? true : null), {
      label: 'both tasks held',
    });

    await expect(
      host(stack).inject(turnIdentity(bot.id, conv.id), {
        taskId: b.taskId,
        text: '参考原话',
        sourceMessageIds: [source.id],
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('已撤回'),
    });
    await expect(
      host(stack).send(taskIdentity(a.taskId, bot.id, conv.id), {
        taskId: b.taskId,
        text: 'peer 引用原话',
        sourceMessageIds: [source.id],
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('已撤回'),
    });
    // 被拒的调用不读取附件字节进视觉通道。
    expect(
      llm
        .requestsFor('mock-main')
        .every((req) => !body(req).includes(Buffer.from('recallimage').toString('base64'))),
    ).toBe(true);
    expect(
      (await domain(stack).messages.taskEvents(b.taskId)).some(
        (message) => (message.content as TaskEventContent).phase === 'inject',
      ),
    ).toBe(false);

    holdA.release();
    holdB.release();
    await waitStatus(stack, a.taskId, ['completed'], 'A completed');
    await waitStatus(stack, b.taskId, ['completed'], 'B completed');
  }, 60_000);

  it('同一源消息同时出现在 start_task 与 inject_task 的简报里时，图片按 attachment id 去重只进视觉通道一次', async () => {
    const stack = await start();
    const { core, llm } = stack;
    await core.rpc.call('settings.update', {
      providerConcurrency: { default: 8, 'custom:mock': 8 },
    });
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const sourceAtt = await uploadImage(stack, conv.id, 'dedupe.png', 'dedupeimage');
    const source = await domain(stack).messages.append({
      conversationId: conv.id,
      senderType: 'user',
      kind: 'text',
      text: 'DEDUPE_SRC_TEXT 原话',
      attachmentIds: [sourceAtt],
    });

    // 先把同一对话的 6 个并发名额占满（TaskHost 每对话上限 6），B 留在
    // TaskHost 队列里（尚未启动、尚未生成简报），此时注入的 source_message_ids
    // 会与 start_task 的 source_message_ids 在启动简报里指向同一条原消息。
    const holds: Array<ReturnType<typeof step>> = [];
    const identities = Array.from({ length: 6 }, (_, index) => ({
      runId: `run_turn_${index + 1}`,
      botId: bot.id,
      conversationId: conv.id,
      loopType: 'turn' as const,
    }));
    for (let index = 0; index < 6; index += 1) {
      holds.push(
        step()
          .inTask()
          .expect(wantsTask(`TASK-DEDUPE-Q${index + 1}`))
          .hold()
          .replyText(`Q${index + 1}_DONE`),
      );
    }
    const bStep = step().inTask().expect(wantsTask('TASK-DEDUPE-B')).replyText('B_DONE');
    llm.script('mock-main', [...holds, bStep]);

    const started: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const task = await host(stack).start(identities[index]!, {
        title: `Q${index + 1}`,
        instruction: `TASK-DEDUPE-Q${index + 1}`,
        sourceMessageIds: [],
        writes: false,
      });
      started.push(task.taskId);
      await waitStatus(stack, task.taskId, ['running'], `Q${index + 1} running`);
    }
    await waitFor(() => (holds.every((hold) => hold.consumed) ? true : null), {
      label: 'six tasks held',
      timeoutMs: 20_000,
    });

    const b = await host(stack).start(turnIdentity(bot.id, conv.id), {
      title: 'B',
      instruction: 'TASK-DEDUPE-B',
      sourceMessageIds: [source.id],
      writes: false,
    });
    const bRun = await domain(stack).runs.getOrThrow(b.taskId);
    expect(bRun.status).toBe('queued');
    const injected = await host(stack).inject(turnIdentity(bot.id, conv.id), {
      taskId: b.taskId,
      text: '再次参考原话',
      sourceMessageIds: [source.id],
    });
    expect(injected.delivery).toBe('delivered');

    for (const hold of holds) hold.release();
    await waitStatus(stack, b.taskId, ['completed'], 'B completed');
    const bReq = llm.requestsFor('mock-main').find(wantsTask('TASK-DEDUPE-B'));
    expect(bReq).toBeDefined();
    const bBody = body(bReq!);
    expect(bBody).toContain('DEDUPE_SRC_TEXT');
    expect(bBody).toContain('再次参考原话');
    expect(bBody.split(Buffer.from('dedupeimage').toString('base64')).length - 1).toBe(1);
  }, 90_000);
});

describe('send_to_task 未启动目标的简报回读（hand-driven TaskHost）', () => {
  it('queued 目标的 #brief 把 peer_message 与附件（含源消息附件）折进 injects', async () => {
    const stack = await createTestStack();
    try {
      const bot = await makeBot(stack.core, '小艾');
      const conv = await openDirect(stack.core, bot.id);
      const d = domain(stack);
      const quietLogger = { info() {}, warn() {}, error() {}, debug() {} } as never;
      const clock = { t: 1_000_000, now: () => clock.t };
      const controls = new Map<string, TaskRunControl>();
      const host = new TaskHost({
        db: stack.core.services.mainDb!,
        runs: d.runs,
        messages: d.messages,
        conversations: d.conversations,
        bots: d.bots,
        attachments: d.attachments,
        clock,
        logger: quietLogger,
        timeZone: 'UTC',
        renderOptions: async (selfBotId) => ({
          selfBotId,
          timeZone: 'UTC',
          botNames: new Map(),
        }),
        publishRunStatus: () => {},
        execute: (task, control) => {
          controls.set(task.id, control);
        },
        wake: async () => {},
        resolveCwd: async () => '/tmp',
        onSettled: async () => {},
        releaseExecution: () => {},
        limits: { perConversation: 1 },
      });

      const first = await host.start(turnIdentity(bot.id, conv.id), {
        title: 'A',
        instruction: 'A',
        sourceMessageIds: [],
        writes: false,
      });
      await waitFor(() => (controls.has(first.taskId) ? true : null), { label: 'A launched' });
      await d.runs.update(first.taskId, { status: 'running' });
      const second = await host.start(turnIdentity(bot.id, conv.id), {
        title: 'B',
        instruction: 'B',
        sourceMessageIds: [],
        writes: false,
      });
      expect(second.state).toBe('submitted');
      expect(controls.has(second.taskId)).toBe(false);

      const upload = await d.attachments.upload({
        conversationId: conv.id,
        fileName: 'peer-brief.png',
        mime: 'image/png',
        bytes: Buffer.from('briefattach'),
      });
      const sourceAtt = await d.attachments.upload({
        conversationId: conv.id,
        fileName: 'source-brief.png',
        mime: 'image/png',
        bytes: Buffer.from('sourceattach'),
      });
      const source = await d.messages.append({
        conversationId: conv.id,
        senderType: 'user',
        kind: 'text',
        text: 'BRIEF_SOURCE_TEXT 原话',
        attachmentIds: [sourceAtt.id],
      });
      const sent = await host.send(taskIdentity(first.taskId, bot.id, conv.id), {
        taskId: second.taskId,
        text: '简报看附件',
        attachmentIds: [upload.id],
        sourceMessageIds: [source.id],
      });
      expect(sent.delivery).toBe('queued');

      controls.get(first.taskId)!.finish();
      await waitFor(() => (controls.has(second.taskId) ? true : null), { label: 'B launched' });
      const brief = await controls.get(second.taskId)!.brief();
      expect(brief).not.toBeNull();
      const inject = brief!.injects.find((entry) => entry.text.includes('简报看附件'));
      expect(inject).toBeDefined();
      expect(inject!.text).toContain('BRIEF_SOURCE_TEXT 原话');
      expect(inject!.text).toContain('peer-brief.png');
      const attachmentIds = inject!.attachments.map((attachment) => attachment.id);
      expect(attachmentIds).toContain(upload.id);
      expect(attachmentIds).toContain(sourceAtt.id);
      // 直带附件的附件行已由 buildPeerMessage 写进 text，简报渲染不得再重复一遍。
      const rendered = buildTaskBriefSegment(
        brief!,
        { selfBotId: bot.id, timeZone: 'UTC', botNames: new Map() },
        '/tmp',
      );
      expect(rendered.split(upload.id).length - 1).toBe(1);
      expect(rendered.split('peer-brief.png').length - 1).toBe(1);
      expect(rendered.split(sourceAtt.id).length - 1).toBe(1);
      controls.get(second.taskId)!.finish();
    } finally {
      await stack.cleanup();
    }
  }, 30_000);
});
