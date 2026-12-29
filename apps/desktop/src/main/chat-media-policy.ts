import { CHAT_MEDIA_SCHEME, parseChatMediaUrl, type AttachmentVariant } from '@kepcup/chat-store';

/**
 * `kepcup-chat:` 媒体代理协议的纯处理逻辑（不依赖 electron）。
 *
 * 渲染层的 `<video>` / `<img>` / `Audio` 只拿到 `kepcup-chat://attachment/<id>?variant=...`；
 * 主进程协议处理器向 ChatIpcHost 换取短时效预签名地址，再用 `net.fetch` 转发取流：
 * - 只允许 GET；
 * - 原样透传 Range / 200 / 206 / 416 / Content-Range / Content-Length / Content-Type / Accept-Ranges；
 * - 上游 403（预签名过期）时重新换取一次再重试；
 * - 响应体流式返回，不整块进内存、不落盘、不记录预签名 URL。
 */

export interface ChatMediaRequestLike {
  method: string;
  url: string;
  headers: { get(name: string): string | null };
}

export interface ChatMediaResolveInput {
  attachmentId: string;
  variant: AttachmentVariant;
}

export interface ChatMediaResolved {
  /** 上游预签名 URL（仅主进程内存使用，绝不返回给渲染层）。 */
  url: string;
  mime: string;
  resolvedVariant?: AttachmentVariant;
  state?: 'full' | 'placeholder';
}

export interface ChatMediaRequestDeps {
  resolve(input: ChatMediaResolveInput): Promise<ChatMediaResolved>;
  fetchUpstream(
    url: string,
    init: { method: 'GET'; headers: Record<string, string> },
  ): Promise<Response>;
}

const PASSTHROUGH_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
] as const;

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function resolveErrorStatus(error: unknown): number {
  const record = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown;
    status?: unknown;
  };
  const code = typeof record.code === 'string' ? record.code : '';
  if (code === 'CHAT_INVALID_INPUT') return 400;
  if (
    code === 'CHAT_ACCOUNT_MISMATCH' ||
    code === 'CHAT_NOT_OPEN' ||
    code === 'CHAT_NO_API' ||
    code === 'CHAT_KEY_MISSING'
  ) {
    return 403;
  }
  if (code === 'CHAT_ATTACHMENT_NOT_FOUND' || code === 'CHAT_ATTACHMENT_UNAVAILABLE') {
    return 404;
  }
  if (record.status === 404) return 404;
  if (record.status === 403 || record.status === 401) return 403;
  return 500;
}

export function chatMediaResponseHeaders(upstreamHeaders: Headers, fallbackMime: string): Headers {
  const headers = new Headers();
  for (const name of PASSTHROUGH_HEADERS) {
    const value = upstreamHeaders.get(name);
    if (value !== null && value !== '') headers.set(name, value);
  }
  if (!headers.has('content-type') && fallbackMime !== '') {
    headers.set('content-type', fallbackMime);
  }
  headers.set('cache-control', 'no-store');
  headers.set('x-content-type-options', 'nosniff');
  return headers;
}

export async function handleChatMediaRequest(
  request: ChatMediaRequestLike,
  deps: ChatMediaRequestDeps,
): Promise<Response> {
  if (request.method !== 'GET') {
    return new Response(null, { status: 405, headers: { allow: 'GET' } });
  }
  const parsed = parseChatMediaUrl(request.url);
  if (parsed === null) {
    return new Response(null, { status: 400 });
  }

  const resolveOnce = async (): Promise<ChatMediaResolved | Response> => {
    try {
      return await deps.resolve(parsed);
    } catch (error) {
      return new Response(null, { status: resolveErrorStatus(error) });
    }
  };

  let resolved = await resolveOnce();
  if (resolved instanceof Response) return resolved;
  if (resolved.url === '' || !isHttpUrl(resolved.url)) {
    return new Response(null, { status: 404 });
  }

  const range = request.headers.get('range');
  const upstreamInit = (): { method: 'GET'; headers: Record<string, string> } => ({
    method: 'GET',
    headers: range !== null && range !== '' ? { Range: range } : {},
  });

  const fetchOnce = async (target: ChatMediaResolved): Promise<Response | Response> => {
    try {
      return await deps.fetchUpstream(target.url, upstreamInit());
    } catch {
      return new Response(null, { status: 502 });
    }
  };

  let upstream = await fetchOnce(resolved);
  if (upstream.status === 403) {
    // 预签名过期：丢弃旧响应，重新换一次签名后重试一次。
    await upstream.body?.cancel().catch(() => undefined);
    resolved = await resolveOnce();
    if (resolved instanceof Response) return resolved;
    if (resolved.url === '' || !isHttpUrl(resolved.url)) {
      return new Response(null, { status: 404 });
    }
    upstream = await fetchOnce(resolved);
  }

  const status = upstream.status;
  if (status !== 200 && status !== 206 && status !== 416) {
    await upstream.body?.cancel().catch(() => undefined);
    if (status === 404) return new Response(null, { status: 404 });
    if (status === 403) return new Response(null, { status: 403 });
    return new Response(null, { status: status >= 500 ? 502 : status });
  }

  const headers = chatMediaResponseHeaders(upstream.headers, resolved.mime);
  if (status === 416) {
    // 416 响应不带响应体：释放上游流并去掉与空体不符的 content-length。
    await upstream.body?.cancel().catch(() => undefined);
    headers.delete('content-length');
    return new Response(null, { status, headers });
  }
  return new Response(upstream.body, { status, headers });
}

export { CHAT_MEDIA_SCHEME };
