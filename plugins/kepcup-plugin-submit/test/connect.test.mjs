import assert from 'node:assert/strict';
import { truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  ConnectApi,
  credentialsFromTokenPair,
  DEFAULT_BASE_URL,
  enhanceErrorMessage,
  LOGIN_HINT,
} from '../src/connect.mjs';
import { CredentialStore } from '../src/session.mjs';
import {
  createMockFetch,
  emptyResponse,
  jsonResponse,
  makeTempDir,
  PHONE,
  PNG_1X1,
} from './helpers.mjs';

const BASE = 'https://connect.example.test';
const M = Date.now();

function seedCreds(store, overrides = {}) {
  return store.save(PHONE, {
    accessToken: 'access-old',
    refreshToken: 'refresh-old',
    accessExpiresAt: M + 900_000,
    refreshExpiresAt: M + 30 * 86_400_000,
    sessionId: 'session-old',
    deviceId: 'device-old',
    user: { id: 'user-1', displayName: '测试用户' },
    ...overrides,
  });
}

function setup(handler, options = {}) {
  const tmp = makeTempDir();
  const store = new CredentialStore({ dir: tmp.dir });
  const mock = createMockFetch(handler ?? (() => jsonResponse({}, 200)));
  const api = new ConnectApi({
    baseUrl: BASE,
    fetchImpl: mock.fetchImpl,
    store,
    phone: options.phone ?? PHONE,
    timeoutMs: 2000,
    uploadTimeoutMs: 2000,
  });
  return { tmp, store, mock, api };
}

const TOKEN_PAIR = {
  accessToken: 'access-new',
  refreshToken: 'refresh-new',
  tokenType: 'Bearer',
  expiresIn: 900,
  refreshExpiresIn: 2_592_000,
  sessionId: 'session-new',
  deviceId: 'device-new',
  isNewUser: false,
  user: { id: 'user-1', displayName: '新用户' },
};

test('credentialsFromTokenPair builds local credentials and validates tokens', () => {
  const creds = credentialsFromTokenPair(TOKEN_PAIR, 1_000_000);
  assert.equal(creds.accessToken, 'access-new');
  assert.equal(creds.accessExpiresAt, 1_000_000 + 900_000);
  assert.equal(creds.refreshExpiresAt, 1_000_000 + 2_592_000_000);
  assert.equal(creds.user.displayName, '新用户');
  assert.throws(
    () => credentialsFromTokenPair({}, 1),
    (error) => error.code === 'INVALID_RESPONSE',
  );
});

test('sendSmsCode posts clientType/purpose and surfaces 429 retryAfter', async () => {
  const ok = setup(() =>
    jsonResponse({ requestId: 'req-1', expiresInSec: 300, resendAfterSec: 60 }, 202),
  );
  try {
    const data = await ok.api.sendSmsCode({ phone: PHONE });
    assert.deepEqual(data, { requestId: 'req-1', expiresInSec: 300, resendAfterSec: 60 });
    const call = ok.mock.calls[0];
    assert.equal(call.method, 'POST');
    assert.equal(call.url, `${BASE}/api/v1/auth/sms/send`);
    assert.deepEqual(call.json, { phone: PHONE, clientType: 'cli', purpose: 'login' });
    assert.equal(call.headers.authorization, undefined);
  } finally {
    ok.tmp.cleanup();
  }

  const limited = setup(() =>
    jsonResponse(
      {
        error: {
          code: 'SMS_RESEND_TOO_SOON',
          message: 'please wait 42s before requesting another code',
          details: { retryAfterSec: 42 },
          requestId: 'req-429',
        },
      },
      429,
      { 'retry-after': '42' },
    ),
  );
  try {
    await assert.rejects(
      () => limited.api.sendSmsCode({ phone: PHONE }),
      (error) => {
        assert.equal(error.code, 'SMS_RESEND_TOO_SOON');
        assert.equal(error.status, 429);
        assert.equal(error.retryAfterSec, 42);
        assert.equal(error.requestId, 'req-429');
        assert.match(error.message, /42 秒后可重试/);
        return true;
      },
    );
  } finally {
    limited.tmp.cleanup();
  }
});

test('verifySmsCode sends device info and maps auth error codes with hints', async () => {
  const ok = setup(() => jsonResponse(TOKEN_PAIR, 200));
  try {
    const data = await ok.api.verifySmsCode({
      phone: PHONE,
      code: '123456',
      requestId: 'req-1',
      device: { platform: 'macos', deviceName: 'Mac', appVersion: '0.1.0' },
    });
    assert.equal(data.accessToken, 'access-new');
    assert.deepEqual(ok.mock.calls[0].json, {
      phone: PHONE,
      code: '123456',
      device: { platform: 'macos', deviceName: 'Mac', appVersion: '0.1.0' },
      requestId: 'req-1',
    });
  } finally {
    ok.tmp.cleanup();
  }

  const cases = [
    ['INVALID_CODE', /验证码/],
    ['CODE_EXPIRED', /重新发送/],
    ['TOO_MANY_ATTEMPTS', /尝试次数/],
    ['ACCOUNT_SUSPENDED', /冻结/],
  ];
  for (const [code, pattern] of cases) {
    const runner = setup(() =>
      jsonResponse({ error: { code, message: 'server says ' + code } }, 401),
    );
    try {
      await assert.rejects(
        () =>
          runner.api.verifySmsCode({
            phone: PHONE,
            code: '123456',
            device: { platform: 'linux', deviceName: 'PC' },
          }),
        (error) => {
          assert.equal(error.code, code);
          assert.match(error.message, pattern);
          return true;
        },
      );
    } finally {
      runner.tmp.cleanup();
    }
  }
});

test('expired access token refreshes once with rotation and retries the request', async () => {
  let refreshCalls = 0;
  const { tmp, store, mock, api } = setup((call) => {
    if (call.url.endsWith('/api/v1/auth/refresh')) {
      refreshCalls += 1;
      assert.equal(call.method, 'POST');
      assert.deepEqual(call.json, { refreshToken: 'refresh-old', deviceId: 'device-old' });
      return jsonResponse(TOKEN_PAIR, 200);
    }
    if (call.url.endsWith('/api/v1/me')) {
      assert.equal(call.headers.authorization, 'Bearer access-new');
      return jsonResponse({ user: { id: 'user-1', displayName: '新用户' }, identities: [] });
    }
    throw new Error(`unexpected ${call.method} ${call.url}`);
  });
  try {
    await seedCreds(store, { accessExpiresAt: Date.now() - 1000 });
    const me = await api.me();
    assert.equal(me.user.displayName, '新用户');
    assert.equal(refreshCalls, 1);
    const saved = await store.load(PHONE);
    assert.equal(saved.accessToken, 'access-new');
    assert.equal(saved.refreshToken, 'refresh-new');
    assert.equal(saved.deviceId, 'device-new');
    assert.equal(saved.user.displayName, '新用户');
    assert.equal(mock.calls.length, 2);
  } finally {
    tmp.cleanup();
  }
});

test('401 triggers one refresh + retry; second 401 clears credentials', async () => {
  let meCalls = 0;
  let refreshCalls = 0;
  const { tmp, store, api } = setup((call) => {
    if (call.url.endsWith('/api/v1/auth/refresh')) {
      refreshCalls += 1;
      return jsonResponse(TOKEN_PAIR, 200);
    }
    if (call.url.endsWith('/api/v1/me')) {
      meCalls += 1;
      if (meCalls === 1)
        return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'token expired' } }, 401);
      assert.equal(call.headers.authorization, 'Bearer access-new');
      return jsonResponse({ user: { id: 'user-1', displayName: '恢复' }, identities: [] });
    }
    throw new Error('unexpected');
  });
  try {
    await seedCreds(store);
    const me = await api.me();
    assert.equal(me.user.displayName, '恢复');
    assert.equal(meCalls, 2);
    assert.equal(refreshCalls, 1);
  } finally {
    tmp.cleanup();
  }

  // refresh 后的重试仍然 401 → 清掉本机凭据并提示重新登录
  let attempt = 0;
  const failing = setup((call) => {
    if (call.url.endsWith('/api/v1/auth/refresh')) return jsonResponse(TOKEN_PAIR, 200);
    attempt += 1;
    return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'still unauthorized' } }, 401);
  });
  try {
    await seedCreds(failing.store);
    await assert.rejects(
      () => failing.api.me(),
      (error) => {
        assert.equal(error.code, 'UNAUTHORIZED');
        assert.match(error.message, /登录已失效/);
        return true;
      },
    );
    assert.equal(attempt, 2);
    assert.equal(await failing.store.load(PHONE), null);
  } finally {
    failing.tmp.cleanup();
  }
});

test('refresh replay (401) clears the session and asks the user to login again', async () => {
  const { tmp, store, api } = setup((call) => {
    if (call.url.endsWith('/api/v1/auth/refresh')) {
      return jsonResponse(
        {
          error: {
            code: 'REFRESH_TOKEN_REUSED',
            message: 'refresh token reuse detected; the session has been revoked',
          },
        },
        401,
      );
    }
    throw new Error('unexpected');
  });
  try {
    await seedCreds(store, { accessExpiresAt: Date.now() - 1000 });
    await assert.rejects(
      () => api.me(),
      (error) => {
        assert.equal(error.code, 'REFRESH_TOKEN_REUSED');
        assert.match(error.message, /get_login_command/);
        return true;
      },
    );
    assert.equal(await store.load(PHONE), null);
  } finally {
    tmp.cleanup();
  }
});

test('concurrent expired calls share a single serialized refresh (no replay)', async () => {
  let refreshCalls = 0;
  const { tmp, store, api } = setup(async (call) => {
    if (call.url.endsWith('/api/v1/auth/refresh')) {
      refreshCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return jsonResponse(
        {
          ...TOKEN_PAIR,
          accessToken: `access-${refreshCalls}`,
          refreshToken: `refresh-${refreshCalls}`,
        },
        200,
      );
    }
    if (call.url.endsWith('/api/v1/me')) {
      assert.equal(call.headers.authorization, 'Bearer access-1');
      return jsonResponse({ user: { id: 'user-1', displayName: '并发' }, identities: [] });
    }
    throw new Error('unexpected');
  });
  try {
    await seedCreds(store, { accessExpiresAt: Date.now() - 1000 });
    const [first, second] = await Promise.all([api.me(), api.me()]);
    assert.equal(first.user.displayName, '并发');
    assert.equal(second.user.displayName, '并发');
    assert.equal(refreshCalls, 1);
    const saved = await store.load(PHONE);
    assert.equal(saved.accessToken, 'access-1');
    assert.equal(saved.refreshToken, 'refresh-1');
  } finally {
    tmp.cleanup();
  }
});

test('missing credentials throw NOT_LOGGED_IN with login hint', async () => {
  const { tmp, api } = setup(() => jsonResponse({}, 200));
  try {
    await assert.rejects(
      () => api.listMyPlugins(),
      (error) => error.code === 'NOT_LOGGED_IN' && error.message === LOGIN_HINT,
    );
  } finally {
    tmp.cleanup();
  }
});

test('createPluginUpload validates inputs locally and returns ticket', async () => {
  const { tmp, store, mock, api } = setup((call) => {
    if (call.url.endsWith('/api/v1/me/plugins/uploads')) {
      return jsonResponse(
        {
          uploadId: 'upload-uuid-1',
          pluginId: 'io.github.alice/demo',
          version: '1.0.0',
          uploadUrl: 'https://oss.example.test/put?signature=abc',
          uploadMethod: 'PUT',
          uploadHeaders: { 'Content-Type': 'application/zip' },
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
          encrypted: false,
        },
        201,
      );
    }
    throw new Error('unexpected');
  });
  try {
    await seedCreds(store);
    const sha = 'a'.repeat(64);
    const ticket = await api.createPluginUpload({
      pluginId: 'io.github.alice/demo',
      version: '1.0.0',
      fileName: 'demo.kepcup',
      sizeBytes: 1234,
      sha256: sha,
    });
    assert.equal(ticket.uploadId, 'upload-uuid-1');
    assert.equal(ticket.uploadUrl, 'https://oss.example.test/put?signature=abc');
    assert.equal(ticket.uploadMethod, 'PUT');
    assert.equal(ticket.fileName, 'demo.kepcup');
    assert.equal(mock.calls[0].headers.authorization, 'Bearer access-old');
    assert.deepEqual(mock.calls[0].json, {
      pluginId: 'io.github.alice/demo',
      version: '1.0.0',
      fileName: 'demo.kepcup',
      sizeBytes: 1234,
      sha256: sha,
      encrypted: false,
    });

    const bad = [
      [
        { pluginId: 'bad', version: '1.0.0', fileName: 'a.kepcup', sizeBytes: 1, sha256: sha },
        'INVALID_REQUEST',
      ],
      [
        { pluginId: 'io.a/b', version: '1.0', fileName: 'a.kepcup', sizeBytes: 1, sha256: sha },
        'INVALID_REQUEST',
      ],
      [
        { pluginId: 'io.a/b', version: '1.0.0', fileName: '../a', sizeBytes: 1, sha256: sha },
        'INVALID_REQUEST',
      ],
      [
        { pluginId: 'io.a/b', version: '1.0.0', fileName: 'a.kepcup', sizeBytes: 0, sha256: sha },
        'PLUGIN_PACKAGE_TOO_LARGE',
      ],
      [
        { pluginId: 'io.a/b', version: '1.0.0', fileName: 'a.kepcup', sizeBytes: 1, sha256: 'xyz' },
        'INVALID_REQUEST',
      ],
    ];
    for (const [input, code] of bad) {
      await assert.rejects(
        () => api.createPluginUpload(input),
        (error) => error.code === code,
      );
    }
    assert.equal(mock.calls.length, 1);
  } finally {
    tmp.cleanup();
  }

  const invalidResponse = setup(() => jsonResponse({ uploadId: 'u', uploadMethod: 'POST' }, 201));
  try {
    await seedCreds(invalidResponse.store);
    await assert.rejects(
      () =>
        invalidResponse.api.createPluginUpload({
          pluginId: 'io.a/b',
          version: '1.0.0',
          fileName: 'a.kepcup',
          sizeBytes: 1,
          sha256: 'a'.repeat(64),
        }),
      (error) => error.code === 'INVALID_RESPONSE',
    );
  } finally {
    invalidResponse.tmp.cleanup();
  }
});

test('putPackage streams over https without auth, rejects http / redirects / errors', async () => {
  const tmp = makeTempDir();
  try {
    const filePath = path.join(tmp.dir, 'demo.kepcup');
    const bytes = Buffer.from('PK\x03\x04fake-package-bytes');
    await writeFile(filePath, bytes);
    const ticket = {
      uploadId: 'u-1',
      pluginId: 'io.a/b',
      version: '1.0.0',
      fileName: 'demo.kepcup',
      uploadUrl: 'https://oss.example.test/put?sig=1',
      uploadMethod: 'PUT',
      uploadHeaders: { 'Content-Type': 'application/zip' },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      encrypted: false,
    };

    // 成功
    const ok = setup(() => emptyResponse(200));
    try {
      const result = await ok.api.putPackage(ticket, filePath, { sizeBytes: bytes.length });
      assert.equal(result.status, 200);
      const call = ok.mock.calls[0];
      assert.equal(call.method, 'PUT');
      assert.equal(call.url, ticket.uploadUrl);
      assert.equal(call.headers.authorization, undefined);
      assert.equal(call.headers['content-type'], 'application/zip');
      assert.equal(call.headers['content-length'], String(bytes.length));
      assert.equal(call.rawInit.redirect, 'manual');
      assert.deepEqual(call.bodyBuffer, bytes);
    } finally {
      ok.tmp.cleanup();
    }

    // 非 https 拒绝
    const httpCase = setup(() => emptyResponse(200));
    try {
      await assert.rejects(
        () =>
          httpCase.api.putPackage(
            { ...ticket, uploadUrl: 'http://oss.example.test/put' },
            filePath,
          ),
        (error) => error.code === 'INVALID_UPLOAD_URL',
      );
      assert.equal(httpCase.mock.calls.length, 0);
    } finally {
      httpCase.tmp.cleanup();
    }

    // 3xx 拒绝跟随
    const redirectCase = setup(
      () => new Response(null, { status: 302, headers: { location: 'https://evil' } }),
    );
    try {
      await assert.rejects(
        () => redirectCase.api.putPackage(ticket, filePath),
        (error) => error.code === 'UPLOAD_REDIRECT',
      );
    } finally {
      redirectCase.tmp.cleanup();
    }

    // 5xx
    const failCase = setup(() => new Response('AccessDenied', { status: 403 }));
    try {
      await assert.rejects(
        () => failCase.api.putPackage(ticket, filePath),
        (error) => error.code === 'UPLOAD_FAILED' && /403/.test(error.message),
      );
    } finally {
      failCase.tmp.cleanup();
    }

    // 文件大小与票据不一致
    const mismatch = setup(() => emptyResponse(200));
    try {
      await assert.rejects(
        () => mismatch.api.putPackage(ticket, filePath, { sizeBytes: bytes.length + 1 }),
        (error) => error.code === 'PACKAGE_CHANGED',
      );
      assert.equal(mismatch.mock.calls.length, 0);
    } finally {
      mismatch.tmp.cleanup();
    }
  } finally {
    tmp.cleanup();
  }
});

test('submitPlugin / submitPluginVersion / update / withdraw / unpublish call the right endpoints', async () => {
  const calls = [];
  const { tmp, store, api } = setup((call) => {
    calls.push(call);
    if (call.url.endsWith('/api/v1/me/plugins') && call.method === 'POST') {
      return jsonResponse(
        { id: 'io.a/demo', status: 'pending_review', pendingVersion: '1.0.0' },
        201,
      );
    }
    if (call.url.includes('/api/v1/me/plugins/') && call.method === 'POST') {
      return jsonResponse({ id: 'io.a/demo', status: 'pending_review' }, 201);
    }
    if (call.method === 'PATCH') return jsonResponse({ id: 'io.a/demo', name: '新名字' });
    return jsonResponse({ id: 'io.a/demo' });
  });
  try {
    await seedCreds(store);

    const created = await api.submitPlugin({
      uploadId: 'u-1',
      encrypted: false,
      readmeMarkdown: '# Demo',
    });
    assert.equal(created.status, 'pending_review');
    assert.equal(calls.at(-1).url, `${BASE}/api/v1/me/plugins`);
    assert.deepEqual(calls.at(-1).json, {
      uploadId: 'u-1',
      encrypted: false,
      readmeMarkdown: '# Demo',
    });

    await api.submitPlugin({ uploadId: 'u-2', encrypted: true, password: '12345678' });
    assert.deepEqual(calls.at(-1).json, { uploadId: 'u-2', encrypted: true, password: '12345678' });

    await api.submitPluginVersion('io.a/demo', {
      uploadId: 'u-3',
      encrypted: false,
      releaseNotes: '修复问题',
    });
    assert.equal(calls.at(-1).url, `${BASE}/api/v1/me/plugins/io.a%2Fdemo/versions`);
    assert.deepEqual(calls.at(-1).json, {
      uploadId: 'u-3',
      encrypted: false,
      releaseNotes: '修复问题',
    });

    await api.updateMyPlugin('io.a/demo', {
      name: '新名字',
      description: '新简介',
      readmeMarkdown: '# R',
    });
    assert.equal(calls.at(-1).method, 'PATCH');
    assert.equal(calls.at(-1).url, `${BASE}/api/v1/me/plugins/io.a%2Fdemo`);
    assert.deepEqual(calls.at(-1).json, {
      name: '新名字',
      description: '新简介',
      readmeMarkdown: '# R',
    });

    await api.withdrawPlugin('io.a/demo');
    assert.equal(calls.at(-1).url, `${BASE}/api/v1/me/plugins/io.a%2Fdemo/withdraw`);
    await api.unpublishPlugin('io.a/demo');
    assert.equal(calls.at(-1).url, `${BASE}/api/v1/me/plugins/io.a%2Fdemo/unpublish`);

    const countBefore = calls.length;
    await assert.rejects(
      () => api.submitPlugin({ uploadId: 'u', encrypted: false, password: '12345678' }),
      (e) => e.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      () => api.submitPlugin({ uploadId: 'u', encrypted: true }),
      (e) => e.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      () => api.submitPlugin({ uploadId: 'u', encrypted: true, password: 'short' }),
      (e) => e.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      () => api.submitPlugin({ uploadId: 'u', readmeMarkdown: 'x'.repeat(65_537) }),
      (e) => e.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      () => api.submitPluginVersion('io.a/demo', { uploadId: 'u', releaseNotes: 'x'.repeat(4001) }),
      (e) => e.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      () => api.updateMyPlugin('io.a/demo', {}),
      (e) => e.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      () => api.updateMyPlugin('io.a/demo', { name: '' }),
      (e) => e.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      () => api.withdrawPlugin('bad'),
      (e) => e.code === 'INVALID_REQUEST',
    );
    assert.equal(calls.length, countBefore);
  } finally {
    tmp.cleanup();
  }
});

test('Connect error codes map to actionable hints (ownership / versions / rate limit)', async () => {
  const scenarios = [
    [
      { code: 'PLUGIN_STATE_CONFLICT', message: 'plugin id "io.kepcup/demo" is not available' },
      409,
      /该插件 id 不可用/,
    ],
    [
      {
        code: 'PLUGIN_STATE_CONFLICT',
        message: 'plugin id "io.a/b" already exists; submit a new version instead',
      },
      409,
      /submit_plugin_version/,
    ],
    [
      {
        code: 'PLUGIN_STATE_CONFLICT',
        message: 'a submission for this plugin is already pending review',
      },
      409,
      /已有待审核/,
    ],
    [
      { code: 'PLUGIN_VERSION_EXISTS', message: 'plugin version already exists' },
      409,
      /提升版本号/,
    ],
    [
      { code: 'PLUGIN_FORBIDDEN', message: 'operation is not allowed for this plugin' },
      403,
      /投稿人/,
    ],
    [
      { code: 'PLUGIN_UPLOAD_NOT_FOUND', message: 'plugin upload session not found' },
      404,
      /create_plugin_upload/,
    ],
    [
      {
        code: 'INVALID_REQUEST',
        message: 'version 1.0.0 must be greater than current latest 2.0.0',
      },
      400,
      /严格大于/,
    ],
  ];
  for (const [body, status, pattern] of scenarios) {
    const runner = setup(() => jsonResponse({ error: body }, status));
    try {
      await seedCreds(runner.store);
      await assert.rejects(
        () => runner.api.submitPlugin({ uploadId: 'u-1' }),
        (error) => {
          assert.equal(error.code, body.code);
          assert.equal(error.status, status);
          assert.match(error.message, pattern);
          return true;
        },
      );
    } finally {
      runner.tmp.cleanup();
    }
  }
  const limited = setup(() =>
    jsonResponse({ error: { code: 'PLUGIN_RATE_LIMITED', message: 'too many requests' } }, 429, {
      'retry-after': '5',
    }),
  );
  try {
    await seedCreds(limited.store);
    await assert.rejects(
      () => limited.api.submitPlugin({ uploadId: 'u-1' }),
      (error) => {
        assert.equal(error.retryAfterSec, 5);
        assert.match(error.message, /5 秒后可重试/);
        return true;
      },
    );
  } finally {
    limited.tmp.cleanup();
  }
  assert.match(enhanceErrorMessage('SOME_UNKNOWN', 'oops', 500), /oops/);
});

test('uploadReadmeMedia posts multipart image and rejects SVG / bad type / oversize', async () => {
  const tmp = makeTempDir();
  try {
    const pngPath = path.join(tmp.dir, 'pic.png');
    await writeFile(pngPath, PNG_1X1);
    const ok = setup(() =>
      jsonResponse(
        {
          mediaKey: 'abc123',
          mime: 'image/png',
          sizeBytes: PNG_1X1.length,
          sha256: 'a'.repeat(64),
        },
        201,
      ),
    );
    try {
      await seedCreds(ok.store);
      const result = await ok.api.uploadReadmeMedia(pngPath);
      assert.equal(result.mediaKey, 'abc123');
      const call = ok.mock.calls[0];
      assert.equal(call.method, 'POST');
      assert.equal(call.url, `${BASE}/api/v1/me/plugins/media`);
      assert.equal(call.headers.authorization, 'Bearer access-old');
      assert.match(
        call.headers['content-type'],
        /^multipart\/form-data; boundary=----KepCupPluginSubmit[0-9a-f]+$/,
      );
      const bodyText = call.bodyBuffer.toString('latin1');
      assert.ok(bodyText.includes('name="file"; filename="pic.png"'));
      assert.ok(bodyText.includes('Content-Type: image/png'));
      assert.ok(call.bodyBuffer.includes(PNG_1X1));
      assert.ok(bodyText.trimEnd().endsWith('--'));
    } finally {
      ok.tmp.cleanup();
    }

    const svgPath = path.join(tmp.dir, 'pic.svg');
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const svgCase = setup(() => jsonResponse({}, 201));
    try {
      await seedCreds(svgCase.store);
      await assert.rejects(
        () => svgCase.api.uploadReadmeMedia(svgPath),
        (error) => error.code === 'PLUGIN_MEDIA_TYPE_NOT_ALLOWED' && /SVG/.test(error.message),
      );
      assert.equal(svgCase.mock.calls.length, 0);
    } finally {
      svgCase.tmp.cleanup();
    }

    const junkPath = path.join(tmp.dir, 'junk.bin');
    await writeFile(junkPath, Buffer.from('this is not an image at all'));
    const junkCase = setup(() => jsonResponse({}, 201));
    try {
      await seedCreds(junkCase.store);
      await assert.rejects(
        () => junkCase.api.uploadReadmeMedia(junkPath),
        (error) => error.code === 'PLUGIN_MEDIA_TYPE_NOT_ALLOWED',
      );
    } finally {
      junkCase.tmp.cleanup();
    }

    const bigPath = path.join(tmp.dir, 'big.png');
    await writeFile(bigPath, PNG_1X1);
    await truncate(bigPath, 10 * 1024 * 1024 + 1);
    const bigCase = setup(() => jsonResponse({}, 201));
    try {
      await seedCreds(bigCase.store);
      await assert.rejects(
        () => bigCase.api.uploadReadmeMedia(bigPath),
        (error) => error.code === 'PLUGIN_MEDIA_TOO_LARGE',
      );
    } finally {
      bigCase.tmp.cleanup();
    }

    const relative = setup(() => jsonResponse({}, 201));
    try {
      await assert.rejects(
        () => relative.api.uploadReadmeMedia('relative/pic.png'),
        (error) => error.code === 'INVALID_INPUT',
      );
    } finally {
      relative.tmp.cleanup();
    }
  } finally {
    tmp.cleanup();
  }
});

test('logout posts refreshToken and tolerates 204', async () => {
  const { tmp, mock, api } = setup(() => emptyResponse(204));
  try {
    await api.logout({ refreshToken: 'refresh-old' });
    assert.equal(mock.calls[0].url, `${BASE}/api/v1/auth/logout`);
    assert.deepEqual(mock.calls[0].json, { refreshToken: 'refresh-old' });
  } finally {
    tmp.cleanup();
  }
});

test('AbortSignal cancels in-flight requests with CANCELLED', async () => {
  const tmp = makeTempDir();
  const store = new CredentialStore({ dir: tmp.dir });
  try {
    await seedCreds(store);
    let fetchSignal = null;
    let fetchCalled = false;
    let markCalled;
    const called = new Promise((resolve) => {
      markCalled = resolve;
    });
    const hangingFetch = (url, init) => {
      fetchCalled = true;
      fetchSignal = init.signal;
      markCalled();
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    };
    const api = new ConnectApi({
      baseUrl: BASE,
      fetchImpl: hangingFetch,
      store,
      phone: PHONE,
      timeoutMs: 5000,
    });
    const controller = new AbortController();
    const promise = api.listMyPlugins({ signal: controller.signal });
    await called;
    assert.equal(fetchCalled, true);
    controller.abort();
    await assert.rejects(
      () => promise,
      (error) => error.code === 'CANCELLED' && /取消/.test(error.message),
    );
    assert.equal(fetchSignal.aborted, true);
  } finally {
    tmp.cleanup();
  }
});

test('putPackage cancellation aborts the upload request', async () => {
  const tmp = makeTempDir();
  const store = new CredentialStore({ dir: tmp.dir });
  try {
    const packagePath = path.join(tmp.dir, 'demo.kepcup');
    await writeFile(packagePath, Buffer.from('not-a-real-zip'));
    let uploadSignal = null;
    let markCalled;
    const called = new Promise((resolve) => {
      markCalled = resolve;
    });
    const hangingFetch = (url, init) => {
      uploadSignal = init.signal;
      markCalled();
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    };
    const api = new ConnectApi({
      baseUrl: BASE,
      fetchImpl: hangingFetch,
      store,
      phone: PHONE,
      uploadTimeoutMs: 5000,
    });
    const controller = new AbortController();
    const promise = api.putPackage(
      {
        uploadUrl: 'https://oss.example.test/put?sig=1',
        uploadHeaders: { 'Content-Type': 'application/zip' },
      },
      packagePath,
      { sizeBytes: 14 },
      { signal: controller.signal },
    );
    await called;
    controller.abort();
    await assert.rejects(
      () => promise,
      (error) => error.code === 'CANCELLED' && /取消/.test(error.message),
    );
    assert.equal(uploadSignal.aborted, true);
  } finally {
    tmp.cleanup();
  }
});

test('default base URL is https://connect.yihu.team', () => {
  assert.equal(DEFAULT_BASE_URL, 'https://connect.yihu.team');
});
