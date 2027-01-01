import type {
  PluginInspectOutput,
  PluginMarketEntry,
  PluginMarketStatus,
  McpbUserConfigValue,
  PluginSource,
  PluginSummary,
  PluginsConfigGetOutput,
} from '@kepcup/shared';
import { pluginsPackageProgressPayloadSchema } from '@kepcup/shared';
import { SvelteSet } from 'svelte/reactivity';
import { core } from '$lib/rpc/client.svelte';
import { settingsStore } from '$lib/stores/settings.svelte';
import { appsStore } from '$lib/stores/apps.svelte';
import {
  addPendingInstall,
  loadPendingInstalls,
  pendingInstallFromInspect,
  pendingInstallKey,
  reconcilePendingInstalls,
  savePendingInstalls,
  type PendingPluginInstall,
} from './pending-installs';

/** 市场安装源（只接受 marketplace：本地文件 / 目录安装没有可后台续跑的下载）。 */
export type MarketplacePluginSource = Extract<PluginSource, { kind: 'marketplace' }>;

/** 一条进行中的市场包准备（下载 + 检视），弹框关闭后仍保留到完成。 */
export interface PreparingPluginInstall {
  key: string;
  id: string;
  /** 目标版本（`null` = 跟随市场最新，检视完成后才知道具体版本）。 */
  version: string | null;
  name: string;
  received: number;
  total: number | null;
  /** 平滑后的即时下载速度（字节 / 秒），首块到达前为 0。 */
  bps: number;
  startedAt: number;
}

/** 渲染层本机存储（隐私模式等场景下访问本身也可能抛，统一兜底）。 */
function pendingStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * 已安装插件（D104 P0a-3）的全局状态：`plugins.list` 的快照 + 启停 / 卸载的在途标记。
 * 安装、启停、卸载都会改动投影出去的技能 / MCP / 连接目录，`afterMutation()` 统一刷新
 * 受影响的 store（技能列表由既有的 `skills.changed` 事件刷新，不在这里手动拉）。
 *
 * 2026-12「待安装」：市场包的下载 / 检视由 `prepareMarketplace()` 持有，不再绑在安装
 * 弹框的生命周期上——弹框关闭（或整个扩展中心卸载）后下载继续，完成后落到 `pending`，
 * 侧栏扩展中心按钮显示数量角标，用户在「待安装」页签手动确认安装。记录落 localStorage，
 * 重启后仍在；`load()` 会按已安装清单对账，清掉已经装上（或已更新到更高版本）的记录。
 */
class PluginsState {
  plugins = $state<PluginSummary[]>([]);
  /** 市场视图（D104 P1-3）：条目 + 同步状态；未启用市场时 status.state === 'disabled'。 */
  market = $state<PluginMarketEntry[]>([]);
  marketStatus = $state<PluginMarketStatus | null>(null);
  marketLoading = $state(false);
  /** 最近一次市场视图加载失败的错误文本（null = 正常）；与已安装列表的 loadError 分开。 */
  marketError = $state<string | null>(null);
  loading = $state(false);
  /** 最近一次列表加载失败的错误文本（null = 正常）；页面据此区分「空列表」与「加载失败」。 */
  loadError = $state<string | null>(null);
  /** 正在启停 / 卸载的插件 id（行内按钮禁用）。 */
  busy = new SvelteSet<string>();
  /** 已下载完成、等待用户确认安装的市场插件（置顶的是最近下载的）。 */
  pending = $state<PendingPluginInstall[]>(loadPendingInstalls(pendingStorage()));
  /** 正在后台下载 / 检视的市场包（待安装页展示进度）。 */
  preparing = $state<PreparingPluginInstall[]>([]);
  /** 已安装清单至少成功拉过一次；模板据此区分「清单里没有」和「还没拉到」。 */
  #loaded = $state(false);
  #marketLoaded = false;
  #started = false;
  /** `refreshMarket()` 进行中：core 采纳新索引时广播的事件由刷新尾部的显式重载覆盖，不重复拉。 */
  #refreshing = false;
  /** 在途 `refreshMarket()`：启动后台刷新与手动「检查更新」并发时共享同一个请求。 */
  #marketRefresh: Promise<void> | null = null;
  /**
   * 市场搜索的请求序号：只采纳最新一次 `searchMarket` 的响应（旧查询的慢响应晚到时丢掉，
   * 不把无关命中并进 `market`）；`loadMarket` 成功 / `reset()` 后也作废在途搜索。
   */
  #searchSeq = 0;
  /** 在途准备（key = id@目标版本，'' = 最新）→ 可复用的检视 Promise。 */
  readonly #preparations = new Map<string, Promise<PluginInspectOutput>>();
  /**
   * 每次准备一个唯一 token：`reset()` 清空映射后，旧 Promise 完成时不得删除 / 标记
   * 同 key 的新准备（登出 / 端点切换后重新下载同一个包）。
   */
  readonly #preparationTokens = new Map<string, symbol>();
  /** 已转后台的在途准备 key：完成时落待安装（弹框重新接管会移除标记）。 */
  readonly #abandonedPreparations = new Set<string>();
  /** 下载速度采样（按准备 key；节流事件之间算即时速率再 EMA 平滑）。 */
  readonly #progressSamples = new Map<string, { received: number; at: number }>();

  start(): void {
    if (this.#started) return;
    this.#started = true;
    core.onEvent('plugins.changed', () => {
      void this.load(true);
    });
    // 采纳新索引后市场视图与「已安装」的 updateAvailable / revoked 都要重拉。
    core.onEvent('plugins.marketplace.updated', () => {
      if (this.#refreshing) return;
      void this.loadMarket(true);
      void this.load(true);
    });
    // 市场包下载进度：安装弹框与「待安装」页的进度条都读这里（弹框关闭不中断订阅）。
    core.onEvent('plugins.package.progress', (payload) => this.#onPackageProgress(payload));
  }

  /** 待安装数量（侧栏扩展中心角标 / 页签计数）。 */
  get pendingCount(): number {
    return this.pending.length;
  }

  async load(force = false): Promise<void> {
    if (!force && this.#loaded) return;
    this.loading = true;
    try {
      const result = (await core.call('plugins.list', undefined)) as {
        plugins: PluginSummary[];
      };
      this.plugins = result.plugins;
      this.loadError = null;
      this.#loaded = true;
      // 待安装记录跨重启保留：已装上（或已更新到更高版本）的下载不再需要提示。
      this.#reconcilePending();
    } catch (error) {
      // 调用方多是 `void load()`：不吞成未处理的 rejection，记录并透出。
      console.error('[plugins] load failed', error);
      this.loadError =
        error instanceof Error && error.message.length > 0 ? error.message : String(error);
    } finally {
      this.loading = false;
    }
  }

  async loadMarket(force = false): Promise<void> {
    if (!force && this.#marketLoaded) return;
    this.marketLoading = true;
    try {
      const result = (await core.call('plugins.marketplace.list', undefined)) as {
        status: PluginMarketStatus;
        entries: PluginMarketEntry[];
      };
      this.market = result.entries;
      this.marketStatus = result.status;
      this.marketError = null;
      this.#marketLoaded = true;
      // 列表已被服务端快照替换：作废在途搜索（其旧响应不应再并入新列表）。
      this.#searchSeq += 1;
    } catch (error) {
      console.error('[plugins] market load failed', error);
      this.marketError =
        error instanceof Error && error.message.length > 0 ? error.message : String(error);
    } finally {
      this.marketLoading = false;
    }
  }

  /**
   * 市场搜索（设计 72 §3.1）：并发请求 Connect 服务端搜索；服务端命中而本地市场列表
   * 没有的条目并入 `market`（本地没有的加进来，已有的同 id 条目仅在版本 / 更新时间
   * 变化时替换）。失败只记日志、不改 `marketError`（本地搜索结果仍可用）。
   */
  async searchMarket(query: string): Promise<void> {
    const trimmed = query.trim();
    if (trimmed.length === 0) return;
    const seq = ++this.#searchSeq;
    try {
      const result = (await core.call('plugins.marketplace.search', {
        query: trimmed,
      })) as { entries: PluginMarketEntry[] };
      // 只采纳最新一次搜索的响应：输入 "git" 后立刻改成 "doc" 时，"git" 的慢响应不得并入。
      if (seq !== this.#searchSeq) return;
      this.#mergeMarketEntries(result.entries);
    } catch (error) {
      if (seq === this.#searchSeq) console.error('[plugins] market search failed', error);
    }
  }

  /** 把服务端搜索命中的条目并入本地市场列表（按 id 去重；本地没有的加进来）。 */
  #mergeMarketEntries(entries: readonly PluginMarketEntry[]): void {
    if (entries.length === 0) return;
    const next = [...this.market];
    let changed = false;
    for (const entry of entries) {
      const index = next.findIndex((item) => item.id === entry.id);
      if (index === -1) {
        next.push(entry);
        changed = true;
        continue;
      }
      const existing = next[index]!;
      if (existing.version !== entry.version || existing.updatedAt !== entry.updatedAt) {
        next[index] = entry;
        changed = true;
      }
    }
    if (changed) this.market = next;
  }

  /**
   * 准备一个市场安装（下载 + 检视），返回检视结果。
   *
   * 弹框关闭不再意味着下载作废：同一个 `id@版本` 的并发 / 重复调用复用同一个
   * Promise，`keepPreparing()` 把在途准备标记为后台任务——完成时自动进
   * `pending`（待安装），侧栏角标随之更新。包落在 core 的内容寻址缓存里，
   * 用户在待安装页确认时重新检视只校验 sha256，不会重新下载。
   */
  prepareMarketplace(source: MarketplacePluginSource): Promise<PluginInspectOutput> {
    this.start();
    const key = pendingInstallKey(source.id, source.version ?? '');
    const existing = this.#preparations.get(key);
    if (existing !== undefined) {
      // 弹框重新打开（或用户切回扩展中心）：重新接管，完成时不再自动转后台。
      this.#abandonedPreparations.delete(key);
      return existing;
    }
    const entry = this.market.find((item) => item.id === source.id);
    const prep: PreparingPluginInstall = {
      key,
      id: source.id,
      version: source.version ?? entry?.version ?? null,
      name: entry?.name ?? source.id,
      received: 0,
      total: entry?.size ?? null,
      bps: 0,
      startedAt: Date.now(),
    };
    this.preparing = [...this.preparing, prep];
    this.#progressSamples.delete(key);
    // `#runPreparation` 在第一个 await 前同步返回 Promise，这里随后登记；中间没有
    // 其他渲染任务能插入，不会出现「已在下载但 map 里还没有」的窗口。
    const token = Symbol(key);
    this.#preparationTokens.set(key, token);
    const promise = this.#runPreparation(source, key, token);
    this.#preparations.set(key, promise);
    // 调用方可能已卸载（后台下载）：不让拒绝变成未处理的 unhandled rejection。
    void promise.catch(() => undefined);
    return promise;
  }

  /** 弹框关闭 / 组件卸载：在途准备转后台，完成后自动进待安装。 */
  keepPreparing(source: MarketplacePluginSource): void {
    const key = pendingInstallKey(source.id, source.version ?? '');
    if (this.#preparations.has(key)) this.#abandonedPreparations.add(key);
  }

  /** 已下载完成、确认安装前关闭弹框：落一条待安装记录（同一插件只留最近下载的一条）。 */
  rememberPending(info: PluginInspectOutput): void {
    if (!info.installable) return;
    // 不在这里按已安装清单对账：`plugins` 快照可能落后于一次并发安装，宁可先记下，
    // 由下一次 `load()`（安装 / 更新后必拉）把过期记录清掉。
    this.#setPending(addPendingInstall(this.pending, pendingInstallFromInspect(info, Date.now())));
  }

  /** 安装 / 更新成功或用户手动移除：清掉该插件的待安装记录（不带版本则清全部）。 */
  removePending(id: string, version?: string): void {
    this.#setPending(
      this.pending.filter(
        (item) => item.id !== id || (version !== undefined && item.version !== version),
      ),
    );
  }

  /** 某目标在途准备的进度（安装弹框 / 待安装页共用）；没有在途准备时 null。 */
  preparationOf(id: string, version?: string): PreparingPluginInstall | null {
    if (version === undefined) {
      return this.preparing.find((item) => item.id === id) ?? null;
    }
    // 同 id 可能同时有「跟随最新」（version=null）与固定版本两条准备：先找精确版本，
    // 否则弹框会读到另一条下载的进度。
    let fallback: PreparingPluginInstall | null = null;
    for (const item of this.preparing) {
      if (item.id !== id) continue;
      if (item.version === version) return item;
      if (item.version === null) fallback ??= item;
    }
    return fallback;
  }

  async #runPreparation(
    source: MarketplacePluginSource,
    key: string,
    token: symbol,
  ): Promise<PluginInspectOutput> {
    try {
      const info = (await core.call('plugins.inspect', { source })) as PluginInspectOutput;
      // 只有仍属于本次准备的标记才落待安装：reset() 清掉标记 / 换成同 key 的新准备后，
      // 旧准备完成既不能写记录，也不能误读新准备的标记。
      if (this.#preparationTokens.get(key) === token && this.#abandonedPreparations.has(key)) {
        this.rememberPending(info);
      }
      return info;
    } finally {
      // 失败（下载 / 校验 / 冲突）也走这里，但不落待安装：用户可从市场重试，没有半成品记录。
      // 旧准备在 reset() 之后完成（映射已被清空 / 换新）：不要清理新准备的状态。
      if (this.#preparationTokens.get(key) === token) {
        this.#preparationTokens.delete(key);
        this.#preparations.delete(key);
        this.#abandonedPreparations.delete(key);
        this.#progressSamples.delete(key);
        this.preparing = this.preparing.filter((item) => item.key !== key);
      }
    }
  }

  #onPackageProgress(raw: unknown): void {
    // onEvent 边界是 unknown：先按契约解析，坏载荷直接丢弃（事件是尽力而为的进度流）。
    const parsed = pluginsPackageProgressPayloadSchema.safeParse(raw);
    if (!parsed.success) return;
    const payload = parsed.data;
    if (this.preparing.length === 0) return;
    const now = Date.now();
    let changed = false;
    const next = this.preparing.map((item) => {
      if (item.id !== payload.id) return item;
      if (item.version !== null && item.version !== payload.version) return item;
      changed = true;
      const sample = this.#progressSamples.get(item.key);
      let bps = item.bps;
      if (sample !== undefined && payload.received > sample.received) {
        const seconds = (now - sample.at) / 1000;
        if (seconds > 0) {
          const instant = (payload.received - sample.received) / seconds;
          bps = bps === 0 ? instant : bps * 0.6 + instant * 0.4;
        }
      }
      this.#progressSamples.set(item.key, { received: payload.received, at: now });
      return { ...item, received: payload.received, total: payload.total, bps };
    });
    if (changed) this.preparing = next;
  }

  #reconcilePending(): void {
    const next = reconcilePendingInstalls(this.pending, this.plugins);
    if (next.length !== this.pending.length) this.#setPending(next);
  }

  #setPending(next: PendingPluginInstall[]): void {
    this.pending = next;
    savePendingInstalls(pendingStorage(), next);
  }

  /**
   * 手动同步索引（「刷新」/「检查更新」/ 启动后台任务）：拉取后重载市场与已安装列表。
   * 并发调用（启动后台刷新 vs 用户点「检查更新」）共享同一个在途 Promise，只发一次
   * 刷新请求；失败时所有调用方都收到同一个 rejection（调用方各自决定是否 toast）。
   */
  refreshMarket(): Promise<void> {
    if (this.#marketRefresh !== null) return this.#marketRefresh;
    const pending = this.#runMarketRefresh().finally(() => {
      if (this.#marketRefresh === pending) this.#marketRefresh = null;
    });
    this.#marketRefresh = pending;
    return pending;
  }

  async #runMarketRefresh(): Promise<void> {
    this.marketLoading = true;
    this.#refreshing = true;
    try {
      const result = (await core.call('plugins.marketplace.refresh', undefined)) as {
        status: PluginMarketStatus;
      };
      this.marketStatus = result.status;
      await this.loadMarket(true);
      await this.load(true);
    } finally {
      this.#refreshing = false;
      this.marketLoading = false;
    }
  }

  /**
   * 「全部更新」：对每个有更新的插件检视一次，只有**无需额外确认**的（可安装、权限未扩大、
   * 无必填配置缺失）才直接更新；其余留给用户逐个处理（返回 skipped 计数）。
   */
  async updateAll(): Promise<{ done: number; skipped: number }> {
    let done = 0;
    let skipped = 0;
    for (const plugin of this.plugins.filter((item) => item.updateAvailable !== null)) {
      try {
        // 加密插件的更新需要用户逐个输入解锁密码，不参与无交互的「全部更新」。
        if (this.market.find((entry) => entry.id === plugin.id)?.encrypted === true) {
          skipped += 1;
          continue;
        }
        const info = (await core.call('plugins.inspect', {
          source: { kind: 'marketplace', id: plugin.id },
        })) as PluginInspectOutput;
        // 权限扩大、需要填配置（含只带可选字段的 MCPB：非敏感值不会被保留，直接更新
        // 会把用户改过的可选配置静默换回默认值）时，用户必须逐个确认。
        const needsInput = info.mcp.some(
          (item) => item.kind === 'mcpb' && !item.template && item.userConfigFields.length > 0,
        );
        if (!info.installable || info.update?.permissionsExpanded === true || needsInput) {
          skipped += 1;
          continue;
        }
        const userConfig: Record<string, Record<string, McpbUserConfigValue>> = {};
        for (const item of info.mcp) {
          if (item.kind === 'mcpb') userConfig[item.id] = {};
        }
        await core.call('plugins.update', {
          id: plugin.id,
          sha256: info.packageSha256,
          userConfig,
          acknowledgeDiff: false,
        });
        done += 1;
      } catch (error) {
        console.error('[plugins] update failed', plugin.id, error);
        skipped += 1;
      }
    }
    await this.afterMutation();
    return { done, skipped };
  }

  /** 插件展示名；找不到（并发卸载后）时回退为 id。 */
  nameOf(id: string): string {
    return this.plugins.find((plugin) => plugin.id === id)?.name ?? id;
  }

  get loaded(): boolean {
    return this.#loaded;
  }

  /** 该 id 是否在已安装清单（含内置只读项）里。 */
  has(id: string): boolean {
    return this.plugins.some((plugin) => plugin.id === id);
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    this.busy.add(id);
    try {
      await core.call('plugins.setEnabled', { id, enabled });
      await this.afterMutation();
    } finally {
      this.busy.delete(id);
    }
  }

  /**
   * 插件卡「设置」（D105 P4）：声明字段 config 的读写。`loadConfig` 每次展开都拉一次
   * （值只有这张表单会改，不缓存旧值）；敏感值 core 永不回传，只有 `storedSensitiveKeys`。
   */
  async loadConfig(id: string): Promise<PluginsConfigGetOutput> {
    const result = (await core.call('plugins.config.get', { id })) as PluginsConfigGetOutput;
    return result;
  }

  async saveConfig(id: string, values: Record<string, unknown>): Promise<void> {
    await core.call('plugins.config.set', { id, values });
  }

  async uninstall(id: string): Promise<void> {
    this.busy.add(id);
    try {
      await core.call('plugins.uninstall', { id });
      await this.afterMutation();
    } finally {
      this.busy.delete(id);
    }
  }

  /** 安装 / 启停 / 卸载成功后刷新受影响的 store：插件列表、市场视图、MCP server（settings）、连接目录。 */
  async afterMutation(): Promise<void> {
    await this.load(true);
    // 市场条目自带 installed / updateAvailable 结论：安装、更新、停用后都要重拉，
    // 否则市场卡会停在「安装」按钮上（D104 P1-3）。
    await this.loadMarket(true);
    await settingsStore.refresh();
    void appsStore.refresh().catch(() => undefined);
  }

  /**
   * 登出 / 端点切换等整页复位。待安装记录是渲染层本机状态（localStorage 持久化），
   * 复位后从存储重新读回：同一会话内再次进入不会丢掉角标 / 页签上的记录。
   * 在途准备只清内存（旧 Promise 完成时由 token 校验丢弃），不写回待安装。
   */
  reset(): void {
    this.plugins = [];
    this.market = [];
    this.marketStatus = null;
    this.marketError = null;
    this.loadError = null;
    this.pending = loadPendingInstalls(pendingStorage());
    this.preparing = [];
    this.#preparations.clear();
    this.#preparationTokens.clear();
    this.#abandonedPreparations.clear();
    this.#progressSamples.clear();
    this.#loaded = false;
    this.#marketLoaded = false;
    this.#marketRefresh = null;
    this.#searchSeq += 1;
  }
}

export const plugins = new PluginsState();
