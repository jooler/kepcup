/**
 * remote.kepcup.com 中转的 Node 入口（阿里云 ECS 部署版）：
 * 与 Cloudflare Worker 版（infra/cloudflare/relay）协议完全一致，直接复用纯类
 * `RelaySessionLogic`（路由 / 生命周期 / 令牌桶）与 `IpSessionLimiter`（per-IP 会话上限），
 * 本文件只负责 Node 运行层接线：
 *  - `node:http` + `ws` 承接 `/healthz` 与 `/ws/{sid}?role=anchor|viewer`；
 *  - `Map<sid, RelaySessionLogic>` 替代 Durable Object，连接/会话全空即释放（连同 TTL 定时器）；
 *  - viewer 同源 Origin 校验用请求的 Host 头（Nginx 必须保留原始 Host）；
 *  - per-IP 限流默认取 socket.remoteAddress，仅 `TRUST_PROXY=1` 时才信任反代注入的
 *    X-Real-IP / X-Forwarded-For，防止公网直连伪造请求头绕过；
 *  - 日志/错误信息不记录客户端 IP（沿用中转零持久化、不记 IP 的约束）。
 *
 * 静态 PWA 由 Nginx 同源托管，Node 只处理 `/healthz` 与 `/ws/*`；其他路径返回 404。
 */

import { STATUS_CODES, createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  RELAY_ANCHOR_TTL_MS,
  RELAY_MAX_FRAME_BYTES,
  RELAY_SESSION_ID_PATTERN,
} from '../../cloudflare/relay/src/envelope';
import { IpSessionLimiter, MAX_SESSIONS_PER_IP } from '../../cloudflare/relay/src/ip-limiter';
import {
  RelaySessionLogic,
  systemTimer,
  type RelaySocket,
  type RelayTimer,
} from '../../cloudflare/relay/src/relay-session-logic';
import { DEFAULT_HOST, DEFAULT_PORT } from './config';

const WS_PATH = /^\/ws\/([^/]+)$/;

/**
 * `ws` 层的硬上限比协议单帧上限（512KB）宽一倍：让刚超限的帧能进到
 * RelaySessionLogic.onMessage 并回 `error info.bad_frame` + 1009（协议一致）；
 * 再大的帧由 ws 直接以 1009 断开，避免单连接无界缓冲。
 */
const WS_MAX_PAYLOAD_BYTES = RELAY_MAX_FRAME_BYTES * 2;

export interface RelayServerOptions {
  host?: string;
  port?: number;
  trustProxy?: boolean;
  /** 测试注入假时钟 / 假定时器（RelaySessionLogic 的 anchor TTL 用）。 */
  timer?: RelayTimer;
  now?: () => number;
  /** 运行期服务器级错误回调（listen 阶段的错误由 listen() reject）；默认写 stderr，不含 IP。 */
  onError?: (error: Error) => void;
}

export interface RelayServer {
  /** 开始监听；port 传 0 时由系统分配临时端口并返回实际端口。 */
  listen(): Promise<{ host: string; port: number }>;
  /** 停止接收新连接、优雅关闭全部 WebSocket 并释放会话定时器（超时后强制终止）。 */
  close(graceMs?: number): Promise<void>;
  /** 诊断 / 测试用：当前内存中的会话数与连接数。 */
  sessionCount(): number;
  connectionCount(): number;
}

type WsRole = 'anchor' | 'viewer';

interface WsRoute {
  sid: string;
  role: WsRole;
}

type WsValidation = { ok: true; route: WsRoute } | { ok: false; status: number; message: string };

interface SessionEntry {
  logic: RelaySessionLogic;
}

interface ConnectionEntry {
  sid: string;
  session: SessionEntry;
  sock: RelaySocket;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function parseRequestUrl(req: IncomingMessage): URL | null {
  try {
    return new URL(req.url ?? '/', 'http://relay.invalid');
  } catch {
    return null;
  }
}

function normalizeIp(ip: string): string {
  const lower = ip.trim().toLowerCase();
  return lower.startsWith('::ffff:') ? lower.slice('::ffff:'.length) : lower;
}

/**
 * 客户端 IP（只用于限流计数键，不进日志）：
 * 默认取 TCP 对端地址；只有显式 `trustProxy` 时才采用反代写入的 X-Real-IP
 * （其次 X-Forwarded-For 首跳），且必须是合法 IP，否则回退对端地址。
 */
function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  const remote = normalizeIp(req.socket.remoteAddress ?? '');
  const fallback = remote === '' ? 'unknown' : remote;
  if (!trustProxy) return fallback;

  const realIp = headerValue(req.headers['x-real-ip'])?.trim();
  if (realIp !== undefined && realIp !== '' && isIP(realIp) !== 0) return normalizeIp(realIp);

  const forwarded = headerValue(req.headers['x-forwarded-for'])?.trim();
  if (forwarded !== undefined && forwarded !== '') {
    const first = forwarded.split(',')[0]?.trim() ?? '';
    if (first !== '' && isIP(first) !== 0) return normalizeIp(first);
  }
  return fallback;
}

/** Origin 缺省（Node 客户端）或与请求 Host 同源才放行；畸形 Origin 一律拒绝（CSWSH 防护）。 */
function sameOriginOrAbsent(req: IncomingMessage): boolean {
  const origin = headerValue(req.headers.origin);
  if (origin === undefined) return true;
  const host = headerValue(req.headers.host);
  if (host === undefined || host === '') return false;
  try {
    return new URL(origin).host.toLowerCase() === host.trim().toLowerCase();
  } catch {
    return false;
  }
}

function validateWsRequest(req: IncomingMessage, url: URL): WsValidation {
  const match = WS_PATH.exec(url.pathname);
  if (!match) return { ok: false, status: 404, message: 'not found' };
  const sid = match[1] ?? '';
  if (!RELAY_SESSION_ID_PATTERN.test(sid)) {
    return { ok: false, status: 400, message: 'invalid session id' };
  }
  const role = url.searchParams.get('role');
  if (role !== 'anchor' && role !== 'viewer') {
    return { ok: false, status: 400, message: 'role must be anchor or viewer' };
  }
  if (role === 'viewer' && !sameOriginOrAbsent(req)) {
    return { ok: false, status: 403, message: 'cross-origin viewer connections are not allowed' };
  }
  if ((headerValue(req.headers.upgrade) ?? '').toLowerCase() !== 'websocket') {
    return { ok: false, status: 426, message: 'websocket required' };
  }
  return { ok: true, route: { sid, role } };
}

function rawDataToText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed) return;
  const statusText = STATUS_CODES[status] ?? 'Error';
  socket.write(
    `HTTP/1.1 ${status} ${statusText}\r\n` +
      'Connection: close\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(message)}\r\n` +
      '\r\n' +
      message,
  );
  socket.destroy();
}

export function createRelayServer(options: RelayServerOptions = {}): RelayServer {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const trustProxy = options.trustProxy ?? false;
  const timer = options.timer ?? systemTimer;
  const now = options.now ?? Date.now;
  const onError =
    options.onError ??
    ((error: Error) => {
      process.stderr.write(`[relay-node] server error: ${error.message}\n`);
    });

  const limiter = new IpSessionLimiter(MAX_SESSIONS_PER_IP, RELAY_ANCHOR_TTL_MS, now);
  const sessions = new Map<string, SessionEntry>();
  const connections = new Map<WebSocket, ConnectionEntry>();

  // noServer：升级路径由我们完成 sid / role / Origin / 限流校验后再交给 ws。
  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });

  function getOrCreateSession(sid: string): SessionEntry {
    let entry = sessions.get(sid);
    if (entry === undefined) {
      entry = { logic: new RelaySessionLogic({ sid, timer, now }) };
      sessions.set(sid, entry);
    }
    return entry;
  }

  function cleanupSession(sid: string, session: SessionEntry): void {
    if (!session.logic.hasAnchor && session.logic.viewerCount === 0) {
      if (sessions.get(sid) === session) sessions.delete(sid);
    }
  }

  function attachSocket(ws: WebSocket, sid: string, role: WsRole): void {
    const session = getOrCreateSession(sid);
    const sock: RelaySocket = {
      send: (text) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
          ws.send(text);
        } catch {
          // 连接已断；close 事件统一清理。
        }
      },
      close: (code, reason) => {
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(code, reason);
          }
        } catch {
          ws.terminate();
        }
      },
    };
    connections.set(ws, { sid, session, sock });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) session.logic.onBinary(sock);
      else session.logic.onMessage(sock, rawDataToText(data));
    });
    ws.on('close', () => {
      connections.delete(ws);
      session.logic.onClose(sock);
      cleanupSession(sid, session);
    });
    ws.on('error', () => {
      // close 事件随后到达并清理；不记录连接信息 / IP。
    });

    if (role === 'anchor') {
      session.logic.joinAnchor(sock);
    } else if (!session.logic.joinViewer(sock)) {
      // 升级前已查容量，这里是并发兜底：joinViewer 已安排关闭该连接。
      connections.delete(ws);
      cleanupSession(sid, session);
    }
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = parseRequestUrl(req);
    if (url === null) {
      sendText(res, 400, 'bad request');
      return;
    }
    if (url.pathname === '/healthz') {
      sendText(res, 200, 'ok');
      return;
    }
    const validation = validateWsRequest(req, url);
    if (!validation.ok) {
      sendText(res, validation.status, validation.message);
      return;
    }
    // 校验通过但没走到 upgrade 事件（例如缺少 Connection: Upgrade）：与 Worker 一致回 426。
    sendText(res, 426, 'websocket required');
  });

  let listenReject: ((error: Error) => void) | null = null;
  server.on('error', (error: Error) => {
    if (listenReject !== null) {
      const reject = listenReject;
      listenReject = null;
      reject(error);
      return;
    }
    onError(error);
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = parseRequestUrl(req);
    if (url === null) {
      rejectUpgrade(socket, 400, 'bad request');
      return;
    }
    const validation = validateWsRequest(req, url);
    if (!validation.ok) {
      rejectUpgrade(socket, validation.status, validation.message);
      return;
    }
    const { sid, role } = validation.route;

    // viewer 满员在升级前按 429 拒绝（与 Worker + DO 的 429 语义一致）。
    const existing = sessions.get(sid);
    if (role === 'viewer' && existing !== undefined && !existing.logic.hasViewerCapacity()) {
      rejectUpgrade(socket, 429, 'too many viewers');
      return;
    }
    const ip = clientIp(req, trustProxy);
    if (!limiter.acquire(ip, sid)) {
      rejectUpgrade(socket, 429, 'too many sessions from this address');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      attachSocket(ws, sid, role);
    });
  });

  let listening = false;
  let closing: Promise<void> | null = null;

  function listen(): Promise<{ host: string; port: number }> {
    if (listening) return Promise.reject(new Error('relay server is already listening'));
    listening = true;
    return new Promise((resolve, reject) => {
      listenReject = reject;
      server.listen(port, host, () => {
        listenReject = null;
        const address = server.address();
        if (address !== null && typeof address === 'object') {
          resolve({ host: address.address, port: address.port });
        } else {
          resolve({ host, port });
        }
      });
    });
  }

  function close(graceMs = 3000): Promise<void> {
    if (closing !== null) return closing;
    closing = new Promise<void>((resolve) => {
      let settled = false;
      let serverClosed = false;

      function finish(): void {
        if (settled) return;
        settled = true;
        clearTimeout(force);
        resolve();
      }

      function checkClosed(): void {
        if (serverClosed && connections.size === 0) finish();
      }

      const force = setTimeout(() => {
        for (const ws of [...connections.keys()]) {
          try {
            ws.terminate();
          } catch {
            // 已断开
          }
        }
        server.closeAllConnections?.();
        // 留一个事件循环轮次让 terminate 触发的 close 处理器清掉会话与定时器。
        setImmediate(finish);
      }, graceMs);

      server.close(() => {
        serverClosed = true;
        checkClosed();
      });
      server.closeIdleConnections();
      if (connections.size === 0) {
        checkClosed();
        return;
      }
      for (const ws of [...connections.keys()]) {
        ws.once('close', checkClosed);
        try {
          ws.close(1001, 'server shutting down');
        } catch {
          try {
            ws.terminate();
          } catch {
            // 已断开
          }
        }
      }
    });
    return closing;
  }

  return {
    listen,
    close,
    sessionCount: () => sessions.size,
    connectionCount: () => connections.size,
  };
}
