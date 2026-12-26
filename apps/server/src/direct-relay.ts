import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_VIEWERS,
  RELAY_PROTOCOL_VERSION,
  RELAY_PUSH_REQUEST_ID_PATTERN,
  RELAY_PUSH_TOKEN_PATTERN,
  RELAY_SESSION_ID_PATTERN,
  relayEnvelopeSchema,
  relayPushEnvironmentSchema,
  relayPushPayloadSchema,
  relayPushPlatformSchema,
  type RelayEnvelope,
  type RelayInfo,
  type RelayPushResult,
  type RemoteAnchorState,
} from '@kepcup/shared';
import type { Clock, CoreLogger, RelayClientLike, RelayClientOptions } from '@kepcup/core';

/**
 * 直连监听层（D102 §3.2）：把 hub 的 `RelayClientLike` 缝对接到本地 WS 监听——
 * 站在中转（D96 relay-session）的位置上，只是 anchor 在本进程。viewer（PWA 的
 * WsTransport）零改动：连接 URL 由配对链接第一段决定，指向本服务即直连。
 *
 * 职责（对齐中转 Worker 的最低集，见设计 §3.2）：
 * - `/ws/{sid}?role=viewer` 升级校验（sid 形状 + 会话匹配、role=viewer、Origin
 *   同源或缺省、并发连接上限、单帧 ≤512KB、envelope zod 校验）；
 * - `did → socket` 路由（出站定向 / 无 did 广播）；首个带 did 帧注册；
 * - 合成中转自产信号：ping→pong、socket close→viewer_left（hub 5s 宽限清端点）、
 *   同 did 新连接→旧 socket 收 replaced 后关闭；anchor 未就绪→anchor_offline。
 *
 * 监听 socket 属于 server 应用（比 hub 会话活得久）：hub 拆线（close）只断 viewer
 * 并转入 dormant——dormant 期新连接收 anchor_offline 后断开，viewer 进入等待态。
 */

/** viewer 并发上限直接用协议常量（审查修复：原 8 与 shared 的 5 无声分叉）。 */
const MAX_VIEWERS = RELAY_MAX_VIEWERS;
/**
 * anchor → viewer 可透传的帧类型（与 RelaySessionLogic.routeFromAnchor 对齐）：
 * push.request 由中转自己处理，signal/pong 是中转自产帧，push.result 是中转自产结果，
 * 都不该投递给 viewer。
 */
const ANCHOR_TO_VIEWER_FRAME_TYPES = new Set<RelayEnvelope['type']>([
  'event',
  'rpc',
  'pairing',
  'hello',
  'kick',
  'error',
]);

type PushRequestCheck =
  { ok: true; requestId: string } | { ok: false; requestId: string; reason: string };

/** 非法 push.request 回显 requestId（沿用中转 push-protocol 的宽容规则：≤64 字符原样回，否则空串）。 */
function echoedRequestId(data: unknown): string {
  if (typeof data !== 'object' || data === null) return '';
  const id = (data as { requestId?: unknown }).requestId;
  if (typeof id !== 'string' || id.length > 64) return '';
  return id;
}

function invalidPushCheck(requestId: string, reason: string): PushRequestCheck {
  return { ok: false, requestId, reason };
}

/**
 * 校验 `push.request` 的 `data`，按字段给出 invalid 原因——与官方中转
 * `infra/cloudflare/relay/src/push-protocol.ts` 的 `parsePushRequest` 同序同文案
 * （该模块是 Worker / Node 中转的自包含实现、不 import `@kepcup/shared`，无法跨包
 * 复用；字段规则本身走 shared 的常量与子 schema，避免规则漂移）。
 */
function classifyPushRequest(data: unknown): PushRequestCheck {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return invalidPushCheck('', 'push request must be an object');
  }
  const value = data as Record<string, unknown>;
  const echoedId = echoedRequestId(value);
  if (typeof value.requestId !== 'string' || !RELAY_PUSH_REQUEST_ID_PATTERN.test(value.requestId)) {
    return invalidPushCheck(echoedId, 'invalid requestId');
  }
  if (typeof value.token !== 'string' || !RELAY_PUSH_TOKEN_PATTERN.test(value.token)) {
    return invalidPushCheck(value.requestId, 'invalid token');
  }
  if (!relayPushPlatformSchema.safeParse(value.platform).success) {
    return invalidPushCheck(value.requestId, 'invalid platform');
  }
  if (!relayPushEnvironmentSchema.safeParse(value.environment).success) {
    return invalidPushCheck(value.requestId, 'invalid environment');
  }
  if (value.payload !== undefined && !relayPushPayloadSchema.safeParse(value.payload).success) {
    return invalidPushCheck(value.requestId, 'invalid payload');
  }
  return { ok: true, requestId: value.requestId };
}

/** ws 库协议级心跳：穿透反代的死连接检测（应用层另有 viewer→anchor ping/pong）。 */
const WS_PING_INTERVAL_MS = 30_000;

interface ActiveSession {
  sessionId: string;
  onFrame(envelope: RelayEnvelope): void;
}

export interface DirectRelayServerOptions {
  httpServer: HttpServer;
  logger: CoreLogger;
  clock: Clock;
}

export class DirectRelayServer {
  readonly #wss: WebSocketServer;
  readonly #logger: CoreLogger;
  readonly #clock: Clock;
  #active: ActiveSession | null = null;
  readonly #viewers = new Set<WebSocket>();
  readonly #byDid = new Map<string, WebSocket>();
  #pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: DirectRelayServerOptions) {
    // 帧上限交给 ws 在缓冲期拒绝（审查修复：原先默认 100MiB，512KB 检查在整帧进内存后才生效）。
    this.#wss = new WebSocketServer({ noServer: true, maxPayload: RELAY_MAX_FRAME_BYTES });
    this.#logger = options.logger;
    this.#clock = options.clock;
  }

  /** server.ts 在 HTTP server 的 upgrade 事件里转进来（与静态/admin 同端口）。 */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'http://internal');
    const sid = /^\/ws\/([^/]+)$/.exec(url.pathname)?.[1] ?? '';
    if (url.searchParams.get('role') !== 'viewer') {
      // anchor 是本进程；任何外连 anchor 都是配置错误或探测，直接拒绝。
      this.#reject(socket, 403, 'only role=viewer is accepted');
      return;
    }
    if (!RELAY_SESSION_ID_PATTERN.test(sid)) {
      this.#reject(socket, 404, 'unknown session');
      return;
    }
    if (this.#viewers.size >= MAX_VIEWERS) {
      this.#reject(socket, 503, 'too many viewers');
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !this.#sameOrigin(origin, req)) {
      this.#reject(socket, 403, 'cross-origin websocket rejected');
      return;
    }
    const active = this.#active;
    if (active === null) {
      // dormant（hub 未挂会话，如开关刚关 / 换地址中）：接收后告知 anchor 不在，
      // viewer 按语义保留等待态（ws-transport anchor_offline 分支）。顺带这也是
      // 一个「服务在但 anchor 未挂」的探测口径：有响应即服务进程活着（审查备注）。
      this.#wss.handleUpgrade(req, socket, head, (ws) => {
        this.#send(ws, this.#infoFrame(sid, 'signal', { kind: 'anchor_offline' }));
        ws.close(1000, 'anchor_offline');
      });
      return;
    }
    if (active.sessionId !== sid) {
      this.#reject(socket, 404, 'unknown session');
      return;
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#attach(ws));
  }

  /** hub 工厂缝的产物（每次建连一个；地址变化时 hub 先 close 旧的）。 */
  createAdapter(options: RelayClientOptions): RelayClientLike {
    return new DirectRelayAdapter(this, options, this.#logger);
  }

  /** anchor 会话挂载（DirectRelayAdapter.connect）。 */
  activate(session: ActiveSession): void {
    if (this.#active !== null && this.#active !== session) {
      // 旧会话残留的 socket 一并断开（viewer 收 close 后按退避重连自举）。
      this.#dropAllViewers();
    }
    this.#active = session;
    if (this.#pingTimer === null) {
      this.#pingTimer = setInterval(() => this.#pingSweep(), WS_PING_INTERVAL_MS);
      this.#pingTimer.unref?.();
    }
  }

  /** anchor 会话卸载（DirectRelayAdapter.close）：断 viewer、转 dormant。 */
  deactivate(): void {
    this.#active = null;
    this.#dropAllViewers();
    if (this.#pingTimer !== null) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
    }
  }

  #dropAllViewers(): void {
    for (const ws of [...this.#viewers]) ws.close(1000, 'anchor gone');
    // close 回调统一清理；clear 兜底已终止的。
    this.#viewers.clear();
    this.#byDid.clear();
  }

  #attach(ws: WebSocket): void {
    (ws as WebSocket & { alive?: boolean }).alive = true;
    this.#viewers.add(ws);
    ws.on('pong', () => {
      (ws as WebSocket & { alive?: boolean }).alive = true;
    });
    ws.on('message', (data: unknown, isBinary: boolean) => {
      if (isBinary) {
        this.#badFrame(ws, 'binary frames are not part of the protocol');
        return;
      }
      const text = typeof data === 'string' ? data : String(data);
      if (text.length > RELAY_MAX_FRAME_BYTES) {
        this.#badFrame(ws, 'frame too large');
        return;
      }
      let envelope: unknown;
      try {
        envelope = JSON.parse(text);
      } catch {
        this.#badFrame(ws, 'frame is not JSON');
        return;
      }
      const parsed = relayEnvelopeSchema.safeParse(envelope);
      if (!parsed.success) {
        this.#badFrame(ws, 'frame rejected by envelope schema');
        return;
      }
      const frame = parsed.data;
      const active = this.#active;
      if (active === null || frame.sid !== active.sessionId) {
        ws.close(1000, 'session changed');
        return;
      }
      if (frame.type === 'ping') {
        // 中转自产行为：ping 在中转终结，不到 anchor（hub.ts 同款注释）。
        this.#send(ws, this.#infoFrame(frame.sid, 'pong', { kind: 'pong', ts: this.#clock.now() }));
        return;
      }
      // 中转白名单语义（审查修复）：viewer 只许发 rpc/pairing/hello——signal/kick/
      // error/event/pong 是 anchor/DO 方向的帧，透传会允许伪造 viewer_left 清他人
      // 端点（relay-session.ts routeFromViewer 同款丢弃）。
      if (frame.type !== 'rpc' && frame.type !== 'pairing' && frame.type !== 'hello') {
        return;
      }
      if (frame.did !== undefined) this.#registerDid(frame.did, ws);
      active.onFrame(frame);
    });
    ws.on('close', () => {
      this.#viewers.delete(ws);
      const did = this.#didOf(ws);
      if (did !== null && this.#byDid.get(did) === ws) {
        this.#byDid.delete(did);
        this.#emitViewerLeft(did);
      }
    });
    ws.on('error', () => {
      // error 后必有 close；close 里清理。
    });
  }

  #registerDid(did: string, ws: WebSocket): void {
    const existing = this.#byDid.get(did);
    if (existing === ws) return;
    if (existing !== undefined) {
      // 同 did 新连接顶掉旧连接（中转 replaced 语义：viewer 依赖它避免互踢循环）。
      const sid = this.#active?.sessionId ?? '';
      this.#send(existing, this.#infoFrame(sid, 'signal', { kind: 'replaced' }));
      this.#forget(existing);
      this.#viewers.delete(existing);
      existing.close(4000, 'replaced');
    }
    this.#byDid.set(did, ws);
    (ws as WebSocket & { did?: string }).did = did;
  }

  #emitViewerLeft(did: string): void {
    const active = this.#active;
    if (active === null) return;
    active.onFrame(this.#infoFrame(active.sessionId, 'signal', { kind: 'viewer_left', did }));
  }

  /** hub 出站：did 定向，无 did 广播（协议保留路径；实际扇出帧恒带 did）。 */
  route(envelope: RelayEnvelope): void {
    if (envelope.type === 'push.request') {
      // APNs 推送是「anchor → 中转」控制帧：直连适配层没有 APNs 发送器（与中转
      // 未配置 APNS_* 时同语义），绝不转发给 viewer；回 push.result 让 anchor 落
      // 待决项、按 disabled 记日志（而非等 15s 超时）。
      this.#handlePushRequest(envelope);
      return;
    }
    if (!ANCHOR_TO_VIEWER_FRAME_TYPES.has(envelope.type)) return;
    if (envelope.did !== undefined) {
      const target = this.#byDid.get(envelope.did);
      // 目标不在路由表（早已断开）：丢弃即可，viewer 重连自举会重建。
      if (target !== undefined) this.#send(target, envelope);
      return;
    }
    for (const ws of [...this.#viewers]) this.#send(ws, envelope);
  }

  /**
   * 直连中转的 push.request 处理：镜像 RelaySessionLogic 的 disabled/invalid 分支，
   * 结果通过 `push.result` 帧回给当前 anchor（hub 按明文 data 解析）。
   */
  #handlePushRequest(envelope: RelayEnvelope): void {
    const active = this.#active;
    if (active === null) return;
    const parsed = classifyPushRequest(envelope.data);
    let result: RelayPushResult;
    if (!parsed.ok) {
      result = { requestId: parsed.requestId, status: 'invalid', reason: parsed.reason };
    } else if (envelope.did === undefined) {
      result = { requestId: parsed.requestId, status: 'invalid', reason: 'missing did' };
    } else {
      result = {
        requestId: parsed.requestId,
        status: 'disabled',
        reason: 'apns_not_configured',
      };
    }
    active.onFrame({
      v: RELAY_PROTOCOL_VERSION,
      sid: active.sessionId,
      type: 'push.result',
      ...(envelope.did !== undefined ? { did: envelope.did } : {}),
      n: 0,
      data: result,
    });
  }

  #send(ws: WebSocket, envelope: RelayEnvelope): void {
    if (ws.readyState !== ws.OPEN) return;
    try {
      ws.send(JSON.stringify(envelope));
    } catch (error) {
      this.#logger.warn({ error: String(error) }, 'direct-relay: send failed');
    }
  }

  #infoFrame(sid: string, type: 'signal' | 'pong', info: RelayInfo): RelayEnvelope {
    return { v: RELAY_PROTOCOL_VERSION, sid, type, n: 0, info };
  }

  #badFrame(ws: WebSocket, message: string): void {
    this.#logger.warn({ message }, 'direct-relay: bad frame');
    this.#send(ws, {
      v: RELAY_PROTOCOL_VERSION,
      sid: this.#active?.sessionId ?? '',
      type: 'error',
      n: 0,
      info: { kind: 'bad_frame', message: message.slice(0, 300) },
    });
    ws.close(1007, 'bad frame');
  }

  #pingSweep(): void {
    for (const ws of this.#viewers) {
      const tagged = ws as WebSocket & { alive?: boolean };
      if (tagged.alive === false) {
        ws.terminate();
        continue;
      }
      tagged.alive = false;
      try {
        ws.ping();
      } catch {
        // 已断开的 socket ping 抛错：close 回调会清理。
      }
    }
  }

  #didOf(ws: WebSocket): string | null {
    return (ws as WebSocket & { did?: string }).did ?? null;
  }

  #forget(ws: WebSocket): void {
    const did = this.#didOf(ws);
    if (did !== null && this.#byDid.get(did) === ws) this.#byDid.delete(did);
  }

  #sameOrigin(origin: string, req: IncomingMessage): boolean {
    try {
      const originUrl = new URL(origin);
      const host = req.headers.host ?? '';
      return originUrl.host === host;
    } catch {
      return false;
    }
  }

  #reject(socket: Duplex, code: number, reason: string): void {
    socket.write(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }

  /** 测试 / 诊断。 */
  viewerCount(): number {
    return this.#viewers.size;
  }

  close(): void {
    this.deactivate();
    this.#wss.close();
  }
}

/**
 * hub 侧的 anchor 形态：`connect()` 即把本会话挂上监听（监听早就在跑，无外连可拨），
 * 状态直接 online。`close()` 断 viewer 转 dormant，不动监听 socket。
 */
export class DirectRelayAdapter implements RelayClientLike {
  #state: RemoteAnchorState = 'off';

  constructor(
    private readonly server: DirectRelayServer,
    private readonly options: RelayClientOptions,
    private readonly logger: CoreLogger,
  ) {}

  get state(): RemoteAnchorState {
    return this.#state;
  }

  /** hub 用 `${relayUrl}/` 前缀判断地址是否变化——返回派生 URL 保持该语义。 */
  get url(): string {
    return `${this.options.relayUrl.replace(/\/+$/, '')}/direct`;
  }

  connect(): void {
    if (this.#state === 'online') return;
    this.server.activate({ sessionId: this.options.sessionId, onFrame: this.options.onFrame });
    this.#state = 'online';
    this.options.onStateChange('online');
    this.logger.info({ sid: this.options.sessionId }, 'direct-relay: anchor online (in-process)');
  }

  send(envelope: RelayEnvelope): void {
    if (this.#state !== 'online') return;
    this.server.route(envelope);
  }

  sendAll(envelopes: readonly RelayEnvelope[]): void {
    for (const envelope of envelopes) this.send(envelope);
  }

  close(): void {
    this.server.deactivate();
    this.#state = 'off';
    this.options.onStateChange('off');
  }
}
