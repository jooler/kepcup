import { describe, expect, it } from 'vitest';
import { settingsSchema, type Settings } from '@kepcup/shared';
import { MediaService } from '../../src/media/service.js';
import type { SettingsService } from '../../src/domain/settings.js';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { UsageRecordInput, UsageService } from '../../src/domain/usage.js';
import {
  RERANK_DOCUMENT_MAX_CHARS,
  RERANK_MAX_DOCUMENTS,
  RERANK_MAX_TOP_N,
  RERANK_QUERY_MAX_CHARS,
} from '../../src/media/rerank.js';

/**
 * `MediaService.rerank` 的成本控制（docs/design/16-capability-models.md「重排」）：
 * 截断 query / 文档、截条、top_n 封顶、按（query + 候选正文 + top_n + 模型端点）
 * 缓存、同 key 并发合流、usage 记账。RPC 与记忆检索走同一个入口，因此全部在
 * 这一层验证。
 */

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

const KEYS: Record<string, string> = { 'provider:dashscope': 'k' };

function makeSettings(): Settings {
  return settingsSchema.parse({
    modelProviders: [
      {
        id: 'dashscope',
        vendor: 'dashscope',
        name: '阿里云百炼',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        enabled: true,
        models: [],
      },
    ],
    capabilityModels: {
      embedding: null,
      rerank: { provider: 'dashscope', model: 'gte-rerank-v2' },
      multimodal: null,
      asr: null,
      tts: null,
    },
  });
}

interface Harness {
  service: MediaService;
  rows: UsageRecordInput[];
  requests: Array<{
    query: string;
    documents: string[];
    top_n?: number;
    model: string;
  }>;
  settings: Settings;
}

function setup(fetchImpl: typeof fetch): Harness {
  const settings = makeSettings();
  const rows: UsageRecordInput[] = [];
  const requests: Harness['requests'] = [];
  const recorder = {
    record: (input: UsageRecordInput) => {
      rows.push(input);
      return Promise.resolve();
    },
  } as unknown as Pick<UsageService, 'record'>;
  const service = new MediaService({
    settings: { get: () => settings } as unknown as SettingsService,
    secrets: {
      getValue: (name: string) => KEYS[name] ?? null,
      hasValue: (name: string) => name in KEYS,
      names: () => Object.keys(KEYS),
      registerRedactValue: () => {},
    } as unknown as SecretsService,
    logger: LOGGER,
    usage: recorder as UsageService,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        model: string;
        input: { query: string; documents: string[] };
        parameters: { top_n?: number };
      };
      requests.push({
        query: body.input.query,
        documents: body.input.documents,
        ...(body.parameters.top_n !== undefined ? { top_n: body.parameters.top_n } : {}),
        model: body.model,
      });
      return fetchImpl(url, init);
    }) as typeof fetch,
  });
  return { service, rows, requests, settings };
}

function orderResponse(count: number, usage?: Record<string, unknown>): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({
        output: {
          results: Array.from({ length: count }, (_, rank) => ({
            index: count - 1 - rank,
            relevance_score: 1 - rank * 0.01,
          })),
        },
        ...(usage !== undefined ? { usage } : {}),
      }),
    )) as unknown as typeof fetch;
}

const CTX = { loopType: 'memory' } as const;

describe('MediaService.rerank 成本控制', () => {
  it('截断 query / 每条文档、只送前 20 条文档、top_n 封顶 8（入参再大也一样）', async () => {
    const harness = setup(orderResponse(8));
    const documents = Array.from(
      { length: RERANK_MAX_DOCUMENTS + 5 },
      (_, i) => `${'甲'.repeat(1000)}-${String(i)}`,
    );
    const result = await harness.service.rerank(
      { query: '问'.repeat(5000), documents, topN: 50 },
      CTX,
    );
    expect(harness.requests).toHaveLength(1);
    const sent = harness.requests[0]!;
    expect(sent.query).toHaveLength(RERANK_QUERY_MAX_CHARS);
    expect(sent.documents).toHaveLength(RERANK_MAX_DOCUMENTS);
    for (const doc of sent.documents) expect(doc).toHaveLength(RERANK_DOCUMENT_MAX_CHARS);
    expect(sent.top_n).toBe(RERANK_MAX_TOP_N);
    // 返回的 index 仍指向调用方原始 documents 的下标。
    expect(result.results.map((row) => row.index)).toEqual([7, 6, 5, 4, 3, 2, 1, 0]);
    expect(harness.rows).toHaveLength(1);
  });

  it('省略 topN 时取上限（文档不足 8 条则取文档数）', async () => {
    const harness = setup(orderResponse(3));
    await harness.service.rerank({ query: 'q', documents: ['一', '二', '三'] }, CTX);
    expect(harness.requests.at(-1)!.top_n).toBe(3);

    const second = setup(orderResponse(12));
    await second.service.rerank(
      { query: 'q', documents: Array.from({ length: 12 }, (_, i) => `d${String(i)}`) },
      CTX,
    );
    expect(second.requests.at(-1)!.top_n).toBe(RERANK_MAX_TOP_N);
  });

  it('同一输入命中缓存：不重复请求厂商、不重复记账；改写返回值不污染缓存', async () => {
    const harness = setup(orderResponse(3));
    const input = { query: '相同问题', documents: ['甲', '乙', '丙'], topN: 3 };
    const first = await harness.service.rerank(input, CTX);
    expect(harness.requests).toHaveLength(1);
    expect(harness.rows).toHaveLength(1);

    first.results[0]!.score = -1;
    const second = await harness.service.rerank(input, CTX);
    expect(harness.requests).toHaveLength(1);
    expect(harness.rows).toHaveLength(1);
    expect(second.results[0]).toEqual({ index: 2, score: 1 });
    // 缓存命中不带 usage（未发生厂商调用）。
    expect(second.usage).toBeUndefined();
    expect(harness.service.rerankCacheStats()).toMatchObject({ size: 1, hits: 1, misses: 1 });

    // 候选正文变化（条数与顺序不变）必须换键，不能复用旧排序。
    await harness.service.rerank({ ...input, documents: ['甲', '乙改了', '丙'] }, CTX);
    expect(harness.requests).toHaveLength(2);

    // 换模型 / 换端点（baseUrl）同样换键。
    harness.settings.capabilityModels.rerank = { provider: 'dashscope', model: 'qwen3.7-text-rerank' };
    await harness.service.rerank(input, CTX);
    expect(harness.requests).toHaveLength(3);
    expect(harness.requests.at(-1)!.model).toBe('qwen3.7-text-rerank');
    harness.settings.modelProviders[0]!.baseUrl = 'https://ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    await harness.service.rerank(input, CTX);
    expect(harness.requests).toHaveLength(4);

    harness.service.clearRerankCache();
    expect(harness.service.rerankCacheStats()).toEqual({ size: 0, hits: 0, misses: 0, evictions: 0 });
    await harness.service.rerank(input, CTX);
    expect(harness.requests).toHaveLength(5);
  });

  it('同 key 并发请求合流为一次厂商调用、只记一次账', async () => {
    let release: (() => void) | null = null;
    let fetches = 0;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = (async () => {
      fetches += 1;
      await gate;
      return new Response(
        JSON.stringify({
          output: {
            results: [
              { index: 1, relevance_score: 0.9 },
              { index: 0, relevance_score: 0.1 },
            ],
          },
        }),
      );
    }) as unknown as typeof fetch;
    const harness = setup(fetchImpl);
    const input = { query: '并发问题', documents: ['甲', '乙', '丙'], topN: 2 };
    const pending = [
      harness.service.rerank(input, CTX),
      harness.service.rerank(input, CTX),
      harness.service.rerank(input, CTX),
    ];
    await new Promise((resolve) => setTimeout(resolve, 10));
    release!();
    const results = await Promise.all(pending);
    expect(fetches).toBe(1);
    expect(harness.rows).toHaveLength(1);
    for (const result of results) {
      expect(result.results.map((row) => row.index)).toEqual([1, 0]);
    }
    // 并发结束后再来一次 → 命中缓存。
    await harness.service.rerank(input, CTX);
    expect(fetches).toBe(1);
    expect(harness.service.rerankCacheStats()).toMatchObject({ hits: 1 });
  });

  it('失败的调用不写缓存也不卡住后续请求', async () => {
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      if (call === 1) return new Response('boom', { status: 500 });
      return new Response(
        JSON.stringify({ output: { results: [{ index: 0, relevance_score: 1 }] } }),
      );
    }) as unknown as typeof fetch;
    const harness = setup(fetchImpl);
    const input = { query: 'q', documents: ['甲', '乙'], topN: 1 };
    await expect(harness.service.rerank(input, CTX)).rejects.toBeDefined();
    expect(harness.rows).toHaveLength(0);
    const ok = await harness.service.rerank(input, CTX);
    expect(ok.results).toEqual([{ index: 0, score: 1 }]);
    expect(call).toBe(2);
    expect(harness.rows).toHaveLength(1);
  });

  it('usage：优先 total_tokens，total_tokens 为 0 时退回 input_tokens', async () => {
    const withTotal = setup(orderResponse(1, { total_tokens: 321, input_tokens: 300 }));
    await withTotal.service.rerank({ query: 'q', documents: ['甲'], topN: 1 }, CTX);
    expect(withTotal.rows[0]).toMatchObject({ loopType: 'memory', inputTokens: 321, outputTokens: 0 });

    const zeroTotal = setup(orderResponse(1, { total_tokens: 0, input_tokens: 110 }));
    await zeroTotal.service.rerank({ query: 'q', documents: ['甲'], topN: 1 }, CTX);
    expect(zeroTotal.rows[0]).toMatchObject({ inputTokens: 110 });

    const noUsage = setup(orderResponse(1));
    await noUsage.service.rerank({ query: 'q', documents: ['甲'], topN: 1 }, CTX);
    expect(noUsage.rows[0]).toMatchObject({ inputTokens: 0, outputTokens: 0 });
  });
});
