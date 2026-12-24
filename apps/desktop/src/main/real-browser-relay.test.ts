import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  REAL_BROWSER_PAIRING_TTL_MS,
  RealBrowserRelay,
  formatPairingCode,
  parsePairingCode,
} from './real-browser-relay.js';

interface RelayMessage {
  type?: string;
  [key: string]: unknown;
}

class TestClient {
  readonly ws: WebSocket;
  #queue: RelayMessage[] = [];
  #waiters: Array<(value: RelayMessage) => void> = [];
  #closeListeners: Array<(code: number) => void> = [];
  #closeCode: number | null = null;

  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`);
    this.ws.addEventListener('message', (event) => {
      let parsed: RelayMessage;
      try {
        parsed = JSON.parse(String(event.data)) as RelayMessage;
      } catch {
        return;
      }
      const waiter = this.#waiters.shift();
      if (waiter !== undefined) waiter(parsed);
      else this.#queue.push(parsed);
    });
    this.ws.addEventListener('close', (event) => {
      this.#closeCode = event.code;
      for (const listener of this.#closeListeners.splice(0)) listener(event.code);
    });
    this.ws.addEventListener('error', () => {
      // close 事件随后到达；测试通过 expectClosed 观察。
    });
  }

  opened(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', () => reject(new Error('ws connect failed')), {
        once: true,
      });
    });
  }

  next(timeoutMs = 2000): Promise<RelayMessage> {
    const queued = this.#queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for relay message')),
        timeoutMs,
      );
      this.#waiters.push((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  }

  send(message: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message));
  }

  closed(timeoutMs = 2000): Promise<number> {
    if (this.#closeCode !== null) return Promise.resolve(this.#closeCode);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for close')), timeoutMs);
      this.#closeListeners.push((code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitUntil<T>(fn: () => Promise<T | null> | T | null, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function setup(options?: {
  now?: () => number;
  onRequest?: (method: string, params: unknown) => Promise<unknown>;
}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-real-relay-'));
  const relay = new RealBrowserRelay({ dataDir, ...(options ?? {}) });
  cleanups.push(() => relay.close());
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  return { relay, dataDir, tokenPath: path.join(dataDir, 'real-extension.json') };
}

async function pairClient(relay: RealBrowserRelay, name = 'Test Extension') {
  const pairing = await relay.createPairing();
  const client = new TestClient(pairing.port);
  cleanups.push(() => client.close());
  await client.opened();
  client.send({ type: 'auth', code: pairing.code, name, version: '1.2.3' });
  const auth = await client.next();
  return { pairing, client, auth };
}

describe('RealBrowserRelay', () => {
  test('status does not start listening; createPairing starts a loopback-only relay', async () => {
    const { relay } = setup();
    const before = await relay.status();
    expect(before).toMatchObject({ listening: false, port: 0, paired: false, connected: false });
    expect(before.extension).toBeNull();

    const pairing = await relay.createPairing();
    expect(pairing.port).toBeGreaterThan(0);
    expect(parsePairingCode(pairing.code)).toEqual({
      port: pairing.port,
      secret: expect.stringMatching(/^[0-9a-f]{16}$/u),
    });
    expect(pairing.expiresAt).toBeGreaterThan(Date.now());

    const after = await relay.status();
    expect(after.listening).toBe(true);
    expect(after.port).toBe(pairing.port);
    expect(after.pairing?.expiresAt).toBe(pairing.expiresAt);
  });

  test('pairs with a one-time code, issues a token and persists only its hash', async () => {
    const { relay, tokenPath } = setup();
    const { pairing, client, auth } = await pairClient(relay);
    expect(auth.type).toBe('auth_ok');
    expect(typeof auth.token).toBe('string');
    const token = String(auth.token);
    expect(token).toMatch(/^[0-9a-f]{64}$/u);

    const status = await waitUntil(async () => {
      const value = await relay.status();
      return value.connected ? value : null;
    });
    expect(status).toMatchObject({ paired: true, connected: true });
    expect(status.extension).toMatchObject({ name: 'Test Extension', version: '1.2.3' });
    // 状态绝不回显 token 或配对码。
    expect(JSON.stringify(status)).not.toContain(token);
    expect(JSON.stringify(status)).not.toContain(pairing.code);

    const stored = readFileSync(tokenPath, 'utf8');
    expect(stored).not.toContain(token);
    expect(JSON.parse(stored)).toEqual({
      tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    if (process.platform !== 'win32') {
      expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    }

    // 一次性配对码：同码不能再配。
    const replay = new TestClient(pairing.port);
    cleanups.push(() => replay.close());
    await replay.opened();
    replay.send({ type: 'auth', code: pairing.code });
    await expect(replay.closed()).resolves.toBe(4003);
    client.close();
  });

  test('rejects wrong, expired and malformed pairing codes', async () => {
    let now = 1_000;
    const { relay } = setup({ now: () => now });
    const pairing = await relay.createPairing();

    const wrong = new TestClient(pairing.port);
    cleanups.push(() => wrong.close());
    await wrong.opened();
    wrong.send({ type: 'auth', code: formatPairingCode(pairing.port, 'deadbeefdeadbeef') });
    await expect(wrong.closed()).resolves.toBe(4003);

    // 过期的配对码同样拒绝。
    now += REAL_BROWSER_PAIRING_TTL_MS + 1;
    const expired = new TestClient(pairing.port);
    cleanups.push(() => expired.close());
    await expired.opened();
    expired.send({ type: 'auth', code: pairing.code });
    await expect(expired.closed()).resolves.toBe(4003);
    expect(parsePairingCode('not-a-code')).toBeNull();
  });

  test('re-authenticates with the persisted token and replaces the previous extension', async () => {
    const { relay } = setup();
    const { pairing, client, auth } = await pairClient(relay);
    const token = String(auth.token);
    const second = new TestClient(pairing.port);
    cleanups.push(() => second.close());
    await second.opened();
    second.send({ type: 'auth', token, name: 'Second Extension', version: '2.0.0' });
    const auth2 = await second.next();
    expect(auth2.type).toBe('auth_ok');
    // 旧连接被新连接替换。
    await expect(client.closed()).resolves.toBe(4001);
    await waitUntil(async () =>
      (await relay.status()).extension?.name === 'Second Extension' ? true : null,
    );
    // 错误 token 被拒。
    const bad = new TestClient(pairing.port);
    cleanups.push(() => bad.close());
    await bad.opened();
    bad.send({ type: 'auth', token: '0'.repeat(64) });
    await expect(bad.closed()).resolves.toBe(4003);
  });

  test('round-trips host requests and handles extension net.decide requests', async () => {
    const seen: Array<{ method: string; params: unknown }> = [];
    const { relay } = setup({
      onRequest: async (method, params) => {
        seen.push({ method, params });
        return { action: 'allow' };
      },
    });
    const { client } = await pairClient(relay);
    await waitUntil(async () => ((await relay.status()).connected ? true : null));

    // 桌面 → 扩展请求。
    const pending = relay.request('page.snapshot', { botId: 'bot_1' }, 2000);
    const req = await client.next();
    expect(req).toMatchObject({ type: 'req', method: 'page.snapshot', params: { botId: 'bot_1' } });
    client.send({ type: 'res', id: req.id, ok: true, value: { ok: 1 } });
    await expect(pending).resolves.toEqual({ ok: 1 });

    // 扩展 → 桌面请求（net.decide）。
    client.send({
      type: 'req',
      id: 'n1',
      method: 'net.decide',
      params: { botId: 'bot_1', url: 'https://example.com' },
    });
    const decision = await client.next();
    expect(decision).toMatchObject({ type: 'res', id: 'n1', ok: true, value: { action: 'allow' } });
    expect(seen).toEqual([
      { method: 'net.decide', params: { botId: 'bot_1', url: 'https://example.com' } },
    ]);

    // 未知扩展请求被拒绝。
    client.send({ type: 'req', id: 'n2', method: 'evil.method', params: {} });
    const unknown = await client.next();
    expect(unknown).toMatchObject({ type: 'res', id: 'n2', ok: false });

    // 扩展返回错误 → 桌面 request 抛出对应错误码。
    const failing = relay.request('page.navigate', { botId: 'bot_1', url: 'https://x.test' }, 2000);
    const navReq = await client.next();
    client.send({
      type: 'res',
      id: navReq.id,
      ok: false,
      error: { code: 'BROWSER_BLOCKED', message: 'blocked' },
    });
    await expect(failing).rejects.toMatchObject({ code: 'BROWSER_BLOCKED', message: 'blocked' });
  });

  test('resetPairing clears token file, disconnects the extension and rejects pending calls', async () => {
    const { relay, tokenPath } = setup();
    const { client } = await pairClient(relay);
    await waitUntil(async () => ((await relay.status()).connected ? true : null));
    const pending = relay.request('page.snapshot', { botId: 'bot_1' }, 5000);
    await client.next();
    await expect(relay.resetPairing()).resolves.toEqual({ ok: true });
    await expect(pending).rejects.toMatchObject({ code: 'BROWSER_UNAVAILABLE' });
    await expect(client.closed()).resolves.toBe(4001);
    const status = await relay.status();
    expect(status).toMatchObject({
      paired: false,
      connected: false,
      extension: null,
      pairing: null,
    });
    await expect(relay.request('page.snapshot', {}, 100)).rejects.toMatchObject({
      code: 'BROWSER_UNAVAILABLE',
    });
    // 文件已删除：再次读取不存在。
    expect(() => readFileSync(tokenPath)).toThrow();
  });
});
