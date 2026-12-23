/**
 * Node 中转入口的端到端单测：起真实本机 HTTP/WS 端口（port=0），用 ws 客户端驱动。
 * 覆盖 /healthz、sid / role / 升级校验、viewer 同源 Origin（含反代 Host 保留场景）、
 * per-IP 会话上限与伪造头防护、转发 / 生命周期、空会话与定时器清理、优雅退出。
 */

import type { RawData } from 'ws';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { RELAY_MAX_FRAME_BYTES, RELAY_MAX_VIEWERS } from '../../cloudflare/relay/src/envelope';
import type { RelayTimer } from '../../cloudflare/relay/src/relay-session-logic';
import { MAX_SESSIONS_PER_IP } from '../../cloudflare/relay/src/ip-limiter';
import { createRelayServer, type RelayServer, type RelayServerOptions } from '../src/server';

const SID = '01JSCE8XFN2QRSTVWXYZKHJ4M9';
const SID_BASE = '01J8Z3V7K2QW5R8TN9XYC4M6';
const DID = 'device-aaaaaaaaaaaaaaaa';

function sidOf(i: number): string {
  return `${SID_BASE}${String(i).padStart(2, '0')}`;
}

function frame(sid: string, type: string, n: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ v: 1, sid, type, n, ...extra });
}

const servers: RelayServer[] = [];

async function startServer(options: RelayServerOptions = {}) {
  const relay = createRelayServer({ host: '127.0.0.1', port: 0, ...options });
  servers.push(relay);
  const address = await relay.listen();
  return {
    relay,
    address,
    base: `http://127.0.0.1:${address.port}`,
    wsBase: `ws://127.0.0.1:${address.port}`,
  };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((relay) => relay.close(500)));
});

function connect(url: string, options?: WebSocket.ClientOptions): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once('open', () => resolve(ws));
    ws.once('error', (error) => reject(error));
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(new Error(`unexpected HTTP ${res.statusCode ?? 0}`));
    });
  });
}

/** 预期握手被 HTTP 拒绝时，返回拒绝状态码。 */
function connectRejected(url: string, options?: WebSocket.ClientOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      resolve(status);
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error('unexpected websocket open'));
    });
    ws.once('error', (error) => reject(error));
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
      reject(new Error('timeout waiting for websocket message'));
    }, timeoutMs);
    ws.once('message', onMessage);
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

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timeout waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 只统计在册定时器的假定时器（不自动触发，测试里手动 fire）。 */
class CountingTimer implements RelayTimer {
  private nextId = 0;
  readonly active = new Map<number, () => void>();
  setCount = 0;

  set(fn: () => void): unknown {
    this.nextId += 1;
    this.setCount += 1;
    this.active.set(this.nextId, fn);
    return this.nextId;
  }

  clear(handle: unknown): void {
    this.active.delete(handle as number);
  }

  fireAll(): void {
    const callbacks = [...this.active.values()];
    this.active.clear();
    for (const fn of callbacks) fn();
  }
}

describe('relay-node 入口：HTTP 路由与校验', () => {
  it('/healthz 200 ok；未知路径 404；非升级的 /ws 请求按校验状态返回', async () => {
    const { base } = await startServer();

    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok');

    const unknown = await fetch(`${base}/not-a-route`);
    expect(unknown.status).toBe(404);

    const badSid = await fetch(`${base}/ws/not-a-ulid?role=viewer`);
    expect(badSid.status).toBe(400);
    expect(await badSid.text()).toBe('invalid session id');

    const badRole = await fetch(`${base}/ws/${SID}?role=admin`);
    expect(badRole.status).toBe(400);

    const noUpgrade = await fetch(`${base}/ws/${SID}?role=viewer`);
    expect(noUpgrade.status).toBe(426);
    expect(await noUpgrade.text()).toBe('websocket required');

    const crossOrigin = await fetch(`${base}/ws/${SID}?role=viewer`, {
      headers: { origin: 'https://evil.example' },
    });
    expect(crossOrigin.status).toBe(403);
  });

  it('WS 握手：非法 sid / role 400，跨源或畸形 Origin 的 viewer 403，anchor 不限制 Origin', async () => {
    const { wsBase } = await startServer();

    expect(await connectRejected(`${wsBase}/ws/not-a-ulid?role=viewer`)).toBe(400);
    expect(await connectRejected(`${wsBase}/ws/${SID}?role=admin`)).toBe(400);
    expect(
      await connectRejected(`${wsBase}/ws/${SID}?role=viewer`, {
        headers: { origin: 'https://evil.example' },
      }),
    ).toBe(403);
    expect(
      await connectRejected(`${wsBase}/ws/${SID}?role=viewer`, {
        headers: { origin: 'not-a-url' },
      }),
    ).toBe(403);

    // 反代场景：Nginx 保留原始 Host（remote.kepcup.com），同源 Origin 放行。
    const viewer = await connect(`${wsBase}/ws/${SID}?role=viewer`, {
      headers: { host: 'remote.kepcup.com', origin: 'https://remote.kepcup.com' },
    });
    // Host 与 Origin 不一致仍拒绝。
    expect(
      await connectRejected(`${wsBase}/ws/${SID}?role=viewer`, {
        headers: { host: 'remote.kepcup.com', origin: 'https://evil.example' },
      }),
    ).toBe(403);
    // anchor 是桌面 Node 外连，不带 Origin，不限制。
    const anchor = await connect(`${wsBase}/ws/${SID}?role=anchor`);
    await closeWs(viewer);
    await closeWs(anchor);
  });
});

describe('relay-node 入口：per-IP 会话上限与伪造头防护', () => {
  it('默认不信任 X-Real-IP / X-Forwarded-For：换头也无法绕过每 IP 上限', async () => {
    const { relay, wsBase } = await startServer({ trustProxy: false });
    for (let i = 0; i < MAX_SESSIONS_PER_IP; i += 1) {
      const ws = await connect(`${wsBase}/ws/${sidOf(i)}?role=anchor`, {
        headers: {
          'x-real-ip': `198.51.100.${i + 1}`,
          'x-forwarded-for': `203.0.113.${i + 1}`,
        },
      });
      await closeWs(ws);
    }
    expect(
      await connectRejected(`${wsBase}/ws/${sidOf(MAX_SESSIONS_PER_IP)}?role=anchor`, {
        headers: { 'x-real-ip': '192.0.2.200' },
      }),
    ).toBe(429);
    expect(relay.sessionCount()).toBe(0);
  });

  it('TRUST_PROXY=1 时按 X-Real-IP / X-Forwarded-For 分别计数，非法值回退对端地址', async () => {
    const { wsBase } = await startServer({ trustProxy: true });
    for (let i = 0; i < MAX_SESSIONS_PER_IP; i += 1) {
      const ws = await connect(`${wsBase}/ws/${sidOf(i)}?role=anchor`, {
        headers:
          i % 2 === 0
            ? { 'x-real-ip': '198.51.100.10' }
            : { 'x-forwarded-for': '198.51.100.10, 10.0.0.1' },
      });
      await closeWs(ws);
    }
    // 同一客户端地址第 N+1 个会话被拒
    expect(
      await connectRejected(`${wsBase}/ws/${sidOf(80)}?role=anchor`, {
        headers: { 'x-real-ip': '198.51.100.10' },
      }),
    ).toBe(429);
    // 另一个真实客户端地址不受影响
    const other = await connect(`${wsBase}/ws/${sidOf(81)}?role=anchor`, {
      headers: { 'x-real-ip': '198.51.100.20' },
    });
    await closeWs(other);
    // 非法 IP 头回退到对端地址（127.0.0.1），不影响合法请求通过
    const fallback = await connect(`${wsBase}/ws/${sidOf(82)}?role=anchor`, {
      headers: { 'x-real-ip': 'not-an-ip' },
    });
    await closeWs(fallback);
  });

  it('同一 sid 重连不额外占用 per-IP 名额', async () => {
    const { wsBase } = await startServer();
    for (let i = 0; i < MAX_SESSIONS_PER_IP + 2; i += 1) {
      const ws = await connect(`${wsBase}/ws/${SID}?role=anchor`);
      await closeWs(ws);
    }
  });
});

describe('relay-node 入口：viewer 上限、转发与生命周期', () => {
  it('viewer 满员在升级前 429', async () => {
    const { wsBase } = await startServer();
    const anchor = await connect(`${wsBase}/ws/${SID}?role=anchor`);
    const viewers: WebSocket[] = [];
    for (let i = 0; i < RELAY_MAX_VIEWERS; i += 1) {
      viewers.push(await connect(`${wsBase}/ws/${SID}?role=viewer`));
    }
    expect(await connectRejected(`${wsBase}/ws/${SID}?role=viewer`)).toBe(429);
    for (const viewer of viewers) await closeWs(viewer);
    await closeWs(anchor);
  });

  it('复用 RelaySessionLogic：viewer hello 注册 did、定向 event/rpc、ping→pong、离线/上线与 viewer_left', async () => {
    const { relay, wsBase } = await startServer();
    const anchor = await connect(`${wsBase}/ws/${SID}?role=anchor`);
    const viewer = await connect(`${wsBase}/ws/${SID}?role=viewer`);

    // viewer → anchor：首个带 did 的 hello 注册路由并原样转发
    const helloAtAnchor = nextMessage(anchor);
    viewer.send(frame(SID, 'hello', 1, { did: DID, ct: 'hello-cipher' }));
    expect(JSON.parse(await helloAtAnchor)).toMatchObject({
      v: 1,
      sid: SID,
      type: 'hello',
      did: DID,
      ct: 'hello-cipher',
    });

    // anchor → 定向 viewer（带 did 的 event）
    const eventAtViewer = nextMessage(viewer);
    anchor.send(frame(SID, 'event', 2, { did: DID, ct: 'event-cipher' }));
    expect(JSON.parse(await eventAtViewer)).toMatchObject({
      type: 'event',
      did: DID,
      ct: 'event-cipher',
    });

    // anchor 带 did 的 rpc 定向 viewer
    const rpcAtViewer = nextMessage(viewer);
    anchor.send(frame(SID, 'rpc', 3, { did: DID, rid: 7, ct: 'rpc-cipher' }));
    expect(JSON.parse(await rpcAtViewer)).toMatchObject({ type: 'rpc', did: DID, rid: 7 });

    // viewer → anchor rpc
    const rpcAtAnchor = nextMessage(anchor);
    viewer.send(frame(SID, 'rpc', 4, { did: DID, rid: 8, ct: 'rpc-back' }));
    expect(JSON.parse(await rpcAtAnchor)).toMatchObject({ type: 'rpc', did: DID, rid: 8 });

    // ping → 中转自产 pong（info 明文、n=0）
    const pongAtViewer = nextMessage(viewer);
    viewer.send(frame(SID, 'ping', 5));
    const pong = JSON.parse(await pongAtViewer) as {
      type: string;
      n: number;
      info: { kind: string; ts: number };
    };
    expect(pong).toMatchObject({ type: 'pong', n: 0, info: { kind: 'pong' } });
    expect(typeof pong.info.ts).toBe('number');

    // anchor 断开 → viewer 收 anchor_offline；新 anchor 回场 → anchor_online
    const offlineAtViewer = nextMessage(viewer);
    anchor.close();
    expect(JSON.parse(await offlineAtViewer)).toMatchObject({
      type: 'signal',
      info: { kind: 'anchor_offline' },
    });

    // anchor 回场 → 仍在线的 viewer 收 anchor_online
    const onlineAtViewer = nextMessage(viewer);
    const anchor2 = await connect(`${wsBase}/ws/${SID}?role=anchor`);
    expect(JSON.parse(await onlineAtViewer)).toMatchObject({
      type: 'signal',
      info: { kind: 'anchor_online' },
    });

    // viewer 断开 → 新 anchor 收 viewer_left（did 已登记）
    const leftAtAnchor = nextMessage(anchor2);
    await closeWs(viewer);
    expect(JSON.parse(await leftAtAnchor)).toMatchObject({
      type: 'signal',
      info: { kind: 'viewer_left', did: DID },
    });

    await closeWs(anchor2);
    await waitFor(() => relay.sessionCount() === 0);
  });

  it('二进制帧与超限帧按协议拒绝（error bad_frame + 1008/1009）', async () => {
    const { wsBase } = await startServer();
    const viewer = await connect(`${wsBase}/ws/${SID}?role=viewer`);
    const errP = nextMessage(viewer);
    const closeP = new Promise<number>((resolve) => viewer.once('close', (code) => resolve(code)));
    viewer.send(Buffer.from([1, 2, 3]));
    const err = JSON.parse(await errP) as { type: string; info: { kind: string; message: string } };
    expect(err).toMatchObject({ type: 'error', info: { kind: 'bad_frame' } });
    expect(await closeP).toBe(1008);

    const viewer2 = await connect(`${wsBase}/ws/${SID}?role=viewer`);
    const err2P = nextMessage(viewer2);
    const close2P = new Promise<number>((resolve) =>
      viewer2.once('close', (code) => resolve(code)),
    );
    viewer2.send('x'.repeat(RELAY_MAX_FRAME_BYTES + 1));
    const err2 = JSON.parse(await err2P) as { type: string; info: { kind: string } };
    expect(err2).toMatchObject({ type: 'error', info: { kind: 'bad_frame' } });
    expect(await close2P).toBe(1009);
  });
});

describe('relay-node 入口：空会话清理与优雅退出', () => {
  it('anchor 断开后 TTL 定时器武装，viewer 也断开则清空会话并取消定时器', async () => {
    const timer = new CountingTimer();
    const { relay, wsBase } = await startServer({ timer });
    const anchor = await connect(`${wsBase}/ws/${SID}?role=anchor`);
    const viewer = await connect(`${wsBase}/ws/${SID}?role=viewer`);

    const offlineP = nextMessage(viewer);
    await closeWs(anchor);
    expect(JSON.parse(await offlineP)).toMatchObject({
      type: 'signal',
      info: { kind: 'anchor_offline' },
    });
    expect(relay.sessionCount()).toBe(1);
    expect(timer.active.size).toBe(1);

    await closeWs(viewer);
    await waitFor(() => relay.sessionCount() === 0);
    expect(relay.connectionCount()).toBe(0);
    expect(timer.active.size).toBe(0);
  });

  it('保活 TTL 到期 → 广播 session_idle 并关闭 viewer、释放会话', async () => {
    const timer = new CountingTimer();
    const { relay, wsBase } = await startServer({ timer });
    const anchor = await connect(`${wsBase}/ws/${SID}?role=anchor`);
    const viewer = await connect(`${wsBase}/ws/${SID}?role=viewer`);

    const offlineP = nextMessage(viewer);
    await closeWs(anchor);
    await offlineP;
    expect(timer.active.size).toBe(1);

    const idleP = nextMessage(viewer);
    const closeP = new Promise<{ code: number; reason: string }>((resolve) => {
      viewer.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    timer.fireAll();
    expect(JSON.parse(await idleP)).toMatchObject({
      type: 'signal',
      info: { kind: 'session_idle' },
    });
    expect(await closeP).toEqual({ code: 1000, reason: 'session idle' });
    await waitFor(() => relay.sessionCount() === 0);
    expect(timer.active.size).toBe(0);
  });

  it('close() 优雅关闭：已连客户端收到 1001，端口停止服务且会话清空', async () => {
    const { relay, address, wsBase } = await startServer();
    const viewer = await connect(`${wsBase}/ws/${SID}?role=viewer`);
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      viewer.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });

    await relay.close(1000);
    expect(await closed).toEqual({ code: 1001, reason: 'server shutting down' });
    expect(relay.sessionCount()).toBe(0);
    expect(relay.connectionCount()).toBe(0);
    await expect(fetch(`http://127.0.0.1:${address.port}/healthz`)).rejects.toThrow();
  });
});
