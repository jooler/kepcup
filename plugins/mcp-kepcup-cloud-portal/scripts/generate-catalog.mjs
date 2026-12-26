#!/usr/bin/env node
/**
 * 生成内置端点目录 `src/generated/catalog.mjs`。
 *
 * 数据来源（均在仓库内，均为单一事实来源）：
 * - `apps/cloud/packages/contracts/src/api-key-catalog.ts`：可勾选端点（id / method / path / name / write）
 *   与「大类 → 小类 → 端点」结构；
 * - `apps/cloud/specs/001-kepcup-cloud/contracts/openapi.yaml`：路径参数、查询参数、请求体 schema 与响应说明。
 *
 * 为避免漂移，本脚本会校验：
 * - 目录里的每个端点在 OpenAPI 里都存在同名操作（method + path）；
 * - 路径里的 `{param}` 占位符与 OpenAPI 声明的 path 参数一一对应；
 * - `write` 标记与 HTTP 方法一致（GET 只读，其余为写操作）；
 * - 目录里不包含管理端点（`/api-keys*`、`/api-key-catalog`）等不可被 API Key 调用的路径。
 *
 * 用法：
 *   node scripts/generate-catalog.mjs           # 写入 src/generated/catalog.mjs
 *   node scripts/generate-catalog.mjs --check   # 只检查已提交文件是否与生成结果一致（不一致退出 1）
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const repoRoot = path.resolve(pluginDir, '..', '..');

export const SCOPE = 'portal';
const SCOPE_LABEL = '用户门户';
const CATALOG_TS = path.join(
  repoRoot,
  'apps',
  'cloud',
  'packages',
  'contracts',
  'src',
  'api-key-catalog.ts',
);
const OPENAPI_YAML = path.join(
  repoRoot,
  'apps',
  'cloud',
  'specs',
  '001-kepcup-cloud',
  'contracts',
  'openapi.yaml',
);
export const OUTPUT_FILE = path.join(pluginDir, 'src', 'generated', 'catalog.mjs');

const SCHEMA_COPY_KEYS = [
  'format',
  'enum',
  'default',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'pattern',
  'nullable',
  'minItems',
  'maxItems',
  'uniqueItems',
];

/** @param {unknown} value @param {number} [max] */
function slimText(value, max = 600) {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** @param {string} ref */
function refName(ref) {
  const name = String(ref).split('/').pop();
  if (!name) throw new Error(`无法解析 $ref：${ref}`);
  return name;
}

/** @param {Record<string, any>} spec @param {string} ref */
function resolveRef(spec, ref) {
  const parts = String(ref).split('/');
  // '#/components/<kind>/<name>'
  const kind = parts[2];
  const name = parts[3];
  const value = spec.components?.[kind]?.[name];
  if (value === undefined) throw new Error(`OpenAPI $ref 解析失败：${ref}`);
  return value;
}

/** @param {Record<string, any>} spec @param {any} param */
function resolveParam(spec, param) {
  return param?.$ref ? resolveRef(spec, param.$ref) : param;
}

/** @param {Record<string, any>} spec @param {any} response */
function resolveResponse(spec, response) {
  return response?.$ref ? resolveRef(spec, response.$ref) : response;
}

/** @param {Record<string, any>} spec @param {any} body */
function resolveRequestBody(spec, body) {
  return body?.$ref ? resolveRef(spec, body.$ref) : body;
}

/** @param {Record<string, any>} raw */
function describeProperty(name, raw, required, register) {
  const out = { name };
  if (required) out.required = true;
  Object.assign(out, describeValue(raw, register));
  return out;
}

/** @param {Record<string, any>} raw */
function describeValue(raw, register) {
  const out = {};
  if (raw === null || typeof raw !== 'object') return { type: 'string' };
  if (raw.$ref) {
    const name = refName(raw.$ref);
    register(name);
    return { type: 'object', schema: name };
  }
  if (raw.type) out.type = raw.type;
  else if (raw.enum) out.type = 'string';
  else if (raw.properties) out.type = 'object';
  else out.type = 'string';
  const description = slimText(raw.description ?? (raw.$ref ? undefined : raw.title));
  if (description) out.description = description;
  for (const key of SCHEMA_COPY_KEYS) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  if (raw.items !== undefined) out.items = describeValue(raw.items, register);
  if (raw.properties !== undefined) {
    const required = new Set(Array.isArray(raw.required) ? raw.required : []);
    out.properties = Object.entries(raw.properties).map(([propName, propRaw]) =>
      describeProperty(propName, propRaw, required.has(propName), register),
    );
  }
  if (raw.additionalProperties !== undefined) {
    out.additionalProperties =
      raw.additionalProperties === true || typeof raw.additionalProperties === 'object';
  }
  return out;
}

/** @param {Record<string, any>} spec @param {Set<string>} names */
function buildSchemaRegistry(spec, names) {
  const schemas = {};
  const queue = [...names];
  const register = (name) => {
    if (!(name in schemas) && !queue.includes(name)) queue.push(name);
  };
  while (queue.length > 0) {
    const name = queue.shift();
    if (name in schemas) continue;
    const raw = spec.components?.schemas?.[name];
    if (raw === undefined) throw new Error(`OpenAPI 缺少请求体 schema：${name}`);
    if (raw.type !== undefined && raw.type !== 'object' && !raw.properties) {
      schemas[name] = describeValue(raw, register);
      continue;
    }
    const entry = describeValue(raw, register);
    entry.type = 'object';
    schemas[name] = entry;
  }
  return schemas;
}

/** @param {Record<string, any>} schema */
function summarizeResponseSchema(schema) {
  if (!schema) return undefined;
  if (schema.$ref) return refName(schema.$ref);
  if (schema.type === 'array') {
    const item = schema.items;
    if (item?.$ref) return `array<${refName(item.$ref)}>`;
    if (item?.type) return `array<${item.type}>`;
    return 'array';
  }
  if (schema.type) return String(schema.type);
  return undefined;
}

/** @param {Record<string, any>} param @param {boolean} isPath */
function describeParam(param, isPath) {
  const schema = param.schema ?? {};
  const out = {
    name: String(param.name),
    type: typeof schema.type === 'string' ? schema.type : 'string',
    required: isPath ? true : param.required === true,
  };
  const description = slimText(param.description ?? schema.description);
  if (description) out.description = description;
  for (const key of ['enum', 'format', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'default']) {
    if (schema[key] !== undefined) out[key] = schema[key];
  }
  return out;
}

/**
 * 从两个事实来源生成目录数据对象与源码文本。
 * @returns {Promise<{ meta: Record<string, any>, groups: any[], endpoints: any[], schemas: Record<string, any>, source: string }>}
 */
export async function generateCatalog() {
  const contractsRequire = createRequire(
    path.join(repoRoot, 'apps', 'cloud', 'packages', 'contracts', 'package.json'),
  );
  const YAML = contractsRequire('yaml');
  const spec = YAML.parse(readFileSync(OPENAPI_YAML, 'utf8'));
  const catalogModule = await import(pathToFileURL(CATALOG_TS).href);
  const catalog = catalogModule.API_KEY_CATALOGS?.[SCOPE];
  if (!catalog) throw new Error(`api-key-catalog.ts 里找不到 scope=${SCOPE} 的目录`);

  const groups = [];
  const endpoints = [];
  const seenIds = new Set();
  const bodySchemaNames = new Set();

  for (const group of catalog.groups) {
    const outSubgroups = [];
    for (const subgroup of group.subgroups) {
      const endpointIds = [];
      for (const ep of subgroup.endpoints) {
        if (seenIds.has(ep.id)) throw new Error(`目录端点 id 重复：${ep.id}`);
        seenIds.add(ep.id);
        if (!ep.path.startsWith(`/api/${SCOPE}/`)) {
          throw new Error(`端点 ${ep.id} 不在 /api/${SCOPE}/ 前缀下`);
        }
        if (ep.path.includes('/api-keys') || ep.path.includes('/api-key-catalog')) {
          throw new Error(`目录里出现不可用 API Key 调用的管理端点：${ep.id}`);
        }
        const shouldWrite = ep.method !== 'GET';
        if (ep.write !== shouldWrite) {
          throw new Error(`端点 ${ep.id} 的 write 标记与 HTTP 方法不一致`);
        }
        const pathItem = spec.paths?.[ep.path];
        if (!pathItem) throw new Error(`OpenAPI 缺少路径：${ep.path}（${ep.id}）`);
        const operation = pathItem[ep.method.toLowerCase()];
        if (!operation) throw new Error(`OpenAPI 缺少操作：${ep.method} ${ep.path}`);

        const rawParams = [...(pathItem.parameters ?? []), ...(operation.parameters ?? [])].map(
          (param) => resolveParam(spec, param),
        );
        const pathParams = rawParams.filter((p) => p.in === 'path').map((p) => describeParam(p, true));
        const queryParams = rawParams
          .filter((p) => p.in === 'query')
          .map((p) => describeParam(p, false));
        const placeholders = [...ep.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
        const declared = pathParams.map((p) => p.name);
        if (
          placeholders.length !== declared.length ||
          [...placeholders].sort().join('\u0000') !== [...declared].sort().join('\u0000')
        ) {
          throw new Error(
            `端点 ${ep.id} 的路径占位符（${placeholders.join(',')}）与 OpenAPI path 参数（${declared.join(',')}）不一致`,
          );
        }

        let body = null;
        if (operation.requestBody) {
          const requestBody = resolveRequestBody(spec, operation.requestBody);
          const content = requestBody.content?.['application/json'];
          const schema = content?.schema;
          if (schema?.$ref) {
            const schemaName = refName(schema.$ref);
            bodySchemaNames.add(schemaName);
            body = { required: requestBody.required === true, schema: schemaName };
          } else if (schema !== undefined) {
            throw new Error(`端点 ${ep.id} 的请求体不是 $ref schema，生成器暂不支持内联 schema`);
          } else {
            body = { required: requestBody.required === true, schema: null };
          }
        }

        const responses = Object.entries(operation.responses ?? {}).map(([status, rawResponse]) => {
          const response = resolveResponse(spec, rawResponse);
          const item = { status };
          const description = slimText(response.description, 120);
          if (description) item.description = description;
          const schemaSummary = summarizeResponseSchema(
            response.content?.['application/json']?.schema,
          );
          if (schemaSummary) item.schema = schemaSummary;
          return item;
        });

        const entry = {
          id: ep.id,
          method: ep.method,
          path: ep.path,
          name: ep.name,
          write: ep.write,
          group: group.id,
          group_name: group.name,
          subgroup: subgroup.id,
          subgroup_name: subgroup.name,
        };
        const description = slimText(operation.description);
        if (description) entry.description = description;
        entry.path_params = pathParams;
        entry.query_params = queryParams;
        entry.body = body;
        entry.responses = responses;
        endpoints.push(entry);
        endpointIds.push(ep.id);
      }
      outSubgroups.push({ id: subgroup.id, name: subgroup.name, endpoint_ids: endpointIds });
    }
    groups.push({
      id: group.id,
      name: group.name,
      description: group.description,
      subgroups: outSubgroups,
    });
  }

  const schemas = buildSchemaRegistry(spec, bodySchemaNames);
  const meta = {
    scope: SCOPE,
    scope_label: SCOPE_LABEL,
    openapi_version: String(spec.info?.version ?? ''),
    endpoint_count: endpoints.length,
    group_count: groups.length,
    subgroup_count: groups.reduce((sum, group) => sum + group.subgroups.length, 0),
    write_endpoint_count: endpoints.filter((ep) => ep.write).length,
    read_endpoint_count: endpoints.filter((ep) => !ep.write).length,
  };

  const lines = [
    '// 本文件由 scripts/generate-catalog.mjs 自动生成，请勿手工编辑。',
    '// 来源：apps/cloud/packages/contracts/src/api-key-catalog.ts（端点 / 大类 / 小类）',
    '//       apps/cloud/specs/001-kepcup-cloud/contracts/openapi.yaml（参数 / 请求体 / 响应）',
    '// 重新生成：node scripts/generate-catalog.mjs',
    '',
    `export const CATALOG_META = ${JSON.stringify(meta, null, 2)};`,
    '',
    'export const GROUPS = [',
    ...groups.map((group) => `  ${JSON.stringify(group)},`),
    '];',
    '',
    'export const ENDPOINTS = [',
    ...endpoints.map((endpoint) => `  ${JSON.stringify(endpoint)},`),
    '];',
    '',
    'export const SCHEMAS = {',
    ...Object.entries(schemas).map(([name, schema]) => `  ${JSON.stringify(name)}: ${JSON.stringify(schema)},`),
    '};',
    '',
  ];
  return { meta, groups, endpoints, schemas, source: lines.join('\n') };
}

async function main() {
  const { source } = await generateCatalog();
  const checkOnly = process.argv.includes('--check');
  if (checkOnly) {
    let current = '';
    try {
      current = readFileSync(OUTPUT_FILE, 'utf8');
    } catch {
      // 文件不存在时按空内容处理（会提示重新生成）。
    }
    if (current !== source) {
      console.error('src/generated/catalog.mjs 与最新事实来源不一致，请运行 node scripts/generate-catalog.mjs 重新生成。');
      process.exit(1);
    }
    console.log('catalog.mjs 与事实来源一致。');
    return;
  }
  mkdirSync(path.dirname(OUTPUT_FILE), { recursive: true });
  writeFileSync(OUTPUT_FILE, source, 'utf8');
  console.log(`已生成 ${path.relative(repoRoot, OUTPUT_FILE)}（${source.length} 字符）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
