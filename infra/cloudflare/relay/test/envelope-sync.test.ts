/**
 * 守护 relay 侧自包含契约(src/envelope.ts)与 packages/shared 的帧协议不漂移:
 * relay 不 import @kepcup/shared(Worker 独立构建),因此两边的一致性只能靠测试钉住。
 * 根 vitest 已配 @kepcup/shared → packages/shared/src/index.ts 的 alias。
 */

import { describe, expect, it } from 'vitest';
import {
  RELAY_ANCHOR_TTL_MS,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_VIEWERS,
  RELAY_PROTOCOL_VERSION,
  RELAY_PUSH_DEFAULT_BODY,
  RELAY_PUSH_DEFAULT_TITLE,
  RELAY_PUSH_REQUEST_ID_PATTERN,
  RELAY_PUSH_TOKEN_PATTERN,
  RELAY_RATE_BURST,
  RELAY_RATE_SUSTAINED_PER_SEC,
  RELAY_SESSION_ID_PATTERN,
  REMOTE_DEVICE_ID_PATTERN,
  relayEnvelopeSchema,
  relayFrameTypeSchema,
  relayInfoSchema,
  relayPushRequestSchema,
  relayPushResultSchema,
} from '@kepcup/shared';
import {
  RELAY_ANCHOR_TTL_MS as RELAY_TTL,
  RELAY_MAX_FRAME_BYTES as RELAY_FRAME_LIMIT,
  RELAY_MAX_VIEWERS as RELAY_VIEWERS,
  RELAY_PROTOCOL_VERSION as RELAY_VERSION,
  RELAY_RATE_BURST as RELAY_BURST,
  RELAY_RATE_SUSTAINED_PER_SEC as RELAY_SUSTAINED,
  RELAY_SESSION_ID_PATTERN as RELAY_SID,
  RELAY_FRAME_TYPES,
  RELAY_INFO_KINDS,
  REMOTE_DEVICE_ID_PATTERN as RELAY_DID,
  buildInfoFrame,
  type RelayInfo,
  type RelayServerFrameType,
} from '../src/envelope';
import {
  RELAY_PUSH_DEFAULT_BODY as RELAY_PUSH_BODY,
  RELAY_PUSH_DEFAULT_TITLE as RELAY_PUSH_TITLE,
  RELAY_PUSH_REQUEST_ID_PATTERN as RELAY_PUSH_REQ_ID,
  RELAY_PUSH_TOKEN_PATTERN as RELAY_PUSH_TOKEN,
  buildPushResultFrame,
  parsePushRequest,
} from '../src/push-protocol';

// 与 shared 的 RELAY_SESSION_ID_PATTERN 同形的合法 ULID(buildInfoFrame 样本用)
const SID = '01JSCE8XFN2QRSTVWXYZKHJ4M9';

describe('relay 侧契约与 @kepcup/shared 一致', () => {
  it('协议常量逐项相等', () => {
    expect(RELAY_VERSION).toBe(RELAY_PROTOCOL_VERSION);
    expect(RELAY_SID.source).toBe(RELAY_SESSION_ID_PATTERN.source);
    expect(RELAY_DID.source).toBe(REMOTE_DEVICE_ID_PATTERN.source);
    expect(RELAY_FRAME_LIMIT).toBe(RELAY_MAX_FRAME_BYTES);
    expect(RELAY_VIEWERS).toBe(RELAY_MAX_VIEWERS);
    expect(RELAY_TTL).toBe(RELAY_ANCHOR_TTL_MS);
    expect(RELAY_SUSTAINED).toBe(RELAY_RATE_SUSTAINED_PER_SEC);
    expect(RELAY_BURST).toBe(RELAY_RATE_BURST);
  });

  it('帧类型目录与 relayFrameTypeSchema 一致', () => {
    expect([...RELAY_FRAME_TYPES].sort()).toEqual([...relayFrameTypeSchema.options].sort());
  });

  it('info kind 目录与 relayInfoSchema 一致', () => {
    const kinds = relayInfoSchema.options.map((member) => member.shape.kind.value);
    expect([...RELAY_INFO_KINDS].sort()).toEqual([...kinds].sort());
  });

  it('DO 自产帧能被 shared 的 relayEnvelopeSchema 解析(n 恒 0,info 明文)', () => {
    const samples: Array<[RelayServerFrameType, RelayInfo]> = [
      ['pong', { kind: 'pong', ts: 1_761_234_567_890 }],
      ['signal', { kind: 'anchor_offline' }],
      ['signal', { kind: 'anchor_online' }],
      ['signal', { kind: 'session_idle' }],
      ['signal', { kind: 'replaced' }],
      ['signal', { kind: 'viewer_left', did: 'device-aaaaaaaaaaaaaaaa' }],
      ['kick', { kind: 'ratelimit', retryAfterMs: 34 }],
      ['error', { kind: 'bad_frame', message: 'x'.repeat(300) }],
    ];
    for (const [type, info] of samples) {
      const raw = JSON.parse(buildInfoFrame(SID, type, info));
      const parsed = relayEnvelopeSchema.safeParse(raw);
      expect(parsed.success, `${type}/${info.kind}`).toBe(true);
      if (parsed.success) {
        expect(parsed.data.n).toBe(0);
        expect(parsed.data.type).toBe(type);
        expect(parsed.data.info).toEqual(info);
      }
    }
  });

  it('sid 形状样本与两端 pattern 都吻合(测试自身的 ULID 不是拼错的)', () => {
    expect(RELAY_SESSION_ID_PATTERN.test(SID)).toBe(true);
    expect(RELAY_SID.test(SID)).toBe(true);
  });

  it('中转推送常量与 shared 逐项相等', () => {
    expect(RELAY_PUSH_TITLE).toBe(RELAY_PUSH_DEFAULT_TITLE);
    expect(RELAY_PUSH_BODY).toBe(RELAY_PUSH_DEFAULT_BODY);
    expect(RELAY_PUSH_REQ_ID.source).toBe(RELAY_PUSH_REQUEST_ID_PATTERN.source);
    expect(RELAY_PUSH_TOKEN.source).toBe(RELAY_PUSH_TOKEN_PATTERN.source);
  });

  it('中转 push.request 校验与 shared zod schema 一致（合法样本等价、非法样本都拒）', () => {
    const valid = {
      requestId: 'push_req_0001',
      token: 'ab'.repeat(32),
      platform: 'ios',
      environment: 'sandbox',
      payload: {
        title: 'KepCup',
        body: '有新的授权请求',
        collapseId: 'approval-1',
        threadId: 'kepcup.approval',
        pushType: 'alert',
      },
    };
    const shared = relayPushRequestSchema.parse(valid);
    const relay = parsePushRequest(valid);
    expect(relay).toEqual({ ok: true, request: shared });

    // 未知字段按 zod strip 语义丢弃，不进入中转请求对象
    const withExtra = parsePushRequest({
      ...valid,
      extra: 'x',
      payload: { ...valid.payload, x: 1 },
    });
    expect(withExtra).toEqual({ ok: true, request: shared });

    // 长度语义按 Unicode 码点对齐 zod（120 个 emoji 合法、121 个非法）
    const emojiValid = {
      ...valid,
      payload: { title: '😀'.repeat(120), body: '😀'.repeat(500) },
    };
    expect(relayPushRequestSchema.safeParse(emojiValid).success).toBe(true);
    expect(parsePushRequest(emojiValid)).toEqual({
      ok: true,
      request: relayPushRequestSchema.parse(emojiValid),
    });
    const emojiTooLong = { ...valid, payload: { title: '😀'.repeat(121) } };
    expect(relayPushRequestSchema.safeParse(emojiTooLong).success).toBe(false);
    expect(parsePushRequest(emojiTooLong).ok).toBe(false);

    const invalidSamples: unknown[] = [
      null,
      'string',
      { ...valid, requestId: 'short' },
      { ...valid, token: 'not-hex!!' },
      { ...valid, platform: 'android' },
      { ...valid, environment: 'staging' },
      { ...valid, payload: { body: '' } },
      { ...valid, payload: { collapseId: 'bad id' } },
      { ...valid, payload: { pushType: 'voip' } },
    ];
    for (const sample of invalidSamples) {
      expect(relayPushRequestSchema.safeParse(sample).success, JSON.stringify(sample)).toBe(false);
      expect(parsePushRequest(sample).ok, JSON.stringify(sample)).toBe(false);
    }
    expect(parsePushRequest({ ...valid, token: 'bad' })).toMatchObject({
      ok: false,
      requestId: 'push_req_0001',
    });
  });

  it('中转 push.result 帧能被 shared envelope / result schema 解析', () => {
    const result = {
      requestId: 'push_req_0001',
      status: 'unregistered' as const,
      httpStatus: 410,
      reason: 'Unregistered',
      retryable: false,
    };
    const raw = JSON.parse(buildPushResultFrame(SID, 'device-aaaaaaaaaaaaaaaa', result));
    const envelope = relayEnvelopeSchema.parse(raw);
    expect(envelope).toMatchObject({
      v: RELAY_PROTOCOL_VERSION,
      sid: SID,
      type: 'push.result',
      did: 'device-aaaaaaaaaaaaaaaa',
      n: 0,
    });
    expect(relayPushResultSchema.parse(envelope.data)).toEqual(result);
  });
});
