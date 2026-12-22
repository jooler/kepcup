import { describe, expect, it } from 'vitest';
import type { Message } from '@earendil-works/pi-ai';
import type { EngineEvent } from '../../src/agent/types.js';
import { runContextExtension } from '../../src/agent/extensions/run-context.js';
import type { KepcupRunWiring } from '../../src/agent/extensions/wiring.js';

/**
 * 阶段 A（context 处理器）行为锁：
 * - 1M 窗口下 ~380k token（远低于 75% 阈值 750k）不裁剪、不刷进度；
 * - 超过阈值后裁剪旧工具输出，进度文案与 pi 压缩区分且同一阈值区间只提示一次；
 * - 回落到阈值以下（如 pi compaction 后）再越阈时重新提示一次；
 * - 窗口未知（budget=null）不裁剪，不回落到固定阈值；
 * - 裁剪后估算 token 未减少时不改写消息、不提示（也不误置去重标记）。
 */

let seq = 0;

function user(text: string): Message {
  return { role: 'user', content: text, timestamp: seq++ };
}

function assistant(id: string): Message {
  return {
    role: 'assistant',
    content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `${id}.txt` } }],
    api: 'openai-completions',
    provider: 'mock',
    model: 'mock-main',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: seq++,
  };
}

function toolResult(id: string, content: string): Message {
  return {
    role: 'toolResult',
    toolCallId: id,
    toolName: 'read',
    content: [{ type: 'text', text: content }],
    isError: false,
    timestamp: seq++,
  };
}

function bigConversation(results: number, chars: number): Message[] {
  const messages: Message[] = [user('任务简报')];
  for (let index = 0; index < results; index += 1) {
    const id = `c${index}`;
    messages.push(assistant(id));
    messages.push(toolResult(id, `${'x'.repeat(chars - 8)}-${id}-end`));
  }
  messages.push(user('继续'));
  return messages;
}

function makeHarness(contextWindow: number) {
  const handlers = new Map<string, (event: unknown) => unknown>();
  const events: EngineEvent[] = [];
  const wiring = {
    spec: {
      compaction: { modelRef: 'mock-light' },
      identity: { loopType: 'task' },
      buildSystemPrompt: async () => 'system prompt',
    },
    currentModel: { current: { contextWindow } },
    planState: { current: null },
    emit: (event: EngineEvent) => events.push(event),
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as KepcupRunWiring;
  const extension = runContextExtension(wiring);
  const pi = {
    on: (name: string, handler: (event: unknown) => unknown) => {
      handlers.set(name, handler);
    },
  };
  extension.factory(pi as never);
  const runContext = async (messages: Message[]) => {
    const handler = handlers.get('context');
    if (handler === undefined) throw new Error('context handler not registered');
    return (await handler({ messages })) as { messages?: Message[] } | undefined;
  };
  return { events, runContext, wiring };
}

function progressTexts(events: EngineEvent[]): string[] {
  return events
    .filter((event) => event.type === 'progress')
    .map((event) => String((event.payload as { text?: unknown }).text ?? ''));
}

describe('run-context phase A handler (context 处理器)', () => {
  it('does not trim or announce at ~380k tokens on a 1M context window', async () => {
    const { events, runContext } = makeHarness(1_000_000);
    // 1M × 0.75 = 750k 阈值：约 380k token（CJK 每字 ≈ 1 token）远未达到。
    const messages: Message[] = [user(`任务简报${'字'.repeat(380_000)}`)];
    const result = await runContext(messages);
    expect(result).toBeUndefined();
    expect(progressTexts(events)).toEqual([]);
  });

  it('trims above threshold, announces once per episode, and re-announces after dropping below', async () => {
    const { events, runContext } = makeHarness(26_000); // 阈值 19_500，保留 7_800
    const large = bigConversation(5, 20_000); // ≈ 25k token

    const first = await runContext(large);
    expect(first?.messages).toBeDefined();
    expect(JSON.stringify(first?.messages)).toContain('旧工具输出已省略');
    expect(progressTexts(events)).toHaveLength(1);
    expect(progressTexts(events)[0]).toContain('已省略较早的工具输出');
    expect(progressTexts(events)[0]).not.toContain('上下文已压缩');

    // 同一阈值区间再次请求：仍裁剪，但不重复刷进度。
    const second = await runContext(large);
    expect(JSON.stringify(second?.messages)).toContain('旧工具输出已省略');
    expect(progressTexts(events)).toHaveLength(1);

    // 回落到阈值以下（如 pi compaction 完成）：复位提示标记。
    await runContext([user('小任务')]);
    // 再次越阈：重新提示一次。
    await runContext(large);
    expect(progressTexts(events)).toHaveLength(2);
  });

  it('disables phase A (no trim, no progress) when the model window is unknown', async () => {
    const { events, runContext } = makeHarness(0);
    const large = bigConversation(5, 20_000);
    const result = await runContext(large);
    expect(result).toBeUndefined();
    expect(progressTexts(events)).toEqual([]);
  });

  it('leaves messages and progress untouched when trimming would not reduce tokens', async () => {
    const { events, runContext } = makeHarness(8_000); // 阈值 6_000，保留 2_400
    // 旧工具输出只有 "ok"，占位行反而更长；总 token 由尾部大 user 消息撑过阈值。
    const messages: Message[] = [
      user('brief'),
      assistant('c0'),
      toolResult('c0', 'ok'),
      user(`大字消息${'字'.repeat(7_000)}`),
    ];
    const result = await runContext(messages);
    expect(result).toBeUndefined();
    expect(progressTexts(events)).toEqual([]);
  });
});
