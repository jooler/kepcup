import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { Settings } from '@kepcup/shared';
import { ProvidersService } from '../../src/domain/providers.js';
import type { SecretsService } from '../../src/domain/secrets.js';

/**
 * P5B: setup 的「最小生成验证」走 ProvidersService.completeOnce——只调用现有
 * Models 注册表与加密 Key，不创建 run / 消息 / 工具。用例用本地
 * OpenAI-compatible HTTP server（SSE）覆盖成功、超时、401、429 与网络失败。
 */

const FAKE_KEY = 'sk-test-complete-once-123456';

interface MockState {
  mode: 'ok' | 'timeout' | 'auth' | 'rate';
  requests: Array<{ authorization: string | undefined; body: Record<string, unknown> }>;
}

function sseText(model: string, text: string): string {
  const chunk = (delta: object, reason: string | null): string =>
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: reason }],
    });
  return [
    `data: ${chunk({ role: 'assistant', content: text }, null)}`,
    `data: ${chunk({}, 'stop')}`,
    'data: [DONE]',
    '',
  ].join('\n\n');
}

async function startMockProvider(state: MockState): Promise<{ url: string; server: Server }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        // Keep an empty body; the assertions only need the happy path.
      }
      state.requests.push({
        authorization: req.headers.authorization,
        body,
      });
      if (state.mode === 'timeout') {
        // Stay open until the client aborts; the request guard closes it.
        req.on('close', () => res.destroy());
        return;
      }
      if (state.mode === 'auth') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
        return;
      }
      if (state.mode === 'rate') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseText('mock-chat', 'OK'));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (typeof address !== 'object' || address === null)
    throw new Error('mock provider listen failed');
  return { url: `http://127.0.0.1:${address.port}/v1`, server };
}

function fakeSecrets(initial: Record<string, string>): SecretsService {
  const store = new Map(Object.entries(initial));
  return {
    hasValue: (name: string): boolean => store.has(name),
    getValue: (name: string): string | null => store.get(name) ?? null,
    names: (): string[] => [...store.keys()].sort(),
    setValue: (name: string, value: string): void => {
      store.set(name, value);
    },
    removeValue: (name: string): void => {
      store.delete(name);
    },
    registerRedactValue: (): void => {},
  } as unknown as SecretsService;
}

function makeService(baseUrl: string, secretKey = FAKE_KEY): ProvidersService {
  const settings = {
    modelProviders: [
      {
        id: 'mock',
        vendor: null,
        name: 'Mock',
        baseUrl,
        enabled: true,
        api: 'openai-completions',
        builtinCatalog: false,
        models: [{ id: 'mock-chat', contextWindow: 8_192, input: ['text'], output: ['text'] }],
      },
    ],
  } as unknown as Settings;
  return new ProvidersService({
    settings: { get: async () => settings } as never,
    secrets: fakeSecrets({ 'provider:mock': JSON.stringify({ key: secretKey }) }),
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
  });
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) await cleanup();
  }
});

describe('ProvidersService.completeOnce', () => {
  it('runs one real generation through the stored key and returns text + latency', async () => {
    const state: MockState = { mode: 'ok', requests: [] };
    const mock = await startMockProvider(state);
    cleanups.push(async () => {
      mock.server.closeAllConnections();
      await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    });

    const result = await makeService(mock.url).completeOnce({
      provider: 'mock',
      model: 'mock-chat',
    });

    expect(result.ok).toBe(true);
    expect(result.text).toBe('OK');
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(state.requests).toHaveLength(1);
    expect(state.requests[0]?.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(state.requests[0]?.body.model).toBe('mock-chat');
    // The OpenAI-compatible adapter picks max_tokens vs max_completion_tokens
    // from the model's compat profile; the default profile uses the latter.
    expect(
      state.requests[0]?.body.max_tokens ?? state.requests[0]?.body.max_completion_tokens,
    ).toBe(8);
    const messages = state.requests[0]?.body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]).toMatchObject({ role: 'system', content: 'Reply with OK' });
    expect(messages[1]).toMatchObject({ role: 'user', content: 'OK' });
  });

  it('honours a custom prompt / maxTokens and never leaks the key in the result', async () => {
    const state: MockState = { mode: 'ok', requests: [] };
    const mock = await startMockProvider(state);
    cleanups.push(async () => {
      mock.server.closeAllConnections();
      await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    });

    const result = await makeService(mock.url).completeOnce({
      provider: 'mock',
      model: 'mock-chat',
      prompt: 'Say hi',
      maxTokens: 4,
    });

    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
    expect(
      state.requests[0]?.body.max_tokens ?? state.requests[0]?.body.max_completion_tokens,
    ).toBe(4);
    const messages = state.requests[0]?.body.messages as Array<{ role: string; content: string }>;
    expect(messages[1]?.content).toBe('Say hi');
  });

  it('aborts at the timeout and maps it to PROVIDER_UNREACHABLE', async () => {
    const state: MockState = { mode: 'timeout', requests: [] };
    const mock = await startMockProvider(state);
    cleanups.push(async () => {
      mock.server.closeAllConnections();
      await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    });

    const error = await makeService(mock.url)
      .completeOnce({ provider: 'mock', model: 'mock-chat', timeoutMs: 40 })
      .catch((caught: unknown) => caught as { code?: string; message?: string });

    expect(error).toMatchObject({ code: 'PROVIDER_UNREACHABLE' });
    expect(error.message).toContain('超时');
    expect(error.message).not.toContain(FAKE_KEY);
  });

  it('maps 401 to PROVIDER_AUTH_FAILED and 429 to PROVIDER_RATE_LIMITED', async () => {
    for (const [mode, code] of [
      ['auth', 'PROVIDER_AUTH_FAILED'],
      ['rate', 'PROVIDER_RATE_LIMITED'],
    ] as const) {
      const state: MockState = { mode, requests: [] };
      const mock = await startMockProvider(state);
      cleanups.push(async () => {
        mock.server.closeAllConnections();
        await new Promise<void>((resolve) => mock.server.close(() => resolve()));
      });
      const error = await makeService(mock.url)
        .completeOnce({ provider: 'mock', model: 'mock-chat', timeoutMs: 2_000 })
        .catch((caught: unknown) => caught as { code?: string; message?: string });
      expect(error).toMatchObject({ code });
      expect(error.message ?? '').not.toContain(FAKE_KEY);
    }
  });

  it('maps a generic connection failure to PROVIDER_UNAVAILABLE (chat semantics)', async () => {
    // pi wraps a refused/bad-port connect as "Connection error." — the shared
    // mapProviderError deliberately keeps that generic text as UNAVAILABLE
    // (chat parity: settings-providers / media-service tests). Only the
    // explicit ECONNREFUSED / fetch-failed / ENOTFOUND / ETIMEDOUT strings are
    // UNREACHABLE, and the completeOnce timeout is mapped separately.
    const error = await makeService('http://127.0.0.1:1/v1')
      .completeOnce({ provider: 'mock', model: 'mock-chat', timeoutMs: 2_000 })
      .catch((caught: unknown) => caught as { code?: string; message?: string });
    expect(error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(error.message ?? '').not.toContain(FAKE_KEY);
  });

  it('unknown provider/model answers NOT_FOUND without touching the network', async () => {
    const state: MockState = { mode: 'ok', requests: [] };
    const mock = await startMockProvider(state);
    cleanups.push(async () => {
      mock.server.closeAllConnections();
      await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    });
    const service = makeService(mock.url);
    await expect(
      service.completeOnce({ provider: 'missing', model: 'mock-chat' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      service.completeOnce({ provider: 'mock', model: 'missing' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.requests).toHaveLength(0);
  });
});
