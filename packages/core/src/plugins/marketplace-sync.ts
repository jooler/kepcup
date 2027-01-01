import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  AppError,
  PLUGIN_MARKET_SEARCH_LIMIT_DEFAULT,
  PLUGIN_INDEX_FILE,
  PLUGIN_INDEX_INITIAL_DELAY_MS,
  PLUGIN_INDEX_MAX_BYTES,
  PLUGIN_INDEX_RETRY_MS,
  PLUGIN_INDEX_SIG_FILE,
  PLUGIN_INDEX_SIG_MAX_BYTES,
  PLUGIN_INDEX_STALE_AFTER_MS,
  PLUGIN_INDEX_SYNC_INTERVAL_MS,
  PLUGIN_INDEX_SYNC_JITTER_RATIO,
  pluginIndexEntrySchema,
  pluginIndexSchema,
  pluginIndexSearchResponseSchema,
  type PluginIndexEntry,
  type PluginIndexRevoked,
  type PluginIndex,
  type PluginMarketStatus,
  type IndexPublicKey,
  type PluginsPackageProgressPayload,
} from '@kepcup/shared';
import {
  PLUGIN_CONTAINER_MAX_OVERHEAD_BYTES,
  PLUGIN_CONTAINER_HEADER_SIZE,
  PLUGIN_CONTAINER_TAG_SIZE,
  PLUGIN_CONTAINER_DEFAULT_CHUNK_SIZE,
} from '@kepcup/shared/plugin-container';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import { SignedIndexSync } from '../infra/signed-index.js';
import { compareConnectorVersions } from '../apps/connector-utils.js';
import { isSafeDirectoryRemoteUrl } from '@kepcup/shared';
import { satisfiesRange } from '../apps/mcpb/manifest.js';
import type { IndexFetch } from '../infra/signed-index.js';
import { decryptContainerFile } from './container-decrypt.js';

/** 签名索引抓取函数形态（`infra/signed-index.ts` 的 `IndexFetch` 别名）。 */
export type DirectoryFetch = IndexFetch;

/**
 * 插件市场索引的客户端（D104 P1-1，设计 51 §6.1）：一条独立的签名索引通道，内部持有
 * `SignedIndexSync<PluginIndex>`（与连接器目录共用验签 / 棘轮 / 缓存机制，节奏常量相同），
 * 上面加了条目层：逐条校验（坏条目单独跳过）、兼容判断、版本挑选、撤销名单、下载缓存。
 *
 * 与通用签名索引机制的边界（任务书明确要求并测试）：
 * - `enabled` 只控制**定时**拉取（`start()` 的定时循环每次 tick 前问一次）；`sync()` 手动
 *   调用不看它——「自动检查更新」关掉时打开市场页仍会同步。
 * - 采纳新索引后会广播 `plugins.marketplace.updated` 与 `plugins.changed`（渲染端刷新
 *   市场视图与已装列表的 `updateAvailable`）。
 *
 * 包下载缓存在 `{packagesDir}/{sha256}.kepcup`（内容寻址、跨端点共享），索引缓存在
 * `{dir}/{indexFile,sigFile,state.json}`：官方 Connect 端点是 `index`（无 sig），自建签名端点
 * 是 `index.json` + `index.json.sig`（每个端点独立，切换端点互不串扰）。
 */

/** 包下载缓存里文件名的后缀。 */
const PACKAGE_SUFFIX = '.kepcup';
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const CLEANUP_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** 下载进度事件的节流间隔（首块与收尾块必发，中间按时钟间隔发）。 */
const PROGRESS_EMIT_INTERVAL_MS = 150;
const DETAIL_TIMEOUT_MS = 20_000;
const UNLOCK_TIMEOUT_MS = 30_000;
const SEARCH_TIMEOUT_MS = 10_000;

export interface MarketplaceSyncEvents {
  emit(name: 'plugins.marketplace.updated', payload: { generatedAt: number | null }): void;
  emit(name: 'plugins.changed', payload: { ids: string[] }): void;
  emit(name: 'plugins.package.progress', payload: PluginsPackageProgressPayload): void;
}

export interface MarketplaceSyncDeps {
  /** 索引缓存目录：`{cacheDir}/plugins-market/{official | custom-<url sha256 前 12>}`。 */
  dir: string;
  /** 包下载缓存目录：`{cacheDir}/plugins`（内容寻址，端点间共享）。 */
  packagesDir: string;
  baseUrl: string;
  keys: readonly IndexPublicKey[];
  /**
   * 索引文件名（拼成 `{baseUrl}/{indexFile}` 并作为缓存文件名）：Connect 官方端点用
   * `index`（`/api/v1/plugins/index`），自建签名端点缺省 `index.json`。
   */
  indexFile?: string;
  /** `custom` 端点的条目 tier 一律封顶 `community`（设计 51 §6.1，Q5）。 */
  endpoint: 'official' | 'custom';
  /**
   * 设计 72 §2.2：官方端点由 Connect 直接下发索引，跳过 `index.json.sig` 与 Ed25519
   * 验签（`generatedAt` 棘轮保留）；自定义端点缺省仍走签名索引。
   */
  unsigned?: boolean;
  /** 索引 / 签名文件的拉取（SSRF 安全）。 */
  fetch: DirectoryFetch;
  /** 包下载用（体积上限更大）；缺省复用 `fetch`。 */
  downloadFetch?: DirectoryFetch;
  /**
   * 仅测试构建（P1-3 的 the plugin-market e2e seam env e2e 缝）放行的回环包下载主机：
   * 命中列表的 `host:port` 视同安全（`isSafeDirectoryRemoteUrl` 只放行 https 公网）。
   */
  testLoopbackHosts?: readonly string[];
  clock: Clock;
  logger: CoreLogger;
  /** 只控制定时拉取（`start()` 的循环）；`sync()` / `entries()` / `download()` 不看它。 */
  enabled?: () => boolean | Promise<boolean>;
  intervalMs?: number;
  retryMs?: number;
  initialDelayMs?: number;
  random?: () => number;
  events: MarketplaceSyncEvents;
  /** 每次采纳新索引（含切换后首拉）后回调（`start.ts` 接注册表的撤销名单）。 */
  onAdopted?: () => void;
}

/** 兼容性结论：null = 兼容；字符串 = 不兼容的原因。 */
type IncompatibleReason = string | null;

/**
 * 下载 / 解锁通道被网络守卫拒绝（`createSafeFetch` 抛的 OAUTH_INSECURE_ENDPOINT /
 * OAUTH_FLOW_FAILED）时翻成带地址与原因的插件错误：插件下载失败不能显示成「授权地址
 * 不安全，已拒绝」，用户需要看出是哪个地址、什么原因。非守卫拒绝返回 null（原样抛出）。
 */
function guardedFetchError(error: unknown, label: string, requestedUrl: string): AppError | null {
  if (!(error instanceof AppError)) return null;
  if (error.code !== 'OAUTH_INSECURE_ENDPOINT' && error.code !== 'OAUTH_FLOW_FAILED') return null;
  const endpoint = redactEndpoint(endpointOf(error) ?? requestedUrl);
  const message =
    error.code === 'OAUTH_INSECURE_ENDPOINT'
      ? `${label} ${endpoint} 被拒绝：${error.message}`
      : `${label} ${endpoint} 下载失败：${error.message}`;
  return new AppError('PLUGIN_INVALID', message, { endpoint });
}

function endpointOf(error: AppError): string | null {
  const details = error.details;
  if (typeof details !== 'object' || details === null) return null;
  const endpoint = (details as { endpoint?: unknown }).endpoint;
  return typeof endpoint === 'string' && endpoint.length > 0 ? endpoint : null;
}

/** 错误里只保留 origin + path，不带 query（预签名地址的 query 可能带令牌）。 */
function redactEndpoint(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '(invalid url)';
  }
}

/** 把文本里出现的 http(s) URL 统一剥成 origin + path（第三方 / 底层错误信息也可能带令牌）。 */
function redactUrlsInText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'`<>]+/g, (raw) => redactEndpoint(raw));
}

function incompatibleOf(
  entry: PluginIndexEntry,
  appVersion: string,
  platform: NodeJS.Platform,
): IncompatibleReason {
  if (entry.platforms !== undefined && !(entry.platforms as readonly string[]).includes(platform)) {
    return `平台不支持（仅 ${entry.platforms.join(' / ')}）`;
  }
  const range = entry.engines?.kepcup;
  if (range === undefined) return null;
  // 开发 / 测试（x.y.z 核心为 0.0.0）跳过引擎校验（README §4.3 的既有约定）。
  if (/^0\.0\.0(?:[-+]|$)/.test(appVersion)) return null;
  if (!satisfiesRange(appVersion, range)) {
    return `需要 KepCup ${range}`;
  }
  return null;
}

export class MarketplaceSync {
  readonly endpoint: 'official' | 'custom';
  readonly baseUrl: string;
  /** 直连（不验签）索引模式（官方 Connect 市场）。 */
  readonly unsigned: boolean;
  readonly #deps: MarketplaceSyncDeps;
  readonly #inner: SignedIndexSync<PluginIndex>;
  readonly #downloadFetch: DirectoryFetch;
  /** 解析后的条目缓存（按内部 revision 失效）；坏条目只跳过不报错。 */
  #parsedRevision = -1;
  #parsedEntries: PluginIndexEntry[] = [];
  #lastRevision: number;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  /** 并发下载同一 sha256 合并。 */
  readonly #downloads = new Map<string, Promise<string>>();
  /**
   * 服务端搜索命中而本地索引没有的条目（按 id 缓存；索引里已有同 id 时以索引为准）。
   * 只存内存：任何一次成功的索引同步（`sync()` 无 error）后全部清空——索引是唯一
   * 事实来源，下架 / 销毁的插件不会再出现在索引里，因此也必须靠清空而不是「索引
   * 覆盖同 id」来移除（被下架的 id 永远命中不了后者）。
   */
  readonly #extraEntries = new Map<string, PluginIndexEntry>();

  constructor(deps: MarketplaceSyncDeps) {
    this.#deps = deps;
    this.endpoint = deps.endpoint;
    this.unsigned = deps.unsigned === true;
    this.baseUrl = deps.baseUrl.replace(/\/+$/, '');
    this.#downloadFetch = deps.downloadFetch ?? deps.fetch;
    this.#inner = new SignedIndexSync({
      dir: deps.dir,
      keys: deps.keys,
      ...(this.unsigned ? { unsigned: true } : {}),
      fetch: deps.fetch,
      clock: deps.clock,
      logger: deps.logger,
      baseUrl: this.baseUrl,
      indexFile: deps.indexFile ?? PLUGIN_INDEX_FILE,
      sigFile: PLUGIN_INDEX_SIG_FILE,
      schema: pluginIndexSchema,
      limits: { maxBytes: PLUGIN_INDEX_MAX_BYTES, maxSigBytes: PLUGIN_INDEX_SIG_MAX_BYTES },
      ...(deps.intervalMs !== undefined ? { intervalMs: deps.intervalMs } : {}),
      ...(deps.retryMs !== undefined ? { retryMs: deps.retryMs } : {}),
      ...(deps.initialDelayMs !== undefined ? { initialDelayMs: deps.initialDelayMs } : {}),
      ...(deps.random !== undefined ? { random: deps.random } : {}),
      // enabled 只控制本类的定时循环（见类注释），不传给内层 —— sync() 恒可联网。
      intervals: {
        sync: PLUGIN_INDEX_SYNC_INTERVAL_MS,
        retry: PLUGIN_INDEX_RETRY_MS,
        jitterRatio: PLUGIN_INDEX_SYNC_JITTER_RATIO,
        initialDelay: PLUGIN_INDEX_INITIAL_DELAY_MS,
        staleAfter: PLUGIN_INDEX_STALE_AFTER_MS,
      },
    });
    this.#lastRevision = this.#inner.revision();
  }

  /** 已验签索引里的全部条目（逐条 schema 校验，坏条目 warn 跳过；custom 封顶 community）。 */
  entries(): PluginIndexEntry[] {
    const revision = this.#inner.revision();
    if (revision !== this.#parsedRevision) {
      this.#parsedEntries = this.#parseEntries();
      this.#parsedRevision = revision;
    }
    return this.#parsedEntries;
  }

  #parseEntries(): PluginIndexEntry[] {
    const index = this.#inner.index();
    const parsed: PluginIndexEntry[] = [];
    /** 索引里已出现的 id：搜索补入的同 id 条目以索引为准（并清掉已过时的额外条目）。 */
    const indexedIds = new Set<string>();
    if (index !== null) {
      for (const [position, raw] of index.entries.entries()) {
        const result = this.#parseEntry(raw, position);
        if (result === null) continue;
        indexedIds.add(result.id);
        if (this.endpoint === 'custom' && result.tier !== 'community') {
          parsed.push({ ...result, tier: 'community' });
          continue;
        }
        parsed.push(result);
      }
    }
    for (const id of [...this.#extraEntries.keys()]) {
      // 索引已覆盖同 id：以索引为准（不重复收录；清空在成功同步时统一做）。
      if (indexedIds.has(id)) continue;
      const extra = this.#extraEntries.get(id);
      if (extra !== undefined) parsed.push(extra);
    }
    return parsed;
  }

  /**
   * 服务端搜索（设计 72 §3.1，仅官方 Connect 端点）：`GET {baseUrl}/search?q=…`。
   * 命中条目逐条校验后并入本地条目视图（`entries()` 能读到，安装 / 更新也能解析），
   * 返回本次命中的条目。网络 / 非 200 / 响应非法只 warn 并返回空数组（不阻断本地搜索）。
   */
  async searchRemote(query: string): Promise<PluginIndexEntry[]> {
    if (this.endpoint !== 'official' || !this.unsigned) return [];
    const q = query.trim();
    if (q.length === 0) return [];
    const url = `${this.baseUrl}/search?q=${encodeURIComponent(q)}&limit=${PLUGIN_MARKET_SEARCH_LIMIT_DEFAULT}`;
    let response: Response;
    try {
      response = await this.#deps.fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
      });
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'marketplace search failed',
      );
      return [];
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      this.#deps.logger.warn({ status: response.status }, 'marketplace search failed');
      return [];
    }
    let json: unknown;
    try {
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > PLUGIN_INDEX_MAX_BYTES) {
        this.#deps.logger.warn({}, 'marketplace search response too large');
        return [];
      }
      json = JSON.parse(text);
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'marketplace search response invalid',
      );
      return [];
    }
    const parsed = pluginIndexSearchResponseSchema.safeParse(json);
    if (!parsed.success) {
      this.#deps.logger.warn(
        { issue: parsed.error.issues[0]?.message ?? 'invalid' },
        'marketplace search response invalid',
      );
      return [];
    }
    const hits: PluginIndexEntry[] = [];
    for (const [position, raw] of parsed.data.entries.entries()) {
      const entry = this.#parseEntry(raw, position);
      if (entry === null) continue;
      hits.push(entry);
      this.#extraEntries.set(entry.id, entry);
    }
    if (hits.length > 0) this.#parsedRevision = -1;
    return hits;
  }

  /**
   * 逐条校验。测试缝例外：the plugin-market e2e seam env 的包只走回环 http，而共享的
   * `pluginIndexEntrySchema` 要求 downloadUrl 是 https——仅当条目主机在测试回环白名单里
   * 时，用一个占位 https URL 过 schema，再换回原地址。真正的下载守卫
   * （`#downloadUrlAllowed`）仍会再检查一次；只有测试构建会注入 host 白名单，
   * 普通构建里这个分支恒不生效。
   */
  #parseEntry(raw: unknown, position: number): PluginIndexEntry | null {
    raw = this.#normalizeRawEntry(raw);
    const result = pluginIndexEntrySchema.safeParse(raw);
    if (result.success) return result.data;
    const loopbackUrl = this.#testLoopbackDownloadUrl(raw);
    if (loopbackUrl === null) {
      this.#deps.logger.warn(
        { position, issue: result.error.issues[0]?.message ?? 'invalid' },
        'marketplace index entry skipped',
      );
      return null;
    }
    const relaxed = pluginIndexEntrySchema.safeParse({
      ...(raw as Record<string, unknown>),
      downloadUrl: 'https://test-seam.invalid/package.kepcup',
    });
    if (!relaxed.success) {
      this.#deps.logger.warn(
        { position, issue: relaxed.error.issues[0]?.message ?? 'invalid' },
        'marketplace index entry skipped',
      );
      return null;
    }
    return { ...relaxed.data, downloadUrl: loopbackUrl };
  }

  /**
   * Connect 下发的 `downloadUrl` 可以是同源根相对路径（`/api/v1/plugins/…/package`，
   * 设计 72 §2.2 第 5 条）：按索引端点 origin 解析成绝对 URL 后再过 schema / 下载守卫。
   */
  #normalizeRawEntry(raw: unknown): unknown {
    if (raw === null || typeof raw !== 'object') return raw;
    const record = raw as Record<string, unknown>;
    const url = record['downloadUrl'];
    if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return raw;
    try {
      return { ...record, downloadUrl: new URL(url, this.baseUrl).toString() };
    } catch {
      return raw;
    }
  }

  /** The raw entry's downloadUrl when it is an http URL on a test-seam loopback host. */
  #testLoopbackDownloadUrl(raw: unknown): string | null {
    const hosts = this.#deps.testLoopbackHosts;
    if (hosts === undefined || hosts.length === 0) return null;
    if (raw === null || typeof raw !== 'object') return null;
    const url = (raw as { downloadUrl?: unknown }).downloadUrl;
    if (typeof url !== 'string') return null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:') return null;
      return hosts.includes(parsed.host) ? url : null;
    } catch {
      return null;
    }
  }

  /** 已验签索引的撤销名单（schema 已补 `action` / `reason` 默认值）。 */
  revoked(): PluginIndexRevoked[] {
    return this.#inner.index()?.revoked ?? [];
  }

  revision(): number {
    return this.#inner.revision();
  }

  /**
   * 同 id 的候选里取最高 semver 且兼容的一条；给了 `version` 就精确匹配（不兼容也返回，
   * 由调用方报错）。没有兼容候选 = null。
   */
  find(
    id: string,
    options: { version?: string; appVersion: string; platform: NodeJS.Platform },
  ): PluginIndexEntry | null {
    const candidates = this.entries().filter((entry) => entry.id === id);
    if (options.version !== undefined) {
      return candidates.find((entry) => entry.version === options.version) ?? null;
    }
    let best: PluginIndexEntry | null = null;
    for (const entry of candidates) {
      if (incompatibleOf(entry, options.appVersion, options.platform) !== null) continue;
      if (best === null || (compareConnectorVersions(entry.version, best.version) ?? -1) > 0) {
        best = entry;
      }
    }
    return best;
  }

  /** 版本挑选 / 列表展示共用的兼容判断。 */
  incompatibleReason(
    entry: PluginIndexEntry,
    appVersion: string,
    platform: NodeJS.Platform,
  ): string | null {
    return incompatibleOf(entry, appVersion, platform);
  }

  /** 命中撤销名单：`disable` 优先于 `warn`；`version` 缺省 = 该 id 全部版本。 */
  revocationOf(id: string, version: string): 'warn' | 'disable' | null {
    let hit: 'warn' | 'disable' | null = null;
    for (const item of this.revoked()) {
      if (item.id !== id) continue;
      if (item.version !== undefined && item.version !== version) continue;
      if (item.action === 'disable') return 'disable';
      hit = 'warn';
    }
    return hit;
  }

  status(): PluginMarketStatus {
    const state = this.#inner.syncState();
    return {
      state: state.state,
      disabledReason:
        state.state === 'disabled' && state.disabledReason === 'no_keys' ? 'no_keys' : null,
      lastSync: state.lastSync,
      generatedAt: state.generatedAt,
      error: state.error,
      endpoint: this.endpoint,
    };
  }

  /** 立即同步一次（手动 / 定时共用）；返回同步后的状态。 */
  async sync(): Promise<PluginMarketStatus> {
    const inner = await this.#inner.sync();
    // 一次成功的索引同步后索引即唯一事实来源：清掉上一轮搜索补入的额外条目
    // （否则服务端下架 / 销毁的插件在本会话内永远留着）。同步失败（degraded）时
    // 保留它们：此时索引可能还是旧的，搜索命中比索引更新。
    let extrasDropped = false;
    if (inner.error === null && this.#extraEntries.size > 0) {
      this.#extraEntries.clear();
      this.#parsedRevision = -1;
      extrasDropped = true;
    }
    this.#announceAdoption(extrasDropped);
    return this.status();
  }

  /**
   * 启动定时循环（与 `SignedIndexSync` 的定时器分开：每次 tick 前先看 `enabled()`，
   * 关闭时跳过拉取但保持循环，开关翻转无需重启）。同时异步清理过期的包缓存。
   */
  start(): void {
    if (this.#timer !== null) return;
    this.#stopped = false;
    this.#cleanupPackages().catch(() => undefined);
    const initialDelay = PLUGIN_INDEX_INITIAL_DELAY_MS;
    const random = this.#deps.random ?? Math.random;
    const initial =
      this.#deps.initialDelayMs ??
      initialDelay.min + random() * (initialDelay.max - initialDelay.min);
    this.#schedule(initial);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #schedule(delayMs: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#tick().finally(() => {
        if (this.#stopped) return;
        const status = this.status();
        const interval =
          status.error !== null
            ? (this.#deps.retryMs ?? PLUGIN_INDEX_RETRY_MS)
            : (this.#deps.intervalMs ?? PLUGIN_INDEX_SYNC_INTERVAL_MS);
        const jitter = (this.#deps.random ?? Math.random)() * 2 - 1;
        this.#schedule(interval * (1 + jitter * PLUGIN_INDEX_SYNC_JITTER_RATIO));
      });
    }, delayMs);
    this.#timer.unref?.();
  }

  async #tick(): Promise<void> {
    try {
      if (!(await this.#enabledNow())) return;
      await this.sync();
    } catch (error) {
      this.#deps.logger.warn({ error: String(error) }, 'marketplace sync crashed');
    }
  }

  async #enabledNow(): Promise<boolean> {
    return (await this.#deps.enabled?.()) ?? true;
  }

  /**
   * 采纳新索引（revision 前进）或清掉了搜索补入的额外条目后广播一次；缓存装载（构造期）不算。
   * `entriesChanged`：索引未变但条目视图变了（成功同步清空 `#extraEntries`）。
   */
  #announceAdoption(entriesChanged = false): void {
    const revision = this.#inner.revision();
    const advanced = revision !== this.#lastRevision;
    if (!advanced && !entriesChanged) return;
    this.#lastRevision = revision;
    const generatedAt = this.#inner.index()?.generatedAt ?? null;
    this.#deps.events.emit('plugins.marketplace.updated', { generatedAt });
    // ids 空 = 全量刷新（渲染端对 ids 不做过滤；让「已安装」页重算 updateAvailable）。
    this.#deps.events.emit('plugins.changed', { ids: [] });
    try {
      this.#deps.onAdopted?.();
    } catch (error) {
      this.#deps.logger.warn({ error: String(error) }, 'marketplace onAdopted handler failed');
    }
  }

  // --- 下载 -----------------------------------------------------------------------------

  /** 包下载地址守卫：https 公网，或（仅测试缝）测试市场的回环主机。 */
  #downloadUrlAllowed(url: string): boolean {
    if (isSafeDirectoryRemoteUrl(url)) return true;
    const hosts = this.#deps.testLoopbackHosts;
    if (hosts === undefined || hosts.length === 0) return false;
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'http:' && hosts.includes(parsed.host);
    } catch {
      return false;
    }
  }

  /**
   * 下载索引条目指向的包到内容寻址缓存，返回 `.kepcup` 的绝对路径（仅未加密包）。
   * 加密包需带密码走 `downloadPackage()`（先 unlock，再下载容器并解密成临时明文）。
   */
  download(entry: PluginIndexEntry): Promise<string> {
    if (entry.encrypted) {
      return Promise.reject(new AppError('PLUGIN_INVALID', '加密插件需要先输入密码解锁下载'));
    }
    if (!this.#downloadUrlAllowed(entry.downloadUrl)) {
      return Promise.reject(
        new AppError('PLUGIN_INVALID', `包下载地址不安全：${redactEndpoint(entry.downloadUrl)}`),
      );
    }
    const inflight = this.#downloads.get(entry.sha256);
    if (inflight !== undefined) return inflight;
    const promise = this.#downloadLocked(entry).finally(() => {
      this.#downloads.delete(entry.sha256);
    });
    this.#downloads.set(entry.sha256, promise);
    return promise;
  }

  /**
   * 安装 / 检视统一入口（设计 72 §5.5）：返回可交给 packager 的 `.kepcup` 路径与
   * 清理函数。未加密包命中内容寻址缓存（cleanup 为空操作）；加密包走
   * unlock → 下载容器 → worker 解密 → 校验明文 sha256，明文不落长期缓存，
   * 调用方在 stage / install / update 结束后必须调用 `cleanup()` 删除明文临时文件。
   */
  async downloadPackage(
    entry: PluginIndexEntry,
    options: { password?: string } = {},
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
    if (!entry.encrypted) {
      const filePath = await this.download(entry);
      return { filePath, cleanup: async () => undefined };
    }
    return this.#downloadEncrypted(entry, options.password ?? '');
  }

  /** 加密包解锁并下载（不缓存明文与容器，失败不留下半成品）。 */
  async #downloadEncrypted(
    entry: PluginIndexEntry,
    password: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
    if (password.length === 0) {
      throw new AppError('PLUGIN_INVALID', '加密插件需要先输入密码解锁下载');
    }
    if (!this.#downloadUrlAllowed(entry.downloadUrl)) {
      throw new AppError(
        'PLUGIN_INVALID',
        `包下载地址不安全：${redactEndpoint(entry.downloadUrl)}`,
      );
    }
    const unlockedUrl = await this.#unlock(entry, password);
    await mkdir(this.#deps.packagesDir, { recursive: true, mode: 0o700 });
    const containerPath = path.join(
      this.#deps.packagesDir,
      `.tmp-${randomBytes(8).toString('hex')}.enc`,
    );
    const plainPath = path.join(
      this.#deps.packagesDir,
      `.tmp-${randomBytes(8).toString('hex')}.kepcup`,
    );
    let plainCreated = false;
    try {
      await this.#downloadContainerTo(containerPath, entry, unlockedUrl);
      await decryptContainerFile(containerPath, plainPath, password);
      plainCreated = true;
      await this.#verifyDecryptedPackage(plainPath, entry);
      return {
        filePath: plainPath,
        cleanup: async () => {
          await rm(plainPath, { force: true });
        },
      };
    } catch (error) {
      if (plainCreated) await rm(plainPath, { force: true });
      throw error;
    } finally {
      await rm(containerPath, { force: true });
    }
  }

  /** POST 解锁端点：`{password}` → `{url, token, expiresAt}`；错误按契约映射成可读文案。 */
  async #unlock(entry: PluginIndexEntry, password: string): Promise<string> {
    let unlockUrl: URL;
    try {
      const packageUrl = new URL(entry.downloadUrl);
      if (!packageUrl.pathname.endsWith('/package')) {
        throw new Error('not a package endpoint');
      }
      unlockUrl = new URL(packageUrl.toString());
      unlockUrl.pathname = `${packageUrl.pathname.slice(0, -'/package'.length)}/unlock`;
      unlockUrl.search = '';
      unlockUrl.hash = '';
    } catch {
      throw new AppError('PLUGIN_INVALID', '加密插件包的下载地址不支持解锁');
    }
    if (!this.#downloadUrlAllowed(unlockUrl.toString())) {
      throw new AppError(
        'PLUGIN_INVALID',
        `解锁地址不安全：${redactEndpoint(unlockUrl.toString())}`,
      );
    }
    let response: Response;
    try {
      const post = this.#deps.fetch as unknown as (
        input: string,
        init?: RequestInit,
      ) => Promise<Response>;
      response = await post(unlockUrl.toString(), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
        signal: AbortSignal.timeout(UNLOCK_TIMEOUT_MS),
      });
    } catch (error) {
      const guarded = guardedFetchError(error, '解锁端点', unlockUrl.toString());
      if (guarded !== null) throw guarded;
      throw new AppError(
        'PLUGIN_INVALID',
        `解锁请求失败：${redactUrlsInText(error instanceof Error ? error.message : String(error))}`,
      );
    }
    if (!response.ok) {
      let code = '';
      let message = '';
      try {
        const payload = (await response.json()) as { error?: { code?: string; message?: string } };
        code = payload.error?.code ?? '';
        message = payload.error?.message ?? '';
      } catch {
        // 非 JSON 错误体：按状态码兜底。
      }
      throw new AppError('PLUGIN_INVALID', unlockErrorMessage(response.status, code, message));
    }
    let payload: { url?: unknown; token?: unknown; expiresAt?: unknown };
    try {
      payload = (await response.json()) as typeof payload;
    } catch {
      throw new AppError('PLUGIN_INVALID', '解锁响应格式错误');
    }
    if (typeof payload.url !== 'string' || payload.url.length === 0) {
      throw new AppError('PLUGIN_INVALID', '解锁响应缺少下载地址');
    }
    let resolved: string;
    try {
      resolved = new URL(payload.url, unlockUrl).toString();
    } catch {
      throw new AppError('PLUGIN_INVALID', '解锁响应下载地址不合法');
    }
    if (!this.#downloadUrlAllowed(resolved)) {
      throw new AppError('PLUGIN_INVALID', `解锁下载地址不安全：${redactEndpoint(resolved)}`);
    }
    return resolved;
  }

  /** 下载密文容器到临时文件（大小上限 = 索引声明大小 + 容器最大额外字节）。 */
  async #downloadContainerTo(tmp: string, entry: PluginIndexEntry, url: string): Promise<void> {
    let response: Response;
    try {
      response = await this.#downloadFetch(url, {
        headers: { accept: 'application/octet-stream, */*' },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
    } catch (error) {
      const guarded = guardedFetchError(error, '插件包下载地址', url);
      throw guarded ?? error;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new AppError('PLUGIN_INVALID', `密文包下载失败：HTTP ${response.status}`);
    }
    const maxBytes = entry.size + PLUGIN_CONTAINER_MAX_OVERHEAD_BYTES;
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > maxBytes) {
      void response.body?.cancel().catch(() => undefined);
      throw new AppError('PLUGIN_INVALID', '密文包体积超过上限');
    }
    if (response.body === null) {
      throw new AppError('PLUGIN_INVALID', '密文包下载失败：响应没有内容');
    }
    const chunkCount = Math.max(1, Math.ceil(entry.size / PLUGIN_CONTAINER_DEFAULT_CHUNK_SIZE));
    const expectedTotal =
      PLUGIN_CONTAINER_HEADER_SIZE + entry.size + chunkCount * PLUGIN_CONTAINER_TAG_SIZE;
    const hash = createHash('sha256');
    let size = 0;
    let lastProgressAt = 0;
    const emitProgress = (): void => {
      const now = this.#deps.clock.now();
      if (size < expectedTotal && now - lastProgressAt < PROGRESS_EMIT_INTERVAL_MS) return;
      lastProgressAt = now;
      this.#deps.events.emit('plugins.package.progress', {
        id: entry.id,
        version: entry.version,
        sha256: entry.sha256,
        received: Math.min(size, expectedTotal),
        total: expectedTotal,
      });
    };
    const out = await open(tmp, 'wx', 0o600);
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new AppError('PLUGIN_INVALID', '密文包体积超过上限');
        }
        hash.update(value);
        await out.write(value);
        emitProgress();
      }
    } catch (error) {
      await out.close();
      throw error;
    }
    await out.close();
  }

  /** 解密后的明文必须与索引声明完全一致（大小 + sha256）。 */
  async #verifyDecryptedPackage(plainPath: string, entry: PluginIndexEntry): Promise<void> {
    const info = await stat(plainPath);
    if (info.size !== entry.size) {
      throw new AppError('PLUGIN_INVALID', '解密后的插件包大小与索引不符');
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(plainPath)) hash.update(chunk as Buffer);
    if (hash.digest('hex') !== entry.sha256) {
      throw new AppError('PLUGIN_INVALID', '解密后的插件包内容与索引的 sha256 不符');
    }
  }

  /** 官方 Connect 市场插件详情（README / 媒体 / 版本）；自建 / 静态市场返回 null。 */
  async fetchDetailRaw(id: string): Promise<unknown | null> {
    if (!this.unsigned) return null;
    // Connect 侧路由用 `PathEscape(pluginId)`（`/` 编码为 `%2F`），客户端同法编码。
    const url = `${this.baseUrl}/${encodeURIComponent(id)}`;
    let response: Response;
    try {
      response = await this.#deps.fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(DETAIL_TIMEOUT_MS),
      });
    } catch (error) {
      this.#deps.logger.warn(
        { id, error: error instanceof Error ? error.message : String(error) },
        'plugin detail fetch failed',
      );
      return null;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    try {
      return (await response.json()) as unknown;
    } catch {
      return null;
    }
  }

  async #downloadLocked(entry: PluginIndexEntry): Promise<string> {
    const finalPath = path.join(this.#deps.packagesDir, `${entry.sha256}${PACKAGE_SUFFIX}`);
    const cached = await this.#verifyCachedPackage(finalPath, entry.sha256);
    if (cached) return finalPath;
    await mkdir(this.#deps.packagesDir, { recursive: true, mode: 0o700 });
    const tmp = path.join(this.#deps.packagesDir, `.tmp-${randomBytes(8).toString('hex')}`);
    try {
      await this.#downloadTo(tmp, entry);
      await rename(tmp, finalPath);
      return finalPath;
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  /** 缓存命中时重新校验 sha256（磁盘内容不可信）；不符 = 删掉重下。 */
  async #verifyCachedPackage(finalPath: string, sha256: string): Promise<boolean> {
    let bytes: Buffer;
    try {
      bytes = await readFile(finalPath);
    } catch {
      return false;
    }
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual === sha256) return true;
    this.#deps.logger.warn({ sha256 }, 'marketplace package cache mismatch; re-downloading');
    await rm(finalPath, { force: true });
    return false;
  }

  async #downloadTo(tmp: string, entry: PluginIndexEntry): Promise<void> {
    let response: Response;
    try {
      response = await this.#downloadFetch(entry.downloadUrl, {
        headers: { accept: 'application/octet-stream, */*' },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
    } catch (error) {
      const guarded = guardedFetchError(error, '插件包下载地址', entry.downloadUrl);
      throw guarded ?? error;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new AppError('PLUGIN_INVALID', `包下载失败：HTTP ${response.status}`);
    }
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > entry.size) {
      void response.body?.cancel().catch(() => undefined);
      throw new AppError('PLUGIN_INVALID', '包体积超过索引声明的大小');
    }
    if (response.body === null) {
      throw new AppError('PLUGIN_INVALID', '包下载失败：响应没有内容');
    }
    const hash = createHash('sha256');
    let size = 0;
    let lastProgressAt = 0;
    // 首块必发（让界面立刻切到下载态），中间按 PROGRESS_EMIT_INTERVAL_MS 节流，收尾必发。
    const emitProgress = (): void => {
      const now = this.#deps.clock.now();
      if (size < entry.size && now - lastProgressAt < PROGRESS_EMIT_INTERVAL_MS) return;
      lastProgressAt = now;
      this.#deps.events.emit('plugins.package.progress', {
        id: entry.id,
        version: entry.version,
        sha256: entry.sha256,
        received: size,
        total: entry.size,
      });
    };
    const out = await open(tmp, 'wx', 0o600);
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > entry.size) {
          await reader.cancel().catch(() => undefined);
          throw new AppError('PLUGIN_INVALID', '包体积超过索引声明的大小');
        }
        hash.update(value);
        await out.write(value);
        emitProgress();
      }
    } catch (error) {
      await out.close();
      throw error;
    }
    await out.close();
    if (size !== entry.size) {
      throw new AppError('PLUGIN_INVALID', `包体积与索引不符（${size} ≠ ${entry.size}）`);
    }
    const actual = hash.digest('hex');
    if (actual !== entry.sha256) {
      throw new AppError('PLUGIN_INVALID', '包内容与索引的 sha256 不符');
    }
  }

  /** 清理超过 7 天未使用的包缓存（失败只 warn）。 */
  async #cleanupPackages(): Promise<void> {
    try {
      const names = await readdir(this.#deps.packagesDir);
      const now = this.#deps.clock.now();
      for (const name of names) {
        // Content-addressed packages and `.tmp-*` residue from a crashed download (the
        // failure path removes its own temp file; only a dead process leaves one behind).
        // mtime-based, so an in-flight download's fresh temp file is never touched.
        if (!name.endsWith(PACKAGE_SUFFIX) && !name.startsWith('.tmp-')) continue;
        try {
          const info = await stat(path.join(this.#deps.packagesDir, name));
          if (now - info.mtimeMs <= CLEANUP_AFTER_MS) continue;
          await rm(path.join(this.#deps.packagesDir, name), { force: true });
        } catch {
          // 单个文件失败不清理其余。
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#deps.logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'marketplace package cleanup failed',
        );
      }
    }
  }
}

/** 解锁端点错误码（设计 72 §3.1 / §9）→ 用户可读文案。 */
function unlockErrorMessage(status: number, code: string, message: string): string {
  switch (code) {
    case 'PLUGIN_PASSWORD_INVALID':
      return '解锁密码错误';
    case 'PLUGIN_HOSTING_REQUIRED':
      return '插件作者尚未购买或已过期托管年费，暂无法解锁下载';
    case 'PLUGIN_RATE_LIMITED':
      return '解锁请求过于频繁，请稍后再试';
    case 'PLUGIN_NOT_FOUND':
      return '插件不存在或未上架';
    case 'PLUGIN_VERSION_NOT_FOUND':
      return '该插件版本不存在';
    default:
      return `解锁失败（HTTP ${status}${code.length > 0 ? ` ${code}` : ''}）${message.length > 0 ? `：${message}` : ''}`;
  }
}
