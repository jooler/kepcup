import WebSocket, { type RawData } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  RelayPushDelivery,
  RelayPushRequest,
  RelayPushSender,
} from '../../cloudflare/relay/src/push-protocol';
import { createRelayServer, type RelayServer } from '../src/server';

const SID = '01JSCE8XFN2QRSTVWXYZKHJ4M9';
const SID_OTHER = '01J8Z3V7K2QW5R8TN9XYC4M6';
const DID = 'device-aaaaaaaaaaaaaaaa';
const TOKEN = 'cd'.repeat(32);
const PUSH_REQUEST_ID = 'push_req_0001';

const servers: RelayServer[] = [];

async function startServer(pushSender?: RelayPushSender) {
  const relay = createRelayServer({
    host: '127.0.0.1',
    port: 0,
    ...(pushSender === undefined ? {} : { pushSender }),
  });
  servers.push(relay);
  const address = await relay.listen();
  return { relay, wsBase: `ws://127.0.0.1:${address.port}` };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((relay) => relay.close(500)));
});

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function closeWs(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    ws.once('close', () => resolve());
    ws.close();
  });
}

function nextMessage(ws: WebSocket, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: RawData) => {
      clearTimeout(timeout);
      resolve(data.toString());
    };
    const timeout = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('timed out waiting for message'));
    }, timeoutMs);
    ws.once('message', onMessage);
  });
}

function pushBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: PUSH_REQUEST_ID,
    token: TOKEN,
    platform: 'ios',
    environment: 'production',
    ...overrides,
  };
}

function frame(sid: string, type: string, extra: Record<string, unknown> = {}, n = 0): string {
  return JSON.stringify({ v: 1, sid, type, n, ...extra });
}

function fakeSender(delivery: RelayPushDelivery = { status: 'sent', httpStatus: 200 }): {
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

describe('relay-node：push.request / push.result 集成', () => {
  it('anchor 推送请求经中转发送器处理并回 push.result；普通转发无回归', async () => {
    const { sender, received } = fakeSender();
    const { wsBase } = await startServer(sender);
    const anchor = await connect(`${wsBase}/ws/${SID}?role=anchor`);
    const viewer = await connect(`${wsBase}/ws/${SID}?role=viewer`);

    // viewer 先登记 did（普通 hello 转发）
    const helloAtAnchor = nextMessage(anchor);
    viewer.send(frame(SID, 'hello', { did: DID, ct: 'hello' }, 1));
    expect(JSON.parse(await helloAtAnchor)).toMatchObject({ type: 'hello', did: DID });

    const resultP = nextMessage(anchor);
    anchor.send(
      frame(
        SID,
        'push.request',
        { did: DID, data: pushBody({ payload: { title: 'T', body: 'B', collapseId: 'c1' } }) },
        2,
      ),
    );
    const result = JSON.parse(await resultP) as {
      type: string;
      did?: string;
      n: number;
      data: Record<string, unknown>;
    };
    expect(result).toMatchObject({
      v: 1,
      sid: SID,
      type: 'push.result',
      did: DID,
      n: 0,
      data: { requestId: PUSH_REQUEST_ID, status: 'sent', httpStatus: 200 },
    });
    expect(received).toEqual([
      {
        requestId: PUSH_REQUEST_ID,
        token: TOKEN,
        platform: 'ios',
        environment: 'production',
        payload: { title: 'T', body: 'B', collapseId: 'c1' },
      },
    ]);
    expect(viewer.readyState).toBe(WebSocket.OPEN);

    // 普通 anchor → viewer 定向转发不受影响
    const eventAtViewer = nextMessage(viewer);
    anchor.send(frame(SID, 'event', { did: DID, ct: 'event-cipher' }, 3));
    expect(JSON.parse(await eventAtViewer)).toMatchObject({
      type: 'event',
      did: DID,
      ct: 'event-cipher',
    });

    await closeWs(viewer);
    await closeWs(anchor);
  });

  it('410 Unregistered / invalid 结果经 WS 回传', async () => {
    const { sender } = fakeSender({
      status: 'unregistered',
      httpStatus: 410,
      reason: 'Unregistered',
      retryable: false,
    });
    const { wsBase } = await startServer(sender);
    const anchor = await connect(`${wsBase}/ws/${SID}?role=anchor`);

    const resultP = nextMessage(anchor);
    anchor.send(frame(SID, 'push.request', { did: DID, data: pushBody() }));
    expect(JSON.parse(await resultP)).toMatchObject({
      type: 'push.result',
      data: { requestId: PUSH_REQUEST_ID, status: 'unregistered', httpStatus: 410 },
    });

    const invalidP = nextMessage(anchor);
    anchor.send(
      frame(SID, 'push.request', {
        did: DID,
        data: pushBody({ requestId: 'push_req_bad1', platform: 'android' }),
      }),
    );
    expect(JSON.parse(await invalidP)).toMatchObject({
      type: 'push.result',
      data: { requestId: 'push_req_bad1', status: 'invalid', reason: 'invalid platform' },
    });
    await closeWs(anchor);
  });

  it('未配置 APNs（无发送器）降级 disabled，普通转发照常', async () => {
    const { wsBase } = await startServer();
    const anchor = await connect(`${wsBase}/ws/${SID}?role=anchor`);
    const viewer = await connect(`${wsBase}/ws/${SID}?role=viewer`);
    const helloAtAnchor = nextMessage(anchor);
    viewer.send(frame(SID, 'hello', { did: DID, ct: 'hello' }, 1));
    await helloAtAnchor;

    const resultP = nextMessage(anchor);
    anchor.send(frame(SID, 'push.request', { did: DID, data: pushBody() }, 2));
    expect(JSON.parse(await resultP)).toMatchObject({
      type: 'push.result',
      data: { requestId: PUSH_REQUEST_ID, status: 'disabled', reason: 'apns_not_configured' },
    });

    const rpcAtViewer = nextMessage(viewer);
    anchor.send(frame(SID, 'rpc', { did: DID, ct: 'rpc-cipher' }, 3));
    expect(JSON.parse(await rpcAtViewer)).toMatchObject({ type: 'rpc', ct: 'rpc-cipher' });
    await closeWs(viewer);
    await closeWs(anchor);
  });

  it('viewer 不能触发推送；错误 sid 的 push.request 按坏帧断开（非法会话拒绝）', async () => {
    const { sender, received } = fakeSender();
    const { wsBase } = await startServer(sender);
    const anchor = await connect(`${wsBase}/ws/${SID}?role=anchor`);
    const viewer = await connect(`${wsBase}/ws/${SID}?role=viewer`);

    viewer.send(frame(SID, 'push.request', { did: DID, data: pushBody() }));
    // 给 viewer 一点时间处理；不应调用发送器，也不应给 anchor 任何帧
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(received).toHaveLength(0);
    expect(anchor.readyState).toBe(WebSocket.OPEN);

    // 错误 sid：parseEnvelope 校验 sid 属于本会话 → 坏帧断开，不触发推送
    const errP = nextMessage(viewer);
    const closeP = new Promise<number>((resolve) => viewer.once('close', (code) => resolve(code)));
    viewer.send(frame(SID_OTHER, 'push.request', { did: DID, data: pushBody() }));
    expect(JSON.parse(await errP)).toMatchObject({ type: 'error', info: { kind: 'bad_frame' } });
    expect(await closeP).toBe(1008);
    expect(received).toHaveLength(0);
    await closeWs(anchor);
  });
});
