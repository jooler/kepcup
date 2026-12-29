import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { validateOpenApiDocument } from '../../scripts/lib/openapi-validator.js';
import {
  CONNECT_GO_SPEC_COPY_PATH,
  CONNECT_OPENAPI_SPEC_PATH,
} from '../../scripts/lib/spec-paths.js';
import {
  createConnectClient,
  CONNECT_API_PREFIX,
  ConnectApiError,
  ConnectClient,
  ConnectNetworkError,
  type ConnectSchema,
} from '../../src/connect/index.js';

async function loadSpec(): Promise<unknown> {
  return parse(await readFile(CONNECT_OPENAPI_SPEC_PATH, 'utf8')) as unknown;
}

describe('KepCup Connect OpenAPI contract', () => {
  it('validates as OpenAPI 3.1.0 with unique operationIds and resolvable refs', async () => {
    const result = validateOpenApiDocument(await loadSpec());
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.summary.openapi).toBe('3.1.0');
    expect(result.summary.version).toBe('1.0.0');
    expect(result.summary.paths).toBeGreaterThanOrEqual(20);
    expect(result.summary.operations).toBe(result.summary.operationIds);
    expect(result.summary.schemas).toBeGreaterThanOrEqual(20);
  });

  it('covers the stage 1 account-center endpoints', async () => {
    const doc = (await loadSpec()) as { paths: Record<string, Record<string, unknown>> };
    const operationIds = Object.values(doc.paths).flatMap((item) =>
      ['get', 'post', 'patch', 'delete', 'put'].flatMap((method) => {
        const op = item[method] as { operationId?: string } | undefined;
        return op?.operationId ? [op.operationId] : [];
      }),
    );
    for (const required of [
      'healthz',
      'getJwks',
      'listOAuthProviders',
      'sendSmsCode',
      'verifySmsCode',
      'startOAuth',
      'oauthCallback',
      'appleRevokeNotification',
      'exchangeAuthCode',
      'refreshToken',
      'logout',
      'getMe',
      'updateMe',
      'listMyIdentities',
      'unlinkIdentity',
      'bindPhoneIdentity',
      'listMyDevices',
      'revokeDevice',
      'listMySessions',
      'revokeSession',
      'issueRealtimeToken',
      'adminListUsers',
      'adminGetUser',
      'adminUpdateUser',
      'adminRevokeUserSessions',
      'adminLogin',
      'adminLogout',
      'adminGetMe',
      'adminListAuditLogs',
      'adminListAdmins',
      'adminCreateAdmin',
      'adminDisableAdmin',
      'adminEnableAdmin',
      'adminResetAdminPassword',
      'adminRevokeAdminSessions',
    ]) {
      expect(operationIds).toContain(required);
    }
  });

  it('rejects a spec with duplicate operationIds and missing path params', () => {
    const invalid = {
      openapi: '3.1.0',
      info: { title: 'x', version: '1.0.0' },
      paths: {
        '/a/{id}': {
          get: { operationId: 'dup', summary: 'one', responses: { '200': { description: 'ok' } } },
        },
        '/b': {
          get: { operationId: 'dup', summary: 'two', responses: { '200': { description: 'ok' } } },
        },
      },
    };
    const result = validateOpenApiDocument(invalid);
    expect(result.ok).toBe(false);
    const codes = result.issues.map((issue) => issue.code);
    expect(codes).toContain('DUPLICATE_OPERATION_ID');
    expect(codes).toContain('MISSING_PATH_PARAM');
  });

  it('keeps apps/connect/api/openapi.yaml copy in sync when the nested repo is checked out', async () => {
    if (!existsSync(CONNECT_GO_SPEC_COPY_PATH)) {
      return; // 公开仓 checkout 无私有嵌套仓
    }
    const [source, copy] = await Promise.all([
      readFile(CONNECT_OPENAPI_SPEC_PATH, 'utf8'),
      readFile(CONNECT_GO_SPEC_COPY_PATH, 'utf8'),
    ]);
    expect(copy).toBe(source);
  });
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('ConnectClient', () => {
  it('calls /healthz without auth and parses the response', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ status: 'ok', version: 'v1', time: '2026-12-27T00:00:00Z', database: 'ok' }),
    );
    const client = createConnectClient({ baseUrl: 'https://api.example.test/', fetch: fetchMock });
    const res = await client.healthz();
    expect(res.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example.test/healthz');
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('sends JSON bodies on unauthenticated endpoints without attaching a token', async () => {
    const tokenPair: ConnectSchema<'TokenPairResponse'> = {
      accessToken: 'a',
      refreshToken: 'r',
      tokenType: 'Bearer',
      expiresIn: 900,
      refreshExpiresIn: 2592000,
      sessionId: 's',
      deviceId: 'd',
      user: {
        id: 'u',
        displayName: '测试',
        status: 'active',
        locale: 'zh-CN',
        createdAt: '2026-12-27T00:00:00Z',
        updatedAt: '2026-12-27T00:00:00Z',
      },
    };
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(tokenPair));
    const client = new ConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAccessToken: async () => 'access-123',
      headers: { 'X-Client-Version': '0.6.32' },
    });
    const res = await client.verifySmsCode({
      phone: '+8613800000000',
      code: '123456',
      device: { platform: 'macos', deviceName: 'Mac' },
    });
    expect(res.accessToken).toBe('a');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example.test/api/v1/auth/sms/verify');
    expect(init?.method).toBe('POST');
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['X-Client-Version']).toBe('0.6.32');
    expect(JSON.parse(init?.body as string)).toMatchObject({
      phone: '+8613800000000',
      code: '123456',
    });
  });

  it('attaches the bearer token on authenticated endpoints', async () => {
    const me: ConnectSchema<'MeResponse'> = {
      user: {
        id: 'u',
        displayName: '测试',
        status: 'active',
        locale: 'zh-CN',
        createdAt: '2026-12-27T00:00:00Z',
        updatedAt: '2026-12-27T00:00:00Z',
      },
      identities: [],
    };
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(me));
    const client = new ConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAccessToken: () => 'access-123',
    });
    await client.getMe();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example.test/api/v1/me');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer access-123');
  });

  it('encodes path segments and query params', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ flowId: 'f', state: 's', authorizeUrl: 'https://x', expiresAt: 't' }),
    );
    const client = createConnectClient({ baseUrl: 'https://api.example.test', fetch: fetchMock });
    await client.startOAuth('github', {
      clientType: 'desktop',
      redirectUri: 'http://127.0.0.1:53682/callback',
      codeChallenge: 'abc',
      codeChallengeMethod: 'S256',
    });
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://api.example.test/api/v1/auth/oauth/github/start',
    );

    const listFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ providers: [], smsEnabled: true }),
    );
    const listClient = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: listFetch,
    });
    await listClient.listOAuthProviders({ region: 'CN' });
    expect(listFetch.mock.calls[0]![0]).toBe(
      `https://api.example.test${CONNECT_API_PREFIX}/auth/oauth/providers?region=CN`,
    );

    const deleteFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    const deleteClient = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: deleteFetch,
      getAccessToken: () => 'tok',
    });
    await expect(deleteClient.revokeSession('a/b c')).resolves.toBeUndefined();
    expect(deleteFetch.mock.calls[0]![0]).toBe(
      'https://api.example.test/api/v1/me/sessions/a%2Fb%20c',
    );
  });

  it('maps contract error envelopes to ConnectApiError', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse(
        {
          error: {
            code: 'SMS_RATE_LIMITED',
            message: 'too many requests',
            requestId: 'req-1',
            details: { retryAfterSec: 60 },
          },
        },
        429,
        { 'x-request-id': 'req-1' },
      ),
    );
    const client = createConnectClient({ baseUrl: 'https://api.example.test', fetch: fetchMock });
    const error = await client
      .sendSmsCode({ phone: '+8613800000000', clientType: 'desktop' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectApiError);
    const apiError = error as ConnectApiError;
    expect(apiError.status).toBe(429);
    expect(apiError.code).toBe('SMS_RATE_LIMITED');
    expect(apiError.message).toBe('too many requests');
    expect(apiError.requestId).toBe('req-1');
    expect(apiError.details).toEqual({ retryAfterSec: 60 });
  });

  it('invokes global fetch without binding it to the client instance', async () => {
    const originalFetch = globalThis.fetch;
    const seenThis: unknown[] = [];
    const strictFetch = function (this: unknown) {
      seenThis.push(this);
      if (this !== undefined && this !== globalThis) {
        throw new TypeError('Illegal invocation');
      }
      return Promise.resolve(
        jsonResponse({
          status: 'ok',
          version: 'v1',
          time: '2026-12-27T00:00:00Z',
          database: 'ok',
        }),
      );
    };
    globalThis.fetch = strictFetch as unknown as typeof fetch;
    try {
      const defaultClient = createConnectClient({ baseUrl: 'https://api.example.test' });
      await expect(defaultClient.healthz()).resolves.toMatchObject({ status: 'ok' });
      expect(seenThis).toHaveLength(1);
      expect(seenThis[0]).not.toBe(defaultClient);
      expect(seenThis[0] === undefined || seenThis[0] === globalThis).toBe(true);

      // 注入的原生风格 fetch 也不能被绑定到客户端实例上。
      const injectedClient = createConnectClient({
        baseUrl: 'https://api.example.test',
        fetch: strictFetch as unknown as typeof fetch,
      });
      await expect(injectedClient.healthz()).resolves.toMatchObject({ status: 'ok' });
      expect(seenThis).toHaveLength(2);
      expect(seenThis[1]).not.toBe(injectedClient);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('throws ConnectNetworkError when an authenticated call has no token', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = createConnectClient({ baseUrl: 'https://api.example.test', fetch: fetchMock });
    await expect(client.getMe()).rejects.toBeInstanceOf(ConnectNetworkError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('attaches the bearer token on optional-auth auth endpoints when available', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ requestId: 'r', expiresInSec: 300, resendAfterSec: 60 }),
    );
    const client = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAccessToken: () => 'bound-token',
    });
    await client.sendSmsCode({
      phone: '+8613800000000',
      clientType: 'desktop',
      purpose: 'bind',
    });
    const smsHeaders = fetchMock.mock.calls[0]![1]?.headers as Record<string, string>;
    expect(smsHeaders.Authorization).toBe('Bearer bound-token');

    const startFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ flowId: 'f', state: 's', authorizeUrl: 'https://x', expiresAt: 't' }),
    );
    const startClient = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: startFetch,
      getAccessToken: () => 'bound-token',
    });
    await startClient.startOAuth('github', {
      clientType: 'web',
      redirectUri: 'https://app.example.test/cb',
      intent: 'link',
    });
    const startHeaders = startFetch.mock.calls[0]![1]?.headers as Record<string, string>;
    expect(startHeaders.Authorization).toBe('Bearer bound-token');
  });

  it('calls phone bind and Apple revoke endpoints', async () => {
    const bindFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        user: {
          id: 'u',
          displayName: '测试',
          status: 'active',
          locale: 'zh-CN',
          createdAt: '2026-12-27T00:00:00Z',
          updatedAt: '2026-12-27T00:00:00Z',
        },
        identities: [],
      }),
    );
    const bindClient = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: bindFetch,
      getAccessToken: () => 'tok',
    });
    await bindClient.bindPhoneIdentity({ phone: '+8613800000000', code: '123456' });
    expect(bindFetch.mock.calls[0]![0]).toBe('https://api.example.test/api/v1/me/identities/phone');
    expect(bindFetch.mock.calls[0]![1]?.method).toBe('POST');
    expect((bindFetch.mock.calls[0]![1]?.headers as Record<string, string>).Authorization).toBe(
      'Bearer tok',
    );

    const revokeFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    const revokeClient = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: revokeFetch,
    });
    await expect(
      revokeClient.appleRevokeNotification({ payload: 'a.b.c' }),
    ).resolves.toBeUndefined();
    expect(revokeFetch.mock.calls[0]![0]).toBe(
      'https://api.example.test/api/v1/auth/oauth/apple/revoke',
    );
    expect(
      (revokeFetch.mock.calls[0]![1]?.headers as Record<string, string>).Authorization,
    ).toBeUndefined();
  });

  it('allows logout with or without an access token', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    const client = createConnectClient({ baseUrl: 'https://api.example.test', fetch: fetchMock });
    await expect(client.logout({ refreshToken: 'r', allDevices: true })).resolves.toBeUndefined();
    const headers = fetchMock.mock.calls[0]![1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  it('uses the admin token for admin endpoints', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ users: [], nextCursor: null }),
    );
    const client = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAccessToken: () => 'user-token',
      getAdminToken: () => 'admin-token',
    });
    await client.adminListUsers({ status: 'active', limit: 20 });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example.test/api/v1/admin/users?status=active&limit=20');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer admin-token');
  });

  it('searches IM users with query params and bearer auth', async () => {
    const payload = {
      items: [
        {
          userId: '00000000-0000-0000-0000-000000000002',
          displayName: '张三',
          avatarUrl: null,
          phoneMasked: '+86 138****1234',
        },
      ],
      nextCursor: 'next-1',
    };
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(payload));
    const client = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAccessToken: () => 'user-token',
    });
    const res = await client.searchImUsers({ q: '张 三', limit: 10, cursor: 'cur/1' });
    expect(res).toEqual(payload);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      'https://api.example.test/api/v1/im/users/search?q=%E5%BC%A0+%E4%B8%89&limit=10&cursor=cur%2F1',
    );
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer user-token');
  });

  it('searches IM message content via GET /im/messages/search with encoded query and bearer auth', async () => {
    const payload = {
      items: [
        {
          conversationId: '00000000-0000-0000-0000-000000000010',
          conversationType: 'group',
          conversationTitle: '测试群',
          messageId: '00000000-0000-0000-0000-000000000099',
          seq: 42,
          snippet: '…你好，世界…',
          senderUserId: '00000000-0000-0000-0000-000000000002',
          senderDisplayName: '张三',
          createdAt: '2026-12-29T00:00:00.000Z',
        },
      ],
      nextCursor: 'next/1',
    };
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(payload));
    const client = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAccessToken: () => 'user-token',
    });
    const res = await client.searchImMessages({ q: '+86 你好', limit: 10, cursor: 'cur/1' });
    expect(res).toEqual(payload);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      'https://api.example.test/api/v1/im/messages/search?q=%2B86+%E4%BD%A0%E5%A5%BD&limit=10&cursor=cur%2F1',
    );
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer user-token');
  });

  it('gets an IM user profile with encoded path segment and bearer auth', async () => {
    const card = {
      userId: '00000000-0000-0000-0000-000000000003',
      displayName: '李四',
      avatarUrl: 'https://cdn.example.test/a.png',
    };
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(card));
    const client = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAccessToken: () => 'user-token',
    });
    const res = await client.getImUserProfile('a/b c');
    expect(res).toEqual(card);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example.test/api/v1/im/users/a%2Fb%20c');
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer user-token');
  });

  it('lists IM contacts with bearer auth', async () => {
    const payload = {
      items: [
        {
          userId: '00000000-0000-0000-0000-000000000001',
          displayName: '我自己',
          avatarUrl: null,
          remark: '',
          tags: [],
          blocked: false,
          isSelf: true,
          updatedAt: null,
        },
      ],
      pendingRequestCount: 0,
    };
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(payload));
    const client = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAccessToken: () => 'user-token',
    });
    const res = await client.listImContacts();
    expect(res).toEqual(payload);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example.test/api/v1/im/contacts');
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer user-token');
  });

  it('updates / clears contact meta, deletes and blocks contacts with encoded userId', async () => {
    const contact = {
      userId: 'a/b',
      displayName: '张三',
      avatarUrl: null,
      remark: '老张',
      tags: ['同事'],
      blocked: true,
      isSelf: false,
      updatedAt: '2026-12-29T00:00:00Z',
    };
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      if (init?.method === 'DELETE') {
        // 解除拉黑（DELETE .../block）返回 200 联系人条目；其余 DELETE 返回 204。
        if (String(input).endsWith('/block')) return jsonResponse({ ...contact, blocked: false });
        return new Response(null, { status: 204 });
      }
      return jsonResponse(contact);
    });
    const client = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAccessToken: () => 'user-token',
    });
    await client.updateImContactMeta('a/b', { remark: '老张', tags: ['同事'] });
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://api.example.test/api/v1/im/contacts/a%2Fb/meta',
    );
    expect(fetchMock.mock.calls[0]![1]?.method).toBe('PUT');
    expect(JSON.parse(fetchMock.mock.calls[0]![1]?.body as string)).toEqual({
      remark: '老张',
      tags: ['同事'],
    });

    await client.clearImContactMeta('a/b');
    expect(fetchMock.mock.calls[1]![0]).toBe(
      'https://api.example.test/api/v1/im/contacts/a%2Fb/meta',
    );
    expect(fetchMock.mock.calls[1]![1]?.method).toBe('DELETE');

    await client.deleteImContact('a/b');
    expect(fetchMock.mock.calls[2]![0]).toBe('https://api.example.test/api/v1/im/contacts/a%2Fb');
    expect(fetchMock.mock.calls[2]![1]?.method).toBe('DELETE');

    const blocked = await client.blockImContact('a/b');
    expect(blocked.blocked).toBe(true);
    expect(fetchMock.mock.calls[3]![0]).toBe(
      'https://api.example.test/api/v1/im/contacts/a%2Fb/block',
    );
    expect(fetchMock.mock.calls[3]![1]?.method).toBe('POST');

    const unblocked = await client.unblockImContact('a/b');
    expect(unblocked.blocked).toBe(false);
    expect(fetchMock.mock.calls[4]![0]).toBe(
      'https://api.example.test/api/v1/im/contacts/a%2Fb/block',
    );
    expect(fetchMock.mock.calls[4]![1]?.method).toBe('DELETE');
  });

  it('gets or creates the self conversation via POST /im/conversations/self', async () => {
    const conversation = { id: 'c-self', type: 'self' };
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(conversation, 201));
    const client = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAccessToken: () => 'user-token',
    });
    await client.getOrCreateSelfConversation();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example.test/api/v1/im/conversations/self');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer user-token');
  });

  it('lists / creates / accepts / rejects IM friend requests with bearer auth and encoded requestId', async () => {
    const request = {
      id: 'fr/1',
      requester: {
        userId: '00000000-0000-0000-0000-000000000002',
        displayName: '张三',
        avatarUrl: null,
      },
      addressee: {
        userId: '00000000-0000-0000-0000-000000000001',
        displayName: '我自己',
        avatarUrl: null,
      },
      message: '你好',
      status: 'pending' as const,
      createdAt: '2026-12-29T00:00:00Z',
      updatedAt: '2026-12-29T00:00:00Z',
      respondedAt: null,
    };
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/friend-requests') && init?.method === 'GET') {
        return jsonResponse({ received: [request], sent: [], pendingCount: 1 });
      }
      if (url.endsWith('/accept')) return jsonResponse({ ...request, status: 'accepted' });
      if (url.endsWith('/reject')) return jsonResponse({ ...request, status: 'rejected' });
      return jsonResponse(request, 201);
    });
    const client = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAccessToken: () => 'user-token',
    });

    const list = await client.listImFriendRequests();
    expect(list.pendingCount).toBe(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.example.test/api/v1/im/friend-requests');
    expect(fetchMock.mock.calls[0]![1]?.method).toBe('GET');
    expect((fetchMock.mock.calls[0]![1]?.headers as Record<string, string>).Authorization).toBe(
      'Bearer user-token',
    );

    const created = await client.createImFriendRequest({ targetUserId: 'u-peer', message: '你好' });
    expect(created).toEqual(request);
    expect(fetchMock.mock.calls[1]![0]).toBe('https://api.example.test/api/v1/im/friend-requests');
    expect(fetchMock.mock.calls[1]![1]?.method).toBe('POST');
    expect(JSON.parse(fetchMock.mock.calls[1]![1]?.body as string)).toEqual({
      targetUserId: 'u-peer',
      message: '你好',
    });

    const accepted = await client.acceptImFriendRequest('fr/1');
    expect(accepted.status).toBe('accepted');
    expect(fetchMock.mock.calls[2]![0]).toBe(
      'https://api.example.test/api/v1/im/friend-requests/fr%2F1/accept',
    );
    expect(fetchMock.mock.calls[2]![1]?.method).toBe('POST');

    const rejected = await client.rejectImFriendRequest('fr/1');
    expect(rejected.status).toBe('rejected');
    expect(fetchMock.mock.calls[3]![0]).toBe(
      'https://api.example.test/api/v1/im/friend-requests/fr%2F1/reject',
    );
    expect(fetchMock.mock.calls[3]![1]?.method).toBe('POST');
  });

  it('logs in via /admin/session without auth', async () => {
    const session = {
      token: 'admin-token',
      tokenType: 'Bearer' as const,
      expiresAt: '2026-12-28T00:00:00Z',
      admin: { id: '00000000-0000-0000-0000-000000000001', username: 'root', displayName: 'Root' },
    };
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(session));
    const client = createConnectClient({
      baseUrl: 'https://api.example.test',
      fetch: fetchMock,
      getAdminToken: () => 'old-admin-token',
    });
    const res = await client.adminLogin({ username: 'root', password: 'correct-horse-battery' });
    expect(res.token).toBe('admin-token');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example.test/api/v1/admin/session');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
  });
});
