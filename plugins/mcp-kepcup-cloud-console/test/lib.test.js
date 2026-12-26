import assert from 'node:assert/strict';
import test from 'node:test';
import * as cfg from '../src/config.mjs';
import { CATALOG_META, ENDPOINTS, GROUPS, SCHEMAS } from '../src/generated/catalog.mjs';
import {
  ApiError,
  ToolError,
  assertApiKeyScope,
  buildPath,
  buildQuery,
  createCatalog,
  describeApiError,
  describeEndpoint,
  findEndpoint,
  formatJson,
  generateIdempotencyKey,
  inspectApiKey,
  maskApiKey,
  normalizeApiKey,
  normalizeBaseUrl,
  normalizeEndpointId,
  normalizeIdempotencyKey,
  parseRetryAfter,
  redactSecrets,
  searchEndpoints,
  validateBody,
} from '../src/lib.mjs';

const catalog = createCatalog({
  meta: CATALOG_META,
  groups: GROUPS,
  endpoints: ENDPOINTS,
  schemas: SCHEMAS,
});

const SCOPE_CONTEXT = {
  expectedKeyPrefix: cfg.EXPECTED_KEY_PREFIX,
  otherKeyPrefix: cfg.OTHER_KEY_PREFIX,
  otherScopeLabel: cfg.OTHER_SCOPE_LABEL,
  otherPluginLabel: cfg.OTHER_PLUGIN_LABEL,
  keyManageHint: cfg.KEY_MANAGE_HINT,
  pluginLabel: 'KepCup Cloud Console',
};

const GOOD_KEY = 'kcp_ops_ab12cd34_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';

test('maskApiKey / normalizeApiKey / inspectApiKey：只显示前缀，永不回显 secret', () => {
  assert.equal(maskApiKey(GOOD_KEY), 'kcp_ops_ab12cd34_***');
  assert.equal(maskApiKey('kcp_portal_ef567890_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'), 'kcp_portal_ef567890_***');
  assert.equal(maskApiKey(''), '（未配置）');
  assert.equal(maskApiKey('random-secret-token'), '（已设置，非标准格式）');
  assert.ok(!maskApiKey(GOOD_KEY).includes('abcdefghijklmnop'));

  assert.equal(normalizeApiKey(`  Bearer ${GOOD_KEY}  `), GOOD_KEY);
  assert.equal(normalizeApiKey(undefined), '');

  assert.equal(inspectApiKey('', SCOPE_CONTEXT).status, 'missing');
  assert.equal(inspectApiKey(GOOD_KEY, SCOPE_CONTEXT).status, 'expected_scope');
  assert.equal(
    inspectApiKey('kcp_portal_ef567890_' + 'x'.repeat(43), SCOPE_CONTEXT).status,
    'wrong_scope',
  );
  assert.equal(inspectApiKey('something-else', SCOPE_CONTEXT).status, 'unknown_format');
});

test('assertApiKeyScope：另一端（portal）的 Key 提前报错并指路正确插件', () => {
  assert.doesNotThrow(() => assertApiKeyScope(GOOD_KEY, SCOPE_CONTEXT));
  assert.throws(
    () => assertApiKeyScope('kcp_portal_ef567890_' + 'x'.repeat(43), SCOPE_CONTEXT),
    (error) => {
      assert.ok(error instanceof ToolError);
      assert.equal(error.code, 'API_KEY_SCOPE_MISMATCH');
      assert.ok(error.message.includes('kcp_portal_'));
      assert.ok(error.message.includes('KepCup Cloud Portal'));
      assert.ok(error.message.includes('kcp_ops_'));
      return true;
    },
  );
});

test('normalizeBaseUrl：默认地址、去尾斜杠、容错 /api/<scope> 后缀、拒绝非法地址', () => {
  const options = { defaultBaseUrl: cfg.DEFAULT_BASE_URL, scope: cfg.SCOPE };
  assert.equal(normalizeBaseUrl('', options), 'https://console.inkcop.com');
  assert.equal(normalizeBaseUrl('   ', options), 'https://console.inkcop.com');
  assert.equal(normalizeBaseUrl('https://console.inkcop.com/', options), 'https://console.inkcop.com');
  assert.equal(normalizeBaseUrl('https://console.inkcop.com/api/ops', options), 'https://console.inkcop.com');
  assert.equal(normalizeBaseUrl('https://console.inkcop.com/api/ops/', options), 'https://console.inkcop.com');
  assert.equal(normalizeBaseUrl('https://console.inkcop.com/prefix/', options), 'https://console.inkcop.com/prefix');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:3000/', options), 'http://127.0.0.1:3000');
  assert.equal(normalizeBaseUrl('console.inkcop.com', options), 'https://console.inkcop.com');
  assert.equal(normalizeBaseUrl('https://console.inkcop.com/api/ops?x=1#h', options), 'https://console.inkcop.com');

  for (const bad of ['ftp://console.inkcop.com', 'https://user:pass@console.inkcop.com', 'not a url ://']) {
    assert.throws(
      () => normalizeBaseUrl(bad, options),
      (error) => error instanceof ToolError && error.code === 'BASE_URL_INVALID',
    );
  }
});

test('normalizeEndpointId / findEndpoint：大小写、:param 容错与可读报错', () => {
  assert.equal(normalizeEndpointId('get /api/ops/tenants'), 'GET /api/ops/tenants');
  assert.equal(normalizeEndpointId('post /api/ops/cases/:caseId/comments'), 'POST /api/ops/cases/{caseId}/comments');
  assert.equal(normalizeEndpointId('/api/ops/tenants'), '/api/ops/tenants');
  assert.equal(normalizeEndpointId(''), '');

  assert.equal(findEndpoint(catalog, 'get /api/ops/tenants').id, 'GET /api/ops/tenants');
  assert.equal(findEndpoint(catalog, 'get /api/ops/tenants/:orgId').id, 'GET /api/ops/tenants/{orgId}');

  assert.throws(
    () => findEndpoint(catalog, 'DELETE /api/ops/tenants/{orgId}'),
    (error) => {
      assert.equal(error.code, 'ENDPOINT_NOT_FOUND');
      assert.ok(error.message.includes('GET /api/ops/tenants/{orgId}'));
      return true;
    },
  );
  assert.throws(
    () => findEndpoint(catalog, ''),
    (error) => error.code === 'INVALID_ARGS',
  );
  // 管理端点不在目录里，无法通过 endpoint_id 调用
  assert.throws(() => findEndpoint(catalog, 'GET /api/ops/api-keys'), (error) => error.code === 'ENDPOINT_NOT_FOUND');
  assert.throws(() => findEndpoint(catalog, 'GET /api/ops/api-key-catalog'), (error) => error.code === 'ENDPOINT_NOT_FOUND');
});

test('searchEndpoints：概览、关键词、大类 / 小类、方法、写标记与 limit', () => {
  const overview = searchEndpoints(catalog, {});
  assert.equal(overview.total_endpoints, ENDPOINTS.length);
  assert.equal(overview.groups.length, GROUPS.length);
  assert.ok(overview.groups.every((group) => Array.isArray(group.subgroups) && group.subgroups.length > 0));
  assert.equal(sum(overview.groups.flatMap((group) => group.subgroups.map((s) => s.endpoint_count))), ENDPOINTS.length);

  const tenants = searchEndpoints(catalog, { query: 'tenant' });
  assert.ok(tenants.total >= 3);
  assert.ok(tenants.endpoints.some((ep) => ep.id === 'GET /api/ops/tenants'));
  assert.ok(tenants.endpoints.every((ep) => ep.write === false));

  const byGroup = searchEndpoints(catalog, { group: '租户' });
  assert.ok(byGroup.endpoints.every((ep) => ep.group === '租户'));

  const bySubgroup = searchEndpoints(catalog, { subgroup: 'tenant-read' });
  assert.equal(bySubgroup.total, 3);

  const writes = searchEndpoints(catalog, { write: true, limit: 200 });
  assert.equal(writes.total, ENDPOINTS.filter((ep) => ep.write).length);
  assert.ok(writes.endpoints.every((ep) => ep.write === true));

  const posts = searchEndpoints(catalog, { method: 'POST', query: 'cases' });
  assert.ok(posts.endpoints.every((ep) => ep.id.startsWith('POST ')));

  const limited = searchEndpoints(catalog, { write: true, limit: 1 });
  assert.equal(limited.returned, 1);
  assert.ok(limited.note.includes('仅返回前 1 个'));

  const none = searchEndpoints(catalog, { query: 'zzz-no-such-endpoint-zzz' });
  assert.equal(none.total, 0);
  assert.ok(none.note.includes('没有匹配的端点'));

  assert.throws(() => searchEndpoints(catalog, { method: 'HEAD' }), (error) => error.code === 'INVALID_ARGS');
});

test('describeEndpoint：返回参数、请求体定义与调用提示', () => {
  const ep = findEndpoint(catalog, 'GET /api/ops/tenants/{orgId}');
  const described = describeEndpoint(ep, SCHEMAS);
  assert.equal(described.call_tool, 'read_endpoint');
  assert.equal(described.write, false);
  assert.deepEqual(described.path_params.map((p) => p.name), ['orgId']);
  assert.ok(described.query_params.some((p) => p.name === 'revealSensitive'));
  assert.ok(described.query_params.some((p) => p.name === 'reason'));
  assert.equal(described.body, null);
  assert.ok(described.notes[0].includes('read_endpoint'));

  const write = findEndpoint(catalog, 'PATCH /api/ops/cases/{caseId}');
  const writeDescribed = describeEndpoint(write, SCHEMAS);
  assert.equal(writeDescribed.call_tool, 'call_endpoint');
  assert.equal(writeDescribed.body.schema, 'OpsCaseUpdateRequest');
  assert.ok(writeDescribed.notes.some((note) => note.includes('Idempotency-Key')));
});

test('buildPath：填充与 URL 编码、缺参 / 多余参数 / 枚举校验', () => {
  const ep = findEndpoint(catalog, 'GET /api/ops/tenants/{orgId}');
  assert.equal(buildPath(ep, { orgId: 'org_1' }), '/api/ops/tenants/org_1');
  assert.equal(buildPath(ep, { orgId: 'a b/c' }), '/api/ops/tenants/a%20b%2Fc');
  assert.equal(buildPath(findEndpoint(catalog, 'GET /api/ops/tenants'), undefined), '/api/ops/tenants');

  assert.throws(() => buildPath(ep, {}), (error) => {
    assert.equal(error.code, 'INVALID_ARGS');
    assert.ok(error.message.includes('orgId'));
    return true;
  });
  assert.throws(() => buildPath(ep, { orgId: 'x', extra: 'y' }), (error) => error.message.includes('extra'));
  assert.throws(() => buildPath(ep, { orgId: '  ' }), (error) => error.message.includes('orgId'));
  assert.throws(() => buildPath(ep, { orgId: ['a'] }), (error) => error.message.includes('字符串或数字'));

  const actionEp = {
    id: 'POST /api/ops/fake/{deploymentId}/actions/{action}',
    method: 'POST',
    path: '/api/ops/fake/{deploymentId}/actions/{action}',
    write: true,
    path_params: [
      { name: 'deploymentId', type: 'string', required: true },
      { name: 'action', type: 'string', required: true, enum: ['start', 'stop', 'reboot', 'destroy'] },
    ],
    query_params: [],
    body: null,
  };
  assert.equal(
    buildPath(actionEp, { deploymentId: 'dep_1', action: 'reboot' }),
    '/api/ops/fake/dep_1/actions/reboot',
  );
  assert.throws(
    () => buildPath(actionEp, { deploymentId: 'dep_1', action: 'nope' }),
    (error) => error.message.includes('只能是'),
  );
});

test('buildQuery：数组重复参数、跳过 null/undefined、拒绝未声明参数与非标量', () => {
  const ep = findEndpoint(catalog, 'GET /api/ops/orders');
  const query = buildQuery(ep, { orgId: 'org_1', status: 'paid' });
  assert.equal(query.toString(), 'orgId=org_1&status=paid');
  assert.equal(buildQuery(ep, { orgId: 'org_1', status: undefined }).toString(), 'orgId=org_1');

  const tenantsDetail = findEndpoint(catalog, 'GET /api/ops/tenants/{orgId}');
  assert.equal(
    buildQuery(tenantsDetail, { revealSensitive: 'true', reason: '排查问题' }).toString(),
    `revealSensitive=true&reason=${encodeURIComponent('排查问题')}`,
  );
  assert.equal(buildQuery(tenantsDetail, undefined).toString(), '');
  assert.throws(
    () => buildQuery(tenantsDetail, { nope: 'x' }),
    (error) => error.code === 'INVALID_ARGS' && error.message.includes('revealSensitive'),
  );
  assert.throws(
    () => buildQuery(tenantsDetail, { reason: { a: 1 } }),
    (error) => error.code === 'INVALID_ARGS',
  );

  const fakeEndpoint = {
    id: 'GET /api/ops/fake',
    path: '/api/ops/fake',
    path_params: [],
    query_params: [
      { name: 'tag', type: 'string', required: false },
      { name: 'kind', type: 'string', required: false, enum: ['a', 'b'] },
      { name: 'must', type: 'string', required: true },
    ],
  };
  const multi = buildQuery(fakeEndpoint, { tag: ['one', 'two'], kind: 'a', must: 'yes' });
  assert.deepEqual(multi.getAll('tag'), ['one', 'two']);
  assert.throws(() => buildQuery(fakeEndpoint, { kind: 'c', must: 'x' }), (error) => error.message.includes('只能是'));
  assert.throws(() => buildQuery(fakeEndpoint, {}), (error) => error.message.includes('must'));
});

test('validateBody：必填 / 未定义字段 / 顶层类型 / 枚举 / 无请求体端点', () => {
  const ep = findEndpoint(catalog, 'POST /api/ops/cases/{caseId}/comments');
  assert.deepEqual(validateBody(ep, { body: '评论', internalOnly: true }, SCHEMAS), {
    body: '评论',
    internalOnly: true,
  });
  assert.throws(() => validateBody(ep, undefined, SCHEMAS), (error) => {
    assert.equal(error.code, 'INVALID_ARGS');
    assert.ok(error.message.includes('需要请求体'));
    assert.ok(error.message.includes('body'));
    return true;
  });
  assert.throws(() => validateBody(ep, {}, SCHEMAS), (error) => error.message.includes('缺少必填字段：body'));
  assert.throws(
    () => validateBody(ep, { body: 'x', nope: 1 }, SCHEMAS),
    (error) => error.message.includes('未定义字段：nope'),
  );
  assert.throws(() => validateBody(ep, { body: 123 }, SCHEMAS), (error) => error.message.includes('必须是字符串'));
  assert.throws(() => validateBody(ep, 'text', SCHEMAS), (error) => error.message.includes('JSON 对象'));

  const read = findEndpoint(catalog, 'GET /api/ops/tenants');
  assert.equal(validateBody(read, undefined, SCHEMAS), undefined);
  assert.throws(() => validateBody(read, { any: 1 }, SCHEMAS), (error) => error.message.includes('不接受请求体'));

  // 可选请求体：不传合法；传了仍按 schema 校验
  const optionalBody = {
    id: 'POST /api/ops/fake',
    method: 'POST',
    path: '/api/ops/fake',
    write: true,
    path_params: [],
    query_params: [],
    body: { required: false, schema: 'ConfirmRequest' },
  };
  assert.equal(validateBody(optionalBody, undefined, SCHEMAS), undefined);
  assert.deepEqual(validateBody(optionalBody, { confirm: true }, SCHEMAS), { confirm: true });
  assert.throws(() => validateBody(optionalBody, {}, SCHEMAS), (error) => error.message.includes('confirm'));
});

test('validateBody：enum 校验与嵌套对象字段类型（ops 内的真实 schema）', () => {
  const ep = findEndpoint(catalog, 'PATCH /api/ops/cases/{caseId}');
  const ok = validateBody(ep, { status: 'resolved', confirm: true, reason: '已处理' }, SCHEMAS);
  assert.equal(ok.status, 'resolved');
  assert.throws(
    () => validateBody(ep, { status: 'nope', confirm: true, reason: 'x' }, SCHEMAS),
    (error) => error.message.includes('status') && error.message.includes('acknowledged'),
  );
  assert.throws(
    () => validateBody(ep, { confirm: 'yes', reason: 'x' }, SCHEMAS),
    (error) => error.message.includes('confirm') && error.message.includes('true / false'),
  );
  assert.throws(
    () => validateBody(ep, { confirm: true, reason: 'x', extra: 1 }, SCHEMAS),
    (error) => error.message.includes('未定义字段：extra'),
  );
});

test('generateIdempotencyKey / normalizeIdempotencyKey：每次唯一、≤200、拒绝控制字符', () => {
  const a = generateIdempotencyKey(cfg.SCOPE);
  const b = generateIdempotencyKey(cfg.SCOPE);
  assert.notEqual(a, b);
  assert.ok(a.startsWith('kepcup-plugin-ops-'));
  assert.ok(a.length <= 200);

  assert.equal(normalizeIdempotencyKey(undefined), undefined);
  assert.equal(normalizeIdempotencyKey('  '), undefined);
  assert.equal(normalizeIdempotencyKey(' my-key '), 'my-key');
  assert.throws(() => normalizeIdempotencyKey(123), (error) => error.code === 'INVALID_ARGS');
  assert.throws(() => normalizeIdempotencyKey('x'.repeat(201)), (error) => error.message.includes('200'));
  assert.throws(() => normalizeIdempotencyKey('bad\nkey'), (error) => error.message.includes('控制字符'));
});

test('parseRetryAfter：秒数与 HTTP-date', () => {
  assert.equal(parseRetryAfter('2'), 2000);
  assert.equal(parseRetryAfter('0'), 0);
  assert.equal(parseRetryAfter('1.5'), 1500);
  assert.equal(parseRetryAfter('', 0), null);
  assert.equal(parseRetryAfter('not-a-date'), null);
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(parseRetryAfter(new Date(now + 3000).toUTCString(), now), 3000);
  assert.equal(parseRetryAfter(new Date(now - 3000).toUTCString(), now), 0);
});

test('redactSecrets / formatJson：密钥原文与 URL 编码形态都脱敏；超长截断带提示', () => {
  const message = redactSecrets(`key=${GOOD_KEY} enc=${encodeURIComponent(GOOD_KEY)}`, [GOOD_KEY]);
  assert.ok(!message.includes(GOOD_KEY));
  assert.ok(!message.includes(encodeURIComponent(GOOD_KEY)));
  assert.ok(message.includes('[REDACTED]'));

  const short = formatJson({ a: 1 });
  assert.ok(short.includes('"a": 1'));
  const long = formatJson({ a: 'x'.repeat(100) }, 30);
  assert.ok(long.includes('输出过长已截断'));
  assert.ok(long.includes('完整'));
});

test('describeApiError：错误码映射为可读中文与处理建议（含端点大类 / 小类）', () => {
  const ep = findEndpoint(catalog, 'GET /api/ops/tenants');
  const ctx = {
    scope: cfg.SCOPE,
    scopeLabel: cfg.SCOPE_LABEL,
    pluginLabel: 'KepCup Cloud Console',
    keyManageHint: cfg.KEY_MANAGE_HINT,
    expectedKeyPrefix: cfg.EXPECTED_KEY_PREFIX,
    otherPluginLabel: cfg.OTHER_PLUGIN_LABEL,
    endpoint: ep,
  };
  const call = (status, payload) => describeApiError(status, payload, ctx);

  const invalid = call(401, { code: 'API_KEY_INVALID', message: 'bad', requestId: 'req_1' });
  assert.ok(invalid.includes('API_KEY_INVALID'));
  assert.ok(invalid.includes('重新生成'));
  assert.ok(invalid.includes('req_1'));
  assert.ok(invalid.includes('服务端说明：bad'));

  assert.ok(call(401, { code: 'API_KEY_REVOKED' }).includes('撤销'));
  assert.ok(call(401, { code: 'API_KEY_EXPIRED' }).includes('过期'));
  assert.ok(call(401, { code: 'API_KEY_OWNER_INACTIVE' }).includes('停用'));

  const notAllowed = call(403, { code: 'API_KEY_ENDPOINT_NOT_ALLOWED' });
  assert.ok(notAllowed.includes('未勾选'));
  assert.ok(notAllowed.includes(ep.group_name));
  assert.ok(notAllowed.includes(ep.subgroup_name));
  assert.ok(notAllowed.includes('API Keys'));

  const mismatch = call(403, { code: 'API_KEY_SCOPE_MISMATCH' });
  assert.ok(mismatch.includes('kcp_ops_'));
  assert.ok(mismatch.includes('KepCup Cloud Portal'));

  const forbidden = call(403, { code: 'FORBIDDEN' });
  assert.ok(forbidden.includes('权限不足'));
  assert.ok(forbidden.includes('角色'));

  const orgMissing = call(404, { code: 'ORG_NOT_FOUND' });
  assert.ok(orgMissing.includes('组织不存在'));
  assert.ok(orgMissing.includes('成员'));

  const rate = call(429, { code: 'RATE_LIMITED' });
  assert.ok(rate.includes('600'));
  assert.ok(call(403, { code: 'API_KEY_REAUTH_UNSUPPORTED' }).includes('人工'));
  assert.ok(call(403, { code: 'IP_NOT_ALLOWED' }).includes('白名单'));
  assert.ok(call(403, { code: 'EMAIL_NOT_VERIFIED' }).includes('邮箱'));

  const conflict = call(409, { code: 'IDEMPOTENCY_CONFLICT' });
  assert.ok(conflict.includes('Idempotency-Key'));
  const details = call(400, { code: 'VALIDATION_ERROR', message: 'bad input', details: { field: 'x' } });
  assert.ok(details.includes('详情：'));
  assert.ok(details.includes('bad input'));
  const server = call(503, { message: 'upstream down' });
  assert.ok(server.includes('服务端内部错误'));
  assert.ok(server.includes('upstream down'));
  const unknown404 = call(404, {});
  assert.ok(unknown404.includes('不存在'));
});

test('ApiError 继承 ToolError 并携带状态与 API 错误码', () => {
  const error = new ApiError('boom', { status: 403, code: 'FORBIDDEN', payload: {} });
  assert.ok(error instanceof ToolError);
  assert.equal(error.status, 403);
  assert.equal(error.apiCode, 'FORBIDDEN');
  assert.equal(error.message, 'boom');
});

function sum(list) {
  return list.reduce((total, value) => total + value, 0);
}
