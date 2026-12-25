import { createServer as createHttp2Server } from 'node:http2';
import { generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APNS_HOSTS,
  RELAY_PUSH_DEFAULT_BODY,
  RELAY_PUSH_DEFAULT_TITLE,
  type RelayPushRequest,
} from '../../cloudflare/relay/src/push-protocol';
import {
  ApnsTimeoutError,
  createNodeApnsHttpPost,
  createNodeApnsSender,
  type ApnsHttpPost,
} from '../src/apns';

const TOKEN = 'ab'.repeat(32);

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const KEY_P8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const BASE_NOW_MS = 1_700_000_000_000;
const BASE_IAT_SEC = Math.floor(BASE_NOW_MS / 1000);

interface CapturedRequest {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

function request(overrides: Partial<RelayPushRequest> = {}): RelayPushRequest {
  return {
    requestId: 'push_req_0001',
    token: TOKEN,
    platform: 'ios',
    environment: 'production',
    ...overrides,
  };
}

function senderWith(
  post: ApnsHttpPost,
  extra: Partial<Parameters<typeof createNodeApnsSender>[0]> = {},
) {
  const errors: string[] = [];
  const sender = createNodeApnsSender({
    keyId: 'KEYID12345',
    teamId: 'TEAMID1234',
    keyP8: KEY_P8,
    bundleId: 'app.kepcup.desktop',
    now: () => BASE_NOW_MS,
    post,
    onError: (message) => errors.push(message),
    ...extra,
  });
  return { sender, errors };
}

function decodeJwt(token: string): {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
  signingInput: string;
  signature: Buffer;
} {
  const [header, claims, signature] = token.split('.');
  expect(header).toBeDefined();
  expect(claims).toBeDefined();
  expect(signature).toBeDefined();
  const signingInput = `${header}.${claims}`;
  return {
    header: JSON.parse(Buffer.from(header as string, 'base64url').toString('utf8')),
    claims: JSON.parse(Buffer.from(claims as string, 'base64url').toString('utf8')),
    signingInput,
    signature: Buffer.from(signature as string, 'base64url'),
  };
}

function verifyJwt(token: string): void {
  const decoded = decodeJwt(token);
  expect(
    cryptoVerify(
      'sha256',
      Buffer.from(decoded.signingInput, 'utf8'),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      decoded.signature,
    ),
  ).toBe(true);
}

describe('Node APNs 发送器：JWT / 请求形态 / 环境选择', () => {
  it('production：ES256 JWT 可验签、缓存有效；payload 默认通用文案、headers 正确', async () => {
    const captured: CapturedRequest[] = [];
    const { sender, errors } = senderWith(async (args) => {
      captured.push(args);
      return { status: 200, body: '' };
    });

    const result = await sender.send(
      request({
        payload: {
          title: '自定义标题',
          body: '自定义正文',
          collapseId: 'approval-1',
          threadId: 'kepcup.approval',
          pushType: 'alert',
        },
      }),
    );
    expect(result).toEqual({ status: 'sent', httpStatus: 200 });
    expect(errors).toEqual([]);

    const sent = captured[0] as CapturedRequest;
    expect(sent.host).toBe(APNS_HOSTS.production);
    expect(sent.host).toBe('api.push.apple.com');
    expect(sent.path).toBe(`/3/device/${TOKEN}`);
    expect(sent.timeoutMs).toBe(10_000);
    expect(sent.headers).toMatchObject({
      'apns-topic': 'app.kepcup.desktop',
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-collapse-id': 'approval-1',
      'content-type': 'application/json',
    });
    const authorization = sent.headers.authorization ?? '';
    expect(authorization.startsWith('bearer ')).toBe(true);
    const token = authorization.slice('bearer '.length);
    const decoded = decodeJwt(token);
    expect(decoded.header).toEqual({ alg: 'ES256', kid: 'KEYID12345' });
    expect(decoded.claims).toEqual({ iss: 'TEAMID1234', iat: BASE_IAT_SEC });
    expect(decoded.signature).toHaveLength(64);
    verifyJwt(token);
    expect(JSON.parse(sent.body)).toEqual({
      aps: {
        alert: { title: '自定义标题', body: '自定义正文' },
        sound: 'default',
        'thread-id': 'kepcup.approval',
      },
    });

    // 10 分钟后仍用缓存 JWT（<50 分钟刷新周期）
    await sender.send(request());
    const sent2 = captured[1] as CapturedRequest;
    expect(sent2.headers.authorization).toBe(authorization);
    // 省略 payload → 通用文案（不泄露对话 / 审批内容）
    expect(JSON.parse(sent2.body)).toEqual({
      aps: {
        alert: { title: RELAY_PUSH_DEFAULT_TITLE, body: RELAY_PUSH_DEFAULT_BODY },
        sound: 'default',
      },
    });
  });

  it('sandbox 环境选择 api.sandbox.push.apple.com；background push 形态正确', async () => {
    const captured: CapturedRequest[] = [];
    const { sender } = senderWith(async (args) => {
      captured.push(args);
      return { status: 200, body: '' };
    });
    await sender.send(request({ environment: 'sandbox', payload: { pushType: 'background' } }));
    const sent = captured[0] as CapturedRequest;
    expect(sent.host).toBe('api.sandbox.push.apple.com');
    expect(sent.headers['apns-push-type']).toBe('background');
    expect(sent.headers['apns-priority']).toBe('5');
    expect(JSON.parse(sent.body)).toEqual({ aps: { 'content-available': 1 } });
  });

  it('JWT 超过刷新周期（默认 50 分钟）重新签发', async () => {
    let nowMs = BASE_NOW_MS;
    const captured: CapturedRequest[] = [];
    const { sender } = senderWith(
      async (args) => {
        captured.push(args);
        return { status: 200, body: '' };
      },
      { now: () => nowMs },
    );
    await sender.send(request());
    nowMs += 49 * 60 * 1000;
    await sender.send(request());
    expect(captured[1]?.headers.authorization).toBe(captured[0]?.headers.authorization);

    nowMs += 2 * 60 * 1000; // 累计 51 分钟
    await sender.send(request());
    expect(captured[2]?.headers.authorization).not.toBe(captured[0]?.headers.authorization);
    const claims = decodeJwt((captured[2]?.headers.authorization ?? '').slice(7)).claims;
    expect(claims.iat).toBe(Math.floor(nowMs / 1000));
  });

  it('403 ExpiredProviderToken 自动刷新 JWT 并重试一次，成功返回 sent', async () => {
    let nowMs = BASE_NOW_MS;
    const captured: CapturedRequest[] = [];
    const { sender, errors } = senderWith(
      async (args) => {
        captured.push(args);
        if (captured.length === 1) {
          nowMs += 60 * 60 * 1000; // 模拟已过 1 小时
          return { status: 403, body: JSON.stringify({ reason: 'ExpiredProviderToken' }) };
        }
        return { status: 200, body: '' };
      },
      { now: () => nowMs },
    );
    const result = await sender.send(request());
    expect(result).toEqual({ status: 'sent', httpStatus: 200 });
    expect(captured).toHaveLength(2);
    const first = decodeJwt((captured[0]?.headers.authorization ?? '').slice(7));
    const second = decodeJwt((captured[1]?.headers.authorization ?? '').slice(7));
    expect(second.claims.iat).toBe(Number(first.claims.iat) + 3600);
    expect(errors).toEqual([]);
  });
});

describe('Node APNs 发送器：错误映射 / 410 / 超时 / 限流', () => {
  it('410 Unregistered → unregistered（token 失效）；错误日志不含 token / 通知内容', async () => {
    const { sender, errors } = senderWith(async () => ({
      status: 410,
      body: JSON.stringify({ reason: 'Unregistered', timestamp: 1_700_000_000_000 }),
    }));
    const result = await sender.send(request({ payload: { title: '敏感标题', body: '敏感正文' } }));
    expect(result).toEqual({
      status: 'unregistered',
      httpStatus: 410,
      reason: 'Unregistered',
      retryable: false,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('unregistered');
    expect(errors[0]).toContain('http=410');
    expect(errors[0]).not.toContain(TOKEN);
    expect(errors[0]).not.toContain('敏感');
  });

  it('其它 APNs 错误：4xx 不可重试、429 / 5xx 可重试', async () => {
    const cases: Array<{ status: number; body: string; reason: string; retryable: boolean }> = [
      {
        status: 400,
        body: JSON.stringify({ reason: 'BadDeviceToken' }),
        reason: 'BadDeviceToken',
        retryable: false,
      },
      {
        status: 403,
        body: JSON.stringify({ reason: 'InvalidProviderToken' }),
        reason: 'InvalidProviderToken',
        retryable: false,
      },
      {
        status: 429,
        body: JSON.stringify({ reason: 'TooManyRequests' }),
        reason: 'TooManyRequests',
        retryable: true,
      },
      { status: 503, body: '', reason: 'http_503', retryable: true },
    ];
    for (const testCase of cases) {
      const { sender, errors } = senderWith(async () => ({
        status: testCase.status,
        body: testCase.body,
      }));
      const result = await sender.send(request());
      expect(result, String(testCase.status)).toEqual({
        status: 'failed',
        httpStatus: testCase.status,
        reason: testCase.reason,
        retryable: testCase.retryable,
      });
      expect(errors).toHaveLength(1);
      expect(errors[0]).not.toContain(TOKEN);
    }
  });

  it('网络异常 / 超时 → failed retryable，日志只记原因', async () => {
    const { sender: networkSender, errors } = senderWith(async () => {
      throw new Error('connect ECONNRESET');
    });
    expect(await networkSender.send(request())).toEqual({
      status: 'failed',
      reason: 'network_error',
      retryable: true,
    });
    expect(errors[0]).toContain('network_error');

    const { sender: timeoutSender, errors: timeoutErrors } = senderWith(
      () => new Promise(() => {}),
      { timeoutMs: 20 },
    );
    expect(await timeoutSender.send(request())).toEqual({
      status: 'failed',
      reason: 'timeout',
      retryable: true,
    });
    expect(timeoutErrors[0]).toContain('timeout');
  });

  it('并发闸门：超出并发 + 队列返回 throttled，不阻塞已排队请求', async () => {
    const resolvers: Array<(value: { status: number; body: string }) => void> = [];
    let calls = 0;
    const { sender, errors } = senderWith(
      () => {
        calls += 1;
        return new Promise((resolve) => resolvers.push(resolve));
      },
      { maxConcurrent: 1, maxQueue: 1 },
    );
    const first = sender.send(request({ requestId: 'push_req_0001' }));
    const second = sender.send(request({ requestId: 'push_req_0002' }));
    const third = await sender.send(request({ requestId: 'push_req_0003' }));
    expect(third).toEqual({
      status: 'throttled',
      reason: 'push_concurrency_limit',
      retryable: true,
    });
    expect(calls).toBe(1);
    resolvers[0]?.({ status: 200, body: '' });
    expect(await first).toEqual({ status: 'sent', httpStatus: 200 });
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(2);
    resolvers[1]?.({ status: 200, body: '' });
    expect(await second).toEqual({ status: 'sent', httpStatus: 200 });
    expect(errors.some((message) => message.includes('throttled'))).toBe(true);
  });
});

describe('Node APNs 传输：node:http2（本地 h2c mock 服务器）', () => {
  const servers: Array<{ close: () => void }> = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  it('按指定路径 / headers / body 发起 HTTP/2 POST 并回传响应', async () => {
    const received: Array<{
      path?: string;
      method?: string;
      headers: Record<string, unknown>;
      body: string;
    }> = [];
    const server = createHttp2Server();
    server.on('stream', (stream, headers) => {
      let body = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        body += chunk;
      });
      stream.on('end', () => {
        received.push({
          path: String(headers[':path']),
          method: String(headers[':method']),
          headers,
          body,
        });
        const status = String(headers[':path']).endsWith('gone') ? 410 : 200;
        stream.respond({ ':status': status, 'content-type': 'application/json' });
        stream.end(status === 410 ? JSON.stringify({ reason: 'Unregistered' }) : '');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const post = createNodeApnsHttpPost({
      connectUrl: () => `http://127.0.0.1:${port}`,
    });

    const ok = await post({
      host: 'api.push.apple.com',
      path: `/3/device/${TOKEN}`,
      headers: { authorization: 'bearer x', 'apns-topic': 'app.kepcup.desktop' },
      body: '{"aps":{}}',
      timeoutMs: 1000,
    });
    expect(ok).toEqual({ status: 200, body: '' });
    expect(received[0]).toMatchObject({
      method: 'POST',
      path: `/3/device/${TOKEN}`,
      body: '{"aps":{}}',
    });
    expect(received[0]?.headers.authorization).toBe('bearer x');
    expect(received[0]?.headers['apns-topic']).toBe('app.kepcup.desktop');
    expect(received[0]?.headers['content-length']).toBe(String(Buffer.byteLength('{"aps":{}}')));

    const gone = await post({
      host: 'api.push.apple.com',
      path: '/3/device/gone',
      headers: {},
      body: '{}',
      timeoutMs: 1000,
    });
    expect(gone.status).toBe(410);
    expect(JSON.parse(gone.body)).toEqual({ reason: 'Unregistered' });
  });

  it('超时销毁连接并抛 ApnsTimeoutError', async () => {
    const server = createHttp2Server();
    server.on('stream', () => {
      // 永不响应
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const post = createNodeApnsHttpPost({
      connectUrl: () => `http://127.0.0.1:${port}`,
    });
    await expect(
      post({
        host: 'api.push.apple.com',
        path: '/3/device/timeout',
        headers: {},
        body: '{}',
        timeoutMs: 30,
      }),
    ).rejects.toBeInstanceOf(ApnsTimeoutError);
  });
});
