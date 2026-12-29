import { describe, expect, it, vi } from 'vitest';
import { handleChatMediaRequest, type ChatMediaRequestDeps } from './chat-media-policy';

function getRequest(url: string, headers: Record<string, string> = {}) {
  const normalized = new Headers(headers);
  return {
    method: 'GET',
    url,
    headers: { get: (name: string) => normalized.get(name) },
  };
}

function makeDeps(overrides: Partial<ChatMediaRequestDeps> = {}): ChatMediaRequestDeps & {
  resolve: ReturnType<typeof vi.fn>;
  fetchUpstream: ReturnType<typeof vi.fn>;
} {
  const resolve = vi.fn(async () => ({
    url: 'https://oss.example/obj?sig=secret',
    mime: 'video/mp4',
    resolvedVariant: 'original' as const,
    state: 'full' as const,
  }));
  const fetchUpstream = vi.fn(async () => new Response('video-bytes', { status: 200 }));
  return {
    resolve: (overrides.resolve as never) ?? resolve,
    fetchUpstream: (overrides.fetchUpstream as never) ?? fetchUpstream,
  } as never;
}

describe('kepcup-chat 媒体协议请求处理', () => {
  it('只接受 GET，拒绝非本协议 / 非法形状 URL', async () => {
    const deps = makeDeps();
    const post = await handleChatMediaRequest(
      { ...getRequest('kepcup-chat://attachment/a1?variant=original'), method: 'POST' },
      deps,
    );
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET');
    expect(deps.resolve).not.toHaveBeenCalled();

    const bad = await handleChatMediaRequest(
      getRequest('https://attachment/a1?variant=original'),
      deps,
    );
    expect(bad.status).toBe(400);
    expect(deps.resolve).not.toHaveBeenCalled();

    for (const malformedId of [
      'kepcup-chat://attachment/att%2F1?variant=original',
      'kepcup-chat://attachment/att%20x?variant=original',
      `kepcup-chat://attachment/${'a'.repeat(129)}?variant=original`,
    ]) {
      const malformed = await handleChatMediaRequest(getRequest(malformedId), deps);
      expect(malformed.status, malformedId).toBe(400);
      expect(deps.resolve).not.toHaveBeenCalled();
    }
  });

  it('透传 Range，回传 200 与媒体头，并过滤上游其它响应头', async () => {
    const upstream = new Response('0123456789', {
      status: 200,
      headers: {
        'content-type': 'video/mp4',
        'content-length': '10',
        'accept-ranges': 'bytes',
        'x-oss-secret': 'hidden',
      },
    });
    const deps = makeDeps();
    deps.fetchUpstream.mockResolvedValue(upstream);
    const response = await handleChatMediaRequest(
      getRequest('kepcup-chat://attachment/att-1?variant=original', { Range: 'bytes=2-5' }),
      deps,
    );
    expect(deps.resolve).toHaveBeenCalledWith({ attachmentId: 'att-1', variant: 'original' });
    expect(deps.fetchUpstream).toHaveBeenCalledWith('https://oss.example/obj?sig=secret', {
      method: 'GET',
      headers: { Range: 'bytes=2-5' },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('0123456789');
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(response.headers.get('content-length')).toBe('10');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('x-oss-secret')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('原样回传 206（Content-Range）与 416', async () => {
    const deps = makeDeps();
    deps.fetchUpstream.mockResolvedValueOnce(
      new Response('345', {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-range': 'bytes 3-5/10',
          'content-length': '3',
        },
      }),
    );
    const partial = await handleChatMediaRequest(
      getRequest('kepcup-chat://attachment/att-1?variant=original', { Range: 'bytes=3-' }),
      deps,
    );
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 3-5/10');
    expect(await partial.text()).toBe('345');

    let cancelled = false;
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      cancel() {
        cancelled = true;
      },
    });
    deps.fetchUpstream.mockResolvedValueOnce(
      new Response(upstreamBody, {
        status: 416,
        headers: {
          'content-range': 'bytes */10',
          'content-length': '3',
          'content-type': 'video/mp4',
        },
      }),
    );
    const unsatisfied = await handleChatMediaRequest(
      getRequest('kepcup-chat://attachment/att-1?variant=original', { Range: 'bytes=99-' }),
      deps,
    );
    expect(unsatisfied.status).toBe(416);
    expect(unsatisfied.headers.get('content-range')).toBe('bytes */10');
    expect(unsatisfied.headers.get('content-type')).toBe('video/mp4');
    // 416 无响应体：不再透传上游 content-length，并取消上游流。
    expect(unsatisfied.headers.get('content-length')).toBeNull();
    expect(unsatisfied.body).toBeNull();
    expect(cancelled).toBe(true);
  });

  it('上游 403（签名过期）重新换取一次并重试，保留 Range 头', async () => {
    const deps = makeDeps();
    deps.resolve
      .mockResolvedValueOnce({ url: 'https://oss.example/expired', mime: 'video/mp4' })
      .mockResolvedValueOnce({ url: 'https://oss.example/fresh', mime: 'video/mp4' });
    deps.fetchUpstream
      .mockResolvedValueOnce(new Response('expired', { status: 403 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const response = await handleChatMediaRequest(
      getRequest('kepcup-chat://attachment/att-1?variant=original', { Range: 'bytes=1-' }),
      deps,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
    expect(deps.resolve).toHaveBeenCalledTimes(2);
    expect(deps.fetchUpstream).toHaveBeenCalledTimes(2);
    expect(deps.fetchUpstream).toHaveBeenNthCalledWith(1, 'https://oss.example/expired', {
      method: 'GET',
      headers: { Range: 'bytes=1-' },
    });
    expect(deps.fetchUpstream).toHaveBeenNthCalledWith(2, 'https://oss.example/fresh', {
      method: 'GET',
      headers: { Range: 'bytes=1-' },
    });
  });

  it('换取失败按错误码映射：404 / 账号不匹配 403 / 参数 400；空 URL 返回 404', async () => {
    for (const [error, status] of [
      [Object.assign(new Error('gone'), { code: 'CHAT_ATTACHMENT_NOT_FOUND' }), 404],
      [Object.assign(new Error('unavailable'), { code: 'CHAT_ATTACHMENT_UNAVAILABLE' }), 404],
      [Object.assign(new Error('account'), { code: 'CHAT_ACCOUNT_MISMATCH' }), 403],
      [Object.assign(new Error('not open'), { code: 'CHAT_NOT_OPEN' }), 403],
      [Object.assign(new Error('bad'), { code: 'CHAT_INVALID_INPUT' }), 400],
    ] as const) {
      const deps = makeDeps();
      deps.resolve.mockRejectedValueOnce(error);
      const response = await handleChatMediaRequest(
        getRequest('kepcup-chat://attachment/att-1?variant=original'),
        deps,
      );
      expect(response.status, (error as Error).message).toBe(status);
    }

    const empty = makeDeps();
    empty.resolve.mockResolvedValueOnce({ url: '', mime: 'video/mp4' });
    const emptyResponse = await handleChatMediaRequest(
      getRequest('kepcup-chat://attachment/att-1?variant=original'),
      empty,
    );
    expect(emptyResponse.status).toBe(404);
    expect(empty.fetchUpstream).not.toHaveBeenCalled();
  });

  it('上游 404 / 5xx / 网络失败分别返回 404 / 502', async () => {
    const deps = makeDeps();
    deps.fetchUpstream.mockResolvedValueOnce(new Response('no', { status: 404 }));
    expect(
      (
        await handleChatMediaRequest(
          getRequest('kepcup-chat://attachment/att-1?variant=original'),
          deps,
        )
      ).status,
    ).toBe(404);

    deps.fetchUpstream.mockResolvedValueOnce(new Response('boom', { status: 503 }));
    expect(
      (
        await handleChatMediaRequest(
          getRequest('kepcup-chat://attachment/att-1?variant=original'),
          deps,
        )
      ).status,
    ).toBe(502);

    deps.fetchUpstream.mockRejectedValueOnce(new Error('network down'));
    expect(
      (
        await handleChatMediaRequest(
          getRequest('kepcup-chat://attachment/att-1?variant=original'),
          deps,
        )
      ).status,
    ).toBe(502);
  });

  it('上游缺 content-type 时回落解析出的 mime', async () => {
    const deps = makeDeps();
    deps.fetchUpstream.mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    );
    const response = await handleChatMediaRequest(
      getRequest('kepcup-chat://attachment/att-1?variant=preview'),
      deps,
    );
    expect(response.headers.get('content-type')).toBe('video/mp4');
  });
});
