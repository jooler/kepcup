/**
 * KepCup Cloud Portal 插件的工具定义与处理函数。
 *
 * 6 个工具（两端插件同构）：
 * - get_account_context / test_connection / search_endpoints / get_endpoint / read_endpoint：只读；
 * - call_endpoint：写操作（POST / PUT / PATCH / DELETE），每次确认并自动携带 Idempotency-Key。
 */
import { PROBE_ENDPOINT_ID } from './config.mjs';
import {
  ApiError,
  TOOL_NAMES,
  ToolError,
  describeEndpoint,
  findEndpoint,
  formatJson,
  isRecord,
  searchEndpoints,
} from './lib.mjs';

const READ_ONLY = { readOnlyHint: true, openWorldHint: true };
const WRITE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/** @param {any} args */
function assertArgsObject(args) {
  if (!isRecord(args)) throw new ToolError('INVALID_ARGS', '工具参数必须是对象。');
  return args;
}

/** @param {any} args @param {string} key @param {string} label */
function optionalString(args, key, label) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ToolError('INVALID_ARGS', `${label} 必须是字符串（选填）。`);
  return value;
}

/** @param {any} args @param {string} key @param {string} label */
function optionalObject(args, key, label) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new ToolError('INVALID_ARGS', `${label} 必须是对象。`);
  return value;
}

/** @param {unknown} data */
function probeSummary(data) {
  if (Array.isArray(data)) return `返回数组，共 ${data.length} 条`;
  if (isRecord(data)) {
    const keys = Object.keys(data);
    return `返回对象，字段：${keys.slice(0, 12).join('、')}${keys.length > 12 ? ' 等' : ''}`;
  }
  if (data === null || data === undefined) return '返回空响应';
  return `返回 ${typeof data}`;
}

/**
 * @param {{
 *   catalog: ReturnType<import('./lib.mjs').createCatalog>,
 *   api: import('./api.mjs').CloudApi,
 *   connectionPrefix: string,
 *   ensureReady: () => void,
 *   accountInfo: () => Record<string, unknown>,
 * }} ctx
 */
export function createTools(ctx) {
  /**
   * @param {string} name
   * @param {string} description
   * @param {Record<string, unknown>} inputSchema
   * @param {Record<string, unknown>} annotations
   * @param {(args: any, signal: AbortSignal) => Promise<string>} run
   */
  const def = (name, description, inputSchema, annotations, run) => ({
    name,
    description: ctx.connectionPrefix + description,
    inputSchema,
    annotations,
    run,
  });

  const probeEndpoint = ctx.catalog.endpointById.get(PROBE_ENDPOINT_ID);

  const tools = [
    def(
      'get_account_context',
      '查看当前账号信息：账号名称、scope、服务地址（固定）、脱敏后的 API Key 前缀与格式检查结果、内置端点数量与目录版本。首次使用或排障时先调用；不会返回完整 API Key，也不发网络请求。',
      { type: 'object', properties: {}, additionalProperties: false },
      READ_ONLY,
      async () => formatJson(ctx.accountInfo()),
    ),

    def(
      'test_connection',
      `测试当前账号的 API Key 与连通性：向只读探测端点 ${PROBE_ENDPOINT_ID} 发一次 GET 请求，报告 Key 是否有效、scope 是否匹配、是否有权限 / 是否勾选了探测端点。不修改任何数据。`,
      { type: 'object', properties: {}, additionalProperties: false },
      READ_ONLY,
      async (_args, signal) => {
        ctx.ensureReady();
        if (probeEndpoint === undefined) {
          throw new ToolError('NOT_CONFIGURED', `内置目录缺少探测端点 ${PROBE_ENDPOINT_ID}，请重新构建插件。`);
        }
        try {
          const result = await ctx.api.execute(probeEndpoint, { signal });
          return formatJson({
            connected: true,
            key_valid: true,
            probe_endpoint: probeEndpoint.id,
            status: result.status,
            note: 'API Key 有效，已通过探测端点的认证与权限检查。',
            summary: probeSummary(result.data),
          });
        } catch (error) {
          if (error instanceof ApiError) {
            if (error.status === 403 && error.apiCode === 'API_KEY_ENDPOINT_NOT_ALLOWED') {
              return formatJson({
                connected: true,
                key_valid: true,
                probe_endpoint_not_allowed: true,
                probe_endpoint: probeEndpoint.id,
                note:
                  `Key 已通过服务端认证（有效、未撤销 / 未过期、scope 正确），但当前 Key 未勾选探测端点 ${probeEndpoint.id}（${probeEndpoint.name}）。` +
                  `这通常是正常的：只要实际要用的端点已勾选即可；若要消除该提示，可到平台重新生成 Key 并勾选「${probeEndpoint.group_name} / ${probeEndpoint.subgroup_name}」。`,
              });
            }
            if (error.status === 403 && error.apiCode === 'FORBIDDEN') {
              return formatJson({
                connected: true,
                key_valid: true,
                role_limited: true,
                probe_endpoint: probeEndpoint.id,
                note: 'Key 已通过认证，但创建者的当前角色无权访问探测端点；请确认账号角色，或直接调用实际需要的端点。',
                detail: error.message,
              });
            }
            return formatJson({
              connected: false,
              key_valid: false,
              probe_endpoint: probeEndpoint.id,
              status: error.status,
              error_code: error.apiCode || null,
              reason: error.message,
            });
          }
          if (error instanceof ToolError) {
            return formatJson({
              connected: false,
              key_valid: null,
              probe_endpoint: probeEndpoint.id,
              reason: error.message,
            });
          }
          throw error;
        }
      },
    ),

    def(
      'search_endpoints',
      `检索内置的 KepCup Cloud ${ctx.catalog.meta.scope_label}端点目录（共 ${ctx.catalog.endpoints.length} 个可勾选端点，需与平台上为该 API Key 勾选的端点一致才能调用成功）。` +
        '不传任何筛选条件时返回大类 / 小类概览与端点数；带 query（关键词，空格分隔多个词）/ group / subgroup / method / write 时返回匹配的端点列表（含端点 ID、中文名、是否写操作、所属大类 / 小类）。' +
        '拿到端点 ID 后用 get_endpoint 查看参数定义，再用 read_endpoint（GET）或 call_endpoint（写操作）调用。',
      {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '选填：关键词（匹配端点 ID、路径、中文名、大类 / 小类名；多个词用空格分隔，需同时命中）。',
          },
          group: { type: 'string', description: '选填：大类 id 或名称，如 tenants / 租户。' },
          subgroup: { type: 'string', description: '选填：小类 id 或名称，如 tenant-read / 租户查询。' },
          method: {
            type: 'string',
            enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
            description: '选填：按 HTTP 方法筛选。',
          },
          write: { type: 'boolean', description: '选填：true 只看写操作端点，false 只看只读端点。' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            description: '选填：最多返回多少个端点（默认 40，最多 200）。',
          },
        },
        additionalProperties: false,
      },
      READ_ONLY,
      async (rawArgs) => {
        const args = assertArgsObject(rawArgs);
        const query = optionalString(args, 'query', 'query');
        const group = optionalString(args, 'group', 'group');
        const subgroup = optionalString(args, 'subgroup', 'subgroup');
        const method = optionalString(args, 'method', 'method');
        const write = args.write;
        if (write !== undefined && typeof write !== 'boolean') {
          throw new ToolError('INVALID_ARGS', 'write 必须是 true 或 false（选填）。');
        }
        let limit;
        if (args.limit !== undefined) {
          if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200) {
            throw new ToolError('INVALID_ARGS', 'limit 必须是 1–200 的整数（选填）。');
          }
          limit = args.limit;
        }
        return formatJson(
          searchEndpoints(ctx.catalog, { query, group, subgroup, method, write, limit }),
        );
      },
    ),

    def(
      'get_endpoint',
      '查看一个端点的完整调用说明：HTTP 方法、路径、所属大类 / 小类、路径参数、查询参数、请求体字段（含必填、类型、枚举、说明）、响应说明，以及应该用 read_endpoint 还是 call_endpoint。调用端点前先看这个。',
      {
        type: 'object',
        properties: {
          endpoint_id: {
            type: 'string',
            description: '端点 ID（形如 "GET /api/portal/orgs" 或 "POST /api/portal/orgs/{orgId}/invitations"），来自 search_endpoints。',
          },
        },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      READ_ONLY,
      async (rawArgs) => {
        const args = assertArgsObject(rawArgs);
        if (typeof args.endpoint_id !== 'string') {
          throw new ToolError('INVALID_ARGS', 'endpoint_id 必填（字符串，来自 search_endpoints 的结果）。');
        }
        const endpoint = findEndpoint(ctx.catalog, args.endpoint_id);
        return formatJson(describeEndpoint(endpoint, ctx.catalog.schemas));
      },
    ),

    def(
      'read_endpoint',
      '调用一个只读（GET）端点。先从 search_endpoints 找到端点 ID，用 get_endpoint 确认路径参数与查询参数；' +
        'path_params 传路径参数对象（如 {"orgId":"org_xxx"}），query 传查询参数对象（如 {"limit":"20","cursor":"..."}）。只读调用免确认，不发 Idempotency-Key。',
      {
        type: 'object',
        properties: {
          endpoint_id: { type: 'string', description: 'GET 端点 ID（来自 search_endpoints）。' },
          path_params: {
            type: 'object',
            description: '选填：路径参数对象（键 = 路径里的 {参数名}，如 {"orgId":"org_xxx"}）。',
            additionalProperties: true,
          },
          query: {
            type: 'object',
            description: '选填：查询参数对象（键 = get_endpoint 返回的 query_params 名称）。',
            additionalProperties: true,
          },
        },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      READ_ONLY,
      async (rawArgs, signal) => {
        const args = assertArgsObject(rawArgs);
        if (typeof args.endpoint_id !== 'string') {
          throw new ToolError('INVALID_ARGS', 'endpoint_id 必填（字符串，来自 search_endpoints 的结果）。');
        }
        const pathParams = optionalObject(args, 'path_params', 'path_params');
        const query = optionalObject(args, 'query', 'query');
        const endpoint = findEndpoint(ctx.catalog, args.endpoint_id);
        if (endpoint.write === true) {
          throw new ToolError(
            'INVALID_ARGS',
            `端点 ${endpoint.id}（${endpoint.name}）是写操作（${endpoint.method}），不能用 read_endpoint 调用；请先向用户确认，再用 call_endpoint 调用。`,
          );
        }
        ctx.ensureReady();
        const result = await ctx.api.execute(endpoint, { pathParams, query, signal });
        return formatJson({
          status: result.status,
          endpoint_id: endpoint.id,
          name: endpoint.name,
          data: result.data,
        });
      },
    ),

    def(
      'call_endpoint',
      '调用一个写操作端点（POST / PUT / PATCH / DELETE）。执行前必须先向用户复述要做的操作与对象并取得明确同意（宿主也会请求确认）。' +
        '先用 get_endpoint 确认路径参数、查询参数与请求体字段；path_params 传路径参数对象，query 传查询参数对象，body 传 JSON 请求体。' +
        '每次调用会自动生成新的 Idempotency-Key 并随请求发送（可用 idempotency_key 参数覆盖；同一 Key 重放会返回原结果）。',
      {
        type: 'object',
        properties: {
          endpoint_id: { type: 'string', description: '写操作端点 ID（来自 search_endpoints，形如 "POST /api/portal/..."）。' },
          path_params: {
            type: 'object',
            description: '选填：路径参数对象（键 = 路径里的 {参数名}，如 {"caseId":"case_xxx"}）。',
            additionalProperties: true,
          },
          query: {
            type: 'object',
            description: '选填：查询参数对象（键 = get_endpoint 返回的 query_params 名称）。',
            additionalProperties: true,
          },
          body: {
            type: 'object',
            description: '选填：JSON 请求体对象（字段见 get_endpoint 返回的 body；必填端点不传会报错）。',
            additionalProperties: true,
          },
          idempotency_key: {
            type: 'string',
            description: '选填：覆盖自动生成的 Idempotency-Key（≤200 字符）。一般不需要传；重试同一请求时传同一个值可得到原结果。',
          },
        },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      WRITE,
      async (rawArgs, signal) => {
        const args = assertArgsObject(rawArgs);
        if (typeof args.endpoint_id !== 'string') {
          throw new ToolError('INVALID_ARGS', 'endpoint_id 必填（字符串，来自 search_endpoints 的结果）。');
        }
        const pathParams = optionalObject(args, 'path_params', 'path_params');
        const query = optionalObject(args, 'query', 'query');
        const body = optionalObject(args, 'body', 'body');
        const idempotencyKey = optionalString(args, 'idempotency_key', 'idempotency_key');
        const endpoint = findEndpoint(ctx.catalog, args.endpoint_id);
        if (endpoint.write !== true) {
          throw new ToolError(
            'INVALID_ARGS',
            `端点 ${endpoint.id}（${endpoint.name}）是只读端点（${endpoint.method}），请直接用 read_endpoint 调用。`,
          );
        }
        ctx.ensureReady();
        const result = await ctx.api.execute(endpoint, {
          pathParams,
          query,
          body,
          idempotencyKey,
          signal,
        });
        return formatJson({
          status: result.status,
          endpoint_id: endpoint.id,
          name: endpoint.name,
          idempotency_key: result.idempotencyKey,
          data: result.data,
        });
      },
    ),
  ];

  // 工具名与 TOOL_NAMES 保持一致（构建 / 测试都核对）。
  const names = tools.map((tool) => tool.name);
  if (names.join(',') !== TOOL_NAMES.join(',')) {
    throw new Error(`工具清单与 TOOL_NAMES 不一致：${names.join(',')}`);
  }
  return tools;
}
