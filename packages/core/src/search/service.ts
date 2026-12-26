import dns from 'node:dns/promises';
import net from 'node:net';
import { fetch as undiciFetch } from 'undici';
import { AppError, maskApiKey } from '@kepcup/shared';
import type { SettingsService } from '../domain/settings.js';
import type { SecretsService } from '../domain/secrets.js';
import type { CoreLogger } from '../infra/logger.js';
import {
  addKeyPoolEntry,
  keyPoolAllDisabled,
  keyPoolPreviews,
  readKeyPoolEntries,
  removeKeyPoolEntryAt,
  replaceKeyPoolEntries,
  rotateEnabledKeyPoolEntries,
  updateKeyPoolEntryMeta,
} from '../domain/key-pool.js';
import {
  assertNoPrivateAddress,
  assertNoPrivateDnsAnswer,
  connectRejectionText,
  isPrivateAddress,
  sharedSafeDispatcher,
} from '../infra/safe-dispatcher.js';
import {
  webSearchProviderSchema,
  type WebSearchKeyState,
  type WebSearchProviderId,
} from '@kepcup/shared';
import { WEB_SEARCH_ADAPTERS, type SearchHit } from './adapters.js';

/**
 * 联网检索网关（docs/design/21-web-search.md，D62）：web_search 按用户配置的
 * 供应商路由（settings.webSearch + 该供应商的多 Key 池——槽位
 * `websearch:{provider}` / `websearch:{provider}:key:{NNNN}`，旧单 Key 纯文本
 * 值直接按一条启用条目读出）；调用时在启用中的 Key 间轮询，单条失败自动换
 * 下一条。web_fetch 独立可用并自带 SSRF 防护（先行 URL 校验 + 连接时逐跳
 * 校验解析地址，私网/元数据拒绝；重定向逐跳复检；体量与超时上限）。未配置/
 * 无可用 Key 抛 CAPABILITY_NOT_CONFIGURED / PROVIDER_AUTH_FAILED——orchestrator
 * 的 facade 借此记结构化 setup 需求（内联设置引导）。
 */

/** 某个检索供应商的 Key 池首个槽位 secret 名（追加槽位由 key-pool 派生）。 */
function keyPoolBase(provider: WebSearchProviderId): string {
  return `websearch:${provider}`;
}

const FETCH_MAX_BYTES = 3_000_000;
const FETCH_TIMEOUT_MS = 20_000;
const FETCH_TEXT_MAX_CHARS = 50_000;
const MAX_REDIRECTS = 5;

/** fetchPage 的请求形态（global fetch 与注入的测试实现都满足）。 */
type FetchPageImpl = (
  url: string,
  init: { signal?: AbortSignal; redirect: 'manual'; headers: Record<string, string> },
) => Promise<Response>;

export class SearchService {
  readonly #settings: SettingsService;
  readonly #secrets: SecretsService;
  readonly #logger: CoreLogger;

  constructor(deps: {
    settings: SettingsService;
    secrets: SecretsService;
    logger: CoreLogger;
    fetchImpl?: typeof fetch;
  }) {
    this.#settings = deps.settings;
    this.#secrets = deps.secrets;
    this.#logger = deps.logger;
    if (deps.fetchImpl !== undefined) this.#fetchImpl = deps.fetchImpl;
  }

  #fetchImpl?: typeof fetch;

  /** 默认通道：undici fetch 挂连接校验 dispatcher（fetchImpl 注入时不走）。 */
  #guardedFetch: FetchPageImpl = (url, init) =>
    undiciFetch(url, {
      ...init,
      dispatcher: sharedSafeDispatcher(),
    }) as unknown as Promise<Response>;

  async #provider(): Promise<WebSearchProviderId> {
    const provider = (await this.#settings.get()).webSearch.provider;
    if (provider === null) {
      throw new AppError('CAPABILITY_NOT_CONFIGURED', '未配置联网检索供应商');
    }
    return provider;
  }

  /** 检索供应商是否已选择（key 是否有效由调用/测试判断）。 */
  async isConfigured(): Promise<boolean> {
    return (await this.#settings.get()).webSearch.provider !== null;
  }

  /**
   * 三个检索供应商的已存 Key 状态（掩码 + 标注，明文不出 core）：
   * 设置页的 Key 池列表用。
   */
  async keys(): Promise<WebSearchKeyState[]> {
    return await Promise.all(
      webSearchProviderSchema.options.map(async (provider) => {
        const entries = await readKeyPoolEntries(this.#secrets, keyPoolBase(provider));
        return {
          provider,
          hasKey: entries.some((entry) => entry.enabled),
          keyPreviews: keyPoolPreviews(entries),
        };
      }),
    );
  }

  /** 整体替换某供应商的 Key 池为单个 Key（websearch.setKey；标注重置）。 */
  async setKey(provider: WebSearchProviderId, key: string): Promise<void> {
    await replaceKeyPoolEntries(this.#secrets, keyPoolBase(provider), [{ key, enabled: true }]);
  }

  /** 追加一个 Key（同一供应商多 Key 轮流使用）；已存在相同值时不重复写入。 */
  async addKey(provider: WebSearchProviderId, key: string): Promise<void> {
    await addKeyPoolEntry(this.#secrets, keyPoolBase(provider), key);
  }

  /** 按下标删除一个 Key（其余条目重新编号，标注保留）；下标非法时报 INVALID_INPUT。 */
  async removeKeyAt(provider: WebSearchProviderId, index: number): Promise<void> {
    await removeKeyPoolEntryAt(this.#secrets, keyPoolBase(provider), index);
  }

  /** 更新单个 Key 的标注（别名 / 启停）；其余条目不动。 */
  async setKeyMeta(
    provider: WebSearchProviderId,
    index: number,
    patch: { alias?: string; enabled?: boolean },
  ): Promise<void> {
    await updateKeyPoolEntryMeta(this.#secrets, keyPoolBase(provider), index, patch);
  }

  /** 清除某供应商的全部 Key（websearch.removeKey：含追加槽位）。 */
  async removeKey(provider: WebSearchProviderId): Promise<void> {
    await replaceKeyPoolEntries(this.#secrets, keyPoolBase(provider), []);
  }

  async search(query: string, maxResults = 6, signal?: AbortSignal): Promise<SearchHit[]> {
    const provider = await this.#provider();
    const adapter = WEB_SEARCH_ADAPTERS[provider];
    const base = keyPoolBase(provider);
    const entries = await readKeyPoolEntries(this.#secrets, base);
    if (entries.length === 0) {
      throw new AppError('PROVIDER_AUTH_FAILED', `未配置 ${provider} 的 API key`);
    }
    if (keyPoolAllDisabled(entries)) {
      throw new AppError(
        'PROVIDER_AUTH_FAILED',
        `检索供应商 ${provider} 的 API Key 已全部停用（启用至少一个后再试）`,
      );
    }
    const limit = Math.max(1, Math.min(8, maxResults));
    // 轮询 + 失败切换：调用开始时同步取好本次要尝试的启用 Key 顺序（轮询起点
    // 由游标决定并前进一格，余下按存储顺序环形展开），失败依次试下一条；每条
    // 最多试一次，全部失败抛出最后一次错误。顺序在调用内固定，并发调用不会
    // 交错推进共享游标导致重复尝试 / 漏试。
    const candidates = rotateEnabledKeyPoolEntries(entries, base);
    let lastError: unknown;
    for (const [attempt, entry] of candidates.entries()) {
      try {
        const hits = await adapter.search(
          { apiKey: entry.key, logger: this.#logger, fetchImpl: this.#fetchImpl },
          query,
          limit,
          signal,
        );
        this.#logger.info(
          {
            provider,
            query: query.slice(0, 100),
            hits: hits.length,
            keyMask: maskApiKey(entry.key),
          },
          'web search',
        );
        return hits;
      } catch (error) {
        lastError = error;
        // 只记掩码，绝不落明文 Key。
        this.#logger.warn(
          {
            provider,
            keyMask: maskApiKey(entry.key),
            error:
              error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
            attempt: attempt + 1,
            enabledKeys: candidates.length,
          },
          'web search key failed',
        );
        // 调用方已取消：不再切到下一条 Key。
        if (signal?.aborted === true) break;
      }
    }
    throw lastError ?? new AppError('PROVIDER_AUTH_FAILED', `未配置 ${provider} 的可用 API key`);
  }

  /**
   * 抓取 URL 并文本化：text/* 与 JSON 原文截断，text/html 剥标签取正文；
   * 二进制一律拒绝（引导走浏览器工具或技能下载）。
   */
  async fetchPage(rawUrl: string, signal?: AbortSignal): Promise<string> {
    let url = await this.#validateUrl(rawUrl);
    // 超时覆盖整次抓取（含重定向各跳与 body 读取）；调用方的取消信号（如工具
    // 的 ctx.signal）与之合并——此前 signal 存在时 20s 上限不生效，慢速服务
    // 器可把工具挂到用户手动取消为止。
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const fetchSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    const fetchImpl: FetchPageImpl = this.#fetchImpl ?? this.#guardedFetch;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          signal: fetchSignal,
          redirect: 'manual',
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; KepCup/1.0; +https://kepcup.app)',
            Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.1',
          },
        });
      } catch (error) {
        const rejection = connectRejectionText(error);
        if (rejection !== null) throw new AppError('INVALID_INPUT', rejection);
        if (error instanceof DOMException && error.name === 'TimeoutError') {
          throw new AppError('INVALID_INPUT', `抓取超时（${FETCH_TIMEOUT_MS / 1000}s 上限）`);
        }
        throw error;
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (location === null)
          throw new AppError('INVALID_INPUT', `重定向缺少目标（HTTP ${response.status}）`);
        url = await this.#validateUrl(new URL(location, url).toString());
        continue;
      }
      if (!response.ok) {
        throw new AppError('INVALID_INPUT', `抓取失败（HTTP ${response.status}）`);
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (
        !/^(text\/|application\/(json|xml|javascript|x-yaml))/i.test(
          contentType.split(';')[0] ?? '',
        )
      ) {
        throw new AppError(
          'INVALID_INPUT',
          `不支持的内容类型（${contentType || '未知'}）：二进制文件请用浏览器工具或技能下载后处理`,
        );
      }
      const declared = Number(response.headers.get('content-length') ?? '0');
      if (declared > FETCH_MAX_BYTES) {
        throw new AppError('INVALID_INPUT', '页面超过 3MB 体积上限');
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > FETCH_MAX_BYTES) {
        throw new AppError('INVALID_INPUT', '页面超过 3MB 体积上限');
      }
      const text = buffer.toString('utf8');
      const isHtml = /text\/html/i.test(contentType);
      const body = isHtml ? htmlToText(text) : text;
      return body.length > FETCH_TEXT_MAX_CHARS
        ? `${body.slice(0, FETCH_TEXT_MAX_CHARS)}\n[内容已截断]`
        : body;
    }
    throw new AppError('INVALID_INPUT', `重定向超过 ${MAX_REDIRECTS} 跳`);
  }

  /**
   * SSRF 防护：仅 http/https；IP 字面量全量拒绝（含基准测试段——fake-ip 只出现在
   * 解析结果里，从不合法出现在 URL 里），域名的 DNS 解析结果只拒绝真实私网/
   * 保留段、放行代理 fake-ip 约定段 198.18.0.0/15（见 infra/safe-dispatcher.ts）；
   * 重定向由调用方逐跳重新走本检查。
   */
  async #validateUrl(rawUrl: string): Promise<string> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new AppError('INVALID_INPUT', `URL 无法解析：${rawUrl.slice(0, 200)}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new AppError('INVALID_INPUT', '只支持 http/https 地址');
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(hostname) !== 0) {
      try {
        assertNoPrivateAddress([{ address: hostname }]);
      } catch (error) {
        throw new AppError('INVALID_INPUT', (error as Error).message);
      }
      return url.toString();
    }
    let addresses: string[];
    try {
      addresses = (await dns.lookup(hostname, { all: true })).map((entry) => entry.address);
    } catch {
      throw new AppError('INVALID_INPUT', `域名无法解析：${hostname}`);
    }
    try {
      assertNoPrivateDnsAnswer(addresses.map((address) => ({ address })));
    } catch (error) {
      throw new AppError('INVALID_INPUT', (error as Error).message);
    }
    return url.toString();
  }

  /**
   * 连通性测试（设置页与设置卡共用）：一次最小真实查询。
   * - `keyOverride`：未保存先测（不落库），与 `keyIndex` 互斥；
   * - `keyIndex`：只测该下标的已存 Key（停用的 Key 也允许显式测试）；
   * - 两者都缺省：用已存 Key 池里首个启用的 Key。
   */
  async test(
    provider: WebSearchProviderId,
    keyOverride?: string,
    keyIndex?: number,
  ): Promise<{ ok: boolean; resultCount?: number; elapsedMs: number; error: string | null }> {
    const started = Date.now();
    try {
      let key: string | null;
      if (keyOverride !== undefined && keyOverride.length > 0) {
        if (keyIndex !== undefined) {
          return {
            ok: false,
            elapsedMs: Date.now() - started,
            error: 'keyOverride 与 keyIndex 不能同时指定',
          };
        }
        key = keyOverride;
      } else {
        const entries = await readKeyPoolEntries(this.#secrets, keyPoolBase(provider));
        if (keyIndex !== undefined) {
          const entry = entries[keyIndex];
          if (entry === undefined) {
            return {
              ok: false,
              elapsedMs: Date.now() - started,
              error: `API Key #${keyIndex} 不存在`,
            };
          }
          key = entry.key;
        } else {
          const entry = entries.find((candidate) => candidate.enabled);
          if (entry === undefined) {
            return {
              ok: false,
              elapsedMs: Date.now() - started,
              error: keyPoolAllDisabled(entries) ? 'API Key 已全部停用' : '未配置 API key',
            };
          }
          key = entry.key;
        }
      }
      const hits = await WEB_SEARCH_ADAPTERS[provider].search(
        { apiKey: key, logger: this.#logger, fetchImpl: this.#fetchImpl },
        'test',
        1,
      );
      return { ok: true, resultCount: hits.length, elapsedMs: Date.now() - started, error: null };
    } catch (error) {
      return {
        ok: false,
        elapsedMs: Date.now() - started,
        error: error instanceof Error ? error.message.slice(0, 500) : String(error),
      };
    }
  }
}

// SSRF 判定已抽到 infra/safe-dispatcher.ts；此处再导出以保持原有导入路径。
export { assertNoPrivateAddress, isPrivateAddress };

/** HTML → 正文文本：去 script/style、块级标签换行、剥标签、解常见实体。 */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote|pre)>/gi, '\n')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
