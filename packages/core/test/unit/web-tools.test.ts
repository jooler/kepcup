import { beforeEach, describe, expect, it } from 'vitest';
import { AppError, maskApiKey } from '@kepcup/shared';
import { resetKeyPoolCursor } from '../../src/domain/key-pool.js';
import { WEB_SEARCH_ADAPTERS } from '../../src/search/adapters.js';
import {
  SearchService,
  assertNoPrivateAddress,
  htmlToText,
  isPrivateAddress,
} from '../../src/search/service.js';
import { buildWebTools } from '../../src/tools/web-tools.js';
import type { ToolContext } from '../../src/agent/types.js';
import type { CoreLogger } from '../../src/infra/logger.js';

/**
 * 联网检索（docs/design/21-web-search.md，D62）：三家适配器归一结果、
 * SearchService 的配置解析与 web_fetch 的 SSRF/文本化防护、web 工具的
 * SETUP_REQUIRED 语义。fetch 一律注入，不发真实网络请求。
 */

const logger = { info: () => {}, warn: () => {}, error: () => {} } as unknown as CoreLogger;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('检索适配器归一', () => {
  it('tavily：Authorization 头 + results 归一', async () => {
    let seenInit: RequestInit | undefined;
    const hits = await WEB_SEARCH_ADAPTERS.tavily.search(
      {
        apiKey: 'k-tavily',
        logger,
        fetchImpl: async (url, init) => {
          seenInit = init;
          expect(String(url)).toContain('api.tavily.com/search');
          return jsonResponse({
            results: [
              { title: 'A', url: 'https://a.example', content: '正文A' },
              { url: 'https://b.example', content: '正文B' },
              { title: '无链接', url: '', content: '' },
            ],
          });
        },
      },
      'q',
      5,
    );
    expect((seenInit?.headers as Record<string, string>).Authorization).toBe('Bearer k-tavily');
    expect(hits).toHaveLength(2);
    expect(hits[0]).toEqual({ title: 'A', url: 'https://a.example', snippet: '正文A' });
    expect(hits[1]!.title).toBe('https://b.example');
  });

  it('brave：X-Subscription-Token 头 + web.results 归一', async () => {
    let seenInit: RequestInit | undefined;
    const hits = await WEB_SEARCH_ADAPTERS.brave.search(
      {
        apiKey: 'k-brave',
        logger,
        fetchImpl: async (_url, init) => {
          seenInit = init;
          return jsonResponse({
            web: { results: [{ title: 'B', url: 'https://b', description: 'd' }] },
          });
        },
      },
      'q',
      5,
    );
    expect((seenInit?.headers as Record<string, string>)['X-Subscription-Token']).toBe('k-brave');
    expect(hits[0]).toEqual({ title: 'B', url: 'https://b', snippet: 'd' });
  });

  it('bocha：Bearer 头 + data.webPages.value 归一（summary 优先）', async () => {
    const hits = await WEB_SEARCH_ADAPTERS.bocha.search(
      {
        apiKey: 'k-bocha',
        logger,
        fetchImpl: async () =>
          jsonResponse({
            data: {
              webPages: {
                value: [{ name: 'C', url: 'https://c', summary: '摘要', snippet: '片段' }],
              },
            },
          }),
      },
      'q',
      5,
    );
    expect(hits[0]).toEqual({ title: 'C', url: 'https://c', snippet: '摘要' });
  });
});

/** 内存版密钥表：只实现 SearchService / key 池用到的方法。 */
function fakeSecrets(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    names: async (): Promise<string[]> => [...store.keys()].sort(),
    hasValue: async (name: string): Promise<boolean> => store.has(name),
    getValue: async (name: string): Promise<string | null> => store.get(name) ?? null,
    setValue: async (name: string, value: string): Promise<void> => {
      store.set(name, value);
    },
    removeValue: async (name: string): Promise<void> => {
      store.delete(name);
    },
    registerRedactValue: (_value: string): void => {},
  };
}

function makeService(options: {
  provider: 'tavily' | 'brave' | 'bocha' | null;
  key?: string | null;
  /** 直接预置的密钥槽位（测多 Key / 旧配置）；缺省用 `key` 写旧格式纯文本槽位。 */
  secrets?: Record<string, string>;
  fetchImpl?: typeof fetch;
}): SearchService {
  const initial =
    options.secrets ??
    (options.key != null && options.provider !== null
      ? { [`websearch:${options.provider}`]: options.key }
      : {});
  return new SearchService({
    settings: { get: () => ({ webSearch: { provider: options.provider } }) } as never,
    secrets: fakeSecrets(initial) as never,
    logger,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });
}

/** 带可控密钥表句柄的 SearchService（多 Key 池测试用：直接看落盘槽位）。 */
function makeServiceWithSecrets(options: {
  provider: 'tavily' | 'brave' | 'bocha' | null;
  secrets?: Record<string, string>;
  fetchImpl?: typeof fetch;
}) {
  const secrets = fakeSecrets(options.secrets ?? {});
  const service = new SearchService({
    settings: { get: () => ({ webSearch: { provider: options.provider } }) } as never,
    secrets: secrets as never,
    logger,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });
  return { service, secrets };
}

/** 从 tavily 请求的 Authorization 头里取出本次使用的 Key。 */
function bearKey(init: RequestInit | undefined): string {
  const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
  return auth.replace(/^Bearer /, '');
}

describe('SearchService', () => {
  it('未配置供应商 → CAPABILITY_NOT_CONFIGURED；缺 key → PROVIDER_AUTH_FAILED', async () => {
    await expect(makeService({ provider: null }).search('q')).rejects.toMatchObject({
      code: 'CAPABILITY_NOT_CONFIGURED',
    });
    await expect(makeService({ provider: 'tavily', key: null }).search('q')).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_FAILED',
    });
  });

  it('web_fetch：html 剥标签取正文并截断；json 原文', async () => {
    const service = makeService({
      provider: 'tavily',
      key: 'k',
      fetchImpl: (async (url: string) => {
        if (String(url).endsWith('.json')) return jsonResponse({ a: 1 });
        return new Response(
          '<html><head><style>x{}</style></head><body><script>evil()</script><h1>标题</h1><p>段落一</p><p>段落二</p></body></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }) as typeof fetch,
    });
    const html = await service.fetchPage('https://example.com/page');
    expect(html).toContain('标题');
    expect(html).toContain('段落一');
    expect(html).not.toContain('evil');
    expect(html).not.toContain('<');
    const json = await service.fetchPage('https://example.com/page.json');
    expect(json).toContain('"a":1');
  });

  it('web_fetch：二进制内容拒绝；私网地址拒绝；重定向目标复检', async () => {
    const service = makeService({
      provider: 'tavily',
      key: 'k',
      fetchImpl: (async (url: string) => {
        if (String(url) === 'https://files.example/x.pdf') {
          return new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { 'content-type': 'application/pdf' },
          });
        }
        if (String(url) === 'https://hop.example/x') {
          return new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1:8080/' },
          });
        }
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
      }) as typeof fetch,
    });
    await expect(service.fetchPage('https://files.example/x.pdf')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(service.fetchPage('http://127.0.0.1:8080/')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(service.fetchPage('https://hop.example/x')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(service.fetchPage('ftp://example.com/x')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('isPrivateAddress 覆盖 IPv4/IPv6 保留段与云元数据', () => {
    for (const address of [
      '10.0.0.1',
      '127.0.0.1',
      '192.168.1.1',
      '172.16.0.1',
      '172.31.255.1',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
      'fe80::1',
      'fd00::1',
      '::ffff:10.0.0.1',
    ]) {
      expect(isPrivateAddress(address)).toBe(true);
    }
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) {
      expect(isPrivateAddress(address)).toBe(false);
    }
  });

  it('assertNoPrivateAddress：私网拒绝且信息带固定前缀（fetchPage 靠它还原 cause），公网放行', () => {
    expect(() =>
      assertNoPrivateAddress([{ address: '8.8.8.8' }, { address: '2606:4700::1111' }]),
    ).not.toThrow();
    try {
      assertNoPrivateAddress([{ address: '8.8.8.8' }, { address: '169.254.169.254' }]);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as Error).message).toBe('拒绝访问内网/保留地址：169.254.169.254');
    }
  });

  it('test：成功返回条数与耗时；失败返回错误说明', async () => {
    const ok = makeService({
      provider: 'tavily',
      fetchImpl: (async () => jsonResponse({ results: [{ url: 'https://a' }] })) as typeof fetch,
    });
    expect(await ok.test('tavily', 'k')).toMatchObject({ ok: true, resultCount: 1 });
    const bad = makeService({
      provider: 'tavily',
      fetchImpl: (async () => jsonResponse({ error: 'nope' }, 401)) as typeof fetch,
    });
    const result = await bad.test('tavily', 'k');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('401');
  });
});

describe('SearchService 多 Key 池', () => {
  beforeEach(() => {
    resetKeyPoolCursor('websearch:tavily');
    resetKeyPoolCursor('websearch:brave');
    resetKeyPoolCursor('websearch:bocha');
  });

  it('旧单 Key 配置（槽位里是纯文本）直接按一条启用条目读出并可用', async () => {
    const { service } = makeServiceWithSecrets({
      provider: 'tavily',
      secrets: { 'websearch:tavily': 'tvly-legacy-1111' },
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        expect(bearKey(init)).toBe('tvly-legacy-1111');
        return jsonResponse({ results: [{ title: 'A', url: 'https://a', content: 'c' }] });
      }) as typeof fetch,
    });
    const hits = await service.search('q');
    expect(hits).toHaveLength(1);
    const states = await service.keys();
    expect(states.find((state) => state.provider === 'tavily')).toEqual({
      provider: 'tavily',
      hasKey: true,
      keyPreviews: [{ mask: maskApiKey('tvly-legacy-1111'), enabled: true }],
    });
    // 列表只回掩码，任何预览都不含明文。
    expect(JSON.stringify(states)).not.toContain('tvly-legacy-1111');
  });

  it('多个启用 Key 之间轮询；停用的 Key 被跳过；全部停用 → PROVIDER_AUTH_FAILED', async () => {
    const used: string[] = [];
    const { service } = makeServiceWithSecrets({
      provider: 'tavily',
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        used.push(bearKey(init));
        return jsonResponse({ results: [{ title: 'A', url: 'https://a', content: 'c' }] });
      }) as typeof fetch,
    });
    await service.addKey('tavily', 'k-1');
    await service.addKey('tavily', 'k-2');
    await service.addKey('tavily', 'k-3');
    // 停用第二条：轮询只在 k-1 / k-3 之间。
    await service.setKeyMeta('tavily', 1, { enabled: false });

    await service.search('q1');
    await service.search('q2');
    await service.search('q3');
    await service.search('q4');
    expect(used).toEqual(['k-1', 'k-3', 'k-1', 'k-3']);

    // 全部停用：明确失败（不回退到任何 Key）。
    await service.setKeyMeta('tavily', 0, { enabled: false });
    await service.setKeyMeta('tavily', 2, { enabled: false });
    await expect(service.search('q')).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_FAILED',
      message: expect.stringContaining('全部停用'),
    });
    const states = await service.keys();
    expect(states.find((state) => state.provider === 'tavily')?.hasKey).toBe(false);
  });

  it('单条 Key 失败时自动切换下一条启用的 Key；全部失败抛出最后一次错误', async () => {
    const tried: string[] = [];
    const { service } = makeServiceWithSecrets({
      provider: 'tavily',
      secrets: { 'websearch:tavily': 'k-bad' },
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const key = bearKey(init);
        tried.push(key);
        if (key === 'k-bad') return jsonResponse({ error: 'unauthorized' }, 401);
        return jsonResponse({ results: [{ title: 'B', url: 'https://b', content: 'c' }] });
      }) as typeof fetch,
    });
    await service.addKey('tavily', 'k-good');

    const hits = await service.search('q');
    expect(hits[0]?.url).toBe('https://b');
    expect(tried).toEqual(['k-bad', 'k-good']);

    // 两条都失败：每条最多试一次，抛出最后一个错误。
    resetKeyPoolCursor('websearch:tavily');
    const allBadTried: string[] = [];
    const { service: bad } = makeServiceWithSecrets({
      provider: 'tavily',
      secrets: { 'websearch:tavily': 'k-a' },
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        allBadTried.push(bearKey(init));
        return jsonResponse({ error: 'rate limited' }, 429);
      }) as typeof fetch,
    });
    await bad.addKey('tavily', 'k-b');
    await expect(bad.search('q')).rejects.toThrow(/429/);
    expect(allBadTried).toEqual(['k-a', 'k-b']);
  });

  it('并发调用各自按局部顺序尝试每条启用 Key（不重复、不遗漏）', async () => {
    const tried: Array<{ query: string; key: string }> = [];
    const { service } = makeServiceWithSecrets({
      provider: 'tavily',
      secrets: { 'websearch:tavily': 'k-1' },
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const query = (JSON.parse(String(init?.body ?? '{}')) as { query?: string }).query ?? '';
        tried.push({ query, key: bearKey(init) });
        return jsonResponse({ error: 'rate limited' }, 429);
      }) as typeof fetch,
    });
    await service.addKey('tavily', 'k-2');

    const results = await Promise.allSettled([service.search('q1'), service.search('q2')]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    for (const query of ['q1', 'q2']) {
      const keys = tried.filter((row) => row.query === query).map((row) => row.key);
      expect(keys).toHaveLength(2);
      expect(new Set(keys)).toEqual(new Set(['k-1', 'k-2']));
    }
  });

  it('addKey 去重；removeKeyAt 重编号且保留标注；setKey 整体替换清空标注', async () => {
    const { service } = makeServiceWithSecrets({ provider: 'brave' });
    await service.addKey('brave', 'b-1');
    await service.addKey('brave', 'b-1');
    await service.addKey('brave', 'b-2');
    await service.addKey('brave', 'b-3');
    await service.setKeyMeta('brave', 1, { alias: '备用', enabled: false });

    expect((await service.keys()).find((state) => state.provider === 'brave')?.keyPreviews).toEqual(
      [
        { mask: maskApiKey('b-1'), enabled: true },
        { mask: maskApiKey('b-2'), alias: '备用', enabled: false },
        { mask: maskApiKey('b-3'), enabled: true },
      ],
    );

    await service.removeKeyAt('brave', 0);
    expect((await service.keys()).find((state) => state.provider === 'brave')?.keyPreviews).toEqual(
      [
        { mask: maskApiKey('b-2'), alias: '备用', enabled: false },
        { mask: maskApiKey('b-3'), enabled: true },
      ],
    );
    await expect(service.removeKeyAt('brave', 9)).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // setKey = 整体替换为单 Key（标注重置）。
    await service.setKey('brave', 'b-fresh');
    expect((await service.keys()).find((state) => state.provider === 'brave')?.keyPreviews).toEqual(
      [{ mask: maskApiKey('b-fresh'), enabled: true }],
    );

    // removeKey 清空整个池（含追加槽位）。
    await service.addKey('brave', 'b-extra');
    await service.removeKey('brave');
    expect((await service.keys()).find((state) => state.provider === 'brave')).toEqual({
      provider: 'brave',
      hasKey: false,
      keyPreviews: [],
    });
  });

  it('test：keyIndex 只测该条已存 Key（含停用条目）；缺省用首个启用 Key；key 与 keyIndex 互斥', async () => {
    const used: string[] = [];
    const { service } = makeServiceWithSecrets({
      provider: 'bocha',
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        used.push(bearKey(init));
        return jsonResponse({ data: { webPages: { value: [{ name: 'C', url: 'https://c' }] } } });
      }) as typeof fetch,
    });
    await service.addKey('bocha', 'c-1');
    await service.addKey('bocha', 'c-2');
    await service.setKeyMeta('bocha', 0, { enabled: false });

    // 显式测停用的第 0 条：允许。
    expect(await service.test('bocha', undefined, 0)).toMatchObject({ ok: true, resultCount: 1 });
    expect(used).toEqual(['c-1']);

    // 缺省：用首个启用的 Key。
    expect(await service.test('bocha')).toMatchObject({ ok: true });
    expect(used).toEqual(['c-1', 'c-2']);

    // 未保存先测（keyOverride）。
    expect(await service.test('bocha', 'c-unsaved')).toMatchObject({ ok: true });
    expect(used).toEqual(['c-1', 'c-2', 'c-unsaved']);

    // 互斥 / 越界：返回 ok:false 的错误说明，不发请求。
    expect(await service.test('bocha', 'c-x', 0)).toMatchObject({ ok: false });
    expect(await service.test('bocha', undefined, 9)).toMatchObject({ ok: false });
    expect(used).toHaveLength(3);

    // 全部停用 + 无启用 Key：缺省测试给出明确错误。
    await service.setKeyMeta('bocha', 1, { enabled: false });
    expect((await service.test('bocha')).error).toContain('全部停用');
  });
});

describe('web 工具', () => {
  const ctx: ToolContext = {
    identity: { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1', loopType: 'turn' },
    signal: new AbortController().signal,
    terminate: () => {},
    progress: () => {},
  };

  it('web_search：未配置 → SETUP_REQUIRED（orchestrator 据此中断引导设置）', async () => {
    const tools = buildWebTools({
      identity: ctx.identity,
      search: {
        search: async () => {
          throw new AppError('CAPABILITY_NOT_CONFIGURED', '未配置联网检索供应商');
        },
        fetchPage: async () => '',
      },
    });
    const webSearch = tools.find((tool) => tool.name === 'web_search')!;
    const result = await webSearch.execute({ query: 'q' }, ctx);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('SETUP_REQUIRED');
  });

  it('web_search：命中 → <untrusted> 编号结果列表', async () => {
    const tools = buildWebTools({
      identity: ctx.identity,
      search: {
        search: async () => [{ title: 'T', url: 'https://u', snippet: 'S' }],
        fetchPage: async () => '',
      },
    });
    const webSearch = tools.find((tool) => tool.name === 'web_search')!;
    const result = await webSearch.execute({ query: 'q' }, ctx);
    expect(result.ok).toBe(true);
    expect(result.content).toContain('<untrusted>');
    expect(result.content).toContain('https://u');
  });

  it('htmlToText 折叠空白并解常见实体', () => {
    expect(htmlToText('<p>a&nbsp;&amp;&#39;b</p>')).toBe("a &'b");
  });
});
