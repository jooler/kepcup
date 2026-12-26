import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { settingsSchema } from '@kepcup/shared';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import { completeDecisionModel } from '../../src/decision/model.js';
import { PermissionDecisionService, parseDecisionOutput } from '../../src/decision/service.js';
import {
  buildSystemOneVerdictContext,
  isDashScopeSystemOneModel,
  resolveDashScopeSystemOneBaseUrl,
  SYSTEM_ONE_VERDICT_QUESTION_ID,
  systemOneDecisionJson,
} from '../../src/decision/systemone.js';
import type { PermissionDecisionRequest } from '../../src/decision/types.js';

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as CoreLogger;

function mockSecrets(providerId: string): SecretsService {
  const secretName = `provider:${providerId}`;
  return {
    names: async () => [secretName],
    hasValue: async (name: string) => name === secretName,
    getValue: async (name: string) =>
      name === secretName ? JSON.stringify({ key: 'sk-test-key', enabled: true }) : null,
    registerRedactValue: () => {},
    redact: (text: string) => text.replaceAll('sk-test-key', '[REDACTED]'),
    modelSessionKey: () => Buffer.alloc(32),
  } as unknown as SecretsService;
}

function dashScopeSettings(baseUrl: string) {
  return settingsSchema.parse({
    modelProviders: [
      {
        id: 'dashscope',
        vendor: 'dashscope',
        name: '阿里云百炼',
        baseUrl,
        enabled: true,
        api: 'openai-completions',
        models: [
          { id: 'qwen3.8-flash', contextWindow: 128_000, capabilities: ['chat'] },
          { id: 'decision-model', contextWindow: 256_000, capabilities: ['decision'] },
        ],
      },
    ],
    capabilityModels: { decision: { provider: 'dashscope', model: 'decision-model' } },
  });
}

function chatSettings(baseUrl: string) {
  return settingsSchema.parse({
    modelProviders: [
      {
        id: 'custom:judge',
        vendor: null,
        name: 'Judge',
        baseUrl,
        enabled: true,
        api: 'openai-completions',
        models: [{ id: 'judge-1', contextWindow: 128_000, capabilities: ['decision'] }],
      },
    ],
    capabilityModels: { decision: { provider: 'custom:judge', model: 'judge-1' } },
  });
}

interface CapturedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

type Handler = (request: CapturedRequest, response: http.ServerResponse) => void;

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

/** Starts a local HTTP server, records requests and replies through `handler`. */
async function startServer(handler: Handler): Promise<{
  baseUrl: string;
  requests: CapturedRequest[];
}> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // keep empty body
      }
      const captured: CapturedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers.authorization,
        body,
      };
      requests.push(captured);
      handler(captured, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

function sendJson(response: http.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function sendDecision(response: http.ServerResponse, choice = 'safe', confidence = 0.93): void {
  sendJson(response, 200, {
    model: 'decision-model',
    request_id: 'req-test',
    answers: {
      [SYSTEM_ONE_VERDICT_QUESTION_ID]: {
        type: 'choice',
        choice,
        confidence,
        probabilities: {
          safe: 0.93,
          needs_approval: 0.05,
          catastrophic: 0.005,
          unknown: 0.015,
        },
      },
    },
    usage: { input_tokens: 42, total_tokens: 42 },
    latency_ms: 12.5,
  });
}

describe('DashScope System One decision model helpers', () => {
  it('detects the DashScope decision-model family on vendor instances and DashScope hosts', () => {
    expect(
      isDashScopeSystemOneModel({ vendor: 'dashscope', baseUrl: undefined }, 'decision-model'),
    ).toBe(true);
    expect(
      isDashScopeSystemOneModel(
        { vendor: 'dashscope', baseUrl: undefined },
        'decision-model-preview',
      ),
    ).toBe(true);
    expect(
      isDashScopeSystemOneModel({ vendor: 'dashscope', baseUrl: undefined }, 'qwen3.8-flash'),
    ).toBe(false);
    expect(
      isDashScopeSystemOneModel(
        { vendor: null, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
        'decision-model',
      ),
    ).toBe(true);
    expect(
      isDashScopeSystemOneModel(
        {
          vendor: null,
          baseUrl: 'https://llm-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        },
        'decision-model',
      ),
    ).toBe(true);
    expect(
      isDashScopeSystemOneModel(
        { vendor: null, baseUrl: 'https://judge.example.com/v1' },
        'decision-model',
      ),
    ).toBe(false);
    expect(
      isDashScopeSystemOneModel(
        { vendor: null, baseUrl: 'https://judge.example.com/v1' },
        'judge-1',
      ),
    ).toBe(false);
  });

  it('resolves legacy DashScope domains to the regional trial gateway, keeps workspace hosts', () => {
    expect(resolveDashScopeSystemOneBaseUrl(undefined)).toBe(
      'https://trial.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    );
    expect(
      resolveDashScopeSystemOneBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1'),
    ).toBe('https://trial.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
    expect(
      resolveDashScopeSystemOneBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1/'),
    ).toBe('https://trial.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
    expect(resolveDashScopeSystemOneBaseUrl('https://dashscope.aliyuncs.com/api/v1')).toBe(
      'https://trial.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    );
    expect(
      resolveDashScopeSystemOneBaseUrl('https://dashscope-intl.aliyuncs.com/compatible-mode/v1'),
    ).toBe('https://trial.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1');
    expect(
      resolveDashScopeSystemOneBaseUrl(
        'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1',
      ),
    ).toBe('https://trial.cn-hongkong.maas.aliyuncs.com/compatible-mode/v1');
    expect(
      resolveDashScopeSystemOneBaseUrl(
        'https://llm-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/',
      ),
    ).toBe('https://llm-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
    expect(resolveDashScopeSystemOneBaseUrl('https://llm-abc.cn-beijing.maas.aliyuncs.com')).toBe(
      'https://llm-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    );
    expect(resolveDashScopeSystemOneBaseUrl('http://127.0.0.1:4321/compatible-mode/v1')).toBe(
      'http://127.0.0.1:4321/compatible-mode/v1',
    );
  });

  it('rejects the US DashScope domain with an actionable message and invalid URLs', () => {
    expect(() =>
      resolveDashScopeSystemOneBaseUrl('https://dashscope-us.aliyuncs.com/compatible-mode/v1'),
    ).toThrow(/workspace|业务空间/i);
    expect(() => resolveDashScopeSystemOneBaseUrl('not a url')).toThrow(/Base URL/);
  });

  it('builds the verdict choice question from structured state (or falls back to parsing the prompt)', () => {
    const structured = buildSystemOneVerdictContext({
      instructions: 'policy',
      prompt: '{"ignored":true}',
      state: { permission_level: 'manual' },
    });
    expect(structured.state).toEqual({ permission_level: 'manual' });
    expect(structured.questions[SYSTEM_ONE_VERDICT_QUESTION_ID]).toMatchObject({
      type: 'choice',
      instructions: 'policy',
      criteria: {
        safe: expect.any(String),
        needs_approval: expect.any(String),
        catastrophic: expect.any(String),
        unknown: expect.any(String),
      },
    });

    const parsed = buildSystemOneVerdictContext({ instructions: 'policy', prompt: '{"a":1}' });
    expect(parsed.state).toEqual({ a: 1 });

    const plain = buildSystemOneVerdictContext({ instructions: 'policy', prompt: 'ping' });
    expect(plain.state).toEqual({ input: 'ping' });
  });

  it('synthesizes the decision JSON contract and rejects a missing verdict answer', () => {
    const text = systemOneDecisionJson({
      api: 'typesafe-system-one',
      provider: 'dashscope',
      model: 'decision-model',
      answers: {
        verdict: {
          type: 'choice',
          choice: 'needs_approval',
          confidence: 0.88,
          probabilities: { safe: 0.12, needs_approval: 0.88 },
        },
      },
      stopReason: 'stop',
      timestamp: 1,
    });
    expect(parseDecisionOutput(text)).toEqual({
      verdict: 'needs_approval',
      confidence: 0.88,
      reason: expect.stringContaining('needs_approval=0.88'),
    });
    expect(() =>
      systemOneDecisionJson({
        api: 'typesafe-system-one',
        provider: 'dashscope',
        model: 'decision-model',
        answers: {},
        stopReason: 'stop',
        timestamp: 1,
      }),
    ).toThrow(/有效判定/);
  });
});

describe('completeDecisionModel: DashScope System One path', () => {
  it('POSTs /systemone with state + typed verdict question and parses the answer', async () => {
    const { baseUrl, requests } = await startServer((_request, response) => sendDecision(response));
    const settings = dashScopeSettings(`${baseUrl}/compatible-mode/v1`);
    const output = await completeDecisionModel({
      settings,
      secrets: mockSecrets('dashscope'),
      logger: silentLogger,
      provider: 'dashscope',
      model: 'decision-model',
      systemPrompt: 'chat system prompt',
      prompt: '{"permission_level":"manual"}',
      state: { permission_level: 'manual', tool_name: 'request_access' },
      instructions: 'system one policy',
      maxTokens: 128,
      signal: AbortSignal.timeout(5_000),
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'POST',
      url: '/compatible-mode/v1/systemone',
      authorization: 'Bearer sk-test-key',
    });
    expect(requests[0]?.body).toMatchObject({
      model: 'decision-model',
      state: { permission_level: 'manual', tool_name: 'request_access' },
      questions: {
        verdict: {
          type: 'choice',
          instructions: 'system one policy',
          criteria: {
            safe: expect.any(String),
            needs_approval: expect.any(String),
            catastrophic: expect.any(String),
            unknown: expect.any(String),
          },
        },
      },
    });
    expect(requests[0]?.body).not.toHaveProperty('messages');
    expect(output).toContain('"verdict":"safe"');
    expect(parseDecisionOutput(output)).toEqual({
      verdict: 'safe',
      confidence: 0.93,
      reason: expect.any(String),
    });
  });

  it('surfaces a non-2xx System One response as an error', async () => {
    const { baseUrl } = await startServer((_request, response) =>
      sendJson(response, 400, {
        error: { message: 'url error, please check url', code: 'invalid_parameter_error' },
      }),
    );
    const settings = dashScopeSettings(`${baseUrl}/compatible-mode/v1`);
    await expect(
      completeDecisionModel({
        settings,
        secrets: mockSecrets('dashscope'),
        logger: silentLogger,
        provider: 'dashscope',
        model: 'decision-model',
        systemPrompt: 'sys',
        prompt: 'ping',
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toThrow(/400/);
  });

  it('reports an aborted request as a timeout/unreachable error', async () => {
    const { baseUrl } = await startServer((_request, _response) => {
      // never respond; the caller aborts
    });
    const settings = dashScopeSettings(`${baseUrl}/compatible-mode/v1`);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(
      completeDecisionModel({
        settings,
        secrets: mockSecrets('dashscope'),
        logger: silentLogger,
        provider: 'dashscope',
        model: 'decision-model',
        systemPrompt: 'sys',
        prompt: 'ping',
        signal: controller.signal,
      }),
    ).rejects.toThrow(/超时|取消/);
  });

  it('plumbs the policy instructions and sanitized state from PermissionDecisionService', async () => {
    const { baseUrl, requests } = await startServer((_request, response) =>
      sendDecision(response, 'needs_approval', 0.81),
    );
    const settings = dashScopeSettings(`${baseUrl}/compatible-mode/v1`);
    const service = new PermissionDecisionService({
      settings: { get: async () => settings },
      secrets: mockSecrets('dashscope'),
      logger: silentLogger,
    });
    const request: PermissionDecisionRequest = {
      mode: 'manual',
      modeSource: 'conversation',
      kind: 'access',
      payload: { path: '/tmp/outside.txt', intent: 'write' },
      context: { toolName: 'request_access', botHome: '/tmp/home' },
    };
    const result = await service.decide(request);
    expect(result).toMatchObject({
      verdict: 'needs_approval',
      confidence: 0.81,
      provider: 'dashscope',
    });
    expect(requests).toHaveLength(1);
    const body = requests[0]?.body as {
      state?: Record<string, unknown>;
      questions?: { verdict?: { instructions?: string; criteria?: Record<string, string> } };
    };
    expect(body.state).toMatchObject({
      permission_level: 'manual',
      approval_kind: 'access',
      tool_name: 'request_access',
      tool_call: { path: '/tmp/outside.txt', intent: 'write' },
    });
    const instructions = body.questions?.verdict?.instructions ?? '';
    expect(instructions).toContain('授权级别与判断标准');
    expect(instructions).not.toContain('只输出一个 JSON 对象');
    expect(body.questions?.verdict?.criteria).toHaveProperty('safe');
  });
});

describe('completeDecisionModel: generic chat path unchanged', () => {
  it('still calls /chat/completions for non-DashScope decision models', async () => {
    const { baseUrl, requests } = await startServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const content = '{"verdict":"safe","confidence":0.9,"reason":"ok"}';
      const chunk1 = {
        id: 'x',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'judge-1',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      };
      const chunk2 = {
        id: 'x',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'judge-1',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      };
      response.end(
        `data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\ndata: [DONE]\n\n`,
      );
    });
    const settings = chatSettings(`${baseUrl}/v1`);
    const output = await completeDecisionModel({
      settings,
      secrets: mockSecrets('custom:judge'),
      logger: silentLogger,
      provider: 'custom:judge',
      model: 'judge-1',
      systemPrompt: 'sys',
      prompt: 'hi',
      maxTokens: 64,
      signal: AbortSignal.timeout(5_000),
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('/v1/chat/completions');
    expect(output).toBe('{"verdict":"safe","confidence":0.9,"reason":"ok"}');
  });
});
