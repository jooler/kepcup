import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectPluginMarket } from './connect-plugin-market';

/**
 * 扩展中心「我的」tab 的主进程客户端（设计 72 §3.2 / §7 第 2、5 条）：Bearer 复用
 * Connect 账号、401 刷新重试、投稿 sha256/大小校验 + 预签名 PUT 直传再提交。
 */
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function makeHarness(
  options: {
    responses?: (request: Recorded) => Response | undefined;
    token?: string | null;
    refreshed?: boolean;
  } = {},
) {
  const requests: Recorded[] = [];
  let token = options.token === undefined ? 'token-1' : options.token;
  let refreshCalls = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    let body: unknown;
    if (typeof init?.body === 'string') body = JSON.parse(init.body);
    const request: Recorded = { method: init?.method ?? 'GET', url, headers, body };
    requests.push(request);
    const custom = options.responses?.(request);
    if (custom !== undefined) return custom;
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const host = new ConnectPluginMarket({
    fetch: fetchImpl,
    apiBaseUrl: () => 'https://connect.example.test',
    accessToken: async () => token,
    refreshAccessToken: async () => {
      refreshCalls += 1;
      if (options.refreshed !== true) return false;
      token = 'token-2';
      return true;
    },
  });
  return {
    host,
    requests,
    refreshCalls: () => refreshCalls,
    setToken: (next: string | null) => {
      token = next;
    },
  };
}

function tempPackage(content: string): { filePath: string; sha256: string; sizeBytes: number } {
  const dir = mkdtempSync(path.join(tmpdir(), 'connect-plugins-'));
  dirs.push(dir);
  const filePath = path.join(dir, 'demo.kepcup');
  const bytes = Buffer.from(content);
  writeFileSync(filePath, bytes);
  return {
    filePath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
  };
}

describe('ConnectPluginMarket', () => {
  it('lists my plugins with Bearer auth from the main-process token', async () => {
    const h = makeHarness({
      responses: () =>
        new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    expect(await h.host.listMyPlugins()).toEqual({ items: [] });
    expect(h.requests[0]).toMatchObject({
      method: 'GET',
      url: 'https://connect.example.test/api/v1/me/plugins',
    });
    expect(h.requests[0]!.headers['authorization']).toBe('Bearer token-1');
  });

  it('rejects when not signed in with a clear message', async () => {
    const h = makeHarness({ token: null });
    await expect(h.host.listMyPlugins()).rejects.toThrow('登录 KepCup Connect');
    expect(h.requests).toHaveLength(0);
  });

  it('refreshes the token once and retries on 401', async () => {
    let calls = 0;
    const h = makeHarness({
      refreshed: true,
      responses: () => {
        calls += 1;
        if (calls === 1) {
          return new Response(
            JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'expired' } }),
            {
              status: 401,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(await h.host.listMyPlugins()).toEqual({ items: [] });
    expect(h.refreshCalls()).toBe(1);
    expect(h.requests[1]!.headers['authorization']).toBe('Bearer token-2');
  });

  it('submits a new plugin via presigned PUT direct upload then uploadId submit', async () => {
    const pkg = tempPackage('kepcup-bytes');
    const uploadUrl = 'https://oss.example.test/plugins/uploads/up-1?sign=x';
    const h = makeHarness({
      responses: (request) => {
        if (request.url.endsWith('/api/v1/me/plugins/uploads')) {
          return new Response(
            JSON.stringify({
              uploadId: 'up-1',
              pluginId: 'io.a/demo',
              version: '1.0.0',
              uploadUrl,
              uploadMethod: 'PUT',
              uploadHeaders: { 'x-oss-meta': '1' },
              expiresAt: '2026-12-30T15:00:00Z',
              encrypted: false,
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        if (request.url === uploadUrl) return new Response(null, { status: 200 });
        if (request.url.endsWith('/api/v1/me/plugins')) {
          return new Response(JSON.stringify({ id: 'io.a/demo', status: 'pending_review' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }
        return undefined;
      },
    });
    await h.host.submitPlugin({
      filePath: pkg.filePath,
      pluginId: 'io.a/demo',
      version: '1.0.0',
      sha256: pkg.sha256,
      sizeBytes: pkg.sizeBytes,
      encrypted: false,
      readmeMarkdown: '# Hi',
    });
    const ticket = h.requests[0]!;
    expect(ticket).toMatchObject({
      method: 'POST',
      url: 'https://connect.example.test/api/v1/me/plugins/uploads',
    });
    expect(ticket.body).toEqual({
      pluginId: 'io.a/demo',
      version: '1.0.0',
      fileName: 'demo.kepcup',
      sizeBytes: pkg.sizeBytes,
      sha256: pkg.sha256,
      encrypted: false,
    });
    const put = h.requests[1]!;
    expect(put).toMatchObject({ method: 'PUT', url: uploadUrl });
    expect(put.headers['x-oss-meta']).toBe('1');
    expect(put.headers['authorization']).toBeUndefined();
    const submit = h.requests[2]!;
    expect(submit).toMatchObject({
      method: 'POST',
      url: 'https://connect.example.test/api/v1/me/plugins',
    });
    expect(submit.body).toEqual({
      uploadId: 'up-1',
      encrypted: false,
      readmeMarkdown: '# Hi',
    });
  });

  it('rejects when the local file changed after precheck and validates encrypted password', async () => {
    const pkg = tempPackage('kepcup-bytes');
    const h = makeHarness();
    await expect(
      h.host.submitPlugin({
        filePath: pkg.filePath,
        pluginId: 'io.a/demo',
        version: '1.0.0',
        sha256: 'a'.repeat(64),
        sizeBytes: pkg.sizeBytes,
        encrypted: false,
      }),
    ).rejects.toThrow('文件在预审后已发生变化');
    await expect(
      h.host.submitPlugin({
        filePath: pkg.filePath,
        pluginId: 'io.a/demo',
        version: '1.0.0',
        sha256: pkg.sha256,
        sizeBytes: pkg.sizeBytes,
        encrypted: true,
        password: 'short',
      }),
    ).rejects.toThrow('8–128');
    expect(h.requests).toHaveLength(0);
  });

  it('uses the provided readable fileName in the upload ticket and rejects invalid names', async () => {
    const pkg = tempPackage('kepcup-bytes');
    const h = makeHarness({
      responses: (request) => {
        if (request.url.endsWith('/uploads')) {
          return new Response(
            JSON.stringify({
              uploadId: 'u1',
              pluginId: 'io.a/demo',
              version: '1.0.0',
              uploadUrl: 'https://oss.example.test/up',
              uploadMethod: 'PUT',
              expiresAt: '2026-12-30T15:00:00Z',
              encrypted: false,
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        if (request.url === 'https://oss.example.test/up') {
          return new Response(null, { status: 200 });
        }
        return new Response(JSON.stringify({ id: 'io.a/demo' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await h.host.submitPlugin({
      filePath: pkg.filePath,
      fileName: 'io.a__demo-1.0.0.kepcup',
      pluginId: 'io.a/demo',
      version: '1.0.0',
      sha256: pkg.sha256,
      sizeBytes: pkg.sizeBytes,
      encrypted: false,
    });
    expect(h.requests[0]!.body).toMatchObject({ fileName: 'io.a__demo-1.0.0.kepcup' });
    const before = h.requests.length;
    await expect(
      h.host.submitPlugin({
        filePath: pkg.filePath,
        fileName: '../escape.kepcup',
        pluginId: 'io.a/demo',
        version: '1.0.1',
        sha256: pkg.sha256,
        sizeBytes: pkg.sizeBytes,
        encrypted: false,
      }),
    ).rejects.toThrow('fileName');
    expect(h.requests).toHaveLength(before);
  });

  it('encodes pluginId in PATCH / withdraw / unpublish / versions paths', async () => {
    const pkg = tempPackage('kepcup-bytes');
    const h = makeHarness({
      responses: (request) => {
        if (request.url.endsWith('/uploads')) {
          return new Response(
            JSON.stringify({
              uploadId: 'u',
              pluginId: 'io.a/demo',
              version: '2.0.0',
              uploadUrl: 'https://oss.example.test/u',
              uploadMethod: 'PUT',
              expiresAt: '2026-12-30T15:00:00Z',
              encrypted: false,
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        if (request.url === 'https://oss.example.test/u')
          return new Response(null, { status: 200 });
        return new Response(JSON.stringify({ id: 'io.a/demo' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await h.host.updateMyPlugin({ pluginId: 'io.a/demo', description: 'x' });
    await h.host.withdrawPlugin({ pluginId: 'io.a/demo' });
    await h.host.unpublishPlugin({ pluginId: 'io.a/demo' });
    await h.host.submitPluginVersion({
      pluginId: 'io.a/demo',
      version: '2.0.0',
      filePath: pkg.filePath,
      sha256: pkg.sha256,
      sizeBytes: pkg.sizeBytes,
      encrypted: false,
      releaseNotes: 'notes',
    });
    const urls = h.requests.map((request) => request.url);
    expect(urls).toContain('https://connect.example.test/api/v1/me/plugins/io.a%2Fdemo');
    expect(urls).toContain('https://connect.example.test/api/v1/me/plugins/io.a%2Fdemo/withdraw');
    expect(urls).toContain('https://connect.example.test/api/v1/me/plugins/io.a%2Fdemo/unpublish');
    expect(urls).toContain('https://connect.example.test/api/v1/me/plugins/io.a%2Fdemo/versions');
  });
});
