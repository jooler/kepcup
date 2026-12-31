import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { settingsSchema, type ProviderInstance } from '@kepcup/shared';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import { completeDecisionModel, resolveDecisionBaseUrl } from '../../src/decision/model.js';
import { PermissionDecisionService } from '../../src/decision/service.js';
import {
  buildSystemOneVerdictContext,
  isDashScopeSystemOneModel,
  resolveDashScopeSystemOneBaseUrl,
  SYSTEM_ONE_VERDICT_QUESTION_ID,
} from '../../src/decision/systemone.js';
import {
  getDecisionProtocol,
  registerDecisionProtocol,
  unregisterDecisionProtocol,
} from '../../src/decision/protocols.js';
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

  it('resolveDecisionBaseUrl：百炼实例填 workspaceId 时用业务空间专属根（未填沿用 trial 映射 / 手填优先）', () => {
    const base: ProviderInstance = {
      id: 'dashscope',
      vendor: 'dashscope',
      name: '阿里云百炼',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      enabled: true,
      api: 'openai-completions',
      builtinCatalog: false,
      models: [],
    };
    expect(resolveDecisionBaseUrl({ ...base, workspaceId: 'ws-demo' }, 'decision-model')).toBe(
      'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    );
    expect(
      resolveDecisionBaseUrl(
        { ...base, workspaceId: 'ws-demo', region: 'ap-southeast-1' },
        'decision-model',
      ),
    ).toBe('https://ws-demo.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1');
    // 未填 workspaceId：公共根照旧映射到地域 trial 网关（既有行为）。
    expect(resolveDecisionBaseUrl(base, 'decision-model')).toBe(
      'https://trial.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    );
    // 手填的自定义根优先（workspaceId 不覆盖）。
    expect(
      resolveDecisionBaseUrl(
        { ...base, baseUrl: 'https://mock.local/v1', workspaceId: 'ws-demo' },
        'decision-model',
      ),
    ).toBe('https://mock.local/v1');
    // pi 内置目录实例的根在目录里，保持空串。
    expect(
      resolveDecisionBaseUrl(
        { ...base, builtinCatalog: true, workspaceId: 'ws-demo' },
        'decision-model',
      ),
    ).toBe('');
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
    expect(output.protocol).toBe('typesafe-system-one');
    expect(output.answers.verdict).toEqual({
      type: 'choice',
      choice: 'safe',
      confidence: 0.93,
      probabilities: {
        safe: 0.93,
        needs_approval: 0.05,
        catastrophic: 0.005,
        unknown: 0.015,
      },
    });
    expect(output.reason).toContain('System One 判定 safe');
    expect(output.reason).toContain('safe=0.93');
    expect(output.usage).toMatchObject({ inputTokens: 42, totalTokens: 42 });
  });

  it('rejects a response missing the verdict answer', async () => {
    const { baseUrl } = await startServer((_request, response) => {
      sendJson(response, 200, {
        answers: {},
        usage: { input_tokens: 1, total_tokens: 1 },
      });
    });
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
    ).rejects.toThrow(/did not return an answer|有效判定/);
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
    expect(output.protocol).toBe('chat-json');
    expect(output.rawOutput).toBe('{"verdict":"safe","confidence":0.9,"reason":"ok"}');
    expect(output.answers.verdict).toMatchObject({
      type: 'choice',
      choice: 'safe',
      confidence: 0.9,
    });
    expect(output.reason).toBe('ok');
  });

  it('marks unparseable chat-JSON output as parseError', async () => {
    const { baseUrl } = await startServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const content = 'not json';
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
      };
      response.end(
        `data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\ndata: [DONE]\n\n`,
      );
    });
    const settings = chatSettings(`${baseUrl}/v1`);
    const result = await completeDecisionModel({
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
    expect(result.protocol).toBe('chat-json');
    expect(result.parseError).toBe(true);
    expect(result.rawOutput).toBe('not json');
  });
});

describe('completeDecisionModel: OpenAI Decisions protocol', () => {
  function openAiSettings(baseUrl: string, decisionApi = 'openai-decisions') {
    return settingsSchema.parse({
      modelProviders: [
        {
          id: 'custom:oa',
          vendor: null,
          name: 'OpenAI',
          baseUrl,
          enabled: true,
          api: 'openai-responses',
          decisionApi,
          models: [
            {
              id: 'gpt-6-luna',
              contextWindow: 128_000,
              input: ['text'],
              output: ['decision'],
            },
          ],
        },
      ],
      capabilityModels: { decision: { provider: 'custom:oa', model: 'gpt-6-luna' } },
    });
  }

  it('POSTs /decisions and maps the choice answer', async () => {
    const { baseUrl, requests } = await startServer((_request, response) => {
      sendJson(response, 200, {
        answers: [
          {
            type: 'choice',
            name: 'verdict',
            choice: 'safe',
            probabilities: [
              { value: 'safe', probability: 0.91 },
              { value: 'needs_approval', probability: 0.09 },
            ],
            confidence: 0.91,
          },
        ],
        usage: { input_tokens: 11, output_tokens: 0 },
      });
    });
    const settings = openAiSettings(`${baseUrl}/v1`);
    const output = await completeDecisionModel({
      settings,
      secrets: mockSecrets('custom:oa'),
      logger: silentLogger,
      provider: 'custom:oa',
      model: 'gpt-6-luna',
      systemPrompt: 'chat system prompt',
      prompt: '{"permission_level":"manual"}',
      state: { permission_level: 'manual' },
      instructions: 'policy instructions',
      signal: AbortSignal.timeout(5_000),
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'POST',
      url: '/v1/decisions',
      authorization: 'Bearer sk-test-key',
    });
    const body = requests[0]?.body as {
      model?: string;
      input?: unknown;
      questions?: Array<{ type?: string; name?: string; choices?: Array<{ value?: string }> }>;
    };
    expect(body.model).toBe('gpt-6-luna');
    expect(typeof body.input).toBe('string');
    expect(body.questions?.[0]).toMatchObject({ type: 'choice', name: 'verdict' });
    expect(body.questions?.[0]?.choices?.map((choice) => choice.value)).toEqual([
      'safe',
      'needs_approval',
      'catastrophic',
      'unknown',
    ]);
    expect(output.protocol).toBe('openai-decisions');
    expect(output.answers.verdict).toEqual({
      type: 'choice',
      choice: 'safe',
      confidence: 0.91,
      probabilities: { safe: 0.91, needs_approval: 0.09 },
    });
    expect(output.reason).toContain('OpenAI Decisions 判定 safe');
    expect(output.usage).toMatchObject({ inputTokens: 11, totalTokens: 11 });
  });

  it('normalizes a refusal answer as a provider error', async () => {
    const { baseUrl } = await startServer((_request, response) => {
      sendJson(response, 200, {
        answers: [{ type: 'refusal', name: 'verdict' }],
      });
    });
    const settings = openAiSettings(`${baseUrl}/v1`);
    await expect(
      completeDecisionModel({
        settings,
        secrets: mockSecrets('custom:oa'),
        logger: silentLogger,
        provider: 'custom:oa',
        model: 'gpt-6-luna',
        systemPrompt: 'sys',
        prompt: 'ping',
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toThrow(/refused|refusal/i);
  });
});

describe('decision protocol registry', () => {
  it('dispatches to a custom registered protocol', async () => {
    const id = 'mock-decision-protocol';
    registerDecisionProtocol({
      id,
      classify: async (input) => ({
        api: id,
        provider: input.provider,
        model: input.model,
        answers: {
          verdict: {
            type: 'choice',
            choice: 'needs_approval',
            confidence: 0.72,
            probabilities: { needs_approval: 0.72 },
          },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      }),
    });
    try {
      const settings = settingsSchema.parse({
        modelProviders: [
          {
            id: 'custom:proto',
            vendor: null,
            name: 'Proto',
            baseUrl: 'https://proto.example/v1',
            enabled: true,
            models: [
              {
                id: 'p1',
                contextWindow: 128_000,
                input: ['text'],
                output: ['decision'],
                decisionApi: id,
              },
            ],
          },
        ],
        capabilityModels: { decision: { provider: 'custom:proto', model: 'p1' } },
      });
      const result = await completeDecisionModel({
        settings,
        secrets: mockSecrets('custom:proto'),
        logger: silentLogger,
        provider: 'custom:proto',
        model: 'p1',
        systemPrompt: 'sys',
        prompt: 'ping',
        signal: AbortSignal.timeout(5_000),
      });
      expect(result.protocol).toBe(id);
      expect(result.answers.verdict).toMatchObject({ type: 'choice', choice: 'needs_approval' });
    } finally {
      unregisterDecisionProtocol(id);
    }
  });
});

describe('decision protocol compat 注入', () => {
  it('非内置目录实例按宿主推断 System One 兼容（opencode.ai / baseten 含子域、大写、端口、尾斜杠；其他宿主不伪造）', async () => {
    const captured: Array<Record<string, unknown> | undefined> = [];
    const protocolId = 'typesafe-system-one';
    const original = getDecisionProtocol(protocolId);
    registerDecisionProtocol({
      id: protocolId,
      classify: async (input) => {
        captured.push(input.compat);
        return {
          api: protocolId,
          provider: input.provider,
          model: input.model,
          answers: {
            verdict: {
              type: 'choice',
              choice: 'safe',
              confidence: 0.92,
              probabilities: { safe: 0.92 },
            },
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        };
      },
    });
    const settingsFor = (providerId: string, baseUrl: string) =>
      settingsSchema.parse({
        modelProviders: [
          {
            id: providerId,
            vendor: null,
            name: providerId,
            baseUrl,
            enabled: true,
            models: [
              {
                id: 'dec-1',
                contextWindow: 128_000,
                input: ['text'],
                output: ['decision'],
                decisionApi: protocolId,
              },
            ],
          },
        ],
        capabilityModels: { decision: { provider: providerId, model: 'dec-1' } },
      });
    const call = async (providerId: string, baseUrl: string) => {
      await completeDecisionModel({
        settings: settingsFor(providerId, baseUrl),
        secrets: mockSecrets(providerId),
        logger: silentLogger,
        provider: providerId,
        model: 'dec-1',
        systemPrompt: 'sys',
        prompt: 'ping',
        signal: AbortSignal.timeout(5_000),
      });
    };
    const systemOneCompat = { imageInput: 'state-image-urls', sendImageOptInHeader: false };
    try {
      await call('custom:oc', 'https://opencode.ai/inference/systemone/v1');
      await call('custom:bs', 'https://inference.baseten.co/v1');
      await call('custom:bs2', 'https://api.baseten.co/v1/');
      await call('custom:oc2', 'https://API.OPENCODE.AI:8443/v1/');
      await call('custom:plain', 'https://decision.example/v1');
      await call('custom:fake', 'https://opencode.ai.evil.example/v1');
      expect(captured).toEqual([
        systemOneCompat,
        systemOneCompat,
        systemOneCompat,
        systemOneCompat,
        undefined,
        undefined,
      ]);
    } finally {
      if (original !== undefined) registerDecisionProtocol(original);
      else unregisterDecisionProtocol(protocolId);
    }
  });
});
