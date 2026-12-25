import { generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createWorkerApnsSender,
  createWorkerApnsSenderFromEnv,
  loadWorkerApnsConfig,
} from '../src/apns';
import type { RelayPushRequest } from '../src/push-protocol';

const TOKEN = 'ef'.repeat(32);
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const ENV = {
  APNS_KEY_ID: 'KEYID12345',
  APNS_TEAM_ID: 'TEAMID1234',
  APNS_BUNDLE_ID: 'app.kepcup.desktop',
  APNS_KEY_P8: Buffer.from(PEM, 'utf8').toString('base64'),
};

function request(overrides: Partial<RelayPushRequest> = {}): RelayPushRequest {
  return {
    requestId: 'push_req_0001',
    token: TOKEN,
    platform: 'ios',
    environment: 'production',
    ...overrides,
  };
}

function decodeJwt(token: string): {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
  signingInput: string;
  signature: Buffer;
} {
  const [header, claims, signature] = token.split('.');
  return {
    header: JSON.parse(Buffer.from(header as string, 'base64url').toString('utf8')),
    claims: JSON.parse(Buffer.from(claims as string, 'base64url').toString('utf8')),
    signingInput: `${header}.${claims}`,
    signature: Buffer.from(signature as string, 'base64url'),
  };
}

describe('Worker APNs 配置解析', () => {
  it('未配置 / 不完整 / 禁用时返回 error（发送器为 undefined → 降级 disabled）', () => {
    expect(loadWorkerApnsConfig({})).toMatchObject({ error: /missing APNS_KEY_ID/ });
    expect(loadWorkerApnsConfig({ ...ENV, APNS_ENABLED: '0' })).toEqual({
      error: 'APNS_ENABLED is off',
    });
    expect(loadWorkerApnsConfig({ ...ENV, APNS_KEY_P8: 'not-base64-pem' })).toEqual({
      error: 'invalid APNS_KEY_P8',
    });
    expect(createWorkerApnsSenderFromEnv({})).toBeUndefined();
  });

  it('完整配置（base64 PEM 或原始 PEM）可构建发送器', () => {
    expect(loadWorkerApnsConfig(ENV)).toMatchObject({
      config: {
        keyId: 'KEYID12345',
        teamId: 'TEAMID1234',
        bundleId: 'app.kepcup.desktop',
        keyP8: PEM.trim(),
      },
    });
    expect(loadWorkerApnsConfig({ ...ENV, APNS_KEY_P8: PEM })).toMatchObject({
      config: { keyP8: PEM.trim() },
    });
    expect(createWorkerApnsSenderFromEnv(ENV)).toBeDefined();
  });
});

describe('Worker APNs 发送器（mock fetch，WebCrypto ES256）', () => {
  it('签发可验签 JWT、选择 production/sandbox、payload 形态与默认文案正确', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response('', { status: 200 });
    }) as typeof fetch;
    let nowMs = 1_700_000_000_000;
    const sender = createWorkerApnsSender(
      { keyId: 'KEYID12345', teamId: 'TEAMID1234', keyP8: PEM, bundleId: 'app.kepcup.desktop' },
      { fetchImpl, now: () => nowMs, onError: () => {} },
    );

    expect(await sender.send(request())).toEqual({ status: 'sent', httpStatus: 200 });
    const call = calls[0];
    expect(call?.url).toBe(`https://api.push.apple.com/3/device/${TOKEN}`);
    expect(call?.init.method).toBe('POST');
    const headers = (call?.init.headers ?? {}) as Record<string, string>;
    expect(headers).toMatchObject({
      'apns-topic': 'app.kepcup.desktop',
      'apns-push-type': 'alert',
      'apns-priority': '10',
    });
    expect(JSON.parse(String(call?.init.body))).toEqual({
      aps: {
        alert: { title: 'KepCup', body: '有新的授权请求' },
        sound: 'default',
      },
    });
    const token = (headers.authorization ?? '').slice('bearer '.length);
    const decoded = decodeJwt(token);
    expect(decoded.header).toEqual({ alg: 'ES256', kid: 'KEYID12345' });
    expect(decoded.claims).toEqual({ iss: 'TEAMID1234', iat: 1_700_000_000 });
    expect(decoded.signature).toHaveLength(64);
    expect(
      cryptoVerify(
        'sha256',
        Buffer.from(decoded.signingInput, 'utf8'),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        decoded.signature,
      ),
    ).toBe(true);

    // sandbox + payload 自定义
    await sender.send(
      request({
        environment: 'sandbox',
        payload: { title: 'T', body: 'B', collapseId: 'c1', threadId: 't1' },
      }),
    );
    const second = calls[1];
    expect(second?.url).toBe(`https://api.sandbox.push.apple.com/3/device/${TOKEN}`);
    const headers2 = (second?.init.headers ?? {}) as Record<string, string>;
    expect(headers2['apns-collapse-id']).toBe('c1');
    expect(JSON.parse(String(second?.init.body))).toEqual({
      aps: { alert: { title: 'T', body: 'B' }, sound: 'default', 'thread-id': 't1' },
    });
    // JWT 缓存：同一 token 复用
    expect(headers2.authorization).toBe(headers.authorization);

    // 超过 50 分钟 → 刷新
    nowMs += 51 * 60 * 1000;
    await sender.send(request());
    const headers3 = (calls[2]?.init.headers ?? {}) as Record<string, string>;
    expect(headers3.authorization).not.toBe(headers.authorization);
    expect(decodeJwt((headers3.authorization ?? '').slice(7)).claims.iat).toBe(
      Math.floor(nowMs / 1000),
    );
  });

  it('410 → unregistered；5xx 可重试；异常 → network_error/timeout；日志不泄 token', async () => {
    const errors: string[] = [];
    const tokenTimeout = 'a'.repeat(64);
    const tokenGone = 'b'.repeat(64);
    const tokenBusy = 'c'.repeat(64);
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).includes(tokenGone)) {
        return new Response(JSON.stringify({ reason: 'Unregistered' }), { status: 410 });
      }
      if (String(url).includes(tokenBusy)) {
        return new Response(JSON.stringify({ reason: 'ServiceUnavailable' }), { status: 503 });
      }
      throw Object.assign(new Error('timeout'), { name: 'AbortError' });
    }) as typeof fetch;
    const sender = createWorkerApnsSender(
      { keyId: 'K', teamId: 'T', keyP8: PEM, bundleId: 'app.kepcup.desktop' },
      {
        fetchImpl,
        now: () => 1_700_000_000_000,
        onError: (message) => errors.push(message),
        timeoutMs: 50,
      },
    );
    expect(await sender.send(request({ token: tokenTimeout }))).toEqual({
      status: 'failed',
      reason: 'timeout',
      retryable: true,
    });
    expect(await sender.send(request({ token: tokenGone }))).toEqual({
      status: 'unregistered',
      httpStatus: 410,
      reason: 'Unregistered',
      retryable: false,
    });
    expect(await sender.send(request({ token: tokenBusy }))).toEqual({
      status: 'failed',
      httpStatus: 503,
      reason: 'ServiceUnavailable',
      retryable: true,
    });
    expect(errors.some((m) => m.includes('unregistered') && m.includes('http=410'))).toBe(true);
    expect(errors.every((m) => !m.includes(tokenGone) && !m.includes(tokenBusy))).toBe(true);
  });
});
