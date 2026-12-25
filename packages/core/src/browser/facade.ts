import type { ZodType } from 'zod';
import {
  AppError,
  browserActionOutputSchema,
  browserEnsurePageOutputSchema,
  browserFetchTextOutputSchema,
  browserNavigateOutputSchema,
  browserScreenshotOutputSchema,
  browserSnapshotOutputSchema,
  okOutputSchema,
  realBrowserCreatePairingOutputSchema,
  realBrowserRelayStatusOutputSchema,
  realBrowserResetPairingOutputSchema,
  type BrowserActionOutput,
  type BrowserFetchTextOutput,
  type BrowserNetworkContext,
  type BrowserScreenshotOutput,
  type BrowserSnapshotOutput,
  type RealBrowserCreatePairingOutput,
  type RealBrowserRelayStatus,
} from '@kepcup/shared';

/**
 * Core-side handle for the browser capability hosted by the main process
 * (docs/dev/phases/P11-browser.md 接口与数据): every method is one port B
 * `browser.*` call. In the Electron app the deferred instance is bound to the
 * platform channel once the port arrives; tests inject a fake directly via
 * `CoreServicesOptions.browserRpc`.
 */

export interface BrowserPageKey {
  botId: string;
  conversationId: string;
}

/** Minimal client surface (the shared RpcChannel satisfies it structurally). */
export interface BrowserRpcClient {
  call(method: string, input?: unknown): Promise<unknown>;
  /** Fails in-flight calls when the binding goes away (core restart/close). */
  rejectPending(reason: string): void;
}

export interface BrowserHostRpc {
  ensurePage(
    input: BrowserPageKey & {
      /** W8: `bot:{botId}` / `shared:{profileId}` — the host derives the partition. */
      profileKey: string;
      networkContext: BrowserNetworkContext;
      downloadsDir: string;
    },
  ): Promise<{ ok: true }>;
  navigate(
    input: BrowserPageKey & { url: string },
  ): Promise<{ ok: true; title: string; url: string }>;
  snapshot(input: BrowserPageKey): Promise<BrowserSnapshotOutput>;
  /*
   * W1: actions resolve with `outcome: 'completed'` (+ `navigated`, and
   * `passwordField` for type); failures are AppErrors whose `details.phase`
   * says whether the side-effecting CDP call was already sent.
   */
  click(input: BrowserPageKey & { ref: string }): Promise<BrowserActionOutput>;
  type(input: BrowserPageKey & { ref: string; text: string }): Promise<BrowserActionOutput>;
  press(input: BrowserPageKey & { key: string }): Promise<BrowserActionOutput>;
  scroll(
    input: BrowserPageKey & { direction: 'up' | 'down'; amount: number },
  ): Promise<BrowserActionOutput>;
  screenshot(input: BrowserPageKey): Promise<BrowserScreenshotOutput>;
  back(input: BrowserPageKey): Promise<BrowserActionOutput>;
  close(input: BrowserPageKey & { permanent?: boolean; force?: boolean }): Promise<{ ok: true }>;
  setNetworkContext(
    input: BrowserPageKey & { networkContext: BrowserNetworkContext },
  ): Promise<{ ok: true }>;
  clearBotData(input: { botId: string }): Promise<{ ok: true }>;
  /** W8: closes every page of the bot (its browser profile was switched). */
  closeBotPages(input: { botId: string }): Promise<{ ok: true }>;
  /** W8: wipes a shared profile's storage (`remove` = deleted: tombstone + directory). */
  clearProfileData(input: { profileId: string; remove?: boolean }): Promise<{ ok: true }>;
  /**
   * 清空 Bot 自己的浏览器资料（站点存储 + HTTP 缓存）：关闭页面、清 session 粒度
   * 的数据，不删资料目录、不 tombstone。只接受私有资料 `bot:{botId}`。
   */
  clearBotBrowserData(input: { botId: string; profileKey: string }): Promise<{ ok: true }>;
  /**
   * W7 确定性监看：a hidden background page keyed `botId|watch:{watchId}` in
   * the bot's effective profile loads `url` under the network rules, returns
   * the body text (or `selector`'s) and closes. Never shown, never kept.
   */
  fetchText(input: {
    botId: string;
    watchId: string;
    profileKey: string;
    networkContext: BrowserNetworkContext;
    url: string;
    selector?: string;
    extraSelectors?: string[];
  }): Promise<BrowserFetchTextOutput>;
  /** 真实浏览器本地 relay 状态（可选：老宿主 / 测试 fake 无此能力）。 */
  browserRealRelayStatus?(): Promise<RealBrowserRelayStatus>;
  /** 生成一次性配对码（真实浏览器扩展配对用；只返回一次）。 */
  browserRealCreatePairing?(): Promise<RealBrowserCreatePairingOutput>;
  /** 重置真实浏览器配对（断开扩展并要求重新配对）。 */
  browserRealResetPairing?(): Promise<{ ok: true }>;
}

/** 驱动配置：每次调用实时读设置（用户切换后下一次工具调用立即生效）。 */
export interface BrowserDriverConfig {
  /** 真实浏览器可选驱动是否开启（失败按关闭处理）。 */
  isRealEnabled: () => Promise<boolean>;
  /** 解析后的允许域名后缀（传给真实驱动 ensurePage）。 */
  allowedOrigins: () => Promise<string[]>;
}

/** 可路由到真实驱动的交互页面方法（fetchText / 清理类除外）。 */
const REAL_ROUTED_METHODS: ReadonlySet<string> = new Set([
  'browser.ensurePage',
  'browser.navigate',
  'browser.snapshot',
  'browser.click',
  'browser.type',
  'browser.press',
  'browser.scroll',
  'browser.screenshot',
  'browser.back',
  'browser.close',
  'browser.setNetworkContext',
]);

function unavailable(): AppError {
  return new AppError('BROWSER_UNAVAILABLE', '浏览器宿主未连接');
}

/** Reason in-flight calls are rejected with when the port B binding is replaced. */
const HOST_DISCONNECTED = 'browser host disconnected';

/**
 * W7: the call failed because no browser host is connected — not bound yet
 * (startup), or the binding went away while it ran (the pending call then
 * surfaces as INTERNAL "browser host disconnected"). Not the page's fault.
 */
export function isBrowserHostUnavailable(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  if (error.code === 'BROWSER_UNAVAILABLE') return true;
  return error.code === 'INTERNAL' && error.message === HOST_DISCONNECTED;
}

/** One facade dispatch per method (used when a test fake is bound). */
const FACADE_METHODS: Record<string, (facade: BrowserHostRpc, input: unknown) => Promise<unknown>> =
  {
    'browser.ensurePage': (f, i) => f.ensurePage(i as never),
    'browser.navigate': (f, i) => f.navigate(i as never),
    'browser.snapshot': (f, i) => f.snapshot(i as never),
    'browser.click': (f, i) => f.click(i as never),
    'browser.type': (f, i) => f.type(i as never),
    'browser.press': (f, i) => f.press(i as never),
    'browser.scroll': (f, i) => f.scroll(i as never),
    'browser.screenshot': (f, i) => f.screenshot(i as never),
    'browser.back': (f, i) => f.back(i as never),
    'browser.close': (f, i) => f.close(i as never),
    'browser.setNetworkContext': (f, i) => f.setNetworkContext(i as never),
    'browser.clearBotData': (f, i) => f.clearBotData(i as never),
    'browser.closeBotPages': (f, i) => f.closeBotPages(i as never),
    'browser.clearProfileData': (f, i) => f.clearProfileData(i as never),
    'browser.clearBotBrowserData': (f, i) => f.clearBotBrowserData(i as never),
    'browser.fetchText': (f, i) => f.fetchText(i as never),
  };

class DeferredRpc implements BrowserHostRpc {
  #client: BrowserRpcClient | null = null;
  /** In-process target (test fake); takes precedence over the port B client. */
  #facade: BrowserHostRpc | null = null;
  /** 可选真实浏览器驱动配置（settings 就绪后由 core 注入）。 */
  #driver: BrowserDriverConfig | null = null;

  configureDriver(config: BrowserDriverConfig | null): void {
    this.#driver = config;
  }

  async #realEnabled(): Promise<boolean> {
    if (this.#driver === null) return false;
    try {
      return await this.#driver.isRealEnabled();
    } catch {
      return false;
    }
  }

  /** 真实模式下的 ensurePage 附加允许域名后缀（失败 = 空 = 只走网络规则）。 */
  async #withAllowedOrigins(input: unknown): Promise<unknown> {
    if (this.#driver === null || input === null || typeof input !== 'object') return input;
    let allowedOrigins: string[] = [];
    try {
      allowedOrigins = await this.#driver.allowedOrigins();
    } catch {
      // 读取失败：空列表 = 只走内置网络规则（白名单不生效）。
    }
    return { ...(input as Record<string, unknown>), allowedOrigins };
  }

  readonly #boundListeners = new Set<() => void>();

  bind(client: BrowserRpcClient | null): void {
    // Fail everything still in flight: pages die with the transport.
    this.#client?.rejectPending(HOST_DISCONNECTED);
    this.#client = client;
    if (client !== null) this.#notifyBound();
  }

  /** Binds an in-process implementation (integration tests). */
  bindFacade(facade: BrowserHostRpc | null): void {
    this.#facade = facade;
    if (facade !== null) this.#notifyBound();
  }

  onBound(listener: () => void): () => void {
    this.#boundListeners.add(listener);
    return () => {
      this.#boundListeners.delete(listener);
    };
  }

  #notifyBound(): void {
    for (const listener of [...this.#boundListeners]) {
      try {
        listener();
      } catch {
        // A listener's failure never breaks the binding.
      }
    }
  }

  async #dispatch<T>(
    method: string,
    input: unknown,
    output: ZodType<T>,
    target: 'auto' | 'builtin' | 'real',
  ): Promise<T> {
    const facade = this.#facade;
    if (facade !== null) {
      // 测试 fake 不区分驱动：统一走内置 fake 方法。
      const dispatch = FACADE_METHODS[method];
      if (dispatch === undefined) throw unavailable();
      return output.parse(await dispatch(facade, input));
    }
    const client = this.#client;
    if (client === null) throw unavailable();
    const useReal = target === 'real' || (target === 'auto' && (await this.#realEnabled()));
    const routeReal =
      useReal &&
      (target === 'real' || REAL_ROUTED_METHODS.has(method)) &&
      method.startsWith('browser.');
    if (routeReal) {
      const realMethod = `realBrowser.${method.slice('browser.'.length)}`;
      const payload =
        method === 'browser.ensurePage' ? await this.#withAllowedOrigins(input) : input;
      return output.parse(await client.call(realMethod, payload));
    }
    return output.parse(await client.call(method, input));
  }

  async #call<T>(method: string, input: unknown, output: ZodType<T>): Promise<T> {
    return this.#dispatch(method, input, output, 'auto');
  }

  /** 清理类方法两个驱动都清（真实模式失败时仍清内置状态；选中驱动失败才报错）。 */
  async #cleanupBoth(method: string, input: unknown): Promise<{ ok: true }> {
    // 测试 fake（bindFacade）没有双驱动之分：只调用一次。
    if (this.#facade !== null) return this.#call(method, input, okOutputSchema);
    const preferReal = await this.#realEnabled();
    const targets: Array<'real' | 'builtin'> = preferReal
      ? ['real', 'builtin']
      : ['builtin', 'real'];
    let selectedOk = false;
    let firstError: unknown = null;
    for (const target of targets) {
      try {
        await this.#dispatch(method, input, okOutputSchema, target);
        if (target === targets[0]) selectedOk = true;
      } catch (error) {
        if (firstError === null) firstError = error;
      }
    }
    if (!selectedOk && firstError !== null) throw firstError;
    return { ok: true };
  }

  #relayCall<T>(method: string, output: ZodType<T>): Promise<T> {
    const facade = this.#facade;
    if (facade !== null) {
      if (method === 'realBrowser.relayStatus' && facade.browserRealRelayStatus !== undefined) {
        return facade.browserRealRelayStatus().then((value) => output.parse(value));
      }
      if (method === 'realBrowser.createPairing' && facade.browserRealCreatePairing !== undefined) {
        return facade.browserRealCreatePairing().then((value) => output.parse(value));
      }
      if (method === 'realBrowser.resetPairing' && facade.browserRealResetPairing !== undefined) {
        return facade.browserRealResetPairing().then((value) => output.parse(value));
      }
      return Promise.reject(unavailable());
    }
    const client = this.#client;
    if (client === null) return Promise.reject(unavailable());
    return client.call(method, undefined).then((value) => output.parse(value));
  }

  ensurePage(input: Parameters<BrowserHostRpc['ensurePage']>[0]) {
    // W8: another profile for this page = the host recreates it — the W1
    // state (no-progress streak, screenshot dedupe) belongs to the old page.
    if (notePageProfile(this, input, input.profileKey)) dropBrowserPageState(this, input);
    return this.#call('browser.ensurePage', input, browserEnsurePageOutputSchema);
  }

  navigate(input: Parameters<BrowserHostRpc['navigate']>[0]) {
    return this.#call('browser.navigate', input, browserNavigateOutputSchema);
  }

  snapshot(input: Parameters<BrowserHostRpc['snapshot']>[0]) {
    return this.#call('browser.snapshot', input, browserSnapshotOutputSchema);
  }

  click(input: Parameters<BrowserHostRpc['click']>[0]) {
    return this.#call('browser.click', input, browserActionOutputSchema);
  }

  type(input: Parameters<BrowserHostRpc['type']>[0]) {
    return this.#call('browser.type', input, browserActionOutputSchema);
  }

  press(input: Parameters<BrowserHostRpc['press']>[0]) {
    return this.#call('browser.press', input, browserActionOutputSchema);
  }

  scroll(input: Parameters<BrowserHostRpc['scroll']>[0]) {
    return this.#call('browser.scroll', input, browserActionOutputSchema);
  }

  screenshot(input: Parameters<BrowserHostRpc['screenshot']>[0]) {
    return this.#call('browser.screenshot', input, browserScreenshotOutputSchema);
  }

  back(input: Parameters<BrowserHostRpc['back']>[0]) {
    return this.#call('browser.back', input, browserActionOutputSchema);
  }

  close(input: Parameters<BrowserHostRpc['close']>[0]) {
    // Deletion cascade (permanent): forget the W1 page state with the page.
    if (input.permanent === true) dropBrowserPageState(this, input);
    return this.#call('browser.close', input, okOutputSchema);
  }

  setNetworkContext(input: Parameters<BrowserHostRpc['setNetworkContext']>[0]) {
    return this.#call('browser.setNetworkContext', input, okOutputSchema);
  }

  clearBotData(input: Parameters<BrowserHostRpc['clearBotData']>[0]) {
    dropBotBrowserPageStates(this, input.botId);
    return this.#cleanupBoth('browser.clearBotData', input);
  }

  closeBotPages(input: Parameters<BrowserHostRpc['closeBotPages']>[0]) {
    // The pages are gone: a reopened page (new profile) starts clean.
    dropBotBrowserPageStates(this, input.botId);
    return this.#cleanupBoth('browser.closeBotPages', input);
  }

  fetchText(input: Parameters<BrowserHostRpc['fetchText']>[0]) {
    // W7 后台监看固定走内置宿主：真实模式不接管隐藏取页（见设计文档限制）。
    return this.#dispatch('browser.fetchText', input, browserFetchTextOutputSchema, 'builtin');
  }

  clearProfileData(input: Parameters<BrowserHostRpc['clearProfileData']>[0]) {
    // The host closes every page on the profile (clear and delete alike).
    dropProfileBrowserPageStates(this, `shared:${input.profileId}`);
    return this.#cleanupBoth('browser.clearProfileData', input);
  }

  clearBotBrowserData(input: Parameters<BrowserHostRpc['clearBotBrowserData']>[0]) {
    // The host closes the bot's pages and wipes the partition data.
    dropBotBrowserPageStates(this, input.botId);
    return this.#cleanupBoth('browser.clearBotBrowserData', input);
  }

  browserRealRelayStatus(): Promise<RealBrowserRelayStatus> {
    return this.#relayCall('realBrowser.relayStatus', realBrowserRelayStatusOutputSchema);
  }

  browserRealCreatePairing(): Promise<RealBrowserCreatePairingOutput> {
    return this.#relayCall('realBrowser.createPairing', realBrowserCreatePairingOutputSchema);
  }

  browserRealResetPairing(): Promise<{ ok: true }> {
    return this.#relayCall('realBrowser.resetPairing', realBrowserResetPairingOutputSchema);
  }
}

export type DeferredBrowserHostRpc = BrowserHostRpc & {
  bind(client: BrowserRpcClient | null): void;
  /** Binds an in-process implementation (integration test fakes). */
  bindFacade(facade: BrowserHostRpc | null): void;
  /** 注入驱动配置（core start 在 settings 就绪后调用）。 */
  configureDriver(config: BrowserDriverConfig | null): void;
  /** 真实浏览器 relay 控制面（设置卡 / Bot 控制用）。 */
  browserRealRelayStatus(): Promise<RealBrowserRelayStatus>;
  browserRealCreatePairing(): Promise<RealBrowserCreatePairingOutput>;
  browserRealResetPairing(): Promise<{ ok: true }>;
  /**
   * W7: called whenever a host gets bound (port B arrived / re-bound, or a
   * test fake) — work deferred while the host was unavailable resumes.
   */
  onBound(listener: () => void): () => void;
};

/** The unbound-by-default facade used when no client was injected yet. */
export function createBrowserHostRpc(): DeferredBrowserHostRpc {
  return new DeferredRpc();
}

// --- W1 per-page tool state ----------------------------------------------------

/**
 * Core-side memory of one bot page (W1 浏览器动作确定性, keyed by Bot per host
 * handle — the page is Bot-level and shared across conversations / tasks): the
 * last snapshot's hash and element fingerprints (action signatures), the
 * no-progress streak and the last screenshot hash. Run-scoped parts (streak,
 * screenshot) reset when another run touches the page — a new run's model never
 * saw the earlier screenshot, and a user-requested retry in a new turn is not a
 * loop.
 */
export interface BrowserPageState {
  runId: string;
  /** sha256 of the last rendered snapshot with ref ids stripped (null = none yet). */
  snapshotHash: string | null;
  /** ref → "role|name" of the last snapshot (signature of an action on that ref). */
  elements: Map<string, string>;
  /** Consecutive executions of one signature that left the snapshot unchanged. */
  streak: { signature: string; snapshotHash: string; count: number } | null;
  /** sha256 of the last screenshot returned as an image in this run. */
  screenshotHash: string | null;
}

/** Bots remembered per host handle (oldest dropped first). */
const PAGE_STATE_MAX = 256;
const pageStates = new WeakMap<object, Map<string, BrowserPageState>>();
/** W8: the profile key each Bot's page was last ensured with (per host handle). */
const pageProfiles = new WeakMap<object, Map<string, string>>();

/** The state map key: Bot-level page ⇒ one state entry per Bot. */
function pageStateKey(key: BrowserPageKey): string {
  return key.botId;
}

/** Records the page's profile key; true when it differs from the last one seen. */
function notePageProfile(host: BrowserHostRpc, key: BrowserPageKey, profileKey: string): boolean {
  let profiles = pageProfiles.get(host);
  if (profiles === undefined) {
    profiles = new Map();
    pageProfiles.set(host, profiles);
  }
  const mapKey = pageStateKey(key);
  const previous = profiles.get(mapKey);
  profiles.delete(mapKey);
  profiles.set(mapKey, profileKey);
  if (profiles.size > PAGE_STATE_MAX) {
    const oldest = profiles.keys().next().value;
    if (oldest !== undefined) profiles.delete(oldest);
  }
  return previous !== undefined && previous !== profileKey;
}

/** W8: forgets every page on a profile (clearProfileData closes them). */
export function dropProfileBrowserPageStates(host: BrowserHostRpc, profileKey: string): void {
  const profiles = pageProfiles.get(host);
  if (profiles === undefined) return;
  for (const [key, value] of [...profiles.entries()]) {
    if (value !== profileKey) continue;
    profiles.delete(key);
    pageStates.get(host)?.delete(key);
  }
}

export function browserPageState(
  host: BrowserHostRpc,
  key: BrowserPageKey,
  runId: string,
): BrowserPageState {
  let pages = pageStates.get(host);
  if (pages === undefined) {
    pages = new Map();
    pageStates.set(host, pages);
  }
  const mapKey = pageStateKey(key);
  let state = pages.get(mapKey);
  if (state === undefined) {
    state = { runId, snapshotHash: null, elements: new Map(), streak: null, screenshotHash: null };
    pages.set(mapKey, state);
    if (pages.size > PAGE_STATE_MAX) {
      const oldest = pages.keys().next().value;
      if (oldest !== undefined) pages.delete(oldest);
    }
  } else if (state.runId !== runId) {
    state.runId = runId;
    state.streak = null;
    state.screenshotHash = null;
  }
  return state;
}

/** Forgets a page (browser_close): a reopened page starts clean. */
export function dropBrowserPageState(host: BrowserHostRpc, key: BrowserPageKey): void {
  pageStates.get(host)?.delete(pageStateKey(key));
}

/** Forgets the bot's page state (bot deletion / page close). */
export function dropBotBrowserPageStates(host: BrowserHostRpc, botId: string): void {
  pageStates.get(host)?.delete(botId);
}
