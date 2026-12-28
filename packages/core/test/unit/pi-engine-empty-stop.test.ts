import { afterEach, describe, expect, it, vi } from 'vitest';
import { settingsSchema, type Settings } from '@kepcup/shared';
import { PiEngine } from '../../src/agent/pi-engine.js';
import type { RunSpec, ToolDefinition } from '../../src/agent/types.js';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { SettingsService } from '../../src/domain/settings.js';

/**
 * 任务零输出空完成：模型以正常 stop 结束但最后一条 assistant 没有正文也没有
 * 工具调用（如只输出 thinking 后停止）时，不得静默结算成 completed + 空结果。
 * 任务侧改为 failed（AGENT_FAILED，带 stopReason）；skip_reply 静默终止与
 * 对话轮的空文本语义保持不变。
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

function settings(): Settings {
  return settingsSchema.parse({
    modelProviders: [
      {
        id: 'one',
        vendor: null,
        name: 'one',
        baseUrl: 'https://one.example/v1',
        enabled: true,
        api: 'openai-completions',
        builtinCatalog: false,
        models: [{ id: 'alpha', capabilities: ['chat'], contextWindow: 8_192 }],
      },
    ],
    defaultMainModel: 'one/alpha',
  });
}

function sseChunks(model: string, deltas: object[], finish: string): Response {
  const chunk = (delta: object, reason: string | null): string =>
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: reason }],
    });
  const body = [
    ...deltas.map((delta) => `data: ${chunk(delta, null)}`),
    `data: ${chunk({}, finish)}`,
    'data: [DONE]',
    '',
  ].join('\n\n');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const sseText = (text: string): Response =>
  sseChunks('alpha', [{ role: 'assistant', content: text }], 'stop');

/** 只有 thinking、没有 text / tool_call 的 assistant，stopReason=stop。 */
const sseThinkingOnly = (): Response =>
  sseChunks('alpha', [{ role: 'assistant', reasoning_content: '先想一下，稍后写文件。' }], 'stop');

const sseToolCall = (name: string, args: object): Response =>
  sseChunks(
    'alpha',
    [
      {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
    ],
    'tool_calls',
  );

function engine(): PiEngine {
  return new PiEngine({
    settings: { get: () => settings() } as unknown as SettingsService,
    secrets: secrets(),
    logger: LOGGER,
  });
}

function spec(
  tools: ToolDefinition[],
  loopType: RunSpec['identity']['loopType'] = 'task',
): RunSpec {
  return {
    identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType },
    model: 'one/alpha',
    buildSystemPrompt: async () => 'SYS',
    messages: [{ role: 'user', content: 'TASK', timestamp: 0 }],
    tools,
    limits: { maxTurns: 8 },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PiEngine task empty completion', () => {
  it('fails a task whose final assistant stops with thinking only (no text, no tool call)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseThinkingOnly()),
    );
    const outcome = await engine().startRun(spec([])).done;
    expect(outcome.status).toBe('failed');
    expect(outcome.finalText).toBe('');
    expect(outcome.error?.code).toBe('AGENT_FAILED');
    expect(outcome.error?.message).toContain('stopReason=stop');
    expect(outcome.error?.message).toContain('未给出任何结果');
  });

  it('keeps a task that ends after tool calls with empty final text completed', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseToolCall('write', { path: 'notes/a.md' }))
        .mockResolvedValueOnce(sseThinkingOnly()),
    );
    const writeTool: ToolDefinition = {
      name: 'write',
      description: 'write',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ ok: true, content: 'written' }),
    };
    const outcome = await engine().startRun(spec([writeTool])).done;
    expect(outcome.status).toBe('completed');
    expect(outcome.finalText).toBe('');
    expect(outcome.skipReply).toBe(false);
    expect(outcome.error).toBeUndefined();
  });

  it('keeps skip_reply (pi terminate tool result) completed with an empty result and skipReply set', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseToolCall('skip_reply', { reason: '无需交回' })),
    );
    const skipReply: ToolDefinition = {
      name: 'skip_reply',
      description: 'skip',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ ok: true, content: '好的，本次执行结束。', terminate: true }),
    };
    const outcome = await engine().startRun(spec([skipReply])).done;
    expect(outcome.status).toBe('completed');
    expect(outcome.finalText).toBe('');
    expect(outcome.skipReply).toBe(true);
    expect(outcome.error).toBeUndefined();
  });

  it('keeps an explicit ctx.terminate (skip_reply / #terminatedReason) completed and empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseToolCall('skip_reply', { reason: '无需交回' })),
    );
    const skipReply: ToolDefinition = {
      name: 'skip_reply',
      description: 'skip',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async (_params, ctx) => {
        ctx.terminate('skip_reply');
        return { ok: true, content: '好的，本次执行结束。', terminate: true };
      },
    };
    const outcome = await engine().startRun(spec([skipReply])).done;
    expect(outcome.status).toBe('completed');
    expect(outcome.finalText).toBe('');
    expect(outcome.skipReply).toBe(true);
  });

  it('keeps a task with a normal final text completed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseText('任务完成：代码已写完。')),
    );
    const outcome = await engine().startRun(spec([])).done;
    expect(outcome.status).toBe('completed');
    expect(outcome.finalText).toBe('任务完成：代码已写完。');
  });

  it('keeps conversation turns (loopType=turn) with empty stop completed for silent semantics', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseThinkingOnly()),
    );
    const outcome = await engine().startRun(spec([], 'turn')).done;
    expect(outcome.status).toBe('completed');
    expect(outcome.finalText).toBe('');
  });
});
