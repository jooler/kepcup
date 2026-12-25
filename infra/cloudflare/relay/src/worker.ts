/**
 * Worker 入口(设计 46 §4.3):`/ws/{sid}` 按 query `role=anchor|viewer` 路由到
 * RelaySession DO(idFromName = sid);`/healthz` 存活检查;`/api`、`/admin` 恒回
 * JSON 404,`/rpc` 回 404(配对模式语义,不落资产层的 SPA 回退);其余路径交给静态
 * 资产(PWA,SPA 回退)。wrangler.jsonc 的 `run_worker_first` 把 `/ws/*`、`/healthz`
 * 与上述 API 命名空间先交给脚本,其余资产请求不耗 Worker 调用。
 *
 * 滥用防护的 Worker 侧部分:每 isolate 的 per-IP 并发会话上限(内存 Map,
 * 不落盘、不记录 IP 本身——IP 只作为计数键存活于内存,见设计 §7)。
 */

import type { WorkerApnsEnv } from './apns';
import { RELAY_SESSION_ID_PATTERN } from './envelope';
import { IpSessionLimiter } from './ip-limiter';
import { RelaySession } from './relay-session';

export interface Env extends WorkerApnsEnv {
  /** `durable_objects` 绑定:每会话一个 RelaySession 实例。 */
  RELAY_SESSION: DurableObjectNamespace;
  /** `assets.binding`:Worker 侧兜底取静态资产。 */
  ASSETS: Fetcher;
}

/** 每 isolate 一份(模块级单例):Worker 无跨请求共享存储,这是尽力而为的上限。 */
const limiter = new IpSessionLimiter();

const WS_PATH = /^\/ws\/([^/]+)$/;

function textResponse(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * 认证 / 管理 API 命名空间:中转本体不提供这些路由(配对模式语义),必须回 404,
 * 不能落进资产层的 SPA 回退。否则 PWA 启动探测 `GET /api/auth/whoami` 会拿到
 * `200 index.html`,被误判成「账号密码服务器」而忽略 `#pair=`,界面停在「连接中」。
 * 与 infra/relay-node/src/server.ts 的 isApiNamespace 保持同一份路径集合与响应体。
 */
function isApiNamespace(pathname: string): boolean {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/admin' ||
    pathname.startsWith('/admin/')
  );
}

function jsonNotFound(): Response {
  return new Response('{"error":"not_found"}', {
    status: 404,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  });
}

/** Origin 缺省(非浏览器客户端)或与请求同源才放行;畸形 Origin 一律拒绝。 */
function sameOriginOrAbsent(request: Request, url: URL): boolean {
  const origin = request.headers.get('origin');
  if (origin === null) return true;
  try {
    return new URL(origin).host === url.host;
  } catch {
    return false;
  }
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/healthz') {
    return textResponse(200, 'ok');
  }
  const match = WS_PATH.exec(url.pathname);
  if (match) {
    // sid 必须匹配 ULID 形状(26 位 Crockford Base32):DO 按名字隔离,拒绝任意串
    const sid = match[1] ?? '';
    if (!RELAY_SESSION_ID_PATTERN.test(sid)) return textResponse(400, 'invalid session id');
    const role = url.searchParams.get('role');
    if (role !== 'anchor' && role !== 'viewer') {
      return textResponse(400, 'role must be anchor or viewer');
    }
    // CSWSH 防护(审查修复):任意网页都能让访客浏览器匿名开 viewer 连接,把第三
    // 方访客的 IP 拉进 per-IP 名额、制造 DO。viewer(PWA 同源页面)要求 Origin
    // 缺省(Node 客户端)或与请求同源;anchor 是桌面 Node 外连,本就不带 Origin,
    // 且 sid 不可猜,不额外限制。
    if (role === 'viewer' && !sameOriginOrAbsent(request, url)) {
      return textResponse(403, 'cross-origin viewer connections are not allowed');
    }
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return textResponse(426, 'websocket required');
    }
    // per-IP 并发会话上限:IP 只作内存计数键,不写日志、不传给 DO;同 sid 重连幂等续期
    const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
    if (!limiter.acquire(ip, sid)) {
      return textResponse(429, 'too many sessions from this address');
    }
    const id = env.RELAY_SESSION.idFromName(sid);
    return env.RELAY_SESSION.get(id).fetch(request);
  }
  // 配对模式宿主没有 /api、/admin、/rpc:显式 404,不落 ASSETS 的 SPA 回退。
  if (isApiNamespace(url.pathname)) return jsonNotFound();
  if (url.pathname === '/rpc') return textResponse(404, 'not found');
  // 兜底:正常配置下其他路径由资产层直接服务,不进脚本;进到这里也原样交给 ASSETS
  return env.ASSETS.fetch(request);
}

export default {
  fetch: handleRequest,
};

/** wrangler 从入口模块发现 DO 类。 */
export { RelaySession };
