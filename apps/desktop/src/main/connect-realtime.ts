import { Centrifuge, UnauthorizedError } from 'centrifuge';
import type { ConnectRealtimeToken } from './connect-account';

/**
 * 阶段 2 步骤 7：Connect IM 实时提示连接（主进程）。
 *
 * Centrifugo 只负责「有新事件了」提示：连接令牌由主进程向 Connect 申请
 * （令牌与 WebSocket 都不经过渲染层），订阅个人频道 `user:{userId}`，
 * 收到 `{"type":"sync","cursor":N}` 后只把 cursor 通知渲染层，由渲染层调
 * `platform.chat.sync()` 拉取权威事件。连不上 / 未配置 Centrifugo 时
 * 返回 unavailable，渲染层降级为 30s 轮询。
 */
export type ConnectRealtimeStatus =
  'idle' | 'connecting' | 'connected' | 'disconnected' | 'unavailable';

export interface ConnectRealtimeHint {
  cursor: number | null;
}

/** centrifuge 订阅最小结构面（测试可注入 fake）。 */
export interface CentrifugeSubscriptionLike {
  on(event: string, listener: (ctx: unknown) => void): unknown;
  subscribe(): void;
  unsubscribe(): void;
}

/** centrifuge 客户端最小结构面（测试可注入 fake）。 */
export interface CentrifugeClientLike {
  on(event: string, listener: (ctx: unknown) => void): unknown;
  connect(): void;
  disconnect(): void;
  newSubscription?(channel: string): CentrifugeSubscriptionLike;
}

export interface ConnectRealtimeDeps {
  getToken(): Promise<ConnectRealtimeToken | null>;
  onSyncHint?(hint: ConnectRealtimeHint): void;
  onStatus?(status: ConnectRealtimeStatus, detail?: string): void;
  log?(message: string, error?: unknown): void;
  createClient?(wsUrl: string, options: Record<string, unknown>): CentrifugeClientLike;
  /** 自定义 WebSocket 构造器（测试注入；默认 Node/Electron 全局 WebSocket）。 */
  websocket?: unknown;
}

function errorCodeOf(error: unknown): string | null {
  if (error instanceof Error) {
    try {
      const parsed = JSON.parse(error.message) as { code?: unknown };
      if (typeof parsed.code === 'string') return parsed.code;
    } catch {
      // 非 JSON 包装错误：按普通错误处理。
    }
  }
  return null;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseSyncHint(data: unknown): ConnectRealtimeHint | null {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  const obj = data as Record<string, unknown>;
  if (obj.type !== 'sync') return null;
  const cursor = typeof obj.cursor === 'number' && Number.isFinite(obj.cursor) ? obj.cursor : null;
  return { cursor };
}

export class ConnectRealtime {
  readonly #deps: ConnectRealtimeDeps;
  #client: CentrifugeClientLike | null = null;
  #subscriptions: CentrifugeSubscriptionLike[] = [];
  #status: ConnectRealtimeStatus = 'idle';
  #startToken = 0;

  constructor(deps: ConnectRealtimeDeps) {
    this.#deps = deps;
  }

  get status(): ConnectRealtimeStatus {
    return this.#status;
  }

  #emitStatus(status: ConnectRealtimeStatus, detail?: string): void {
    if (this.#status === status && detail === undefined) return;
    this.#status = status;
    this.#deps.onStatus?.(status, detail);
  }

  async start(): Promise<void> {
    this.stop();
    const startToken = ++this.#startToken;
    this.#emitStatus('connecting');
    let token: ConnectRealtimeToken | null;
    try {
      token = await this.#deps.getToken();
    } catch (error) {
      if (startToken !== this.#startToken) return;
      const code = errorCodeOf(error);
      this.#deps.log?.(
        `获取实时连接令牌失败${code === null ? '' : `（${code}）`}`,
        error instanceof Error ? error.message : error,
      );
      this.#emitStatus('unavailable', code ?? 'token_failed');
      return;
    }
    if (startToken !== this.#startToken) return;
    if (token === null) {
      this.#emitStatus('unavailable', 'not_authenticated');
      return;
    }
    const channels = token.channels.length > 0 ? token.channels : [];
    if (channels.length === 0) {
      this.#emitStatus('unavailable', 'no_channels');
      return;
    }
    const getToken = async (): Promise<string> => {
      const next = await this.#deps.getToken();
      if (next === null) throw new UnauthorizedError('Connect account is not authenticated');
      return next.token;
    };
    const createClient =
      this.#deps.createClient ??
      ((wsUrl: string, options: Record<string, unknown>): CentrifugeClientLike => {
        const websocket = this.#deps.websocket ?? (globalThis as { WebSocket?: unknown }).WebSocket;
        return new Centrifuge(wsUrl, {
          ...options,
          ...(websocket === undefined ? {} : { websocket }),
        } as ConstructorParameters<typeof Centrifuge>[1]);
      });
    const client = createClient(token.wsUrl, {
      token: token.token,
      getToken,
      timeout: 8000,
      minReconnectDelay: 1000,
      maxReconnectDelay: 30000,
    });
    this.#client = client;
    // 待订阅频道：只有订阅成功（Centrifugo subscribe proxy 校验通过后触发 subscribed）才上报
    // connected；订阅被拒（device_revoked / channel_not_allowed 等）上报 disconnected 降级，
    // 渲染层退回 30s 轮询，不再假装已连接。
    const pendingSubscriptions: CentrifugeSubscriptionLike[] = [];
    const subscribed = new Set<CentrifugeSubscriptionLike>();
    const extractDetail = (ctx: unknown): string | undefined => {
      const error = recordOf(ctx)?.error;
      if (error instanceof Error) return error.message;
      if (error === undefined || error === null) return undefined;
      return String(error);
    };
    const emitConnectedIfSubscribed = (): void => {
      if (startToken !== this.#startToken) return;
      if (pendingSubscriptions.length === 0) return;
      if (subscribed.size === pendingSubscriptions.length) this.#emitStatus('connected');
    };
    client.on('connected', () => {
      if (startToken !== this.#startToken) return;
      // 有订阅时保持 connecting，等所有频道 subscribed 才置 connected；无订阅能力的旧客户端直接连接成功。
      if (pendingSubscriptions.length === 0) this.#emitStatus('connected');
    });
    client.on('disconnected', (ctx: unknown) => {
      if (startToken !== this.#startToken) return;
      subscribed.clear();
      const reason = recordOf(ctx)?.reason;
      this.#emitStatus('disconnected', typeof reason === 'string' ? reason : 'disconnected');
    });
    client.on('error', (ctx: unknown) => {
      if (startToken !== this.#startToken) return;
      const detail = extractDetail(ctx);
      this.#deps.log?.('实时连接错误', detail);
    });
    const handlePublication = (ctx: unknown): void => {
      if (startToken !== this.#startToken) return;
      const hint = parseSyncHint(recordOf(ctx)?.data);
      if (hint !== null) this.#deps.onSyncHint?.(hint);
    };
    // 连接 token 不再声明 channels / subs（Centrifugo 的 subscribe proxy 不代理 token 声明的订阅），
    // 由客户端显式订阅个人频道 `user:{userId}`：Centrifugo 会先回调 Connect 的订阅校验端点
    // （核对设备未吊销 / security_version / 会话有效），通过后才建立订阅并投递 sync 提示。
    for (const channel of channels) {
      if (typeof client.newSubscription !== 'function') break;
      const sub = client.newSubscription(channel);
      pendingSubscriptions.push(sub);
      sub.on('publication', handlePublication);
      sub.on('subscribed', () => {
        if (startToken !== this.#startToken) return;
        subscribed.add(sub);
        emitConnectedIfSubscribed();
      });
      sub.on('unsubscribed', (ctx: unknown) => {
        if (startToken !== this.#startToken) return;
        subscribed.delete(sub);
        const reason = recordOf(ctx)?.reason;
        const detail = typeof reason === 'string' ? reason : 'unsubscribed';
        this.#deps.log?.('实时频道退订', detail);
        this.#emitStatus('disconnected', detail);
      });
      sub.on('error', (ctx: unknown) => {
        if (startToken !== this.#startToken) return;
        subscribed.delete(sub);
        const detail = extractDetail(ctx);
        this.#deps.log?.('实时频道订阅错误', detail);
        // 订阅被 proxy 拒绝（如 device_revoked / channel_not_allowed）：上报降级，渲染层改走轮询。
        this.#emitStatus('disconnected', detail ?? 'subscription_error');
      });
      this.#subscriptions.push(sub);
      sub.subscribe();
    }
    // 兼容旧版连接 token（带 subs / channels 声明时出版物从 client 级 publication 事件到达）。
    client.on('publication', handlePublication);
    client.on('unsubscribed', (ctx: unknown) => {
      if (startToken !== this.#startToken) return;
      const reason = recordOf(ctx)?.reason;
      this.#deps.log?.('实时频道退订', typeof reason === 'string' ? reason : undefined);
    });
    client.connect();
  }

  stop(): void {
    this.#startToken += 1;
    const client = this.#client;
    this.#client = null;
    const subscriptions = this.#subscriptions;
    this.#subscriptions = [];
    for (const sub of subscriptions) {
      try {
        sub.unsubscribe();
      } catch {
        // 退订过程中忽略。
      }
    }
    if (client !== null) {
      try {
        client.disconnect();
      } catch {
        // 断开过程中忽略。
      }
    }
    if (this.#status !== 'idle') this.#emitStatus('idle');
  }
}
