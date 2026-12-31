import { describe, expect, it, vi } from 'vitest';
import type { Message } from '@kepcup/shared';
import {
  buildConversationContext,
  renderMessageLine,
  type ConversationTrimInfo,
  type RenderMessageOptions,
} from '../../src/agent/context/conversation.js';
import {
  TASK_PIN_LINE_MAX_TOKENS,
  TASK_PIN_MAX_AGE_MS,
  TASK_PIN_MAX_ROUNDS,
} from '../../src/agent/context/task-pin.js';
import { estimateTokens } from '../../src/agent/tokens.js';

const TIME_ZONE = 'Asia/Shanghai';

function makeMessage(overrides: Partial<Message> & { id: string; seq: number }): Message {
  return {
    conversationId: 'conv_1',
    senderType: 'user',
    senderBotId: null,
    kind: 'text',
    content: { text: 'hello' },
    replyTo: null,
    mentions: [],
    batchId: null,
    runId: null,
    status: 'normal',
    editedAt: null,
    createdAt: 1_759_136_400_000,
    attachments: [],
    ...overrides,
  };
}

const renderOptions: RenderMessageOptions = {
  selfBotId: 'bot_self',
  timeZone: TIME_ZONE,
  botNames: new Map([
    ['bot_self', '我自己'],
    ['bot_other', '别人'],
  ]),
};

describe('buildConversationContext full tail (D151 P2)', () => {
  it('renders all 40 messages without the legacy 30-message window', () => {
    const recent = Array.from({ length: 40 }, (_, i) =>
      makeMessage({ id: `msg_${i}`, seq: i + 1, content: { text: `消息内容 ${i}` } }),
    );
    const onTrim = vi.fn<(info: ConversationTrimInfo) => void>();
    const context = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      onTrim,
    });
    for (let i = 0; i < 40; i += 1) expect(context).toContain(`msg_${i} `);
    expect(context).toContain('msg_39');
    // 没有预算 / 未超预算：不回调。
    expect(onTrim).not.toHaveBeenCalled();
  });

  it('renders full and legacy tails byte-identically for a short window', () => {
    const recent = [
      makeMessage({ id: 'msg_1', seq: 1, content: { text: '第一条' } }),
      makeMessage({
        id: 'msg_2',
        seq: 2,
        senderType: 'bot',
        senderBotId: 'bot_other',
        content: { text: '别的 bot 的话' },
      }),
      makeMessage({
        id: 'msg_3',
        seq: 3,
        status: 'edited',
        content: { text: '改过的' },
        attachments: [
          {
            id: 'att_1',
            conversationId: 'conv_1',
            messageId: 'msg_3',
            fileName: 'error.log',
            mime: 'text/plain',
            size: 12_288,
            sha256: 'x',
            relPath: 'att_1_error.log',
            createdAt: 0,
          },
        ],
      }),
    ];
    const full = buildConversationContext({ summary: null, recent, options: renderOptions });
    const legacy = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      tail: 'legacy',
    });
    // 行序（oldest-first）、id / 时间 / 发送者、untrusted、附件、编辑标注都同源。
    expect(full).toBe(legacy);
    expect(full).toContain('msg_1');
    expect(full).toContain('<untrusted>别的 bot 的话</untrusted>');
    expect(full).toContain('（已编辑）');
    expect(full).toContain('att_1 error.log [text/plain] 12KB');
  });

  it('omits task_event bodies first when over the local token budget', () => {
    const body = 'x'.repeat(4000);
    const recent = [
      makeMessage({ id: 'msg_1', seq: 1, content: { text: 'hi' } }),
      makeMessage({
        id: 'msg_2',
        seq: 2,
        senderType: 'bot',
        senderBotId: 'bot_self',
        kind: 'task_event',
        content: { taskId: 'task_1', phase: 'result', text: body },
      }),
      makeMessage({
        id: 'msg_3',
        seq: 3,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'ok' },
      }),
    ];
    const onTrim = vi.fn<(info: ConversationTrimInfo) => void>();
    const context = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      maxTokens: 100,
      onTrim,
    });

    // 行与来源仍在，正文被替换成反查提示。
    expect(context).toContain('msg_2');
    expect(context).toContain('任务 task_1→你（结果）');
    expect(context).toContain('（正文已省略，可用 get_messages_around 反查）');
    expect(context).not.toContain('xxxxxxxxxx');
    // 行头与反查提示之外的其它行原样保留。
    expect(context).toContain('msg_1');
    expect(context).toContain('msg_3');

    expect(onTrim).toHaveBeenCalledTimes(1);
    const info = onTrim.mock.calls[0]?.[0];
    expect(info).toEqual({
      droppedTaskEventBodies: 1,
      droppedRoundMessages: 0,
      estimatedTokens: expect.any(Number),
      budget: 100,
    });
    expect(info?.estimatedTokens).toBeLessThanOrEqual(100);
  });

  it('drops oldest whole rounds and keeps the newest round', () => {
    const recent = [
      makeMessage({ id: 'msg_1', seq: 1, content: { text: 'r1' } }),
      makeMessage({
        id: 'msg_2',
        seq: 2,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'a'.repeat(400) },
      }),
      makeMessage({ id: 'msg_3', seq: 3, content: { text: 'r2' } }),
      makeMessage({
        id: 'msg_4',
        seq: 4,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'b'.repeat(400) },
      }),
      makeMessage({ id: 'msg_5', seq: 5, content: { text: 'r3' } }),
      makeMessage({
        id: 'msg_6',
        seq: 6,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'c'.repeat(400) },
      }),
    ];
    const onTrim = vi.fn<(info: ConversationTrimInfo) => void>();
    const context = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      maxTokens: 180,
      onTrim,
    });

    // 最老两整轮整段丢弃，不切半轮；最新一轮完整保留。
    expect(context).not.toContain('msg_1 ');
    expect(context).not.toContain('msg_2');
    expect(context).not.toContain('msg_3');
    expect(context).not.toContain('msg_4');
    expect(context).toContain('msg_5');
    expect(context).toContain('msg_6');

    expect(onTrim).toHaveBeenCalledTimes(1);
    const info = onTrim.mock.calls[0]?.[0];
    expect(info?.droppedTaskEventBodies).toBe(0);
    expect(info?.droppedRoundMessages).toBe(4);
    expect(info?.estimatedTokens).toBeLessThanOrEqual(180);
    expect(info?.budget).toBe(180);
  });

  it('treats consecutive user messages as one round (never drops half a round)', () => {
    // 两条连续的 user 消息（中间没有 Bot 回复）按轮口径属于同一轮——旧实现
    // 每条 user 都开新组，会把第一条当「更老的一轮」丢掉。
    const recent = [
      makeMessage({ id: 'msg_1', seq: 1, content: { text: '先做 A，' + 'a'.repeat(400) } }),
      makeMessage({ id: 'msg_2', seq: 2, content: { text: '再做 B，' + 'b'.repeat(400) } }),
      makeMessage({
        id: 'msg_3',
        seq: 3,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'c'.repeat(400) },
      }),
    ];
    const onTrim = vi.fn<(info: ConversationTrimInfo) => void>();
    const context = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      maxTokens: 100,
      onTrim,
    });

    // 只剩一轮仍超预算：整轮保留，不丢其中的 user 消息。
    expect(context).toContain('msg_1');
    expect(context).toContain('msg_2');
    expect(context).toContain('msg_3');
    expect(onTrim).toHaveBeenCalledTimes(1);
    expect(onTrim.mock.calls[0]?.[0]).toMatchObject({
      droppedTaskEventBodies: 0,
      droppedRoundMessages: 0,
      budget: 100,
    });
  });

  it('reports both trim phases without double-counting a task_event row', () => {
    // 第 1 轮：user + 大 task_event（正文先被丢）；第 2 轮：user + bot。
    // 只丢正文仍超 → 整轮丢掉第 1 轮；被丢的 task_event 只算「整轮丢弃」，
    // 不再同时算「正文省略」。
    const recent = [
      makeMessage({ id: 'msg_1', seq: 1, content: { text: 'r1' } }),
      makeMessage({
        id: 'msg_2',
        seq: 2,
        senderType: 'bot',
        senderBotId: 'bot_self',
        kind: 'task_event',
        content: { taskId: 'task_1', phase: 'result', text: 'x'.repeat(2000) },
      }),
      makeMessage({ id: 'msg_3', seq: 3, content: { text: 'r2' } }),
      makeMessage({
        id: 'msg_4',
        seq: 4,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'done' },
      }),
    ];
    const onTrim = vi.fn<(info: ConversationTrimInfo) => void>();
    const context = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      maxTokens: 40,
      onTrim,
    });

    expect(context).not.toContain('msg_1');
    expect(context).not.toContain('msg_2');
    expect(context).toContain('msg_3');
    expect(context).toContain('msg_4');
    expect(onTrim).toHaveBeenCalledTimes(1);
    expect(onTrim.mock.calls[0]?.[0]).toMatchObject({
      droppedTaskEventBodies: 0,
      droppedRoundMessages: 2,
      budget: 40,
    });
  });

  it('keeps the newest round and reports once when a single round exceeds the budget', () => {
    const recent = [
      makeMessage({ id: 'msg_1', seq: 1, content: { text: 'r1' } }),
      makeMessage({
        id: 'msg_2',
        seq: 2,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'z'.repeat(800) },
      }),
    ];
    const onTrim = vi.fn<(info: ConversationTrimInfo) => void>();
    const context = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      maxTokens: 10,
      onTrim,
    });

    expect(context).toContain('msg_1');
    expect(context).toContain('msg_2');
    expect(onTrim).toHaveBeenCalledTimes(1);
    const info = onTrim.mock.calls[0]?.[0];
    expect(info?.droppedRoundMessages).toBe(0);
    expect(info?.estimatedTokens).toBeGreaterThan(10);
    expect(info?.budget).toBe(10);
  });
});

describe('summary meta lines (D151 P2)', () => {
  it('renders a byte-stable covered-range line with ids and the lookup hint', () => {
    const input = {
      summary: '早前聊过发布计划',
      summaryRange: { startMessageId: 'msg_a', endMessageId: 'msg_b' },
      recent: [makeMessage({ id: 'msg_1', seq: 1, content: { text: '继续' } })],
      options: renderOptions,
    };
    const first = buildConversationContext(input);
    const second = buildConversationContext(input);
    expect(second).toBe(first);

    const start = first.indexOf('<summary>');
    const end = first.indexOf('</summary>') + '</summary>'.length;
    const summaryBlock = first.slice(start, end);
    expect(summaryBlock).toContain(
      '（以上摘要本次新增覆盖 msg_a..msg_b；更早的细节可用 search_messages / get_messages_around 按 id 查原文）',
    );
    // 稳定行不含计数 / 时间：id 之外没有数字。
    expect(summaryBlock.replace(/msg_[ab]/g, '')).not.toMatch(/\d/);
  });

  it('renders the mirror-summary line when there is no range, keeping the full tail', () => {
    const recent = Array.from({ length: 40 }, (_, i) =>
      makeMessage({ id: `msg_${i}`, seq: i + 1, content: { text: `消息内容 ${i}` } }),
    );
    const context = buildConversationContext({
      summary: '过渡期镜像摘要',
      recent,
      options: renderOptions,
    });
    expect(context).toContain('过渡期镜像摘要');
    expect(context).toContain(
      '（以上是此前对话的摘要；更早的细节可用 search_messages / get_messages_around 反查）',
    );
    // full 尾：40 条全部渲染。
    expect(context).toContain('msg_0 ');
    expect(context).toContain('msg_39');
  });
});

describe('legacy tail (D151 P2)', () => {
  it('renders the legacy <summary> block byte-identically (no D151 meta line)', () => {
    const recent = [makeMessage({ id: 'msg_1', seq: 1, content: { text: '继续' } })];
    const context = buildConversationContext({
      summary: '旧摘要',
      recent,
      options: renderOptions,
      // legacy 回滚必须连 summary 文案一起回到旧格式。
      summaryRange: { startMessageId: 'msg_a', endMessageId: 'msg_b' },
      tail: 'legacy',
    });
    const newest = renderMessageLine(recent[0] as Message, renderOptions, 'context');
    expect(context).toBe(
      [
        '<conversation_context>',
        '<summary>',
        '旧摘要',
        '</summary>',
        '<recent_messages>',
        newest,
        '</recent_messages>',
        '</conversation_context>',
      ].join('\n'),
    );
    expect(context).not.toContain('本次新增覆盖');
    expect(context).not.toContain('此前对话的摘要');
  });

  it('keeps the original 4000-token budget when tail is legacy', () => {
    // 每条约 1500 token（6000 个非 CJK 字符 / 4）：从最新往回取两条后，
    // 第三条会越过 4000 token，整行丢弃。
    const recent = Array.from({ length: 3 }, (_, i) =>
      makeMessage({ id: `msg_${i}`, seq: i + 1, content: { text: 'x'.repeat(6000) } }),
    );
    const context = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      tail: 'legacy',
    });
    expect(context).not.toContain('msg_0 ');
    expect(context).toContain('msg_1 ');
    expect(context).toContain('msg_2 ');
  });

  it('keeps the original 30-message window when tail is legacy', () => {
    const recent = Array.from({ length: 40 }, (_, i) =>
      makeMessage({ id: `msg_${i}`, seq: i + 1, content: { text: `消息内容 ${i}` } }),
    );
    const context = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      tail: 'legacy',
    });
    expect(context).not.toContain('msg_9 ');
    expect(context).toContain('msg_10');
    expect(context).toContain('msg_39');
    // 同一条最新的消息行与 renderMessageLine 输出逐字节一致。
    const newest = renderMessageLine(recent[39] as Message, renderOptions, 'context');
    expect(newest).not.toBeNull();
    expect(context).toContain(newest as string);
  });
});

describe('pinned root messages of unfinished task chains (P0-B)', () => {
  it('never trims past a pinned round (drops only rounds older than it)', () => {
    const recent = [
      makeMessage({ id: 'msg_1', seq: 1, content: { text: 'r1 ' + 'a'.repeat(300) } }),
      makeMessage({
        id: 'msg_2',
        seq: 2,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'x'.repeat(300) },
      }),
      makeMessage({ id: 'msg_3', seq: 3, content: { text: 'r2 ' + 'b'.repeat(300) } }),
      makeMessage({
        id: 'msg_4',
        seq: 4,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'y'.repeat(300) },
      }),
      makeMessage({ id: 'msg_5', seq: 5, content: { text: 'r3 ' + 'c'.repeat(300) } }),
      makeMessage({
        id: 'msg_6',
        seq: 6,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'z'.repeat(300) },
      }),
    ];
    const onTrim = vi.fn<(info: ConversationTrimInfo) => void>();
    const context = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      maxTokens: 250,
      pinnedMessageIds: ['msg_3'],
      onTrim,
    });
    expect(context).not.toContain('msg_1 ');
    expect(context).not.toContain('msg_2');
    expect(context).toContain('msg_3');
    expect(context).toContain('msg_4');
    expect(context).toContain('msg_5');
    expect(context).toContain('msg_6');
    expect(onTrim).toHaveBeenCalledTimes(1);
    expect(onTrim.mock.calls[0]?.[0].droppedRoundMessages).toBe(2);
  });

  it('keeps all rounds when the oldest round contains the pinned root message', () => {
    const recent = [
      makeMessage({ id: 'msg_1', seq: 1, content: { text: 'r1 ' + 'a'.repeat(300) } }),
      makeMessage({
        id: 'msg_2',
        seq: 2,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'x'.repeat(300) },
      }),
      makeMessage({ id: 'msg_3', seq: 3, content: { text: 'r2 ' + 'b'.repeat(300) } }),
      makeMessage({
        id: 'msg_4',
        seq: 4,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'y'.repeat(300) },
      }),
    ];
    const context = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      maxTokens: 100,
      pinnedMessageIds: ['msg_1'],
    });
    expect(context).toContain('msg_1');
    expect(context).toContain('msg_2');
    expect(context).toContain('msg_3');
    expect(context).toContain('msg_4');
  });

  it('审查 I-1：钉住超过 TASK_PIN_MAX_AGE_MS 后释放，超长会话照常裁剪', () => {
    const createdAt = 1_759_136_400_000;
    const round = (base: number, tag: string) => [
      makeMessage({
        id: `msg_${base}`,
        seq: base,
        createdAt,
        content: { text: `${tag} ` + 'a'.repeat(300) },
      }),
      makeMessage({
        id: `msg_${base + 1}`,
        seq: base + 1,
        createdAt,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'x'.repeat(300) },
      }),
    ];
    const recent = [...round(1, 'r1'), ...round(3, 'r2'), ...round(5, 'r3')];
    const fresh = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      maxTokens: 250,
      pinnedMessageIds: ['msg_1'],
      now: createdAt + TASK_PIN_MAX_AGE_MS - 1,
    });
    expect(fresh).toContain('r1 ');
    const expired = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      maxTokens: 250,
      pinnedMessageIds: ['msg_1'],
      now: createdAt + TASK_PIN_MAX_AGE_MS,
    });
    expect(expired).not.toContain('msg_1 ');
    expect(expired).not.toContain('r1 ');
    expect(expired).toContain('msg_6');
  });

  it('审查 I-1：钉住轮之后超过 TASK_PIN_MAX_ROUNDS 轮后释放', () => {
    const makeRounds = (count: number): Message[] => {
      const list: Message[] = [];
      for (let i = 0; i < count; i += 1) {
        list.push(
          makeMessage({
            id: `msg_${i * 2 + 1}`,
            seq: i * 2 + 1,
            content: { text: `r${i} ` + 'a'.repeat(300) },
          }),
          makeMessage({
            id: `msg_${i * 2 + 2}`,
            seq: i * 2 + 2,
            senderType: 'bot',
            senderBotId: 'bot_self',
            content: { text: 'x'.repeat(300) },
          }),
        );
      }
      return list;
    };
    // 其后恰好 20 轮：仍在钉住期内，最早轮保留。
    const boundary = makeRounds(TASK_PIN_MAX_ROUNDS + 1);
    const kept = buildConversationContext({
      summary: null,
      recent: boundary,
      options: renderOptions,
      maxTokens: 200,
      pinnedMessageIds: ['msg_1'],
    });
    expect(kept).toContain('msg_1 ');
    // 其后 21 轮：释放，最老轮被丢掉。
    const released = makeRounds(TASK_PIN_MAX_ROUNDS + 2);
    const trimmed = buildConversationContext({
      summary: null,
      recent: released,
      options: renderOptions,
      maxTokens: 200,
      pinnedMessageIds: ['msg_1'],
    });
    expect(trimmed).not.toContain('msg_1 ');
    expect(trimmed).toContain(released[released.length - 1]!.id);
  });

  it('审查 I-4：被钉住的超长消息行按 TASK_PIN_LINE_MAX_TOKENS 裁剪（保留行头 id）', () => {
    const recent = [
      makeMessage({
        id: 'msg_1',
        seq: 1,
        content: { text: '长文 ' + 'a'.repeat(6000) },
      }),
      makeMessage({
        id: 'msg_2',
        seq: 2,
        senderType: 'bot',
        senderBotId: 'bot_self',
        content: { text: 'ok' },
      }),
    ];
    const onTrim = vi.fn<(info: ConversationTrimInfo) => void>();
    const context = buildConversationContext({
      summary: null,
      recent,
      options: renderOptions,
      maxTokens: 1000,
      pinnedMessageIds: ['msg_1'],
      onTrim,
    });
    expect(context).toContain('msg_1');
    expect(context).toContain('…');
    expect(context).not.toContain('a'.repeat(6000));
    expect(onTrim).toHaveBeenCalledTimes(1);
    expect(onTrim.mock.calls[0]?.[0].estimatedTokens).toBeLessThanOrEqual(1000);
    const line = renderMessageLine(recent[0]!, renderOptions, 'context') ?? '';
    expect(estimateTokens(line)).toBeGreaterThan(TASK_PIN_LINE_MAX_TOKENS);
  });
});
