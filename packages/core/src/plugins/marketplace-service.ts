import path from 'node:path';
import {
  PLUGIN_CONNECT_INDEX_FILE,
  PLUGIN_INDEX_BASE_URL,
  PLUGIN_INDEX_FILE,
  PLUGIN_INDEX_MAX_BYTES,
  PLUGIN_PACKAGE_MAX_BYTES,
  isMarketplaceEndpointMatch,
  isPluginIconDataUri,
  pluginContributionKindSchema,
  pluginMarketDetailSchema,
  type IndexPublicKey,
  type PluginIndexEntry,
  type PluginMarketDetail,
  type PluginMarketStatus,
} from '@kepcup/shared';
import { PLUGIN_CONTAINER_MAX_OVERHEAD_BYTES } from '@kepcup/shared/plugin-container';
import type { SettingsService } from '../domain/settings.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import { sha256Hex } from '../infra/signed-index.js';
import {
  MarketplaceSync,
  type DirectoryFetch,
  type MarketplaceSyncEvents,
} from './marketplace-sync.js';

/**
 * 根据设置解析出当前生效的市场端点（D104 P1-1，设计 51 §6.1；设计 72 §2.2 迁移到
 * Connect 直连索引）：官方（`pluginMarketplaceUrl` 为空，Connect 直接下发索引，不再
 * 验签、不再依赖旧签名公钥）或自建（URL + 用户登记的公钥，条目封顶 community，仍走
 * 签名索引）。设置里的 url / publicKey 变了就停旧建新（自带独立索引缓存与棘轮 =
 * 「清空市场视图重同步」），已装插件不受影响（行里记着自己的 endpointId）。
 *
 * 信任根跟着走：自建端点必须同时登记公钥，否则市场关闭（`no_custom_key`）；官方端点
 * 恒可用（`generatedAt` 严格递增棘轮是防回滚的关键，保留）。`endpointId()` 是已装
 * 插件行里记的来源标识：官方 = `PLUGIN_INDEX_BASE_URL`（Connect 插件 API），自建 =
 * 规范化（去尾部斜杠）后的 URL。升级前安装的官方插件行里记着旧域名
 * `https://dl.kepcup.com/plugins/v1`；`matchesEndpointId()` 把旧官方 endpointId 视为
 * 当前官方端点的别名（只认官方端点，不影响自建），无需改写已装插件数据。
 */

const INDEX_FETCH_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export interface MarketplaceServiceDeps {
  settings: Pick<SettingsService, 'get'>;
  /** `{paths.cacheDir}`：索引导 `{cacheDir}/plugins-market/…`，包下 `{cacheDir}/plugins`。 */
  cacheDir: string;
  clock: Clock;
  logger: CoreLogger;
  events: MarketplaceSyncEvents;
  /**
   * 官方端点（测试可注入）。`keys` 仅为兼容旧测试保留，官方端点已不看签名公钥
   * （设计 72 §7 第 7 条）。
   */
  official?: { keys?: readonly IndexPublicKey[]; baseUrl: string };
  fetchFactory: (options: { maxBytes: number; timeoutMs?: number }) => DirectoryFetch;
  timing?: { intervalMs?: number; retryMs?: number; initialDelayMs?: number };
  /** 仅测试构建：the plugin-market e2e seam env 的回环包下载主机（放行 download 的 URL 守卫）。 */
  testLoopbackHosts?: readonly string[];
}

interface ResolvedEndpoint {
  endpoint: 'official' | 'custom';
  baseUrl: string;
  keys: readonly IndexPublicKey[];
  dir: string;
  disabledReason: 'no_custom_key' | null;
}

export class MarketplaceService {
  readonly #deps: MarketplaceServiceDeps;
  readonly #official: { keys: readonly IndexPublicKey[]; baseUrl: string };
  #current: MarketplaceSync | null = null;
  #signature: string | null = null;
  #stopped = true;
  readonly #adoptedHandlers = new Set<() => void>();

  constructor(deps: MarketplaceServiceDeps) {
    this.#deps = deps;
    this.#official = {
      keys: deps.official?.keys ?? [],
      baseUrl: deps.official?.baseUrl ?? PLUGIN_INDEX_BASE_URL,
    };
  }

  /** 注册「采纳新索引」回调（`start.ts` 接注册表的撤销名单）；返回解绑函数。 */
  onAdopted(handler: () => void): () => void {
    this.#adoptedHandlers.add(handler);
    return () => {
      this.#adoptedHandlers.delete(handler);
    };
  }

  /** 当前生效的市场同步；仅自建端点缺公钥时关闭（官方端点恒可用）。 */
  async current(): Promise<MarketplaceSync | null> {
    await this.#resolve();
    return this.#current;
  }

  /** 市场状态；关闭时 `disabled` + 关闭原因。 */
  async status(): Promise<PluginMarketStatus> {
    await this.#resolve();
    if (this.#current === null) {
      return {
        state: 'disabled',
        disabledReason: await this.#reasonOf(),
        lastSync: null,
        generatedAt: null,
        error: null,
        endpoint: (await this.isOfficial()) ? 'official' : 'custom',
      };
    }
    return this.#current.status();
  }

  /** 已装插件行里记的来源标识（官方即 base URL）。 */
  async endpointId(): Promise<string> {
    const url = await this.#settingsUrl();
    return url === '' ? this.#official.baseUrl : url.replace(/\/+$/, '');
  }

  /**
   * 已装插件行里的 `marketplace` 是否属于当前市场：当前 endpointId 本身，或在官方端点下
   * 的旧官方 endpointId（`dl.kepcup.com/plugins/v1` 别名，升级兼容）。自建端点不享受别名。
   */
  async matchesEndpointId(stored: string | null): Promise<boolean> {
    if (stored === null) return false;
    return isMarketplaceEndpointMatch(stored, await this.endpointId(), await this.isOfficial());
  }

  async isOfficial(): Promise<boolean> {
    return (await this.#settingsUrl()) === '';
  }

  async start(): Promise<void> {
    this.#stopped = false;
    await this.#resolve();
    this.#current?.start();
  }

  stop(): void {
    this.#stopped = true;
    this.#current?.stop();
  }

  /**
   * 官方市场插件详情（README / 媒体 / 版本，设计 72 §3.1）。只有官方 Connect
   * 端点提供详情接口；自建静态索引端点 / 市场关闭返回 null。请求失败 / 响应非法
   * 也只返回 null（详情页退回只用索引字段展示，不阻断市场浏览）。
   */
  async detail(id: string): Promise<PluginMarketDetail | null> {
    await this.#resolve();
    const sync = this.#current;
    if (sync === null || sync.endpoint !== 'official') return null;
    const raw = await sync.fetchDetailRaw(id);
    if (raw === null) return null;
    return normalizePluginDetail(raw, sync.baseUrl);
  }

  /**
   * 服务端搜索（设计 72 §3.1）：市场 tab 搜索时并发请求 Connect 搜索，命中条目由
   * `MarketplaceSync.searchRemote` 并入本地条目视图。只有官方 Connect 端点提供搜索；
   * 自建静态索引端点 / 市场关闭返回空数组。
   */
  async search(query: string): Promise<PluginIndexEntry[]> {
    await this.#resolve();
    const sync = this.#current;
    if (sync === null || sync.endpoint !== 'official') return [];
    return sync.searchRemote(query);
  }

  async #settingsUrl(): Promise<string> {
    return (await this.#deps.settings.get()).pluginMarketplaceUrl;
  }

  async #reasonOf(): Promise<'no_custom_key' | null> {
    if ((await this.#settingsUrl()) === '') return null;
    return (await this.#deps.settings.get()).pluginMarketplacePublicKey === ''
      ? 'no_custom_key'
      : null;
  }

  /** 每次读 current() / status() 前解析：设置里的 url / publicKey 变了就停旧建新。 */
  async #resolve(): Promise<void> {
    const settings = await this.#deps.settings.get();
    const url = settings.pluginMarketplaceUrl;
    const publicKey = settings.pluginMarketplacePublicKey;
    const official = this.#official;
    let resolved: ResolvedEndpoint;
    if (url === '') {
      resolved = {
        endpoint: 'official',
        baseUrl: official.baseUrl,
        keys: [],
        dir: path.join(this.#deps.cacheDir, 'plugins-market', 'official'),
        disabledReason: null,
      };
    } else if (publicKey === '') {
      // 自建端点必须自带信任根：没有公钥 = 市场关闭（设计 51 §6.1，Q5）。
      resolved = {
        endpoint: 'custom',
        baseUrl: url,
        keys: [],
        dir: path.join(this.#deps.cacheDir, 'plugins-market', this.#customDirName(url)),
        disabledReason: 'no_custom_key',
      };
    } else {
      resolved = {
        endpoint: 'custom',
        baseUrl: url,
        keys: [{ keyId: 'custom', publicKey, validFrom: 0, revoked: false }],
        dir: path.join(this.#deps.cacheDir, 'plugins-market', this.#customDirName(url)),
        disabledReason: null,
      };
    }
    const signature = `${resolved.endpoint}\u0000${resolved.baseUrl}\u0000${resolved.keys
      .map((key) => `${key.keyId}:${key.publicKey}:${key.revoked === true}`)
      .join('|')}`;
    if (signature === this.#signature) return;
    const previous = this.#current;
    this.#signature = signature;
    previous?.stop();
    // 设置切换 = 清空市场视图重同步（新实例自带独立缓存与棘轮；旧视图先清空）。
    if (previous !== null) {
      this.#deps.events.emit('plugins.marketplace.updated', { generatedAt: null });
    }
    if (resolved.disabledReason !== null) {
      this.#current = null;
      return;
    }
    const sync = new MarketplaceSync({
      dir: resolved.dir,
      packagesDir: path.join(this.#deps.cacheDir, 'plugins'),
      baseUrl: resolved.baseUrl,
      keys: resolved.keys,
      endpoint: resolved.endpoint,
      indexFile: resolved.endpoint === 'official' ? PLUGIN_CONNECT_INDEX_FILE : PLUGIN_INDEX_FILE,
      ...(resolved.endpoint === 'official' ? { unsigned: true } : {}),
      fetch: this.#deps.fetchFactory({
        maxBytes: PLUGIN_INDEX_MAX_BYTES,
        timeoutMs: INDEX_FETCH_TIMEOUT_MS,
      }),
      downloadFetch: this.#deps.fetchFactory({
        maxBytes: PLUGIN_PACKAGE_MAX_BYTES + PLUGIN_CONTAINER_MAX_OVERHEAD_BYTES,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
      }),
      ...(this.#deps.testLoopbackHosts !== undefined
        ? { testLoopbackHosts: this.#deps.testLoopbackHosts }
        : {}),
      clock: this.#deps.clock,
      logger: this.#deps.logger,
      enabled: async () => (await this.#deps.settings.get()).pluginAutoCheckUpdates,
      events: this.#deps.events,
      onAdopted: () => {
        for (const handler of [...this.#adoptedHandlers]) handler();
      },
      ...(this.#deps.timing?.intervalMs !== undefined
        ? { intervalMs: this.#deps.timing.intervalMs }
        : {}),
      ...(this.#deps.timing?.retryMs !== undefined ? { retryMs: this.#deps.timing.retryMs } : {}),
      ...(this.#deps.timing?.initialDelayMs !== undefined
        ? { initialDelayMs: this.#deps.timing.initialDelayMs }
        : {}),
    });
    this.#current = sync;
    if (!this.#stopped) sync.start();
  }

  /** 自建端点的缓存目录名：`custom-{url 的 sha256 前 12}`。 */
  #customDirName(url: string): string {
    return `custom-${sha256Hex(Buffer.from(url)).slice(0, 12)}`;
  }
}

/**
 * 把 Connect `GET /api/v1/plugins/{pluginId}` 的原始 JSON 规范化成渲染层可用的
 * `PluginMarketDetail`：校验结构、解析时间 / 相对媒体 URL、消毒图标 data URI、
 * 过滤未知类别（不可信输入一律不直接透传）。任何不合法都返回 null。
 */
export function normalizePluginDetail(raw: unknown, baseUrl: string): PluginMarketDetail | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  let origin: string;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return null;
  }
  const parseTime = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) return parsed;
    }
    return null;
  };
  const resolveUrl = (value: unknown): string | null => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 1900) return null;
    try {
      const resolved = new URL(value, `${origin}/`);
      if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return null;
      return resolved.toString().slice(0, 2000);
    } catch {
      return null;
    }
  };
  const categories: string[] = [];
  if (Array.isArray(record['categories'])) {
    for (const category of record['categories']) {
      if (
        pluginContributionKindSchema.safeParse(category).success &&
        !categories.includes(category)
      ) {
        categories.push(category as string);
      }
    }
  }
  const media: Array<Record<string, unknown>> = [];
  if (Array.isArray(record['media'])) {
    for (const item of record['media'].slice(0, 20)) {
      if (item === null || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const kind =
        entry['kind'] === 'screenshot' || entry['kind'] === 'icon' ? entry['kind'] : null;
      const url = resolveUrl(entry['url']);
      if (kind === null || url === null) continue;
      if (typeof entry['key'] !== 'string' || typeof entry['mime'] !== 'string') continue;
      media.push({
        key: entry['key'],
        kind,
        mime: entry['mime'],
        width: typeof entry['width'] === 'number' ? entry['width'] : null,
        height: typeof entry['height'] === 'number' ? entry['height'] : null,
        url,
      });
    }
  }
  const versions: Array<Record<string, unknown>> = [];
  if (Array.isArray(record['versions'])) {
    for (const item of record['versions'].slice(0, 200)) {
      if (item === null || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const publishedAt = parseTime(entry['publishedAt']);
      if (typeof entry['version'] !== 'string') continue;
      if (typeof entry['sha256'] !== 'string') continue;
      if (typeof entry['size'] !== 'number') continue;
      if (publishedAt === null) continue;
      versions.push({
        version: entry['version'],
        sha256: entry['sha256'],
        size: entry['size'],
        encrypted: entry['encrypted'] === true,
        publishedAt,
        releaseNotes:
          typeof entry['releaseNotes'] === 'string' ? entry['releaseNotes'].slice(0, 4096) : null,
      });
    }
  }
  const updatedAt = parseTime(record['updatedAt']);
  const readme = typeof record['readmeMarkdown'] === 'string' ? record['readmeMarkdown'] : '';
  const parsed = pluginMarketDetailSchema.safeParse({
    id: record['id'],
    tier: record['tier'],
    name: record['name'],
    description: record['description'] ?? '',
    author: typeof record['author'] === 'string' ? record['author'] : null,
    iconDataUri: isPluginIconDataUri(record['iconDataUri']) ? record['iconDataUri'] : null,
    categories,
    capabilitySummary:
      typeof record['capabilitySummary'] === 'string'
        ? record['capabilitySummary'].slice(0, 200)
        : null,
    latestVersion: record['latestVersion'],
    encrypted: record['encrypted'] === true,
    readmeMarkdown: readme.length > 65536 ? readme.slice(0, 65536) : readme,
    media,
    versions,
    updatedAt: updatedAt ?? 0,
  });
  return parsed.success ? parsed.data : null;
}
