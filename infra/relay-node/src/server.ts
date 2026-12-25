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
 * 静态 PWA 可由 Node 自行同源托管（`staticDir`，默认部署目录的 `public/`）：
 * `/healthz` 与 `/ws/*` 优先处理，其余 GET/HEAD 走静态文件、未知路径回退
 * `index.html`（SPA）；未配置 `staticDir` 时其他路径返回 404。
 */

import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { STATUS_CODES, createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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
import type { RelayPushSender } from '../../cloudflare/relay/src/push-protocol';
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
  /** 静态 PWA 根目录；不传 / null 时不托管静态文件（非 WS 路由返回 404）。 */
  staticDir?: string | null;
  /** 测试注入假时钟 / 假定时器（RelaySessionLogic 的 anchor TTL 用）。 */
  timer?: RelayTimer;
  now?: () => number;
  /** 运行期服务器级错误回调（listen 阶段的错误由 listen() reject）；默认写 stderr，不含 IP。 */
  onError?: (error: Error) => void;
  /**
   * APNs 推送发送器（可选）：注入后 anchor 的 push.request 才会真正调用 APNs；
   * 未注入时降级回 push.result disabled，不影响普通转发（测试用 mock 注入）。
   */
  pushSender?: RelayPushSender;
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

/**
 * Origin 缺省（Node 客户端）或与请求 Host 同源才放行；畸形 Origin 一律拒绝（CSWSH 防护）。
 * Host 可能带端口：宝塔 Node 项目外网映射生成的反代会传 `$host:$server_port`
 *（如 `remote.yihu.team:443`），需要按 URL 语义归一默认端口后再比较。
 */
const HOST_HEADER_PATTERN = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/;

function sameOriginOrAbsent(req: IncomingMessage): boolean {
  const origin = headerValue(req.headers.origin);
  if (origin === undefined) return true;
  if (origin.trim().toLowerCase() === 'null') return false;
  const host = headerValue(req.headers.host)?.trim();
  if (host === undefined || host === '') return false;
  // Host 头不带 scheme：先按严格 host[:port] 语法拒绝 userinfo / 路径 / 多余冒号等畸形值，
  // 再用 Origin 的协议归一默认端口后比较（反代场景下 TCP 是明文，无法靠 socket 判断协议）。
  const hostMatch = HOST_HEADER_PATTERN.exec(host);
  if (hostMatch === null) return false;
  const portStr = hostMatch[2];
  if (portStr !== undefined) {
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  try {
    const originUrl = new URL(origin);
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
    const hostUrl = new URL(`${originUrl.protocol}//${host}`);
    return hostUrl.host.toLowerCase() === originUrl.host.toLowerCase();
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

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

function cacheControlFor(relativePath: string): string {
  if (relativePath === 'index.html' || relativePath === 'sw.js') return 'no-cache';
  if (relativePath.startsWith('assets/')) return 'public, max-age=31536000, immutable';
  return 'public, max-age=3600';
}

/**
 * 认证 / 管理 API 命名空间：中转本体不提供这些路由（配对模式语义），必须回 404，
 * 不能落进 SPA 回退。否则 PWA 启动探测 `GET /api/auth/whoami` 会拿到 `200 index.html`，
 * 被误判成「账号密码服务器」而忽略 `#pair=`，界面停在「正在连接桌面…」。
 */
function isApiNamespace(pathname: string): boolean {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/admin' ||
    pathname.startsWith('/admin/')
  );
}

function sendJsonNotFound(res: ServerResponse): void {
  const body = '{"error":"not_found"}';
  res.writeHead(404, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

/** SPA 回退只用于“页面请求”：无扩展名的路径，或浏览器接受 text/html 的导航请求。 */
function wantsSpaFallback(pathname: string, req: IncomingMessage): boolean {
  if (path.posix.extname(pathname) === '') return true;
  return (headerValue(req.headers.accept) ?? '').toLowerCase().includes('text/html');
}

/**
 * 托管静态文件：仅 GET/HEAD；拒绝点文件与越界路径（含解码后的 `..`）；
 * 目录尝试 `index.html`；找不到时对页面请求回退 `index.html`，资源请求回 404。
 */
async function handleStaticRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  rootDir: string,
): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('allow', 'GET, HEAD');
    sendText(res, 405, 'method not allowed');
    return;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendText(res, 400, 'bad request');
    return;
  }
  if (pathname.includes('\0')) {
    sendText(res, 400, 'bad request');
    return;
  }
  const root = path.resolve(rootDir);
  const realRoot = await realpath(root).catch(() => null);
  if (realRoot === null) {
    sendText(res, 404, 'not found');
    return;
  }
  const relative = pathname.replace(/^\/+/, '');
  const segments = relative.split('/');
  if (segments.some((segment) => segment === '..' || segment.startsWith('.'))) {
    sendText(res, 404, 'not found');
    return;
  }
  let target = path.resolve(root, relative);
  if (target !== root && !target.startsWith(root + path.sep)) {
    sendText(res, 404, 'not found');
    return;
  }
  let info = await stat(target).catch(() => null);
  if (info !== null && info.isDirectory()) {
    target = path.join(target, 'index.html');
    info = await stat(target).catch(() => null);
  }
  if ((info === null || !info.isFile()) && wantsSpaFallback(pathname, req)) {
    target = path.join(root, 'index.html');
    info = await stat(target).catch(() => null);
  }
  if (info === null || !info.isFile()) {
    sendText(res, 404, 'not found');
    return;
  }
  // 符号链接解析后仍必须落在静态根目录内，防止 public/ 里的链接指向外部文件。
  const realTarget = await realpath(target).catch(() => null);
  if (
    realTarget === null ||
    (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep))
  ) {
    sendText(res, 404, 'not found');
    return;
  }
  if (res.destroyed || res.writableEnded) return;
  const filePath = realTarget;
  const relativePath = path.relative(realRoot, filePath).split(path.sep).join('/');
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'content-type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
    'content-length': String(info.size),
    'last-modified': info.mtime.toUTCString(),
    'cache-control': cacheControlFor(relativePath),
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(filePath);
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  // pipeline 在错误或客户端提前断开时同时销毁读流与响应，避免句柄泄漏；
  // 响应头已写出后的传输中断无内容可补救，静默收尾即可。
  await pipeline(stream, res).catch(() => {
    if (!res.destroyed) res.destroy();
  });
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
  const staticRoot =
    options.staticDir !== undefined && options.staticDir !== null && options.staticDir !== ''
      ? path.resolve(options.staticDir)
      : null;
  const timer = options.timer ?? systemTimer;
  const now = options.now ?? Date.now;
  const pushSender = options.pushSender;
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
      entry = {
        logic: new RelaySessionLogic({
          sid,
          timer,
          now,
          ...(pushSender === undefined ? {} : { pushSender }),
        }),
      };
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
      if (isBinary) {
        session.logic.onBinary(sock);
        return;
      }
      const pending = session.logic.onMessage(sock, rawDataToText(data));
      if (pending)
        void pending.catch(() => {
          // 推送处理已内部兜底；这里只防止未处理 rejection 影响进程。
        });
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
    if (url.pathname === '/ws' || url.pathname.startsWith('/ws/')) {
      const validation = validateWsRequest(req, url);
      if (!validation.ok) {
        sendText(res, validation.status, validation.message);
        return;
      }
      // 校验通过但没走到 upgrade 事件（例如缺少 Connection: Upgrade）：与 Worker 一致回 426。
      sendText(res, 426, 'websocket required');
      return;
    }
    if (isApiNamespace(url.pathname)) {
      // 与 apps/server 的配对模式宿主一致：/api、/admin 恒回 JSON 404（不落 SPA 回退）。
      sendJsonNotFound(res);
      return;
    }
    if (url.pathname === '/rpc') {
      // 只有密码模式宿主才有 /rpc 会话端点；中转宿主的非升级请求直接 404。
      sendText(res, 404, 'not found');
      return;
    }
    if (staticRoot !== null) {
      void handleStaticRequest(req, res, url, staticRoot).catch(() => {
        if (!res.headersSent) sendText(res, 500, 'internal error');
        else res.destroy();
      });
      return;
    }
    sendText(res, 404, 'not found');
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
