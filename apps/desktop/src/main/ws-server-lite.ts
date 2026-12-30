import { createHash } from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { REAL_BROWSER_ALLOWED_EXTENSION_ORIGINS } from '@kepcup/shared';

/**
 * 最小本地 WebSocket 服务端（RFC 6455，文本帧即可）：真实浏览器扩展 ↔ 桌面主进程
 * 的本地 relay 专用（docs/design/69-real-browser-driver.md）。
 *
 * 不引入 ws 依赖：只实现升级握手、掩码解析、分片重组、ping/pong、close 与 4 MiB
 * 消息上限（足够扩展回传 AX 树 / 截图基准）。只监听 127.0.0.1，并拒绝非本机来源
 * 与 HTTP(S) 网页 Origin（任何网页都能连 localhost，纵深防御）。Origin 必须精确
 * 命中已知扩展白名单（侧载 / Edge 商店版）；无 Origin 的连接同样拒绝。鉴权由上层
 * RealBrowserRelay 的一次性配对码 / 持久令牌 / 公钥签名握手负责。
 */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const LITE_WS_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const LITE_WS_MAX_FRAME_BYTES = LITE_WS_MAX_MESSAGE_BYTES;

export interface LiteWsConnection {
  /** 对端地址（已规范化为 ::1 / 127.0.0.1）。 */
  readonly remoteAddress: string;
  /** 发送一条文本消息；连接已关 / 发送缓冲满时返回 false。 */
  sendText(text: string): boolean;
  /** 主动关闭（1000 正常 / 自定义码），幂等。 */
  close(code?: number, reason?: string): void;
  /** 连接关闭时回调一次。 */
  onClose(listener: (code: number) => void): void;
  /** 收到文本消息（完整帧 / 重组后的消息）。 */
  onMessage(listener: (text: string) => void): void;
}

export interface LiteWsServerOptions {
  /** 仅测试可注入；生产固定 127.0.0.1。 */
  host?: string;
  /** 收到升级连接（已通过 loopback 与 Origin 检查）。 */
  onConnection: (connection: LiteWsConnection) => void;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  const normalized = address
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/u, '');
  if (normalized === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(normalized);
}

/**
 * 是否允许的 WS 连接来源：只接受精确命中白名单的已知扩展 Origin
 * （侧载 `dadnflioflaefjdeafmlbojpdpffojij` 与 Edge 商店版 `peaepahlajfkekkckhfpdmokmnaomnjg`）；
 * 无 Origin、任意其它扩展、普通网页（http/https）一律拒绝。
 */
export function isAllowedWsOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin.length === 0) return false;
  return REAL_BROWSER_ALLOWED_EXTENSION_ORIGINS.has(origin.trim().toLowerCase());
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

class Connection implements LiteWsConnection {
  readonly remoteAddress: string;
  readonly #socket: Duplex;
  #buffer = Buffer.alloc(0);
  #closed = false;
  #closeNotified = false;
  #fragments: Buffer[] = [];
  #fragmentOpcode: number | null = null;
  #messageListeners: Array<(text: string) => void> = [];
  #closeListeners: Array<(code: number) => void> = [];

  constructor(socket: Duplex, remoteAddress: string) {
    this.#socket = socket;
    this.remoteAddress = remoteAddress;
    socket.on('data', (chunk: Buffer) => this.#onData(chunk));
    socket.on('error', () => this.close(1006));
    socket.on('close', () => this.#notifyClose(1006));
    socket.on('end', () => this.#notifyClose(1006));
  }

  sendText(text: string): boolean {
    if (this.#closed || this.#socket.destroyed) return false;
    const frame = encodeFrame(0x1, Buffer.from(text, 'utf8'));
    try {
      return this.#socket.write(frame);
    } catch {
      return false;
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      const payload = Buffer.alloc(2 + Buffer.byteLength(reason, 'utf8'));
      payload.writeUInt16BE(code, 0);
      payload.write(reason, 2, 'utf8');
      this.#socket.end(encodeFrame(0x8, payload));
    } catch {
      this.#socket.destroy();
    }
    this.#notifyClose(code);
  }

  onClose(listener: (code: number) => void): void {
    this.#closeListeners.push(listener);
  }

  onMessage(listener: (text: string) => void): void {
    this.#messageListeners.push(listener);
  }

  #notifyClose(code: number): void {
    if (this.#closeNotified) return;
    this.#closeNotified = true;
    this.#closed = true;
    for (const listener of this.#closeListeners) {
      try {
        listener(code);
      } catch {
        // listener errors never break the socket.
      }
    }
  }

  #emitText(text: string): void {
    for (const listener of this.#messageListeners) {
      try {
        listener(text);
      } catch {
        // 上层处理异常不影响读循环。
      }
    }
  }

  #onData(chunk: Buffer): void {
    if (this.#closed) return;
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      const parsed = this.#parseFrame();
      if (parsed === 'need-more') return;
      if (parsed === 'error') return;
      if (parsed === 'frame') {
        if (!this.#handleFrame()) return;
        continue;
      }
      return;
    }
  }

  /** 从缓冲区读一个完整帧（按 RFC 要求客户端帧必须带掩码）。 */
  #parseFrame(): 'need-more' | 'error' | 'frame' {
    const buffer = this.#buffer;
    if (buffer.length < 2) return 'need-more';
    const first = buffer[0] ?? 0;
    const second = buffer[1] ?? 0;
    const fin = (first & 0x80) !== 0;
    if ((first & 0x70) !== 0) {
      this.close(1002, 'reserved bits');
      return 'error';
    }
    const opcode = first & 0x0f;
    if (
      opcode !== 0x0 &&
      opcode !== 0x1 &&
      opcode !== 0x2 &&
      opcode !== 0x8 &&
      opcode !== 0x9 &&
      opcode !== 0xa
    ) {
      this.close(1002, 'unsupported opcode');
      return 'error';
    }
    const isControl = opcode >= 0x8;
    if (isControl && !fin) {
      this.close(1002, 'fragmented control frame');
      return 'error';
    }
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < offset + 2) return 'need-more';
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length < offset + 8) return 'need-more';
      const big = buffer.readBigUInt64BE(offset);
      if (big > BigInt(LITE_WS_MAX_FRAME_BYTES)) {
        this.close(1009, 'message too large');
        return 'error';
      }
      length = Number(big);
      offset += 8;
    }
    if (isControl && length > 125) {
      this.close(1002, 'control frame too large');
      return 'error';
    }
    if (length > LITE_WS_MAX_FRAME_BYTES) {
      this.close(1009, 'message too large');
      return 'error';
    }
    if (!masked) {
      // 客户端帧必须掩码（RFC 6455 §5.1）。
      this.close(1002, 'unmasked frame');
      return 'error';
    }
    if (buffer.length < offset + 4 + length) return 'need-more';
    const mask = buffer.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.alloc(length);
    for (let i = 0; i < length; i += 1) {
      payload[i] = (buffer[offset + i] ?? 0) ^ (mask[i % 4] ?? 0);
    }
    this.#buffer = buffer.subarray(offset + length);
    this.#lastFrame = { fin, opcode, payload };
    return 'frame';
  }

  #lastFrame: { fin: boolean; opcode: number; payload: Buffer } | null = null;

  /** 处理解析好的一帧；返回 false 表示连接已停止。 */
  #handleFrame(): boolean {
    const frame = this.#lastFrame;
    if (frame === null) return false;
    const { fin, opcode, payload } = frame;
    if (opcode === 0x8) {
      // close
      this.close(1000);
      return false;
    }
    if (opcode === 0x9) {
      // ping → pong
      if (!this.#closed && !this.#socket.destroyed) {
        try {
          this.#socket.write(encodeFrame(0xa, payload));
        } catch {
          this.close(1006);
        }
      }
      return true;
    }
    if (opcode === 0xa) return true; // pong
    if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
      if (opcode !== 0x0) {
        this.#fragmentOpcode = opcode;
        this.#fragments = [];
      }
      if (this.#fragmentOpcode === null) {
        this.close(1002, 'unexpected continuation');
        return false;
      }
      this.#fragments.push(payload);
      const total = this.#fragments.reduce((sum, part) => sum + part.length, 0);
      if (total > LITE_WS_MAX_MESSAGE_BYTES) {
        this.close(1009, 'message too large');
        return false;
      }
      if (!fin) return true;
      const message = Buffer.concat(this.#fragments);
      const isText = this.#fragmentOpcode === 0x1;
      this.#fragments = [];
      this.#fragmentOpcode = null;
      if (isText) this.#emitText(message.toString('utf8'));
      return true;
    }
    // 其他 opcode（binary 等不需要）：忽略但保持连接。
    return true;
  }
}

export class LocalWsServer {
  #server: http.Server | null = null;
  #port = 0;
  readonly #sockets = new Set<Duplex>();
  readonly #options: LiteWsServerOptions;

  constructor(options: LiteWsServerOptions) {
    this.#options = options;
  }

  get port(): number {
    return this.#port;
  }

  get listening(): boolean {
    return this.#server !== null;
  }

  /** 在指定端口开始监听（0 = 系统分配随机端口）；端口被占用时 reject。 */
  async start(port = 0): Promise<number> {
    if (this.#server !== null) return this.#port;
    const server = http.createServer((_req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    });
    server.on('upgrade', (request, socket) => {
      this.#handleUpgrade(request, socket);
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, this.#options.host ?? '127.0.0.1');
    });
    const address = server.address();
    this.#port = typeof address === 'object' && address !== null ? address.port : 0;
    this.#server = server;
    return this.#port;
  }

  async close(): Promise<void> {
    await this.stop();
  }

  /** 停止监听并断开现有连接，之后可以再次 start()（供 resetPairing「停止监听」使用）。 */
  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    this.#port = 0;
    if (server === null) return;
    const closed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    // Node 的 closeAllConnections 不覆盖升级成 WebSocket 的 socket：逐个销毁。
    server.closeAllConnections?.();
    for (const socket of this.#sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    this.#sockets.clear();
    await closed;
  }

  #handleUpgrade(request: http.IncomingMessage, socket: Duplex): void {
    const reject = (status: number, text: string): void => {
      try {
        socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
      } catch {
        // ignore
      }
      socket.destroy();
    };
    this.#sockets.add(socket);
    socket.once('close', () => this.#sockets.delete(socket));
    const remote = request.socket.remoteAddress;
    if (!isLoopbackAddress(remote)) {
      reject(403, 'Forbidden');
      return;
    }
    if (!isAllowedWsOrigin(request.headers.origin)) {
      reject(403, 'Forbidden');
      return;
    }
    const key = request.headers['sec-websocket-key'];
    const version = request.headers['sec-websocket-version'];
    if (typeof key !== 'string' || version !== '13') {
      reject(400, 'Bad Request');
      return;
    }
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    } catch {
      socket.destroy();
      return;
    }
    const connection = new Connection(
      socket,
      (remote ?? '127.0.0.1').toLowerCase().replace(/^::ffff:/u, ''),
    );
    this.#options.onConnection(connection);
  }
}
