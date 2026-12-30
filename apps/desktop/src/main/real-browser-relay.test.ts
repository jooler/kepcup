import { createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  REAL_BROWSER_EXTENSION_EDGE_ID,
  REAL_BROWSER_EXTENSION_ID,
  REAL_BROWSER_RELAY_PORTS,
  REAL_BROWSER_RELAY_SIGNING_PREFIX,
  REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY,
} from '@kepcup/shared';
import {
  REAL_BROWSER_AUTO_TOKEN_MIN_INTERVAL_MS,
  REAL_BROWSER_MAX_PENDING_CONNECTIONS,
  REAL_BROWSER_PAIRING_TTL_MS,
  REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY_RAW,
  RealBrowserRelay,
  formatPairingCode,
  parsePairingCode,
  signRelayNonce,
} from './real-browser-relay.js';

interface RelayMessage {
  type?: string;
  [key: string]: unknown;
}

const ALLOWED_ORIGIN = `chrome-extension://${REAL_BROWSER_EXTENSION_ID}`;
const EDGE_ORIGIN = `chrome-extension://${REAL_BROWSER_EXTENSION_EDGE_ID}`;

type NodeWebSocket = new (url: string, init?: { headers?: Record<string, string> }) => WebSocket;

class TestClient {
  readonly ws: WebSocket;
  #queue: RelayMessage[] = [];
  #waiters: Array<(value: RelayMessage) => void> = [];
  #closeListeners: Array<(code: number) => void> = [];
  #closeCode: number | null = null;

  constructor(port: number, origin: string | null = ALLOWED_ORIGIN) {
    const url = `ws://127.0.0.1:${port}`;
    this.ws =
      origin === null
        ? new WebSocket(url)
        : new (WebSocket as unknown as NodeWebSocket)(url, { headers: { Origin: origin } });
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
  dataDir?: string;
  limits?: {
    autoTokenMinIntervalMs?: number;
    maxPendingConnections?: number;
    maxUsedNonces?: number;
  };
}) {
  const dataDir = options?.dataDir ?? mkdtempSync(path.join(os.tmpdir(), 'kepcup-real-relay-'));
  const relay = new RealBrowserRelay({ dataDir, ...(options ?? {}) });
  cleanups.push(() => relay.close());
  if (options?.dataDir === undefined) {
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  }
  return { relay, dataDir, tokenPath: path.join(dataDir, 'real-extension.json') };
}

function freshNonce(seed: number): string {
  return seed.toString(16).padStart(32, '0');
}

async function autoPairClient(
  relay: RealBrowserRelay,
  nonce = freshNonce(Math.floor(Math.random() * 1e9) + 1),
) {
  const client = new TestClient(relay.port);
  cleanups.push(() => client.close());
  await client.opened();
  client.send({ type: 'hello', nonce, name: 'Auto Extension', version: '2.0.0' });
  const signed = await client.next();
  expect(signed.type).toBe('signed');
  client.send({ type: 'auth', mode: 'auto', nonce, name: 'Auto Extension', version: '2.0.0' });
  const auth = await client.next();
  return { client, nonce, signed, auth };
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
      port: pairing.port,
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

  test('auto handshake signs a nonce, verifies with the pinned key and issues a token', async () => {
    const { relay, tokenPath, dataDir } = setup();
    await relay.createPairing(); // start listening on the fixed segment first
    const port = relay.port;
    const nonce = freshNonce(12345);
    const client = new TestClient(port);
    cleanups.push(() => client.close());
    await client.opened();
    client.send({ type: 'hello', nonce, name: 'Auto Extension', version: '2.0.0' });
    const signed = await client.next();
    expect(signed.type).toBe('signed');
    expect(typeof signed.signature).toBe('string');
    // 用 shared 固定公钥验签（与扩展钉扎的公钥一致）。
    const spki = Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      Buffer.from(REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY, 'base64'),
    ]);
    const publicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const message = Buffer.from(`${REAL_BROWSER_RELAY_SIGNING_PREFIX}${nonce}`, 'utf8');
    expect(verify(null, message, publicKey, Buffer.from(String(signed.signature), 'base64'))).toBe(
      true,
    );
    // 不同 nonce 的签名不同；公钥常量与私钥推导一致。
    expect(signRelayNonce(nonce)).not.toBe(signRelayNonce(freshNonce(999)));
    expect(REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY_RAW).toBe(REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY);

    client.send({ type: 'auth', mode: 'auto', nonce, name: 'Auto Extension', version: '2.0.0' });
    const auth = await client.next();
    expect(auth.type).toBe('auth_ok');
    expect(typeof auth.token).toBe('string');
    expect(String(auth.token)).toMatch(/^[0-9a-f]{64}$/u);
    const status = await waitUntil(async () => {
      const value = await relay.status();
      return value.connected ? value : null;
    });
    expect(status).toMatchObject({ paired: true, connected: true });
    expect(status.extension).toMatchObject({ name: 'Auto Extension', version: '2.0.0' });
    expect(JSON.parse(readFileSync(tokenPath, 'utf8'))).toEqual({
      tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/u),
      port,
    });
    expect(dataDir).not.toBe('');
  });

  test('auto auth requires a prior matching hello nonce and rejects replays', async () => {
    const { relay } = setup();
    await relay.createPairing();
    const port = relay.port;

    // 未 hello 直接 auto auth：拒绝且不签发 token。
    const direct = new TestClient(port);
    cleanups.push(() => direct.close());
    await direct.opened();
    direct.send({ type: 'auth', mode: 'auto', nonce: freshNonce(7) });
    await expect(direct.closed()).resolves.toBe(4003);

    // nonce 缺失 / 过短：hello 直接拒绝。
    const missing = new TestClient(port);
    cleanups.push(() => missing.close());
    await missing.opened();
    missing.send({ type: 'hello' });
    await expect(missing.closed()).resolves.toBe(4003);
    const short = new TestClient(port);
    cleanups.push(() => short.close());
    await short.opened();
    short.send({ type: 'hello', nonce: 'abcd' });
    await expect(short.closed()).resolves.toBe(4003);

    // auth 的 nonce 与 hello 不一致：拒绝。
    const mismatch = new TestClient(port);
    cleanups.push(() => mismatch.close());
    await mismatch.opened();
    const nonceA = freshNonce(21);
    mismatch.send({ type: 'hello', nonce: nonceA });
    expect((await mismatch.next()).type).toBe('signed');
    mismatch.send({ type: 'auth', mode: 'auto', nonce: freshNonce(22) });
    await expect(mismatch.closed()).resolves.toBe(4003);

    // nonce 重放：同一 nonce 第二条连接 hello 被拒。
    const replay = new TestClient(port);
    cleanups.push(() => replay.close());
    await replay.opened();
    replay.send({ type: 'hello', nonce: nonceA });
    await expect(replay.closed()).resolves.toBe(4003);

    // 失败路径都不得签发 token：状态仍未配对。
    expect((await relay.status()).paired).toBe(false);
  });

  test('only exact whitelisted extension origins are accepted', async () => {
    const { relay } = setup();
    const port = await relay.ensureStarted();
    const edge = new TestClient(port, EDGE_ORIGIN);
    cleanups.push(() => edge.close());
    await edge.opened();
    edge.send({ type: 'hello', nonce: freshNonce(31) });
    expect((await edge.next()).type).toBe('signed');

    for (const origin of [
      null,
      'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'https://evil.example',
    ]) {
      const client = new TestClient(port, origin);
      cleanups.push(() => client.close());
      await expect(client.opened()).rejects.toThrow();
    }
  });

  test('persists the listening port and reuses it after restart; occupied port falls forward', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-real-relay-port-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const first = setup({ dataDir });
    const port = await first.relay.ensureStarted();
    expect(REAL_BROWSER_RELAY_PORTS).toContain(port);
    await first.relay.close();

    // 重启：仅持久化了端口（未配对）也复用该端口。
    const second = setup({ dataDir });
    expect(second.relay.persistedPort).toBe(port);
    expect(await second.relay.ensureStarted()).toBe(port);
    await second.relay.close();

    // 该端口被别的进程占用：在候选段内顺延并写回新端口。
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(port, '127.0.0.1', () => resolve());
    });
    cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
    const third = setup({ dataDir });
    const fallback = await third.relay.ensureStarted();
    expect(fallback).not.toBe(port);
    expect(REAL_BROWSER_RELAY_PORTS).toContain(fallback);
    const stored = JSON.parse(readFileSync(path.join(dataDir, 'real-extension.json'), 'utf8'));
    expect(stored.port).toBe(fallback);
    await third.relay.close();
  });

  test('auto-paired relay restores token and port after restart', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-real-relay-restart-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const first = setup({ dataDir, now: () => 1_000 });
    const port = await first.relay.ensureStarted();
    const { client, auth } = await autoPairClient(first.relay);
    expect(auth.type).toBe('auth_ok');
    expect(client).toBeDefined();
    await first.relay.close();

    const second = setup({ dataDir });
    expect(second.relay.paired).toBe(true);
    expect(second.relay.persistedPort).toBe(port);
    expect(await second.relay.ensureStarted()).toBe(port);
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

  test('resetPairing clears token file and port record, disconnects the extension, stops listening and rejects pending calls', async () => {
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
      listening: false,
      port: 0,
      paired: false,
      connected: false,
      extension: null,
      pairing: null,
    });
    await expect(relay.request('page.snapshot', {}, 100)).rejects.toMatchObject({
      code: 'BROWSER_UNAVAILABLE',
    });
    // 文件已删除：再次读取不存在；持久端口记录随文件一起清掉。
    expect(() => readFileSync(tokenPath)).toThrow();
    expect(relay.persistedPort).toBeNull();
    // 停止监听后仍可按需重新启动（例如用户重新开启开关 / 生成配对码）。
    expect(await relay.ensureStarted()).toBeGreaterThan(0);
    expect((await relay.status()).listening).toBe(true);
  });

  test('replacing the active extension immediately fails pending requests on the old connection', async () => {
    const { relay } = setup();
    const first = await pairClient(relay, 'First Extension');
    expect(first.auth.type).toBe('auth_ok');
    await waitUntil(async () => ((await relay.status()).connected ? true : null));
    const pending = relay.request('page.snapshot', { botId: 'bot_1' }, 5000);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'BROWSER_UNAVAILABLE' });
    const request = await first.client.next();
    expect(request).toMatchObject({ type: 'req', method: 'page.snapshot' });

    const second = await pairClient(relay, 'Second Extension');
    expect(second.auth.type).toBe('auth_ok');
    await rejected;
    await expect(first.client.closed()).resolves.toBe(4001);
    const status = await relay.status();
    expect(status.connected).toBe(true);
    expect(status.extension).toMatchObject({ name: 'Second Extension' });
  });

  test('falls back to a random system port when all candidate ports are occupied', async () => {
    const blockers: net.Server[] = [];
    for (const port of REAL_BROWSER_RELAY_PORTS) {
      const server = net.createServer();
      await new Promise<void>((resolve) => {
        server.once('error', () => resolve());
        server.listen(port, '127.0.0.1', () => resolve());
      });
      blockers.push(server);
    }
    cleanups.push(async () => {
      await Promise.all(
        blockers.map(
          (server) =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
            }),
        ),
      );
    });
    const { relay } = setup();
    const port = await relay.ensureStarted();
    expect(REAL_BROWSER_RELAY_PORTS).not.toContain(port);
    expect(port).toBeGreaterThan(0);
  });

  test('auto handshake reuses the active token instead of rotating on reconnect', async () => {
    const { relay, tokenPath } = setup();
    await relay.ensureStarted();
    const first = await autoPairClient(relay);
    expect(first.auth.type).toBe('auth_ok');
    const token = String(first.auth.token);
    const storedBefore = readFileSync(tokenPath, 'utf8');
    const second = await autoPairClient(relay);
    expect(second.auth.type).toBe('auth_ok');
    expect(second.auth.token).toBe(token);
    expect(readFileSync(tokenPath, 'utf8')).toBe(storedBefore);
  });

  test('auto handshake rotates the token once after restart, then reuses it', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-real-relay-reuse-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const first = setup({ dataDir });
    await first.relay.ensureStarted();
    const firstAuth = await autoPairClient(first.relay);
    const token1 = String(firstAuth.auth.token);
    await first.relay.close();

    const second = setup({ dataDir });
    await second.relay.ensureStarted();
    const secondAuth = await autoPairClient(second.relay);
    const token2 = String(secondAuth.auth.token);
    expect(token2).not.toBe(token1);
    const thirdAuth = await autoPairClient(second.relay);
    expect(thirdAuth.auth.token).toBe(token2);
  });

  test('auto token issuance is rate limited within the configured interval', async () => {
    let now = 1_000;
    const { relay } = setup({
      now: () => now,
      limits: { autoTokenMinIntervalMs: REAL_BROWSER_AUTO_TOKEN_MIN_INTERVAL_MS },
    });
    await relay.ensureStarted();
    const first = await autoPairClient(relay);
    expect(first.auth.type).toBe('auth_ok');
    await relay.resetPairing();

    now += 500;
    await relay.ensureStarted();
    const blocked = new TestClient(relay.port);
    cleanups.push(() => blocked.close());
    await blocked.opened();
    const nonce = freshNonce(555);
    blocked.send({ type: 'hello', nonce });
    expect((await blocked.next()).type).toBe('signed');
    blocked.send({ type: 'auth', mode: 'auto', nonce });
    await expect(blocked.closed()).resolves.toBe(4003);
    expect((await relay.status()).paired).toBe(false);

    now += 600;
    const ok = await autoPairClient(relay);
    expect(ok.auth.type).toBe('auth_ok');
    expect((await relay.status()).paired).toBe(true);
  });

  test('auto handshake only accepts documented mode:auto (no undocumented auto:true)', async () => {
    const { relay } = setup();
    await relay.createPairing();
    const client = new TestClient(relay.port);
    cleanups.push(() => client.close());
    await client.opened();
    const nonce = freshNonce(88);
    client.send({ type: 'hello', nonce });
    expect((await client.next()).type).toBe('signed');
    client.send({ type: 'auth', auto: true, nonce });
    await expect(client.closed()).resolves.toBe(4003);
    expect((await relay.status()).paired).toBe(false);
  });

  test('caps unauthenticated concurrent connections', async () => {
    const { relay } = setup({ limits: { maxPendingConnections: 2 } });
    const port = await relay.ensureStarted();
    const first = new TestClient(port);
    const second = new TestClient(port);
    cleanups.push(() => {
      first.close();
      second.close();
    });
    await first.opened();
    await second.opened();
    first.send({ type: 'hello', nonce: freshNonce(101) });
    expect((await first.next()).type).toBe('signed');
    second.send({ type: 'hello', nonce: freshNonce(102) });
    expect((await second.next()).type).toBe('signed');

    const third = new TestClient(port);
    cleanups.push(() => third.close());
    await third.opened();
    await expect(third.closed()).resolves.toBe(1013);
    expect(REAL_BROWSER_MAX_PENDING_CONNECTIONS).toBe(16);
  });

  test('nonce table is capped, rejects when full, and allows reuse after the 5-minute window', async () => {
    let now = 1_000;
    const { relay } = setup({ now: () => now, limits: { maxUsedNonces: 2 } });
    const port = await relay.ensureStarted();

    // 同一连接第二次 hello → 4003。
    const dual = new TestClient(port);
    cleanups.push(() => dual.close());
    await dual.opened();
    dual.send({ type: 'hello', nonce: freshNonce(1) });
    expect((await dual.next()).type).toBe('signed');
    dual.send({ type: 'hello', nonce: freshNonce(2) });
    await expect(dual.closed()).resolves.toBe(4003);

    // 再记一个 nonce，表满（上限 2）。
    const second = new TestClient(port);
    cleanups.push(() => second.close());
    await second.opened();
    second.send({ type: 'hello', nonce: freshNonce(2) });
    expect((await second.next()).type).toBe('signed');

    // 表满且未过期：新 nonce 的 hello 被拒。
    const full = new TestClient(port);
    cleanups.push(() => full.close());
    await full.opened();
    full.send({ type: 'hello', nonce: freshNonce(3) });
    await expect(full.closed()).resolves.toBe(4003);

    // 5 分钟窗口过后：过期项清理，旧 nonce 可以复用。
    now += 5 * 60 * 1000 + 1;
    const reuse = new TestClient(port);
    cleanups.push(() => reuse.close());
    await reuse.opened();
    reuse.send({ type: 'hello', nonce: freshNonce(1) });
    expect((await reuse.next()).type).toBe('signed');
  });
});
