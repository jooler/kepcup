import path from 'node:path';
import {
  AppError,
  BROWSER_NAVIGATION_TIMEOUT_MS,
  BROWSER_SCREENSHOT_MAX_BASE64_CHARS,
  BROWSER_SNAPSHOT_MAX_ELEMENTS,
  BROWSER_SNAPSHOT_MAX_TEXT_CHARS,
  BROWSER_VIEWPORT_HEIGHT,
  BROWSER_VIEWPORT_WIDTH,
  blockReasonText,
  buildSnapshotSummary,
  type AxtreeNode,
  type BrowserActionOutput,
  type BrowserFetchTextOutput,
  type BrowserNetworkContext,
  type BrowserScreenshotOutput,
  type BrowserSnapshotOutput,
  type RealBrowserCreatePairingOutput,
  type RealBrowserRelayStatus,
  type RefFingerprint,
  type RequestDecision,
} from '@kepcup/shared';
import {
  axStateDigest,
  backAction,
  clickAction,
  pressAction,
  scrollAction,
  typeAction,
  type PageOps,
} from './browser-actions.js';
import { pageClosed, toPageError } from './browser-action-phase.js';
import { HostDnsResolver } from './dns-resolver.js';
import { RealBrowserRelay } from './real-browser-relay.js';
import { decideRealBrowserRequest } from './real-browser-net.js';

/**
 * 真实浏览器可选驱动（docs/design/69-real-browser-driver.md）：桌面主进程侧
 * 的 BrowserHost 等价实现。与内置 BrowserHost 对齐同一组 `browser.*` 语义
 * （ensurePage / navigate / snapshot / click / type / press / scroll / screenshot /
 * back / close / setNetworkContext / clear*），但经本地 loopback relay 请求已配对
 * 的 Chrome MV3 扩展，由扩展内 `chrome.debugger` 执行 CDP。
 *
 * 复用内置驱动的纯逻辑：
 * - 动作流程与三态 phase：`browser-actions.ts` 的 clickAction / typeAction / …
 *   与 `axStateDigest`（同一个 PageOps 接口，CDP 命令经 relay 转发）；
 * - 快照生成与 ref 指纹：shared 的 `buildSnapshotSummary` + `RefFingerprint`；
 * - 网络判定：`decideRealBrowserRequest`（同一 DNS fail-closed 规则）。
 *
 * 真实模式无法提供与内置驱动完全相同的隔离（单 Chrome profile 共享 cookie、
 * 站点权限无法全拒、service worker 请求不经页面 Fetch 域、网页监看 fetchText
 * 固定走内置宿主）——见设计文档「已知限制」与设置卡风险文案。
 */

interface RealPageState {
  botId: string;
  conversations: Set<string>;
  activeConversationId: string;
  profileKey: string;
  context: BrowserNetworkContext;
  downloadsByConversation: Map<string, string>;
  refs: Map<string, RefFingerprint>;
  refsValid: boolean;
  navigationSeq: number;
  domReady: boolean;
  canGoBack: boolean;
  paused: boolean;
  lastBlocked: { host: string; reason: string } | null;
  closed: boolean;
  queue: Promise<void>;
  backPending: Promise<void> | null;
}

function botKey(botId: string): string {
  return `bot:${botId}`;
}

function pairKey(botId: string, conversationId: string): string {
  return `${botId}\u0000${conversationId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const PROFILE_KEY = /^(bot|shared):([A-Za-z0-9_-]{1,64})$/u;

export interface RealBrowserHostOptions {
  /** 数据目录（= sessionDataRoot(env)；持久化扩展令牌哈希所在处）。 */
  dataDir: string;
  now?: () => number;
  /** 注入 DNS 解析器（测试）；缺省真实 HostDnsResolver。 */
  resolver?: HostDnsResolver;
}

export class RealBrowserHost {
  readonly #relay: RealBrowserRelay;
  readonly #resolver: HostDnsResolver;
  readonly #pages = new Map<string, RealPageState>();
  readonly #tombstonedBots = new Set<string>();
  readonly #tombstonedPairs = new Set<string>();
  readonly #tombstonedProfiles = new Set<string>();
  #closed = false;

  constructor(options: RealBrowserHostOptions) {
    this.#resolver = options.resolver ?? new HostDnsResolver();
    this.#relay = new RealBrowserRelay({
      dataDir: options.dataDir,
      ...(options.now !== undefined ? { now: options.now } : {}),
      onRequest: (method, params) => this.#handleExtensionRequest(method, params),
      onEvent: (method, params) => this.#handleExtensionEvent(method, params),
    });
  }

  // --- relay control plane ---------------------------------------------------

  relayStatus(): Promise<RealBrowserRelayStatus> {
    return this.#relay.status();
  }

  createPairing(): Promise<RealBrowserCreatePairingOutput> {
    return this.#relay.createPairing();
  }

  resetPairing(): Promise<{ ok: true }> {
    return this.#relay.resetPairing();
  }

  /** 启动本地 relay（优先持久端口，其次固定候选端口段），返回实际监听端口。 */
  async ensureStarted(): Promise<{ ok: true; port: number }> {
    const port = await this.#relay.ensureStarted();
    return { ok: true, port };
  }

  /** 启动时已配对则自动监听（无需等到首次配对 / 使用）。 */
  async startIfPaired(): Promise<void> {
    if (!this.#relay.paired) return;
    await this.#relay.ensureStarted();
  }

  /** 应用退出：关闭本地 relay 与所有页面状态（与 browser.* 的 close 不同名）。 */
  async shutdown(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const page of this.#pages.values()) page.closed = true;
    this.#pages.clear();
    await this.#relay.close();
  }

  // --- BrowserHostRpc-shaped methods -----------------------------------------

  ensurePage(input: {
    botId: string;
    conversationId: string;
    profileKey: string;
    networkContext: BrowserNetworkContext;
    downloadsDir: string;
  }): Promise<{ ok: true }> {
    return this.#ensurePage(input);
  }

  async #ensurePage(input: {
    botId: string;
    conversationId: string;
    profileKey: string;
    networkContext: BrowserNetworkContext;
    downloadsDir: string;
  }): Promise<{ ok: true }> {
    if (this.#tombstonedBots.has(input.botId)) {
      throw new AppError('BROWSER_BOT_DELETED', '该 Bot 已删除，浏览器页面不可用');
    }
    if (this.#tombstonedPairs.has(pairKey(input.botId, input.conversationId))) {
      throw new AppError('BROWSER_CONVERSATION_DELETED', '该对话已删除，浏览器页面不可用');
    }
    const parsedProfile = PROFILE_KEY.exec(input.profileKey);
    if (parsedProfile === null) {
      throw new AppError('INVALID_INPUT', '无效的浏览器资料键');
    }
    if (parsedProfile[1] === 'bot' && parsedProfile[2] !== input.botId) {
      throw new AppError('INVALID_INPUT', '私有浏览器资料只属于它自己的 Bot');
    }
    if (parsedProfile[1] === 'shared' && this.#tombstonedProfiles.has(parsedProfile[2] ?? '')) {
      throw new AppError('BROWSER_PAGE_CLOSED', '该共享浏览器资料已删除');
    }
    if (!path.isAbsolute(input.downloadsDir)) {
      throw new AppError('INVALID_INPUT', '下载目录必须是绝对路径');
    }
    const key = botKey(input.botId);
    const existing = this.#pages.get(key);
    if (existing !== undefined && existing.profileKey !== input.profileKey) {
      // 资料切换：关闭旧标签页并重建（真实 Chrome 无法切换 profile）。
      await this.#destroyPage(existing);
    }
    let page = this.#pages.get(key);
    if (page === undefined || page.closed) {
      page = {
        botId: input.botId,
        conversations: new Set(),
        activeConversationId: '',
        profileKey: input.profileKey,
        context: input.networkContext,
        downloadsByConversation: new Map(),
        refs: new Map(),
        refsValid: false,
        navigationSeq: 0,
        domReady: false,
        canGoBack: false,
        paused: false,
        lastBlocked: null,
        closed: false,
        queue: Promise.resolve(),
        backPending: null,
      };
      this.#pages.set(key, page);
    }
    page.profileKey = input.profileKey;
    page.context = input.networkContext;
    page.activeConversationId = input.conversationId;
    page.conversations.add(input.conversationId);
    page.downloadsByConversation.set(input.conversationId, input.downloadsDir);
    try {
      const result = await this.#relay.request('page.ensure', {
        botId: input.botId,
        profileKey: input.profileKey,
        downloadsDir: input.downloadsDir,
        active: true,
      });
      page.paused = isRecord(result) && result['paused'] === true;
    } catch (error) {
      throw toPageError(error);
    }
    return { ok: true };
  }

  async navigate(input: {
    botId: string;
    conversationId: string;
    url: string;
  }): Promise<{ ok: true; title: string; url: string }> {
    const page = this.#pageOf(input.botId, input.conversationId);
    this.#assertControl(page);
    if (!isHttpUrl(input.url)) {
      throw new AppError('INVALID_INPUT', '浏览器只能打开 http/https 网页');
    }
    return await this.#runOp(page, input.conversationId, async () => {
      this.#assertControl(page);
      page.lastBlocked = null;
      try {
        const result = await this.#relay.request(
          'page.navigate',
          { botId: page.botId, url: input.url },
          BROWSER_NAVIGATION_TIMEOUT_MS + 5_000,
        );
        const record = isRecord(result) ? result : {};
        return {
          ok: true as const,
          title: typeof record['title'] === 'string' ? record['title'] : '',
          url: typeof record['url'] === 'string' ? record['url'] : input.url,
        };
      } catch (error) {
        const mapped = toPageError(error);
        // 回调在 await 期间可能写入 lastBlocked；显式取宽类型避开控制流窄化。
        const blocked = page.lastBlocked as { host: string; reason: string } | null;
        if (blocked !== null && mapped.code === 'BROWSER_PAGE_CLOSED') {
          throw new AppError(
            'BROWSER_BLOCKED',
            `真实浏览器请求被网络规则拦截：${blockReasonText(blocked.reason as never)}（${blocked.host}）`,
          );
        }
        throw mapped;
      }
    });
  }

  async snapshot(input: { botId: string; conversationId: string }): Promise<BrowserSnapshotOutput> {
    const page = this.#pageOf(input.botId, input.conversationId);
    return await this.#runOp(page, input.conversationId, async () => {
      await this.#settle(page);
      let raw: unknown;
      try {
        raw = await this.#relay.request('page.snapshot', { botId: page.botId });
      } catch (error) {
        throw toPageError(error);
      }
      const record = isRecord(raw) ? raw : {};
      const nodes = Array.isArray(record['nodes']) ? (record['nodes'] as AxtreeNode[]) : [];
      const summary = buildSnapshotSummary(nodes, {
        maxElements: BROWSER_SNAPSHOT_MAX_ELEMENTS,
        maxTextChars: BROWSER_SNAPSHOT_MAX_TEXT_CHARS,
      });
      const fingerprints = new Map<string, RefFingerprint>();
      for (const element of summary.elements) {
        const backendNodeId = summary.refs.get(element.ref);
        if (backendNodeId === undefined) continue;
        fingerprints.set(element.ref, { backendNodeId, role: element.role, name: element.name });
      }
      page.refs = fingerprints;
      page.refsValid = true;
      const stateDigest = axStateDigest(
        nodes,
        new Set([...fingerprints.values()].map((fp) => fp.backendNodeId)),
      );
      const title = typeof record['title'] === 'string' ? record['title'] : '';
      const url = typeof record['url'] === 'string' ? record['url'] : '';
      return {
        title,
        url,
        elements: summary.elements,
        elementsTruncated: summary.elementsTruncated,
        elementsOmitted: summary.elementsOmitted,
        stateDigest,
        text: summary.text,
        textTruncated: summary.textTruncated,
      };
    });
  }

  click(input: {
    botId: string;
    conversationId: string;
    ref: string;
  }): Promise<BrowserActionOutput> {
    const page = this.#pageOf(input.botId, input.conversationId);
    return this.#runOp(page, input.conversationId, () =>
      clickAction(() => this.#ops(page), input.ref),
    );
  }

  type(input: {
    botId: string;
    conversationId: string;
    ref: string;
    text: string;
  }): Promise<BrowserActionOutput> {
    const page = this.#pageOf(input.botId, input.conversationId);
    return this.#runOp(page, input.conversationId, () =>
      typeAction(() => this.#ops(page), input.ref, input.text),
    );
  }

  press(input: {
    botId: string;
    conversationId: string;
    key: string;
  }): Promise<BrowserActionOutput> {
    const page = this.#pageOf(input.botId, input.conversationId);
    return this.#runOp(page, input.conversationId, () =>
      pressAction(() => this.#ops(page), input.key),
    );
  }

  scroll(input: {
    botId: string;
    conversationId: string;
    direction: 'up' | 'down';
    amount: number;
  }): Promise<BrowserActionOutput> {
    const page = this.#pageOf(input.botId, input.conversationId);
    return this.#runOp(page, input.conversationId, () =>
      scrollAction(() => this.#ops(page), input.direction, input.amount),
    );
  }

  async screenshot(input: {
    botId: string;
    conversationId: string;
  }): Promise<BrowserScreenshotOutput> {
    const page = this.#pageOf(input.botId, input.conversationId);
    return await this.#runOp(page, input.conversationId, async () => {
      await this.#settle(page);
      let shot: unknown;
      try {
        shot = await this.#sendCdp(page, 'Page.captureScreenshot', { format: 'png' });
      } catch (error) {
        throw toPageError(error);
      }
      const data = isRecord(shot) && typeof shot['data'] === 'string' ? shot['data'] : '';
      if (data.length === 0) throw new AppError('INTERNAL', '真实浏览器截图失败');
      if (data.length > BROWSER_SCREENSHOT_MAX_BASE64_CHARS) {
        throw new AppError('INTERNAL', '截图数据超出大小上限');
      }
      const dims = await this.#evalValue(
        page,
        '({ width: window.innerWidth, height: window.innerHeight })',
      ).catch(() => null);
      const width =
        isRecord(dims) && typeof dims['width'] === 'number' && dims['width'] > 0
          ? Math.round(dims['width'])
          : BROWSER_VIEWPORT_WIDTH;
      const height =
        isRecord(dims) && typeof dims['height'] === 'number' && dims['height'] > 0
          ? Math.round(dims['height'])
          : BROWSER_VIEWPORT_HEIGHT;
      return { dataBase64: data, mimeType: 'image/png' as const, width, height };
    });
  }

  back(input: { botId: string; conversationId: string }): Promise<BrowserActionOutput> {
    const page = this.#pageOf(input.botId, input.conversationId);
    return this.#runOp(page, input.conversationId, () => backAction(() => this.#ops(page)));
  }

  async close(input: {
    botId: string;
    conversationId: string;
    permanent?: boolean;
    force?: boolean;
  }): Promise<{ ok: true }> {
    const page = this.#pages.get(botKey(input.botId));
    if (input.permanent === true) {
      this.#tombstonedPairs.add(pairKey(input.botId, input.conversationId));
      if (page !== undefined && !page.closed) {
        await this.#detachConversation(page, input.conversationId);
      }
      return { ok: true };
    }
    if (page !== undefined && !page.closed && input.force !== true) {
      this.#assertControl(page);
    }
    if (page !== undefined && !page.closed) await this.#destroyPage(page);
    return { ok: true };
  }

  setNetworkContext(input: {
    botId: string;
    conversationId: string;
    networkContext: BrowserNetworkContext;
  }): { ok: true } {
    if (this.#tombstonedBots.has(input.botId)) {
      throw new AppError('BROWSER_BOT_DELETED', '该 Bot 已删除，浏览器页面不可用');
    }
    const page = this.#pages.get(botKey(input.botId));
    if (page === undefined || page.closed) {
      throw new AppError('BROWSER_PAGE_CLOSED', '浏览器页面未打开或已关闭');
    }
    if (page.activeConversationId === input.conversationId) page.context = input.networkContext;
    return { ok: true };
  }

  async clearBotData(input: { botId: string }): Promise<{ ok: true }> {
    for (const page of [...this.#pages.values()]) {
      if (page.botId === input.botId) await this.#destroyPage(page);
    }
    this.#tombstonedBots.add(input.botId);
    return { ok: true };
  }

  async closeBotPages(input: { botId: string }): Promise<{ ok: true }> {
    for (const page of [...this.#pages.values()]) {
      if (page.botId === input.botId) await this.#destroyPage(page);
    }
    return { ok: true };
  }

  async clearProfileData(input: { profileId: string; remove?: boolean }): Promise<{ ok: true }> {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(input.profileId)) {
      throw new AppError('INVALID_INPUT', '无效的浏览器资料 id');
    }
    for (const page of [...this.#pages.values()]) {
      if (page.profileKey === `shared:${input.profileId}`) await this.#destroyPage(page);
    }
    if (input.remove === true) this.#tombstonedProfiles.add(input.profileId);
    // 限制：真实浏览器使用用户的默认 Chrome profile，无法按 KepCup 资料清空
    // cookie / storage（见设计文档）；这里只关闭归属标签页并按需 tombstone。
    return { ok: true };
  }

  async clearBotBrowserData(input: { botId: string; profileKey: string }): Promise<{ ok: true }> {
    if (input.profileKey !== `bot:${input.botId}`) {
      throw new AppError('INVALID_INPUT', '只能清空本 Bot 自己的浏览器资料');
    }
    for (const page of [...this.#pages.values()]) {
      if (page.botId === input.botId) this.#assertControl(page);
    }
    for (const page of [...this.#pages.values()]) {
      if (page.botId === input.botId) await this.#destroyPage(page);
    }
    // 限制：真实浏览器使用用户自己的 Chrome 资料，无法按 KepCup 资料清空
    // cookie / storage（与 clearProfileData 一致）；这里只关闭该 Bot 的归属标签页。
    return { ok: true };
  }

  /** 真实模式不支持后台隐藏页取正文（core 路由固定把 fetchText 走内置宿主）。 */
  fetchText(_input: {
    botId: string;
    watchId: string;
    profileKey: string;
    networkContext: BrowserNetworkContext;
    url: string;
    selector?: string;
    extraSelectors?: string[];
  }): Promise<BrowserFetchTextOutput> {
    return Promise.reject(
      new AppError('BROWSER_UNAVAILABLE', '真实浏览器模式不支持后台取页（网页监看固定走内置宿主）'),
    );
  }

  // --- internals -------------------------------------------------------------

  #pageOf(botId: string, conversationId: string): RealPageState {
    if (this.#tombstonedBots.has(botId)) {
      throw new AppError('BROWSER_BOT_DELETED', '该 Bot 已删除，浏览器页面不可用');
    }
    const page = this.#pages.get(botKey(botId));
    if (page === undefined || page.closed) {
      throw new AppError('BROWSER_PAGE_CLOSED', '浏览器页面未打开或已关闭');
    }
    if (this.#tombstonedPairs.has(pairKey(botId, conversationId))) {
      throw new AppError('BROWSER_CONVERSATION_DELETED', '该对话已删除，浏览器页面不可用');
    }
    if (!page.conversations.has(conversationId)) {
      throw new AppError('BROWSER_PAGE_CLOSED', '浏览器页面未打开或已关闭');
    }
    page.activeConversationId = conversationId;
    return page;
  }

  #assertControl(page: RealPageState): void {
    if (page.paused) {
      throw new AppError(
        'BROWSER_USER_CONTROL',
        '用户正在真实浏览器中接管该页面（扩展弹窗里已暂停 Bot 操作）；等用户在扩展弹窗点「恢复 Bot」后再继续，或用 ask_user 请用户完成登录 / 验证码后恢复。',
      );
    }
  }

  #runOp<T>(page: RealPageState, conversationId: string, fn: () => Promise<T>): Promise<T> {
    const next = page.queue.then(async () => {
      this.#assertPageUsable(page, conversationId);
      return await fn();
    });
    page.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  #assertPageUsable(page: RealPageState, conversationId: string): void {
    if (this.#tombstonedBots.has(page.botId)) {
      throw new AppError('BROWSER_BOT_DELETED', '该 Bot 已删除，浏览器页面不可用');
    }
    if (this.#tombstonedPairs.has(pairKey(page.botId, conversationId))) {
      throw new AppError('BROWSER_CONVERSATION_DELETED', '该对话已删除，浏览器页面不可用');
    }
    if (page.closed || !page.conversations.has(conversationId)) {
      throw new AppError('BROWSER_PAGE_CLOSED', '浏览器页面未打开或已关闭');
    }
    page.activeConversationId = conversationId;
  }

  #ops(page: RealPageState): PageOps {
    if (page.closed) throw pageClosed();
    this.#assertControl(page);
    return {
      settle: (timeoutMs) => this.#settle(page, timeoutMs),
      initDom: () => this.#initDom(page),
      send: (method, params) => this.#sendCdp(page, method, params),
      assertControl: () => this.#assertControl(page),
      refFingerprint: (ref) => this.#refNode(page, ref),
      navigationSeq: () => page.navigationSeq,
      canGoBack: () => page.canGoBack,
      goBack: () => {
        page.backPending = this.#goBack(page);
      },
      delay,
    };
  }

  #refNode(page: RealPageState, ref: string): RefFingerprint {
    if (!page.refsValid || page.refs.size === 0) {
      throw new AppError('BROWSER_REF_UNKNOWN', '没有可用的元素引用，请先获取快照');
    }
    const fingerprint = page.refs.get(ref);
    if (fingerprint === undefined) {
      throw new AppError('BROWSER_REF_UNKNOWN', `引用 ${ref} 不存在或已失效，请重新获取快照`);
    }
    return fingerprint;
  }

  async #initDom(page: RealPageState): Promise<void> {
    if (page.domReady) return;
    await this.#sendCdp(page, 'DOM.enable', {});
    await this.#sendCdp(page, 'DOM.getDocument', { depth: 1 });
    page.domReady = true;
  }

  async #sendCdp(page: RealPageState, method: string, params: object): Promise<unknown> {
    if (page.closed) throw pageClosed();
    try {
      return await this.#relay.request('cdp', { botId: page.botId, method, params });
    } catch (error) {
      throw toPageError(error);
    }
  }

  async #evalValue(page: RealPageState, expression: string): Promise<unknown> {
    const response = await this.#sendCdp(page, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    if (!isRecord(response)) return null;
    if (response['exceptionDetails'] !== undefined) {
      throw new AppError('INTERNAL', '页面脚本执行异常');
    }
    const result = response['result'];
    return isRecord(result) ? result['value'] : null;
  }

  async #settle(page: RealPageState, timeoutMs = BROWSER_NAVIGATION_TIMEOUT_MS): Promise<void> {
    if (page.closed) throw pageClosed();
    const pending = page.backPending;
    if (pending !== null) {
      page.backPending = null;
      await pending;
    }
    const deadline = Date.now() + Math.max(timeoutMs, 100);
    for (;;) {
      if (page.closed) throw pageClosed();
      let ready = false;
      try {
        ready = (await this.#evalValue(page, 'document.readyState')) === 'complete';
      } catch (error) {
        if (error instanceof AppError && error.code === 'BROWSER_PAGE_CLOSED') throw error;
        // 导航中执行上下文可能被销毁：继续轮询直到超时。
      }
      if (ready) break;
      if (Date.now() >= deadline) break;
      await delay(60);
    }
    await delay(120);
    if (page.closed) throw pageClosed();
    try {
      const history = await this.#sendCdp(page, 'Page.getNavigationHistory', {});
      const record = isRecord(history) ? history : {};
      page.canGoBack = typeof record['currentIndex'] === 'number' && record['currentIndex'] > 0;
    } catch {
      page.canGoBack = false;
    }
  }

  async #goBack(page: RealPageState): Promise<void> {
    const before = await this.#evalValue(page, 'location.href').catch(() => null);
    await this.#sendCdp(page, 'Runtime.evaluate', { expression: 'history.back()' }).catch(
      () => undefined,
    );
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      if (page.closed) return;
      const href = await this.#evalValue(page, 'location.href').catch(() => null);
      if (typeof before === 'string' && typeof href === 'string' && href !== before) return;
      await delay(60);
    }
  }

  async #destroyPage(page: RealPageState): Promise<void> {
    if (page.closed) return;
    page.closed = true;
    const key = botKey(page.botId);
    if (this.#pages.get(key) === page) this.#pages.delete(key);
    try {
      await this.#relay.request('page.close', { botId: page.botId }, 5_000);
    } catch {
      // 扩展离线 / 标签页已手动关闭：宿主状态已经清理。
    }
  }

  async #detachConversation(page: RealPageState, conversationId: string): Promise<void> {
    if (!page.conversations.delete(conversationId)) return;
    page.downloadsByConversation.delete(conversationId);
    if (page.conversations.size === 0) {
      await this.#destroyPage(page);
      return;
    }
    if (page.activeConversationId === conversationId) {
      page.activeConversationId = '';
      page.context = { allowLoopback: false };
    }
  }

  async #handleExtensionRequest(method: string, params: unknown): Promise<unknown> {
    if (method !== 'net.decide') {
      throw new AppError('INVALID_INPUT', `不支持的扩展请求：${method}`);
    }
    if (
      !isRecord(params) ||
      typeof params['botId'] !== 'string' ||
      typeof params['url'] !== 'string'
    ) {
      throw new AppError('INVALID_INPUT', 'net.decide 参数无效');
    }
    const page = this.#pages.get(botKey(params['botId']));
    // fail-closed：没有对应 Bot 页面状态时拒绝。
    if (page === undefined || page.closed) {
      return { action: 'cancel', reason: 'page-unavailable' } satisfies RequestDecision;
    }
    const decision = await decideRealBrowserRequest(
      {
        url: params['url'],
        context: page.context,
      },
      this.#resolver,
    );
    if (decision.action === 'cancel') {
      const reason = decision.reason ?? 'page-unavailable';
      let host: string;
      try {
        host = new URL(params['url']).hostname;
      } catch {
        host = '';
      }
      page.lastBlocked = { host, reason };
      return { action: 'cancel', reason, text: blockReasonText(reason) };
    }
    return { action: 'allow' };
  }

  #handleExtensionEvent(method: string, params: unknown): void {
    if (!isRecord(params) || typeof params['botId'] !== 'string') return;
    const page = this.#pages.get(botKey(params['botId']));
    if (page === undefined) return;
    if (method === 'page.navigated') {
      page.refs = new Map();
      page.refsValid = false;
      page.navigationSeq += 1;
      page.domReady = false;
      return;
    }
    if (method === 'tab.state') {
      page.paused = params['paused'] === true;
      return;
    }
    if (method === 'page.closed') {
      // 用户手动关闭了受控标签页：丢弃宿主状态，下一次 ensurePage 重建。
      if (!page.closed) {
        page.closed = true;
        page.refs = new Map();
        page.refsValid = false;
        if (this.#pages.get(botKey(page.botId)) === page) this.#pages.delete(botKey(page.botId));
      }
    }
  }
}
