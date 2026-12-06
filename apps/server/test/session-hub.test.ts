import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { request, type IncomingMessage } from 'node:http';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { createMemoryKeystore } from '@kepcup/core';
import { createHeadlessServer, clientIp, type HeadlessServer } from '../src/server.js';
import { SESSION_COOKIE } from '../src/auth.js';

/**
 * 账号密码模式全链路（D102 修订）：login → cookie → /rpc WS 会话 → bootstrap 事件
 * + system.ping + 断线重连；未登录升级拒绝、错误密码 401、whoami 探测。
 */

let server: HeadlessServer;
let dataDir: string;
let cookie: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'kepcup-session-it-'));
  server = await createHeadlessServer(
    {
      command: 'run',
      host: '127.0.0.1',
      port: 0,
      dataDir,
      publicUrl: 'ws://127.0.0.1:0',
      publicUrlExplicit: false,
      relayUrl: null,
      auth: 'password',
      adminUser: 'tester',
      adminPassword: 'a-long-enough-passphrase',
      keystore: 'file',
      webDir: null,
      pairingManual: false,
      autoPair: false,
      acceptRequestId: null,
      revokeDeviceId: null,
      json: false,
      pluginAction: null,
      pluginPath: null,
      pluginYes: false,
      pluginConfigFile: null,
      trustProxy: false,
    },
    {
      env: { ...process.env, NODE_ENV: 'test' },
      keystore: createMemoryKeystore(),
      pingIntervalMs: 50,
    },
  );
});

afterAll(async () => {
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function post(
  pathname: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ code: number; body: string; setCookie: string[] }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1',
        port: server.port,
        method: 'POST',
        path: pathname,
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            code: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            setCookie: res.headers['set-cookie'] ?? [],
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function get(
  pathname: string,
  headers: Record<string, string> = {},
): Promise<{ code: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: server.port, method: 'GET', path: pathname, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ code: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function rpcUrl(): string {
  return `ws://127.0.0.1:${server.port}/rpc`;
}

class RpcClient {
  readonly ws: WebSocket;
  readonly inbox: unknown[] = [];

  constructor(headers: Record<string, string>) {
    this.ws = new WebSocket(rpcUrl(), { headers });
    this.ws.on('message', (data) => {
      this.inbox.push(JSON.parse(String(data)));
    });
  }

  async open(): Promise<this> {
    await once(this.ws, 'open');
    return this;
  }

  async next(match: (message: unknown) => boolean, timeoutMs = 5000): Promise<unknown> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.inbox.findIndex(match);
      if (index >= 0) return this.inbox.splice(index, 1)[0];
      if (Date.now() > deadline) throw new Error(`等待 RPC 消息超时：${this.inbox.length} 条积压`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  call(method: string, id: string): void {
    this.ws.send(JSON.stringify({ t: 'q', m: method, a: [], i: id }));
  }

  callWith(method: string, input: unknown, id: string): void {
    this.ws.send(JSON.stringify({ t: 'q', m: method, a: [input], i: id }));
  }
}

it('密码模式：RemoteHub 保持关闭（配对端点不建）', async () => {
  expect(server.sessionHub).not.toBeNull();
  expect((await server.services.remote?.status())?.enabled).toBe(false);
  expect(server.directRelay).toBeNull();
});

it('login：正确凭据发 HttpOnly Cookie；错误凭据 401；whoami 状态机', async () => {
  const bad = await post('/api/auth/login', { username: 'tester', password: 'wrong-pass-xxx' });
  expect(bad.code).toBe(401);

  const anonymous = await get('/api/auth/whoami');
  expect(anonymous.code).toBe(401);
  expect((JSON.parse(anonymous.body) as { mode: string }).mode).toBe('password');

  const ok = await post('/api/auth/login', {
    username: 'tester',
    password: 'a-long-enough-passphrase',
  });
  expect(ok.code).toBe(200);
  const parsed = JSON.parse(ok.body) as { ok: boolean; username: string; token: string };
  expect(parsed.username).toBe('tester');
  expect(parsed.token).toMatch(/^v1\./);
  const setCookie = ok.setCookie.find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  expect(setCookie).toBeDefined();
  expect(setCookie).toContain('HttpOnly');
  cookie = setCookie?.split(';')[0] ?? '';

  const whoami = await get('/api/auth/whoami', { cookie });
  expect(whoami.code).toBe(200);
  expect((JSON.parse(whoami.body) as { username: string }).username).toBe('tester');
});

it('/rpc 会话：未登录升级被拒；登录后 bootstrap + system.ping + 重连', async () => {
  // 未认证的 WS 升级被拒（拿到地址 ≠ 能用）。
  // 未认证的 WS 升级被拒（拿到地址 ≠ 能用）。运行时差异：纯 node 下 ws 触发
  // 'unexpected-response'（HTTP 401），Electron-as-Node 下只触发 error+close——
  // 两种结局都算拒绝，断言的核心是连接绝不可能 open。
  const unauth = new WebSocket(rpcUrl());
  const rejection = await new Promise<{ kind: 'response'; status: number } | { kind: 'closed' }>(
    (resolve) => {
      unauth.on('unexpected-response', (_req, res) =>
        resolve({ kind: 'response', status: res.statusCode ?? 0 }),
      );
      unauth.on('error', () => {
        // error 后必有 close；由 close 收口。
      });
      unauth.on('open', () => resolve({ kind: 'response', status: 0 }));
      unauth.on('close', () => resolve({ kind: 'closed' }));
    },
  );
  expect(rejection.kind === 'response' ? rejection.status : 401).toBe(401);
  unauth.terminate();

  // Bearer token 也能过（脚本路径）。
  const login = await post('/api/auth/login', {
    username: 'tester',
    password: 'a-long-enough-passphrase',
  });
  const token = (JSON.parse(login.body) as { token: string }).token;
  const bearer = await new RpcClient({ authorization: `Bearer ${token}` }).open();
  bearer.call('system.ping', 'bearer-1');
  await bearer.next((message) => (message as { i?: string })?.i === 'bearer-1');
  bearer.ws.close();

  // Cookie 路径：连接 → 首帧即 core.status 快照（birpc 事件推送）→ RPC 往返。
  const client = await new RpcClient({ cookie }).open();
  await client.next((message) => (message as { m?: string })?.m === 'core.status');
  client.call('system.ping', 'it-1');
  const response = await client.next((message) => (message as { i?: string })?.i === 'it-1');
  expect((response as { t?: string }).t).toBe('s');
  expect(server.sessionHub?.sessionCount()).toBeGreaterThan(0);

  // 断线重连：cookie 仍在，新连接重新 bootstrap。
  client.ws.close(1000);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const reconnected = await new RpcClient({ cookie }).open();
  await reconnected.next((message) => (message as { m?: string })?.m === 'core.status');
  reconnected.call('system.ping', 'it-2');
  await reconnected.next((message) => (message as { i?: string })?.i === 'it-2');
  reconnected.ws.close();
});

it('多客户端在线状态：两条 /rpc 连接互相可见，断开后清理', async () => {
  const login = await post('/api/auth/login', {
    username: 'tester',
    password: 'a-long-enough-passphrase',
  });
  const freshCookie = (login.setCookie ?? []).find((value) => value.startsWith(SESSION_COOKIE));
  expect(freshCookie).toBeDefined();
  const cookieHeader = freshCookie?.split(';')[0] ?? '';

  const first = await new RpcClient({ cookie: cookieHeader }).open();
  const second = await new RpcClient({ cookie: cookieHeader }).open();
  await first.next((message) => (message as { m?: string })?.m === 'core.status');
  await second.next((message) => (message as { m?: string })?.m === 'core.status');

  const entry = (clientId: string, connectionId: string, name: string) => ({
    clientId,
    clientName: name,
    connectionId,
    conversationId: 'conv-presence',
    state: 'typing',
  });
  const presenceEvent =
    (clientIds: string[]) =>
    (message: unknown): boolean => {
      const record = message as { m?: string; a?: unknown[] };
      if (record.m !== 'collab.presenceChanged') return false;
      const payload = record.a?.[0] as { entries?: Array<{ clientId: string }> } | undefined;
      const ids = payload?.entries?.map((item) => item.clientId) ?? [];
      return ids.length === clientIds.length && clientIds.every((id) => ids.includes(id));
    };

  first.callWith('collab.presence.update', entry('client-a', 'conn-a', 'A 的 MacBook'), 'pa-1');
  await first.next((message) => (message as { i?: string })?.i === 'pa-1');
  await first.next(presenceEvent(['client-a']));
  await second.next(presenceEvent(['client-a']));

  second.callWith('collab.presence.update', entry('client-b', 'conn-b', 'B 的 iPhone'), 'pb-1');
  await second.next((message) => (message as { i?: string })?.i === 'pb-1');
  await first.next(presenceEvent(['client-a', 'client-b']));
  await second.next(presenceEvent(['client-a', 'client-b']));

  // 断开第二条连接：宿主立即 leave，第一条收到只剩自己的列表。
  second.ws.close(1000);
  await first.next(presenceEvent(['client-a']));

  first.ws.close(1000);
});

it('共享草稿：claim / update / force 接管 / 发送清空经会话端点同步', async () => {
  const login = await post('/api/auth/login', {
    username: 'tester',
    password: 'a-long-enough-passphrase',
  });
  const freshCookie = (login.setCookie ?? []).find((value) => value.startsWith(SESSION_COOKIE));
  expect(freshCookie).toBeDefined();
  const cookieHeader = freshCookie?.split(';')[0] ?? '';

  const first = await new RpcClient({ cookie: cookieHeader }).open();
  const second = await new RpcClient({ cookie: cookieHeader }).open();
  await first.next((message) => (message as { m?: string })?.m === 'core.status');
  await second.next((message) => (message as { m?: string })?.m === 'core.status');

  // 真实会话（管家私聊）：保证草稿表的外键与发送路径都是生产形态。
  first.callWith('butler.ensure', {}, 'draft-butler');
  const ensured = await first.next((message) => (message as { i?: string })?.i === 'draft-butler');
  const conversationId = (ensured as { r?: { conversationId?: string } }).r?.conversationId;
  expect(conversationId).toBeTruthy();
  const conv = conversationId as string;

  const claim = (clientId: string, force = false) => ({
    conversationId: conv,
    clientId,
    clientName: clientId.toUpperCase(),
    ...(force ? { force: true } : {}),
  });

  first.callWith('collab.draft.claim', claim('client-a'), 'draft-claim-a');
  const claimed = await first.next((message) => (message as { i?: string })?.i === 'draft-claim-a');
  expect((claimed as { r?: { lease: { ownerClientId: string } } }).r).toMatchObject({
    lease: { ownerClientId: 'client-a' },
  });

  first.callWith(
    'collab.draft.update',
    {
      conversationId: conv,
      clientId: 'client-a',
      baseVersion: 0,
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'draft text' }] }],
      },
      mentions: [],
    },
    'draft-update-a',
  );
  const updated = await first.next(
    (message) => (message as { i?: string })?.i === 'draft-update-a',
  );
  expect((updated as { r?: { version?: number } }).r?.version).toBe(1);

  const changed = await second.next((message) => {
    const record = message as { m?: string; a?: unknown[] };
    if (record.m !== 'collab.draftChanged') return false;
    const payload = record.a?.[0] as { draft?: { version?: number } } | undefined;
    return payload?.draft?.version === 1;
  });
  expect(changed).toBeDefined();

  // 竞争失败（服务端回 DRAFT_BUSY）；随后显式接管，持有者 A 收到 ownerChanged。
  second.callWith('collab.draft.claim', claim('client-b'), 'draft-claim-b');
  const busy = await second.next((message) => (message as { i?: string })?.i === 'draft-claim-b');
  expect((busy as { e?: unknown }).e).toBeDefined();

  // 同一连接不能冒用另一个 clientId（身份绑定覆盖草稿，不只 presence）。
  first.callWith('collab.draft.claim', claim('client-b'), 'draft-claim-spoof');
  const spoof = await first.next(
    (message) => (message as { i?: string })?.i === 'draft-claim-spoof',
  );
  expect((spoof as { e?: unknown }).e).toBeDefined();

  second.callWith('collab.draft.claim', claim('client-b', true), 'draft-force-b');
  await second.next((message) => (message as { i?: string })?.i === 'draft-force-b');

  const owner = await first.next((message) => {
    const record = message as { m?: string; a?: unknown[] };
    if (record.m !== 'collab.draftOwnerChanged') return false;
    const payload = record.a?.[0] as { owner?: { id?: string } } | undefined;
    return payload?.owner?.id === 'client-b';
  });
  expect(owner).toBeDefined();

  second.callWith(
    'collab.draft.send',
    {
      conversationId: conv,
      clientId: 'client-b',
      baseVersion: 1,
      text: 'hello from draft',
      client: { id: 'client-b', name: 'B 的 iPhone' },
    },
    'draft-send-b',
  );
  const sent = await second.next((message) => (message as { i?: string })?.i === 'draft-send-b');
  expect(sent).toBeDefined();
  const cleared = await first.next((message) => {
    const record = message as { m?: string; a?: unknown[] };
    if (record.m !== 'collab.draftCleared') return false;
    const payload = record.a?.[0] as { conversationId?: string } | undefined;
    return payload?.conversationId === conv;
  });
  expect(cleared).toBeDefined();

  second.callWith('collab.draft.get', { conversationId: conv }, 'draft-get-b');
  const got = await second.next((message) => (message as { i?: string })?.i === 'draft-get-b');
  expect((got as { r?: { lease: unknown; draft: { version: number } } }).r).toMatchObject({
    lease: null,
    draft: { version: 0 },
  });

  // D121：消息带发送客户端归属。
  first.callWith('messages.list', { conversationId: conv, limit: 20 }, 'draft-messages');
  const listed = await first.next((message) => (message as { i?: string })?.i === 'draft-messages');
  const messages = (
    listed as {
      r?: {
        messages: Array<{ content?: { text?: string; client?: { id: string; name: string } } }>;
      };
    }
  ).r?.messages;
  const sentMessage = messages?.find((message) => message.content?.text === 'hello from draft');
  expect(sentMessage?.content?.client).toEqual({ id: 'client-b', name: 'B 的 iPhone' });

  first.ws.close(1000);
  second.ws.close(1000);
});

it('跨源 /rpc 升级被拒（CSWSH 纵深，即使带上有效 Cookie）', async () => {
  // 注意：改密码用例在本用例之后，此刻仍是初始密码。
  const login = await post('/api/auth/login', {
    username: 'tester',
    password: 'a-long-enough-passphrase',
  });
  expect(login.code).toBe(200);
  const freshCookie = (login.setCookie ?? []).find((value) => value.startsWith('kepcup_session='));
  expect(freshCookie).toBeDefined();
  const evil = new WebSocket(rpcUrl(), {
    headers: { cookie: freshCookie, origin: 'https://evil.example' },
  });
  const outcome = await new Promise<{ status: number | 'open' }>((resolve) => {
    evil.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode ?? 0 }));
    evil.on('error', () => {
      // error 后必有 close，由 close 兜底（Electron 运行时差异同前）。
    });
    evil.on('open', () => resolve({ status: 'open' }));
    evil.on('close', () => resolve({ status: 403 }));
  });
  expect(outcome.status).not.toBe('open');
  evil.terminate();
});

it('改密码后旧 cookie 失效', async () => {
  await server.auth.changePassword('a-long-enough-passphrase', 'another-long-passphrase');
  const stale = await get('/api/auth/whoami', { cookie });
  expect(stale.code).toBe(401);
  // 新密码可登录。
  const fresh = await post('/api/auth/login', {
    username: 'tester',
    password: 'another-long-passphrase',
  });
  expect(fresh.code).toBe(200);
});

it('应用层心跳：会话连接后按 ping 间隔推 session.heartbeat（客户端自愈判据）', async () => {
  const login = await post('/api/auth/login', {
    username: 'tester',
    password: 'another-long-passphrase',
  });
  const freshCookie = (login.setCookie ?? []).find((value) =>
    value.startsWith(`${SESSION_COOKIE}=`),
  );
  const client = await new RpcClient({ cookie: freshCookie ?? '' }).open();
  try {
    // 测试注入 pingIntervalMs=50ms；协议级 ping 浏览器 JS 不可见，这里验证的是
    // 客户端可观测的那一帧（birpc 事件推送形如 {m: 'session.heartbeat'}）。
    await client.next((message) => (message as { m?: string })?.m === 'session.heartbeat', 5_000);
  } finally {
    client.ws.close();
  }
});

describe('clientIp（--trust-proxy）', () => {
  it('默认不信 X-Forwarded-For；开启后取首段（直连客户端）', () => {
    const req = {
      headers: { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as IncomingMessage;
    expect(clientIp(req, false)).toBe('127.0.0.1');
    expect(clientIp(req, true)).toBe('1.2.3.4');
  });

  it('开启但无头 / 首段为空 → 回落 socket 地址（不去猜更深的段）', () => {
    const req = {
      headers: {},
      socket: { remoteAddress: '192.168.1.5' },
    } as unknown as IncomingMessage;
    expect(clientIp(req, true)).toBe('192.168.1.5');
    // 畸形头（首段空）：取第一个非空段更方便但那一段更深、更可伪造——保守回落。
    const spaced = {
      headers: { 'x-forwarded-for': '  , 5.6.7.8' },
      socket: { remoteAddress: '192.168.1.5' },
    } as unknown as IncomingMessage;
    expect(clientIp(spaced, true)).toBe('192.168.1.5');
  });
});
