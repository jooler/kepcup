import { describe, expect, it } from 'vitest';
import { AppError } from '@kepcup/shared';
import {
  buildRealtimeConnect,
  createRealtimeSession,
  realtimeErrorFromEvent,
  type RealtimeProtocol,
} from '../../src/media/realtime.js';
import type {
  RealtimeSession,
  RealtimeSessionEvent,
  VendorCallContext,
} from '../../src/media/types.js';

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

type SocketListener = (event?: unknown) => void;

/** 手控 WebSocket：手动触发 open / message / error / close，记录发送帧与构造参数。 */
class ManualSocket {
  static last: ManualSocket | null = null;
  static instances: ManualSocket[] = [];
  readonly url: string;
  readonly options: { headers?: Record<string, string> } | undefined;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly listeners = new Map<string, SocketListener[]>();
  closeCalls = 0;
  throwOnSend = false;

  constructor(url: string, options?: { headers?: Record<string, string> }) {
    this.url = url;
    this.options = options;
    ManualSocket.instances.push(this);
    ManualSocket.last = this;
  }

  send(data: string): void {
    if (this.throwOnSend) throw new Error('socket is closed');
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closeCalls += 1;
    this.emit('close', { code: 1000, reason: '' });
  }

  addEventListener(type: string, listener: SocketListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, event?: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

const INPUT_AUDIO = { encoding: 'pcm16le', channels: 1, sampleRateHz: 16_000 } as const;
const OUTPUT_AUDIO = { encoding: 'pcm16le', channels: 1, sampleRateHz: 24_000 } as const;

function fakeProtocol(overrides: Partial<RealtimeProtocol> = {}): RealtimeProtocol {
  return {
    inputAudio: INPUT_AUDIO,
    outputAudio: OUTPUT_AUDIO,
    connect: () => ({
      url: 'wss://rt.example/live?model=m',
      headers: { Authorization: 'Bearer k' },
    }),
    sessionFrames: (_params, eventId) => [{ type: 'session.update', event_id: eventId }],
    audioFrame: (pcm, eventId) => ({ type: 'audio', event_id: eventId, audio: pcm }),
    textFrame: (text, eventId) => ({ type: 'text', event_id: eventId, text }),
    closeFrame: (eventId) => ({ type: 'close', event_id: eventId }),
    interpret: (raw) => {
      const type = raw['type'];
      if (type === 'ready') return { ready: true };
      if (type === 'audio') {
        return { events: [{ type: 'output-audio', audioBase64: String(raw['delta'] ?? '') }] };
      }
      if (type === 'closed') {
        return { events: [{ type: 'closed', reason: String(raw['reason'] ?? '') }] };
      }
      if (type === 'error') {
        return {
          events: [
            {
              type: 'error',
              message: String(raw['message'] ?? 'err'),
              recoverable: false,
              ...(typeof raw['code'] === 'string' ? { code: raw['code'] } : {}),
            },
          ],
        };
      }
      return {};
    },
    ...overrides,
  };
}

function ctx(overrides: Partial<VendorCallContext> = {}): VendorCallContext {
  return {
    vendor: 'dashscope',
    baseUrl: 'https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    apiKey: 'sk-test',
    logger: LOGGER,
    webSocketImpl: ManualSocket as never,
    ...overrides,
  };
}

async function nextEvent(session: RealtimeSession): Promise<RealtimeSessionEvent> {
  const iterator = session.events()[Symbol.asyncIterator]();
  const result = await iterator.next();
  if (result.done === true) throw new Error('event stream ended unexpectedly');
  return result.value;
}

describe('实时语音通用会话驱动（media/realtime.ts）', () => {
  it('按协议描述建连 / 会话帧 / 标准化事件（注入 output-audio 采样率）/ 关闭握手', async () => {
    const ctxValue = ctx();
    const session = createRealtimeSession(ctxValue, fakeProtocol(), { instructions: 'hi' });
    expect(session.audioFormat).toEqual({ input: INPUT_AUDIO, output: OUTPUT_AUDIO });
    const socket = ManualSocket.last!;
    expect(socket.url).toBe('wss://rt.example/live?model=m');
    expect(socket.options?.headers).toEqual({ Authorization: 'Bearer k' });

    let readyResolved = false;
    void session.ready.then(() => {
      readyResolved = true;
    });
    socket.emit('open');
    expect(socket.sent[0]).toMatchObject({ type: 'session.update' });
    expect(typeof socket.sent[0]!['event_id']).toBe('string');
    await Promise.resolve();
    expect(readyResolved).toBe(false);

    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    await session.ready;
    expect(readyResolved).toBe(true);

    session.sendAudio('AAAA');
    session.sendText('你好');
    expect(socket.sent[1]).toMatchObject({ type: 'audio', audio: 'AAAA' });
    expect(socket.sent[2]).toMatchObject({ type: 'text', text: '你好' });

    socket.emit('message', { data: JSON.stringify({ type: 'audio', delta: 'QUJD' }) });
    await expect(nextEvent(session)).resolves.toEqual({
      type: 'output-audio',
      audioBase64: 'QUJD',
      sampleRateHz: 24_000,
    });

    // 服务端确认关闭：补发 closed 事件并主动断开底层连接（避免 socket 泄漏）。
    socket.emit('message', { data: JSON.stringify({ type: 'closed', reason: 'server_done' }) });
    await expect(nextEvent(session)).resolves.toMatchObject({
      type: 'closed',
      reason: 'server_done',
    });
    expect(socket.closeCalls).toBe(1);
    await expect(session.close()).resolves.toBeUndefined();
    expect(socket.closeCalls).toBe(1);
  });

  it('close 发关闭帧并等待服务端确认；超时后强制断开连接', async () => {
    const session = createRealtimeSession(ctx(), fakeProtocol(), {});
    const socket = ManualSocket.last!;
    socket.emit('open');
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    await session.ready;

    const closing = session.close();
    expect(socket.sent.at(-1)).toMatchObject({ type: 'close' });
    expect(socket.closeCalls).toBe(0);
    socket.emit('message', { data: JSON.stringify({ type: 'closed', reason: 'bye' }) });
    await expect(closing).resolves.toBeUndefined();
    expect(socket.closeCalls).toBe(1);

    // 超时兜底：不依赖服务端 session.closed，closeTimeoutMs 到点强制 close。
    const hanging = createRealtimeSession(ctx(), fakeProtocol(), {}, { closeTimeoutMs: 20 });
    const socket2 = ManualSocket.last!;
    socket2.emit('open');
    socket2.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    await hanging.ready;
    await expect(hanging.close()).resolves.toBeUndefined();
    expect(socket2.closeCalls).toBe(1);
  });

  it('迭代器提前 return：主动断开底层连接，后续帧不再入队（流不会复活）', async () => {
    const session = createRealtimeSession(ctx(), fakeProtocol(), {});
    const socket = ManualSocket.last!;
    socket.emit('open');
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    await session.ready;
    socket.emit('message', { data: JSON.stringify({ type: 'audio', delta: 'QUJD' }) });

    const iterator = session.events()[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { type: 'output-audio', audioBase64: 'QUJD' },
    });
    // 模拟 for await … break：迭代器 return 应关 socket 并结束流。
    await expect(iterator.return?.()).resolves.toEqual({ value: undefined, done: true });
    expect(socket.closeCalls).toBe(1);

    // 断开后服务端再推帧（模拟残留连接 / 迟到消息）不再入队，新迭代器直接结束。
    socket.emit('message', { data: JSON.stringify({ type: 'audio', delta: 'WFla' }) });
    const fresh = session.events()[Symbol.asyncIterator]();
    await expect(fresh.next()).resolves.toEqual({ value: undefined, done: true });
    await expect(session.close()).resolves.toBeUndefined();
    expect(socket.closeCalls).toBe(1);
  });

  it('close() 等待服务端确认期间不再发送上行帧', async () => {
    const session = createRealtimeSession(ctx(), fakeProtocol(), {});
    const socket = ManualSocket.last!;
    socket.emit('open');
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    await session.ready;

    const closing = session.close();
    expect(socket.sent.at(-1)).toMatchObject({ type: 'close' });
    const sentBefore = socket.sent.length;
    session.sendAudio('AAAA');
    session.sendText('hi');
    expect(socket.sent.length).toBe(sentBefore);
    expect(socket.closeCalls).toBe(0);

    socket.emit('message', { data: JSON.stringify({ type: 'closed', reason: 'bye' }) });
    await expect(closing).resolves.toBeUndefined();
    expect(socket.closeCalls).toBe(1);
  });

  it('建连构造异常：details.reason 对 URL / apiKey 脱敏', () => {
    class ThrowingSocket {
      constructor(url: string) {
        throw new Error(`failed to open ${url}`);
      }
    }
    const protocol = fakeProtocol({
      connect: () => ({ url: 'wss://h.example/live?model=m&api_key=sk-secret' }),
    });
    try {
      createRealtimeSession(
        ctx({ webSocketImpl: ThrowingSocket as never, apiKey: 'sk-secret' }),
        protocol,
        {},
      );
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      const appError = error as AppError;
      expect(appError.code).toBe('PROVIDER_UNREACHABLE');
      const reason = String((appError.details as { reason?: unknown } | undefined)?.reason ?? '');
      expect(reason).not.toContain('sk-secret');
      expect(reason).toContain('***');
    }
  });

  it('error 事件：按 code / message 归类为可读 AppError（鉴权 / 配额 / 限流 / 其它）', () => {
    const cases: Array<[string, string, string]> = [
      ['invalid_api_key', 'bad key', 'PROVIDER_AUTH_FAILED'],
      ['unauthorized', 'unauthorized', 'PROVIDER_AUTH_FAILED'],
      ['', 'Invalid API key provided', 'PROVIDER_AUTH_FAILED'],
      ['insufficient_quota', '余额不足', 'PROVIDER_QUOTA'],
      ['rate_limit_exceeded', 'too many requests', 'PROVIDER_RATE_LIMITED'],
      ['invalid_session_configuration', 'Invalid voice', 'PROVIDER_UNAVAILABLE'],
      ['model_not_found', 'Model not found', 'INVALID_INPUT'],
      ['', '当前地域不支持该模型', 'INVALID_INPUT'],
      ['invalid_region', 'unsupported region', 'INVALID_INPUT'],
    ];
    for (const [code, message, expected] of cases) {
      const error = realtimeErrorFromEvent({ ...(code !== '' ? { code } : {}), message });
      expect(error, `${code} / ${message}`).toBeInstanceOf(AppError);
      expect(error.code).toBe(expected);
      expect(error.message).toBe(message);
    }
  });

  it('错误归类收紧：瞬时不可用、普通 permission、无「不支持 / 无效」的中文区域提示不误判', () => {
    const cases: Array<[string, string, string]> = [
      ['', 'Model is currently unavailable, please retry', 'PROVIDER_UNAVAILABLE'],
      ['', 'the permission is not required for this stream', 'PROVIDER_UNAVAILABLE'],
      ['', '当前区域没有可用节点，请稍后重试', 'PROVIDER_UNAVAILABLE'],
      ['', 'permission_denied', 'PROVIDER_AUTH_FAILED'],
      ['', '当前区域无效', 'INVALID_INPUT'],
      ['model_not_found', 'whatever', 'INVALID_INPUT'],
      ['INVALID_API_KEY', 'whatever', 'PROVIDER_AUTH_FAILED'],
      ['invalid_region', 'whatever', 'INVALID_INPUT'],
    ];
    for (const [code, message, expected] of cases) {
      const error = realtimeErrorFromEvent({ ...(code !== '' ? { code } : {}), message });
      expect(error.code, `${code} / ${message}`).toBe(expected);
      expect(error.message).toBe(message);
    }
  });

  it('就绪前收到服务端 error 帧：ready reject 为该错误并保留标准化 error 事件', async () => {
    const session = createRealtimeSession(ctx(), fakeProtocol(), {});
    const socket = ManualSocket.last!;
    socket.emit('open');
    socket.emit('message', {
      data: JSON.stringify({ type: 'error', code: 'invalid_api_key', message: '密钥无效' }),
    });
    await expect(session.ready).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_FAILED',
      message: '密钥无效',
    });
    await expect(nextEvent(session)).resolves.toMatchObject({
      type: 'error',
      code: 'invalid_api_key',
      message: '密钥无效',
      recoverable: false,
    });
  });

  it('socket error / 就绪前 close：归类错误并补发 closed 事件', async () => {
    const session = createRealtimeSession(ctx(), fakeProtocol(), {});
    const socket = ManualSocket.last!;
    socket.emit('error', {});
    await expect(session.ready).rejects.toMatchObject({ code: 'PROVIDER_UNREACHABLE' });
    await expect(nextEvent(session)).resolves.toMatchObject({ type: 'error', recoverable: false });

    const authSession = createRealtimeSession(ctx(), fakeProtocol(), {});
    const authSocket = ManualSocket.last!;
    authSocket.emit('error', { message: 'Unexpected server response: 401' });
    await expect(authSession.ready).rejects.toMatchObject({ code: 'PROVIDER_AUTH_FAILED' });
    await expect(nextEvent(authSession)).resolves.toMatchObject({
      type: 'error',
      code: 'websocket_auth_failed',
    });

    const closedSession = createRealtimeSession(ctx(), fakeProtocol(), {});
    const closedSocket = ManualSocket.last!;
    closedSocket.emit('close', { code: 1008, reason: 'invalid token' });
    await expect(closedSession.ready).rejects.toMatchObject({ code: 'PROVIDER_AUTH_FAILED' });
    await expect(nextEvent(closedSession)).resolves.toMatchObject({
      type: 'closed',
      reason: 'invalid token',
    });

    const plainClosed = createRealtimeSession(ctx(), fakeProtocol(), {});
    const plainSocket = ManualSocket.last!;
    plainSocket.emit('close', { code: 1006, reason: '' });
    await expect(plainClosed.ready).rejects.toMatchObject({ code: 'PROVIDER_UNREACHABLE' });
    await expect(nextEvent(plainClosed)).resolves.toMatchObject({
      type: 'closed',
      reason: 'connection_lost',
    });
  });

  it('关闭后发送被忽略；发送抛错包装为 PROVIDER_UNREACHABLE；缺 WebSocket 构造器报 NOT_IMPLEMENTED', async () => {
    const session = createRealtimeSession(ctx(), fakeProtocol(), {});
    const socket = ManualSocket.last!;
    socket.emit('open');
    socket.emit('message', { data: JSON.stringify({ type: 'ready' }) });
    await session.ready;
    socket.emit('close', { code: 1000, reason: '' });
    const before = socket.sent.length;
    session.sendAudio('AAAA');
    session.sendText('hi');
    expect(socket.sent.length).toBe(before);

    const failing = createRealtimeSession(ctx(), fakeProtocol(), {});
    const failingSocket = ManualSocket.last!;
    failingSocket.emit('open');
    failingSocket.throwOnSend = true;
    expect(() => failing.sendAudio('AAAA')).toThrow(/发送失败/);

    const savedWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    try {
      (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
      expect(() =>
        createRealtimeSession(ctx({ webSocketImpl: undefined }), fakeProtocol(), {}),
      ).toThrow(/当前运行环境不支持 WebSocket/);
    } finally {
      (globalThis as { WebSocket?: unknown }).WebSocket = savedWebSocket;
    }
  });

  it('建连信息：缺省不带 headers；协议 connect() 返回的地址原样使用', () => {
    const session = createRealtimeSession(
      ctx(),
      fakeProtocol({ connect: () => ({ url: 'wss://plain.example/ws' }) }),
      {},
    );
    expect(session.audioFormat.output.sampleRateHz).toBe(24_000);
    const socket = ManualSocket.last!;
    expect(socket.url).toBe('wss://plain.example/ws');
    expect(socket.options).toBeUndefined();
  });
});

describe('buildRealtimeConnect（握手鉴权方式）', () => {
  it('bearer-header → Authorization 请求头；query-key → 查询参数', () => {
    expect(buildRealtimeConnect('bearer-header', 'sk-1', 'wss://h.example/live?model=m')).toEqual({
      url: 'wss://h.example/live?model=m',
      headers: { Authorization: 'Bearer sk-1' },
    });
    const query = buildRealtimeConnect('query-key', 'sk-1', 'wss://h.example/live?model=m');
    expect(query.headers).toBeUndefined();
    expect(query.url).toBe('wss://h.example/live?model=m&api_key=sk-1');
    const custom = buildRealtimeConnect('query-key', 'sk-1', 'wss://h.example/live', 'key');
    expect(custom.url).toBe('wss://h.example/live?key=sk-1');
  });
});
