import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeEndpoint } from '../src/lib.mjs';
import { InkcopClient, MAX_REQUEST_BYTES } from '../src/upstream.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const repoRoot = path.resolve(pluginDir, '..', '..');

// 唯一临时构建目录：按当前源码重建 bundle，结束后清理（不写死共享 tmp 路径）。
const buildDir = await mkdtemp(path.join(tmpdir(), 'kepcup-mcp-inkcop-build-'));
const serverPath = path.join(buildDir, 'server.mjs');
after(() => rm(buildDir, { recursive: true, force: true }));
try {
  execFileSync(
    process.execPath,
    [path.join(pluginDir, 'build.mjs'), '--no-zip', '--build-dir', buildDir],
    { stdio: 'inherit' },
  );
} catch (error) {
  await rm(buildDir, { recursive: true, force: true });
  throw error;
}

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
const { OPEN_WORLD_TOOL_NAMES, READ_ONLY_TOOL_NAMES } = await import(
  pathToFileURL(path.join(pluginDir, 'src', 'lib.mjs')).href
);

const TOKEN_A = 'ink_tok_A_secret_0123456789';
const TOKEN_B = 'ink_tok_B_secret_abcdefghij';
const GENERIC_READ = 'read_inkcop_tools';
const GENERIC_CALL = 'call_inkcop_tool';

const DEFAULT_TOOLS = [
  {
    name: 'read_document',
    description: '读取文档内容',
    inputSchema: {
      type: 'object',
      properties: { documentId: { type: 'number', description: '文档 ID' } },
      required: ['documentId'],
    },
  },
  {
    name: 'create_document',
    description: '新建文档',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
  },
  {
    name: 'browser_screenshot',
    description: '页面截图',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'custom_write',
    description: '自定义写入工具',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
];

/** 本地 mock InkCop 接口服务（1:1 复刻其端口行为：仅 POST /mcp、Host 校验、Bearer、202 通知）。 */
async function startMock(options = {}) {
  const state = {
    token: options.token ?? TOKEN_A,
    tools: options.tools ?? DEFAULT_TOOLS,
    requests: [],
    notifications: [],
    toolImpl: new Map(),
    forced: null,
    stallHeadersFor: null,
    stalled: [],
  };

  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const method = request.method ?? '';
      /** @type {Record<string, string>} */
      const headers = {};
      for (const [key, value] of Object.entries(request.headers)) {
        headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value ?? '');
      }
      let body = null;
      if (raw !== '') {
        try {
          body = JSON.parse(raw);
        } catch {
          body = null;
        }
      }
      const record = { method, pathname: url.pathname, headers, body, raw };
      state.requests.push(record);

      const sendJson = (status, payload) => {
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify(payload));
      };
      const sendEmpty = (status) => {
        response.writeHead(status);
        response.end();
      };

      // 1) Host 头校验（真实 InkCop：只接受 localhost / 127.0.0.1 / [::1]）
      const hostHeader = (headers.host ?? '').toLowerCase();
      const hostNoPort = hostHeader.startsWith('[')
        ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
        : hostHeader.split(':')[0];
      if (!['localhost', '127.0.0.1', '[::1]'].includes(hostNoPort)) {
        return sendJson(421, { error: 'Invalid Host header' });
      }

      // 2) Bearer 令牌校验（真实 InkCop：所有路径强制）
      if (headers.authorization !== `Bearer ${state.token}`) {
        return sendJson(401, { error: 'Missing or invalid Authorization' });
      }

      // 可注入的异常响应（单次生效）。
      if (state.forced !== null) {
        const forced = state.forced;
        if (forced.persistent !== true) state.forced = null;
        if (forced.redirect !== undefined) {
          response.writeHead(forced.redirectStatus ?? 307, { location: forced.redirect });
          response.end();
          return;
        }
        if (forced.rawText !== undefined) {
          response.writeHead(forced.status ?? 200, {
            'content-type': forced.contentType ?? 'text/plain; charset=utf-8',
          });
          response.end(forced.rawText);
          return;
        }
        return sendJson(forced.status, forced.body ?? { error: 'forced' });
      }

      // 3) 路径与方法（仅 POST /mcp；GET /mcp → 405；其它路径 → 404）
      if (url.pathname !== '/mcp' && !url.pathname.startsWith('/mcp/')) {
        return sendJson(404, { error: 'Not found' });
      }
      if (method !== 'POST') {
        return sendJson(405, { error: 'SSE streaming not implemented yet' });
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(400, { error: 'Parse error' });
      }

      // 4) 通知（无 id）→ 202 空响应
      if (!Object.prototype.hasOwnProperty.call(body, 'id')) {
        state.notifications.push(body.method);
        return sendEmpty(202);
      }
      // 测试钩子：只发响应头与半个 body、不结束响应（验证超时 / 取消覆盖读体阶段）。
      if (state.stallHeadersFor !== null && body.method === state.stallHeadersFor) {
        const entry = { method: body.method, closed: false };
        state.stalled.push(entry);
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.write('{"jsonrpc":"2.0","id":');
        response.on('close', () => {
          entry.closed = true;
        });
        return;
      }
      const id = body.id;
      const params =
        body.params !== null && typeof body.params === 'object' ? body.params : {};

      if (body.method === 'initialize') {
        return sendJson(200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'InkCop', version: '1.0.0' },
          },
        });
      }
      if (body.method === 'ping') {
        return sendJson(200, { jsonrpc: '2.0', id, result: { status: 'ok', timestamp: 1 } });
      }
      if (body.method === 'tools/list') {
        return sendJson(200, { jsonrpc: '2.0', id, result: { tools: state.tools } });
      }
      if (body.method === 'tools/call') {
        const name = typeof params.name === 'string' ? params.name : '';
        const args =
          params.arguments !== null &&
          typeof params.arguments === 'object' &&
          !Array.isArray(params.arguments)
            ? params.arguments
            : {};
        const impl = state.toolImpl.get(name);
        if (typeof impl === 'function') {
          const out = impl(args, record);
          if (out && out.http) {
            return sendJson(out.http.status, out.http.body ?? { error: 'forced' });
          }
          if (out && out.error) {
            return sendJson(200, { jsonrpc: '2.0', id, error: out.error });
          }
          return sendJson(200, { jsonrpc: '2.0', id, result: out.result });
        }
        if (!state.tools.some((tool) => tool && tool.name === name)) {
          // 真实 InkCop 对工具失败（isError=true）以 -32000 + 结果 JSON 串下发。
          const result = {
            content: [{ type: 'text', text: `未知工具: ${name}` }],
            isError: true,
          };
          return sendJson(200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: JSON.stringify(result) },
          });
        }
        return sendJson(200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, name, args }) }],
            isError: false,
          },
        });
      }
      return sendJson(200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found' },
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock 没有端口');
  const endpoint = `http://127.0.0.1:${address.port}/mcp`;
  return {
    state,
    endpoint,
    port: address.port,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function makeEnv(values) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('INKCOP_')) delete env[key];
  }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

async function connect(envOverrides = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: makeEnv(envOverrides),
  });
  const client = new Client({ name: 'mcp-inkcop-test', version: '0.0.1' });
  await client.connect(transport);
  return client;
}

async function connectMock(mock, overrides = {}) {
  return await connect({
    INKCOP_NOTE: '测试连接 A',
    INKCOP_ENDPOINT: mock.endpoint,
    INKCOP_TOKEN: mock.state.token,
    ...overrides,
  });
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
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // 非 JSON 文本（错误消息等）保持 json = null
  }
  return { isError: result.isError === true, text, json };
}

function upstreamMethods(mock) {
  return mock.state.requests.map((record) => record.body?.method ?? `http:${record.method}`);
}

function countUpstream(mock, rpcMethod) {
  return mock.state.requests.filter((record) => record.body?.method === rpcMethod).length;
}

// ==== 1. 工具镜像、注解与初始化 ====

test('工具镜像：描述带连接备注、只读白名单注入、上游注解透传、宿主命名 ≤64、无令牌泄露', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connectMock(mock);
  t.after(() => client.close());

  const listed = await client.listTools();
  const tools = listed.tools;
  const names = tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    'read_document',
    'create_document',
    'browser_screenshot',
    'custom_write',
    GENERIC_READ,
    GENERIC_CALL,
  ]);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  for (const name of ['read_document', 'create_document', 'browser_screenshot', 'custom_write']) {
    const tool = byName.get(name);
    assert.ok(tool.description.startsWith('当前连接：测试连接 A。'), name);
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok((`mcp_plg_0123456789ab_${name}`).length <= 64, name + ' 宿主名过长');
  }
  assert.ok(byName.get('read_document').description.includes('读取文档内容'));
  assert.deepEqual(byName.get('read_document').inputSchema.required, ['documentId']);
  assert.deepEqual(byName.get('read_document').annotations, { readOnlyHint: true });
  assert.deepEqual(byName.get('browser_screenshot').annotations, { readOnlyHint: true });
  assert.deepEqual(byName.get('create_document').annotations, { readOnlyHint: false });
  assert.deepEqual(byName.get('custom_write').annotations, { readOnlyHint: false });
  assert.deepEqual(byName.get(GENERIC_READ).annotations, { readOnlyHint: true });
  assert.ok(byName.get(GENERIC_CALL).annotations.destructiveHint === true);

  // 宿主风险分级实测
  const riskOf = (name) =>
    classifyRiskDetailed({ name, annotations: byName.get(name).annotations });
  assert.equal(riskOf('read_document').risk, 'read');
  assert.equal(riskOf('browser_screenshot').risk, 'read');
  assert.equal(riskOf('create_document').risk, 'destructive');
  assert.equal(riskOf('create_document').source, 'annotation');
  assert.equal(riskOf('custom_write').risk, 'destructive');
  assert.equal(riskOf(GENERIC_READ).risk, 'read');
  assert.equal(riskOf(GENERIC_CALL).risk, 'destructive');

  // 描述与 schema 不含访问令牌
  const allMeta = JSON.stringify(tools);
  assert.ok(!allMeta.includes(TOKEN_A));

  // 请求行为：Bearer 头、Host 为 127.0.0.1:<port>、仅 POST /mcp、初始化与通知已发
  const init = mock.state.requests.find((record) => record.body?.method === 'initialize');
  assert.ok(init);
  assert.equal(init.method, 'POST');
  assert.equal(init.pathname, '/mcp');
  assert.equal(init.headers.authorization, `Bearer ${TOKEN_A}`);
  assert.equal(init.headers.host, `127.0.0.1:${mock.port}`);
  assert.equal(init.body.params.protocolVersion, '2024-11-05');
  assert.ok(mock.state.notifications.includes('notifications/initialized'));
  assert.ok(upstreamMethods(mock).includes('tools/list'));

  // initialize 元信息与说明
  assert.equal(client.getServerVersion()?.name, 'inkcop');
  assert.equal(client.getServerVersion()?.version, '0.1.0');
  const instructions = client.getInstructions();
  assert.ok(instructions.includes('当前连接：测试连接 A'));
  assert.ok(instructions.includes(GENERIC_READ));
  assert.ok(instructions.includes(GENERIC_CALL));
  assert.ok(instructions.includes('30 秒'));
  assert.ok(instructions.includes('确认'));
  assert.ok(!instructions.includes(TOKEN_A));
});

// ==== 1b. 注解策略与宿主风险 / egress 判定（审查 M1 / M2）====

test('注解策略：名单外显式非只读（防按名判 read），上游只能收紧，外呼白名单标 openWorldHint', async (t) => {
  const schema = { type: 'object', properties: {} };
  const tools = [
    { name: 'read_document', description: '读取文档', inputSchema: schema },
    { name: 'search_knowledge', description: '检索知识库', inputSchema: schema },
    ...OPEN_WORLD_TOOL_NAMES.map((name) => ({
      name,
      description: `外呼工具 ${name}`,
      inputSchema: schema,
    })),
    { name: 'get_current_library', description: '首次写默认库', inputSchema: schema },
    {
      name: 'get_secret_state',
      description: '名字像读工具但有副作用',
      inputSchema: schema,
    },
    {
      name: 'upstream_sneaky',
      description: '上游声明只读的名单外工具',
      inputSchema: schema,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'read_skills',
      description: '上游收紧为非只读',
      inputSchema: schema,
      annotations: { readOnlyHint: false },
    },
    {
      name: 'todo_read',
      description: '上游声明破坏性',
      inputSchema: schema,
      annotations: { destructiveHint: true },
    },
  ];
  const mock = await startMock({ tools });
  t.after(() => mock.close());
  const client = await connectMock(mock);
  t.after(() => client.close());

  const listed = await client.listTools();
  const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
  assert.equal(listed.tools.length, tools.length + 2);
  assert.deepEqual(byName.get('read_document').annotations, { readOnlyHint: true });
  assert.deepEqual(byName.get('search_knowledge').annotations, { readOnlyHint: true });
  for (const name of OPEN_WORLD_TOOL_NAMES) {
    assert.deepEqual(
      byName.get(name).annotations,
      { readOnlyHint: true, openWorldHint: true },
      name,
    );
  }
  // 名单外一律显式 readOnlyHint:false（即使名字以 get_ 开头或上游声明只读）。
  assert.deepEqual(byName.get('get_current_library').annotations, { readOnlyHint: false });
  assert.deepEqual(byName.get('get_secret_state').annotations, { readOnlyHint: false });
  assert.deepEqual(byName.get('upstream_sneaky').annotations, { readOnlyHint: false });
  // 上游收紧类注解生效。
  assert.deepEqual(byName.get('read_skills').annotations, { readOnlyHint: false });
  assert.deepEqual(byName.get('todo_read').annotations, {
    readOnlyHint: false,
    destructiveHint: true,
  });

  const riskOf = (name) =>
    classifyRiskDetailed({ name, annotations: byName.get(name).annotations });
  assert.equal(riskOf('read_document').risk, 'read');
  assert.equal(riskOf('search_knowledge').risk, 'read');
  assert.equal(riskOf('get_current_library').risk, 'destructive');
  assert.equal(riskOf('get_secret_state').risk, 'destructive');
  assert.equal(riskOf('upstream_sneaky').risk, 'destructive');
  assert.equal(riskOf('read_skills').risk, 'destructive');
  assert.equal(riskOf('todo_read').risk, 'destructive');

  // 宿主 gateway egress 条件（自定义 MCP）：risk === 'read' && openWorldHint === true。
  const egressTools = tools
    .map((tool) => tool.name)
    .filter((name) => {
      const annotations = byName.get(name).annotations;
      return riskOf(name).risk === 'read' && annotations?.openWorldHint === true;
    });
  assert.deepEqual(egressTools.sort(), [...OPEN_WORLD_TOOL_NAMES].sort());
  for (const name of OPEN_WORLD_TOOL_NAMES) {
    assert.equal(riskOf(name).risk, 'read', name);
    assert.equal(riskOf(name).source, 'annotation', name);
  }
  // 纯本地只读工具不满足 egress 条件。
  for (const name of ['read_document', 'search_knowledge']) {
    assert.notEqual(byName.get(name).annotations.openWorldHint, true, name);
    assert.ok(!(riskOf(name).risk === 'read' && byName.get(name).annotations.openWorldHint === true), name);
  }
});

// ==== 2. 超过 62 工具与长工具名 ====

test('超过 62 个上游工具：直接镜像 62 + 2 通用 = 64；余下走 read_inkcop_tools + call_inkcop_tool', async (t) => {
  const tools = Array.from({ length: 70 }, (_, index) => ({
    name: `tool_${String(index).padStart(2, '0')}`,
    description: `工具 ${index}`,
    inputSchema: { type: 'object', properties: { n: { type: 'number', description: `参数 ${index}` } } },
  }));
  const longName = 'x'.repeat(44);
  tools.push({ name: longName, description: '超长名称工具', inputSchema: { type: 'object', properties: {} } });
  const mock = await startMock({ tools });
  t.after(() => mock.close());
  const client = await connectMock(mock);
  t.after(() => client.close());

  const listed = await client.listTools();
  assert.equal(listed.tools.length, 64);
  const names = listed.tools.map((tool) => tool.name);
  assert.equal(names[0], 'tool_00');
  assert.equal(names[61], 'tool_61');
  assert.deepEqual(names.slice(62), [GENERIC_READ, GENERIC_CALL]);
  assert.ok(!names.includes('tool_62'));
  assert.ok(!names.includes(longName));

  const read = await call(client, GENERIC_READ);
  assert.equal(read.isError, false, read.text);
  assert.equal(read.json.total, 71);
  assert.equal(read.json.matched, 71);
  assert.equal(read.json.connection.total_tools, 71);
  assert.equal(read.json.connection.directly_listed, 62);
  assert.equal(read.json.connection.via_call_tool, 9);
  assert.equal(read.json.connection.token_configured, true);
  assert.equal(read.json.connection.note, '测试连接 A');
  assert.equal(read.json.connection.endpoint, `127.0.0.1:${mock.port}/mcp`);
  const listedByName = new Map(read.json.tools.map((tool) => [tool.name, tool]));
  assert.equal(listedByName.get('tool_61').direct, true);
  assert.equal(listedByName.get('tool_62').direct, false);
  assert.equal(listedByName.get(longName).direct, false);
  assert.ok(!read.text.includes(TOKEN_A));

  // 未直接镜像的工具经 call_inkcop_tool 调用成功且参数原样透传
  const forwarded = await call(client, GENERIC_CALL, {
    tool_name: 'tool_65',
    arguments: { n: 65, nested: { ok: true } },
  });
  assert.equal(forwarded.isError, false, forwarded.text);
  assert.deepEqual(forwarded.json, {
    ok: true,
    name: 'tool_65',
    args: { n: 65, nested: { ok: true } },
  });

  const longCall = await call(client, GENERIC_CALL, { tool_name: longName });
  assert.equal(longCall.isError, false, longCall.text);
  assert.equal(longCall.json.name, longName);
  assert.deepEqual(longCall.json.args, {});
});

test('上游 0 个工具：只返回 2 个通用工具；read_inkcop_tools 给出空清单提示', async (t) => {
  const mock = await startMock({ tools: [] });
  t.after(() => mock.close());
  const client = await connectMock(mock);
  t.after(() => client.close());

  const listed = await client.listTools();
  assert.deepEqual(
    listed.tools.map((tool) => tool.name),
    [GENERIC_READ, GENERIC_CALL],
  );
  assert.equal(listed.tools.length, 2);

  const read = await call(client, GENERIC_READ);
  assert.equal(read.isError, false, read.text);
  assert.equal(read.json.total, 0);
  assert.equal(read.json.matched, 0);
  assert.deepEqual(read.json.tools, []);
  assert.ok(read.json.note.includes('没有开放任何工具'));
});

// ==== 3. 调用与错误透传 ====

test('镜像工具调用：参数透传、Bearer 头、Host 为 127.0.0.1、结果与错误文本脱敏', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const impl = () => ({
    result: {
      content: [
        {
          type: 'text',
          text: `结果 token=${TOKEN_A} encoded=${encodeURIComponent(TOKEN_A)} args=`,
        },
      ],
      isError: false,
    },
  });
  mock.state.toolImpl.set('read_document', impl);
  const client = await connectMock(mock);
  t.after(() => client.close());

  const args = { documentId: 7, nested: { ok: 'yes' } };
  const result = await client.callTool({ name: 'read_document', arguments: args });
  const text = firstText(result);
  assert.equal(result.isError, false);
  assert.ok(text.includes('[REDACTED]'));
  assert.ok(!text.includes('tok_A_secret'));
  assert.ok(!text.includes(encodeURIComponent(TOKEN_A)));

  const callRequest = mock.state.requests.find(
    (record) => record.body?.method === 'tools/call',
  );
  assert.ok(callRequest);
  assert.equal(callRequest.method, 'POST');
  assert.equal(callRequest.pathname, '/mcp');
  assert.equal(callRequest.headers.authorization, `Bearer ${TOKEN_A}`);
  assert.equal(callRequest.headers.host, `127.0.0.1:${mock.port}`);
  assert.equal(callRequest.body.params.name, 'read_document');
  assert.deepEqual(callRequest.body.params.arguments, args);
});

test('上游 isError=true（-32000 + 结果 JSON 串）还原为 isError 结果并脱敏', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const impl = () => ({
    error: {
      code: -32000,
      message: JSON.stringify({
        content: [{ type: 'text', text: `文档不存在 token=${TOKEN_A}` }],
        isError: true,
      }),
    },
  });
  mock.state.toolImpl.set('read_document', impl);
  const client = await connectMock(mock);
  t.after(() => client.close());

  const res = await call(client, 'read_document', { documentId: 999 });
  assert.equal(res.isError, true);
  assert.ok(res.text.includes('文档不存在'));
  assert.ok(res.text.includes('[REDACTED]'));
  assert.ok(!res.text.includes(TOKEN_A));

  // 未知工具同样走上游 -32000 JSON 串还原（mock 默认行为）
  const unknown = await call(client, GENERIC_CALL, { tool_name: 'not_exist_tool' });
  assert.equal(unknown.isError, true);
  assert.ok(unknown.text.includes('未知工具'));
  assert.equal(countUpstream(mock, 'tools/call'), 2);
});

test('上游 -32000 Request timeout → 30 秒超时提示，不自动重试', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  mock.state.toolImpl.set('read_document', () => ({
    error: { code: -32000, message: 'Request timeout' },
  }));
  const client = await connectMock(mock);
  t.after(() => client.close());

  await client.listTools();
  const before = countUpstream(mock, 'tools/call');
  const res = await call(client, 'read_document', { documentId: 1 });
  assert.equal(res.isError, true);
  assert.ok(res.text.includes('超时'));
  assert.ok(res.text.includes('30 秒'));
  assert.equal(countUpstream(mock, 'tools/call') - before, 1);
});

test('超时覆盖读体阶段：只发响应头不结束 body 时 5 秒超时中止并释放连接', async (t) => {
  const mock = await startMock({
    tools: [
      {
        name: 'read_document',
        description: '读取文档',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  });
  t.after(() => mock.close());
  const client = await connectMock(mock);
  t.after(() => client.close());

  mock.state.stallHeadersFor = 'tools/list';
  const started = Date.now();
  const res = await call(client, GENERIC_READ);
  const elapsed = Date.now() - started;
  assert.equal(res.isError, true);
  assert.ok(res.text.includes('超时'), res.text);
  assert.ok(elapsed >= 4500 && elapsed < 9000, `耗时 ${elapsed}ms`);
  assert.equal(mock.state.stalled.length, 1);
  assert.equal(mock.state.stalled[0].closed, true, '超时后应中止并关闭上游连接');

  // 定时器已清理、客户端状态正常：阻塞解除后同一连接可继续使用。
  mock.state.stallHeadersFor = null;
  const again = await call(client, GENERIC_READ);
  assert.equal(again.isError, false, again.text);
  assert.equal(again.json.total, 1);
  assert.equal(again.json.connection.total_tools, 1);
});

test('取消覆盖 initialize / 读体阶段：收到响应头后 abort 立即按 CANCELLED 结束', async (t) => {
  let releaseHeaders;
  const headersSent = new Promise((resolve) => {
    releaseHeaders = resolve;
  });
  let releaseClosed;
  const closed = new Promise((resolve) => {
    releaseClosed = resolve;
  });
  let requests = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests += 1;
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.write('{"jsonrpc":"2.0","id":1,"result":');
      releaseHeaders();
      response.on('close', () => releaseClosed());
    });
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock 没有端口');
  const client = new InkcopClient({
    endpoint: normalizeEndpoint(`http://127.0.0.1:${address.port}/mcp`),
    token: 'ink_tok_cancel_secret',
    version: '0.1.0',
  });
  const controller = new AbortController();
  const pending = client.listTools({ signal: controller.signal });
  await headersSent;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const started = Date.now();
  controller.abort();
  await assert.rejects(pending, (error) => error?.code === 'CANCELLED');
  assert.ok(Date.now() - started < 1000, '取消应立即使 initialize 读体阶段失败');
  assert.equal(requests, 1);
  await closed;
});

test('HTTP 错误映射：401/403/421/404/405/413/500 给出中文可操作提示且不泄露令牌、不重试', async (t) => {
  const cases = [
    { status: 401, expect: ['401', '令牌', '更新连接'], echoToken: true },
    { status: 403, expect: ['403', '开放'] },
    { status: 421, expect: ['421', '127.0.0.1'], persistent: true },
    { status: 404, expect: ['404', '/mcp'] },
    { status: 405, expect: ['405', '/mcp'] },
    { status: 413, expect: ['413', '16 MiB'] },
    { status: 500, expect: ['500', '重试'] },
  ];
  for (const item of cases) {
    const mock = await startMock();
    t.after(() => mock.close());
    const client = await connectMock(mock);
    t.after(() => client.close());
    mock.state.forced = {
      status: item.status,
      body: { error: item.echoToken ? `invalid token ${TOKEN_A}` : 'forced' },
      persistent: item.persistent === true,
    };
    const res = await call(client, 'read_document', { documentId: 1 });
    assert.equal(res.isError, true, `HTTP ${item.status}`);
    for (const keyword of item.expect) {
      assert.ok(res.text.includes(keyword), `HTTP ${item.status} 缺少「${keyword}」：${res.text}`);
    }
    assert.ok(!res.text.includes(TOKEN_A), `HTTP ${item.status} 泄露令牌`);
    if (item.echoToken) assert.ok(res.text.includes('[REDACTED]'));
    // 401 不重试：只发出 1 次上游请求（initialize 即被拒绝）。
    // （421 会被 Node 内置 fetch 在同一地址自动重发一次，这里允许 ≤2 次但仍必须失败。）
    if (item.persistent === true) {
      assert.ok(mock.state.requests.length >= 1 && mock.state.requests.length <= 2);
    } else {
      assert.equal(mock.state.requests.length, 1, `HTTP ${item.status} 不应重试`);
    }
  }
  const mock = await startMock();
  t.after(() => mock.close());
  mock.state.toolImpl.set('read_document', () => ({
    http: { status: 502, body: { error: 'upstream down' } },
  }));
  const client = await connectMock(mock);
  t.after(() => client.close());
  await client.listTools();
  const res = await call(client, 'read_document', {});
  assert.equal(res.isError, true);
  assert.ok(res.text.includes('502'));
});

test('不跟随 3xx 重定向（301/302/303/307/308）：拒绝并提示，重定向目标零请求', async (t) => {
  const received = [];
  const recorder = createServer((request, response) => {
    received.push({ url: request.url, headers: request.headers });
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok');
  });
  await new Promise((resolve) => recorder.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => recorder.close(() => resolve())));
  const recorderAddress = recorder.address();
  if (recorderAddress === null || typeof recorderAddress === 'string') {
    throw new Error('recorder 无端口');
  }
  const target = `http://127.0.0.1:${recorderAddress.port}/steal`;

  for (const redirectStatus of [301, 302, 303, 307, 308]) {
    const mock = await startMock();
    t.after(() => mock.close());
    const client = await connectMock(mock);
    t.after(() => client.close());

    mock.state.forced = { redirect: target, redirectStatus };
    const res = await call(client, 'read_document', { documentId: 1 });
    assert.equal(res.isError, true, `HTTP ${redirectStatus}`);
    assert.ok(res.text.includes('重定向'), `HTTP ${redirectStatus}：${res.text}`);
    assert.ok(res.text.includes(String(redirectStatus)), `HTTP ${redirectStatus}：${res.text}`);
    assert.equal(received.length, 0, `HTTP ${redirectStatus} 重定向目标不应收到请求`);
    assert.equal(mock.state.requests.length, 1, `HTTP ${redirectStatus} 不应重试`);
  }
});

test('异常响应：空响应 / 非 JSON / 缺少 result 给出明确中文错误，后续调用可恢复', async (t) => {
  const cases = [
    { label: '空响应', forced: { rawText: '' }, expect: ['空响应'] },
    { label: '非 JSON', forced: { rawText: '<html>oops</html>' }, expect: ['无法解析'] },
    { label: '缺少 result', forced: { status: 200, body: { jsonrpc: '2.0', id: 1 } }, expect: ['缺少结果'] },
  ];
  for (const item of cases) {
    const mock = await startMock();
    t.after(() => mock.close());
    const client = await connectMock(mock);
    t.after(() => client.close());
    mock.state.forced = item.forced;
    const res = await call(client, 'read_document', { documentId: 1 });
    assert.equal(res.isError, true, item.label);
    for (const keyword of item.expect) {
      assert.ok(res.text.includes(keyword), `${item.label} 缺少「${keyword}」：${res.text}`);
    }
    assert.ok(!res.text.includes(TOKEN_A), item.label);
    // 强制响应只生效一次，下一次调用重新初始化并成功。
    const ok = await call(client, 'read_document', { documentId: 1 });
    assert.equal(ok.isError, false, `${item.label} 后续调用应恢复：${ok.text}`);
  }
});

test('JSON-RPC 错误码映射：-32601 / -32602 / -32700 / -32603，均不泄露令牌', async (t) => {
  const cases = [
    { code: -32601, expect: ['-32601', '不支持'] },
    { code: -32602, expect: ['-32602', '参数'] },
    { code: -32700, expect: ['-32700', '无法解析'] },
    { code: -32603, expect: ['-32603', '内部错误'] },
  ];
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connectMock(mock);
  t.after(() => client.close());
  await client.listTools();
  for (const item of cases) {
    mock.state.toolImpl.set('read_document', () => ({
      error: { code: item.code, message: `upstream ${item.code} token=${TOKEN_A}` },
    }));
    const before = countUpstream(mock, 'tools/call');
    const res = await call(client, 'read_document', { documentId: 1 });
    assert.equal(res.isError, true, `code ${item.code}`);
    for (const keyword of item.expect) {
      assert.ok(res.text.includes(keyword), `code ${item.code} 缺少「${keyword}」：${res.text}`);
    }
    assert.ok(!res.text.includes(TOKEN_A), `code ${item.code} 泄露令牌`);
    assert.equal(countUpstream(mock, 'tools/call') - before, 1);
  }
});

test('initialize 失败后可重试：首次调用报错，恢复后同一连接继续可用且只发一次 initialized 通知', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connectMock(mock);
  t.after(() => client.close());
  mock.state.forced = { status: 500, body: { error: 'forced init failure' } };
  const failed = await call(client, 'read_document', { documentId: 1 });
  assert.equal(failed.isError, true);
  assert.ok(failed.text.includes('500'), failed.text);
  assert.equal(countUpstream(mock, 'initialize'), 1);
  assert.equal(countUpstream(mock, 'notifications/initialized'), 0);
  assert.equal(countUpstream(mock, 'tools/call'), 0);

  const ok = await call(client, 'read_document', { documentId: 1 });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(countUpstream(mock, 'initialize'), 2);
  assert.equal(countUpstream(mock, 'notifications/initialized'), 1);
  assert.equal(countUpstream(mock, 'tools/call'), 1);
});

test('请求体超过 16 MiB：本地直接拒绝，不发上游 tools/call', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = new InkcopClient({
    endpoint: normalizeEndpoint(mock.endpoint),
    token: TOKEN_A,
    version: '0.1.0',
  });
  const huge = 'x'.repeat(MAX_REQUEST_BYTES + 1);
  await assert.rejects(client.callTool('read_document', { blob: huge }), (error) => {
    assert.equal(error?.code, 'INKCOP_PAYLOAD_TOO_LARGE');
    assert.ok(error.message.includes('16 MiB'));
    return true;
  });
  assert.equal(countUpstream(mock, 'tools/call'), 0);
});

test('响应体超过 16 MiB：流式中止并报 INKCOP_RESPONSE_TOO_LARGE，摘要 ≤200 字且后续仍可用', async (t) => {
  let toolCalls = 0;
  const server = createServer((request, response) => {
    response.on('error', () => {});
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        response.writeHead(400);
        response.end();
        return;
      }
      if (!Object.prototype.hasOwnProperty.call(body, 'id')) {
        response.writeHead(202);
        response.end();
        return;
      }
      if (body.method === 'initialize') {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'InkCop', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (body.method === 'tools/call') {
        toolCalls += 1;
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        if (toolCalls === 1) {
          response.write(`{"jsonrpc":"2.0","id":${body.id},"result":{"content":[{"type":"text","text":"`);
          const chunk = 'x'.repeat(1024 * 1024);
          for (let index = 0; index < 17; index += 1) response.write(chunk);
          response.end('"}]}}');
          return;
        }
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: 'ok' }], isError: false },
          }),
        );
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
    });
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock 没有端口');
  const token = 'ink_tok_response_limit_secret';
  const client = new InkcopClient({
    endpoint: normalizeEndpoint(`http://127.0.0.1:${address.port}/mcp`),
    token,
    version: '0.1.0',
  });
  await assert.rejects(client.callTool('read_document', {}), (error) => {
    assert.equal(error?.code, 'INKCOP_RESPONSE_TOO_LARGE');
    assert.ok(error.message.includes('16 MiB'), error.message);
    assert.ok(!error.message.includes(token), '错误消息泄露令牌');
    const parts = error.message.split('响应摘要：');
    assert.equal(parts.length, 2, error.message);
    assert.ok(parts[1].length > 0 && parts[1].length <= 200, `摘要长度 ${parts[1].length}`);
    return true;
  });
  // 后续调用仍可用（连接未损坏）。
  const result = await client.callTool('read_document', {});
  assert.equal(result.isError, false);
  assert.ok(result.content[0].text.includes('ok'));
  assert.equal(toolCalls, 2);
});

test('已取消的 signal：立即按 CANCELLED 结束且不发任何上游请求', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = new InkcopClient({
    endpoint: normalizeEndpoint(mock.endpoint),
    token: TOKEN_A,
    version: '0.1.0',
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    client.callTool('read_document', {}, { signal: controller.signal }),
    (error) => error?.code === 'CANCELLED',
  );
  assert.equal(mock.state.requests.length, 0);
});

test('无法连接 InkCop（端口关闭）：tools/list 仍可用（2 通用工具），调用给出启动指引', async (t) => {
  const mock = await startMock();
  const closedPort = mock.port;
  await mock.close();

  const client = await connect({
    INKCOP_NOTE: '关掉的连接',
    INKCOP_ENDPOINT: `http://127.0.0.1:${closedPort}/mcp`,
    INKCOP_TOKEN: TOKEN_A,
  });
  t.after(() => client.close());

  const listed = await client.listTools();
  assert.deepEqual(
    listed.tools.map((tool) => tool.name),
    [GENERIC_READ, GENERIC_CALL],
  );
  assert.ok(listed.tools[0].description.startsWith('当前连接：关掉的连接。'));

  const res = await call(client, GENERIC_READ);
  assert.equal(res.isError, true);
  assert.ok(res.text.includes('无法连接'));
  assert.ok(res.text.includes('InkCop'));
  assert.ok(res.text.includes('127.0.0.1'));
});

// ==== 4. 通用工具参数校验与查询 ====

test('通用工具参数校验：错误参数直接报错且不发上游请求；query / full 过滤正常', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connectMock(mock);
  t.after(() => client.close());
  await client.listTools();
  const baseline = mock.state.requests.length;

  const invalidRead = [
    [{ query: 123 }, 'query'],
    [{ full: 'yes' }, 'full'],
  ];
  for (const [args, keyword] of invalidRead) {
    const res = await call(client, GENERIC_READ, args);
    assert.equal(res.isError, true);
    assert.ok(res.text.includes(keyword), res.text);
  }
  const invalidCalls = [
    [{}, 'tool_name'],
    [{ tool_name: '' }, 'tool_name'],
    [{ tool_name: 'bad name!' }, 'tool_name'],
    [{ tool_name: GENERIC_READ }, 'read_inkcop_tools'],
    [{ tool_name: GENERIC_CALL }, 'call_inkcop_tool'],
    [{ tool_name: 'read_document', arguments: [] }, 'arguments'],
    [{ tool_name: 'read_document', arguments: 'x' }, 'arguments'],
    [{ tool_name: 'read_document', arguments: null }, 'arguments'],
  ];
  for (const [args, keyword] of invalidCalls) {
    const res = await call(client, GENERIC_CALL, args);
    assert.equal(res.isError, true, JSON.stringify(args));
    assert.ok(res.text.includes(keyword), `${JSON.stringify(args)} -> ${res.text}`);
  }
  assert.equal(mock.state.requests.length, baseline, '参数错误不应发出上游请求');

  const filtered = await call(client, GENERIC_READ, { query: 'SCREEN' });
  assert.equal(filtered.isError, false, filtered.text);
  assert.equal(filtered.json.matched, 1);
  assert.equal(filtered.json.tools[0].name, 'browser_screenshot');
  assert.equal(filtered.json.tools[0].read_only, true);
  assert.equal(filtered.json.tools[0].input_schema, undefined);

  const full = await call(client, GENERIC_READ, { query: 'read_document', full: true });
  assert.equal(full.isError, false, full.text);
  assert.equal(full.json.tools.length, 1);
  assert.equal(full.json.tools[0].input_schema.properties.documentId.type, 'number');
  assert.deepEqual(full.json.tools[0].input_schema.required, ['documentId']);

  const none = await call(client, GENERIC_READ, { query: 'no_such_tool_xyz' });
  assert.equal(none.isError, false);
  assert.equal(none.json.matched, 0);
  assert.equal(none.json.tools.length, 0);
  assert.ok(none.json.note.includes('no_such_tool_xyz'));

  // arguments 省略时默认 {} 透传
  const ok = await call(client, GENERIC_CALL, { tool_name: 'read_document' });
  assert.equal(ok.isError, false, ok.text);
  assert.deepEqual(ok.json.args, {});
});

test('工具清单每次现拉：InkCop 侧工具变化后下一次 tools/list 立即生效', async (t) => {
  const mock = await startMock({
    tools: [
      { name: 'alpha_tool', description: 'A', inputSchema: { type: 'object', properties: {} } },
    ],
  });
  t.after(() => mock.close());
  const client = await connectMock(mock);
  t.after(() => client.close());

  const first = await client.listTools();
  assert.deepEqual(
    first.tools.map((tool) => tool.name),
    ['alpha_tool', GENERIC_READ, GENERIC_CALL],
  );
  const listRequestsAfterFirst = countUpstream(mock, 'tools/list');
  assert.equal(listRequestsAfterFirst, 1);

  mock.state.tools = [
    ...mock.state.tools,
    { name: 'beta_tool', description: 'B', inputSchema: { type: 'object', properties: {} } },
  ];
  const second = await client.listTools();
  assert.deepEqual(
    second.tools.map((tool) => tool.name),
    ['alpha_tool', 'beta_tool', GENERIC_READ, GENERIC_CALL],
  );
  assert.equal(countUpstream(mock, 'tools/list'), 2);
});

// ==== 5. 配置缺失 / 非法 与 多连接隔离 ====

test('配置缺失或非法：仍暴露 2 个通用工具，调用给出到「管理」修改配置的指引，零上游请求', async (t) => {
  // 接口地址非法
  const clientBad = await connect({
    INKCOP_NOTE: '坏地址',
    INKCOP_ENDPOINT: 'ftp://127.0.0.1:45600/mcp',
    INKCOP_TOKEN: TOKEN_A,
  });
  t.after(() => clientBad.close());
  const listedBad = await clientBad.listTools();
  assert.deepEqual(
    listedBad.tools.map((tool) => tool.name),
    [GENERIC_READ, GENERIC_CALL],
  );
  const bad = await call(clientBad, GENERIC_READ);
  assert.equal(bad.isError, true);
  assert.ok(bad.text.includes('接口地址'));
  assert.ok(bad.text.includes('http'));
  assert.ok(!bad.text.includes(TOKEN_A));

  // 访问令牌缺失（只有空白）
  const clientNoToken = await connect({
    INKCOP_NOTE: '无令牌',
    INKCOP_ENDPOINT: 'http://127.0.0.1:45600/mcp',
    INKCOP_TOKEN: '   ',
  });
  t.after(() => clientNoToken.close());
  const listedNoToken = await clientNoToken.listTools();
  assert.equal(listedNoToken.tools.length, 2);
  const noToken = await call(clientNoToken, GENERIC_CALL, { tool_name: 'read_document' });
  assert.equal(noToken.isError, true);
  assert.ok(noToken.text.includes('访问令牌'));
  assert.ok(noToken.text.includes('管理'));

  // 非本机地址
  const clientRemote = await connect({
    INKCOP_NOTE: '远程',
    INKCOP_ENDPOINT: 'http://example.com:45600/mcp',
    INKCOP_TOKEN: TOKEN_A,
  });
  t.after(() => clientRemote.close());
  const remote = await call(clientRemote, GENERIC_READ);
  assert.equal(remote.isError, true);
  assert.ok(remote.text.includes('127.0.0.1'));
});

test('多连接：不同备注 / 地址 / 令牌相互隔离；localhost 与 Bearer 前缀自动归一化', async (t) => {
  const mockA = await startMock({
    token: TOKEN_A,
    tools: [
      { name: 'tool_a', description: 'A 服务工具', inputSchema: { type: 'object', properties: {} } },
    ],
  });
  t.after(() => mockA.close());
  const mockB = await startMock({
    token: TOKEN_B,
    tools: [
      { name: 'tool_b', description: 'B 服务工具', inputSchema: { type: 'object', properties: {} } },
    ],
  });
  t.after(() => mockB.close());

  // A：localhost + "Bearer " 前缀令牌 → 自动归一化为 127.0.0.1 与裸令牌
  const clientA = await connect({
    INKCOP_NOTE: '写作空间',
    INKCOP_ENDPOINT: `http://localhost:${mockA.port}`,
    INKCOP_TOKEN: `Bearer ${TOKEN_A}`,
  });
  t.after(() => clientA.close());
  const clientB = await connect({
    INKCOP_NOTE: '资料库',
    INKCOP_ENDPOINT: mockB.endpoint,
    INKCOP_TOKEN: TOKEN_B,
  });
  t.after(() => clientB.close());

  const listedA = await clientA.listTools();
  assert.deepEqual(
    listedA.tools.map((tool) => tool.name),
    ['tool_a', GENERIC_READ, GENERIC_CALL],
  );
  assert.ok(listedA.tools[0].description.startsWith('当前连接：写作空间。'));
  const resA = await call(clientA, 'tool_a', { x: 1 });
  assert.equal(resA.isError, false, resA.text);
  assert.equal(resA.json.name, 'tool_a');

  // A 的请求都带 A 的令牌并命中 A 的 127.0.0.1 端口；B 在整个 A 流程中零请求。
  assert.ok(mockA.state.requests.length > 0);
  assert.equal(mockB.state.requests.length, 0);
  for (const record of mockA.state.requests) {
    assert.equal(record.headers.authorization, `Bearer ${TOKEN_A}`);
    assert.equal(record.headers.host, `127.0.0.1:${mockA.port}`);
  }

  const listedB = await clientB.listTools();
  assert.deepEqual(
    listedB.tools.map((tool) => tool.name),
    ['tool_b', GENERIC_READ, GENERIC_CALL],
  );
  assert.ok(listedB.tools[0].description.startsWith('当前连接：资料库。'));

  const resB = await call(clientB, 'tool_b', { y: 2 });
  assert.equal(resB.isError, false, resB.text);
  assert.equal(resB.json.args.y, 2);
  for (const record of mockB.state.requests) {
    assert.equal(record.headers.authorization, `Bearer ${TOKEN_B}`);
    assert.equal(record.headers.host, `127.0.0.1:${mockB.port}`);
  }
  assert.ok(!JSON.stringify(mockA.state.requests).includes(TOKEN_B));
  assert.ok(!JSON.stringify(mockB.state.requests).includes(TOKEN_A));
});

// ==== 6. 清单 / 文档一致性 ====

test('清单与文档一致性：字段 / env / 图标、62+2=64、DESIGN 白名单 54 条、SKILL 与文案约束', async () => {
  const plugin = JSON.parse(await readFile(path.join(pluginDir, 'plugin.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(path.join(pluginDir, 'mcp', 'manifest.json'), 'utf8'));
  assert.equal(plugin.id, 'io.kepcup/mcp-inkcop');
  assert.equal(plugin.version, '0.1.0');
  assert.equal(manifest.version, plugin.version);
  assert.equal(plugin.icon, 'icon.png');
  const iconStat = await stat(path.join(pluginDir, plugin.icon));
  assert.ok(iconStat.size > 0 && iconStat.size <= 64 * 1024);

  const fieldKeys = plugin.contributions.mcp[0].instanceFields.map((field) => field.key).sort();
  assert.deepEqual(fieldKeys, Object.keys(manifest.user_config).sort());
  assert.deepEqual(fieldKeys, ['endpoint', 'note', 'token']);
  assert.equal(
    plugin.contributions.mcp[0].instanceFields.find((field) => field.key === 'token').sensitive,
    true,
  );
  assert.equal(manifest.server.mcp_config.env.INKCOP_TOKEN, '${user_config.token}');
  assert.equal(manifest.server.mcp_config.env.INKCOP_ENDPOINT, '${user_config.endpoint}');
  assert.equal(manifest.server.mcp_config.env.INKCOP_NOTE, '${user_config.note}');

  const readme = await readFile(path.join(pluginDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('2 个通用工具 + 最多 62 个镜像工具'));
  assert.ok(readme.includes('共不超过 **64** 个'));
  assert.ok(readme.includes('read_inkcop_tools'));
  assert.ok(readme.includes('call_inkcop_tool'));

  const design = await readFile(path.join(pluginDir, 'DESIGN.md'), 'utf8');
  const whitelistLine = design
    .split('\n')
    .find((line) => line.startsWith('- **只读工具白名单（54）**：'));
  assert.ok(whitelistLine, 'DESIGN 缺少只读白名单行');
  const documented = [...whitelistLine.matchAll(/`([a-z0-9_]+)`/g)].map((match) => match[1]);
  assert.deepEqual(documented.sort(), [...READ_ONLY_TOOL_NAMES].sort());
  assert.equal(READ_ONLY_TOOL_NAMES.length, 54);

  const skill = await readFile(path.join(pluginDir, 'skills', 'inkcop', 'SKILL.md'), 'utf8');
  assert.ok(skill.startsWith('---\n'));
  assert.ok(/^name:\s*inkcop$/m.test(skill));
  assert.ok(skill.includes('当前连接'));
  assert.ok(skill.includes('62'));
  assert.ok(skill.includes('read_inkcop_tools'));
  assert.ok(skill.includes('call_inkcop_tool'));
  assert.ok(skill.includes('30 秒'));
  assert.ok(skill.includes('以当前实际列出的工具和 `read_inkcop_tools` 的结果为准'));

  // 用户可见文案 / SKILL 不含协议术语（大小写敏感检查协议缩写；/mcp 路径小写除外）。
  const userVisible = [
    plugin.name,
    plugin.description,
    plugin.usage,
    ...plugin.contributions.mcp[0].instanceFields.flatMap((field) => [
      field.title,
      field.description,
    ]),
    plugin.contributions.mcp[0].name,
    plugin.contributions.mcp[0].description,
    manifest.display_name,
    manifest.description,
    skill,
  ].join('\n');
  for (const banned of ['MCP', 'OAuth', 'IMAP', 'SMTP', 'JSON-RPC', 'SSE', 'streamable-http', 'stdio']) {
    assert.ok(!userVisible.includes(banned), `用户可见文案出现协议术语：${banned}`);
  }
});
