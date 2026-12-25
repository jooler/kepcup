import { describe, expect, it } from 'vitest';
import {
  RELAY_PROTOCOL_VERSION,
  RELAY_PUSH_DEFAULT_BODY,
  RELAY_PUSH_DEFAULT_TITLE,
  relayEnvelopeSchema,
  relayFrameTypeSchema,
  relayPushPayloadSchema,
  relayPushRequestSchema,
  relayPushResultSchema,
} from '../../src/index.js';

/** 中继推送（APNs，官方中转）协议契约：请求 / 结果 / envelope 明文 data。 */

const SID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const DID = 'dev-ABCDEFGHIJKLMNOPQRSTUV';
const TOKEN = 'a'.repeat(64);

const request = () => ({
  requestId: 'push_req_0001',
  token: TOKEN,
  platform: 'ios' as const,
  environment: 'production' as const,
  payload: {
    title: 'KepCup',
    body: RELAY_PUSH_DEFAULT_BODY,
    collapseId: 'approval-1',
    threadId: 'kepcup.approval',
    pushType: 'alert' as const,
  },
});

describe('relay push request contract', () => {
  it('帧类型目录包含 push.request / push.result', () => {
    expect(relayFrameTypeSchema.options).toEqual(
      expect.arrayContaining(['push.request', 'push.result']),
    );
  });

  it('合法请求（含可选 payload）通过校验；payload 可省略', () => {
    const parsed = relayPushRequestSchema.parse(request());
    expect(parsed.environment).toBe('production');
    expect(parsed.payload?.collapseId).toBe('approval-1');
    const { payload: _payload, ...minimal } = request();
    expect(relayPushRequestSchema.parse(minimal).payload).toBeUndefined();
    expect(RELAY_PUSH_DEFAULT_TITLE).toBe('KepCup');
    expect(RELAY_PUSH_DEFAULT_BODY).toBe('有新的授权请求');
  });

  it('非法字段被拒：requestId / token / platform / environment / payload', () => {
    const bad: Array<Record<string, unknown>> = [
      { ...request(), requestId: 'short' },
      { ...request(), requestId: 'bad id with spaces' },
      { ...request(), token: 'zzzz'.repeat(16) },
      { ...request(), token: 'abc' },
      { ...request(), platform: 'android' },
      { ...request(), environment: 'staging' },
      { ...request(), payload: { title: '' } },
      { ...request(), payload: { body: 'x'.repeat(501) } },
      { ...request(), payload: { collapseId: 'bad id' } },
      { ...request(), payload: { threadId: 'x'.repeat(65) } },
      { ...request(), payload: { pushType: 'voip' } },
    ];
    for (const value of bad) {
      expect(relayPushRequestSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
    expect(relayPushPayloadSchema.safeParse({ title: 't', unknownField: 1 }).success).toBe(true);
    // zod v4 max 按 Unicode 码点计数：120 个 emoji（UTF-16 长度 240）合法，121 个非法。
    expect(relayPushPayloadSchema.safeParse({ title: '😀'.repeat(120) }).success).toBe(true);
    expect(relayPushPayloadSchema.safeParse({ title: '😀'.repeat(121) }).success).toBe(false);
    expect(relayPushPayloadSchema.safeParse({ body: '😀'.repeat(500) }).success).toBe(true);
  });

  it('sandbox 环境与 32–256 位 hex token 合法', () => {
    expect(
      relayPushRequestSchema.parse({
        ...request(),
        environment: 'sandbox',
        token: 'AB'.repeat(16),
      }).environment,
    ).toBe('sandbox');
  });
});

describe('relay push result contract', () => {
  it('成功 / 410 失效 / 降级 / 限流结果均可解析', () => {
    const samples = [
      { requestId: 'push_req_0001', status: 'sent', httpStatus: 200 },
      {
        requestId: 'push_req_0001',
        status: 'unregistered',
        httpStatus: 410,
        reason: 'Unregistered',
        retryable: false,
      },
      { requestId: 'push_req_0001', status: 'failed', reason: 'network_error', retryable: true },
      { requestId: 'push_req_0001', status: 'disabled', reason: 'apns_not_configured' },
      { requestId: 'push_req_0001', status: 'invalid', reason: 'invalid token' },
      { requestId: 'push_req_0001', status: 'throttled', retryable: true },
    ];
    for (const sample of samples) {
      expect(relayPushResultSchema.parse(sample)).toEqual(sample);
    }
    expect(relayPushResultSchema.safeParse({ requestId: 'x', status: 'ok' }).success).toBe(false);
    expect(
      relayPushResultSchema.safeParse({ requestId: 'x', status: 'failed', httpStatus: 999 })
        .success,
    ).toBe(false);
  });

  it('push.request / push.result 可作为 envelope 明文 data 解析', () => {
    const reqEnvelope = relayEnvelopeSchema.parse({
      v: RELAY_PROTOCOL_VERSION,
      sid: SID,
      type: 'push.request',
      did: DID,
      n: 0,
      data: request(),
    });
    expect(reqEnvelope.type).toBe('push.request');
    expect(relayPushRequestSchema.parse(reqEnvelope.data).token).toBe(TOKEN);

    const resultEnvelope = relayEnvelopeSchema.parse({
      v: RELAY_PROTOCOL_VERSION,
      sid: SID,
      type: 'push.result',
      did: DID,
      n: 0,
      data: { requestId: 'push_req_0001', status: 'sent', httpStatus: 200 },
    });
    expect(relayPushResultSchema.parse(resultEnvelope.data).status).toBe('sent');
  });
});
