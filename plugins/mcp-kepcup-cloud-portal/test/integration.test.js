import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ENDPOINTS } from '../src/generated/catalog.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const repoRoot = path.resolve(pluginDir, '..', '..');

// 每次运行用唯一临时目录构建 server.mjs（--no-zip，测试不依赖系统 zip），结束后清理。
const buildDir = await mkdtemp(path.join(tmpdir(), 'kepcup-cloud-portal-test-'));
const serverPath = path.join(buildDir, 'server.mjs');
after(() => rm(buildDir, { recursive: true, force: true }));
execFileSync(
  process.execPath,
  [path.join(pluginDir, 'build.mjs'), '--no-zip', '--build-dir', buildDir],
  { stdio: 'ignore' },
);

const requireFromCore = createRequire(path.join(repoRoot, 'packages', 'core', 'package.json'));
const { Client } = await import(
  pathToFileURL(requireFromCore.resolve('@modelcontextprotocol/sdk/client/index.js')).href
);
const { StdioClientTransport } = await import(
  pathToFileURL(requireFromCore.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href
);
const { classifyRiskDetailed } = await import(
  pathToFileURL(path.join(repoRoot, 'packages', 'shared', 'dist', 'policy', 'risk.js')).href
);

const GOOD_KEY = 'kcp_portal_ef567890_' + 'A'.repeat(43);
const SECOND_KEY = 'kcp_portal_ef567891_' + 'B'.repeat(43);
const REVOKED_KEY = 'kcp_portal_ef567892_' + 'C'.repeat(43);
const ECHO_KEY = 'kcp_portal_ef567893_' + 'E'.repeat(43);
const PROBE_DENIED_KEY = 'kcp_portal_ef567894_' + 'F'.repeat(43);
const INVALID_KEY = 'kcp_portal_ef567895_' + 'G'.repeat(43);
const LIMITED_KEY = 'kcp_portal_ef567896_' + 'H'.repeat(43);
const OPS_KEY = 'kcp_ops_ab12cd34_' + 'D'.repeat(43);

const state = {
  requests: [],
  rateLimitMode: 'none',
  rateLimitHits: 0,
};

function sendJson(response, status, payload, extraHeaders = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
  response.end(JSON.stringify(payload));
}

const server = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = request.method ?? '';
    const headers = {};
    for (const [key, value] of Object.entries(request.headers)) {
      headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value ?? '');
    }
    let body;
    try {
      body = rawBody === '' ? undefined : JSON.parse(rawBody);
    } catch {
      body = undefined;
    }
    state.requests.push({
      method,
      pathname,
      search: url.search,
      headers,
      body,
      rawBody,
    });

    const auth = headers.authorization ?? '';
    const apiKey = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (apiKey === '') {
      return sendJson(response, 401, {
        code: 'API_KEY_INVALID',
        message: 'missing api key',
        requestId: 'req_noauth',
        retryable: false,
      });
    }
    if (apiKey === REVOKED_KEY) {
      return sendJson(response, 401, {
        code: 'API_KEY_REVOKED',
        message: 'key revoked',
        requestId: 'req_revoked',
        retryable: false,
      });
    }
    if (apiKey === OPS_KEY) {
      return sendJson(response, 403, {
        code: 'API_KEY_SCOPE_MISMATCH',
        message: 'scope mismatch',
        requestId: 'req_scope',
        retryable: false,
      });
    }
    if (apiKey === ECHO_KEY) {
      return sendJson(response, 400, {
        code: 'VALIDATION_ERROR',
        message: `bad request for ${apiKey} / ${encodeURIComponent(apiKey)}`,
        requestId: 'req_echo',
        retryable: false,
        details: { received: apiKey },
      });
    }
    const knownKeys = new Set([GOOD_KEY, SECOND_KEY, PROBE_DENIED_KEY, LIMITED_KEY]);
    if (!knownKeys.has(apiKey)) {
      return sendJson(response, 401, {
        code: 'API_KEY_INVALID',
        message: 'invalid api key',
        requestId: 'req_invalid',
        retryable: false,
      });
    }

    if (method === 'GET' && pathname === '/api/portal/orgs') {
      if (state.rateLimitMode === 'twice' && state.rateLimitHits < 2) {
        state.rateLimitHits += 1;
        return sendJson(
          response,
          429,
          { code: 'RATE_LIMITED', message: 'slow down', requestId: 'req_429', retryable: true },
          { 'retry-after': '0' },
        );
      }
      if (state.rateLimitMode === 'always') {
        return sendJson(
          response,
          429,
          { code: 'RATE_LIMITED', message: 'slow down', requestId: 'req_429', retryable: true },
          { 'retry-after': '0' },
        );
      }
      if (state.rateLimitMode === 'long') {
        return sendJson(
          response,
          429,
          { code: 'RATE_LIMITED', message: 'slow down', requestId: 'req_429', retryable: true },
          { 'retry-after': '120' },
        );
      }
      if (apiKey === LIMITED_KEY) {
        return sendJson(response, 403, {
          code: 'API_KEY_ENDPOINT_NOT_ALLOWED',
          message: 'endpoint not in key whitelist',
          requestId: 'req_not_allowed',
          retryable: false,
        });
      }
      if (apiKey === PROBE_DENIED_KEY) {
        return sendJson(response, 403, {
          code: 'API_KEY_ENDPOINT_NOT_ALLOWED',
          message: 'endpoint not in key whitelist',
          requestId: 'req_probe_not_allowed',
          retryable: false,
        });
      }
      return sendJson(response, 200, [{ id: 'org_1', name: '组织一' }]);
    }

    const auditMatch = /^\/api\/portal\/orgs\/([^/]+)\/audit$/.exec(pathname);
    if (method === 'GET' && auditMatch) {
      return sendJson(response, 200, {
        items: [],
        echo_query: url.search,
      });
    }

    const orgMatch = /^\/api\/portal\/orgs\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && orgMatch) {
      const orgId = decodeURIComponent(orgMatch[1]);
      if (orgId === 'missing') {
        return sendJson(response, 404, {
          code: 'ORG_NOT_FOUND',
          message: 'org not found',
          requestId: 'req_404',
          retryable: false,
        });
      }
      if (orgId === 'forbidden') {
        return sendJson(response, 403, {
          code: 'FORBIDDEN',
          message: 'insufficient role',
          requestId: 'req_forbidden',
          retryable: false,
        });
      }
      if (orgId === 'boom') {
        return sendJson(response, 500, {
          code: 'INTERNAL_ERROR',
          message: 'boom',
          requestId: 'req_500',
          retryable: true,
        });
      }
      if (orgId === 'redirect') {
        response.writeHead(302, { location: 'https://evil.example/steal' });
        response.end();
        return;
      }
      if (orgId === 'echo') {
        return sendJson(response, 200, { echo: apiKey });
      }
      return sendJson(response, 200, { id: orgId, name: '组织' });
    }

    if (method === 'POST' && pathname === '/api/portal/orgs/org_1/invitations') {
      if (!headers['idempotency-key']) {
        return sendJson(response, 400, {
          code: 'IDEMPOTENCY_KEY_REQUIRED',
          message: 'idempotency key required',
          requestId: 'req_idem',
          retryable: false,
        });
      }
      if (headers['idempotency-key'] === 'replay-key') {
        return sendJson(response, 200, { id: 'inv_replayed', replayed: true });
      }
      return sendJson(response, 201, { id: 'inv_1', replayed: false, echoed: body });
    }

    return sendJson(response, 404, {
      code: 'ROUTE_NOT_FOUND',
      message: `no route ${method} ${pathname}`,
      requestId: 'req_noroute',
      retryable: false,
    });
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;
after(() => new Promise((resolve) => server.close(resolve)));

function makeEnv(overrides = {}) {
  const values = {
    KEPCUP_CLOUD_PORTAL_NOTE: '测试账号',
    KEPCUP_CLOUD_PORTAL_BASE_URL: `${baseUrl}/api/portal/`,
    KEPCUP_CLOUD_PORTAL_API_KEY: GOOD_KEY,
    ...overrides,
  };
  const merged = { ...process.env };
  for (const key of Object.keys(merged)) {
    if (key.startsWith('KEPCUP_CLOUD_PORTAL_')) delete merged[key];
  }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete merged[key];
    else merged[key] = String(value);
  }
  return merged;
}

async function connect(overrides = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: makeEnv(overrides),
  });
  const client = new Client({ name: 'kepcup-cloud-portal-test', version: '0.0.1' });
  await client.connect(transport);
  return client;
}

async function withClient(overrides, fn) {
  const client = await connect(overrides);
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}

function firstText(result) {
  const item = Array.isArray(result.content)
    ? result.content.find((entry) => entry.type === 'text')
    : undefined;
  return typeof item?.text === 'string' ? item.text : '';
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = firstText(result);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { isError: result.isError === true, text, json };
}

function resetRequests() {
  state.requests.length = 0;
  state.rateLimitMode = 'none';
  state.rateLimitHits = 0;
}

function lastRequest() {
  return state.requests[state.requests.length - 1];
}

test('tools/list：6 个工具齐全、风险分级正确、工具描述带「当前账号」前缀', async () => {
  await withClient({}, async (client) => {
    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      [
        'get_account_context',
        'test_connection',
        'search_endpoints',
        'get_endpoint',
        'read_endpoint',
        'call_endpoint',
      ],
    );
    const risks = Object.fromEntries(
      listed.tools.map((tool) => [
        tool.name,
        classifyRiskDetailed({ name: tool.name, annotations: tool.annotations }).risk,
      ]),
    );
    assert.equal(risks.get_account_context, 'read');
    assert.equal(risks.test_connection, 'read');
    assert.equal(risks.search_endpoints, 'read');
    assert.equal(risks.get_endpoint, 'read');
    assert.equal(risks.read_endpoint, 'read');
    assert.equal(risks.call_endpoint, 'destructive');
    for (const tool of listed.tools) {
      assert.ok(
        tool.description.startsWith('当前账号：测试账号。'),
        `${tool.name} 缺少账号前缀：${tool.description.slice(0, 40)}`,
      );
      assert.equal(tool.inputSchema.type, 'object');
    }
  });
});

test('get_account_context：账号信息、脱敏 Key、服务地址归一化与目录统计', async () => {
  await withClient({}, async (client) => {
    const { isError, text, json } = await call(client, 'get_account_context');
    assert.equal(isError, false);
    assert.equal(json.account_name, '测试账号');
    assert.equal(json.scope, 'portal');
    assert.equal(json.scope_label, '用户门户');
    assert.equal(json.base_url, baseUrl);
    assert.equal(json.base_url_source, 'custom');
    assert.equal(json.api_key.configured, true);
    assert.equal(json.api_key.masked, 'kcp_portal_ef567890_***');
    assert.equal(json.api_key.format, 'expected_scope');
    assert.equal(json.catalog.endpoints, ENDPOINTS.length);
    assert.equal(json.catalog.groups, 6);
    assert.ok(json.key_management.includes('portal 顶部导航'));
    assert.ok(!text.includes(GOOD_KEY));
  });

  await withClient({ KEPCUP_CLOUD_PORTAL_BASE_URL: undefined }, async (client) => {
    const { json } = await call(client, 'get_account_context');
    assert.equal(json.base_url, 'https://portal.inkcop.com');
    assert.equal(json.base_url_source, 'default');
  });
});

test('search_endpoints：概览、关键词、大类 / 写标记 / limit 筛选', async () => {
  await withClient({}, async (client) => {
    const overview = await call(client, 'search_endpoints', {});
    assert.equal(overview.isError, false);
    assert.equal(overview.json.total_endpoints, ENDPOINTS.length);
    assert.equal(overview.json.groups.length, 6);
    assert.ok(overview.json.groups.some((group) => group.id === 'org'));

    const filtered = await call(client, 'search_endpoints', { query: '组织' });
    assert.ok(filtered.json.endpoints.length > 0);
    assert.ok(filtered.json.endpoints.some((ep) => ep.id === 'GET /api/portal/orgs'));

    const writes = await call(client, 'search_endpoints', { group: 'org', write: true, limit: 3 });
    assert.ok(writes.json.endpoints.length <= 3);
    assert.ok(writes.json.endpoints.every((ep) => ep.write === true));

    const none = await call(client, 'search_endpoints', { query: 'zzz-no-such-endpoint' });
    assert.equal(none.json.total, 0);
    assert.ok(none.json.note.includes('没有匹配的端点'));

    const badMethod = await call(client, 'search_endpoints', { method: 'HEAD' });
    assert.equal(badMethod.isError, true);
    assert.ok(badMethod.text.includes('method 只能是'));
  });
});

test('get_endpoint：参数 / 请求体，大小写与 :param 容错，未知端点可读报错', async () => {
  await withClient({}, async (client) => {
    const detail = await call(client, 'get_endpoint', { endpoint_id: 'get /api/portal/orgs/:orgId' });
    assert.equal(detail.isError, false);
    assert.equal(detail.json.id, 'GET /api/portal/orgs/{orgId}');
    assert.equal(detail.json.call_tool, 'read_endpoint');
    assert.equal(detail.json.write, false);
    assert.deepEqual(detail.json.path_params.map((param) => param.name), ['orgId']);

    const audit = await call(client, 'get_endpoint', {
      endpoint_id: 'GET /api/portal/orgs/{orgId}/audit',
    });
    assert.ok(audit.json.query_params.some((param) => param.name === 'actorRole'));
    assert.ok(audit.json.query_params.some((param) => param.name === 'cursor'));

    const writeDetail = await call(client, 'get_endpoint', {
      endpoint_id: 'POST /api/portal/orgs/{orgId}/invitations',
    });
    assert.equal(writeDetail.json.call_tool, 'call_endpoint');
    assert.equal(writeDetail.json.write, true);
    assert.equal(writeDetail.json.body.required, true);
    assert.equal(writeDetail.json.body.schema, 'InviteRequest');
    assert.deepEqual(writeDetail.json.body.required_fields.sort(), ['email', 'role']);
    assert.ok(
      writeDetail.json.body.definitions.InviteRequest.properties.some((prop) => prop.name === 'role'),
    );
    assert.ok(writeDetail.json.notes.some((note) => note.includes('Idempotency-Key')));

    const notFound = await call(client, 'get_endpoint', { endpoint_id: 'GET /api/portal/nope' });
    assert.equal(notFound.isError, true);
    assert.ok(notFound.text.includes('未找到端点'));

    const management = await call(client, 'get_endpoint', { endpoint_id: 'GET /api/portal/api-keys' });
    assert.equal(management.isError, true);
    assert.ok(management.text.includes('未找到端点'));
  });
});

test('read_endpoint：GET 调用带 Bearer Key、无 Cookie / CSRF / Idempotency-Key，成功响应脱敏', async () => {
  await withClient({}, async (client) => {
    resetRequests();
    const list = await call(client, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(list.isError, false);
    assert.equal(list.json.status, 200);
    assert.equal(list.json.endpoint_id, 'GET /api/portal/orgs');
    assert.equal(list.json.data[0].id, 'org_1');
    const req = lastRequest();
    assert.equal(req.method, 'GET');
    assert.equal(req.pathname, '/api/portal/orgs');
    assert.equal(req.search, '');
    assert.equal(req.headers.authorization, `Bearer ${GOOD_KEY}`);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers['x-csrf-token'], undefined);
    assert.equal(req.headers['idempotency-key'], undefined);
    assert.equal(req.body, undefined);

    const audit = await call(client, 'read_endpoint', {
      endpoint_id: 'GET /api/portal/orgs/{orgId}/audit',
      path_params: { orgId: 'org_1' },
      query: { action: 'member.invited', limit: 20 },
    });
    assert.equal(audit.isError, false);
    assert.equal(audit.json.data.echo_query, '?action=member.invited&limit=20');
    assert.equal(lastRequest().pathname, '/api/portal/orgs/org_1/audit');

    const detail = await call(client, 'read_endpoint', {
      endpoint_id: 'GET /api/portal/orgs/{orgId}',
      path_params: { orgId: 'org_1' },
    });
    assert.equal(detail.isError, false);
    assert.equal(detail.json.data.id, 'org_1');
    assert.equal(lastRequest().pathname, '/api/portal/orgs/org_1');

    const echo = await call(client, 'read_endpoint', {
      endpoint_id: 'GET /api/portal/orgs/{orgId}',
      path_params: { orgId: 'echo' },
    });
    assert.equal(echo.isError, false);
    assert.ok(echo.text.includes('[REDACTED]'));
    assert.ok(!echo.text.includes(GOOD_KEY));
  });
});

test('参数校验：缺路径参数 / 未知查询参数 / 方法不匹配都在发请求前报错', async () => {
  await withClient({}, async (client) => {
    resetRequests();
    const missing = await call(client, 'read_endpoint', {
      endpoint_id: 'GET /api/portal/orgs/{orgId}',
    });
    assert.equal(missing.isError, true);
    assert.ok(missing.text.includes('缺少必填路径参数「orgId」'));

    const unknownParam = await call(client, 'read_endpoint', {
      endpoint_id: 'GET /api/portal/orgs/{orgId}',
      path_params: { orgId: 'org_1', extra: 'x' },
    });
    assert.equal(unknownParam.isError, true);
    assert.ok(unknownParam.text.includes('不接受路径参数「extra」'));

    const unknownQuery = await call(client, 'read_endpoint', {
      endpoint_id: 'GET /api/portal/orgs/{orgId}/audit',
      path_params: { orgId: 'org_1' },
      query: { nope: '1' },
    });
    assert.equal(unknownQuery.isError, true);
    assert.ok(unknownQuery.text.includes('不支持查询参数「nope」'));
    assert.ok(unknownQuery.text.includes('actorRole'));

    const wrongRead = await call(client, 'read_endpoint', {
      endpoint_id: 'POST /api/portal/orgs/{orgId}/invitations',
    });
    assert.equal(wrongRead.isError, true);
    assert.ok(wrongRead.text.includes('写操作'));
    assert.ok(wrongRead.text.includes('call_endpoint'));

    const wrongWrite = await call(client, 'call_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(wrongWrite.isError, true);
    assert.ok(wrongWrite.text.includes('只读端点'));
    assert.ok(wrongWrite.text.includes('read_endpoint'));

    assert.equal(state.requests.length, 0);
  });
});

test('call_endpoint：写操作自动带唯一 Idempotency-Key，请求体校验与 idempotency_key 覆盖', async () => {
  await withClient({}, async (client) => {
    resetRequests();
    const first = await call(client, 'call_endpoint', {
      endpoint_id: 'POST /api/portal/orgs/{orgId}/invitations',
      path_params: { orgId: 'org_1' },
      body: { email: 'ops@example.com', role: 'viewer' },
    });
    assert.equal(first.isError, false);
    assert.equal(first.json.status, 201);
    assert.ok(first.json.idempotency_key.startsWith('kepcup-plugin-portal-'));
    assert.equal(first.json.data.id, 'inv_1');
    const req1 = lastRequest();
    assert.equal(req1.method, 'POST');
    assert.equal(req1.pathname, '/api/portal/orgs/org_1/invitations');
    assert.equal(req1.headers['idempotency-key'], first.json.idempotency_key);
    assert.equal(req1.headers['content-type'], 'application/json');
    assert.equal(req1.headers.authorization, `Bearer ${GOOD_KEY}`);
    assert.equal(req1.headers.cookie, undefined);
    assert.deepEqual(req1.body, { email: 'ops@example.com', role: 'viewer' });

    const second = await call(client, 'call_endpoint', {
      endpoint_id: 'POST /api/portal/orgs/{orgId}/invitations',
      path_params: { orgId: 'org_1' },
      body: { email: 'ops@example.com', role: 'admin' },
    });
    assert.equal(second.isError, false);
    assert.notEqual(second.json.idempotency_key, first.json.idempotency_key);
    assert.notEqual(lastRequest().headers['idempotency-key'], req1.headers['idempotency-key']);

    const custom = await call(client, 'call_endpoint', {
      endpoint_id: 'POST /api/portal/orgs/{orgId}/invitations',
      path_params: { orgId: 'org_1' },
      body: { email: 'ops@example.com', role: 'viewer' },
      idempotency_key: 'replay-key',
    });
    assert.equal(custom.isError, false);
    assert.equal(custom.json.idempotency_key, 'replay-key');
    assert.equal(custom.json.data.replayed, true);
    assert.equal(lastRequest().headers['idempotency-key'], 'replay-key');

    const beforeErrors = state.requests.length;
    const noBody = await call(client, 'call_endpoint', {
      endpoint_id: 'POST /api/portal/orgs/{orgId}/invitations',
      path_params: { orgId: 'org_1' },
    });
    assert.equal(noBody.isError, true);
    assert.ok(noBody.text.includes('需要请求体'));
    assert.ok(noBody.text.includes('email'));

    const missingField = await call(client, 'call_endpoint', {
      endpoint_id: 'POST /api/portal/orgs/{orgId}/invitations',
      path_params: { orgId: 'org_1' },
      body: { email: 'ops@example.com' },
    });
    assert.equal(missingField.isError, true);
    assert.ok(missingField.text.includes('缺少必填字段：role'));

    const unknownField = await call(client, 'call_endpoint', {
      endpoint_id: 'POST /api/portal/orgs/{orgId}/invitations',
      path_params: { orgId: 'org_1' },
      body: { email: 'ops@example.com', role: 'viewer', nope: 1 },
    });
    assert.equal(unknownField.isError, true);
    assert.ok(unknownField.text.includes('未定义字段'));

    const badType = await call(client, 'call_endpoint', {
      endpoint_id: 'POST /api/portal/orgs/{orgId}/invitations',
      path_params: { orgId: 'org_1' },
      body: { email: 123, role: 'viewer' },
    });
    assert.equal(badType.isError, true);
    assert.ok(badType.text.includes('必须是字符串'));

    const badEnum = await call(client, 'call_endpoint', {
      endpoint_id: 'POST /api/portal/orgs/{orgId}/invitations',
      path_params: { orgId: 'org_1' },
      body: { email: 'ops@example.com', role: 'owner' },
    });
    assert.equal(badEnum.isError, true);
    assert.ok(badEnum.text.includes('只能是'));

    const tooLongKey = await call(client, 'call_endpoint', {
      endpoint_id: 'POST /api/portal/orgs/{orgId}/invitations',
      path_params: { orgId: 'org_1' },
      body: { email: 'ops@example.com', role: 'viewer' },
      idempotency_key: 'k'.repeat(201),
    });
    assert.equal(tooLongKey.isError, true);
    assert.ok(tooLongKey.text.includes('200'));

    assert.equal(state.requests.length, beforeErrors);
  });
});

test('错误映射：401 / 403 / 404 / 500 / 回显 Key 脱敏 / 重定向拦截', async () => {
  await withClient({ KEPCUP_CLOUD_PORTAL_API_KEY: INVALID_KEY }, async (client) => {
    const res = await call(client, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(res.isError, true);
    assert.ok(res.text.includes('API_KEY_INVALID'));
    assert.ok(res.text.includes('重新生成'));
    assert.ok(res.text.includes('req_invalid'));
  });

  await withClient({ KEPCUP_CLOUD_PORTAL_API_KEY: REVOKED_KEY }, async (client) => {
    const res = await call(client, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(res.isError, true);
    assert.ok(res.text.includes('API_KEY_REVOKED'));
    assert.ok(res.text.includes('撤销'));
  });

  await withClient({ KEPCUP_CLOUD_PORTAL_API_KEY: LIMITED_KEY }, async (client) => {
    const res = await call(client, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(res.isError, true);
    assert.ok(res.text.includes('API_KEY_ENDPOINT_NOT_ALLOWED'));
    assert.ok(res.text.includes('未勾选'));
    assert.ok(res.text.includes('组织查询'));
    assert.ok(res.text.includes('API Keys'));
    assert.ok(res.text.includes('req_not_allowed'));
  });

  await withClient({}, async (client) => {
    const forbidden = await call(client, 'read_endpoint', {
      endpoint_id: 'GET /api/portal/orgs/{orgId}',
      path_params: { orgId: 'forbidden' },
    });
    assert.equal(forbidden.isError, true);
    assert.ok(forbidden.text.includes('FORBIDDEN'));
    assert.ok(forbidden.text.includes('权限不足'));
    assert.ok(forbidden.text.includes('组织成员身份与角色实时鉴权'));
    assert.ok(forbidden.text.includes('req_forbidden'));

    const missing = await call(client, 'read_endpoint', {
      endpoint_id: 'GET /api/portal/orgs/{orgId}',
      path_params: { orgId: 'missing' },
    });
    assert.equal(missing.isError, true);
    assert.ok(missing.text.includes('ORG_NOT_FOUND'));
    assert.ok(missing.text.includes('成员'));
    assert.ok(missing.text.includes('req_404'));

    const boom = await call(client, 'read_endpoint', {
      endpoint_id: 'GET /api/portal/orgs/{orgId}',
      path_params: { orgId: 'boom' },
    });
    assert.equal(boom.isError, true);
    assert.ok(boom.text.includes('HTTP 500'));
    assert.ok(boom.text.includes('服务端内部错误'));
    assert.ok(boom.text.includes('boom'));
    assert.ok(boom.text.includes('req_500'));

    resetRequests();
    const redirect = await call(client, 'read_endpoint', {
      endpoint_id: 'GET /api/portal/orgs/{orgId}',
      path_params: { orgId: 'redirect' },
    });
    assert.equal(redirect.isError, true);
    assert.ok(redirect.text.includes('不会跟随重定向'));
    assert.equal(state.requests.length, 1);
  });

  await withClient({ KEPCUP_CLOUD_PORTAL_API_KEY: ECHO_KEY }, async (client) => {
    const res = await call(client, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(res.isError, true);
    assert.ok(res.text.includes('VALIDATION_ERROR'));
    assert.ok(res.text.includes('[REDACTED]'));
    assert.ok(!res.text.includes(ECHO_KEY));
    assert.ok(!res.text.includes(encodeURIComponent(ECHO_KEY)));
  });
});

test('429 限流：按 Retry-After 自动重试；重试耗尽 / 等待过久给出可读错误', async () => {
  await withClient({}, async (client) => {
    resetRequests();
    state.rateLimitMode = 'twice';
    const ok = await call(client, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(ok.isError, false);
    assert.equal(ok.json.data[0].id, 'org_1');
    assert.equal(state.requests.length, 3);

    resetRequests();
    state.rateLimitMode = 'always';
    const limited = await call(client, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(limited.isError, true);
    assert.ok(limited.text.includes('RATE_LIMITED'));
    assert.ok(limited.text.includes('限流'));
    assert.ok(limited.text.includes('自动重试 2 次'));
    assert.equal(state.requests.length, 3);

    resetRequests();
    state.rateLimitMode = 'long';
    const long = await call(client, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(long.isError, true);
    assert.ok(long.text.includes('超过自动退避上限'));
    assert.ok(long.text.includes('120'));
    assert.equal(state.requests.length, 1);
    state.rateLimitMode = 'none';
  });
});

test('test_connection：200 连通、探测端点未勾选、无效 Key 三类结果', async () => {
  await withClient({}, async (client) => {
    resetRequests();
    const ok = await call(client, 'test_connection');
    assert.equal(ok.isError, false);
    assert.equal(ok.json.connected, true);
    assert.equal(ok.json.key_valid, true);
    assert.equal(ok.json.probe_endpoint, 'GET /api/portal/orgs');
    assert.ok(ok.json.summary.includes('返回数组'));
    assert.equal(lastRequest().pathname, '/api/portal/orgs');
    assert.equal(lastRequest().headers.authorization, `Bearer ${GOOD_KEY}`);
  });

  await withClient({ KEPCUP_CLOUD_PORTAL_API_KEY: PROBE_DENIED_KEY }, async (client) => {
    const denied = await call(client, 'test_connection');
    assert.equal(denied.isError, false);
    assert.equal(denied.json.connected, true);
    assert.equal(denied.json.probe_endpoint_not_allowed, true);
    assert.ok(denied.json.note.includes('未勾选探测端点'));
  });

  await withClient({ KEPCUP_CLOUD_PORTAL_API_KEY: INVALID_KEY }, async (client) => {
    const invalid = await call(client, 'test_connection');
    assert.equal(invalid.isError, false);
    assert.equal(invalid.json.connected, false);
    assert.equal(invalid.json.key_valid, false);
    assert.ok(invalid.json.reason.includes('API_KEY_INVALID'));
  });
});

test('配置缺失 / 非法 / 用错端：给出可读指引且不发起请求', async () => {
  await withClient({ KEPCUP_CLOUD_PORTAL_API_KEY: undefined }, async (client) => {
    const ctx = await call(client, 'get_account_context');
    assert.equal(ctx.json.api_key.configured, false);
    assert.equal(ctx.json.api_key.masked, '（未配置）');
    resetRequests();
    const list = await call(client, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(list.isError, true);
    assert.ok(list.text.includes('还没有填写 API Key'));
    assert.ok(list.text.includes('KepCup Cloud Portal'));
    assert.equal(state.requests.length, 0);
    const probe = await call(client, 'test_connection');
    assert.equal(probe.isError, true);
    assert.ok(probe.text.includes('还没有填写 API Key'));
  });

  await withClient({ KEPCUP_CLOUD_PORTAL_BASE_URL: 'ftp://portal.inkcop.com' }, async (client) => {
    const ctx = await call(client, 'get_account_context');
    assert.ok(ctx.json.config_error.includes('http 或 https'));
    assert.equal(ctx.json.base_url, null);
    resetRequests();
    const list = await call(client, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(list.isError, true);
    assert.ok(list.text.includes('http 或 https'));
    assert.equal(state.requests.length, 0);
  });

  await withClient({ KEPCUP_CLOUD_PORTAL_API_KEY: OPS_KEY }, async (client) => {
    const ctx = await call(client, 'get_account_context');
    assert.equal(ctx.json.api_key.format, 'wrong_scope');
    resetRequests();
    const list = await call(client, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
    assert.equal(list.isError, true);
    assert.ok(list.text.includes('不能在 KepCup Cloud Portal 里使用'));
    assert.ok(list.text.includes('kcp_ops_'));
    assert.ok(list.text.includes('KepCup Cloud Console'));
    assert.equal(state.requests.length, 0);
    const probe = await call(client, 'test_connection');
    assert.equal(probe.isError, true);
    assert.ok(probe.text.includes('不能在 KepCup Cloud Portal 里使用'));
    assert.equal(state.requests.length, 0);
  });
});

test('多账号：两个实例独立注入各自的 Key 与账号名称；未知工具报错', async () => {
  await withClient(
    { KEPCUP_CLOUD_PORTAL_NOTE: '账号A', KEPCUP_CLOUD_PORTAL_API_KEY: GOOD_KEY },
    async (clientA) => {
      await withClient(
        { KEPCUP_CLOUD_PORTAL_NOTE: '账号B', KEPCUP_CLOUD_PORTAL_API_KEY: SECOND_KEY },
        async (clientB) => {
          const toolsA = await clientA.listTools();
          const toolsB = await clientB.listTools();
          assert.ok(toolsA.tools.every((tool) => tool.description.startsWith('当前账号：账号A。')));
          assert.ok(toolsB.tools.every((tool) => tool.description.startsWith('当前账号：账号B。')));
          resetRequests();
          const a = await call(clientA, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
          const b = await call(clientB, 'read_endpoint', { endpoint_id: 'GET /api/portal/orgs' });
          assert.equal(a.isError, false);
          assert.equal(b.isError, false);
          assert.equal(state.requests[0].headers.authorization, `Bearer ${GOOD_KEY}`);
          assert.equal(state.requests[1].headers.authorization, `Bearer ${SECOND_KEY}`);

          const unknown = await call(clientA, 'no_such_tool');
          assert.equal(unknown.isError, true);
          assert.ok(unknown.text.includes('未知工具'));
        },
      );
    },
  );
});
