import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { REAL_BROWSER_EXTENSION_ID, type AxtreeNode } from '@kepcup/shared';
import { HostDnsResolver } from './dns-resolver.js';
import { RealBrowserHost } from './real-browser-host.js';

interface RelayMessage {
  type?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  ok?: boolean;
  value?: unknown;
  error?: { code?: string; message?: string };
}

class ExtError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const BOT = 'bot_1';
const PAIR = { botId: BOT, conversationId: 'conv_1' };
const DOWNLOADS = '/tmp/kepcup-test-downloads/run_1';

const SNAPSHOT_NODES: AxtreeNode[] = [
  {
    nodeId: 'node-1',
    ignored: false,
    role: { value: 'button' },
    name: { value: 'Go' },
    backendDOMNodeId: 42,
    properties: [{ name: 'checked', value: { value: false } }],
  },
  {
    nodeId: 'node-2',
    ignored: false,
    role: { value: 'StaticText' },
    name: { value: 'hello world' },
  },
];

class FakeExtension {
  readonly ws: WebSocket;
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  paused = false;
  #queue: RelayMessage[] = [];
  #waiters: Array<(message: RelayMessage) => void> = [];
  #reqSeq = 0;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      let message: RelayMessage;
      try {
        message = JSON.parse(String(event.data)) as RelayMessage;
      } catch {
        return;
      }
      if (message.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (message.type !== 'req') {
        const waiter = this.#waiters.shift();
        if (waiter !== undefined) waiter(message);
        else this.#queue.push(message);
        return;
      }
      void this.#handleRequest(message);
    });
  }

  static async connect(host: RealBrowserHost): Promise<FakeExtension> {
    const pairing = await host.createPairing();
    type NodeWebSocket = new (
      url: string,
      init?: { headers?: Record<string, string> },
    ) => WebSocket;
    const ws = new (WebSocket as unknown as NodeWebSocket)(`ws://127.0.0.1:${pairing.port}`, {
      headers: { Origin: `chrome-extension://${REAL_BROWSER_EXTENSION_ID}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('extension ws connect failed')), {
        once: true,
      });
    });
    const ext = new FakeExtension(ws);
    const authPromise = ext.#next((message) => message.type === 'auth_ok');
    ws.send(
      JSON.stringify({
        type: 'auth',
        code: pairing.code,
        name: 'Fake Extension',
        version: '9.9.9',
      }),
    );
    await authPromise;
    return ext;
  }

  #next(predicate: (message: RelayMessage) => boolean, timeoutMs = 2000): Promise<RelayMessage> {
    for (let i = 0; i < this.#queue.length; i += 1) {
      const candidate = this.#queue[i];
      if (candidate !== undefined && predicate(candidate)) {
        this.#queue.splice(i, 1);
        return Promise.resolve(candidate);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for relay message')),
        timeoutMs,
      );
      const waiter = (message: RelayMessage): void => {
        if (predicate(message)) {
          clearTimeout(timer);
          resolve(message);
        } else {
          this.#queue.push(message);
          this.#waiters.push(waiter);
        }
      };
      this.#waiters.push(waiter);
    });
  }

  async #handleRequest(message: RelayMessage): Promise<void> {
    const method = String(message.method);
    const params = message.params ?? {};
    this.requests.push({ method, params });
    try {
      const value = await this.#dispatch(method, params);
      this.ws.send(JSON.stringify({ type: 'res', id: message.id, ok: true, value }));
    } catch (error) {
      const code = error instanceof ExtError ? error.code : 'INTERNAL';
      const text = error instanceof Error ? error.message : String(error);
      this.ws.send(
        JSON.stringify({ type: 'res', id: message.id, ok: false, error: { code, message: text } }),
      );
    }
  }

  async #dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === 'page.ensure') return { tabId: 7, paused: this.paused };
    if (method === 'page.navigate') {
      return { title: 'Example', url: String(params.url) };
    }
    if (method === 'page.snapshot') {
      return { title: 'Example', url: 'https://example.com/', nodes: SNAPSHOT_NODES };
    }
    if (method === 'page.close') return { ok: true };
    if (method === 'cdp') return this.#cdp(params);
    throw new ExtError('INVALID_INPUT', `unexpected ${method}`);
  }

  #cdp(params: Record<string, unknown>): unknown {
    const method = String(params.method);
    const cdpParams = (params.params ?? {}) as Record<string, unknown>;
    if (method === 'Runtime.evaluate') {
      const expression = String(cdpParams['expression'] ?? '');
      if (expression.includes('document.readyState')) return { result: { value: 'complete' } };
      if (expression.includes('location.href'))
        return { result: { value: 'https://example.com/' } };
      if (expression.includes('window.innerWidth')) {
        return { result: { value: { width: 1280, height: 720 } } };
      }
      return { result: { value: null } };
    }
    if (method === 'Page.getNavigationHistory') return { currentIndex: 0 };
    if (method === 'DOM.enable' || method === 'DOM.getDocument') return {};
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [] };
    if (method === 'Runtime.callFunctionOn') {
      const fn = String(cdpParams['functionDeclaration'] ?? '');
      if (fn.includes('this.click()')) {
        this.sendEvent('page.navigated', { botId: BOT });
        return { result: { value: { clicked: true } } };
      }
      return {
        result: { value: { connected: true, visible: true, disabled: false, password: false } },
      };
    }
    return {};
  }

  async decide(params: Record<string, unknown>): Promise<{ action: string; reason?: string }> {
    const id = `decide-${String(this.#reqSeq++)}`;
    const response = this.#next((message) => message.type === 'res' && message.id === id);
    this.ws.send(JSON.stringify({ type: 'req', id, method: 'net.decide', params }));
    const message = await response;
    return message.value as { action: string; reason?: string };
  }

  sendEvent(method: string, params: Record<string, unknown>): void {
    this.ws.send(JSON.stringify({ type: 'event', method, params }));
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-real-host-'));
  const resolver = new HostDnsResolver({
    lookup: async (host) => {
      if (host === 'example.com') return ['93.184.216.34'];
      if (host === 'internal.test') return ['10.0.0.5'];
      return null;
    },
  });
  const host = new RealBrowserHost({ dataDir, resolver });
  cleanups.push(() => host.shutdown());
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const ext = await FakeExtension.connect(host);
  cleanups.push(() => ext.close());
  await waitFor(async () => (await host.relayStatus()).connected);
  return { host, ext };
}

describe('RealBrowserHost', () => {
  test('ensurePage validates input and forwards downloadsDir', async () => {
    const { host, ext } = await setup();
    await expect(
      host.ensurePage({
        ...PAIR,
        profileKey: 'bot:other-bot',
        networkContext: { allowLoopback: false },
        downloadsDir: DOWNLOADS,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      host.ensurePage({
        ...PAIR,
        profileKey: `bot:${BOT}`,
        networkContext: { allowLoopback: false },
        downloadsDir: 'relative/path',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    await expect(
      host.ensurePage({
        ...PAIR,
        profileKey: `bot:${BOT}`,
        networkContext: { allowLoopback: false },
        downloadsDir: DOWNLOADS,
      }),
    ).resolves.toEqual({ ok: true });
    const ensureReq = ext.requests.find((request) => request.method === 'page.ensure');
    expect(ensureReq?.params).toMatchObject({
      botId: BOT,
      profileKey: `bot:${BOT}`,
      downloadsDir: DOWNLOADS,
    });
  });

  test('snapshot builds refs/stateDigest and click runs the shared action flow with navigation detection', async () => {
    const { host, ext } = await setup();
    await host.ensurePage({
      ...PAIR,
      profileKey: `bot:${BOT}`,
      networkContext: { allowLoopback: false },
      downloadsDir: DOWNLOADS,
    });
    const snap = await host.snapshot(PAIR);
    expect(snap.title).toBe('Example');
    expect(snap.url).toBe('https://example.com/');
    expect(snap.elements).toEqual([{ ref: 'e1', role: 'button', name: 'Go' }]);
    expect(snap.text).toBe('hello world');
    expect(snap.stateDigest).toMatch(/^[0-9a-f]{64}$/u);

    const click = await host.click({ ...PAIR, ref: 'e1' });
    expect(click).toMatchObject({ ok: true, outcome: 'completed', navigated: true });
    const cdpCalls = ext.requests.filter((request) => request.method === 'cdp');
    expect(cdpCalls.some((request) => request.params['method'] === 'DOM.resolveNode')).toBe(true);
    expect(cdpCalls.some((request) => request.params['method'] === 'Runtime.callFunctionOn')).toBe(
      true,
    );

    // pause 期间动作被拒（BROWSER_USER_CONTROL），恢复后继续。
    ext.sendEvent('tab.state', { botId: BOT, paused: true });
    // 通过一次快照往返确保事件已到达宿主。
    await host.snapshot(PAIR);
    await expect(host.navigate({ ...PAIR, url: 'https://example.com/next' })).rejects.toMatchObject(
      {
        code: 'BROWSER_USER_CONTROL',
      },
    );
    ext.paused = false;
    ext.sendEvent('tab.state', { botId: BOT, paused: false });
    await host.ensurePage({
      ...PAIR,
      profileKey: `bot:${BOT}`,
      networkContext: { allowLoopback: false },
      downloadsDir: DOWNLOADS,
    });
    await expect(
      host.navigate({ ...PAIR, url: 'https://example.com/next' }),
    ).resolves.toMatchObject({
      title: 'Example',
      url: 'https://example.com/next',
    });
  });

  test('net.decide requests are judged fail-closed on the host with network rules', async () => {
    const { host, ext } = await setup();
    await host.ensurePage({
      ...PAIR,
      profileKey: `bot:${BOT}`,
      networkContext: { allowLoopback: false },
      downloadsDir: DOWNLOADS,
    });

    await expect(ext.decide({ botId: BOT, url: 'https://example.com/a' })).resolves.toMatchObject({
      action: 'allow',
    });
    // 不再有域名白名单：公网域名按网络规则放行，解析失败仍 fail-closed。
    await expect(ext.decide({ botId: BOT, url: 'https://evil.test/' })).resolves.toMatchObject({
      action: 'cancel',
      reason: 'unresolvable-host',
    });
    await expect(ext.decide({ botId: BOT, url: 'http://localhost:3000/' })).resolves.toMatchObject({
      action: 'cancel',
      reason: 'loopback-not-allowed',
    });
    // 未知 Bot / 页面状态：fail-closed。
    await expect(
      ext.decide({ botId: 'bot_unknown', url: 'https://example.com/' }),
    ).resolves.toMatchObject({
      action: 'cancel',
      reason: 'page-unavailable',
    });

    // 私网 / 元数据 / 本机仍由网络规则拦截。
    await expect(ext.decide({ botId: BOT, url: 'http://internal.test/' })).resolves.toMatchObject({
      action: 'cancel',
      reason: 'private-address',
    });
    await expect(
      ext.decide({ botId: BOT, url: 'http://169.254.169.254/latest' }),
    ).resolves.toMatchObject({
      action: 'cancel',
      reason: 'metadata-address',
    });

    // 有绑定 workdir 的对话（allowLoopback）：本机地址放行。
    await host.ensurePage({
      ...PAIR,
      profileKey: `bot:${BOT}`,
      networkContext: { allowLoopback: true },
      downloadsDir: DOWNLOADS,
    });
    await expect(ext.decide({ botId: BOT, url: 'http://localhost:3000/' })).resolves.toMatchObject({
      action: 'allow',
    });
  });

  test('clearBotData closes the extension tab and tombstones the bot', async () => {
    const { host, ext } = await setup();
    await host.ensurePage({
      ...PAIR,
      profileKey: `bot:${BOT}`,
      networkContext: { allowLoopback: false },
      downloadsDir: DOWNLOADS,
    });
    await expect(host.clearBotData({ botId: BOT })).resolves.toEqual({ ok: true });
    expect(ext.requests.some((request) => request.method === 'page.close')).toBe(true);
    await expect(
      host.ensurePage({
        ...PAIR,
        profileKey: `bot:${BOT}`,
        networkContext: { allowLoopback: false },
        downloadsDir: DOWNLOADS,
      }),
    ).rejects.toMatchObject({ code: 'BROWSER_BOT_DELETED' });
  });

  test('clearBotBrowserData closes the bot tab but does not tombstone the bot', async () => {
    const { host, ext } = await setup();
    await host.ensurePage({
      ...PAIR,
      profileKey: `bot:${BOT}`,
      networkContext: { allowLoopback: false },
      downloadsDir: DOWNLOADS,
    });
    await expect(
      host.clearBotBrowserData({ botId: BOT, profileKey: 'shared:other' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      host.clearBotBrowserData({ botId: BOT, profileKey: `bot:${BOT}` }),
    ).resolves.toEqual({ ok: true });
    expect(ext.requests.some((request) => request.method === 'page.close')).toBe(true);
    await expect(
      host.ensurePage({
        ...PAIR,
        profileKey: `bot:${BOT}`,
        networkContext: { allowLoopback: false },
        downloadsDir: DOWNLOADS,
      }),
    ).resolves.toEqual({ ok: true });
  });

  test('relay status reports extension info without leaking tokens', async () => {
    const { host } = await setup();
    const status = await host.relayStatus();
    expect(status.listening).toBe(true);
    expect(status.connected).toBe(true);
    expect(status.paired).toBe(true);
    expect(status.extension).toMatchObject({ name: 'Fake Extension', version: '9.9.9' });
    expect(JSON.stringify(status)).not.toMatch(/[0-9a-f]{64}/u);
    const pairing = await host.createPairing();
    expect(pairing.code.startsWith(`kepcup-${String(pairing.port)}-`)).toBe(true);
  });

  test('startIfPaired starts listening only when a token is already persisted', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-real-host-start-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const first = new RealBrowserHost({ dataDir });
    cleanups.push(() => first.shutdown());
    await first.startIfPaired();
    expect(await first.relayStatus()).toMatchObject({ listening: false, paired: false });

    const ext = await FakeExtension.connect(first);
    cleanups.push(() => ext.close());
    await waitFor(async () => (await first.relayStatus()).connected);
    const port = (await first.relayStatus()).port;
    ext.close();
    await first.shutdown();

    const second = new RealBrowserHost({ dataDir });
    cleanups.push(() => second.shutdown());
    await second.startIfPaired();
    const status = await second.relayStatus();
    expect(status).toMatchObject({ listening: true, paired: true, port });
  });
});
