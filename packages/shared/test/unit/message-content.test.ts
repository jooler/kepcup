import { describe, expect, it } from 'vitest';
import {
  loopTypeSchema,
  messageContentSchema,
  messageKindSchema,
  messageSchema,
  messagesSendInputSchema,
  runSchema,
  taskEventContentSchema,
  textContentSchema,
  triggerReasonSchema,
} from '../../src/index.js';

/**
 * messageContentSchema 是无判别字段的 union，按顺序取第一个匹配分支（z.object
 * 默认剥离未知键）。D75 新增 task_event 后，三类内容必须各归其类、不串型。
 */
describe('messageContentSchema（D75 task_event 不串型）', () => {
  it('task_event 内容保留 taskId / phase 等字段，不被 text 分支吞掉', () => {
    const content = {
      taskId: 'run_t1',
      phase: 'failure',
      text: '最后几步摘要',
      status: 'interrupted',
      error: 'boom',
      sourceMessageIds: ['msg_1'],
    };
    expect(messageContentSchema.parse(content)).toEqual(content);
    expect(taskEventContentSchema.safeParse(content).success).toBe(true);
  });

  it("text（含 origin:'task' 进度）仍走 text 分支，且不匹配 task_event", () => {
    const progress = { text: '先跑一遍测试', origin: 'task', taskId: 'run_t1' };
    expect(messageContentSchema.parse(progress)).toEqual(progress);
    expect(taskEventContentSchema.safeParse(progress).success).toBe(false);
    const delegated = {
      text: 'hi',
      origin: 'delegation',
      delegationId: 'dlg_1',
      delegatedBy: 'bot_a',
    };
    expect(messageContentSchema.parse(delegated)).toEqual(delegated);
    const supplement = { ...delegated, delegationUpdate: true };
    expect(messageContentSchema.parse(supplement)).toEqual(supplement);
    expect(messageContentSchema.parse({ text: 'plain' })).toEqual({ text: 'plain' });
  });

  it("工作台派发（origin:'workbench'）走 text 分支并保留 todoId / todoRunId", () => {
    const dispatch = {
      text: '【工作台】整理竞品报告',
      origin: 'workbench',
      todoId: 'todo_1',
      todoRunId: 'tdr_1',
    };
    expect(messageContentSchema.parse(dispatch)).toEqual(dispatch);
    expect(taskEventContentSchema.safeParse(dispatch).success).toBe(false);
    expect(textContentSchema.safeParse({ text: 'x', origin: 'bogus' }).success).toBe(false);
  });

  it('工作台事项更新（todoUpdate:true）走 text 分支，与派发共用 origin / todoId / todoRunId，向后兼容（缺省即派发）', () => {
    const update = {
      text: '【工作台】事项更新：整理竞品报告\n\n只看国内\n\n（由用户修改；…）',
      origin: 'workbench',
      todoId: 'todo_1',
      todoRunId: 'tdr_1',
      todoUpdate: true,
      viaButler: true,
      butlerDrafted: true,
    };
    expect(messageContentSchema.parse(update)).toEqual(update);
    expect(textContentSchema.safeParse({ ...update, todoUpdate: 'yes' }).success).toBe(false);
    const dispatch = {
      text: '【工作台】x',
      origin: 'workbench',
      todoId: 'todo_1',
      todoRunId: 'tdr_1',
    };
    expect(messageContentSchema.parse(dispatch)).toEqual(dispatch);
  });

  it('system_event 与 card 不受影响', () => {
    const event = { event: 'run_interrupted', text: '执行被中断', internal: true };
    expect(messageContentSchema.parse(event)).toEqual(event);
    const card = { cardType: 'environment', approvalId: 'apr_1' };
    expect(messageContentSchema.parse(card)).toEqual(card);
  });

  it("语音消息（origin:'voice'，53 号修订 v2 V2-1）走 text 分支且保留 origin", () => {
    const voice = { text: '帮我看下明天的安排', origin: 'voice' };
    expect(messageContentSchema.parse(voice)).toEqual(voice);
    expect(textContentSchema.safeParse(voice).success).toBe(true);
    expect(taskEventContentSchema.safeParse(voice).success).toBe(false);
  });

  it('非法 phase 不会被当成 task_event', () => {
    const parsed = messageContentSchema.parse({ taskId: 'run_t1', phase: 'nope', text: 'x' });
    // Falls through to the text branch (phase stripped) — never a task_event.
    expect(parsed).toEqual({ text: 'x', taskId: 'run_t1' });
    expect(parsed).not.toHaveProperty('phase');
  });
});

describe('messages.send 输入（53 号修订 v2 V2-1 voiceMode）', () => {
  it('voiceMode: true 可选透传；缺省与显式 false 都合法', () => {
    const base = { conversationId: 'conv_1', text: '你好' };
    expect(messagesSendInputSchema.parse(base)).toEqual(base);
    expect(messagesSendInputSchema.parse({ ...base, voiceMode: true })).toEqual({
      ...base,
      voiceMode: true,
    });
    expect(messagesSendInputSchema.parse({ ...base, voiceMode: false })).toEqual({
      ...base,
      voiceMode: false,
    });
  });

  it('voiceMode 非布尔被拒绝', () => {
    expect(
      messagesSendInputSchema.safeParse({ conversationId: 'conv_1', text: 'x', voiceMode: 'yes' })
        .success,
    ).toBe(false);
  });
});

describe('D75 shared 枚举与默认值', () => {
  it('新枚举值', () => {
    expect(messageKindSchema.options).toContain('task_event');
    expect(loopTypeSchema.options).toEqual(expect.arrayContaining(['turn', 'task']));
    // W2 renamed 'response' to 'turn' (no alias, design 30 §10.2).
    expect(loopTypeSchema.options).not.toContain('response');
    expect(triggerReasonSchema.options).toContain('task');
  });

  it('messageSchema / runSchema 新字段对旧载荷取默认值', () => {
    const message = messageSchema.parse({
      id: 'msg_1',
      conversationId: 'conv_a',
      seq: 1,
      senderType: 'user',
      senderBotId: null,
      kind: 'text',
      content: { text: 'hi' },
      replyTo: null,
      batchId: null,
      runId: null,
      status: 'normal',
      editedAt: null,
      createdAt: 1,
    });
    expect(message.ownerBotId).toBeNull();
    expect(message.taskId).toBeNull();
    const run = runSchema.parse({
      id: 'run_1',
      botId: null,
      conversationId: null,
      loopType: 'turn',
      status: 'queued',
      triggerReason: null,
      triggerMessageIds: [],
      provider: null,
      model: null,
      outputMessageIds: [],
      summary: null,
      continuedFromRunIds: [],
      error: null,
      episodeId: null,
      episodeHop: null,
      parentRunId: null,
      createdAt: 1,
      startedAt: null,
      endedAt: null,
    });
    expect(run).toMatchObject({
      taskTitle: null,
      taskWrites: null,
      taskCwd: null,
      originRunId: null,
      resultConsumedAt: null,
      awaitingInput: false,
      // D153: an old run payload without the flag is a foreground run.
      background: false,
    });
  });
});
