import { afterEach, describe, expect, it, vi } from 'vitest';
import { settingsSchema, type ProviderInstance, type Settings } from '@kepcup/shared';
import { PiEngine } from '../../src/agent/pi-engine.js';
import type { EngineEvent, RunSpec, ToolDefinition } from '../../src/agent/types.js';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { SettingsService } from '../../src/domain/settings.js';

/**
 * 先回应再行动：模型开始写一条消息的第一个工具调用时，引擎就把它前面的说明
 * 文字作为 `assistant_preamble` 交出——不等工具参数写完、更不等工具执行。
 */

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

function secrets(): SecretsService {
  return {
    getValue: () => 'sk-test',
    hasValue: () => true,
    names: () => ['provider:one'],
    setValue: () => {},
    removeValue: () => {},
    registerRedactValue: () => {},
    redact: (text: string) => text,
    modelSessionKey: () => Buffer.alloc(32, 1),
  } as unknown as SecretsService;
}

function instance(id: string, baseUrl: string, model: string): ProviderInstance {
  return {
    id,
    vendor: null,
    name: id,
    baseUrl,
    enabled: true,
    api: 'openai-completions',
    builtinCatalog: false,
    models: [{ id: model, capabilities: ['chat'], contextWindow: 8_192, input: ['text'] }],
  };
}

function settings(): Settings {
  return settingsSchema.parse({
    modelProviders: [instance('one', 'https://one.example/v1', 'alpha')],
    defaultMainModel: 'one/alpha',
  });
}

function sseLine(delta: object, finish: string | null): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'alpha',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

/** SSE 流：先发 `head`，等 `gate` 放行后再发 `tail` 与结束块。 */
function gatedSse(head: object[], tail: object[], finish: string, gate: Promise<void>): Response {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (c) => {
      controller = c;
    },
  });
  void (async () => {
    for (const delta of head) controller.enqueue(encoder.encode(sseLine(delta, null)));
    await gate;
    for (const delta of tail) controller.enqueue(encoder.encode(sseLine(delta, null)));
    controller.enqueue(encoder.encode(sseLine({}, finish)));
    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
    controller.close();
  })();
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function sse(deltas: object[], finish: string): Response {
  return gatedSse(deltas, [], finish, Promise.resolve());
}

function toolCallDelta(index: number, id: string, name: string, args: string): object {
  return { tool_calls: [{ index, id, type: 'function', function: { name, arguments: args } }] };
}

function stubFetch(answer: (call: number) => Response): void {
  let calls = 0;
  vi.stubGlobal('fetch', async () => {
    calls += 1;
    return answer(calls);
  });
}

const readDoc: ToolDefinition = {
  name: 'read_doc',
  description: 'read a document',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: [],
  },
  execute: async () => ({ ok: true, content: '文档内容' }),
};

function turnSpec(tools: ToolDefinition[]): RunSpec {
  return {
    identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'turn' },
    model: 'one/alpha',
    buildSystemPrompt: async () => 'S',
    messages: [{ role: 'user', content: 'hi', timestamp: 0 }],
    tools,
    limits: { maxTurns: 8 },
  };
}

function engine(): PiEngine {
  return new PiEngine({
    settings: { get: () => settings() } as unknown as SettingsService,
    secrets: secrets(),
    logger: LOGGER,
  });
}

const typesOf = (events: EngineEvent[]): string[] => events.map((event) => event.type);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PiEngine assistant_preamble', () => {
  it('交出工具调用前的说明文字时，工具参数还没写完', async () => {
    let releasedBy: 'preamble' | 'timeout' | null = null;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fallback = setTimeout(() => {
      releasedBy ??= 'timeout';
      release();
    }, 3_000);
    stubFetch((call) =>
      call === 1
        ? gatedSse(
            [
              { role: 'assistant', content: '这个要先看一下' },
              { content: '相关文档，请稍等。' },
              toolCallDelta(0, 'call_1', 'read_doc', '{"pa'),
            ],
            [{ tool_calls: [{ index: 0, function: { arguments: 'th":"a.md"}' } }] }],
            'tool_calls',
            gate,
          )
        : sse([{ role: 'assistant', content: '看完了：答案是 42。' }], 'stop'),
    );

    const handle = engine().startRun(turnSpec([readDoc]));
    const events: EngineEvent[] = [];
    handle.onEvent((event) => {
      events.push(event);
      if (event.type === 'assistant_preamble') {
        releasedBy ??= 'preamble';
        release();
      }
    });
    const outcome = await handle.done;
    clearTimeout(fallback);

    expect(outcome.status).toBe('completed');
    expect(releasedBy).toBe('preamble');
    const preambles = events.filter((event) => event.type === 'assistant_preamble');
    expect(preambles.map((event) => event.payload)).toEqual([{ text: '这个要先看一下相关文档，请稍等。' }]);
    const order = typesOf(events);
    expect(order.indexOf('assistant_preamble')).toBeLessThan(order.indexOf('assistant'));
    expect(order.indexOf('assistant_preamble')).toBeLessThan(order.indexOf('tool_call'));
    // 消息结束时的 assistant 事件照旧带完整文本（去重由订阅方负责）。
    const firstAssistant = events.find((event) => event.type === 'assistant');
    expect(firstAssistant?.payload).toMatchObject({
      text: '这个要先看一下相关文档，请稍等。',
      stopReason: 'toolUse',
    });
  }, 30_000);

  it('每条消息至多一次；没有说明文字的工具调用与最终回复都不发', async () => {
    stubFetch((call) => {
      if (call === 1) {
        return sse(
          [
            { role: 'assistant', content: '我先看两份文档。' },
            toolCallDelta(0, 'call_a', 'read_doc', '{"path":"a.md"}'),
            toolCallDelta(1, 'call_b', 'read_doc', '{"path":"b.md"}'),
          ],
          'tool_calls',
        );
      }
      if (call === 2) {
        return sse(
          [{ role: 'assistant', ...toolCallDelta(0, 'call_c', 'read_doc', '{"path":"c.md"}') }],
          'tool_calls',
        );
      }
      if (call === 3) {
        return sse(
          [
            { role: 'assistant', content: '还差一份，换个目录找。' },
            toolCallDelta(0, 'call_d', 'read_doc', '{"path":"d.md"}'),
          ],
          'tool_calls',
        );
      }
      return sse([{ role: 'assistant', content: '都看完了。' }], 'stop');
    });

    const handle = engine().startRun(turnSpec([readDoc]));
    const events: EngineEvent[] = [];
    handle.onEvent((event) => events.push(event));
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(
      events.filter((event) => event.type === 'assistant_preamble').map((event) => event.payload),
    ).toEqual([{ text: '我先看两份文档。' }, { text: '还差一份，换个目录找。' }]);
  }, 30_000);

  it('D147 P2: suppressTurnPreamble=true 时对话轮不发 assistant_preamble，任务仍保留', async () => {
    stubFetch((call) => {
      if (call === 1 || call === 3) {
        return sse(
          [
            { role: 'assistant', content: '工具旁文字不外发。' },
            toolCallDelta(0, 'call_1', 'read_doc', '{"path":"a.md"}'),
          ],
          'tool_calls',
        );
      }
      return sse([{ role: 'assistant', content: '最终答复' }], 'stop');
    });

    const suppressedTurn = engine().startRun({
      ...turnSpec([readDoc]),
      suppressTurnPreamble: true,
    });
    const turnEvents: EngineEvent[] = [];
    suppressedTurn.onEvent((event) => turnEvents.push(event));
    const turnOutcome = await suppressedTurn.done;
    expect(turnOutcome.status).toBe('completed');
    expect(turnOutcome.finalText).toBe('最终答复');
    expect(turnEvents.filter((event) => event.type === 'assistant_preamble')).toEqual([]);

    const taskSpec = turnSpec([readDoc]);
    taskSpec.identity = { ...taskSpec.identity, loopType: 'task' };
    taskSpec.suppressTurnPreamble = true;
    const taskHandle = engine().startRun(taskSpec);
    const taskEvents: EngineEvent[] = [];
    taskHandle.onEvent((event) => taskEvents.push(event));
    const taskOutcome = await taskHandle.done;
    expect(taskOutcome.status).toBe('completed');
    expect(
      taskEvents.filter((event) => event.type === 'assistant_preamble').map((e) => e.payload),
    ).toEqual([{ text: '工具旁文字不外发。' }]);
  }, 30_000);
});
