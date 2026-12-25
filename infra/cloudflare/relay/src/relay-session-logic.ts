/**
 * RelaySession 纯逻辑(设计 46 §4.3):维护 anchor(≤1)与 viewers(≤5)及
 * `did → socket` 路由表,按帧类型哑转发——只看 envelope 明文头,不理解密文内容。
 * 零持久化:无 durable 写、不记录 IP、不落任何日志存储(设计 §7)。
 *
 * 本文件不依赖任何运行时(Workers / Node):连接与定时器通过构造参数注入。
 *  - Cloudflare Worker 的 RelaySession DO 接线在 `./relay-session.ts`;
 *  - 阿里云 ECS 的 Node 中转入口在 `infra/relay-node/`(同一份路由/生命周期逻辑复用)。
 */

import {
  RELAY_ANCHOR_TTL_MS,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_VIEWERS,
  RELAY_RATE_BURST,
  RELAY_RATE_SUSTAINED_PER_SEC,
  buildInfoFrame,
  parseEnvelope,
  utf8Bytes,
  type RelayEnvelopeView,
  type RelayInfo,
  type RelayServerFrameType,
} from './envelope';
import {
  buildPushResultFrame,
  parsePushRequest,
  type RelayPushResult,
  type RelayPushSender,
} from './push-protocol';

// --- socket / 定时器抽象(测试注入用)----------------------------------------------

/** DO 侧连接的最小抽象:接线层包装 Workers WebSocket,测试用内存 mock。 */
export interface RelaySocket {
  send(text: string): void;
  close(code: number, reason: string): void;
}

/** 一次性定时器抽象:注入以便测试用假时钟驱动 anchor TTL。 */
export interface RelayTimer {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** 默认定时器:isolate 内 setTimeout。hibernation 会丢弃它(零 durable 写的取舍,README 有记录)。 */
export const systemTimer: RelayTimer = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

// --- 令牌桶(每连接,§4.3 滥用防护)---------------------------------------------------

/** 惰性补币的令牌桶:容量 = 突发额度,补充速率 = 持续速率。 */
export class TokenBucket {
  private tokens: number;
  private lastRefillMs: number;

  constructor(
    private capacity: number,
    private refillPerSec: number,
    private readonly now: () => number,
  ) {
    this.tokens = capacity;
    this.lastRefillMs = now();
  }

  /** 调整容量与补充速率,已有余量按容量比例缩放(anchor 按 1+viewer 数放大)。 */
  rescale(capacity: number, refillPerSec: number): void {
    if (capacity !== this.capacity && this.capacity > 0) {
      this.tokens = Math.min(capacity, (this.tokens * capacity) / this.capacity);
    }
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
  }

  /** 取一个令牌;不足时返回需要等待的毫秒数(随 info.ratelimit 告知对端)。 */
  take(): { ok: true } | { ok: false; retryAfterMs: number } {
    const now = this.now();
    const elapsedSec = Math.max(0, now - this.lastRefillMs) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
    this.lastRefillMs = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true };
    }
    return { ok: false, retryAfterMs: Math.ceil(((1 - this.tokens) / this.refillPerSec) * 1000) };
  }
}

// --- 纯路由逻辑 ---------------------------------------------------------------------

interface ConnEntry {
  sock: RelaySocket;
  /** viewer 已注册的发送方 did(anchor 恒为 null);did 随首个带 did 的帧登记。 */
  did: string | null;
  bucket: TokenBucket;
}

export interface RelaySessionLogicOptions {
  /** 本 DO 的会话 id(idFromName 的名字);envelope 的 sid 必须与它一致。 */
  sid: string;
  timer?: RelayTimer;
  now?: () => number;
  /** viewer 的 did 登记回调(接线层用它把 did 挂到 socket attachment,跨 hibernation 恢复)。 */
  onDidBound?: (sock: RelaySocket, did: string) => void;
  /**
   * APNs 推送发送器（官方中转）；未注入 = 未配置 → push.request 降级回 disabled，
   * 不影响普通转发。只在 anchor 连接上触发。
   */
  pushSender?: RelayPushSender;
}

/** 推送结果幂等缓存（仅内存、尽力而为）：只缓存 sent / unregistered 终态。 */
const PUSH_RESULT_CACHE_TTL_MS = 5 * 60 * 1000;
const PUSH_RESULT_CACHE_MAX = 128;

/**
 * 会话内路由表与转发状态机。转发规则(设计 §4.3 的表):
 *
 * | 帧类型                      | 来源   | 动作                          |
 * | --------------------------- | ------ | ----------------------------- |
 * | event(带目标 did)         | anchor | 定向给该 viewer(未注册丢弃) |
 * | event(无 did,协议保留)   | anchor | 广播给全部 viewers            |
 * | rpc / pairing / hello       | viewer | 转发给 anchor                 |
 * | rpc / kick / error(带 did) | anchor | 定向给该 viewer(未注册丢弃) |
 * | ping                        | 任一   | 应用层回 pong                 |
 *
 * event 走定向是 WP6 三端联调的修订:E2E 加密按设备(每端点独立会话密钥),一帧
 * 密文只能服务一个端点;DO 盲广播会把 A 的密文转给 B,B 解不开(多端点下甚至
 * 互相污染到「被误踢」)。anchor 对同一事件按端点各封一帧、带 did 定向。
 *
 * DO 自产帧(pong / signal / 服务端 kick / error)走 envelope 的 info 明文字段,
 * `n` 恒 0。成员资格校验在中转之外:join 后合法性由 anchor 在 E2E 帧内校验,
 * 失败由 anchor 发 kick(设计 §4.3)。
 */
export class RelaySessionLogic {
  private readonly sid: string;
  private readonly timer: RelayTimer;
  private readonly clock: () => number;
  private readonly onDidBound?: (sock: RelaySocket, did: string) => void;
  private readonly pushSender?: RelayPushSender;
  /** requestId → 已完成的确定性结果（sent / unregistered），5 分钟内幂等回放。 */
  private readonly pushCache = new Map<string, { at: number; result: RelayPushResult }>();
  /** requestId → 进行中的推送（重复请求合并到同一次 APNs 调用）。 */
  private readonly pushInFlight = new Map<string, Promise<RelayPushResult>>();
  private anchor: ConnEntry | null = null;
  private readonly viewers = new Map<RelaySocket, ConnEntry>();
  private readonly didIndex = new Map<string, RelaySocket>();
  /** anchor 断开后的保活定时器句柄;null = 未在保活窗口内。 */
  private ttlHandle: unknown = null;
  /**
   * 会话从未见过 anchor 的起始时刻(anchor 在场或已断开进保活窗口时为 null):
   * viewer 先于 anchor 加入的会话不能靠 30s ping 无限续住,超时按 session_idle 逐出。
   */
  private noAnchorSince: number | null = null;
  /** anchor 离场期间错过的 viewer_left;anchor 回来时补发(内存态,零持久化)。 */
  private readonly pendingViewerLeft = new Set<string>();

  constructor(options: RelaySessionLogicOptions) {
    this.sid = options.sid;
    this.timer = options.timer ?? systemTimer;
    this.clock = options.now ?? Date.now;
    this.onDidBound = options.onDidBound;
    this.pushSender = options.pushSender;
  }

  get hasAnchor(): boolean {
    return this.anchor !== null;
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  hasViewerCapacity(): boolean {
    return this.viewers.size < RELAY_MAX_VIEWERS;
  }

  /**
   * anchor 加入(桌面主动外连)。恒 ≤1:第二个连接顶掉旧的——旧连接收
   * `signal replaced` 后关闭;保活窗口内重连则取消逐出并广播 `anchor_online`。
   */
  joinAnchor(sock: RelaySocket): void {
    const previous = this.anchor;
    // 先换人再关旧连接:旧连接的 onClose 里 anchor 已是新连接,不会误广播 offline
    this.anchor = { sock, did: null, bucket: this.newBucket() };
    if (previous) {
      this.sendInfo(previous.sock, 'signal', { kind: 'replaced' });
      previous.sock.close(1000, 'anchor replaced');
    }
    // 首个 anchor 回场也要通知先于 anchor 进场的 viewer(它们可能在等配对,
    // 手机端收到 anchor_online 会重发配对请求);TTL 窗口内重连同样通知。
    // 替换旧 anchor(僵尸:桌面侧断链、close 帧没到 DO)同样通知(审查修复
    // 2026-10):僵尸被对账回路由表时 noAnchorSince 已被清空,不补 previous
    // 条件的话真 anchor 回场永远不广播——viewer 的 pong 一直正常(活性判定
    // 永不触发)而请求发给僵尸全部丢失,界面冻死。重发 hello 是幂等自愈:
    // hub 对 hello 走 replaced 流程并移植双向计数器。
    if (this.clearTtl() || this.noAnchorSince !== null || previous !== null)
      this.broadcastInfo('signal', { kind: 'anchor_online' });
    // anchor 回场:补发离场期间错过的 viewer_left(桌面据此清掉早退的端点)
    if (this.pendingViewerLeft.size > 0) {
      for (const did of this.pendingViewerLeft) {
        this.sendInfo(sock, 'signal', { kind: 'viewer_left', did });
      }
      this.pendingViewerLeft.clear();
    }
    this.noAnchorSince = null;
  }

  /** viewer 加入(每个遥控端一条连接);超过上限拒绝并直接关闭。 */
  joinViewer(sock: RelaySocket): boolean {
    if (!this.hasViewerCapacity()) {
      sock.close(1013, 'too many viewers');
      return false;
    }
    if (this.anchor === null) this.noAnchorSince ??= this.clock();
    this.viewers.set(sock, { sock, did: null, bucket: this.newBucket() });
    return true;
  }

  /**
   * 显式登记 viewer 的 did(接线层在 hibernation 重建时用 attachment 恢复);
   * 与「首个带 did 的帧注册」走同一条路径(bindDid)。
   */
  registerViewerDid(sock: RelaySocket, did: string): void {
    if (!this.viewers.has(sock)) return;
    this.bindDid(sock, did);
  }

  /**
   * 收到文本帧:尺寸 / 版本 / 形状校验 → 令牌桶 → 按帧类型转发。
   * `push.request` 需要异步调用 APNs：返回的 Promise 在结果回写后 resolve
   *（Workers DO 侧 await 它保持 DO 存活；普通帧返回 undefined）。
   */
  onMessage(sock: RelaySocket, data: string): Promise<void> | void {
    const entry = this.entryOf(sock);
    if (!entry) return; // 未 join 的连接(接线层保证先 join),忽略
    // 从未等到 anchor 的会话不能靠 ping 无限续住:与 anchor 断开的保活窗口同限,
    // 超时按 session_idle 逐出全部 viewer(审查修复;hibernation 唤醒后此时间戳
    // 丢失,退化为尽力而为)。
    if (
      this.anchor === null &&
      this.noAnchorSince !== null &&
      this.clock() - this.noAnchorSince >= RELAY_ANCHOR_TTL_MS
    ) {
      this.onTtlExpired();
      return;
    }
    if (utf8Bytes(data) > RELAY_MAX_FRAME_BYTES) {
      this.reject(sock, 'error', { kind: 'bad_frame', message: 'frame exceeds size limit' }, 1009);
      return;
    }
    const parsed = parseEnvelope(data);
    if (!parsed.ok) {
      this.reject(sock, 'error', { kind: 'bad_frame', message: parsed.message }, 1008);
      return;
    }
    if (parsed.frame.sid !== this.sid) {
      this.reject(sock, 'error', { kind: 'bad_frame', message: 'sid mismatch' }, 1008);
      return;
    }
    if (this.anchor?.sock === sock) {
      // anchor 的入站预算按在册 viewer 数放大(审查修复):同一事件按端点各封一帧,
      // 5 viewers × 10Hz 合流事件就能打满单连接 30/s 的桶而自我踢除。
      const scale = 1 + this.viewers.size;
      entry.bucket.rescale(RELAY_RATE_BURST * scale, RELAY_RATE_SUSTAINED_PER_SEC * scale);
    }
    const take = entry.bucket.take();
    if (!take.ok) {
      // 令牌桶超限:info.ratelimit 告知等待时长后断开(设计 §4.3)
      this.reject(sock, 'kick', { kind: 'ratelimit', retryAfterMs: take.retryAfterMs }, 1008);
      return;
    }
    const frame = parsed.frame;
    if (frame.type === 'ping') {
      this.sendInfo(sock, 'pong', { kind: 'pong', ts: this.clock() });
      return;
    }
    if (this.anchor?.sock === sock) return this.routeFromAnchor(sock, frame, data);
    this.routeFromViewer(sock, frame, data);
  }

  /** 收到二进制帧:协议只有文本 JSON,直接按坏帧断开(接线层转发到这)。 */
  onBinary(sock: RelaySocket): void {
    if (!this.entryOf(sock)) return;
    this.reject(
      sock,
      'error',
      { kind: 'bad_frame', message: 'binary frames are not allowed' },
      1008,
    );
  }

  /** 连接断开:anchor → 广播 anchor_offline + 保活 TTL;viewer → 摘除路由表。 */
  onClose(sock: RelaySocket): void {
    if (this.anchor?.sock === sock) {
      this.dropAnchor();
      return;
    }
    const entry = this.viewers.get(sock) ?? null;
    const did = entry?.did ?? null;
    this.detach(sock);
    // viewer 断开通知 anchor(WP6 加固):桌面据此清端点,设备列表/托盘不再虚高。
    // did 未登记(没发过带 did 的帧)无从告知,跳过;anchor 离场期间先攒着,
    // anchor 回场时补发(审查修复:原先直接丢弃,桌面端点会永久残留)。
    if (did !== null) {
      if (this.anchor !== null)
        this.sendInfo(this.anchor.sock, 'signal', { kind: 'viewer_left', did });
      else this.pendingViewerLeft.add(did);
    }
  }

  // -- 内部 ------------------------------------------------------------------

  private newBucket(): TokenBucket {
    return new TokenBucket(RELAY_RATE_BURST, RELAY_RATE_SUSTAINED_PER_SEC, this.clock);
  }

  private entryOf(sock: RelaySocket): ConnEntry | null {
    if (this.anchor?.sock === sock) return this.anchor;
    return this.viewers.get(sock) ?? null;
  }

  private routeFromAnchor(
    sock: RelaySocket,
    frame: RelayEnvelopeView,
    raw: string,
  ): Promise<void> | void {
    switch (frame.type) {
      case 'event': {
        // E2E 按设备加密(WP6 修订):带 did 的 event 定向;无 did 的保留广播语义
        if (frame.did !== undefined) {
          const target = this.didIndex.get(frame.did);
          if (!target) return;
          target.send(raw);
          return;
        }
        for (const viewer of this.viewers.keys()) viewer.send(raw);
        return;
      }
      case 'rpc':
      case 'pairing':
      case 'hello':
      case 'kick':
      case 'error': {
        // anchor 定向帧:带目标 did;未注册 did 的帧静默丢弃(不回错误,防探测)
        const target = frame.did === undefined ? undefined : this.didIndex.get(frame.did);
        if (!target) return;
        target.send(raw);
        if (frame.type === 'kick') {
          // kick = 踢除:送达后关闭目标连接,释放 viewer 名额(设计 §4.4 撤销链路)
          this.detach(target);
          target.close(1000, 'kicked');
        }
        return;
      }
      case 'push.request':
        // 中继推送（APNs）：只有当前 anchor 可触发；明文 data，结果异步回写。
        return this.handlePushRequest(sock, frame);
      default:
        // pong / signal 是 DO 自产帧,anchor 不得伪造;ping 已在 onMessage 处理；
        // push.result 由中转自产，anchor 发来的同样丢弃。
        return;
    }
  }

  /**
   * 处理 anchor 的 `push.request`：校验载荷 → 幂等合并 → 调 APNs 发送器 →
   * 把 `push.result` 回给仍在该会话上的 anchor。绝不因推送失败断开/影响转发。
   */
  private handlePushRequest(sock: RelaySocket, frame: RelayEnvelopeView): Promise<void> | void {
    const parsed = parsePushRequest(frame.data);
    if (!parsed.ok) {
      this.sendPushResult(sock, frame.did, {
        requestId: parsed.requestId,
        status: 'invalid',
        reason: parsed.reason,
      });
      return;
    }
    const request = parsed.request;
    if (frame.did === undefined) {
      this.sendPushResult(sock, undefined, {
        requestId: request.requestId,
        status: 'invalid',
        reason: 'missing did',
      });
      return;
    }
    const did = frame.did;
    if (this.pushSender === undefined) {
      this.sendPushResult(sock, did, {
        requestId: request.requestId,
        status: 'disabled',
        reason: 'apns_not_configured',
      });
      return;
    }
    const now = this.clock();
    const cached = this.pushCache.get(request.requestId);
    if (cached !== undefined && now - cached.at < PUSH_RESULT_CACHE_TTL_MS) {
      this.sendPushResult(sock, did, cached.result);
      return;
    }
    if (cached !== undefined) this.pushCache.delete(request.requestId);

    const inflight = this.pushInFlight.get(request.requestId);
    if (inflight !== undefined) {
      return inflight.then((result) => this.sendPushResult(sock, did, result));
    }

    const sender = this.pushSender;
    const delivery = (async (): Promise<RelayPushResult> => {
      try {
        const outcome = await sender.send(request);
        const result: RelayPushResult = { requestId: request.requestId, ...outcome };
        if (result.status === 'sent' || result.status === 'unregistered') {
          this.rememberPushResult(request.requestId, result);
        }
        return result;
      } catch {
        // 发送器内部已兜底；这里再保险一次：任何异常都不能影响中转转发。
        return {
          requestId: request.requestId,
          status: 'failed',
          reason: 'sender_error',
          retryable: true,
        };
      }
    })();
    const tracked = delivery.then((result) => {
      // 进行中同 id 请求已合并，不会覆盖此表项；完成后直接摘除。
      this.pushInFlight.delete(request.requestId);
      return result;
    });
    this.pushInFlight.set(request.requestId, tracked);
    return tracked.then((result) => this.sendPushResult(sock, did, result));
  }

  private rememberPushResult(requestId: string, result: RelayPushResult): void {
    this.pushCache.delete(requestId);
    this.pushCache.set(requestId, { at: this.clock(), result });
    while (this.pushCache.size > PUSH_RESULT_CACHE_MAX) {
      const oldest = this.pushCache.keys().next().value;
      if (oldest === undefined) break;
      this.pushCache.delete(oldest);
    }
  }

  /** 回写推送结果：只在触发请求的 anchor 仍是当前 anchor 时发送（防旧连接误收）。 */
  private sendPushResult(
    sock: RelaySocket,
    did: string | undefined,
    result: RelayPushResult,
  ): void {
    if (this.anchor?.sock !== sock) return;
    try {
      sock.send(buildPushResultFrame(this.sid, did, result));
    } catch {
      // 连接可能刚关闭（close 事件尚未处理）：结果丢弃，不影响其他连接。
    }
  }

  private routeFromViewer(sock: RelaySocket, frame: RelayEnvelopeView, raw: string): void {
    switch (frame.type) {
      case 'rpc':
      case 'pairing':
      case 'hello':
        // viewer → anchor 帧带发送方 did:首个带 did 的帧注册进路由表
        if (frame.did !== undefined) this.bindDid(sock, frame.did);
        if (this.anchor) {
          this.anchor.sock.send(raw); // anchor 在线:原样转发
        } else if (frame.type === 'hello') {
          // anchor 离线(TTL 窗口内)时 hello 无处转发:显式回 anchor_offline,
          // 让手机端知道桌面不在线(旧行为静默丢弃,手机误判已连接)。rpc / pairing
          // 保持原语义(配对请求在 anchor_online 信号后由手机重发)。
          this.sendInfo(sock, 'signal', { kind: 'anchor_offline' });
        }
        return;
      default:
        // event / kick / error / signal / pong:viewer 不得伪造 anchor 或 DO 的帧
        return;
    }
  }

  private bindDid(sock: RelaySocket, did: string): void {
    const entry = this.viewers.get(sock);
    if (!entry) return;
    const existing = this.didIndex.get(did);
    if (existing && existing !== sock) {
      // 同 did 新连接顶掉旧连接:旧连接收 signal replaced 后关闭
      this.sendInfo(existing, 'signal', { kind: 'replaced' });
      this.detach(existing);
      existing.close(1000, 'replaced');
    }
    if (entry.did !== null && this.didIndex.get(entry.did) === sock)
      this.didIndex.delete(entry.did);
    entry.did = did;
    this.didIndex.set(did, sock);
    this.onDidBound?.(sock, did);
  }

  /** 从路由表摘除(不发信号);全空时取消保活 TTL 并重置无 anchor 计时。 */
  private detach(sock: RelaySocket): void {
    const entry = this.viewers.get(sock);
    if (entry) {
      if (entry.did !== null && this.didIndex.get(entry.did) === sock) {
        this.didIndex.delete(entry.did);
      }
      this.viewers.delete(sock);
    }
    if (this.viewers.size === 0) {
      // 下一位 viewer 重新起算无 anchor 的等待窗口,不继承上一批的超时。
      this.noAnchorSince = null;
      if (this.anchor === null) this.clearTtl();
    }
  }

  /** 保活 TTL 到期:signal session_idle 后关闭全部连接,会话逐出。 */
  private onTtlExpired(): void {
    this.ttlHandle = null;
    this.broadcastInfo('signal', { kind: 'session_idle' });
    for (const sock of [...this.viewers.keys()]) {
      this.detach(sock);
      sock.close(1000, 'session idle');
    }
  }

  /** 坏帧 / 限流断开的公共路径:先发 info 帧,再摘除、关闭。 */
  private reject(
    sock: RelaySocket,
    type: RelayServerFrameType,
    info: RelayInfo,
    closeCode: number,
  ): void {
    this.sendInfo(sock, type, info);
    // 被拒的是 anchor 时同步清路由表(审查修复):否则在 close 事件到达前,
    // viewer 帧还会发给已关闭的 socket,workerd 对关闭 socket 的 send 会抛。
    if (this.anchor?.sock === sock) this.dropAnchor();
    this.detach(sock);
    sock.close(closeCode, info.kind);
  }

  /** anchor 离场的公共路径(onClose 与 reject 共用):广播 offline + 武装保活 TTL。 */
  private dropAnchor(): void {
    this.anchor = null;
    if (this.viewers.size === 0) return; // 全空即逐出:DO 无 durable 写,重建零成本
    this.broadcastInfo('signal', { kind: 'anchor_offline' });
    this.clearTtl();
    this.ttlHandle = this.timer.set(() => this.onTtlExpired(), RELAY_ANCHOR_TTL_MS);
  }

  private sendInfo(sock: RelaySocket, type: RelayServerFrameType, info: RelayInfo): void {
    sock.send(buildInfoFrame(this.sid, type, info));
  }

  private broadcastInfo(type: RelayServerFrameType, info: RelayInfo): void {
    const raw = buildInfoFrame(this.sid, type, info);
    for (const viewer of this.viewers.keys()) viewer.send(raw);
  }

  /** 取消保活定时器;返回是否确有定时器被取消。 */
  private clearTtl(): boolean {
    if (this.ttlHandle === null) return false;
    this.timer.clear(this.ttlHandle);
    this.ttlHandle = null;
    return true;
  }
}
