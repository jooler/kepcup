import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  REAL_BROWSER_EXTENSION_ID,
  REAL_BROWSER_RELAY_PORTS,
  REAL_BROWSER_RELAY_SIGNING_PREFIX,
  REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY,
} from '@kepcup/shared';
import { REAL_BROWSER_EXTENSION_FALLBACK_VERSION, signRelayNonce } from './real-browser-relay.js';

/**
 * Chrome MV3 扩展静态校验（docs/design/69-real-browser-driver.md）：
 * manifest 合规、无内联脚本（MV3 CSP）、引用文件存在、脚本语法可解析、
 * 安全基线代码在位（Fetch 拦截 / CDP 白名单 / 仅连接 127.0.0.1）。
 */

const EXT_DIR = path.resolve(import.meta.dirname, '../../../../infra/chrome-extension');

function read(name: string): string {
  return readFileSync(path.join(EXT_DIR, name), 'utf8');
}

/** Chrome 扩展 ID：公钥 DER 的 sha256 前 16 字节按高/低 4 位映射到 a-p。 */
function extensionIdFromKey(base64Key: string): string {
  const bytes = createHash('sha256').update(Buffer.from(base64Key, 'base64')).digest();
  return [...bytes.subarray(0, 16)]
    .map((byte) => String.fromCharCode(97 + (byte >> 4)) + String.fromCharCode(97 + (byte & 0xf)))
    .join('');
}

function loadVerifyEd25519(): (
  publicKey: Uint8Array,
  signature: Uint8Array,
  message: Uint8Array,
) => Promise<boolean> {
  const sw = read('service-worker.js');
  const begin = sw.indexOf('// --- ed25519 verify begin ---');
  const end = sw.indexOf('// --- ed25519 verify end ---');
  expect(begin).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(begin);
  const block = sw.slice(begin, end);
  return new Function(`${block}; return verifyEd25519Signature;`)() as (
    publicKey: Uint8Array,
    signature: Uint8Array,
    message: Uint8Array,
  ) => Promise<boolean>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitUntilCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('waitUntilCondition timed out');
    await sleep(5);
  }
}

type SwRecord = Record<string, unknown>;
type ConnectHandler = (ws: FakeWebSocket, port: number) => boolean;

/** 伪 WebSocket：模拟本机伪服务端，不真正监听端口（避免占用固定候选端口）。 */
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  static connectHandler: ConnectHandler | null = null;

  readonly url: string;
  readonly port: number;
  readyState = 0;
  readonly sent: SwRecord[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  onClientSend: ((msg: SwRecord) => void) | null = null;
  #closed = false;

  constructor(url: string) {
    this.url = url;
    this.port = Number(/^ws:\/\/127\.0\.0\.1:(\d+)/u.exec(url)?.[1] ?? 0);
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.#open());
  }

  #open(): void {
    if (this.#closed) return;
    this.readyState = FakeWebSocket.OPEN;
    // 先让 connectHandler 挂好钩子，再触发 onopen（模拟真实连接建立后立即发 hello）。
    const handled = FakeWebSocket.connectHandler?.(this, this.port) === true;
    this.onopen?.();
    if (!handled) this.failConnection();
  }

  send(data: string): void {
    let parsed: SwRecord;
    try {
      parsed = JSON.parse(data) as SwRecord;
    } catch {
      return;
    }
    this.sent.push(parsed);
    this.onClientSend?.(parsed);
  }

  close(): void {
    this.#closed = true;
    this.readyState = FakeWebSocket.CLOSED;
    const handler = this.onclose;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    handler?.({ code: 1000 });
  }

  serverSend(message: unknown): void {
    queueMicrotask(() => {
      if (this.#closed) return;
      this.onmessage?.({ data: JSON.stringify(message) });
    });
  }

  /** 模拟 relay 端主动关闭连接（带关闭码与 reason）。 */
  serverClose(code: number, reason = ''): void {
    this.#closed = true;
    this.readyState = FakeWebSocket.CLOSED;
    const handler = this.onclose;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    handler?.({ code, reason });
  }

  failConnection(): void {
    queueMicrotask(() => {
      if (this.#closed) return;
      this.#closed = true;
      this.readyState = FakeWebSocket.CLOSED;
      const handler = this.onerror;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      handler?.();
    });
  }
}

function createServiceWorkerHarness(options: {
  connectHandler?: ConnectHandler;
  initialStorage?: Record<string, unknown>;
}) {
  FakeWebSocket.instances = [];
  FakeWebSocket.connectHandler = options.connectHandler ?? null;
  const storage = new Map<string, unknown>(Object.entries(options.initialStorage ?? {}));
  const storageSetCalls: SwRecord[] = [];
  const storageRemoveCalls: string[][] = [];
  const tabsCreateCalls: unknown[] = [];
  const debuggerCalls: unknown[] = [];
  const messageListeners: Array<
    (message: unknown, sender: unknown, sendResponse: (response: SwRecord) => void) => unknown
  > = [];
  const alarmListeners: Array<() => unknown> = [];
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const clone = (value: unknown): unknown =>
    value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown);
  const chrome = {
    runtime: {
      getManifest: () => ({ version: '0.1.2' }),
      onMessage: {
        addListener: (
          listener: (
            message: unknown,
            sender: unknown,
            sendResponse: (response: SwRecord) => void,
          ) => unknown,
        ) => {
          messageListeners.push(listener);
        },
      },
      onInstalled: { addListener: () => undefined },
    },
    alarms: {
      onAlarm: {
        addListener: (listener: () => unknown) => {
          alarmListeners.push(listener);
        },
      },
      create: async () => undefined,
    },
    storage: {
      local: {
        get: async (keys: string[]) => {
          const out: SwRecord = {};
          for (const key of keys) {
            if (storage.has(key)) out[key] = clone(storage.get(key));
          }
          return out;
        },
        set: async (values: SwRecord) => {
          storageSetCalls.push(values);
          for (const [key, value] of Object.entries(values)) storage.set(key, clone(value));
        },
        remove: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          storageRemoveCalls.push(list);
          for (const key of list) storage.delete(key);
        },
      },
    },
    tabs: {
      onRemoved: { addListener: () => undefined },
      get: async (tabId: number) => ({ id: tabId }),
      create: async (params: unknown) => {
        tabsCreateCalls.push(params);
        return { id: 101 };
      },
      group: async () => 1,
      ungroup: async () => undefined,
      remove: async () => undefined,
      query: async () => [],
    },
    tabGroups: { update: async () => undefined },
    debugger: {
      onEvent: { addListener: () => undefined },
      onDetach: { addListener: () => undefined },
      attach: async (...args: unknown[]) => {
        debuggerCalls.push(['attach', ...args]);
      },
      sendCommand: async (...args: unknown[]) => {
        debuggerCalls.push(['sendCommand', ...args]);
        return {};
      },
      detach: async () => undefined,
    },
  };
  const trackTimer = (handle: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> => {
    handle.unref?.();
    timers.push(handle);
    return handle;
  };
  const sandbox: Record<string, unknown> = {
    chrome,
    WebSocket: FakeWebSocket,
    crypto: globalThis.crypto,
    atob: globalThis.atob,
    TextEncoder: globalThis.TextEncoder,
    URL: globalThis.URL,
    console,
    setTimeout: (fn: () => void, ms?: number) => trackTimer(setTimeout(fn, ms)),
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
    setInterval: (fn: () => void, ms?: number) => trackTimer(setInterval(fn, ms)),
    clearInterval: (handle: ReturnType<typeof setTimeout>) => clearInterval(handle),
  };
  vm.runInNewContext(read('service-worker.js'), sandbox, { filename: 'service-worker.js' });
  const sendMessage = (message: SwRecord) =>
    new Promise<SwRecord>((resolve) => {
      for (const listener of messageListeners) {
        listener(message, {}, (response) => resolve(response));
      }
    });
  const status = async (): Promise<SwRecord> => {
    const response = await sendMessage({ type: 'kc.status' });
    return response['status'] as SwRecord;
  };
  const triggerAlarm = async (): Promise<void> => {
    for (const listener of alarmListeners) await listener();
  };
  const dispose = (): void => {
    for (const timer of timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
  };
  cleanups.push(dispose);
  return {
    storage,
    storageSetCalls,
    storageRemoveCalls,
    tabsCreateCalls,
    debuggerCalls,
    sendMessage,
    status,
    triggerAlarm,
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  FakeWebSocket.connectHandler = null;
  FakeWebSocket.instances = [];
});

describe('Chrome MV3 extension', () => {
  test('manifest is MV3 with the required permissions and local-only host permission', () => {
    const manifest = JSON.parse(read('manifest.json')) as Record<string, unknown>;
    expect(manifest['manifest_version']).toBe(3);
    expect(extensionIdFromKey(String(manifest['key'] ?? ''))).toBe(REAL_BROWSER_EXTENSION_ID);
    expect(manifest['name']).toBe('KepCup 真实浏览器桥接');
    expect(String(manifest['version'])).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(manifest['permissions']).toEqual(['debugger', 'tabs', 'tabGroups', 'storage', 'alarms']);
    expect(manifest['host_permissions']).toEqual(['http://127.0.0.1/*']);
    const background = manifest['background'] as { service_worker?: string; type?: string };
    expect(background.service_worker).toBe('service-worker.js');
    expect(background.type).toBe('module');
    const action = manifest['action'] as {
      default_popup?: string;
      default_icon?: Record<string, string>;
    };
    expect(action.default_popup).toBe('popup.html');
    for (const file of ['service-worker.js', 'popup.html', 'popup.js', 'popup.css']) {
      expect(existsSync(path.join(EXT_DIR, file)), file).toBe(true);
    }
  });

  test('manifest declares 16/32/48/128 icons that exist with matching PNG dimensions', () => {
    const manifest = JSON.parse(read('manifest.json')) as Record<string, unknown>;
    const icons = manifest['icons'] as Record<string, string>;
    const action = manifest['action'] as { default_icon?: Record<string, string> };
    const expected = ['16', '32', '48', '128'];
    expect(Object.keys(icons).sort((a, b) => Number(a) - Number(b))).toEqual(expected);
    expect(action.default_icon).toEqual(icons);
    for (const size of expected) {
      const rel = icons[size] ?? '';
      expect(rel, size).toBe(`icons/icon${size}.png`);
      const file = path.join(EXT_DIR, rel);
      expect(existsSync(file), rel).toBe(true);
      const png = readFileSync(file);
      expect(png.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      expect(png.readUInt32BE(16), `${rel} width`).toBe(Number(size));
      expect(png.readUInt32BE(20), `${rel} height`).toBe(Number(size));
    }
  });

  test('popup.html has no inline script or inline event handlers (MV3 CSP)', () => {
    const html = read('popup.html');
    const scriptTags = [...html.matchAll(/<script\b[^>]*>/giu)].map((match) => match[0]);
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const tag of scriptTags) {
      expect(tag).toMatch(/\bsrc="popup\.js"/u);
      expect(tag).not.toMatch(/>[\s\S]*?<script/iu);
    }
    expect(html).not.toMatch(/<script\b[^>]*>\s*[^<\s]/iu);
    expect(html).not.toMatch(/\son(?:click|load|error|change)=/iu);
    expect(html).not.toMatch(/javascript:/iu);
  });

  test('scripts parse as plain JS and avoid eval / innerHTML', () => {
    for (const file of ['popup.js', 'service-worker.js']) {
      const source = read(file);
      expect(() => new Function(source)).not.toThrow();
      expect(source).not.toMatch(/\beval\s*\(/u);
      expect(source).not.toMatch(/new\s+Function\s*\(/u);
      expect(source).not.toMatch(/\.innerHTML\b/u);
    }
  });

  test('service worker keeps loopback-only connection, fetch interception and CDP allowlist', () => {
    const sw = read('service-worker.js');
    expect(sw).toContain('ws://127.0.0.1:');
    expect(sw).not.toContain('ws://0.0.0.0');
    expect(sw).toContain('Fetch.requestPaused');
    expect(sw).toContain('Fetch.failRequest');
    expect(sw).toContain('net.decide');
    expect(sw).toContain('CDP_ALLOWED');
    expect(sw).toContain('Page.setDownloadBehavior');
    // 不允许绕过白名单直接透传任意方法：只有白名单命中才 sendCommand。
    expect(sw).toMatch(/CDP_ALLOWED\.has\(method\)/u);
  });

  test('popup exposes pause / resume, borrow / release, reconnect and pairing controls', () => {
    const popup = read('popup.js');
    expect(popup).toContain('kc.pair');
    expect(popup).toContain('kc.control');
    expect(popup).toContain('kc.borrow');
    expect(popup).toContain('kc.release');
    expect(popup).toContain('kc.reset');
    expect(popup).toContain('kc.reconnect');
  });

  test('embedded relay port list, signing key and prefix stay in sync with @kepcup/shared', () => {
    const sw = read('service-worker.js');
    const portsMatch = /const RELAY_PORTS = (\[[\s\S]*?\]);/u.exec(sw);
    expect(portsMatch).not.toBeNull();
    const embeddedPorts = new Function(`return ${portsMatch?.[1] ?? '[]'};`)() as number[];
    expect(embeddedPorts).toEqual([...REAL_BROWSER_RELAY_PORTS]);
    expect(sw).toContain(
      `const RELAY_SIGNING_PUBLIC_KEY_B64 = '${REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY}';`,
    );
    expect(sw).toContain(`const RELAY_SIGNING_PREFIX = '${REAL_BROWSER_RELAY_SIGNING_PREFIX}';`);
  });

  test('service worker auto-connect handshake uses hello/signed/auth and no stale-token loop', () => {
    const sw = read('service-worker.js');
    expect(sw).toContain("type: 'hello'");
    expect(sw).toContain("msg.type === 'signed'");
    expect(sw).toContain("mode: 'auto'");
    expect(sw).toContain('verifyEd25519Signature');
    // 4001 / 4003 不再用旧 token 立即重连。
    expect(sw).not.toContain('pendingCode');
    expect(sw).toContain('handleSocketClose');
  });

  test('embedded pure-JS Ed25519 verifier accepts valid signatures and rejects tampering', async () => {
    const sw = read('service-worker.js');
    const begin = sw.indexOf('// --- ed25519 verify begin ---');
    const end = sw.indexOf('// --- ed25519 verify end ---');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(begin);
    const block = sw.slice(begin, end);
    const verifyFn = new Function(`${block}; return verifyEd25519Signature;`)() as (
      publicKey: Uint8Array,
      signature: Uint8Array,
      message: Uint8Array,
    ) => Promise<boolean>;
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubRaw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const message = Buffer.from(`${REAL_BROWSER_RELAY_SIGNING_PREFIX}test-nonce`, 'utf8');
    const signature = sign(null, message, privateKey);
    expect(
      await verifyFn(new Uint8Array(pubRaw), new Uint8Array(signature), new Uint8Array(message)),
    ).toBe(true);
    const tamperedMessage = Buffer.from(message);
    tamperedMessage[0] = (tamperedMessage[0] ?? 0) ^ 0x01;
    expect(
      await verifyFn(
        new Uint8Array(pubRaw),
        new Uint8Array(signature),
        new Uint8Array(tamperedMessage),
      ),
    ).toBe(false);
    const tamperedSignature = Buffer.from(signature);
    tamperedSignature[0] = (tamperedSignature[0] ?? 0) ^ 0x01;
    expect(
      await verifyFn(
        new Uint8Array(pubRaw),
        new Uint8Array(tamperedSignature),
        new Uint8Array(message),
      ),
    ).toBe(false);
  });

  test('relay fallback extension version stays in sync with manifest.json', () => {
    const manifest = JSON.parse(read('manifest.json')) as Record<string, unknown>;
    expect(REAL_BROWSER_EXTENSION_FALLBACK_VERSION).toBe(manifest['version']);
  });

  test('pinned public key verifies a fixed cross-end signature vector', async () => {
    const verifyFn = loadVerifyEd25519();
    const nonce = '0123456789abcdef0123456789abcdef';
    const signature =
      'R8wv7c/1DTjOsPCEIr8RDLH8d/ZugUaXWqlwSM/6DEUQ+Aoj9UuT8rKGauprQLf8Im/hsT2h1MwJ8LEp+tA5AQ==';
    expect(signRelayNonce(nonce)).toBe(signature);
    const publicKey = new Uint8Array(Buffer.from(REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY, 'base64'));
    const message = new TextEncoder().encode(`${REAL_BROWSER_RELAY_SIGNING_PREFIX}${nonce}`);
    const signatureBytes = new Uint8Array(Buffer.from(signature, 'base64'));
    expect(await verifyFn(publicKey, signatureBytes, message)).toBe(true);
    const tamperedSignature = new Uint8Array(signatureBytes);
    tamperedSignature[0] = (tamperedSignature[0] ?? 0) ^ 0x01;
    expect(await verifyFn(publicKey, tamperedSignature, message)).toBe(false);
    const tamperedMessage = new Uint8Array(message);
    tamperedMessage[tamperedMessage.length - 1] =
      (tamperedMessage[tamperedMessage.length - 1] ?? 0) ^ 0x01;
    expect(await verifyFn(publicKey, signatureBytes, tamperedMessage)).toBe(false);
    // 非规范 S（s >= L）：拒签。
    const nonCanonicalS = new Uint8Array(signatureBytes);
    for (let i = 60; i < 64; i += 1) nonCanonicalS[i] = 0xff;
    expect(await verifyFn(publicKey, nonCanonicalS, message)).toBe(false);
  });

  test('popup.css defines every referenced color variable in both light and dark blocks', () => {
    const css = read('popup.css');
    const lightMatch = /:root\s*\{([^}]*)\}/u.exec(css);
    expect(lightMatch, 'light :root block').not.toBeNull();
    const darkMatch =
      /@media\s*\(\s*prefers-color-scheme:\s*dark\s*\)\s*\{\s*:root\s*\{([^}]*)\}\s*\}/u.exec(css);
    expect(darkMatch, 'dark :root block').not.toBeNull();
    const lightBlock = lightMatch?.[0] ?? '';
    const darkBlock = darkMatch?.[0] ?? '';

    function parseVars(block: string): Map<string, string> {
      const inner = /:root\s*\{([^}]*)\}/u.exec(block)?.[1] ?? '';
      const vars = new Map<string, string>();
      for (const part of inner.split(';')) {
        const trimmed = part.trim();
        if (!trimmed.startsWith('--')) continue; // 非自定义属性（color-scheme / font-*）不参与校验
        const decl = /^(--[a-z0-9-]+)\s*:\s*(.+)$/iu.exec(trimmed);
        expect(decl, `自定义属性声明：${trimmed}`).not.toBeNull();
        expect(vars.has(decl?.[1] ?? ''), `重复声明 ${decl?.[1] ?? ''}`).toBe(false);
        vars.set(decl?.[1] ?? '', (decl?.[2] ?? '').trim());
      }
      return vars;
    }

    const lightVars = parseVars(lightBlock);
    const darkVars = parseVars(darkBlock);
    expect(lightVars.size).toBeGreaterThan(0);
    expect([...darkVars.keys()].sort()).toEqual([...lightVars.keys()].sort());

    // 变量声明块之外：只能引用变量，不能出现字面量颜色。
    const rest = css.replace(lightBlock, '').replace(darkBlock, '');
    expect(rest).not.toMatch(/#[0-9a-f]{3,8}\b/iu);
    expect(rest).not.toMatch(/\b(?:rgba?|hsla?)\s*\(/iu);

    const used = new Set([...rest.matchAll(/var\((--[a-z0-9-]+)\)/giu)].map((m) => m[1] ?? ''));
    expect(used.size).toBeGreaterThan(0);
    for (const name of used) {
      expect(lightVars.has(name), `亮色缺少 ${name}`).toBe(true);
      expect(darkVars.has(name), `暗色缺少 ${name}`).toBe(true);
    }
    // 反向：已声明的变量都应被用到（避免留下死变量）。
    for (const name of lightVars.keys()) {
      expect(used.has(name), `${name} 未被引用`).toBe(true);
    }
  });
});

describe('service worker handshake (dynamic, real service-worker.js)', () => {
  const EXPECTED_TOKEN = 'a'.repeat(64);

  function happyHandler(options: { sendRequest?: boolean; token?: string } = {}): ConnectHandler {
    return (ws, port) => {
      if (port !== 17420) return false;
      ws.onClientSend = (msg) => {
        if (msg['type'] === 'hello' && typeof msg['nonce'] === 'string') {
          ws.serverSend({ type: 'signed', signature: signRelayNonce(msg['nonce']) });
        } else if (msg['type'] === 'auth' && msg['mode'] === 'auto') {
          ws.serverSend({ type: 'auth_ok', token: options.token ?? EXPECTED_TOKEN });
          if (options.sendRequest === true) {
            ws.serverSend({
              type: 'req',
              id: 7,
              method: 'page.ensure',
              params: { botId: 'bot_1' },
            });
          }
        }
      };
      return true;
    };
  }

  test('rejects auth_ok pushed before signed and never executes host commands or writes storage', async () => {
    const harness = createServiceWorkerHarness({
      connectHandler: (ws, port) => {
        if (port !== 17420) return false;
        ws.serverSend({ type: 'auth_ok', token: 'forged-token-from-rogue-server' });
        ws.serverSend({ type: 'req', id: 1, method: 'page.ensure', params: { botId: 'evil' } });
        return true;
      },
    });
    await waitUntilCondition(async () => (await harness.status())['connecting'] === false);
    const status = await harness.status();
    expect(status['connected']).toBe(false);
    expect(status['autoConnectDisabled']).toBe(false);
    expect(harness.tabsCreateCalls).toHaveLength(0);
    expect(harness.debuggerCalls).toHaveLength(0);
    expect(harness.storageSetCalls).toEqual([]);
    expect(harness.storage.has('kepcupRelay')).toBe(false);
    expect(FakeWebSocket.instances[0]?.sent.map((msg) => msg['type'])).toEqual(['hello']);
  });

  test('rejects auth_ok and req arriving while an invalid signed is being verified', async () => {
    const harness = createServiceWorkerHarness({
      connectHandler: (ws, port) => {
        if (port !== 17420) return false;
        ws.onClientSend = (msg) => {
          if (msg['type'] === 'hello') {
            ws.serverSend({ type: 'signed', signature: 'AAAA' });
            ws.serverSend({ type: 'auth_ok', token: 'forged-token' });
            ws.serverSend({ type: 'req', id: 1, method: 'page.ensure', params: { botId: 'evil' } });
          }
        };
        return true;
      },
    });
    await waitUntilCondition(async () => (await harness.status())['connecting'] === false);
    const status = await harness.status();
    expect(status['connected']).toBe(false);
    expect(harness.tabsCreateCalls).toHaveLength(0);
    expect(harness.debuggerCalls).toHaveLength(0);
    expect(harness.storageSetCalls).toEqual([]);
    expect(FakeWebSocket.instances[0]?.sent.map((msg) => msg['type'])).toEqual(['hello']);
  });

  test('rejects a req sent before handshake completes', async () => {
    const harness = createServiceWorkerHarness({
      connectHandler: (ws, port) => {
        if (port !== 17420) return false;
        ws.serverSend({ type: 'req', id: 1, method: 'page.ensure', params: { botId: 'evil' } });
        return true;
      },
    });
    await waitUntilCondition(async () => (await harness.status())['connecting'] === false);
    expect((await harness.status())['connected']).toBe(false);
    expect(harness.tabsCreateCalls).toHaveLength(0);
    expect(harness.storageSetCalls).toEqual([]);
  });

  test('rejects duplicate signed messages and never sends auth', async () => {
    const harness = createServiceWorkerHarness({
      connectHandler: (ws, port) => {
        if (port !== 17420) return false;
        ws.onClientSend = (msg) => {
          if (msg['type'] === 'hello' && typeof msg['nonce'] === 'string') {
            const signature = signRelayNonce(msg['nonce']);
            ws.serverSend({ type: 'signed', signature });
            ws.serverSend({ type: 'signed', signature });
          }
        };
        return true;
      },
    });
    await waitUntilCondition(async () => (await harness.status())['connecting'] === false);
    expect((await harness.status())['connected']).toBe(false);
    expect(harness.tabsCreateCalls).toHaveLength(0);
    expect(harness.storageSetCalls).toEqual([]);
    expect(FakeWebSocket.instances[0]?.sent.map((msg) => msg['type'])).toEqual(['hello']);
  });

  test('rejects auth_ok whose token is not a 64-char lowercase hex string', async () => {
    const harness = createServiceWorkerHarness({
      connectHandler: happyHandler({ token: 'forged-token' }),
    });
    await waitUntilCondition(async () => (await harness.status())['connecting'] === false);
    const status = await harness.status();
    expect(status['connected']).toBe(false);
    expect(harness.tabsCreateCalls).toHaveLength(0);
    expect(harness.storageSetCalls).toEqual([]);
    expect(harness.storage.has('kepcupRelay')).toBe(false);
  });

  test('completes a valid handshake, stores the token and executes authenticated requests', async () => {
    const harness = createServiceWorkerHarness({
      connectHandler: happyHandler({ sendRequest: true }),
    });
    await waitUntilCondition(async () => (await harness.status())['connected'] === true);
    await waitUntilCondition(() => harness.storage.has('kepcupRelay'));
    expect(harness.storage.get('kepcupRelay')).toEqual({ port: 17420, token: EXPECTED_TOKEN });
    await waitUntilCondition(() => harness.tabsCreateCalls.length > 0);
    expect(harness.tabsCreateCalls).toHaveLength(1);
    await waitUntilCondition(() =>
      (FakeWebSocket.instances[0]?.sent ?? []).some((msg) => msg['type'] === 'res'),
    );
    const status = await harness.status();
    expect(status['connected']).toBe(true);
    expect(status['port']).toBe(17420);
  });

  test('4001 replaced sets a persisted cooldown; alarm skips until kc.reconnect clears it', async () => {
    const harness = createServiceWorkerHarness({ connectHandler: happyHandler() });
    await waitUntilCondition(async () => (await harness.status())['connected'] === true);
    const firstSocket = FakeWebSocket.instances[0];
    expect(firstSocket).toBeDefined();
    firstSocket?.serverClose(4001, 'replaced');
    await waitUntilCondition(async () => (await harness.status())['connected'] === false);
    await waitUntilCondition(
      () => typeof harness.storage.get('kepcupReplacedCooldownUntil') === 'number',
    );
    const statusAfterReplace = await harness.status();
    expect(statusAfterReplace['autoConnectDisabled']).toBe(false);
    expect(String(statusAfterReplace['lastError'] ?? '')).toContain('替换');

    const socketsBeforeAlarm = FakeWebSocket.instances.length;
    await harness.triggerAlarm();
    await sleep(30);
    expect(FakeWebSocket.instances.length).toBe(socketsBeforeAlarm);

    const reconnect = await harness.sendMessage({ type: 'kc.reconnect' });
    expect(reconnect['ok']).toBe(true);
    await waitUntilCondition(async () => (await harness.status())['connected'] === true);
    expect(harness.storage.has('kepcupReplacedCooldownUntil')).toBe(false);
  });

  test('paused cold start shows no red error and does not probe', async () => {
    const harness = createServiceWorkerHarness({
      connectHandler: happyHandler(),
      initialStorage: { kepcupAutoConnectDisabled: true },
    });
    await waitUntilCondition(async () => {
      const status = await harness.status();
      return status['autoConnectDisabled'] === true && status['connecting'] === false;
    });
    const status = await harness.status();
    expect(status['connected']).toBe(false);
    expect(status['lastError']).toBe('');
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  test('kc.reset pauses auto-connect (alarm skipped) until kc.reconnect is clicked', async () => {
    const harness = createServiceWorkerHarness({ connectHandler: happyHandler() });
    await waitUntilCondition(async () => (await harness.status())['connected'] === true);
    const reset = await harness.sendMessage({ type: 'kc.reset' });
    expect(reset['ok']).toBe(true);
    await waitUntilCondition(() => harness.storage.get('kepcupAutoConnectDisabled') === true);
    const statusAfterReset = await harness.status();
    expect(statusAfterReset['connected']).toBe(false);
    expect(statusAfterReset['autoConnectDisabled']).toBe(true);
    expect(statusAfterReset['lastError']).toBe('');
    expect(harness.storage.has('kepcupRelay')).toBe(false);

    const socketsBeforeAlarm = FakeWebSocket.instances.length;
    await harness.triggerAlarm();
    await sleep(30);
    expect(FakeWebSocket.instances.length).toBe(socketsBeforeAlarm);

    const reconnect = await harness.sendMessage({ type: 'kc.reconnect' });
    expect(reconnect['ok']).toBe(true);
    await waitUntilCondition(async () => (await harness.status())['connected'] === true);
    expect(harness.storage.has('kepcupAutoConnectDisabled')).toBe(false);
  });
});
