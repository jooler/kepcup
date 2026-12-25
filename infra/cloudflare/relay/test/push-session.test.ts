import { describe, expect, it } from 'vitest';
import { RelaySessionLogic, type RelayTimer } from '../src/relay-session-logic';
import type { RelayPushDelivery, RelayPushRequest, RelayPushSender } from '../src/push-protocol';

const SID = '01JSCE8XFN2QRSTVWXYZKHJ4M9';
const DID = 'device-aaaaaaaaaaaaaaaa';
const TOKEN = 'ab'.repeat(32);

class MockSocket {
  readonly sent: string[] = [];
  closedWith: { code: number; reason: string } | null = null;
  send(text: string): void {
    this.sent.push(text);
  }
  close(code: number, reason: string): void {
    if (this.closedWith === null) this.closedWith = { code, reason };
  }
}

const timer: RelayTimer = {
  set: () => 0,
  clear: () => {},
};

interface SentFrame {
  v: number;
  sid: string;
  type: string;
  n: number;
  did?: string;
  data?: Record<string, unknown>;
}

function frames(sock: MockSocket): SentFrame[] {
  return sock.sent.map((text) => JSON.parse(text) as SentFrame);
}

function pushRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: 'push_req_0001',
    token: TOKEN,
    platform: 'ios',
    environment: 'production',
    ...overrides,
  };
}

function pushFrame(data: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    sid: SID,
    type: 'push.request',
    did: DID,
    n: 0,
    data,
    ...extra,
  });
}

function makeLogic(
  pushSender?: RelayPushSender,
  now: () => number = () => 1_000_000,
): { logic: RelaySessionLogic; anchor: MockSocket; viewer: MockSocket } {
  const logic = new RelaySessionLogic({
    sid: SID,
    timer,
    now,
    ...(pushSender === undefined ? {} : { pushSender }),
  });
  const anchor = new MockSocket();
  logic.joinAnchor(anchor);
  const viewer = new MockSocket();
  expect(logic.joinViewer(viewer)).toBe(true);
  logic.registerViewerDid(viewer, DID);
  return { logic, anchor, viewer };
}

function fakeSender(delivery: RelayPushDelivery): {
  sender: RelayPushSender;
  received: RelayPushRequest[];
} {
  const received: RelayPushRequest[] = [];
  return {
    received,
    sender: {
      send: async (request) => {
        received.push(request);
        return delivery;
      },
    },
  };
}

describe('relay push.request / push.result（RelaySessionLogic）', () => {
  it('anchor 触发推送：校验后调发送器，结果以 push.result 回给 anchor', async () => {
    const { sender, received } = fakeSender({ status: 'sent', httpStatus: 200 });
    const { logic, anchor, viewer } = makeLogic(sender);

    const pending = logic.onMessage(
      anchor,
      pushFrame(pushRequest({ payload: { title: 'T', body: 'B', collapseId: 'approval-1' } })),
    );
    expect(pending).toBeInstanceOf(Promise);
    await pending;

    expect(received).toEqual([
      {
        requestId: 'push_req_0001',
        token: TOKEN,
        platform: 'ios',
        environment: 'production',
        payload: { title: 'T', body: 'B', collapseId: 'approval-1' },
      },
    ]);
    const result = frames(anchor).at(-1);
    expect(result).toMatchObject({
      v: 1,
      sid: SID,
      type: 'push.result',
      did: DID,
      n: 0,
      data: { requestId: 'push_req_0001', status: 'sent', httpStatus: 200 },
    });
    expect(viewer.sent).toHaveLength(0);
    expect(anchor.closedWith).toBeNull();

    // 普通转发不受影响
    const event = JSON.stringify({ v: 1, sid: SID, type: 'event', did: DID, n: 1, ct: 'Zm9v' });
    logic.onMessage(anchor, event);
    expect(viewer.sent.at(-1)).toBe(event);
  });

  it('410 Unregistered 原样回传，便于桌面废弃失效 token', async () => {
    const { sender } = fakeSender({
      status: 'unregistered',
      httpStatus: 410,
      reason: 'Unregistered',
      retryable: false,
    });
    const { logic, anchor } = makeLogic(sender);
    await logic.onMessage(anchor, pushFrame(pushRequest()));
    expect(frames(anchor).at(-1)?.data).toEqual({
      requestId: 'push_req_0001',
      status: 'unregistered',
      httpStatus: 410,
      reason: 'Unregistered',
      retryable: false,
    });
  });

  it('未配置 APNs（无 sender）时降级 disabled，不影响连接与转发', async () => {
    const { logic, anchor, viewer } = makeLogic();
    const pending = logic.onMessage(anchor, pushFrame(pushRequest()));
    // 同步路径直接回结果
    expect(pending).toBeUndefined();
    expect(frames(anchor).at(-1)).toMatchObject({
      type: 'push.result',
      data: { requestId: 'push_req_0001', status: 'disabled', reason: 'apns_not_configured' },
    });
    expect(anchor.closedWith).toBeNull();
    logic.onMessage(anchor, pushFrame(pushRequest({ requestId: 'push_req_0002' })));
    expect(frames(anchor).filter((f) => f.type === 'push.result')).toHaveLength(2);

    const event = JSON.stringify({ v: 1, sid: SID, type: 'event', n: 2, ct: 'Zm9v' });
    logic.onMessage(anchor, event);
    expect(viewer.sent.at(-1)).toBe(event);
  });

  it('viewer 不能触发推送（push.request 静默丢弃），也不能伪造 push.result', async () => {
    const { sender, received } = fakeSender({ status: 'sent', httpStatus: 200 });
    const { logic, anchor, viewer } = makeLogic(sender);
    logic.onMessage(viewer, pushFrame(pushRequest()));
    logic.onMessage(
      viewer,
      JSON.stringify({
        v: 1,
        sid: SID,
        type: 'push.result',
        did: DID,
        n: 0,
        data: { requestId: 'push_req_0001', status: 'sent', httpStatus: 200 },
      }),
    );
    expect(received).toHaveLength(0);
    expect(anchor.sent).toHaveLength(0);
    expect(viewer.sent).toHaveLength(0);
    expect(viewer.closedWith).toBeNull();
  });

  it('非法请求 / 缺 did 回 invalid，不调用发送器也不断开连接', async () => {
    const { sender, received } = fakeSender({ status: 'sent', httpStatus: 200 });
    const { logic, anchor } = makeLogic(sender);
    await logic.onMessage(
      anchor,
      pushFrame(pushRequest({ token: 'not-hex', requestId: 'push_req_bad1' })),
    );
    await logic.onMessage(anchor, pushFrame(pushRequest(), { did: undefined }));
    await logic.onMessage(anchor, pushFrame({ requestId: 'push_req_bad2', token: TOKEN }));

    expect(received).toHaveLength(0);
    const results = frames(anchor).map((f) => f.data);
    expect(results).toEqual([
      { requestId: 'push_req_bad1', status: 'invalid', reason: 'invalid token' },
      { requestId: 'push_req_0001', status: 'invalid', reason: 'missing did' },
      { requestId: 'push_req_bad2', status: 'invalid', reason: 'invalid platform' },
    ]);
    expect(anchor.closedWith).toBeNull();
  });

  it('同一 requestId 进行中合并、完成后 5 分钟内幂等回放', async () => {
    let resolveSend!: (delivery: RelayPushDelivery) => void;
    const received: RelayPushRequest[] = [];
    const sender: RelayPushSender = {
      send: (request) => {
        received.push(request);
        return new Promise((resolve) => {
          resolveSend = resolve;
        });
      },
    };
    let nowMs = 1_000_000;
    const { logic, anchor } = makeLogic(sender, () => nowMs);

    const first = logic.onMessage(anchor, pushFrame(pushRequest()));
    const second = logic.onMessage(anchor, pushFrame(pushRequest()));
    expect(first).toBeInstanceOf(Promise);
    expect(second).toBeInstanceOf(Promise);
    resolveSend({ status: 'sent', httpStatus: 200 });
    await Promise.all([first, second]);
    expect(received).toHaveLength(1);
    expect(frames(anchor).filter((f) => f.type === 'push.result')).toHaveLength(2);

    // 完成后再次重试同 id：不再调发送器，直接回放结果
    await logic.onMessage(anchor, pushFrame(pushRequest()));
    expect(received).toHaveLength(1);
    expect(frames(anchor).filter((f) => f.type === 'push.result')).toHaveLength(3);

    // 超过 5 分钟缓存失效：重新发送
    nowMs += 5 * 60 * 1000 + 1;
    const third = logic.onMessage(anchor, pushFrame(pushRequest()));
    resolveSend({ status: 'sent', httpStatus: 200 });
    await third;
    expect(received).toHaveLength(2);
  });

  it('可重试失败（throttled / network）不缓存，允许同 requestId 重试', async () => {
    let calls = 0;
    const sender: RelayPushSender = {
      send: async () => {
        calls += 1;
        return calls === 1
          ? { status: 'throttled', reason: 'push_concurrency_limit', retryable: true }
          : { status: 'sent', httpStatus: 200 };
      },
    };
    const { logic, anchor } = makeLogic(sender);
    await logic.onMessage(anchor, pushFrame(pushRequest()));
    expect(frames(anchor).at(-1)?.data).toMatchObject({ status: 'throttled', retryable: true });
    await logic.onMessage(anchor, pushFrame(pushRequest()));
    expect(calls).toBe(2);
    expect(frames(anchor).at(-1)?.data).toMatchObject({ status: 'sent' });
  });

  it('发送器抛错兜底 failed（可重试），不影响后续转发；anchor 被替换后旧结果丢弃', async () => {
    let resolveSend!: (delivery: RelayPushDelivery) => void;
    const sender: RelayPushSender = {
      send: () => new Promise((resolve) => (resolveSend = resolve)),
    };
    const { logic, anchor } = makeLogic(sender);
    const pending = logic.onMessage(anchor, pushFrame(pushRequest()));
    const anchor2 = new MockSocket();
    logic.joinAnchor(anchor2);
    resolveSend({ status: 'sent', httpStatus: 200 });
    await pending;
    // 结果只回给当前 anchor（新连接没有对应请求，故不回）
    expect(frames(anchor2).filter((f) => f.type === 'push.result')).toHaveLength(0);
    expect(frames(anchor).filter((f) => f.type === 'push.result')).toHaveLength(0);

    const throwing: RelayPushSender = {
      send: async () => {
        throw new Error('boom');
      },
    };
    const s2 = makeLogic(throwing);
    await s2.logic.onMessage(s2.anchor, pushFrame(pushRequest({ requestId: 'push_req_err1' })));
    expect(frames(s2.anchor).at(-1)?.data).toMatchObject({
      requestId: 'push_req_err1',
      status: 'failed',
      reason: 'sender_error',
      retryable: true,
    });
  });
});
