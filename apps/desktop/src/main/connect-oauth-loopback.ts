import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * KepCup Connect 第三方登录（桌面端 loopback OAuth）本地回调服务。
 *
 * - 固定监听 `127.0.0.1:53682`，路径 `/callback`（服务端 / 各 OAuth 开发者后台按
 *   这个地址登记，不得改动）。
 * - 只接收一次回调：读取 `code` / `state`（或第三方返回的 `error` /
 *   `error_description`），向浏览器返回一个简单的「可以回到 KepCup 了」页面，然后把
 *   参数交给主进程继续换取令牌。
 * - 超时 / 取消 / 关闭时都会清掉定时器与监听，使端口立即可复用。
 */

export const CONNECT_OAUTH_PORT = 53682;
export const CONNECT_OAUTH_CALLBACK_PATH = '/callback';
export const CONNECT_OAUTH_REDIRECT_URI = `http://127.0.0.1:${CONNECT_OAUTH_PORT}${CONNECT_OAUTH_CALLBACK_PATH}`;

export interface ConnectOAuthCallbackParams {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

export type ConnectOAuthLoopbackOutcome =
  | { kind: 'callback'; params: ConnectOAuthCallbackParams }
  | { kind: 'timeout' }
  | { kind: 'cancelled' };

export interface ConnectOAuthLoopbackWaitOptions {
  timeoutMs: number;
  signal: AbortSignal;
}

export interface ConnectOAuthLoopbackServer {
  wait(options: ConnectOAuthLoopbackWaitOptions): Promise<ConnectOAuthLoopbackOutcome>;
  close(): Promise<void>;
}

export interface ConnectOAuthLoopbackFactoryOptions {
  port: number;
  callbackPath: string;
  log?: (message: string, error?: unknown) => void;
}

/**
 * 创建 loopback 回调服务。默认用真实 HTTP 服务；测试注入 fake 以免占用固定端口。
 * 返回的 Promise 在 `listening` 后 resolve（先监听再打开浏览器，避免回调丢失）；
 * 端口被占用等监听错误以原 Error（带 `code: 'EADDRINUSE'`）reject。
 */
export type ConnectOAuthLoopbackFactory = (
  options: ConnectOAuthLoopbackFactoryOptions,
) => Promise<ConnectOAuthLoopbackServer>;

const CALLBACK_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>KepCup Connect</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: #f6f7f9; color: #1f2328; }
  main { max-width: 420px; padding: 32px; border-radius: 12px; background: #fff;
    box-shadow: 0 8px 30px rgba(0, 0, 0, 0.08); text-align: center; }
  h1 { margin: 0 0 12px; font-size: 20px; }
  p { margin: 0; font-size: 14px; color: #57606a; line-height: 1.6; }
</style>
</head>
<body>
<main>
  <h1>可以回到 KepCup 了</h1>
  <p>授权已完成，请关闭此页面并返回 KepCup 桌面端。</p>
</main>
</body>
</html>`;

function readCallbackParams(url: URL): ConnectOAuthCallbackParams {
  const params: ConnectOAuthCallbackParams = {};
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const error = url.searchParams.get('error');
  const errorDescription = url.searchParams.get('error_description');
  if (code !== null) params.code = code;
  if (state !== null) params.state = state;
  if (error !== null) params.error = error;
  if (errorDescription !== null) params.errorDescription = errorDescription;
  return params;
}

export function createHttpLoopbackServer(
  options: ConnectOAuthLoopbackFactoryOptions,
): Promise<ConnectOAuthLoopbackServer> {
  const { port, callbackPath, log } = options;
  return new Promise((resolve, reject) => {
    let pendingSettle: ((outcome: ConnectOAuthLoopbackOutcome) => void) | null = null;
    let closed = false;
    let listening = false;

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }
      if (req.method !== 'GET' || url.pathname !== callbackPath) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const params = readCallbackParams(url);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(CALLBACK_PAGE_HTML);
      if (pendingSettle !== null) {
        const settle = pendingSettle;
        pendingSettle = null;
        settle({ kind: 'callback', params });
      }
    });

    const closeServer = (): Promise<void> =>
      new Promise((resolveClose) => {
        closed = true;
        if (pendingSettle !== null) {
          const settle = pendingSettle;
          pendingSettle = null;
          settle({ kind: 'cancelled' });
        }
        if (!listening) {
          resolveClose();
          return;
        }
        listening = false;
        try {
          server.closeAllConnections?.();
        } catch {
          // 忽略：不同 Node 版本可用性不同。
        }
        try {
          server.close(() => resolveClose());
        } catch (error) {
          log?.('关闭 Connect OAuth 本地回调服务失败', error);
          resolveClose();
        }
      });

    const loopback: ConnectOAuthLoopbackServer = {
      wait: ({ timeoutMs, signal }) =>
        new Promise<ConnectOAuthLoopbackOutcome>((resolveWait) => {
          if (closed) {
            resolveWait({ kind: 'cancelled' });
            return;
          }
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const onAbort = (): void => settle({ kind: 'cancelled' });
          const settle = (outcome: ConnectOAuthLoopbackOutcome): void => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            if (pendingSettle === settle) pendingSettle = null;
            resolveWait(outcome);
          };
          pendingSettle = settle;
          if (signal.aborted) {
            settle({ kind: 'cancelled' });
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => settle({ kind: 'timeout' }), timeoutMs);
        }),
      close: closeServer,
    };

    server.once('error', (error) => {
      if (!listening) {
        reject(error);
        return;
      }
      log?.('Connect OAuth 本地回调服务出错', error);
    });
    server.listen(port, '127.0.0.1', () => {
      listening = true;
      resolve(loopback);
    });
  });
}
