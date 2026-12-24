import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import {
  HELPER_REQUEST_MAX_CHARS,
  HELPER_RESPONSE_MAX_CHARS,
  HelperProtocolError,
  POWER_HELPER_SOCKET_PATH,
  parseHelperResponseLine,
  type HelperRequest,
  type HelperResponse,
} from './protocol.js';

/**
 * 电源 helper 的 Unix domain socket 客户端（docs/design/70-macos-power-helper.md）。
 * 纯 Node 网络调用：不经过 shell，不弹任何对话框。
 */

export type HelperClientErrorCode =
  'HELPER_UNAVAILABLE' | 'HELPER_TIMEOUT' | 'HELPER_INVALID_RESPONSE';

export class HelperClientError extends Error {
  constructor(
    readonly code: HelperClientErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'HelperClientError';
  }
}

export interface HelperRequestOptions {
  socketPath?: string;
  timeoutMs?: number;
}

export interface PowerHelperClient {
  request(request: HelperRequest, options?: HelperRequestOptions): Promise<HelperResponse>;
}

const UNAVAILABLE_ERRNO = new Set(['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM', 'ENOTSOCK']);

/** 默认实现：连接本机 Unix domain socket，发一行 JSON，等一行 JSON。 */
export function createSocketHelperClient(
  defaultSocketPath: string = POWER_HELPER_SOCKET_PATH,
): PowerHelperClient {
  return {
    request(request, options = {}) {
      const socketPath = options.socketPath ?? defaultSocketPath;
      const timeoutMs = options.timeoutMs ?? 3000;
      return new Promise<HelperResponse>((resolve, reject) => {
        let settled = false;
        let buffer = '';
        let timer: ReturnType<typeof setTimeout> | null = null;
        const socket = connect({ path: socketPath });
        socket.setEncoding('utf8');

        const finish = (action: () => void): void => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          socket.removeAllListeners();
          socket.destroy();
          action();
        };

        timer = setTimeout(() => {
          finish(() => {
            reject(
              new HelperClientError('HELPER_TIMEOUT', `电源 helper 在 ${timeoutMs}ms 内未响应`),
            );
          });
        }, timeoutMs);

        socket.on('connect', () => {
          let line: string;
          try {
            line = JSON.stringify(request);
          } catch {
            finish(() => {
              reject(
                new HelperClientError('HELPER_INVALID_RESPONSE', '无法序列化电源 helper 请求'),
              );
            });
            return;
          }
          if (line.length > HELPER_REQUEST_MAX_CHARS) {
            finish(() => {
              reject(new HelperClientError('HELPER_INVALID_RESPONSE', '电源 helper 请求过大'));
            });
            return;
          }
          socket.write(`${line}\n`);
        });

        socket.on('data', (chunk: string) => {
          buffer += chunk;
          if (buffer.length > HELPER_RESPONSE_MAX_CHARS) {
            finish(() => {
              reject(new HelperClientError('HELPER_INVALID_RESPONSE', '电源 helper 响应过大'));
            });
            return;
          }
          const newline = buffer.indexOf('\n');
          if (newline < 0) return;
          const line = buffer.slice(0, newline).trim();
          let parsed: HelperResponse;
          try {
            parsed = parseHelperResponseLine(line);
          } catch (error) {
            const message =
              error instanceof HelperProtocolError ? error.message : '电源 helper 响应无法解析';
            finish(() => {
              reject(new HelperClientError('HELPER_INVALID_RESPONSE', message));
            });
            return;
          }
          if (parsed.id !== request.id) {
            finish(() => {
              reject(
                new HelperClientError('HELPER_INVALID_RESPONSE', '电源 helper 响应 id 不匹配'),
              );
            });
            return;
          }
          finish(() => resolve(parsed));
        });

        socket.on('error', (error: NodeJS.ErrnoException) => {
          const errno = error.code ?? '';
          const message = UNAVAILABLE_ERRNO.has(errno)
            ? `电源 helper 未运行或未安装（${errno}）`
            : `无法连接电源 helper（${errno || error.message}）`;
          finish(() => reject(new HelperClientError('HELPER_UNAVAILABLE', message)));
        });

        socket.on('close', () => {
          finish(() => {
            reject(new HelperClientError('HELPER_UNAVAILABLE', '电源 helper 关闭连接且未返回响应'));
          });
        });
      });
    },
  };
}

/** 生成请求对象（固定字段白名单）。 */
export function createHelperRequest(
  action: HelperRequest['action'],
  delaySeconds?: number,
): HelperRequest {
  return {
    id: randomUUID(),
    action,
    ...(delaySeconds !== undefined ? { delaySeconds } : {}),
  };
}
