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
const SCOPE = 'portal';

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
      }
    }
  }
  assert.ok(withBody > 0);
});

test('内置目录可以按端点详情展开（必填字段 / 可选请求体）', () => {
  const runtimeCatalog = createCatalog({
    meta: CATALOG_META,
    groups: GROUPS,
    endpoints: ENDPOINTS,
    schemas: SCHEMAS,
  });
  const invite = findEndpoint(runtimeCatalog, 'POST /api/portal/orgs/{orgId}/invitations');
  const described = describeEndpoint(invite, SCHEMAS);
  assert.equal(described.call_tool, 'call_endpoint');
  assert.equal(described.body.required, true);
  assert.equal(described.body.schema, 'InviteRequest');
  assert.deepEqual(described.body.required_fields.sort(), ['email', 'role']);
  assert.ok(described.body.definitions.InviteRequest.properties.some((prop) => prop.name === 'role'));

  const pay = findEndpoint(runtimeCatalog, 'POST /api/portal/orders/{orderId}/pay');
  const payDescribed = describeEndpoint(pay, SCHEMAS);
  assert.equal(payDescribed.body.required, false);
  assert.equal(payDescribed.body.schema, 'PayRequest');
});

test('0.1.1 快照：端点总数 90（写 53 / 读 37）且包含私有部署（自托管）授权端点', () => {
  assert.equal(CATALOG_META.endpoint_count, 90);
  assert.equal(CATALOG_META.write_endpoint_count, 53);
  assert.equal(CATALOG_META.read_endpoint_count, 37);
  const added = [
    ['GET /api/portal/deployments/{deploymentId}/self-host', 'deployment-read', false],
    ['GET /api/portal/team-server/releases/latest', 'deployment-read', false],
    ['POST /api/portal/deployments/{deploymentId}/self-host/machine-code', 'deployment-write', true],
    ['POST /api/portal/deployments/{deploymentId}/self-host/license/generate', 'deployment-write', true],
  ];
  for (const [id, subgroup, write] of added) {
    const ep = ENDPOINTS.find((item) => item.id === id);
    assert.ok(ep, `新增端点缺失：${id}`);
    assert.equal(ep.group, 'deployments');
    assert.equal(ep.subgroup, subgroup);
    assert.equal(ep.write, write);
  }

  const runtimeCatalog = createCatalog({
    meta: CATALOG_META,
    groups: GROUPS,
    endpoints: ENDPOINTS,
    schemas: SCHEMAS,
  });
  const bind = describeEndpoint(
    findEndpoint(runtimeCatalog, 'POST /api/portal/deployments/{deploymentId}/self-host/machine-code'),
    SCHEMAS,
  );
  assert.equal(bind.call_tool, 'call_endpoint');
  assert.equal(bind.body.required, true);
  assert.equal(bind.body.schema, 'BindSelfHostMachineCodeRequest');
  assert.deepEqual(bind.body.required_fields, ['machineCode']);

  const generate = describeEndpoint(
    findEndpoint(
      runtimeCatalog,
      'POST /api/portal/deployments/{deploymentId}/self-host/license/generate',
    ),
    SCHEMAS,
  );
  assert.equal(generate.call_tool, 'call_endpoint');
  assert.equal(generate.body.required, false);
  assert.equal(generate.body.schema, 'GenerateSelfHostLicenseRequest');
  assert.deepEqual(generate.body.required_fields, []);

  const orderFields = SCHEMAS.CreateOrderRequest.properties.map((prop) => prop.name);
  assert.ok(orderFields.includes('deploymentMode'), 'CreateOrderRequest 应包含 deploymentMode');
  assert.ok(orderFields.includes('machineCode'), 'CreateOrderRequest 应包含 machineCode');
});
