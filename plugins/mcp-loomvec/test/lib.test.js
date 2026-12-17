import assert from 'node:assert/strict';
import test from 'node:test';
import { LoomvecApi } from '../src/api.mjs';
import {
  ToolError,
  describeLoomvecError,
  jsonResult,
  maskApiKey,
  normalizeBaseUrl,
  normalizeUserApiPath,
  optionalIntArg,
  redactSecrets,
  requireIdArg,
  slimValue,
} from '../src/lib.mjs';

test('normalizeBaseUrl：去尾斜杠、容错 /api/v1 后缀、只接受 http(s)、拒绝内嵌凭据', () => {
  assert.equal(normalizeBaseUrl('https://kb.example.com'), 'https://kb.example.com');
  assert.equal(normalizeBaseUrl('https://kb.example.com/'), 'https://kb.example.com');
  assert.equal(normalizeBaseUrl('https://kb.example.com/api/v1'), 'https://kb.example.com');
  assert.equal(normalizeBaseUrl('https://kb.example.com/api/v1/'), 'https://kb.example.com');
  assert.equal(normalizeBaseUrl('https://kb.example.com/prefix/api/v1/spaces'), 'https://kb.example.com/prefix');
  assert.equal(normalizeBaseUrl('https://kb.example.com/prefix/'), 'https://kb.example.com/prefix');
  assert.equal(normalizeBaseUrl('http://localhost:38080'), 'http://localhost:38080');
  assert.equal(normalizeBaseUrl('  http://127.0.0.1:38080/  '), 'http://127.0.0.1:38080');

  assert.throws(() => normalizeBaseUrl(''), (error) => error instanceof ToolError && error.code === 'NOT_CONFIGURED');
  assert.throws(() => normalizeBaseUrl('ftp://kb.example.com'), (error) => error.code === 'BASE_URL_INVALID');
  assert.throws(() => normalizeBaseUrl('not a url'), (error) => error.code === 'BASE_URL_INVALID');
  assert.throws(
    () => normalizeBaseUrl('https://user:pass@kb.example.com'),
    (error) => error.code === 'BASE_URL_INVALID',
  );
});

test('maskApiKey / redactSecrets：不泄露完整 Key（含 URL 编码形态）', () => {
  assert.equal(maskApiKey('lv_abcdefghijklmnop'), 'lv_****mnop');
  assert.equal(maskApiKey('lv_ab'), 'lv_****');
  assert.equal(maskApiKey(''), '（未配置）');
  const key = 'lv_secret_ABC123/xyz';
  assert.ok(!maskApiKey(key).includes('secret'));
  const message = redactSecrets('bad key ' + key + ' encoded ' + encodeURIComponent(key), [key]);
  assert.ok(message.includes('[REDACTED]'));
  assert.ok(!message.includes('secret_ABC123'));
});

test('normalizeUserApiPath：只允许 /api/v1 用户态路径，屏蔽管理域与密钥相关路径', () => {
  assert.equal(normalizeUserApiPath('/api/v1/spaces'), '/api/v1/spaces');
  assert.equal(normalizeUserApiPath('api/v1/assets/abc'), '/api/v1/assets/abc');
  assert.equal(normalizeUserApiPath('https://kb.example.com/api/v1/spaces'), '/api/v1/spaces');
  assert.equal(normalizeUserApiPath('/api/v1/agent/sessions/s1/messages', 'GET'), '/api/v1/agent/sessions/s1/messages');

  const denied = [
    '/api/v1/admin',
    '/api/v1/admin/tenants',
    '/API/V1/Admin/users',
    '/api/v1/ops/groups',
    '/api/v1/api-keys',
    '/api/v1/api-keys/abc',
    '/api/v1/auth/login',
    '/api/v1/oauth/token',
    '/api/v2/spaces',
    '/api/v4/file_parse',
    '/healthz',
    '/api/v1',
    '/api/v1/../admin/x',
    '/api/v1/%2e%2e/admin/x',
    '/api/v1//spaces',
    '/api/v1/spaces?limit=1',
    '/api/v1/spaces#frag',
    '/api/v1/spaces /x',
    '/api/v1/back\\slash',
    // B1：单点段、编码点段、多次编码、编码斜杠、分号矩阵参数、大小写、尾随斜杠与空段变体。
    '/api/v1/./admin/x',
    '/api/v1/./admin/tenants',
    '/api/v1/%2e/admin/x',
    '/api/v1/%2E/admin/x',
    '/api/v1/./api-keys',
    '/api/v1/%2e/api-keys',
    '/api/v1/%2E/api-keys',
    '/api/v1/%252e/api-keys',
    '/api/v1/%25252e/api-keys',
    '/api/v1/./ops/x',
    '/api/v1/foo/../admin/tenants',
    '/api/v1/foo/%252e%252e/admin/tenants',
    '/api/v1/foo/./api-keys',
    '/api/v1/admin/',
    '/api/v1/api-keys/',
    '/api/v1//api-keys',
    '/api/v1/admin//tenants',
    '/api/v1/API-KEYS',
    '/api/v1/Api-Keys/x',
    '/api/v1/./API-KEYS',
    '/api/v1/api-keys;x',
    '/api/v1/api-keys;a=b/',
    '/api/v1/admin;foo=1/tenants',
    '/api/v1%2fapi-keys',
    '/api/v1/%2e%2fapi-keys',
    '/api/v1/%252fapi-keys',
    '/api/v1/spaces%5c..%5capi-keys',
    '/api/v1/%61pi-keys',
    '/api/v1/%2e%2e/admin',
    'https://kb.example.com/api/v1/./api-keys',
    '  /api/v1/api-keys  ',
    '/api/v1/.',
    '/api/v1/spaces/.',
    // S6：全角 / 表意句点（含百分号编码形态）。
    '/api/v1/．/api-keys',
    '/api/v1/。/api-keys',
    '/api/v1/｡/api-keys',
    '/api/v1/．．/api-keys',
    '/api/v1/．/admin/x',
    '/api/v1/%EF%BC%8E/api-keys',
    '/api/v1/%E3%80%82/api-keys',
    '/api/v1/%EF%BD%A1/api-keys',
    '/api/v1/%EF%BC%8E%EF%BC%8E/api-keys',
  ];
  for (const path of denied) {
    assert.throws(
      () => normalizeUserApiPath(path, 'GET'),
      (error) => error instanceof ToolError && (error.code === 'PATH_NOT_ALLOWED' || error.code === 'INVALID_ARGS'),
      path,
    );
  }
  assert.throws(
    () => normalizeUserApiPath('/api/v1/agent/sessions/s1/messages', 'POST'),
    (error) => error.code === 'PATH_NOT_ALLOWED',
  );
  assert.throws(
    () => normalizeUserApiPath('/api/v1/./agent/sessions/s1/messages', 'POST'),
    (error) => error.code === 'PATH_NOT_ALLOWED',
  );
  // S4：SSE 守卫覆盖尾斜杠与百分号编码段；multipart 会话附件接口显式拒绝。
  for (const ssePath of [
    '/api/v1/agent/sessions/s1/messages/',
    '/api/v1/agent/sessions/s1/%6dessages',
    '/api/v1/agent/sessions/s1/%256dessages',
    '/api/v1/agent/sessions/s1/Messages/',
  ]) {
    assert.throws(
      () => normalizeUserApiPath(ssePath, 'POST'),
      (error) => error instanceof ToolError && error.code === 'PATH_NOT_ALLOWED' && error.message.includes('SSE'),
      ssePath,
    );
  }
  for (const attachmentPath of [
    '/api/v1/agent/sessions/s1/attachments',
    '/api/v1/agent/sessions/s1/attachments/',
    '/api/v1/agent/sessions/s1/%61ttachments',
    '/api/v1/agent/sessions/s1/Attachments',
  ]) {
    assert.throws(
      () => normalizeUserApiPath(attachmentPath, 'POST'),
      (error) => error instanceof ToolError && error.code === 'PATH_NOT_ALLOWED' && error.message.includes('multipart'),
      attachmentPath,
    );
  }
  // GET messages 列表仍然允许（只有 POST 是 SSE）。
  assert.equal(
    normalizeUserApiPath('/api/v1/agent/sessions/s1/messages/', 'GET'),
    '/api/v1/agent/sessions/s1/messages/',
  );
  // 合法路径原样返回（URL 归一化后的形态）；尾部斜杠不强改。
  assert.equal(normalizeUserApiPath('/api/v1/spaces/sp-1'), '/api/v1/spaces/sp-1');
  assert.equal(normalizeUserApiPath('/api/v1/spaces/'), '/api/v1/spaces/');
  assert.equal(normalizeUserApiPath('/api/v1/assets/a%2Db'), '/api/v1/assets/a%2Db');
  assert.equal(normalizeUserApiPath('/api/v1/assets/%E4%B8%AD'), '/api/v1/assets/%E4%B8%AD');
  assert.throws(() => normalizeUserApiPath('/api/v1/assets/a%20b'), (error) => error.code === 'PATH_NOT_ALLOWED');
  assert.throws(() => normalizeUserApiPath(''), (error) => error.code === 'INVALID_ARGS');
  assert.throws(() => normalizeUserApiPath(123), (error) => error.code === 'INVALID_ARGS');
});

test('describeLoomvecError：401 / 403 / 422 / 429 / 502 映射到可执行指引', () => {
  const unauth = describeLoomvecError(401, { code: 'unauthenticated', message: 'API Key 无效或已过期' });
  assert.equal(unauth.code, 'LOOMVEC_UNAUTHORIZED');
  assert.ok(unauth.message.includes('401'));
  assert.ok(unauth.message.includes('用户中心'));

  const forbidden = describeLoomvecError(403, {
    code: 'permission_denied',
    message: '缺少所需权限',
    details: { required_scope: 'write' },
  });
  assert.equal(forbidden.code, 'LOOMVEC_FORBIDDEN');
  assert.ok(forbidden.message.includes('required_scope=write'));
  assert.ok(forbidden.message.includes('读取') && forbidden.message.includes('写入'));

  const validation = describeLoomvecError(422, {
    code: 'validation_error',
    message: '请求参数不合法',
    details: { errors: [{ loc: ['body', 'name'], msg: 'field required' }] },
  });
  assert.equal(validation.code, 'LOOMVEC_VALIDATION');
  assert.ok(validation.message.includes('body.name: field required'));

  const limited = describeLoomvecError(429, { code: 'rate_limited', message: '请求过于频繁' });
  assert.equal(limited.code, 'LOOMVEC_RATE_LIMITED');
  assert.ok(limited.message.includes('限流'));
  assert.ok(limited.message.includes('不要连续重试'));
  assert.ok(limited.message.includes('Retry-After'));

  const upstream = describeLoomvecError(502, { code: 'upstream_unavailable', message: '依赖服务不可用' });
  assert.equal(upstream.code, 'LOOMVEC_UPSTREAM');

  const server = describeLoomvecError(500, { code: 'internal_error', message: '服务内部错误' });
  assert.equal(server.code, 'LOOMVEC_SERVER');

  const unknown = describeLoomvecError(418, null, '<html>teapot</html>');
  assert.equal(unknown.code, 'LOOMVEC_HTTP_ERROR');
  assert.ok(unknown.message.includes('418'));
});

test('slimValue / jsonResult：长字符串与长数组截断并给出 _truncated 说明', () => {
  const longText = 'x'.repeat(100);
  const slim = slimValue({ a: longText, list: Array.from({ length: 10 }, (_, i) => i) }, { maxString: 10, maxItems: 3 });
  assert.equal(slim.truncated, true);
  assert.ok(slim.value.a.startsWith('xxxxxxxxxx…'));
  assert.equal(slim.value.list.length, 3);
  assert.ok(slim.paths.includes('a'));

  const json = JSON.parse(jsonResult({ ok: true, text: longText, items: [1, 2, 3, 4] }, { maxString: 10, maxItems: 2 }));
  assert.equal(json.ok, true);
  assert.equal(json.items.length, 2);
  assert.ok(json._truncated);
  assert.ok(json._truncated.note.includes('截断'));

  const small = JSON.parse(jsonResult({ ok: true, text: 'short' }, { maxString: 100 }));
  assert.equal(small._truncated, undefined);
});

test('参数读取：ID 拒绝路径字符、整数范围校验', () => {
  assert.equal(requireIdArg({ id: '3f0c9a4e-1b2c-4d5e-8f90-1234567890ab' }, 'id', 'ID'), '3f0c9a4e-1b2c-4d5e-8f90-1234567890ab');
  assert.equal(requireIdArg({ id: 'sp-1' }, 'id', 'ID'), 'sp-1');
  for (const bad of ['../x', 'a/b', 'a b', '', '.hidden', '..']) {
    assert.throws(() => requireIdArg({ id: bad }, 'id', 'ID'), (error) => error.code === 'INVALID_ARGS', bad);
  }
  assert.equal(optionalIntArg({ limit: 5 }, 'limit', '数量', { min: 1, max: 10 }), 5);
  assert.equal(optionalIntArg({}, 'limit', '数量', { min: 1, max: 10, fallback: 20 }), 20);
  assert.throws(() => optionalIntArg({ limit: 0 }, 'limit', '数量', { min: 1, max: 10 }), (error) => error.code === 'INVALID_ARGS');
  assert.throws(() => optionalIntArg({ limit: 1.5 }, 'limit', '数量', { min: 1, max: 10 }), (error) => error.code === 'INVALID_ARGS');
});


test('LoomvecApi：请求前复核归一化路径；预签名直传只允许同源 / 同主机名或白名单域名', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, redirect: init.redirect });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const api = new LoomvecApi({
    baseUrl: 'http://kb.example.com:38080',
    apiKey: 'lv_test_key_12345678',
    fetchImpl: fakeFetch,
  });

  // 直接调用 request 也无法绕过：/api/v1/./api-keys、%2e、编码点段都被拒绝且不发请求。
  for (const badPath of ['/api/v1/./api-keys', '/api/v1/%2e/api-keys', '/api/v1/%252e/api-keys', '/api/v1/admin']) {
    await assert.rejects(
      () => api.request('GET', badPath),
      (error) => error instanceof ToolError && error.code === 'PATH_NOT_ALLOWED',
      badPath,
    );
  }
  assert.equal(calls.length, 0);

  await api.request('GET', '/api/v1/spaces');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://kb.example.com:38080/api/v1/spaces');
  // M2：fetch 显式带 redirect: 'manual'（不跟随重定向）。
  assert.equal(calls[0].redirect, 'manual');

  // 预签名直传：同源、同主机名（本地对象存储不同端口）允许；外部域名默认拒绝。
  const okOptions = { headers: { 'content-type': 'application/pdf' }, body: new Uint8Array([1, 2, 3]) };
  await api.putPresigned('http://kb.example.com:38080/upload/x', okOptions);
  await api.putPresigned('http://kb.example.com:39000/upload/x', okOptions);
  assert.equal(calls.length, 3);

  const before = calls.length;
  await assert.rejects(
    () => api.putPresigned('https://evil.example.org/upload/x', okOptions),
    (error) => error instanceof ToolError && error.code === 'LOOMVEC_UPLOAD_FAILED' && error.message.includes('未授权的域名'),
  );
  await assert.rejects(
    () => api.putPresigned('https://user:pass@kb.example.com:38080/upload/x', okOptions),
    (error) => error instanceof ToolError && error.code === 'LOOMVEC_UPLOAD_FAILED',
  );
  assert.equal(calls.length, before);

  // 同主机名但协议不同（http ↔ https 降级 / 升级）不再按主机名放行（S5）。
  await assert.rejects(
    () => api.putPresigned('https://kb.example.com:39000/upload/x', okOptions),
    (error) => error instanceof ToolError && error.code === 'LOOMVEC_UPLOAD_FAILED' && error.message.includes('未授权的域名'),
  );
  assert.equal(calls.length, before);

  // 连接条目配置上传域名白名单后：带 scheme 只按精确 origin，无 scheme 只按 host:port（S5）。
  const allowlisted = new LoomvecApi({
    baseUrl: 'http://kb.example.com:38080',
    apiKey: 'lv_test_key_12345678',
    fetchImpl: fakeFetch,
    allowedUploadOrigins: 'https://s3.example.org, rustfs.example.net:9000',
  });
  const beforeAllow = calls.length;
  await allowlisted.putPresigned('https://s3.example.org/bucket/x', okOptions);
  await allowlisted.putPresigned('http://rustfs.example.net:9000/bucket/x', okOptions);
  // 无 scheme 条目按 host:port 精确匹配，不限协议（S10：建议带协议，见字段说明）。
  await allowlisted.putPresigned('https://rustfs.example.net:9000/bucket/x', okOptions);
  assert.equal(calls.length, beforeAllow + 3);
  for (const deniedUrl of [
    'http://s3.example.org/bucket/x', // 协议降级
    'https://s3.example.org:8443/bucket/x', // 端口不同
    'https://sub.s3.example.org/bucket/x', // 子域名不放宽
    'http://rustfs.example.net/bucket/x', // 缺端口
    'https://rustfs.example.net:9443/bucket/x', // 端口不同
  ]) {
    await assert.rejects(
      () => allowlisted.putPresigned(deniedUrl, okOptions),
      (error) => error instanceof ToolError && error.code === 'LOOMVEC_UPLOAD_FAILED' && error.message.includes('未授权的域名'),
      deniedUrl,
    );
  }
  assert.equal(calls.length, beforeAllow + 3);

  // M2：服务端返回 3xx 时直接拒绝，不跟随重定向（request 与 putPresigned 都走 #send）。
  const redirectCalls = [];
  const redirectFetch = async (url, init) => {
    redirectCalls.push({ url: String(url), redirect: init.redirect });
    return new Response(null, { status: 307, headers: { location: 'https://evil.example.org/steal' } });
  };
  const redirectApi = new LoomvecApi({
    baseUrl: 'http://kb.example.com:38080',
    apiKey: 'lv_test_key_12345678',
    fetchImpl: redirectFetch,
  });
  await assert.rejects(
    () => redirectApi.request('GET', '/api/v1/spaces'),
    (error) => error instanceof ToolError && error.code === 'LOOMVEC_REDIRECT' && error.message.includes('307'),
  );
  await assert.rejects(
    () => redirectApi.putPresigned('http://kb.example.com:38080/upload/x', okOptions),
    (error) => error instanceof ToolError && error.code === 'LOOMVEC_REDIRECT',
  );
  assert.equal(redirectCalls.length, 2);
  assert.ok(redirectCalls.every((item) => item.redirect === 'manual'));
});
