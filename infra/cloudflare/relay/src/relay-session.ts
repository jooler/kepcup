/**
 * RelaySession Durable Object 接线层(设计 46 §4.3):每会话一个 DO 实例。
 * 全部路由 / 生命周期 / 滥用防护逻辑在纯类 `RelaySessionLogic`(`./relay-session-logic`),
 * 本文件只做 Workers WebSocket hibernation API(acceptWebSocket + tags)到 socket
 * 抽象的适配、hibernation 唤醒后的连接重建。Node 中转(`infra/relay-node/`)复用
 * 同一纯类;重导出保持既有 import 路径(`./relay-session`)不变。
 */

import { createWorkerApnsSenderFromEnv, type WorkerApnsEnv } from './apns';
import { RelaySessionLogic, systemTimer, type RelaySocket } from './relay-session-logic';

export * from './relay-session-logic';

/** viewer socket 的 hibernation tag:accept 时 did 未知(tags 事后不可变),先标 pending。 */
const TAG_ANCHOR = 'anchor';
const TAG_VIEWER = 'view:pending';

interface ViewerAttachment {
  did: string;
}

/**
 * RelaySession DO:fetch 完成 WSS 升级并 join;webSocketMessage / webSocketClose
 * 转发纯类。hibernation 只保留 socket 与 tag / attachment,纯类的内存路由表在
 * 唤醒后按需重建(reconcile)。
 */
export class RelaySession {
  private readonly logic: RelaySessionLogic;
  /** WebSocket → socket 适配器;hibernation 重建后按 ws 重新映射。 */
  private readonly adapters = new Map<WebSocket, RelaySocket>();
  /** 反向映射(onDidBound 回调里找回 WebSocket,写 attachment)。 */
  private readonly sockets = new WeakMap<RelaySocket, WebSocket>();

  constructor(
    private readonly state: DurableObjectState,
    env: WorkerApnsEnv = {},
  ) {
    // APNs 推送为可选能力：未配置 Worker secrets 时为 undefined，
    // push.request 降级回 disabled，不影响普通转发。
    const pushSender = createWorkerApnsSenderFromEnv(env);
    this.logic = new RelaySessionLogic({
      sid: state.id.name ?? '',
      timer: systemTimer,
      // did 挂到 socket attachment:hibernation 只保留 socket 与 attachment,
      // 唤醒重建时据此恢复路由表(不写 DO storage,零 durable 写不变)
      onDidBound: (sock, did) => this.sockets.get(sock)?.serializeAttachment({ did }),
      ...(pushSender === undefined ? {} : { pushSender }),
    });
  }

  async fetch(request: Request): Promise<Response> {
    const role = new URL(request.url).searchParams.get('role');
    if (role !== 'anchor' && role !== 'viewer') {
      return new Response('role must be anchor or viewer', { status: 400 });
    }
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('websocket required', { status: 426 });
    }
    // viewer 满员在升级前拒绝:客户端直接看到 HTTP 429(容量在纯类里,单线程无竞态)
    if (role === 'viewer' && !this.logic.hasViewerCapacity()) {
      return new Response('too many viewers', { status: 429 });
    }
    const [client, server] = new WebSocketPair();
    this.state.acceptWebSocket(server, [role === 'anchor' ? TAG_ANCHOR : TAG_VIEWER]);
    const sock = this.adapt(server);
    if (role === 'anchor') this.logic.joinAnchor(sock);
    else this.logic.joinViewer(sock);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const sock = this.reconcile(ws);
    if (!sock) return;
    if (typeof message === 'string') {
      this.reconcileAll();
      // 推送请求会异步调 APNs：await 让 DO 保持存活直到结果回写。
      const pending = this.logic.onMessage(sock, message);
      if (pending) await pending;
    } else {
      this.reconcileAll();
      this.logic.onBinary(sock);
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.reconcileAll();
    const sock = this.adapters.get(ws);
    if (!sock) return; // hibernation 期间关闭、未重建过的连接:无需清理内存态
    this.adapters.delete(ws);
    this.logic.onClose(sock);
  }

  /**
   * 本 DO 名下全部存活 socket 对账进内存路由表（幂等,已知的直接跳过）。
   *
   * hibernation 对账缺口（真机实测 2026-10:首扫永远无反馈、重扫秒成）:唤醒后
   * 若只 reconcile 发送方,对端还挂在 hibernation 里不在内存路由表——viewer 的
   * 首条配对请求会命中「anchor 不在 → 静默丢弃」,反方向 accept/done 也会因
   * didIndex 空而丢帧。任何入站事件先全量对账;发送到 hibernated socket 是 DO
   * 的正规能力,唤醒即达。
   */
  private reconcileAll(): void {
    for (const ws of this.state.getWebSockets(TAG_ANCHOR)) this.reconcile(ws);
    for (const ws of this.state.getWebSockets(TAG_VIEWER)) this.reconcile(ws);
  }

  /**
   * hibernation 唤醒后的连接重建:内存路由表已丢,按 tag 判定 anchor;viewer 的
   * did 从 attachment 恢复(跨 hibernation 持久挂在 socket 上,不写 DO storage)。
   */
  private reconcile(ws: WebSocket): RelaySocket | undefined {
    const known = this.adapters.get(ws);
    if (known) return known;
    const sock = this.adapt(ws);
    if (this.state.getWebSockets(TAG_ANCHOR).includes(ws)) {
      this.logic.joinAnchor(sock);
      return sock;
    }
    if (!this.logic.joinViewer(sock)) return undefined; // 满员(重建期尽力而为)
    const did = RelaySession.readDid(ws);
    if (did !== undefined) this.logic.registerViewerDid(sock, did);
    return sock;
  }

  /** 读取 socket attachment 里的 did;未登记过(或损坏)时返回 undefined。 */
  private static readDid(ws: WebSocket): string | undefined {
    try {
      const did = (ws.deserializeAttachment() as ViewerAttachment | null)?.did;
      return typeof did === 'string' ? did : undefined;
    } catch {
      return undefined;
    }
  }

  private adapt(ws: WebSocket): RelaySocket {
    const existing = this.adapters.get(ws);
    if (existing) return existing;
    const sock: RelaySocket = {
      send: (text) => ws.send(text),
      close: (code, reason) => ws.close(code, reason),
    };
    this.adapters.set(ws, sock);
    this.sockets.set(sock, ws);
    return sock;
  }
}
