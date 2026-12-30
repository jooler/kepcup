import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ConnectAccount,
  maskConnectPhone,
  mapConnectDevicePlatform,
  normalizeConnectApiUrl,
  removeConnectAccountState,
  writeConnectAccountState,
  type ConnectAccountDeps,
  type ConnectAccountStatus,
  type ConnectLoginResult,
  type ConnectSmsSendResult,
  type ConnectDeviceInfo,
} from './connect-account';
import type { SafeStorageLike } from './team-servers';

/**
 * connect-account.ts 单测：注入 fake fetch / safeStorage / 设备信息，状态文件用
 * tmpdir 真 fs（0600 + 原子写）。重点断言：请求体与返回、错误 / retryAfter 映射、
 * 令牌轮换与落盘、刷新失败清会话、登出清本地、token 永不出现在返回值与日志 / 文件。
 */

const ACCESS_1 = 'access-token-one-secret';
const REFRESH_1 = 'refresh-token-one-secret';
const ACCESS_2 = 'access-token-two-secret';
const REFRESH_2 = 'refresh-token-two-secret';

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
    } else if (init?.body instanceof FormData) {
      body = init.body;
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

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function jwtWithSub(sub: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: 'kepcup-connect',
      aud: 'kepcup',
      sub,
      sid: '11111111-1111-4111-8111-111111111111',
      sv: 1,
      iat: 1,
      exp: 9_999_999_999,
      jti: 'jti-1',
    }),
  ).toString('base64url');
  return `${header}.${payload}.sig`;
}

const DEVICE: ConnectDeviceInfo = {
  platform: 'macos',
  deviceName: 'test-host',
  osVersion: '24.1.0',
  appVersion: '0.6.33',
};

const DEFAULT_ENV = { KEPCUP_CONNECT_API_URL: undefined };

function tokenPair(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    accessToken: ACCESS_1,
    refreshToken: REFRESH_1,
    tokenType: 'Bearer',
    expiresIn: 900,
    refreshExpiresIn: 2592000,
    sessionId: 'session-1',
    deviceId: 'device-1',
    isNewUser: false,
    user: {
      id: 'user-1',
      displayName: 'Connector',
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
      id: 'user-1',
      displayName: 'Connector',
      avatarUrl: null,
      bio: null,
      status: 'active',
      locale: 'zh-CN',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    identities: [
      {
        id: 'identity-1',
        provider: 'phone',
        displayName: null,
        phoneMasked: '+86 138****0000',
        isPrimary: true,
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
    ...overrides,
  };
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

function collectTokenLeaks(value: unknown, tokens: string[]): string[] {
  const text = JSON.stringify(value);
  return tokens.filter((token) => text.includes(token));
}

describe('connect-account main process', () => {
  let dir: string;
  let statePath: string;
  let logs: string[];
  let defaultDevice: ConnectDeviceInfo;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'kepcup-connect-account-'));
    statePath = path.join(dir, 'connect-account.json');
    logs = [];
    defaultDevice = { ...DEVICE };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeAccount(options: {
    fetch: typeof fetch;
    env?: Record<string, string | undefined>;
    safeStorage?: FakeSafeStorage;
    deviceInfo?: ConnectDeviceInfo;
    requestTimeoutMs?: number;
    removeFile?: (target: string) => Promise<void>;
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
      removeFile: options.removeFile ?? removeConnectAccountState,
      safeStorage: options.safeStorage ?? createSafeStorage(),
      fetch: options.fetch,
      deviceInfo: () => options.deviceInfo ?? defaultDevice,
      env: options.env ?? DEFAULT_ENV,
      log: (message, error) => {
        const detail = error instanceof Error ? error.message : (error ?? '');
        logs.push(`${message}${detail === '' ? '' : ` — ${String(detail)}`}`);
      },
      requestTimeoutMs: options.requestTimeoutMs,
    };
    return new ConnectAccount(deps);
  }

  async function seedSession(fetchFn: typeof fetch, storage = createSafeStorage()): Promise<void> {
    const seedAccount = makeAccount({ fetch: fetchFn, safeStorage: storage });
    await seedAccount.login({ phone: '+8613800000000', code: '123456' });
  }

  describe('base URL 与纯函数', () => {
    it('默认 https://connect.yihu.team，去掉尾部斜杠，仅允许 http/https', () => {
      expect(normalizeConnectApiUrl(undefined)).toBe('https://connect.yihu.team');
      expect(normalizeConnectApiUrl('   ')).toBe('https://connect.yihu.team');
      expect(normalizeConnectApiUrl('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080');
      expect(normalizeConnectApiUrl('https://connect.example.com/base///')).toBe(
        'https://connect.example.com/base',
      );
      expect(() => normalizeConnectApiUrl('ftp://connect.example.com')).toThrow(/http/);
      expect(() => normalizeConnectApiUrl('not a url')).toThrow(/KEPCUP_CONNECT_API_URL/);
    });

    it('KEPCUP_CONNECT_API_URL 覆盖生效；非法值在调用时报 INVALID_CONFIG', async () => {
      const { fetch, calls } = createFetch(() =>
        jsonResponse({ requestId: 'r1', expiresInSec: 300, resendAfterSec: 60 }, 202),
      );
      const account = makeAccount({
        fetch,
        env: { KEPCUP_CONNECT_API_URL: 'https://connect.example.com///' },
      });
      await account.sendCode({ phone: '+8613800000000' });
      expect(calls[0]?.url).toBe('https://connect.example.com/api/v1/auth/sms/send');

      const bad = makeAccount({
        fetch,
        env: { KEPCUP_CONNECT_API_URL: 'ws://connect.example.com' },
      });
      const error = await bad.sendCode({ phone: '+8613800000000' }).catch((e: unknown) => e);
      const payload = parseErrorPayload(error);
      expect(payload.code).toBe('INVALID_CONFIG');
      expect(String(payload.message)).toContain('KEPCUP_CONNECT_API_URL');
    });

    it('设备平台映射与手机号脱敏与 Connect 后端一致', () => {
      expect(mapConnectDevicePlatform('darwin')).toBe('macos');
      expect(mapConnectDevicePlatform('win32')).toBe('windows');
      expect(mapConnectDevicePlatform('linux')).toBe('linux');
      expect(mapConnectDevicePlatform('freebsd')).toBe('unknown');
      expect(maskConnectPhone('+8613800000000')).toBe('+86 138****0000');
      expect(maskConnectPhone('+14155550123')).toBe('+14****0123');
      expect(maskConnectPhone('1234')).toBe('****');
    });
  });

  describe('sendCode', () => {
    it('请求体含 phone / clientType=desktop / purpose=login，并返回发送结果', async () => {
      const { fetch, calls } = createFetch(() =>
        jsonResponse({ requestId: 'req-1', expiresInSec: 300, resendAfterSec: 45 }, 202),
      );
      const account = makeAccount({ fetch });
      const result: ConnectSmsSendResult = await account.sendCode({ phone: '+8613800000000' });
      expect(result).toEqual({ requestId: 'req-1', expiresInSec: 300, resendAfterSec: 45 });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('https://connect.yihu.team/api/v1/auth/sms/send');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers['content-type']).toBe('application/json');
      expect(calls[0]?.body).toEqual({
        phone: '+8613800000000',
        clientType: 'desktop',
        purpose: 'login',
      });
    });

    it('手机号非法直接报 INVALID_INPUT，不发请求', async () => {
      const { fetch, calls } = createFetch(() => jsonResponse({}, 202));
      const account = makeAccount({ fetch });
      const error = await account.sendCode({ phone: '13800000000' }).catch((e: unknown) => e);
      expect(parseErrorPayload(error).code).toBe('INVALID_INPUT');
      expect(calls).toHaveLength(0);
    });

    it('429 映射 code / message / details 与 retryAfterSec（details 与 Retry-After 头）', async () => {
      const { fetch } = createFetch(() =>
        errorResponse(429, 'SMS_RESEND_TOO_SOON', 'resend too soon', {
          details: { retryAfterSec: 42 },
          headers: { 'Retry-After': '42' },
        }),
      );
      const account = makeAccount({ fetch });
      const error = await account.sendCode({ phone: '+8613800000000' }).catch((e: unknown) => e);
      const payload = parseErrorPayload(error);
      expect(payload.code).toBe('SMS_RESEND_TOO_SOON');
      expect(payload.message).toBe('resend too soon');
      expect(payload.retryAfterSec).toBe(42);
      expect(payload.details).toEqual({ retryAfterSec: 42 });
    });

    it('429 无 details 时从 Retry-After 头取 retryAfterSec；400 错误体原样映射', async () => {
      const rateLimited = createFetch(() =>
        errorResponse(429, 'SMS_RATE_LIMITED', 'rate limited', {
          headers: { 'Retry-After': '17' },
        }),
      );
      const account = makeAccount({ fetch: rateLimited.fetch });
      const payload = parseErrorPayload(
        await account.sendCode({ phone: '+8613800000000' }).catch((e: unknown) => e),
      );
      expect(payload.code).toBe('SMS_RATE_LIMITED');
      expect(payload.retryAfterSec).toBe(17);

      const badRequest = createFetch(() => errorResponse(400, 'INVALID_REQUEST', 'invalid phone'));
      const account2 = makeAccount({ fetch: badRequest.fetch });
      const payload2 = parseErrorPayload(
        await account2.sendCode({ phone: '+8613800000000' }).catch((e: unknown) => e),
      );
      expect(payload2.code).toBe('INVALID_REQUEST');
      expect(payload2.retryAfterSec).toBeUndefined();
    });
  });

  describe('login 与令牌落盘', () => {
    it('校验验证码（带设备信息），保存令牌并返回展示信息；令牌不出现在返回值/文件/日志', async () => {
      const { fetch, calls } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) {
          return jsonResponse(
            tokenPair({
              isNewUser: true,
              user: {
                ...(tokenPair().user as Record<string, unknown>),
                displayName: 'New User',
              },
            }),
          );
        }
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch });
      const result: ConnectLoginResult = await account.login({
        phone: '+8613800000000',
        code: '123456',
        requestId: 'req-1',
      });

      expect(result).toEqual({
        authenticated: true,
        user: {
          userId: 'user-1',
          displayName: 'Connector',
          avatarUrl: null,
          bio: null,
          phoneMasked: '+86 138****0000',
        },
        isNewUser: true,
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]?.url).toBe('https://connect.yihu.team/api/v1/auth/sms/verify');
      expect(calls[0]?.body).toEqual({
        phone: '+8613800000000',
        code: '123456',
        requestId: 'req-1',
        device: DEVICE,
      });
      expect(calls[1]?.headers.authorization).toBe(`Bearer ${ACCESS_1}`);

      // 返回值、日志、落盘文件（safeStorage 密文）都不得出现明文 token。
      const tokens = [ACCESS_1, REFRESH_1];
      expect(collectTokenLeaks(result, tokens)).toEqual([]);
      expect(collectTokenLeaks(logs, tokens)).toEqual([]);
      expect(existsSync(statePath)).toBe(true);
      const rawFile = readFileSync(statePath, 'utf8');
      expect(collectTokenLeaks(rawFile, tokens)).toEqual([]);
      const parsed = JSON.parse(rawFile) as Record<string, unknown>;
      expect(parsed.version).toBe(1);
      expect(typeof parsed.accessTokenVault).toBe('string');
      expect(typeof parsed.refreshTokenVault).toBe('string');
    });

    it('/me 失败时用登录响应与手机号脱敏兜底，登录本身仍成功', async () => {
      const { fetch } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) {
          return jsonResponse(
            tokenPair({
              isNewUser: false,
              user: {
                ...(tokenPair().user as Record<string, unknown>),
                id: 'user-fallback',
                displayName: 'Fallback Name',
              },
            }),
          );
        }
        if (call.url.endsWith('/api/v1/me')) return new Response(null, { status: 500 });
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch });
      const result = await account.login({ phone: '+8613912345678', code: '654321' });
      expect(result).toEqual({
        authenticated: true,
        user: {
          userId: 'user-fallback',
          displayName: 'Fallback Name',
          avatarUrl: null,
          bio: null,
          phoneMasked: '+86 139****5678',
        },
        isNewUser: false,
      });
      expect(collectTokenLeaks(result, [ACCESS_1, REFRESH_1])).toEqual([]);
    });

    it('safeStorage 不可用时不落盘、仅内存持有', async () => {
      const storage = createSafeStorage(false);
      const { fetch } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const result = await account.login({ phone: '+8613800000000', code: '123456' });
      expect(result.authenticated).toBe(true);
      expect(existsSync(statePath)).toBe(false);

      const status = await account.status();
      expect(status.authenticated).toBe(true);

      // 新实例（进程重启）没有落盘文件 → 未登录。
      const restarted = makeAccount({ fetch, safeStorage: storage });
      expect(await restarted.status()).toEqual({ authenticated: false, user: null });
    });
  });

  describe('status 会话恢复与刷新', () => {
    it('无令牌时直接返回未登录且不发请求', async () => {
      const { fetch, calls } = createFetch(() => new Response(null, { status: 500 }));
      const account = makeAccount({ fetch });
      const status: ConnectAccountStatus = await account.status();
      expect(status).toEqual({ authenticated: false, user: null });
      expect(calls).toHaveLength(0);
    });

    it('读取已落盘的加密会话并调用 GET /api/v1/me', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);

      const { fetch, calls } = createFetch(() => jsonResponse(meResponse()));
      const account = makeAccount({ fetch, safeStorage: storage });
      const status = await account.status();
      expect(status).toEqual({
        authenticated: true,
        user: {
          userId: 'user-1',
          displayName: 'Connector',
          avatarUrl: null,
          bio: null,
          phoneMasked: '+86 138****0000',
        },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('https://connect.yihu.team/api/v1/me');
      expect(calls[0]?.method).toBe('GET');
      expect(calls[0]?.headers.authorization).toBe(`Bearer ${ACCESS_1}`);
    });

    it('/me 401 时用 refresh 轮换令牌并保存新令牌对，再取 me', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);

      const { fetch, calls } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/me')) {
          if (call.headers.authorization === `Bearer ${ACCESS_2}`)
            return jsonResponse(meResponse());
          return errorResponse(401, 'UNAUTHORIZED', 'token expired');
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          return jsonResponse(
            tokenPair({
              accessToken: ACCESS_2,
              refreshToken: REFRESH_2,
              user: {
                ...(tokenPair().user as Record<string, unknown>),
                displayName: 'Refreshed',
              },
            }),
          );
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const status = await account.status();
      expect(status).toEqual({
        authenticated: true,
        user: {
          userId: 'user-1',
          displayName: 'Connector',
          avatarUrl: null,
          bio: null,
          phoneMasked: '+86 138****0000',
        },
      });
      expect(calls.map((call) => call.url)).toEqual([
        'https://connect.yihu.team/api/v1/me',
        'https://connect.yihu.team/api/v1/auth/refresh',
        'https://connect.yihu.team/api/v1/me',
      ]);
      expect(calls[0]?.headers.authorization).toBe(`Bearer ${ACCESS_1}`);
      expect(calls[1]?.method).toBe('POST');
      expect(calls[1]?.body).toEqual({ refreshToken: REFRESH_1 });
      expect(calls[2]?.headers.authorization).toBe(`Bearer ${ACCESS_2}`);

      // 落盘文件已替换为旋转后的新令牌（旧令牌不在文件里，新令牌以密文存在）。
      const rawFile = readFileSync(statePath, 'utf8');
      expect(collectTokenLeaks(rawFile, [ACCESS_1, REFRESH_1, ACCESS_2, REFRESH_2])).toEqual([]);
      const parsed = JSON.parse(rawFile) as { accessTokenVault: string; refreshTokenVault: string };
      expect(storage.decryptString(Buffer.from(parsed.accessTokenVault, 'base64'))).toBe(ACCESS_2);
      expect(storage.decryptString(Buffer.from(parsed.refreshTokenVault, 'base64'))).toBe(
        REFRESH_2,
      );
      expect(collectTokenLeaks(logs, [ACCESS_1, REFRESH_1, ACCESS_2, REFRESH_2])).toEqual([]);
    });

    it('刷新失败时清除本地会话与落盘文件并回到未登录', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);
      expect(existsSync(statePath)).toBe(true);

      const { fetch, calls } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/me')) return errorResponse(401, 'UNAUTHORIZED', 'expired');
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          return errorResponse(401, 'UNAUTHORIZED', 'refresh invalid');
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      expect(await account.status()).toEqual({ authenticated: false, user: null });
      expect(existsSync(statePath)).toBe(false);
      expect(calls).toHaveLength(2);

      // 会话清空后再查询不发任何请求。
      const callsBefore = calls.length;
      expect(await account.status()).toEqual({ authenticated: false, user: null });
      expect(calls).toHaveLength(callsBefore);
    });

    it('网络失败返回可读 NETWORK_ERROR 且保留本地会话，超时映射 NETWORK_TIMEOUT', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);

      const offline = (async () => {
        throw new TypeError('fetch failed: ECONNREFUSED');
      }) as typeof fetch;
      const account = makeAccount({ fetch: offline, safeStorage: storage });
      const error = await account.status().catch((e: unknown) => e);
      const payload = parseErrorPayload(error);
      expect(payload.code).toBe('NETWORK_ERROR');
      expect(String(payload.message)).toContain('https://connect.yihu.team');
      expect(existsSync(statePath)).toBe(true);

      const timeoutFetch = (async () => {
        const error = new Error('The operation was aborted due to timeout');
        error.name = 'TimeoutError';
        throw error;
      }) as typeof fetch;
      const account2 = makeAccount({ fetch: timeoutFetch, safeStorage: storage });
      const timeoutPayload = parseErrorPayload(await account2.status().catch((e: unknown) => e));
      expect(timeoutPayload.code).toBe('NETWORK_TIMEOUT');
      expect(String(timeoutPayload.message)).toContain('15 秒');
    });
  });

  describe('mainProcessRealtimeToken', () => {
    it('携带 deviceId 申请 realtime token，返回 token / wsUrl / channels', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);
      const { fetch, calls } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/realtime/token')) {
          return jsonResponse({
            token: 'rt-token-secret',
            wsUrl: 'ws://localhost:8000/connection/websocket',
            expiresAt: '2026-12-29T01:00:00.000Z',
            channels: ['user:user-1'],
          });
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const result = await account.mainProcessRealtimeToken();
      expect(result).toEqual({
        token: 'rt-token-secret',
        wsUrl: 'ws://localhost:8000/connection/websocket',
        expiresAt: '2026-12-29T01:00:00.000Z',
        channels: ['user:user-1'],
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('https://connect.yihu.team/api/v1/realtime/token');
      expect(calls[0]?.headers.authorization).toBe(`Bearer ${ACCESS_1}`);
      expect(calls[0]?.body).toEqual({ clientType: 'desktop', deviceId: 'device-1' });
    });

    it('401 时刷新一次令牌并重试；未登录返回 null', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);
      let attempts = 0;
      const { fetch } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/realtime/token')) {
          attempts += 1;
          if (attempts === 1) return errorResponse(401, 'UNAUTHORIZED', 'expired');
          return jsonResponse({
            token: 'rt-new',
            wsUrl: 'ws://localhost:8000/connection/websocket',
            expiresAt: '2026-12-29T01:00:00.000Z',
            channels: ['user:user-1'],
          });
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          return jsonResponse(tokenPair({ accessToken: ACCESS_2, refreshToken: REFRESH_2 }));
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const result = await account.mainProcessRealtimeToken();
      expect(result?.token).toBe('rt-new');
      expect(attempts).toBe(2);

      const tempDir = mkdtempSync(path.join(tmpdir(), 'kepcup-connect-rt-empty-'));
      try {
        const anon = new ConnectAccount({
          statePath: () => path.join(tempDir, 'state.json'),
          readFile: async () => null,
          writeFile: writeConnectAccountState,
          removeFile: removeConnectAccountState,
          safeStorage: storage,
          fetch,
          deviceInfo: () => DEVICE,
          env: DEFAULT_ENV,
        });
        expect(await anon.mainProcessRealtimeToken()).toBeNull();
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('logout', () => {
    it('带 refreshToken 调服务端登出，并清除本地会话与落盘文件', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);
      expect(existsSync(statePath)).toBe(true);

      const { fetch, calls } = createFetch(() => new Response(null, { status: 204 }));
      const account = makeAccount({ fetch, safeStorage: storage });
      expect(await account.logout()).toEqual({ ok: true });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('https://connect.yihu.team/api/v1/auth/logout');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.body).toEqual({ refreshToken: REFRESH_1 });
      expect(calls[0]?.headers.authorization).toBe(`Bearer ${ACCESS_1}`);
      expect(existsSync(statePath)).toBe(false);
      expect(collectTokenLeaks(logs, [ACCESS_1, REFRESH_1])).toEqual([]);

      const status = await account.status();
      expect(status).toEqual({ authenticated: false, user: null });
      expect(calls).toHaveLength(1);
    });

    it('服务端登出失败（HTTP 500 或网络错误）仍清本地会话并返回成功', async () => {
      for (const mode of ['http', 'network'] as const) {
        const storage = createSafeStorage();
        const seed = createFetch((call) => {
          if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
          if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
          return new Response(null, { status: 404 });
        });
        await seedSession(seed.fetch, storage);
        logs = [];
        const failingFetch = (async () => {
          if (mode === 'network') throw new TypeError('fetch failed');
          return new Response(null, { status: 500 });
        }) as typeof fetch;
        const account = makeAccount({ fetch: failingFetch, safeStorage: storage });
        expect(await account.logout()).toEqual({ ok: true });
        expect(existsSync(statePath)).toBe(false);
        expect(collectTokenLeaks(logs, [ACCESS_1, REFRESH_1])).toEqual([]);
      }
    });
  });

  describe('审查修复：refresh 单飞 / 可重试保留会话 / 冷启动单飞', () => {
    it('并发 401 只提交一次 refresh token（避免服务端重放检测吊销整个会话家族）', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);

      let refreshCalls = 0;
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/me')) {
          return call.headers.authorization === `Bearer ${ACCESS_2}`
            ? jsonResponse(meResponse())
            : errorResponse(401, 'UNAUTHORIZED', 'expired');
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          refreshCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return jsonResponse(tokenPair({ accessToken: ACCESS_2, refreshToken: REFRESH_2 }));
        }
        if (call.url.endsWith('/api/v1/realtime/token')) {
          return call.headers.authorization === `Bearer ${ACCESS_2}`
            ? jsonResponse({
                token: 'rt-new',
                wsUrl: 'ws://localhost:8000/connection/websocket',
                expiresAt: '2026-12-29T01:00:00.000Z',
                channels: ['user:user-1'],
              })
            : errorResponse(401, 'UNAUTHORIZED', 'expired');
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const [status, realtime, refreshed] = await Promise.all([
        account.status(),
        account.mainProcessRealtimeToken(),
        account.mainProcessRefreshAccessToken(),
      ]);
      expect(status.authenticated).toBe(true);
      expect(realtime?.token).toBe('rt-new');
      expect(refreshed).toBe(true);
      expect(refreshCalls).toBe(1);
    });

    it('refresh 返回 429 / 5xx 时保留本地会话与落盘文件（不清登），下次重试成功', async () => {
      for (const [httpStatus, errorCode] of [
        [408, 'REQUEST_TIMEOUT'],
        [425, 'TOO_EARLY'],
        [500, 'INTERNAL'],
        [503, 'SERVICE_UNAVAILABLE'],
        [429, 'RATE_LIMITED'],
      ] as const) {
        const storage = createSafeStorage();
        const seed = createFetch((call) => {
          if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
          if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
          return new Response(null, { status: 404 });
        });
        await seedSession(seed.fetch, storage);
        let failRefresh = true;
        const { fetch } = createFetch((call) => {
          if (call.url.endsWith('/api/v1/me')) {
            return !failRefresh && call.headers.authorization === `Bearer ${ACCESS_2}`
              ? jsonResponse(meResponse())
              : errorResponse(401, 'UNAUTHORIZED', 'expired');
          }
          if (call.url.endsWith('/api/v1/auth/refresh')) {
            if (failRefresh) {
              return errorResponse(
                httpStatus,
                errorCode,
                'temporarily unavailable',
                httpStatus === 429 ? { headers: { 'retry-after': '5' } } : {},
              );
            }
            return jsonResponse(tokenPair({ accessToken: ACCESS_2, refreshToken: REFRESH_2 }));
          }
          return new Response(null, { status: 404 });
        });
        const account = makeAccount({ fetch, safeStorage: storage });
        const error = await account.status().catch((e: unknown) => e);
        expect(parseErrorPayload(error).code).toBe(errorCode);
        expect(existsSync(statePath)).toBe(true);
        failRefresh = false;
        expect((await account.status()).authenticated).toBe(true);
      }
    });

    it('并发 refresh 的 staleAccessToken 复用分支：已换代的 access token 不再重复提交 refresh', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);

      let refreshCalls = 0;
      const realtimeStarted = deferred<void>();
      const releaseRealtime401 = deferred<void>();
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/me')) {
          return call.headers.authorization === `Bearer ${ACCESS_2}`
            ? jsonResponse(meResponse())
            : errorResponse(401, 'UNAUTHORIZED', 'expired');
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          refreshCalls += 1;
          return jsonResponse(tokenPair({ accessToken: ACCESS_2, refreshToken: REFRESH_2 }));
        }
        if (call.url.endsWith('/api/v1/realtime/token')) {
          if (call.headers.authorization === `Bearer ${ACCESS_1}`) {
            realtimeStarted.resolve();
            await releaseRealtime401.promise;
            return errorResponse(401, 'UNAUTHORIZED', 'expired');
          }
          return jsonResponse({
            token: 'rt-new',
            wsUrl: 'ws://localhost:8000/connection/websocket',
            expiresAt: '2026-12-29T01:00:00.000Z',
            channels: ['user:user-1'],
          });
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      // realtime 先拿旧 ACCESS_1 发请求并挂起 401；status 先完成 refresh 换代到 ACCESS_2，
      // 再释放 realtime 的 401：它持有 stale access token，不得再发一次 refresh。
      const realtimePromise = account.mainProcessRealtimeToken();
      await realtimeStarted.promise;
      expect((await account.status()).authenticated).toBe(true);
      releaseRealtime401.resolve();
      const realtime = await realtimePromise;
      expect(realtime?.token).toBe('rt-new');
      expect(refreshCalls).toBe(1);
    });

    it('refresh 在途时登录新账号：旧 refresh 结果被丢弃，不覆盖新会话', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);

      const refreshStarted = deferred<void>();
      const refreshGate = deferred<Response>();
      const newUserMe = meResponse({
        user: {
          id: 'user-new',
          displayName: 'NewUser',
          avatarUrl: null,
          bio: null,
          status: 'active',
          locale: 'zh-CN',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      });
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/me')) {
          if (call.headers.authorization === `Bearer ${ACCESS_1}`)
            return errorResponse(401, 'UNAUTHORIZED', 'expired');
          if (call.headers.authorization === `Bearer access-token-three-secret`)
            return jsonResponse(newUserMe);
          return errorResponse(401, 'UNAUTHORIZED', 'expired');
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          refreshStarted.resolve();
          return refreshGate.promise;
        }
        if (call.url.endsWith('/api/v1/auth/sms/verify')) {
          return jsonResponse(
            tokenPair({
              accessToken: 'access-token-three-secret',
              refreshToken: 'refresh-token-three-secret',
              user: {
                ...(tokenPair().user as Record<string, unknown>),
                id: 'user-new',
                displayName: 'NewUser',
              },
            }),
          );
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const statusPromise = account.status();
      await refreshStarted.promise;
      const login = await account.login({ phone: '+8613800000000', code: '123456' });
      expect(login.user.userId).toBe('user-new');
      // 旧 refresh 在登录完成后才返回：不得覆盖新会话。
      refreshGate.resolve(
        jsonResponse(tokenPair({ accessToken: ACCESS_2, refreshToken: REFRESH_2 })),
      );
      const status = await statusPromise;
      expect(status.authenticated).toBe(true);
      if (status.authenticated) expect(status.user.userId).toBe('user-new');
      expect(await account.mainProcessAccessToken()).toBe('access-token-three-secret');
      const rawFile = readFileSync(statePath, 'utf8');
      const parsed = JSON.parse(rawFile) as { accessTokenVault: string };
      expect(storage.decryptString(Buffer.from(parsed.accessTokenVault, 'base64'))).toBe(
        'access-token-three-secret',
      );
    });

    it('refresh 在途时登出：旧 refresh 结果被丢弃，不会复活会话', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);

      const refreshStarted = deferred<void>();
      const refreshGate = deferred<Response>();
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/me')) {
          return errorResponse(401, 'UNAUTHORIZED', 'expired');
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          refreshStarted.resolve();
          return refreshGate.promise;
        }
        if (call.url.endsWith('/api/v1/auth/logout')) {
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const statusPromise = account.status();
      await refreshStarted.promise;
      await account.logout();
      expect(existsSync(statePath)).toBe(false);
      refreshGate.resolve(
        jsonResponse(tokenPair({ accessToken: ACCESS_2, refreshToken: REFRESH_2 })),
      );
      expect(await statusPromise).toEqual({ authenticated: false, user: null });
      expect(existsSync(statePath)).toBe(false);
      expect(await account.mainProcessAccessToken()).toBeNull();
    });

    it('refresh 在途时登录新账号且旧 refresh 返回 401：不清掉新会话', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);

      const refreshStarted = deferred<void>();
      const refreshGate = deferred<Response>();
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/me')) {
          if (call.headers.authorization === `Bearer ${ACCESS_1}`)
            return errorResponse(401, 'UNAUTHORIZED', 'expired');
          if (call.headers.authorization === `Bearer access-token-three-secret`)
            return jsonResponse(
              meResponse({
                user: {
                  id: 'user-new',
                  displayName: 'NewUser',
                  avatarUrl: null,
                  bio: null,
                  status: 'active',
                  locale: 'zh-CN',
                  createdAt: '2026-01-01T00:00:00Z',
                  updatedAt: '2026-01-01T00:00:00Z',
                },
              }),
            );
          return errorResponse(401, 'UNAUTHORIZED', 'expired');
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          refreshStarted.resolve();
          return refreshGate.promise;
        }
        if (call.url.endsWith('/api/v1/auth/sms/verify')) {
          return jsonResponse(
            tokenPair({
              accessToken: 'access-token-three-secret',
              refreshToken: 'refresh-token-three-secret',
              user: {
                ...(tokenPair().user as Record<string, unknown>),
                id: 'user-new',
                displayName: 'NewUser',
              },
            }),
          );
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const statusPromise = account.status();
      await refreshStarted.promise;
      await account.login({ phone: '+8613800000000', code: '123456' });
      refreshGate.resolve(errorResponse(401, 'UNAUTHORIZED', 'refresh invalid'));
      const status = await statusPromise;
      expect(status.authenticated).toBe(true);
      if (status.authenticated) expect(status.user.userId).toBe('user-new');
      expect(await account.mainProcessAccessToken()).toBe('access-token-three-secret');
    });

    it('冷启动并发调用共用一次读盘（不因竞态误报未登录）', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);
      let reads = 0;
      const { fetch } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      const account = new ConnectAccount({
        statePath: () => statePath,
        readFile: async (target) => {
          reads += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
          return readFile(target, 'utf8');
        },
        writeFile: writeConnectAccountState,
        removeFile: removeConnectAccountState,
        safeStorage: storage,
        fetch,
        deviceInfo: () => defaultDevice,
        env: DEFAULT_ENV,
      });
      const [token, userId, status] = await Promise.all([
        account.mainProcessAccessToken(),
        account.mainProcessCurrentUserId(),
        account.status(),
      ]);
      expect(token).toBe(ACCESS_1);
      expect(userId).toBe('user-1');
      expect(status.authenticated).toBe(true);
      expect(reads).toBe(1);
    });
  });

  describe('Round 3 审查修复：会话切换竞态 / 删除守卫 / realtime 令牌 / 旧会话回填', () => {
    const ACCESS_B = 'access-token-b-secret';
    const REFRESH_B = 'refresh-token-b-secret';
    const USER_B_ME = meResponse({
      user: {
        id: 'user-b',
        displayName: 'BUser',
        avatarUrl: null,
        bio: null,
        status: 'active',
        locale: 'zh-CN',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    });

    async function seedAccountA(storage: FakeSafeStorage, fetchFn?: typeof fetch): Promise<void> {
      if (fetchFn !== undefined) {
        await seedSession(fetchFn, storage);
        return;
      }
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);
    }

    function loginBResponse(): Response {
      return jsonResponse(
        tokenPair({
          accessToken: ACCESS_B,
          refreshToken: REFRESH_B,
          user: {
            ...(tokenPair().user as Record<string, unknown>),
            id: 'user-b',
            displayName: 'BUser',
          },
        }),
      );
    }

    it('P2-1 /me 成功响应在途时 login(B)：丢弃旧账号结果，不污染新会话 userId', async () => {
      const storage = createSafeStorage();
      await seedAccountA(storage);

      const meAStarted = deferred<void>();
      const meAGate = deferred<Response>();
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/me')) {
          if (call.headers.authorization === `Bearer ${ACCESS_1}`) {
            meAStarted.resolve();
            return meAGate.promise;
          }
          if (call.headers.authorization === `Bearer ${ACCESS_B}`) return jsonResponse(USER_B_ME);
          return errorResponse(401, 'UNAUTHORIZED', 'unexpected token');
        }
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return loginBResponse();
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const statusPromise = account.status();
      await meAStarted.promise;
      const login = await account.login({ phone: '+8613800000000', code: '123456' });
      expect(login.user.userId).toBe('user-b');
      // 释放旧账号 A 的 /me 成功响应：必须按当前会话 B 重新求值，而不是写回 A 的 userId。
      meAGate.resolve(jsonResponse(meResponse()));
      const status = await statusPromise;
      expect(status.authenticated).toBe(true);
      if (status.authenticated) expect(status.user.userId).toBe('user-b');
      expect(await account.mainProcessCurrentUserId()).toBe('user-b');
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as { userId?: string };
      expect(parsed.userId).toBe('user-b');
      expect(await account.mainProcessAccessToken()).toBe(ACCESS_B);
    });

    it('P2-1 /me 成功响应在途时 logout：登出后不返回 authenticated', async () => {
      const storage = createSafeStorage();
      await seedAccountA(storage);

      const meStarted = deferred<void>();
      const meGate = deferred<Response>();
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/me')) {
          meStarted.resolve();
          return meGate.promise;
        }
        if (call.url.endsWith('/api/v1/auth/logout')) return new Response(null, { status: 204 });
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const statusPromise = account.status();
      await meStarted.promise;
      await account.logout();
      expect(existsSync(statePath)).toBe(false);
      meGate.resolve(jsonResponse(meResponse()));
      expect(await statusPromise).toEqual({ authenticated: false, user: null });
      expect(existsSync(statePath)).toBe(false);
      expect(await account.mainProcessCurrentUserId()).toBeNull();
    });

    it('P2-1 refresh 后 /me 成功分支在途时 login(B)：不把旧账号 userId 写入新会话', async () => {
      const storage = createSafeStorage();
      await seedAccountA(storage);

      const meAfterRefreshStarted = deferred<void>();
      const meAfterRefreshGate = deferred<Response>();
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/me')) {
          if (call.headers.authorization === `Bearer ${ACCESS_1}`) {
            return errorResponse(401, 'UNAUTHORIZED', 'expired');
          }
          if (call.headers.authorization === `Bearer ${ACCESS_2}`) {
            meAfterRefreshStarted.resolve();
            return meAfterRefreshGate.promise;
          }
          if (call.headers.authorization === `Bearer ${ACCESS_B}`) return jsonResponse(USER_B_ME);
          return errorResponse(401, 'UNAUTHORIZED', 'unexpected token');
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          return jsonResponse(tokenPair({ accessToken: ACCESS_2, refreshToken: REFRESH_2 }));
        }
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return loginBResponse();
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const statusPromise = account.status();
      await meAfterRefreshStarted.promise;
      await account.login({ phone: '+8613800000000', code: '123456' });
      meAfterRefreshGate.resolve(jsonResponse(meResponse()));
      const status = await statusPromise;
      expect(status.authenticated).toBe(true);
      if (status.authenticated) expect(status.user.userId).toBe('user-b');
      expect(await account.mainProcessCurrentUserId()).toBe('user-b');
      expect(await account.mainProcessAccessToken()).toBe(ACCESS_B);
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as { userId?: string };
      expect(parsed.userId).toBe('user-b');
    });

    it('P3-1 logout 删文件在途时完成 login(B)：B 的会话文件保留', async () => {
      const storage = createSafeStorage();
      await seedAccountA(storage);
      const removeStarted = deferred<void>();
      const removeGate = deferred<void>();
      let removeCalls = 0;
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/auth/logout')) return new Response(null, { status: 204 });
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return loginBResponse();
        if (
          call.url.endsWith('/api/v1/me') &&
          call.headers.authorization === `Bearer ${ACCESS_B}`
        ) {
          return jsonResponse(USER_B_ME);
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({
        fetch,
        safeStorage: storage,
        removeFile: async (target) => {
          removeCalls += 1;
          removeStarted.resolve();
          await removeGate.promise;
          await removeConnectAccountState(target);
        },
      });
      const logoutPromise = account.logout();
      await removeStarted.promise;
      const loginPromise = account.login({ phone: '+8613800000000', code: '123456' });
      // 等登录完成会话替换（其写盘排在被阻塞的删除之后）。
      await waitFor(async () => (await account.mainProcessAccessToken()) === ACCESS_B);
      removeGate.resolve();
      await Promise.all([logoutPromise, loginPromise]);
      expect(removeCalls).toBe(1);
      expect(existsSync(statePath)).toBe(true);
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as {
        userId?: string;
        accessTokenVault: string;
      };
      expect(parsed.userId).toBe('user-b');
      expect(storage.decryptString(Buffer.from(parsed.accessTokenVault, 'base64'))).toBe(ACCESS_B);
      expect(await account.mainProcessCurrentUserId()).toBe('user-b');
    });

    it('P3-1 刷新失效清会话删文件在途时完成 login(B)：按新会话返回状态且 B 文件保留', async () => {
      const storage = createSafeStorage();
      await seedAccountA(storage);
      const removeStarted = deferred<void>();
      const removeGate = deferred<void>();
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/me')) {
          if (call.headers.authorization === `Bearer ${ACCESS_1}`) {
            return errorResponse(401, 'UNAUTHORIZED', 'expired');
          }
          if (call.headers.authorization === `Bearer ${ACCESS_B}`) return jsonResponse(USER_B_ME);
          return errorResponse(401, 'UNAUTHORIZED', 'unexpected token');
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          return errorResponse(401, 'UNAUTHORIZED', 'refresh invalid');
        }
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return loginBResponse();
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({
        fetch,
        safeStorage: storage,
        removeFile: async (target) => {
          removeStarted.resolve();
          await removeGate.promise;
          await removeConnectAccountState(target);
        },
      });
      const statusPromise = account.status();
      await removeStarted.promise;
      const loginPromise = account.login({ phone: '+8613800000000', code: '123456' });
      await waitFor(async () => (await account.mainProcessAccessToken()) === ACCESS_B);
      removeGate.resolve();
      await loginPromise;
      const status = await statusPromise;
      expect(status.authenticated).toBe(true);
      if (status.authenticated) expect(status.user.userId).toBe('user-b');
      expect(existsSync(statePath)).toBe(true);
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as { userId?: string };
      expect(parsed.userId).toBe('user-b');
    });

    it('P3-2 realtime 令牌在途时 login(B)：不返回旧账号令牌，按新会话重取', async () => {
      const storage = createSafeStorage();
      await seedAccountA(storage);
      const rtStarted = deferred<void>();
      const rtGate = deferred<Response>();
      const realtimeTokens: string[] = [];
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/realtime/token')) {
          realtimeTokens.push(call.headers.authorization ?? '');
          if (call.headers.authorization === `Bearer ${ACCESS_1}`) {
            rtStarted.resolve();
            return rtGate.promise;
          }
          if (call.headers.authorization === `Bearer ${ACCESS_B}`) {
            return jsonResponse({
              token: 'rt-b',
              wsUrl: 'ws://localhost:8000/connection/websocket',
              expiresAt: '2026-12-29T01:00:00.000Z',
              channels: ['user:user-b'],
            });
          }
          return errorResponse(401, 'UNAUTHORIZED', 'unexpected token');
        }
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return loginBResponse();
        if (
          call.url.endsWith('/api/v1/me') &&
          call.headers.authorization === `Bearer ${ACCESS_B}`
        ) {
          return jsonResponse(USER_B_ME);
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const rtPromise = account.mainProcessRealtimeToken();
      await rtStarted.promise;
      await account.login({ phone: '+8613800000000', code: '123456' });
      rtGate.resolve(
        jsonResponse({
          token: 'rt-old',
          wsUrl: 'ws://localhost:8000/connection/websocket',
          expiresAt: '2026-12-29T01:00:00.000Z',
          channels: ['user:user-1'],
        }),
      );
      const rt = await rtPromise;
      expect(rt?.token).toBe('rt-b');
      expect(realtimeTokens).toEqual([`Bearer ${ACCESS_1}`, `Bearer ${ACCESS_B}`]);
    });

    it('P3-2 realtime 令牌在途时 logout：返回 null 不泄漏旧账号令牌', async () => {
      const storage = createSafeStorage();
      await seedAccountA(storage);
      const rtStarted = deferred<void>();
      const rtGate = deferred<Response>();
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/realtime/token')) {
          rtStarted.resolve();
          return rtGate.promise;
        }
        if (call.url.endsWith('/api/v1/auth/logout')) return new Response(null, { status: 204 });
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const rtPromise = account.mainProcessRealtimeToken();
      await rtStarted.promise;
      await account.logout();
      rtGate.resolve(
        jsonResponse({
          token: 'rt-old',
          wsUrl: 'ws://localhost:8000/connection/websocket',
          expiresAt: '2026-12-29T01:00:00.000Z',
          channels: ['user:user-1'],
        }),
      );
      expect(await rtPromise).toBeNull();
      expect(existsSync(statePath)).toBe(false);
    });

    it('P3-3 旧会话文件缺 userId：从 access token 的 sub 离线回填并持久化', async () => {
      const storage = createSafeStorage();
      const sub = '22222222-2222-4222-8222-222222222222';
      const legacyJwt = jwtWithSub(sub);
      await writeConnectAccountState(
        statePath,
        JSON.stringify({
          version: 1,
          accessTokenVault: storage.encryptString(legacyJwt).toString('base64'),
          refreshTokenVault: storage.encryptString('refresh-legacy-secret').toString('base64'),
        }),
      );
      const offlineFetch = (async () => {
        throw new TypeError('offline');
      }) as typeof fetch;
      const account = makeAccount({ fetch: offlineFetch, safeStorage: storage });
      expect(await account.mainProcessCurrentUserId()).toBe(sub);
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as { userId?: string };
      expect(parsed.userId).toBe(sub);
      expect(collectTokenLeaks(parsed, [legacyJwt, 'refresh-legacy-secret'])).toEqual([]);

      // 非 JWT / 无 sub 的旧会话文件：fail-closed（保持 null，不猜测账号）。
      await writeConnectAccountState(
        statePath,
        JSON.stringify({
          version: 1,
          accessTokenVault: storage.encryptString(ACCESS_1).toString('base64'),
          refreshTokenVault: storage.encryptString(REFRESH_1).toString('base64'),
        }),
      );
      const account2 = makeAccount({ fetch: offlineFetch, safeStorage: storage });
      expect(await account2.mainProcessCurrentUserId()).toBeNull();
    });

    it('Round 4 P3-4 旧会话回填：JWT 但 sub 非 UUID / payload 损坏时 fail-closed（保持 null）', async () => {
      const storage = createSafeStorage();
      const offlineFetch = (async () => {
        throw new TypeError('offline');
      }) as typeof fetch;
      const cases: Record<string, string> = {
        'sub 非 UUID': jwtWithSub('user-1'),
        'payload 损坏': `${jwtWithSub('22222222-2222-4222-8222-222222222222').split('.')[0]}.${Buffer.from('{not-json', 'utf8').toString('base64url')}.sig`,
      };
      for (const [name, token] of Object.entries(cases)) {
        await writeConnectAccountState(
          statePath,
          JSON.stringify({
            version: 1,
            accessTokenVault: storage.encryptString(token).toString('base64'),
            refreshTokenVault: storage.encryptString('refresh-legacy-secret').toString('base64'),
          }),
        );
        const account = makeAccount({ fetch: offlineFetch, safeStorage: storage });
        expect(await account.mainProcessCurrentUserId(), name).toBeNull();
        // 不写脏 userId、不回填持久化。
        const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as { userId?: string };
        expect(parsed.userId, name).toBeUndefined();
      }
    });

    it('Round 4 P3-1 login() /me 在途时 login(B)：不返回旧账号展示数据，按当前会话返回', async () => {
      const storage = createSafeStorage();
      const meAStarted = deferred<void>();
      const meAGate = deferred<Response>();
      let verifyCalls = 0;
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) {
          verifyCalls += 1;
          return verifyCalls === 1 ? jsonResponse(tokenPair()) : loginBResponse();
        }
        if (call.url.endsWith('/api/v1/me')) {
          if (call.headers.authorization === `Bearer ${ACCESS_1}`) {
            meAStarted.resolve();
            return meAGate.promise;
          }
          if (call.headers.authorization === `Bearer ${ACCESS_B}`) return jsonResponse(USER_B_ME);
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const loginA = account.login({ phone: '+8613800000000', code: '123456' });
      await meAStarted.promise;
      await account.login({ phone: '+8613800000000', code: '123456' });
      // 释放旧账号 A 的 /me 成功响应（user-1）：不得把 A 当成本次登录的展示结果。
      meAGate.resolve(jsonResponse(meResponse()));
      const result = await loginA;
      expect(result.user.userId).toBe('user-b');
      expect(await account.mainProcessAccessToken()).toBe(ACCESS_B);
      expect(await account.mainProcessCurrentUserId()).toBe('user-b');
    });

    it('Round 4 P3-1 login() /me 在途时 logout：拒绝且不返回旧账号数据，保持未登录', async () => {
      const storage = createSafeStorage();
      const meStarted = deferred<void>();
      const meGate = deferred<Response>();
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) {
          meStarted.resolve();
          return meGate.promise;
        }
        if (call.url.endsWith('/api/v1/auth/logout')) return new Response(null, { status: 204 });
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const loginPromise = account.login({ phone: '+8613800000000', code: '123456' });
      await meStarted.promise;
      await account.logout();
      meGate.resolve(jsonResponse(meResponse()));
      const error = await loginPromise.catch((e: unknown) => e);
      expect(parseErrorPayload(error).code).toBe('LOGIN_SESSION_CHANGED');
      expect(existsSync(statePath)).toBe(false);
      expect(await account.mainProcessAccessToken()).toBeNull();
    });

    it('Round 4 P3-2 realtime 刷新分支：二次 ensureDeviceContext 在途时 login(B) 则按新会话重取', async () => {
      const storage = createSafeStorage();
      await seedAccountA(storage);
      const sessionsCalls: string[] = [];
      const realtimeTokens: string[] = [];
      const sessionsStarted = deferred<void>();
      const sessionsGate = deferred<Response>();
      const { fetch } = createFetch(async (call) => {
        if (call.url.endsWith('/api/v1/realtime/token')) {
          realtimeTokens.push(call.headers.authorization ?? '');
          if (call.headers.authorization === `Bearer ${ACCESS_1}`) {
            return errorResponse(401, 'UNAUTHORIZED', 'expired');
          }
          if (call.headers.authorization === `Bearer ${ACCESS_B}`) {
            return jsonResponse({
              token: 'rt-b',
              wsUrl: 'ws://localhost:8000/connection/websocket',
              expiresAt: '2026-12-29T01:00:00.000Z',
              channels: ['user:user-b'],
            });
          }
          return errorResponse(401, 'UNAUTHORIZED', 'unexpected token');
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          const body = tokenPair({ accessToken: ACCESS_2, refreshToken: REFRESH_2 });
          delete body.deviceId;
          delete body.sessionId;
          return jsonResponse(body);
        }
        if (call.url.endsWith('/api/v1/me/sessions')) {
          sessionsCalls.push(call.headers.authorization ?? '');
          if (call.headers.authorization === `Bearer ${ACCESS_2}`) {
            sessionsStarted.resolve();
            return sessionsGate.promise;
          }
          if (call.headers.authorization === `Bearer ${ACCESS_B}`) {
            return jsonResponse({
              sessions: [{ id: 'session-b', deviceId: 'device-b', current: true }],
            });
          }
          return errorResponse(401, 'UNAUTHORIZED', 'unexpected token');
        }
        if (call.url.endsWith('/api/v1/auth/sms/verify')) {
          // B 登录响应同样缺 deviceId / sessionId：必须在切号后为新会话重跑设备上下文补全。
          const body = tokenPair({
            accessToken: ACCESS_B,
            refreshToken: REFRESH_B,
            user: {
              ...(tokenPair().user as Record<string, unknown>),
              id: 'user-b',
              displayName: 'BUser',
            },
          });
          delete body.deviceId;
          delete body.sessionId;
          return jsonResponse(body);
        }
        if (
          call.url.endsWith('/api/v1/me') &&
          call.headers.authorization === `Bearer ${ACCESS_B}`
        ) {
          return jsonResponse(USER_B_ME);
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const rtPromise = account.mainProcessRealtimeToken();
      await sessionsStarted.promise;
      await account.login({ phone: '+8613800000000', code: '123456' });
      sessionsGate.resolve(jsonResponse({ sessions: [] }));
      const rt = await rtPromise;
      expect(rt?.token).toBe('rt-b');
      // 切号后丢弃旧刷新会话的设备补全结果，下一轮先为 B 补全设备上下文再签发令牌。
      expect(sessionsCalls).toEqual([`Bearer ${ACCESS_2}`, `Bearer ${ACCESS_B}`]);
      expect(realtimeTokens).toEqual([`Bearer ${ACCESS_1}`, `Bearer ${ACCESS_B}`]);
    });
  });

  describe('个人资料编辑与头像上传', () => {
    it('getProfile 未登录返回 null；登录后返回含 bio / avatarUrl 的资料', async () => {
      const { fetch, calls } = createFetch(() => new Response(null, { status: 500 }));
      const account = makeAccount({ fetch });
      expect(await account.getProfile()).toBeNull();
      expect(calls).toHaveLength(0);

      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) {
          return jsonResponse(
            meResponse({
              user: {
                ...(meResponse().user as Record<string, unknown>),
                bio: 'hello bio',
                avatarUrl: 'https://connect.yihu.team/api/v1/avatars/user-1?v=1',
              },
            }),
          );
        }
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);
      const { fetch: meFetch } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/me')) {
          return jsonResponse(
            meResponse({
              user: {
                ...(meResponse().user as Record<string, unknown>),
                bio: 'hello bio',
                avatarUrl: 'https://connect.yihu.team/api/v1/avatars/user-1?v=1',
              },
            }),
          );
        }
        return new Response(null, { status: 404 });
      });
      const account2 = makeAccount({ fetch: meFetch, safeStorage: storage });
      expect(await account2.getProfile()).toEqual({
        userId: 'user-1',
        displayName: 'Connector',
        avatarUrl: 'https://connect.yihu.team/api/v1/avatars/user-1?v=1',
        bio: 'hello bio',
        phoneMasked: '+86 138****0000',
      });
    });

    it('updateProfile 发送 PATCH /me（trim、空 bio 清空），校验长度与空字段', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);

      const { fetch, calls } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/me') && call.method === 'PATCH') {
          const body = call.body as Record<string, unknown>;
          return jsonResponse(
            meResponse({
              user: {
                ...(meResponse().user as Record<string, unknown>),
                displayName: typeof body.displayName === 'string' ? body.displayName : 'Connector',
                bio: typeof body.bio === 'string' && body.bio !== '' ? body.bio : null,
              },
            }),
          );
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const updated = await account.updateProfile({
        displayName: '  新昵称  ',
        bio: '  新简介  ',
      });
      expect(updated.displayName).toBe('新昵称');
      expect(updated.bio).toBe('新简介');
      expect(calls[0]?.url).toBe('https://connect.yihu.team/api/v1/me');
      expect(calls[0]?.method).toBe('PATCH');
      expect(calls[0]?.headers.authorization).toBe(`Bearer ${ACCESS_1}`);
      expect(calls[0]?.body).toEqual({ displayName: '新昵称', bio: '新简介' });

      const cleared = await account.updateProfile({ bio: '' });
      expect(cleared.bio).toBeNull();
      expect(calls[1]?.body).toEqual({ bio: '' });

      for (const bad of [
        { displayName: '   ' },
        { displayName: 'a'.repeat(61) },
        { bio: 'b'.repeat(501) },
        {},
        { displayName: 123 },
      ]) {
        const error = await account.updateProfile(bad).catch((e: unknown) => e);
        expect(parseErrorPayload(error).code).toBe('INVALID_INPUT');
      }
      expect(calls).toHaveLength(2);
    });

    it('updateProfile 401 时刷新令牌重试；刷新失效清会话并抛 UNAUTHORIZED', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);

      const { fetch, calls } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/me') && call.method === 'PATCH') {
          if (call.headers.authorization === `Bearer ${ACCESS_2}`) {
            return jsonResponse(
              meResponse({
                user: {
                  ...(meResponse().user as Record<string, unknown>),
                  displayName: 'Retried',
                },
              }),
            );
          }
          return errorResponse(401, 'UNAUTHORIZED', 'expired');
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          return jsonResponse(tokenPair({ accessToken: ACCESS_2, refreshToken: REFRESH_2 }));
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const updated = await account.updateProfile({ displayName: 'Retried' });
      expect(updated.displayName).toBe('Retried');
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        'PATCH https://connect.yihu.team/api/v1/me',
        'POST https://connect.yihu.team/api/v1/auth/refresh',
        'PATCH https://connect.yihu.team/api/v1/me',
      ]);
      expect(calls[2]?.headers.authorization).toBe(`Bearer ${ACCESS_2}`);

      // 刷新也失效：清理本地会话并抛 UNAUTHORIZED。
      const { fetch: deadFetch } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/me') && call.method === 'PATCH') {
          return errorResponse(401, 'UNAUTHORIZED', 'expired');
        }
        if (call.url.endsWith('/api/v1/auth/refresh')) {
          return errorResponse(401, 'UNAUTHORIZED', 'refresh invalid');
        }
        return new Response(null, { status: 404 });
      });
      const dead = makeAccount({ fetch: deadFetch, safeStorage: storage });
      const error = await dead.updateProfile({ displayName: 'Nope' }).catch((e: unknown) => e);
      expect(parseErrorPayload(error).code).toBe('UNAUTHORIZED');
      expect(existsSync(statePath)).toBe(false);
    });

    it('uploadAvatar 以 multipart 上传图片并返回新头像 URL；校验类型与大小', async () => {
      const storage = createSafeStorage();
      const seed = createFetch((call) => {
        if (call.url.endsWith('/api/v1/auth/sms/verify')) return jsonResponse(tokenPair());
        if (call.url.endsWith('/api/v1/me')) return jsonResponse(meResponse());
        return new Response(null, { status: 404 });
      });
      await seedSession(seed.fetch, storage);

      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const newAvatarUrl = 'https://connect.yihu.team/api/v1/avatars/user-1?v=1767000000000';
      const { fetch, calls } = createFetch((call) => {
        if (call.url.endsWith('/api/v1/me/avatar')) {
          return jsonResponse(
            meResponse({
              user: {
                ...(meResponse().user as Record<string, unknown>),
                avatarUrl: newAvatarUrl,
              },
            }),
          );
        }
        return new Response(null, { status: 404 });
      });
      const account = makeAccount({ fetch, safeStorage: storage });
      const updated = await account.uploadAvatar({
        mime: 'image/png',
        bytesBase64: Buffer.from(pngBytes).toString('base64'),
      });
      expect(updated.avatarUrl).toBe(newAvatarUrl);
      expect(calls[0]?.url).toBe('https://connect.yihu.team/api/v1/me/avatar');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers.authorization).toBe(`Bearer ${ACCESS_1}`);
      expect(calls[0]?.headers.accept).toBe('application/json');
      const form = calls[0]?.body as FormData;
      expect(form).toBeInstanceOf(FormData);
      const file = form.get('file');
      expect(file).toBeInstanceOf(Blob);
      expect((file as File).type).toBe('image/png');
      expect((file as File).name).toBe('avatar.png');
      expect(new Uint8Array(await (file as Blob).arrayBuffer())).toEqual(pngBytes);

      const noCalls = createFetch(() => new Response(null, { status: 500 }));
      const checkAccount = makeAccount({ fetch: noCalls.fetch, safeStorage: storage });
      for (const [bad, expectedCode] of [
        [{ mime: 'image/gif', bytesBase64: 'AAAA' }, 'INVALID_INPUT'],
        [{ mime: 'image/png', bytesBase64: '' }, 'INVALID_INPUT'],
        [{ mime: 'image/png', bytesBase64: 'x'.repeat(5 * 1024 * 1024) }, 'AVATAR_TOO_LARGE'],
      ] as const) {
        const error = await checkAccount.uploadAvatar(bad).catch((e: unknown) => e);
        expect(parseErrorPayload(error).code).toBe(expectedCode);
      }
      const tooLarge = await checkAccount
        .uploadAvatar({
          mime: 'image/png',
          bytesBase64: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64'),
        })
        .catch((e: unknown) => e);
      expect(parseErrorPayload(tooLarge).code).toBe('AVATAR_TOO_LARGE');
      expect(noCalls.calls).toHaveLength(0);
    });
  });
});
