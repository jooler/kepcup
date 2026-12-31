import { existsSync } from 'node:fs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ConnectAccount,
  generatePkceVerifier,
  inferConnectRegion,
  pkceChallengeS256,
  removeConnectAccountState,
  writeConnectAccountState,
  type ConnectAccountDeps,
  type ConnectDeviceInfo,
} from './connect-account';
import type {
  ConnectOAuthCallbackParams,
  ConnectOAuthLoopbackFactory,
  ConnectOAuthLoopbackOutcome,
} from './connect-oauth-loopback';
import type { SafeStorageLike } from './team-servers';

/**
 * connect-account.ts 第三方 OAuth 登录单测（mock fetch + mock loopback + fake
 * openExternal）：覆盖 start→callback→exchange 成功链路、state 不匹配、超时、取消、
 * 并发点击、exchange 失败、provider 未启用、端口占用、PKCE 每次重生成、providers 列表。
 */

const ACCESS_1 = 'oauth-access-token-secret';
const REFRESH_1 = 'oauth-refresh-token-secret';
const START_STATE = 'oauth-state-1';
const EXCHANGE_CODE = 'exchange-code-1';
const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize?client_id=kepcup&state=oauth-state-1';
const REDIRECT_URI = 'http://127.0.0.1:53682/callback';

interface FakeSafeStorage extends SafeStorageLike {
  available: boolean;
}

function createSafeStorage(available = true): FakeSafeStorage {
  const storage: FakeSafeStorage = {
    available,
    isEncryptionAvailable: () => storage.available,
    encryptString: (plain: string) =>
      Buffer.from(`vault:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (encrypted: Buffer) => {
      const text = encrypted.toString('utf8');
      if (!text.startsWith('vault:')) throw new Error('not a fake vault payload');
      return Buffer.from(text.slice('vault:'.length), 'base64').toString('utf8');
    },
  };
  return storage;
}

interface CallRecord {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function createFetch(handler: (call: CallRecord) => Response | Promise<Response>): {
  fetch: typeof fetch;
  calls: CallRecord[];
} {
  const calls: CallRecord[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    let body: unknown = null;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: CallRecord = {
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      headers,
      body,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetch: fakeFetch, calls };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  extra: { details?: unknown; headers?: Record<string, string> } = {},
): Response {
  const body: Record<string, unknown> = { code, message };
  if (extra.details !== undefined) body.details = extra.details;
  return jsonResponse({ error: body }, status, extra.headers);
}

function parseErrorPayload(error: unknown): Record<string, unknown> {
  const message = error instanceof Error ? error.message : String(error);
  return JSON.parse(message) as Record<string, unknown>;
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const DEVICE: ConnectDeviceInfo = {
  platform: 'macos',
  deviceName: 'test-host',
  osVersion: '24.1.0',
  appVersion: '0.6.36',
};

function startResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    flowId: '11111111-1111-4111-8111-111111111111',
    state: START_STATE,
    authorizeUrl: AUTHORIZE_URL,
    expiresAt: '2026-12-30T12:10:00Z',
    ...overrides,
  };
}

function callbackResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    flowId: '11111111-1111-4111-8111-111111111111',
    intent: 'login',
    exchangeCode: EXCHANGE_CODE,
    expiresInSec: 60,
    isNewUser: false,
    ...overrides,
  };
}

function tokenPair(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    accessToken: ACCESS_1,
    refreshToken: REFRESH_1,
    tokenType: 'Bearer',
    expiresIn: 900,
    refreshExpiresIn: 2592000,
    sessionId: 'session-oauth',
    deviceId: 'device-oauth',
    isNewUser: false,
    user: {
      id: 'user-oauth',
      displayName: 'OAuth User',
      avatarUrl: null,
      bio: null,
      status: 'active',
      locale: 'zh-CN',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    ...overrides,
  };
}

function meResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    user: {
      id: 'user-oauth',
      displayName: 'OAuth User',
      avatarUrl: 'https://connect.yihu.team/avatar/u.png',
      bio: 'hello',
      status: 'active',
      locale: 'zh-CN',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    identities: [
      {
        id: 'identity-oauth',
        provider: 'github',
        displayName: 'octocat',
        phoneMasked: null,
        isPrimary: true,
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
    ...overrides,
  };
}

interface LoopbackHarness {
  factory: ConnectOAuthLoopbackFactory;
  created: Array<{ port: number; callbackPath: string }>;
  waitTimeouts: number[];
  closed(): number;
  pending(): boolean;
  deliver(params: ConnectOAuthCallbackParams): void;
}

function createLoopbackHarness(): LoopbackHarness {
  const created: Array<{ port: number; callbackPath: string }> = [];
  const waitTimeouts: number[] = [];
  let closedCount = 0;
  let pendingSettle: ((outcome: ConnectOAuthLoopbackOutcome) => void) | null = null;
  const factory: ConnectOAuthLoopbackFactory = async (options) => {
    created.push({ port: options.port, callbackPath: options.callbackPath });
    return {
      wait: ({ timeoutMs, signal }) =>
        new Promise<ConnectOAuthLoopbackOutcome>((resolve) => {
          waitTimeouts.push(timeoutMs);
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const settle = (outcome: ConnectOAuthLoopbackOutcome): void => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            if (pendingSettle === settle) pendingSettle = null;
            resolve(outcome);
          };
          const onAbort = (): void => settle({ kind: 'cancelled' });
          pendingSettle = settle;
          if (signal.aborted) {
            settle({ kind: 'cancelled' });
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          if (Number.isFinite(timeoutMs)) {
            timer = setTimeout(() => settle({ kind: 'timeout' }), timeoutMs);
          }
        }),
      close: async () => {
        closedCount += 1;
        if (pendingSettle !== null) {
          const settle = pendingSettle;
          pendingSettle = null;
          settle({ kind: 'cancelled' });
        }
      },
    };
  };
  return {
    factory,
    created,
    waitTimeouts,
    closed: () => closedCount,
    pending: () => pendingSettle !== null,
    deliver: (params) => {
      if (pendingSettle === null) throw new Error('no pending loopback wait');
      const settle = pendingSettle;
      pendingSettle = null;
      settle({ kind: 'callback', params });
    },
  };
}

type OAuthHandlerKey = 'providers' | 'start' | 'callback' | 'exchange' | 'me';

function createOAuthFetch(
  handlers: Partial<Record<OAuthHandlerKey, (call: CallRecord) => Response | Promise<Response>>> = {},
) {
  return createFetch((call) => {
    if (call.url.includes('/api/v1/auth/oauth/providers')) {
      return handlers.providers
        ? handlers.providers(call)
        : jsonResponse({ providers: [], smsEnabled: true });
    }
    if (call.url.includes('/api/v1/auth/oauth/') && call.url.endsWith('/start')) {
      return handlers.start ? handlers.start(call) : jsonResponse(startResponse());
    }
    if (call.url.includes('/api/v1/auth/oauth/') && call.url.endsWith('/callback')) {
      return handlers.callback ? handlers.callback(call) : jsonResponse(callbackResponse());
    }
    if (call.url.endsWith('/api/v1/auth/exchange')) {
      return handlers.exchange ? handlers.exchange(call) : jsonResponse(tokenPair());
    }
    if (call.url.endsWith('/api/v1/me')) {
      return handlers.me ? handlers.me(call) : jsonResponse(meResponse());
    }
    return new Response(null, { status: 404 });
  });
}

describe('connect-account OAuth login', () => {
  let dir: string;
  let statePath: string;
  let logs: string[];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'kepcup-connect-oauth-'));
    statePath = path.join(dir, 'connect-account.json');
    logs = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeAccount(options: {
    fetch: typeof fetch;
    loopback?: ConnectOAuthLoopbackFactory;
    openExternal?: (url: string) => Promise<void>;
    region?: () => string | undefined;
    oauthTimeoutMs?: number;
    safeStorage?: SafeStorageLike;
  }): ConnectAccount {
    const deps: ConnectAccountDeps = {
      statePath: () => statePath,
      readFile: async (target) => {
        try {
          return await readFile(target, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        }
      },
      writeFile: writeConnectAccountState,
      removeFile: removeConnectAccountState,
      safeStorage: options.safeStorage ?? createSafeStorage(),
      fetch: options.fetch,
      deviceInfo: () => DEVICE,
      env: {},
      log: (message, error) => {
        const detail = error instanceof Error ? error.message : (error ?? '');
        logs.push(`${message}${detail === '' ? '' : ` — ${String(detail)}`}`);
      },
      loopback: options.loopback,
      openExternal: options.openExternal ?? (async () => undefined),
      region: options.region,
      oauthTimeoutMs: options.oauthTimeoutMs,
    };
    return new ConnectAccount(deps);
  }

  it('PKCE：生成 43~128 位 code_verifier，S256 challenge 与 RFC 7636 向量一致', () => {
    const verifier = generatePkceVerifier();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(verifier).toHaveLength(43);
    expect(generatePkceVerifier()).not.toBe(verifier);
    expect(pkceChallengeS256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('inferConnectRegion 从 locale 推断两字母地区码，拿不到返回 undefined', () => {
    expect(inferConnectRegion('zh-CN')).toBe('CN');
    expect(inferConnectRegion('en_US')).toBe('US');
    expect(inferConnectRegion('zh-Hans-CN')).toBe('CN');
    expect(inferConnectRegion('zh')).toBeUndefined();
    expect(inferConnectRegion('')).toBeUndefined();
    expect(inferConnectRegion(undefined)).toBeUndefined();
  });

  it('start→callback→exchange 成功链路：携带 PKCE / state / device，保存会话并刷新 /me', async () => {
    const loopback = createLoopbackHarness();
    const { fetch, calls } = createOAuthFetch();
    const opened: string[] = [];
    let openedResolve: (() => void) | null = null;
    const openedPromise = new Promise<void>((resolve) => {
      openedResolve = resolve;
    });
    const account = makeAccount({
      fetch,
      loopback: loopback.factory,
      openExternal: async (url) => {
        opened.push(url);
        openedResolve?.();
      },
    });

    const pending = account.oauthLogin({ provider: 'github' });
    await openedPromise;
    await waitFor(() => loopback.pending());
    loopback.deliver({ code: 'provider-code-1', state: START_STATE });
    const result = await pending;

    expect(opened).toEqual([AUTHORIZE_URL]);
    expect(loopback.created).toEqual([{ port: 53682, callbackPath: '/callback' }]);
    expect(loopback.closed()).toBe(1);
    expect(loopback.waitTimeouts[0]).toBe(5 * 60_000);

    const startCall = calls.find((call) => call.url.endsWith('/api/v1/auth/oauth/github/start'));
    expect(startCall?.method).toBe('POST');
    expect(startCall?.url).toBe('https://connect.yihu.team/api/v1/auth/oauth/github/start');
    expect(startCall?.body).toMatchObject({
      clientType: 'desktop',
      redirectUri: REDIRECT_URI,
      codeChallengeMethod: 'S256',
      intent: 'login',
    });
    const startBody = startCall?.body as Record<string, unknown>;
    expect(typeof startBody.codeChallenge).toBe('string');

    const callbackCall = calls.find((call) => call.url.endsWith('/api/v1/auth/oauth/github/callback'));
    expect(callbackCall?.method).toBe('POST');
    expect(callbackCall?.body).toEqual({
      state: START_STATE,
      code: 'provider-code-1',
      device: DEVICE,
    });

    const exchangeCall = calls.find((call) => call.url.endsWith('/api/v1/auth/exchange'));
    expect(exchangeCall?.method).toBe('POST');
    const exchangeBody = exchangeCall?.body as Record<string, unknown>;
    expect(exchangeBody).toMatchObject({ exchangeCode: EXCHANGE_CODE, device: DEVICE });
    const verifier = exchangeBody.codeVerifier as string;
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(pkceChallengeS256(verifier)).toBe(startBody.codeChallenge);

    const meCall = calls.find((call) => call.url.endsWith('/api/v1/me'));
    expect(meCall?.headers.authorization).toBe(`Bearer ${ACCESS_1}`);

    expect(result).toEqual({
      authenticated: true,
      isNewUser: false,
      user: {
        userId: 'user-oauth',
        displayName: 'OAuth User',
        avatarUrl: 'https://connect.yihu.team/avatar/u.png',
        bio: 'hello',
        phoneMasked: null,
      },
    });
    expect(memberLeakCheck(result, [ACCESS_1, REFRESH_1])).toEqual([]);
    expect(existsSync(statePath)).toBe(true);
    const persisted = readFileSync(statePath, 'utf8');
    expect(persisted).not.toContain(ACCESS_1);
    expect(persisted).not.toContain(REFRESH_1);
    expect(persisted).toContain('accessTokenVault');
    expect(logs.join('\n')).not.toContain(ACCESS_1);
  });

  it('state 不匹配：关闭 loopback 并报 OAUTH_STATE_MISMATCH，不调用 callback/exchange', async () => {
    const loopback = createLoopbackHarness();
    const { fetch, calls } = createOAuthFetch();
    let openedResolve: (() => void) | null = null;
    const openedPromise = new Promise<void>((resolve) => {
      openedResolve = resolve;
    });
    const account = makeAccount({
      fetch,
      loopback: loopback.factory,
      openExternal: async () => {
        openedResolve?.();
      },
    });
    const pending = account.oauthLogin({ provider: 'github' });
    await openedPromise;
    await waitFor(() => loopback.pending());
    loopback.deliver({ code: 'provider-code-1', state: 'wrong-state' });
    const error = await pending.catch((e: unknown) => e);
    expect(parseErrorPayload(error).code).toBe('OAUTH_STATE_MISMATCH');
    expect(loopback.closed()).toBe(1);
    expect(calls.some((call) => call.url.endsWith('/callback'))).toBe(false);
    expect(calls.some((call) => call.url.endsWith('/api/v1/auth/exchange'))).toBe(false);
    expect(existsSync(statePath)).toBe(false);
  });

  it('超时（可配置缩短）：关闭 loopback 并报 OAUTH_TIMEOUT', async () => {
    const loopback = createLoopbackHarness();
    const { fetch, calls } = createOAuthFetch();
    const account = makeAccount({
      fetch,
      loopback: loopback.factory,
      oauthTimeoutMs: 25,
      openExternal: async () => undefined,
    });
    const error = await account.oauthLogin({ provider: 'github' }).catch((e: unknown) => e);
    expect(parseErrorPayload(error).code).toBe('OAUTH_TIMEOUT');
    expect(loopback.waitTimeouts).toEqual([25]);
    expect(loopback.closed()).toBe(1);
    expect(calls.some((call) => call.url.endsWith('/callback'))).toBe(false);
  });

  it('用户取消（cancelOAuth / 第三方 access_denied）：关闭 loopback 并报 OAUTH_CANCELLED', async () => {
    const loopback = createLoopbackHarness();
    const { fetch } = createOAuthFetch();
    let openedResolve: (() => void) | null = null;
    const openedPromise = new Promise<void>((resolve) => {
      openedResolve = resolve;
    });
    const account = makeAccount({
      fetch,
      loopback: loopback.factory,
      openExternal: async () => {
        openedResolve?.();
      },
    });
    const pending = account.oauthLogin({ provider: 'github' });
    await openedPromise;
    await waitFor(() => loopback.pending());
    expect(await account.cancelOAuth()).toEqual({ cancelled: true });
    const error = await pending.catch((e: unknown) => e);
    expect(parseErrorPayload(error).code).toBe('OAUTH_CANCELLED');
    expect(loopback.closed()).toBe(1);
    expect(await account.cancelOAuth()).toEqual({ cancelled: false });

    const loopback2 = createLoopbackHarness();
    let openedResolve2: (() => void) | null = null;
    const openedPromise2 = new Promise<void>((resolve) => {
      openedResolve2 = resolve;
    });
    const account2 = makeAccount({
      fetch,
      loopback: loopback2.factory,
      openExternal: async () => {
        openedResolve2?.();
      },
    });
    const pending2 = account2.oauthLogin({ provider: 'github' });
    await openedPromise2;
    await waitFor(() => loopback2.pending());
    loopback2.deliver({ error: 'access_denied', state: START_STATE });
    const error2 = await pending2.catch((e: unknown) => e);
    expect(parseErrorPayload(error2).code).toBe('OAUTH_CANCELLED');
    expect(loopback2.closed()).toBe(1);
  });

  it('exchange 失败（401 OAUTH_EXCHANGE_FAILED）：映射可读文案，不保存会话', async () => {
    const loopback = createLoopbackHarness();
    const { fetch } = createOAuthFetch({
      exchange: () => errorResponse(401, 'OAUTH_EXCHANGE_FAILED', 'upstream token exchange failed'),
    });
    let openedResolve: (() => void) | null = null;
    const openedPromise = new Promise<void>((resolve) => {
      openedResolve = resolve;
    });
    const account = makeAccount({
      fetch,
      loopback: loopback.factory,
      openExternal: async () => {
        openedResolve?.();
      },
    });
    const pending = account.oauthLogin({ provider: 'github' });
    await openedPromise;
    await waitFor(() => loopback.pending());
    loopback.deliver({ code: 'provider-code-1', state: START_STATE });
    const error = await pending.catch((e: unknown) => e);
    const payload = parseErrorPayload(error);
    expect(payload.code).toBe('OAUTH_EXCHANGE_FAILED');
    expect(payload.message).toBe('第三方授权校验失败，请重试');
    expect(loopback.closed()).toBe(1);
    expect(existsSync(statePath)).toBe(false);
  });

  it('provider 未启用（404 PROVIDER_NOT_AVAILABLE）：报可读错误，不启动 loopback 也不打开浏览器', async () => {
    const loopback = createLoopbackHarness();
    const { fetch } = createOAuthFetch({
      start: () => errorResponse(404, 'PROVIDER_NOT_AVAILABLE', 'provider github not available'),
    });
    const opened: string[] = [];
    const account = makeAccount({
      fetch,
      loopback: loopback.factory,
      openExternal: async (url) => {
        opened.push(url);
      },
    });
    const error = await account.oauthLogin({ provider: 'github' }).catch((e: unknown) => e);
    const payload = parseErrorPayload(error);
    expect(payload.code).toBe('PROVIDER_NOT_AVAILABLE');
    expect(String(payload.message)).toContain('该第三方登录方式暂不可用');
    expect(loopback.created).toEqual([]);
    expect(opened).toEqual([]);
    expect(loopback.closed()).toBe(0);
  });

  it('429 限流：保留 retryAfterSec 与可读文案', async () => {
    const loopback = createLoopbackHarness();
    const { fetch } = createOAuthFetch({
      start: () =>
        errorResponse(429, 'OAUTH_RATE_LIMITED', 'too many requests', {
          details: { retryAfterSec: 42 },
        }),
    });
    const account = makeAccount({ fetch, loopback: loopback.factory });
    const error = await account.oauthLogin({ provider: 'github' }).catch((e: unknown) => e);
    const payload = parseErrorPayload(error);
    expect(payload.code).toBe('OAUTH_RATE_LIMITED');
    expect(payload.retryAfterSec).toBe(42);
    expect(String(payload.message)).toContain('过于频繁');
  });

  it('loopback 端口被占用：报 OAUTH_PORT_IN_USE（含端口号），不打开浏览器', async () => {
    const { fetch } = createOAuthFetch();
    const opened: string[] = [];
    const factory: ConnectOAuthLoopbackFactory = async () => {
      const error = new Error('listen EADDRINUSE: address already in use 127.0.0.1:53682');
      (error as NodeJS.ErrnoException).code = 'EADDRINUSE';
      throw error;
    };
    const account = makeAccount({
      fetch,
      loopback: factory,
      openExternal: async (url) => {
        opened.push(url);
      },
    });
    const error = await account.oauthLogin({ provider: 'github' }).catch((e: unknown) => e);
    const payload = parseErrorPayload(error);
    expect(payload.code).toBe('OAUTH_PORT_IN_USE');
    expect(String(payload.message)).toContain('53682');
    expect(opened).toEqual([]);
  });

  it('并发点击只允许一个流程（第二次 OAUTH_IN_PROGRESS）；第一次可继续完成', async () => {
    const loopback = createLoopbackHarness();
    const { fetch } = createOAuthFetch();
    let openedResolve: (() => void) | null = null;
    const openedPromise = new Promise<void>((resolve) => {
      openedResolve = resolve;
    });
    const account = makeAccount({
      fetch,
      loopback: loopback.factory,
      openExternal: async () => {
        openedResolve?.();
      },
    });
    const first = account.oauthLogin({ provider: 'github' });
    await openedPromise;
    await waitFor(() => loopback.pending());
    const secondError = await account.oauthLogin({ provider: 'microsoft' }).catch((e: unknown) => e);
    expect(parseErrorPayload(secondError).code).toBe('OAUTH_IN_PROGRESS');
    expect(loopback.created).toHaveLength(1);

    loopback.deliver({ code: 'provider-code-1', state: START_STATE });
    const result = await first;
    expect(result.authenticated).toBe(true);
  });

  it('重试重新生成 PKCE（两次流程的 codeVerifier / codeChallenge 都不同且各自匹配）', async () => {
    const { fetch, calls } = createOAuthFetch();
    // 第一轮
    const loopback1 = createLoopbackHarness();
    const account1 = makeAccount({
      fetch,
      loopback: loopback1.factory,
      openExternal: async () => undefined,
    });
    const first = account1.oauthLogin({ provider: 'github' });
    await waitFor(() => loopback1.pending());
    loopback1.deliver({ code: 'code-1', state: START_STATE });
    await first;

    const loopback2 = createLoopbackHarness();
    const account2 = makeAccount({
      fetch,
      loopback: loopback2.factory,
      openExternal: async () => undefined,
    });
    const second = account2.oauthLogin({ provider: 'github' });
    await waitFor(() => loopback2.pending());
    loopback2.deliver({ code: 'code-2', state: START_STATE });
    await second;

    const starts = calls.filter((call) => call.url.endsWith('/start'));
    const exchanges = calls.filter((call) => call.url.endsWith('/api/v1/auth/exchange'));
    expect(starts).toHaveLength(2);
    expect(exchanges).toHaveLength(2);
    const challenge1 = (starts[0]?.body as Record<string, unknown>).codeChallenge;
    const challenge2 = (starts[1]?.body as Record<string, unknown>).codeChallenge;
    const verifier1 = (exchanges[0]?.body as Record<string, unknown>).codeVerifier as string;
    const verifier2 = (exchanges[1]?.body as Record<string, unknown>).codeVerifier as string;
    expect(challenge1).not.toBe(challenge2);
    expect(verifier1).not.toBe(verifier2);
    expect(pkceChallengeS256(verifier1)).toBe(challenge1);
    expect(pkceChallengeS256(verifier2)).toBe(challenge2);
  });

  it('authorizeUrl 不在外部 URL 白名单时拒绝打开（OAUTH_BLOCKED_URL）', async () => {
    const loopback = createLoopbackHarness();
    const { fetch } = createOAuthFetch({
      start: () =>
        jsonResponse(startResponse({ authorizeUrl: 'http://evil.example.com/oauth/authorize' })),
    });
    const opened: string[] = [];
    const account = makeAccount({
      fetch,
      loopback: loopback.factory,
      openExternal: async (url) => {
        opened.push(url);
      },
    });
    const error = await account.oauthLogin({ provider: 'github' }).catch((e: unknown) => e);
    expect(parseErrorPayload(error).code).toBe('OAUTH_BLOCKED_URL');
    expect(loopback.created).toEqual([]);
    expect(opened).toEqual([]);
  });

  it('未知 provider 直接报 INVALID_INPUT，不发请求', async () => {
    const { fetch, calls } = createOAuthFetch();
    const account = makeAccount({ fetch, loopback: createLoopbackHarness().factory });
    const error = await account.oauthLogin({ provider: 'facebook' }).catch((e: unknown) => e);
    expect(parseErrorPayload(error).code).toBe('INVALID_INPUT');
    expect(calls).toEqual([]);
  });

  it('listOAuthProviders：按 GitHub → Microsoft → Google → Apple → 微信 排序，保留 enabled/reason/displayName', async () => {
    const { fetch, calls } = createOAuthFetch({
      providers: () =>
        jsonResponse({
          providers: [
            { provider: 'wechat', enabled: true, displayName: '微信', reason: null },
            { provider: 'google', enabled: false, displayName: 'Google', reason: 'region_restricted' },
            { provider: 'github', enabled: true, displayName: 'GitHub', reason: null },
            { provider: 'apple', enabled: false, reason: 'not_configured' },
            { provider: 'microsoft', enabled: true },
            { provider: 'unknown', enabled: true },
          ],
          smsEnabled: false,
        }),
    });
    const account = makeAccount({
      fetch,
      loopback: createLoopbackHarness().factory,
      region: () => 'zh-cn',
    });
    const result = await account.listOAuthProviders();
    expect(calls[0]?.url).toBe(
      'https://connect.yihu.team/api/v1/auth/oauth/providers?region=CN',
    );
    expect(calls[0]?.method).toBe('GET');
    expect(result.smsEnabled).toBe(false);
    expect(result.providers).toEqual([
      { provider: 'github', enabled: true, displayName: 'GitHub', reason: null },
      { provider: 'microsoft', enabled: true, displayName: null, reason: null },
      { provider: 'google', enabled: false, displayName: 'Google', reason: 'region_restricted' },
      { provider: 'apple', enabled: false, displayName: null, reason: 'not_configured' },
      { provider: 'wechat', enabled: true, displayName: '微信', reason: null },
    ]);

    const noRegion = createOAuthFetch({
      providers: () => jsonResponse({ providers: [], smsEnabled: true }),
    });
    const account2 = makeAccount({ fetch: noRegion.fetch, loopback: createLoopbackHarness().factory });
    await account2.listOAuthProviders();
    expect(noRegion.calls[0]?.url).toBe(
      'https://connect.yihu.team/api/v1/auth/oauth/providers',
    );
  });
});

function memberLeakCheck(value: unknown, tokens: string[]): string[] {
  const text = JSON.stringify(value);
  return tokens.filter((token) => text.includes(token));
}
