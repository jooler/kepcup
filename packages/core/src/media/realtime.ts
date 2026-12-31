import { AppError } from '@kepcup/shared';
import type { RealtimeAuthMethod } from '@kepcup/shared';
export type { RealtimeAuthMethod };
import type {
  RealtimeAudioFormat,
  RealtimeSession,
  RealtimeSessionEvent,
  RealtimeSessionFormat,
  RealtimeSessionParams,
  RealtimeWebSocketCtor,
  RealtimeWebSocketLike,
  VendorCallContext,
} from './types.js';

/**
 * 实时语音通用中间层（厂商无关会话驱动）。
 *
 * 会话生命周期（WebSocket 连接、ready 结算、事件队列 / 异步迭代、关闭握手、
 * 错误归类、发送保护）全部在这里统一处理；厂商差异由适配器提供一份
 * `RealtimeProtocol` 描述（建连地址 + 握手鉴权、会话配置帧、上下行帧编码、
 * 下行事件名 / 字段映射），因此新增厂商只需实现 adapter + 协议描述，不再
 * 复制整段会话状态机。
 *
 * 错误归类：服务端 `error` 帧先按 `code` 精确匹配，未命中再按 message 文本兜底，
 * 按鉴权、配额、限流、配置类（模型 / 地域）与其它分类为对应 AppError；握手 / 连接层
 * 错误无法从标准 WebSocket API 拿到 HTTP 状态码（Node / Electron 的内置 WebSocket
 * 对 401/403 只给空 error 事件 + close 1006），因此握手失败统一归 PROVIDER_UNREACHABLE，
 * 鉴权失败尽量靠服务端错误帧或关闭原因 / 状态码识别。
 *
 * 当前实现边界（S-3）：上下行帧仅支持 JSON 文本帧（协议描述的 frame 返回对象，由
 * 驱动 `JSON.stringify` 后发送），音频编码固定为 PCM16LE 单声道（采样率由协议描述
 * 的 `inputAudio` / `outputAudio` 声明）。未来厂商需要二进制帧或其它编码（Opus /
 * G.711 等）时再放宽协议描述与发送类型。
 */

/** 建连信息：厂商适配器单点推导的 WebSocket 地址与握手参数。 */
export interface RealtimeConnectInfo {
  url: string;
  /** 握手请求头（缺省不带）；鉴权方式由厂商协议声明，密钥不进日志。 */
  headers?: Record<string, string>;
}

/** 下行帧解释结果：适配器只做协议字段映射，会话生命周期由驱动统一收口。 */
export interface RealtimeInbound {
  /** 服务端确认会话配置（如 session.updated）→ 结算 ready。 */
  ready?: boolean;
  /** 标准化事件（0..n 条）；error / closed / output-audio 另有驱动级统一处理。 */
  events?: readonly RealtimeSessionEvent[];
}

/** 单厂商实时语音协议描述（适配器实现；只声明厂商差异，不重复会话生命周期）。 */
export interface RealtimeProtocol {
  /** 标准上行音频格式（调用方按此采集编码上行 PCM）。 */
  inputAudio: RealtimeAudioFormat;
  /** 标准下行音频格式（驱动据此给 output-audio 事件标 sampleRateHz）。 */
  outputAudio: RealtimeAudioFormat;
  /** 建连：WebSocket 地址 + 握手参数（端点推导与鉴权方式的单点）。 */
  connect(): RealtimeConnectInfo;
  /** 连接打开后发送的会话配置帧（如 session.update）。 */
  sessionFrames(params: RealtimeSessionParams, eventId: string): Array<Record<string, unknown>>;
  /** 上行音频帧（入参为标准化 PCM16LE 单声道 Base64，采样率由 inputAudio 声明）。 */
  audioFrame(pcmBase64: string, eventId: string): Record<string, unknown>;
  /** 上行文本帧。 */
  textFrame(text: string, eventId: string): Record<string, unknown>;
  /** 关闭请求帧；缺省表示直接断开连接。 */
  closeFrame?(eventId: string): Record<string, unknown>;
  /** 下行帧 → 标准化事件 / 握手信号。 */
  interpret(raw: Record<string, unknown>): RealtimeInbound;
}

export interface RealtimeDriverOptions {
  /** 关闭确认兜底超时（毫秒，缺省 8000）：超时后强制断开连接。 */
  closeTimeoutMs?: number;
}

/**
 * 按鉴权方式拼装建连参数（厂商协议描述符的 connect() 单点调用）。
 * - `bearer-header`：`Authorization: Bearer <key>` 请求头（Node / Electron 内置
 *   WebSocket 构造器支持 `{ headers }`）；
 * - `query-key`：密钥拼到查询参数（少数厂商只认该方式；由协议方显式声明）。
 */
export function buildRealtimeConnect(
  auth: RealtimeAuthMethod,
  apiKey: string,
  url: string,
  authKeyParam = 'api_key',
): RealtimeConnectInfo {
  if (auth === 'query-key') {
    const parsed = new URL(url);
    parsed.searchParams.set(authKeyParam, apiKey);
    return { url: parsed.toString() };
  }
  return { url, headers: { Authorization: `Bearer ${apiKey}` } };
}

// 文本兜底正则只收窄到足够明确的口径：裸词（permission / unavailable / 地域 / 区域 / 域名）
// 会误伤「Model is currently unavailable, please retry」这类可重试错误（会被错判成配置类
// INVALID_INPUT、引导用户去改设置），中文地域词要求与「不支持 / 无效」共现。
const AUTH_PATTERN =
  /auth(?:entication|oriz\w*)?|api[\s_-]?key|unauthori[sz]ed|forbidden|permission[\s_-]*(?:denied|error)|invalid[\s_-]?(?:key|token)|access[\s_-]?denied|token[\s_-]?(?:invalid|expired)/i;
const QUOTA_PATTERN = /quota|insufficient|balance|arrear|billing|余额|额度/i;
const RATE_LIMIT_PATTERN = /rate[\s_-]?limit|too[\s_-]?many|throttl|限流/i;
const MODEL_PATTERN =
  /model[\s_-]*(?:not[\s_-]*found|not[\s_-]*exist\w*|unsupported|invalid)|unsupported[\s_-]*model|invalid[\s_-]*model|模型.{0,6}(?:不存在|不支持|无效)/i;
const REGION_PATTERN =
  /(?:region|endpoint|domain|host|workspace)[\s_-]*(?:not[\s_-]*supported|invalid|unsupported|mismatch)|invalid[\s_-]*(?:region|endpoint|host)|(?:地域|区域|域名).{0,8}(?:不支持|无效)|(?:不支持|无效).{0,8}(?:地域|区域|域名)/i;
const HTTP_AUTH_STATUS = /(?:^|\D)(?:401|403)(?:\D|$)/;
const AUTH_CLOSE_CODES = new Set([4001, 4003, 4401, 4403]);

// 服务端 error 帧的 `code` 白名单：先按 code 精确命中，未命中再退化到 message 文本兜底。
type RealtimeErrorCategory = 'auth' | 'quota' | 'rate-limit' | 'config';
const AUTH_CODES = new Set([
  'invalid_api_key',
  'unauthorized',
  'authentication_error',
  'invalid_token',
  'token_expired',
  'permission_denied',
  'access_denied',
  'forbidden',
]);
const QUOTA_CODES = new Set([
  'insufficient_quota',
  'quota_exceeded',
  'insufficient_balance',
  'billing_error',
]);
const RATE_LIMIT_CODES = new Set(['rate_limit_exceeded', 'too_many_requests', 'throttled']);
const MODEL_CODES = new Set(['model_not_found', 'unsupported_model', 'invalid_model']);
const REGION_CODES = new Set([
  'invalid_region',
  'unsupported_region',
  'invalid_endpoint',
  'invalid_domain',
]);

function classifyRealtimeErrorCode(code: string): RealtimeErrorCategory | undefined {
  if (code === '') return undefined;
  if (AUTH_CODES.has(code)) return 'auth';
  if (QUOTA_CODES.has(code)) return 'quota';
  if (RATE_LIMIT_CODES.has(code)) return 'rate-limit';
  if (MODEL_CODES.has(code) || REGION_CODES.has(code)) return 'config';
  return undefined;
}

function classifyRealtimeErrorText(text: string): RealtimeErrorCategory | undefined {
  if (AUTH_PATTERN.test(text) || HTTP_AUTH_STATUS.test(text)) return 'auth';
  if (QUOTA_PATTERN.test(text)) return 'quota';
  if (RATE_LIMIT_PATTERN.test(text)) return 'rate-limit';
  if (MODEL_PATTERN.test(text) || REGION_PATTERN.test(text)) return 'config';
  return undefined;
}

/** 标准化 error 事件 → AppError（就绪前失败时作为 ready 的 reject 原因）。 */
export function realtimeErrorFromEvent(event: {
  code?: string | undefined;
  message: string;
}): AppError {
  const code = (event.code ?? '').trim();
  const details = code === '' ? undefined : { code };
  const category =
    classifyRealtimeErrorCode(code.toLowerCase()) ??
    classifyRealtimeErrorText(`${code} ${event.message}`);
  switch (category) {
    case 'auth':
      return new AppError('PROVIDER_AUTH_FAILED', event.message, details);
    case 'quota':
      return new AppError('PROVIDER_QUOTA', event.message, details);
    case 'rate-limit':
      return new AppError('PROVIDER_RATE_LIMITED', event.message, details);
    case 'config':
      // 模型不存在 / 地域或域名不对属配置类问题：给出 INVALID_INPUT 与厂商原文（details.code 保留原始码）。
      return new AppError('INVALID_INPUT', event.message, details);
    default:
      return new AppError('PROVIDER_UNAVAILABLE', event.message, details);
  }
}

/** 对可能出现在异常消息里的建连地址 / 密钥脱敏（query-key 鉴权时密钥在 URL 查询参数里）。 */
function redactConnectSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== undefined && secret !== '' && out.includes(secret)) {
      out = out.split(secret).join('***');
    }
  }
  return out;
}

/** 从 WebSocket error 事件里尽量提取可读原因（不同实现的字段形状不同）。 */
function describeSocketError(event: unknown): string {
  if (typeof event !== 'object' || event === null) return '';
  const record = event as { error?: unknown; message?: unknown; reason?: unknown };
  for (const candidate of [record.error, record.message, record.reason]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
    if (typeof candidate === 'object' && candidate !== null) {
      const message = (candidate as { message?: unknown }).message;
      if (typeof message === 'string' && message.trim() !== '') return message.trim();
    }
  }
  return '';
}

function isAuthCloseReason(code: number | undefined, reason: string): boolean {
  if (code !== undefined && AUTH_CLOSE_CODES.has(code)) return true;
  if (AUTH_PATTERN.test(reason) || HTTP_AUTH_STATUS.test(reason)) return true;
  return code === 1008 && AUTH_PATTERN.test(reason);
}

/** 实时语音会话驱动：按厂商协议描述开一个统一的 RealtimeSession。 */
export function createRealtimeSession(
  ctx: VendorCallContext,
  protocol: RealtimeProtocol,
  params: RealtimeSessionParams,
  options: RealtimeDriverOptions = {},
): RealtimeSession {
  const Ctor = ctx.webSocketImpl ?? (globalThis as { WebSocket?: RealtimeWebSocketCtor }).WebSocket;
  if (Ctor === undefined) {
    throw new AppError('NOT_IMPLEMENTED', '当前运行环境不支持 WebSocket，无法使用实时语音');
  }
  const connectInfo = protocol.connect();
  let socket: RealtimeWebSocketLike;
  try {
    // `bearer-header` 的 `{ headers }` 构造参数依赖 Node 内置 WebSocket 运行时
    // （Electron 主进程）：渲染层 Chromium WebSocket 不认该参数，请只在主进程建会话。
    socket =
      connectInfo.headers !== undefined
        ? new Ctor(connectInfo.url, { headers: connectInfo.headers })
        : new Ctor(connectInfo.url);
  } catch (error) {
    // 构造异常可能带出 URL（query-key 鉴权时 URL 里含 apiKey）：落进 details.reason 前脱敏。
    const reason = redactConnectSecrets(error instanceof Error ? error.message : String(error), [
      connectInfo.url,
      ctx.apiKey,
    ]);
    throw new AppError('PROVIDER_UNREACHABLE', '实时语音 WebSocket 连接失败', {
      reason,
    });
  }

  const closeTimeoutMs = options.closeTimeoutMs ?? 8_000;
  const audioFormat: RealtimeSessionFormat = {
    input: protocol.inputAudio,
    output: protocol.outputAudio,
  };
  const queue: RealtimeSessionEvent[] = [];
  const waiters: Array<(result: IteratorResult<RealtimeSessionEvent>) => void> = [];
  let ended = false;
  let closedEventSent = false;
  let readySettled = false;
  let socketClosed = false;
  /** 会话进入关闭流程（close() / 迭代器提前 return / 已断开）：不再接受上行发送。 */
  let closeRequested = false;
  /** 已调用过 `socket.close()`（幂等保护，与「关闭流程已开始」分开）。 */
  let socketCloseSent = false;
  let resolveReady: () => void = () => undefined;
  let rejectReady: (reason: unknown) => void = () => undefined;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // 调用方不直接 await ready 时避免未处理拒绝（错误仍经事件流 / close 可见）。
  ready.catch(() => undefined);
  let finishClose: (() => void) | null = null;
  let closePromise: Promise<void> | null = null;
  let eventSeq = 0;
  const nextEventId = (): string => `evt_${(++eventSeq).toString(36)}`;

  const endStream = (): void => {
    if (ended) return;
    ended = true;
    while (waiters.length > 0) {
      waiters.shift()!({ value: undefined, done: true });
    }
  };
  const closeSocket = (): void => {
    closeRequested = true;
    if (socketClosed || socketCloseSent) return;
    socketCloseSent = true;
    try {
      socket.close();
    } catch {
      // 已断开：忽略。
    }
  };
  const pushEvent = (event: RealtimeSessionEvent): void => {
    // 流已收口（服务端 closed / 连接断开 / 迭代器提前 return）后不再入队：
    // 残留 socket 帧不能让已结束的流“复活”或在队列里无界堆积。
    if (ended) return;
    let normalized = event;
    if (event.type === 'output-audio' && event.sampleRateHz === undefined) {
      normalized = { ...event, sampleRateHz: protocol.outputAudio.sampleRateHz };
    }
    const isClosed = normalized.type === 'closed';
    if (isClosed) closedEventSent = true;
    const waiter = waiters.shift();
    if (waiter !== undefined) waiter({ value: normalized, done: false });
    else queue.push(normalized);
    if (isClosed) {
      finishClose?.();
      // 服务端确认会话关闭后底层连接可能仍开着：主动断开，避免残留连接 / 计费。
      closeSocket();
      endStream();
    }
  };
  const sendFrame = (payload: Record<string, unknown>): void => {
    socket.send(JSON.stringify(payload));
  };
  const settleReadyError = (error: AppError): void => {
    if (readySettled) return;
    readySettled = true;
    rejectReady(error);
  };
  const settleReady = (): void => {
    if (readySettled) return;
    readySettled = true;
    resolveReady();
  };

  socket.addEventListener('open', () => {
    try {
      for (const frame of protocol.sessionFrames(params, nextEventId())) sendFrame(frame);
    } catch {
      settleReadyError(new AppError('PROVIDER_UNREACHABLE', '实时语音会话配置发送失败'));
    }
  });

  socket.addEventListener('message', (event) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    let inbound: RealtimeInbound;
    try {
      inbound = protocol.interpret(parsed as Record<string, unknown>);
    } catch {
      return;
    }
    if (inbound.ready === true) settleReady();
    for (const item of inbound.events ?? []) {
      if (item.type === 'error') {
        // 就绪前收到服务端错误帧：ready reject 为可读的分类错误（鉴权 / 配额 / 限流）。
        settleReadyError(realtimeErrorFromEvent(item));
      }
      pushEvent(item);
    }
  });

  socket.addEventListener('error', (event) => {
    const detail = describeSocketError(event);
    const authLike = AUTH_PATTERN.test(detail) || HTTP_AUTH_STATUS.test(detail);
    const error = new AppError(
      authLike ? 'PROVIDER_AUTH_FAILED' : 'PROVIDER_UNREACHABLE',
      detail === '' ? '实时语音 WebSocket 连接失败' : `实时语音 WebSocket 连接失败：${detail}`,
    );
    settleReadyError(error);
    pushEvent({
      type: 'error',
      message: error.message,
      recoverable: false,
      ...(authLike ? { code: 'websocket_auth_failed' } : {}),
    });
  });

  socket.addEventListener('close', (event) => {
    socketClosed = true;
    const code = typeof event.code === 'number' ? event.code : undefined;
    const reason = typeof event.reason === 'string' ? event.reason : '';
    if (!readySettled) {
      const authLike = isAuthCloseReason(code, reason);
      const suffix = code === undefined ? '' : `（${code}${reason === '' ? '' : ` ${reason}`}）`;
      settleReadyError(
        new AppError(
          authLike ? 'PROVIDER_AUTH_FAILED' : 'PROVIDER_UNREACHABLE',
          `实时语音连接已关闭${suffix}`,
        ),
      );
    }
    finishClose?.();
    if (!closedEventSent) {
      closedEventSent = true;
      pushEvent({ type: 'closed', reason: reason !== '' ? reason : 'connection_lost' });
    }
    endStream();
  });

  const sendWhenOpen = (build: () => Record<string, unknown>): void => {
    // close() 到 session.closed / 超时结算期间（closeRequested 已置位）也不再发送上行帧。
    if (ended || socketClosed || closeRequested) return;
    try {
      sendFrame(build());
    } catch (error) {
      throw new AppError('PROVIDER_UNREACHABLE', '实时语音会话发送失败', {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return {
    audioFormat,
    ready,
    sendAudio: (pcmBase64: string) =>
      sendWhenOpen(() => protocol.audioFrame(pcmBase64, nextEventId())),
    sendText: (text: string) => sendWhenOpen(() => protocol.textFrame(text, nextEventId())),
    events: (): AsyncIterable<RealtimeSessionEvent> => ({
      [Symbol.asyncIterator](): AsyncIterator<RealtimeSessionEvent> {
        return {
          next: (): Promise<IteratorResult<RealtimeSessionEvent>> => {
            if (queue.length > 0) {
              return Promise.resolve({ value: queue.shift()!, done: false });
            }
            if (ended) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve) => waiters.push(resolve));
          },
          return: (): Promise<IteratorResult<RealtimeSessionEvent>> => {
            // 消费方提前结束迭代（for await … break / throw）：丢弃未消费事件、结束流，
            // 并主动断开底层连接，避免服务端继续推流与计费（残留帧也不会再入队）。
            queue.length = 0;
            endStream();
            closeSocket();
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    }),
    close: (): Promise<void> => {
      if (closePromise !== null) return closePromise;
      closeRequested = true;
      if (socketClosed) return Promise.resolve();
      if (ended) {
        // 会话流已收口（服务端 closed / 迭代器提前 return）但底层连接还开着：直接断开。
        // 此分支立即 resolve，不等底层 close 事件（普通路径等 session.closed / 超时）。
        closeSocket();
        return Promise.resolve();
      }
      closePromise = new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          closeSocket();
          resolve();
        };
        const timer = setTimeout(finish, closeTimeoutMs);
        finishClose = finish;
        if (protocol.closeFrame === undefined) {
          finish();
          return;
        }
        try {
          sendFrame(protocol.closeFrame(nextEventId()));
        } catch {
          finish();
        }
      });
      return closePromise;
    },
  };
}
