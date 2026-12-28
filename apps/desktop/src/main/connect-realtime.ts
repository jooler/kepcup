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

/** centrifuge 客户端最小结构面（测试可注入 fake）。 */
export interface CentrifugeClientLike {
  on(event: string, listener: (ctx: unknown) => void): unknown;
  connect(): void;
  disconnect(): void;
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
    client.on('connected', () => {
      if (startToken !== this.#startToken) return;
      this.#emitStatus('connected');
    });
    client.on('disconnected', (ctx: unknown) => {
      if (startToken !== this.#startToken) return;
      const reason = recordOf(ctx)?.reason;
      this.#emitStatus('disconnected', typeof reason === 'string' ? reason : 'disconnected');
    });
    client.on('error', (ctx: unknown) => {
      if (startToken !== this.#startToken) return;
      const error = recordOf(ctx)?.error;
      const detail =
        error instanceof Error ? error.message : error === undefined ? undefined : String(error);
      this.#deps.log?.('实时连接错误', detail);
    });
    // connect token 的 `subs` 声明会让 Centrifugo 建立 server-side subscription；
    // 出版物从 client 级 `publication` 事件到达（再订阅同一频道会得到 105 already subscribed）。
    client.on('publication', (ctx: unknown) => {
      if (startToken !== this.#startToken) return;
      const hint = parseSyncHint(recordOf(ctx)?.data);
      if (hint !== null) this.#deps.onSyncHint?.(hint);
    });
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
