import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateCatalog, OUTPUT_FILE } from '../scripts/generate-catalog.mjs';
import { CATALOG_META, ENDPOINTS, GROUPS, SCHEMAS } from '../src/generated/catalog.mjs';
import { createCatalog, findEndpoint, describeEndpoint } from '../src/lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const repoRoot = path.resolve(pluginDir, '..', '..');
const SCOPE = 'ops';

const contracts = await import(
  pathToFileURL(
    path.join(repoRoot, 'apps', 'cloud', 'packages', 'contracts', 'src', 'api-key-catalog.ts'),
  ).href
);
const catalog = contracts.API_KEY_CATALOGS[SCOPE];

// 把事实来源目录拍平成与 plugin 生成目录同形的列表。
const expectedEndpoints = [];
for (const group of catalog.groups) {
  for (const subgroup of group.subgroups) {
    for (const ep of subgroup.endpoints) {
      expectedEndpoints.push({
        id: ep.id,
        method: ep.method,
        path: ep.path,
        name: ep.name,
        write: ep.write,
        group: group.id,
        group_name: group.name,
        subgroup: subgroup.id,
        subgroup_name: subgroup.name,
      });
    }
  }
}

test('生成目录与 api-key-catalog.ts 对账：端点集合逐条一致（不多、不少、字段一致）', () => {
  const actual = ENDPOINTS.map((ep) => ({
    id: ep.id,
    method: ep.method,
    path: ep.path,
    name: ep.name,
    write: ep.write,
    group: ep.group,
    group_name: ep.group_name,
    subgroup: ep.subgroup,
    subgroup_name: ep.subgroup_name,
  }));
  assert.deepEqual(actual, expectedEndpoints);
  assert.equal(ENDPOINTS.length, expectedEndpoints.length);
  assert.equal(CATALOG_META.scope, SCOPE);
  assert.equal(CATALOG_META.endpoint_count, ENDPOINTS.length);
  assert.equal(CATALOG_META.write_endpoint_count, ENDPOINTS.filter((ep) => ep.write).length);
  assert.equal(CATALOG_META.read_endpoint_count, ENDPOINTS.filter((ep) => !ep.write).length);
});

test('生成目录的大类 / 小类结构与事实来源一致', () => {
  const expectedGroups = catalog.groups.map((group) => ({
    id: group.id,
    name: group.name,
    description: group.description,
    subgroups: group.subgroups.map((subgroup) => ({
      id: subgroup.id,
      name: subgroup.name,
      endpoint_ids: subgroup.endpoints.map((ep) => ep.id),
    })),
  }));
  assert.deepEqual(GROUPS, expectedGroups);
  assert.equal(CATALOG_META.group_count, GROUPS.length);
  assert.equal(
    CATALOG_META.subgroup_count,
    GROUPS.reduce((sum, group) => sum + group.subgroups.length, 0),
  );
});

test('已提交的 src/generated/catalog.mjs 与最新事实来源一致（防漂移）', async () => {
  const generated = await generateCatalog();
  assert.equal(
    readFileSync(OUTPUT_FILE, 'utf8'),
    generated.source,
    '生成文件已过期：请运行 node scripts/generate-catalog.mjs 重新生成',
  );
});

test('目录不包含管理端点 / 排除项，且路径与端点 ID 规范化', () => {
  const excludedIds = new Set(contracts.API_KEY_EXCLUDED_ENDPOINT_IDS ?? []);
  const ids = new Set();
  for (const ep of ENDPOINTS) {
    assert.ok(!ids.has(ep.id), `端点 id 重复：${ep.id}`);
    ids.add(ep.id);
    assert.equal(ep.id, `${ep.method} ${ep.path}`);
    assert.ok(ep.path.startsWith(`/api/${SCOPE}/`), `端点不在 /api/${SCOPE}/ 下：${ep.id}`);
    assert.ok(!ep.path.includes('/api-keys'), `不应包含 API Key 管理端点：${ep.id}`);
    assert.ok(!ep.path.includes('/api-key-catalog'), `不应包含目录端点：${ep.id}`);
    assert.ok(!excludedIds.has(ep.id), `不应包含排除项：${ep.id}`);
    assert.equal(ep.write, ep.method !== 'GET');
  }
});

test('每个端点的路径占位符与 path_params 一一对应，参数详情完整', () => {
  for (const ep of ENDPOINTS) {
    const placeholders = [...ep.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
    const declared = ep.path_params.map((param) => param.name);
    assert.deepEqual([...declared].sort(), [...placeholders].sort(), `路径参数不一致：${ep.id}`);
    for (const param of ep.path_params) {
      assert.equal(param.required, true);
      assert.equal(typeof param.type, 'string');
    }
    const queryNames = ep.query_params.map((param) => param.name);
    assert.equal(new Set(queryNames).size, queryNames.length, `查询参数重名：${ep.id}`);
    for (const param of ep.query_params) {
      assert.equal(typeof param.name, 'string');
      assert.equal(typeof param.type, 'string');
    }
    assert.ok(Array.isArray(ep.responses) && ep.responses.length > 0, `缺少响应说明：${ep.id}`);
  }
});

test('请求体 schema 引用齐全，必填字段与属性标记一致', () => {
  let withBody = 0;
  for (const ep of ENDPOINTS) {
    if (ep.body === null) continue;
    withBody += 1;
    assert.equal(typeof ep.body.required, 'boolean');
    if (ep.body.schema !== null) {
      const schema = SCHEMAS[ep.body.schema];
      assert.ok(schema, `端点 ${ep.id} 引用了不存在的 schema：${ep.body.schema}`);
      assert.equal(schema.type, 'object');
      assert.ok(Array.isArray(schema.properties));
      for (const prop of schema.properties) {
        assert.equal(typeof prop.name, 'string');
        assert.ok(prop.name.length > 0);
        if (prop.required === true) assert.equal(typeof prop.name, 'string');
      }
    }
  }
  assert.ok(withBody > 0);
});

test('内置目录可以按端点详情展开（必填字段 / 嵌套 schema 定义）', () => {
  const runtimeCatalog = createCatalog({
    meta: CATALOG_META,
    groups: GROUPS,
    endpoints: ENDPOINTS,
    schemas: SCHEMAS,
  });
  const comment = findEndpoint(runtimeCatalog, 'POST /api/ops/cases/{caseId}/comments');
  const described = describeEndpoint(comment, SCHEMAS);
  assert.equal(described.call_tool, 'call_endpoint');
  assert.equal(described.body.required, true);
  assert.equal(described.body.schema, 'TicketCommentRequest');
  assert.deepEqual(described.body.required_fields, ['body']);
  assert.ok(described.body.definitions.TicketCommentRequest);

  const refundPreview = findEndpoint(runtimeCatalog, 'POST /api/ops/orders/{orderId}/refund/preview');
  const refund = describeEndpoint(refundPreview, SCHEMAS);
  assert.ok(refund.body.definitions.RefundRequest, '应包含主 schema');
  assert.ok(refund.body.definitions.RefundAdjustments, '应包含嵌套引用的 schema');
  assert.deepEqual(refund.body.required_fields.sort(), ['adjustments', 'confirm', 'reason']);
});

test('0.1.1 快照：端点总数 71（写 23 / 读 48）且包含自托管授权视图', () => {
  assert.equal(CATALOG_META.endpoint_count, 71);
  assert.equal(CATALOG_META.write_endpoint_count, 23);
  assert.equal(CATALOG_META.read_endpoint_count, 48);
  const ids = new Set(ENDPOINTS.map((ep) => ep.id));
  const selfHostId = 'GET /api/ops/deployments/{deploymentId}/self-host';
  assert.ok(ids.has(selfHostId), `新增端点缺失：${selfHostId}`);
  const selfHost = ENDPOINTS.find((ep) => ep.id === selfHostId);
  assert.equal(selfHost.group, 'deployments');
  assert.equal(selfHost.subgroup, 'deployment-read');
  assert.equal(selfHost.write, false);
  // 机器码绑定 / license 处置需要 X-Ops-Reauth 二次认证，平台目录已排除，不能进可勾选目录
  for (const excluded of [
    'POST /api/ops/deployments/{deploymentId}/self-host/machine-code',
    'POST /api/ops/deployments/{deploymentId}/self-host/license/actions',
  ]) {
    assert.ok(!ids.has(excluded), `不应包含二次认证端点：${excluded}`);
    assert.ok(
      contracts.API_KEY_EXCLUDED_ENDPOINT_IDS.has(excluded),
      `平台排除清单缺失：${excluded}`,
    );
  }
});
