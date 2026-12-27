import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket as NetSocket } from 'node:net';
import { MEMBER_RPC_MAX_FRAME_BYTES, teamEventSchemas } from '@kepcup/shared';

/**
 * T7 步骤 1（62.08 §3 / T7 §2「团队连接走主进程桥接」）：融合视图的团队 WS 桥。
 *
 * 每个已连接服务器一条连接 = 主进程侧 WebSocket + 一对 MessagePort：
 * port1 留主进程转发帧，port2 经 `webContents.postMessage('team-port', {serverHash},
 * [port2])` 交给渲染层——与本机 core 的 MessagePort 通道（index.ts sendAppPort）
 * 同构，协议帧就是 birpc JSON（member-hub 的 transport 同款：对象 ↔ JSON 字符串），
 * 渲染层可直接复用 `domPortToTransport`。桌面渲染层 CSP 的 connect-src 只允许
 * localhost，团队连接由主进程代持，不放宽 CSP；token 不出主进程。
 *
 * 重连：WS 意外关闭 → 指数退避；每次重试前先 `GET /api/auth/whoami`（Bearer）探测：
 * 200 → 重连，401/403 → `unauthenticated`（不自动重试，等用户重新 login），其它 /
 * 网络错误 → 继续退避重试；连续 UNREACHABLE_AFTER_ATTEMPTS 次失败 → `unreachable`
 * （UI 显示「服务器不可用」，重试继续但不闪烁状态，服务器恢复后自愈回 connected）。
 * 主动 disconnect / 服务器 remove 时关 WS、关双侧 port、状态 idle。
 *
 * 本模块不 import electron：MessageChannelMain 与 webContents 经构造注入（测试用
 * fake），不触碰应用单例。
 *
 * WS 客户端为手写的最小 RFC 6455 实现（`openTeamSocket`，基于 node:http 的
 * `Upgrade` 握手 + socket 上的帧编解码）。不用 Node / Electron 的全局 `WebSocket`：
 * 它遵循浏览器 API，构造器不接受任何自定义头（实测 Node 24 与 Electron 45 的
 * undici 实现都会静默忽略第三参 options，URL userinfo 也不产生 Authorization 头），
 * 而 member-hub 的鉴权只认 `Authorization: Bearer` 或会话 cookie 头、并明确拒绝
 * URL 查询串里的 token——全局 WebSocket 在主进程进程无法完成带 Bearer 的握手。
 * 也不再引入 `ws` 依赖（任务书禁止新增依赖）；此处约 250 行只实现文本帧 + 控制帧，
 * 头部完全可控。
 */

/** 握手等待上限（服务器不可达 / 不回 101 时不要挂死）。 */
const HANDSHAKE_TIMEOUT_MS = 15_000;
/** 空闲看门狗：服务端每 30s ping（member-hub WS_PING_INTERVAL_MS），3 个周期无任何入站帧即判死连接。 */
const IDLE_TIMEOUT_MS = 90_000;
/** 主动 close 后等待对端回 close 的宽限。 */
const CLOSE_GRACE_MS = 3_000;
/**
 * 连续失败多少次后置 `unreachable`（UI 显示「服务器不可用」而非永远的
 * 「连接中」）：前 3 次（~0s / 1s / 3s，指数退避）照常报 connecting / error
 * ——这是「正在试」的诚实窗口；此后进入稳态 unreachable，重试继续但不再
 * 翻回 connecting（不闪标签），握手成功才回到 connected（自愈无需用户干预）。
 */
const UNREACHABLE_AFTER_ATTEMPTS = 3;

/**
 * outboundQueue 的兜底约束：它只服务「端口已交付、WS 握手中」的短窗口（渲染层
 * 对 reconnecting / unreachable 的调用会就地快速失败，正常不再入队）。这里仍
 * 给每帧带入队时刻并限容量——渲染层语义漂移或竞态窗口漏进来的帧，超龄 / 超量
 * 即丢弃，不陈旧重放、不无界占内存。
 */
const OUTBOUND_QUEUE_TTL_MS = 60_000;
const OUTBOUND_QUEUE_MAX_FRAMES = 200;

/** 主进程侧 request() 的默认超时（单服务器失败 / 无响应时尽快降级）。 */
const REQUEST_TIMEOUT_MS = 8_000;

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// ---------------------------------------------------------------------------
// 最小 RFC 6455 客户端（客户端→服务端帧一律掩码；只发文本帧）
// ---------------------------------------------------------------------------

export interface TeamSocketHandlers {
  onText(text: string): void;
  onClose(code: number | null, reason: string): void;
}

export interface TeamSocket {
  /** 发一条文本帧（连接已关闭时静默丢弃——桥的重连负责恢复）。 */
  send(text: string): void;
  /** 发 close 帧并结束 TCP（幂等）。 */
  close(code?: number, reason?: string): void;
  /** 挂事件回调（onText / onClose）；连接在 resolve 之后、on 之前的入站帧会先排队。 */
  on(handlers: TeamSocketHandlers): void;
}

/** 握手被服务器以普通 HTTP 状态拒绝（member-hub：401 未认证 / 503 超限）。 */
export class TeamSocketHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`team socket handshake rejected: HTTP ${status}`);
    this.name = 'TeamSocketHttpError';
    this.status = status;
  }
}

export type OpenTeamSocket = (url: string, headers: Record<string, string>) => Promise<TeamSocket>;

/**
 * 连 `{url}/rpc` 形态的 WebSocket 端点。`url` 是完整 ws(s) URL；也接受 http(s)
 * ——主进程桥持有的服务器地址是 http(s)，这里统一换成 ws(s) 再握手，避免调用方
 * 各自记一套协议。`headers` 会原样进入 Upgrade 请求头（主进程桥用它传
 * `Authorization: Bearer <token>`——Origin 头不需要：member-hub 只对 cookie 握手
 * 校验同源，Bearer 路径跳过）。
 */
export const openTeamSocket: OpenTeamSocket = (url, headers) =>
  new Promise<TeamSocket>((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error(`team socket url invalid: ${url}`));
      return;
    }
    if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
    else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      reject(new Error(`team socket url must be ws(s):// or http(s)://: ${url}`));
      return;
    }
    const secure = parsed.protocol === 'wss:';
    const key = randomBytes(16).toString('base64');
    const req = (secure ? httpsRequest : httpRequest)({
      host: parsed.hostname,
      port: parsed.port || (secure ? 443 : 80),
      path: parsed.pathname + parsed.search,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': key,
        ...headers,
      },
    });
    req.setTimeout(HANDSHAKE_TIMEOUT_MS, () => {
      req.destroy(new Error('team socket handshake timeout'));
    });
    req.on('upgrade', (res, socket, head) => {
      // upgrade 回调的类型给 Duplex；运行时对象是 net.Socket（setTimeout 在其上）。
      const netSocket = socket as NetSocket;
      const accept = res.headers['sec-websocket-accept'];
      if (
        accept !==
        createHash('sha1')
          .update(key + WS_GUID)
          .digest('base64')
      ) {
        netSocket.destroy();
        reject(new Error('team socket handshake: bad Sec-WebSocket-Accept'));
        return;
      }
      req.setTimeout(0);
      resolve(createSocket(netSocket, head));
    });
    req.on('response', (res) => {
      req.destroy();
      reject(new TeamSocketHttpError(res.statusCode ?? 0));
    });
    req.on('error', (error) => reject(error));
    req.end();
  });

/** 客户端帧编码：FIN=1、指定 opcode、payload 掩码（RFC 6455 §5.3）。 */
function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i]! ^ mask[i & 3]!;
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, mask, masked]);
}

function utf8Text(code: number, reason: string): string {
  return `${code}${reason === '' ? '' : ` ${reason}`}`;
}

function createSocket(socket: NetSocket, head: Buffer): TeamSocket {
  let open = true;
  let closeSent = false;
  let handlers: TeamSocketHandlers | null = null;
  const pendingTexts: string[] = [];
  /** handlers 挂上之前收到的 close（head 里就可能带 close 帧）——on() 时补投。 */
  let pendingClose: { code: number | null; reason: string } | null = null;
  let buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  /** 分片消息累积（服务端可分片；只在 FIN 时整体解码，避免拆开多字节 UTF-8）。 */
  let fragments: Buffer[] | null = null;

  const armIdleWatchdog = (): void => {
    socket.setTimeout(IDLE_TIMEOUT_MS);
    socket.once('timeout', () => {
      // 服务器周期 ping 之下长时间无入站帧 = 死连接（对端 NAT 超时 / 半开）。走 close
      // 路径触发桥的重连；1006 = 异常关闭（未收到 close 帧）。
      socket.destroy();
    });
  };
  armIdleWatchdog();

  const emitClose = (code: number | null, reason: string): void => {
    if (!open) return;
    open = false;
    socket.setTimeout(0);
    if (handlers !== null) {
      handlers.onClose(code, reason);
      handlers = null;
    } else {
      pendingClose = { code, reason };
    }
  };

  const failProtocol = (code: number, reason: string): void => {
    if (!open) return;
    if (!closeSent) {
      closeSent = true;
      socket.write(
        encodeClientFrame(
          0x8,
          Buffer.concat([Buffer.from([code >> 8, code & 0xff]), Buffer.from(reason, 'utf8')]),
        ),
      );
    }
    socket.destroy();
    emitClose(code, reason);
  };

  const deliver = (payload: Buffer): void => {
    if (handlers !== null) handlers.onText(payload.toString('utf8'));
    else pendingTexts.push(payload.toString('utf8'));
  };

  const parseFrame = (): void => {
    while (open) {
      if (buffer.length < 2) return;
      const b0 = buffer[0]!;
      const b1 = buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      // 服务端→客户端帧不得掩码；RSV 必须为 0（不协商扩展，member-hub 的 ws 不会带）。
      if (masked || rsv !== 0) {
        failProtocol(1002, 'protocol error');
        return;
      }
      if (opcode >= 0x8) {
        // 控制帧：FIN 必须 1、payload ≤125。
        if (!fin || length > 125) {
          failProtocol(1002, 'protocol error');
          return;
        }
      } else if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(MEMBER_RPC_MAX_FRAME_BYTES)) {
          failProtocol(1009, 'frame too large');
          return;
        }
        length = Number(big);
        offset = 10;
      }
      if (length > MEMBER_RPC_MAX_FRAME_BYTES) {
        failProtocol(1009, 'frame too large');
        return;
      }
      if (buffer.length < offset + length) return;
      const payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);

      if (opcode === 0x1 || opcode === 0x2) {
        if (opcode === 0x2) {
          // 桥只承载 birpc JSON 文本帧；二进制帧按不支持数据处理。
          failProtocol(1003, 'binary frames unsupported');
          return;
        }
        if (fragments !== null) {
          failProtocol(1002, 'unexpected new data frame during fragmentation');
          return;
        }
        if (fin) deliver(payload);
        else fragments = [payload];
        continue;
      }
      if (opcode === 0x0) {
        if (fragments === null) {
          failProtocol(1002, 'continuation without start');
          return;
        }
        fragments.push(payload);
        const total = fragments.reduce((sum, part) => sum + part.length, 0);
        if (total > MEMBER_RPC_MAX_FRAME_BYTES) {
          failProtocol(1009, 'message too large');
          return;
        }
        if (fin) {
          const whole = Buffer.concat(fragments);
          fragments = null;
          deliver(whole);
        }
        continue;
      }
      if (opcode === 0x9) {
        // ping → 回 pong（带原 payload）。
        socket.write(encodeClientFrame(0xa, Buffer.from(payload)));
        continue;
      }
      if (opcode === 0xa) continue; // pong：看门狗已因入站数据重置。
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (!closeSent) {
          closeSent = true;
          // close 握手（§5.5.1）：回显对端的 code；1 字节 close 载荷是对端协议
          // 错误（close 载荷只允许 0 或 ≥2 字节）——回空载荷，不把非法长度传回去。
          socket.write(
            encodeClientFrame(0x8, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0)),
          );
        }
        socket.end();
        emitClose(code, reason);
        return;
      }
      failProtocol(1002, `unknown opcode ${opcode}`);
      return;
    }
  };

  socket.on('data', (chunk: Buffer) => {
    if (!open) return;
    socket.setTimeout(IDLE_TIMEOUT_MS); // 任何入站字节都重置空闲看门狗。
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
    parseFrame();
  });
  socket.on('error', () => {
    // error 之后必有 close；close 统一收口。
  });
  socket.on('close', () => emitClose(1006, ''));

  // 握手 head 里可能已经带了首帧（服务端紧跟着 101 立即发 close / ping）——立即解析。
  parseFrame();

  return {
    send(text) {
      if (!open) return;
      socket.write(encodeClientFrame(0x1, Buffer.from(text, 'utf8')));
    },
    close(code = 1000, reason = '') {
      if (!open || closeSent) return;
      closeSent = true;
      socket.write(
        encodeClientFrame(
          0x8,
          Buffer.concat([
            Buffer.from([code >> 8, code & 0xff]),
            Buffer.from(reason.slice(0, 100), 'utf8'),
          ]),
        ),
      );
      socket.end();
      // 对端不回 close 帧时兜底回收（半开 TCP 不能挡住 close 语义）。
      const guard = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS);
      guard.unref?.();
    },
    on(next) {
      if (!open) {
        // 已关闭（close 帧在 head 里就到了）：直接补投终态。
        const close = pendingClose ?? { code: 1006 as number | null, reason: '' };
        pendingClose = null;
        next.onClose(close.code, close.reason);
        return;
      }
      handlers = next;
      if (pendingTexts.length > 0 && handlers !== null) {
        const drained = [...pendingTexts];
        pendingTexts.length = 0;
        for (const text of drained) handlers.onText(text);
      }
      if (pendingClose !== null && handlers !== null) {
        const close = pendingClose;
        pendingClose = null;
        handlers.onClose(close.code, close.reason);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 桥：MessagePort ↔ WS 帧转发 + 断线重连
// ---------------------------------------------------------------------------

/** 主进程侧端口的最小结构面（MessagePortMain 的子集，测试用 fake）。 */
export interface BridgePortLike {
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  /** MessagePortMain 在 start() 前不投递消息；fake 可缺省。 */
  start?(): void;
  postMessage(message: unknown): void;
  close(): void;
}

export interface BridgeChannel {
  port1: BridgePortLike;
  port2: BridgePortLike;
}

export type TeamConnectionStatus =
  'idle' | 'connecting' | 'connected' | 'unauthenticated' | 'error' | 'unreachable';

/** whoami 探测结果：ok = 继续；unauthenticated = 401/403，终态不再重试；error = 继续。 */
type ProbeResult = 'ok' | 'unauthenticated' | 'error';

/** 排队帧（带入队时刻：冲放时丢弃超龄帧，只保留握手窗口内的短龄帧）。 */
interface QueuedFrame {
  data: unknown;
  queuedAt: number;
}

interface BridgeConnection {
  serverHash: string;
  url: string;
  token: string;
  socket: TeamSocket | null;
  port1: BridgePortLike | null;
  /** WS 打开前渲染层发来的帧（open 后按序冲掉；超龄帧丢弃）。 */
  outboundQueue: QueuedFrame[];
  /** 连续失败次数（成功连接后清零）；指数退避的指数。 */
  attempts: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  /** 用户 disconnect / remove：停止一切重试。 */
  stopped: boolean;
  /** 上次上报的状态（相邻重复不重报，减少渲染层事件噪音）。 */
  lastStatus: TeamConnectionStatus | null;
  /** 主进程侧在途请求：响应帧在 onText 拦截并回填，不再转给渲染层。 */
  pending: Map<
    string,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  /** request() 等待 WS 就绪的等待者（握手成功 / 连接中止时唤醒）。 */
  waiters: Set<{ resolve(): void; reject(error: Error): void }>;
}

/** 重连退避：1s 起步、×2、封顶 30s。 */
function backoffDelayMs(attempts: number): number {
  return Math.min(1000 * 2 ** attempts, 30_000);
}

/** birpc 响应帧的 e 字段（团队服务的错误信封 / 普通字符串）→ Error。 */
function toRequestError(value: unknown): Error {
  if (value instanceof Error) return value;
  if (typeof value === 'object' && value !== null) {
    const record = value as { message?: unknown; code?: unknown };
    const message = typeof record.message === 'string' ? record.message : 'team rpc failed';
    const error = new Error(message);
    if (typeof record.code === 'string') {
      (error as Error & { code?: string }).code = record.code;
    }
    return error;
  }
  return new Error(String(value));
}

/** 跨实例委派 / 自由对话事件（主进程拦截消费，不转发渲染层）。 */
export const BRIDGE_TEAM_EVENT_NAMES = [
  'team.localDelegation',
  'team.remoteDelegation',
  'team.localMessage',
] as const;
export type BridgeTeamEventName = (typeof BRIDGE_TEAM_EVENT_NAMES)[number];

const BRIDGE_TEAM_EVENT_SET: ReadonlySet<string> = new Set(BRIDGE_TEAM_EVENT_NAMES);

export interface TeamBridgeDeps {
  createChannel(): BridgeChannel;
  /** port2 → 渲染层（index.ts 接到 webContents.postMessage('team-port', …)）。 */
  postPort(serverHash: string, port: BridgePortLike): void;
  openSocket: OpenTeamSocket;
  fetch: typeof fetch;
  /** 主进程只允许 console.warn / console.error（BR-P13-008：无文案进程）。 */
  log?(message: string, error?: unknown): void;
  /**
   * 团队事件帧（`team.localDelegation` / `team.remoteDelegation`，已过 shared
   * schema 校验）：主进程自行消费（跨实例委派），不再转发渲染层。
   */
  onTeamEvent?(serverHash: string, name: BridgeTeamEventName, payload: unknown): void;
}

export class TeamServerBridge {
  readonly #deps: TeamBridgeDeps;
  readonly #connections = new Map<string, BridgeConnection>();
  readonly #onStatus: (serverHash: string, status: TeamConnectionStatus) => void;

  constructor(
    deps: TeamBridgeDeps,
    onStatus: (serverHash: string, status: TeamConnectionStatus) => void,
  ) {
    this.#deps = deps;
    this.#onStatus = onStatus;
  }

  /**
   * 建立连接：开一对新 MessagePort（port2 送渲染层），连 WS。重复 connect 同一
   * serverHash = 先拆旧连接再建（switchAccount 走这里换凭据）。
   */
  connect(serverHash: string, credentials: { url: string; token: string }): void {
    this.disconnect(serverHash);
    const connection: BridgeConnection = {
      serverHash,
      url: credentials.url,
      token: credentials.token,
      socket: null,
      port1: null,
      outboundQueue: [],
      attempts: 0,
      retryTimer: null,
      stopped: false,
      lastStatus: null,
      pending: new Map(),
      waiters: new Set(),
    };
    this.#connections.set(serverHash, connection);
    const { port1, port2 } = this.#deps.createChannel();
    connection.port1 = port1;
    port1.on('message', (event) => {
      if (connection.stopped) return;
      this.#sendOrQueue(connection, event.data);
    });
    port1.start?.();
    this.#deps.postPort(serverHash, port2);
    this.#setStatus(connection, 'connecting');
    this.#attempt(connection);
  }

  /** 主动断开：关 WS、关主进程侧 port（渲染端 port 收 close 事件），清重试。 */
  disconnect(serverHash: string): void {
    const connection = this.#connections.get(serverHash);
    if (connection === undefined) return;
    connection.stopped = true;
    this.#abortPending(connection, new Error('team connection closed'));
    if (connection.retryTimer !== null) clearTimeout(connection.retryTimer);
    connection.retryTimer = null;
    connection.socket?.close(1000, 'client disconnect');
    connection.socket = null;
    connection.port1?.close();
    connection.port1 = null;
    this.#connections.delete(serverHash);
  }

  /** 全部断开（应用退出）。 */
  disconnectAll(): void {
    for (const serverHash of [...this.#connections.keys()]) this.disconnect(serverHash);
  }

  /** 该服务器当前是否有活连接（含重试在途）。 */
  has(serverHash: string): boolean {
    return this.#connections.has(serverHash);
  }

  /**
   * 窗口（重）加载后为每条活连接补发新 port（旧 port 已随页面销毁失效；core-port
   * 的 did-finish-load → sendAppPort 同款语义，WS 连接保持不断）。
   */
  refreshPorts(): void {
    for (const connection of this.#connections.values()) {
      connection.port1?.close();
      const { port1, port2 } = this.#deps.createChannel();
      connection.port1 = port1;
      port1.on('message', (event) => {
        if (connection.stopped) return;
        this.#sendOrQueue(connection, event.data);
      });
      port1.start?.();
      this.#deps.postPort(connection.serverHash, port2);
    }
  }

  #sendOrQueue(connection: BridgeConnection, data: unknown): void {
    if (connection.socket !== null) {
      try {
        connection.socket.send(JSON.stringify(data));
      } catch {
        // 渲染层经 port 递来的载荷理论上是 birpc JSON（可序列化）；防御循环引用
        // 等 stringify 抛错——丢这一帧，不让异常冒出 port 监听器炸主进程。
      }
      return;
    }
    connection.outboundQueue.push({ data, queuedAt: Date.now() });
    if (connection.outboundQueue.length > OUTBOUND_QUEUE_MAX_FRAMES) {
      // 丢最旧（调用方多为已放弃 / 已重试的陈旧请求），保证内存有界。
      connection.outboundQueue.shift();
      this.#deps.log?.(
        `bridge outbound queue overflow (${connection.serverHash}): dropped oldest frame`,
      );
    }
  }

  #setStatus(connection: BridgeConnection, status: TeamConnectionStatus): void {
    if (connection.lastStatus === status) return;
    connection.lastStatus = status;
    this.#onStatus(connection.serverHash, status);
  }

  #attempt(connection: BridgeConnection): void {
    if (connection.stopped) return;
    // 首次连接直接握手（token 是刚验证过的）；重连前先 whoami 探测，避免对失效
    // token 无限重试（401 → unauthenticated 终态，等用户重新 login）。
    const probe: Promise<ProbeResult> =
      connection.attempts === 0 ? Promise.resolve('ok' as const) : this.#probeWhoami(connection);
    // unreachable 稳态下的后台重试不再翻回 connecting（UI 不闪「连接中」）。
    if (connection.lastStatus !== 'unreachable') this.#setStatus(connection, 'connecting');
    probe
      .then((result) => {
        if (connection.stopped) return;
        if (result === 'unauthenticated') {
          this.#abortPending(connection, new Error('team connection unauthenticated'));
          this.#setStatus(connection, 'unauthenticated');
          return;
        }
        // result === 'error'：探测没把握（网络抖动 / 5xx），仍试一次握手——握手本身
        // 会给出更准确的判据（401 / 连不上）。
        return this.#deps
          .openSocket(`${connection.url.replace(/\/$/, '')}/rpc`, {
            authorization: `Bearer ${connection.token}`,
          })
          .then((socket) => {
            if (connection.stopped) {
              socket.close(1000, 'client disconnect');
              return;
            }
            connection.socket = socket;
            connection.attempts = 0;
            socket.on({
              onText: (text) => {
                if (connection.stopped) return;
                // 与 member-hub 的 transport 一致：非 JSON 帧忽略（birpc 请求缺 id
                // 时对端自行超时）。主进程自己发出的请求（id 带 main_ 前缀）响应
                // 帧在这里被拦截回填，不再转给渲染层；其余帧原样转发（渲染层
                // birpc 对未知 id 的响应帧静默忽略）。
                try {
                  const frame: unknown = JSON.parse(text);
                  if (this.#settlePending(connection, frame)) return;
                  if (this.#dispatchTeamEvent(connection, frame)) return;
                  connection.port1?.postMessage(frame);
                } catch {
                  /* drop */
                }
              },
              onClose: (code, reason) => {
                if (connection.stopped) return;
                connection.socket = null;
                this.#abortPending(connection, new Error('team connection closed'));
                this.#scheduleRetry(connection, `ws closed ${utf8Text(code ?? 1006, reason)}`);
              },
            });
            // 唤醒等待 WS 就绪的 request()。
            for (const waiter of [...connection.waiters]) waiter.resolve();
            connection.waiters.clear();
            this.#setStatus(connection, 'connected');
            const now = Date.now();
            const queued = connection.outboundQueue;
            connection.outboundQueue = [];
            for (const frame of queued) {
              // 超龄帧丢弃（陈旧写不重放；调用方的渲染层调用早已超时 / 失败）。
              if (now - frame.queuedAt > OUTBOUND_QUEUE_TTL_MS) continue;
              this.#sendOrQueue(connection, frame.data);
            }
          });
      })
      .catch((error: unknown) => {
        if (connection.stopped) return;
        connection.socket = null;
        this.#abortPending(connection, new Error('team connection failed'));
        // 握手被拒 401/403 = token 失效（member-hub 的认证复查路径）——终态。
        if (
          error instanceof TeamSocketHttpError &&
          (error.status === 401 || error.status === 403)
        ) {
          this.#setStatus(connection, 'unauthenticated');
          return;
        }
        this.#scheduleRetry(connection, error instanceof Error ? error.message : String(error));
      });
  }

  /**
   * 主进程侧向团队服务器发一个方法调用（与渲染层共用同一条 WS 与 birpc 帧协议）：
   * 请求 id 带 `main_` 前缀不与渲染层 nanoid 撞；响应帧由 onText 拦截，不转发给
   * 渲染层（渲染层 birpc 对未知 id 的响应帧本身静默忽略）。连接未就绪时等待握手
   * （最多 timeoutMs），连接中止 / 超时抛错（调用方按来源降级）。
   */
  async request(
    serverHash: string,
    method: string,
    input?: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const connection = this.#connections.get(serverHash);
    if (connection === undefined || connection.stopped) {
      throw new Error(`team bridge not connected (${serverHash})`);
    }
    const socket = await this.#waitForSocket(connection, timeoutMs);
    if (connection.stopped || connection.socket !== socket) {
      throw new Error('team connection closed');
    }
    const id = `main_${randomBytes(9).toString('hex')}`;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(id);
        reject(new Error(`team rpc timed out: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      connection.pending.set(id, { resolve, reject, timer });
      try {
        socket.send(
          JSON.stringify({ t: 'q', m: method, a: input === undefined ? [] : [input], i: id }),
        );
      } catch (error) {
        clearTimeout(timer);
        connection.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  #waitForSocket(connection: BridgeConnection, timeoutMs: number): Promise<TeamSocket> {
    if (connection.socket !== null) return Promise.resolve(connection.socket);
    return new Promise((resolve, reject) => {
      let waiter: { resolve(): void; reject(error: Error): void } | null = null;
      const timer = setTimeout(() => {
        if (waiter !== null) connection.waiters.delete(waiter);
        reject(new Error('team connection not ready'));
      }, timeoutMs);
      timer.unref?.();
      waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve(connection.socket as TeamSocket);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      connection.waiters.add(waiter);
    });
  }

  /**
   * 跨实例委派团队事件帧（{"m": name, "a": [payload], "t": "q"}，无 `i`）：主进程
   * 拦截消费并返回 true（不转渲染层）；schema 校验失败丢弃记日志（同样不转）。
   * 其余事件帧 / 响应帧返回 false，保持原转发行为。
   */
  #dispatchTeamEvent(connection: BridgeConnection, frame: unknown): boolean {
    if (typeof frame !== 'object' || frame === null) return false;
    const message = frame as { t?: unknown; m?: unknown; i?: unknown; a?: unknown };
    if (message.t !== 'q' || message.i !== undefined) return false;
    if (typeof message.m !== 'string' || !BRIDGE_TEAM_EVENT_SET.has(message.m)) return false;
    const name = message.m as BridgeTeamEventName;
    const rawPayload = Array.isArray(message.a) ? message.a[0] : undefined;
    const parsed = teamEventSchemas[name].safeParse(rawPayload);
    if (!parsed.success) {
      this.#deps.log?.(`bridge dropped invalid team event ${name} (${connection.serverHash})`);
      return true;
    }
    try {
      this.#deps.onTeamEvent?.(connection.serverHash, name, parsed.data);
    } catch (error) {
      this.#deps.log?.(
        `bridge onTeamEvent handler failed (${connection.serverHash}:${name})`,
        error,
      );
    }
    return true;
  }

  /** 若帧是对主进程 pending 请求的响应（t='s' 且 id 命中）则回填并返回 true。 */
  #settlePending(connection: BridgeConnection, frame: unknown): boolean {
    if (typeof frame !== 'object' || frame === null) return false;
    const message = frame as { t?: unknown; i?: unknown; r?: unknown; e?: unknown };
    if (message.t !== 's' || typeof message.i !== 'string') return false;
    const pending = connection.pending.get(message.i);
    if (pending === undefined) return false;
    connection.pending.delete(message.i);
    clearTimeout(pending.timer);
    if (message.e !== undefined) {
      pending.reject(toRequestError(message.e));
    } else {
      pending.resolve(message.r);
    }
    return true;
  }

  #abortPending(connection: BridgeConnection, error: Error): void {
    for (const pending of connection.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    connection.pending.clear();
    for (const waiter of [...connection.waiters]) waiter.reject(error);
    connection.waiters.clear();
  }

  #scheduleRetry(connection: BridgeConnection, why: string): void {
    if (connection.stopped) return;
    this.#deps.log?.(`bridge retry scheduled (${connection.serverHash}): ${why}`);
    // 前 UNREACHABLE_AFTER_ATTEMPTS 次报 error（快速重试梯子进行中）；此后进入
    // unreachable 稳态——显示「服务器不可用」，重试仍在后台按退避继续。
    const next: TeamConnectionStatus =
      connection.attempts + 1 >= UNREACHABLE_AFTER_ATTEMPTS ? 'unreachable' : 'error';
    this.#setStatus(connection, next);
    if (next === 'unreachable') {
      // 进入稳态：队列里的帧全是孤儿（渲染层同步拒掉 pending 调用并停发新帧），
      // 清空——不清的话 WS 恢复后会被冲放成陈旧重复执行。
      connection.outboundQueue = [];
    }
    const delay = backoffDelayMs(connection.attempts);
    connection.attempts += 1;
    connection.retryTimer = setTimeout(() => {
      connection.retryTimer = null;
      this.#attempt(connection);
    }, delay);
  }

  async #probeWhoami(connection: BridgeConnection): Promise<ProbeResult> {
    try {
      const res = await this.#deps.fetch(`${connection.url.replace(/\/$/, '')}/api/auth/whoami`, {
        headers: { authorization: `Bearer ${connection.token}` },
      });
      if (res.status === 200) return 'ok';
      if (res.status === 401 || res.status === 403) return 'unauthenticated';
      return 'error';
    } catch {
      return 'error';
    }
  }
}
