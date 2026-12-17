import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyRiskDetailed } from '../../../packages/shared/dist/policy/risk.js';
import {
  GENERIC_CALL_TOOL,
  GENERIC_READ_TOOL,
  HOST_TOOL_NAME_MAX,
  HOST_TOOL_NAME_PREFIX_SAMPLE,
  MAX_DIRECT_TOOL_NAME_LENGTH,
  MIRRORED_TOOL_LIMIT,
  OPEN_WORLD_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES,
  READ_ONLY_TOOL_SET,
  ToolError,
  buildConnectionPrefix,
  buildToolPlan,
  normalizeEndpoint,
  normalizeInputSchema,
  normalizeToken,
  pickAnnotations,
  redactDeep,
  redactSecrets,
  sanitizeToolResult,
} from '../src/lib.mjs';

const TOKEN = 'ink_tok_secret_ABC/123+xyz';

test('normalizeEndpoint：只接受本机回环，localhost/[::1] 改写为 127.0.0.1，空路径补 /mcp', () => {
  assert.deepEqual(normalizeEndpoint('http://127.0.0.1:45600'), {
    url: 'http://127.0.0.1:45600/mcp',
    origin: 'http://127.0.0.1:45600',
    host: '127.0.0.1:45600',
    pathname: '/mcp',
  });
  assert.equal(normalizeEndpoint('  http://localhost:45600/mcp  ').url, 'http://127.0.0.1:45600/mcp');
  assert.equal(normalizeEndpoint('http://[::1]:45600/mcp').url, 'http://127.0.0.1:45600/mcp');
  assert.equal(normalizeEndpoint('http://127.0.0.1:45600/mcp/').url, 'http://127.0.0.1:45600/mcp/');
  assert.equal(normalizeEndpoint('https://127.0.0.1:45600/mcp').url, 'https://127.0.0.1:45600/mcp');
  assert.equal(normalizeEndpoint('http://127.0.0.1:45600/mcp/extra').pathname, '/mcp/extra');

  assert.throws(
    () => normalizeEndpoint(''),
    (error) => error instanceof ToolError && error.code === 'NOT_CONFIGURED',
  );
  for (const raw of [
    'not a url',
    'ftp://127.0.0.1:45600/mcp',
    'ws://127.0.0.1:45600/mcp',
    'http://user:pass@127.0.0.1:45600/mcp',
    'http://example.com:45600/mcp',
    'http://192.168.1.10:45600/mcp',
    'http://127.0.0.1:45600/sse',
    'http://127.0.0.1:45600/MCP',
    'http://127.0.0.1:45600/mcp?x=1',
    'http://127.0.0.1:45600/mcp#frag',
  ]) {
    assert.throws(
      () => normalizeEndpoint(raw),
      (error) => error instanceof ToolError && error.code === 'ENDPOINT_INVALID',
      raw,
    );
  }
});

test('normalizeToken：去空白、去 Bearer 前缀、空值报 TOKEN_MISSING', () => {
  assert.equal(normalizeToken('  abc  '), 'abc');
  assert.equal(normalizeToken('Bearer xyz'), 'xyz');
  assert.equal(normalizeToken('bearer   xyz'), 'xyz');
  assert.throws(
    () => normalizeToken(''),
    (error) => error instanceof ToolError && error.code === 'TOKEN_MISSING',
  );
  assert.throws(
    () => normalizeToken('Bearer '),
    (error) => error instanceof ToolError && error.code === 'TOKEN_MISSING',
  );
});

test('redactSecrets / redactDeep：原文、URL 编码、JSON 转义与斜杠转义都替换为 [REDACTED]', () => {
  const encoded = encodeURIComponent(TOKEN);
  const jsonEscaped = JSON.stringify(TOKEN).slice(1, -1);
  const slashEscaped = TOKEN.replace(/\//g, '\\/');
  const text = `raw=${TOKEN} enc=${encoded} json=${jsonEscaped} slash=${slashEscaped}`;
  const out = redactSecrets(text, [TOKEN]);
  assert.ok(!out.includes('secret_ABC'));
  assert.ok(!out.includes('ABC%2F123'));
  assert.ok(out.split('[REDACTED]').length >= 5);
  assert.equal(redactSecrets('no secret here', [TOKEN]), 'no secret here');

  const deep = redactDeep(
    { a: TOKEN, nested: { list: [`x ${encoded}`, 3, true, null] } },
    [TOKEN],
  );
  assert.equal(deep.a, '[REDACTED]');
  assert.equal(deep.nested.list[0], 'x [REDACTED]');
  assert.equal(deep.nested.list[1], 3);
  assert.equal(deep.nested.list[2], true);
  assert.equal(deep.nested.list[3], null);
});

test('pickAnnotations：只读只与白名单取交集，上游只能收紧；外呼工具标 openWorldHint', () => {
  // 名单外工具：即使上游声明 readOnlyHint:true 或名字像读工具，也必须显式标为非只读。
  assert.deepEqual(pickAnnotations('create_document', { readOnlyHint: true }), {
    readOnlyHint: false,
  });
  assert.deepEqual(pickAnnotations('get_current_library', { readOnlyHint: true }), {
    readOnlyHint: false,
  });
  assert.deepEqual(pickAnnotations('get_current_library', undefined), { readOnlyHint: false });
  // 放宽类注解一律丢弃（destructiveHint:false / openWorldHint:false / idempotentHint）。
  assert.deepEqual(
    pickAnnotations('create_document', {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    }),
    { readOnlyHint: false },
  );
  // 名单内本地只读：注入 readOnlyHint:true。
  assert.deepEqual(pickAnnotations('read_document', undefined), { readOnlyHint: true });
  assert.deepEqual(pickAnnotations('read_document', { readOnlyHint: true }), {
    readOnlyHint: true,
  });
  // 名单内也可被上游收紧。
  assert.deepEqual(pickAnnotations('read_document', { readOnlyHint: false }), {
    readOnlyHint: false,
  });
  assert.deepEqual(pickAnnotations('read_document', { destructiveHint: true }), {
    readOnlyHint: false,
    destructiveHint: true,
  });
  // 外呼白名单：额外注 openWorldHint:true；纯本地白名单不标。
  for (const name of OPEN_WORLD_TOOL_NAMES) {
    assert.deepEqual(pickAnnotations(name, undefined), {
      readOnlyHint: true,
      openWorldHint: true,
    });
  }
  assert.equal(pickAnnotations('search_knowledge', undefined).openWorldHint, undefined);
  // 上游 openWorldHint:true 透传（收紧）。
  assert.deepEqual(pickAnnotations('create_document', { openWorldHint: true }), {
    readOnlyHint: false,
    openWorldHint: true,
  });
  assert.deepEqual(pickAnnotations('read_document', { openWorldHint: true }), {
    readOnlyHint: true,
    openWorldHint: true,
  });
});

test('buildToolPlan：保留顺序、去重、上限 62、长名 / 保留名不直接镜像、描述带连接前缀并脱敏', () => {
  const tools = [
    { name: 'read_document', description: '读取文档', inputSchema: { type: 'object', properties: { documentId: { type: 'number' } }, required: ['documentId'] } },
    { name: 'create_document', description: `新建 token=${TOKEN}`, inputSchema: { type: 'object', properties: {} } },
    { name: 'browser_screenshot', description: '页面截图' },
    { name: 'read_document', description: '重复项应忽略' },
    { name: '', description: '无名称应忽略' },
    null,
    { name: 'bad.name', description: '含点号不直接镜像' },
    { name: GENERIC_READ_TOOL, description: '与通用工具冲突' },
    { name: 'a'.repeat(MAX_DIRECT_TOOL_NAME_LENGTH), description: '43 字符合法' },
    { name: 'b'.repeat(MAX_DIRECT_TOOL_NAME_LENGTH + 1), description: '44 字符过长' },
  ];
  const plan = buildToolPlan(tools, { prefix: '当前连接：测试。', secrets: [TOKEN] });
  assert.equal(plan.total, 7);
  assert.deepEqual(
    plan.listed.map((item) => item.name),
    [
      'read_document',
      'create_document',
      'browser_screenshot',
      'bad.name',
      GENERIC_READ_TOOL,
      'a'.repeat(MAX_DIRECT_TOOL_NAME_LENGTH),
      'b'.repeat(MAX_DIRECT_TOOL_NAME_LENGTH + 1),
    ],
  );
  assert.deepEqual(
    plan.mirrored.map((item) => item.name),
    [
      'read_document',
      'create_document',
      'browser_screenshot',
      'a'.repeat(MAX_DIRECT_TOOL_NAME_LENGTH),
    ],
  );
  const byName = new Map(plan.listed.map((item) => [item.name, item]));
  assert.equal(byName.get('read_document').direct, true);
  assert.equal(byName.get('read_document').readOnly, true);
  assert.equal(byName.get('create_document').direct, true);
  assert.equal(byName.get('create_document').readOnly, false);
  assert.equal(byName.get('browser_screenshot').readOnly, true);
  assert.equal(byName.get('bad.name').direct, false);
  assert.equal(byName.get(GENERIC_READ_TOOL).direct, false);
  assert.equal(byName.get('b'.repeat(MAX_DIRECT_TOOL_NAME_LENGTH + 1)).direct, false);

  const readTool = plan.mirrored.find((item) => item.name === 'read_document');
  assert.equal(readTool.description, '当前连接：测试。读取文档');
  assert.deepEqual(readTool.annotations, { readOnlyHint: true });
  assert.deepEqual(readTool.inputSchema, {
    type: 'object',
    properties: { documentId: { type: 'number' } },
    required: ['documentId'],
  });
  const createTool = plan.mirrored.find((item) => item.name === 'create_document');
  assert.ok(createTool.description.includes('[REDACTED]'));
  assert.ok(!createTool.description.includes(TOKEN));
  assert.deepEqual(createTool.annotations, { readOnlyHint: false });
  // 上游未给描述时的占位。
  const noDescPlan = buildToolPlan([{ name: 'x_tool', inputSchema: null }], { prefix: 'P。' });
  assert.equal(noDescPlan.mirrored[0].description, 'P。（该工具没有说明）');
  assert.deepEqual(noDescPlan.mirrored[0].annotations, { readOnlyHint: false });
  assert.deepEqual(noDescPlan.mirrored[0].inputSchema, { type: 'object', properties: {} });

  for (const mirrored of plan.mirrored) {
    assert.ok(
      (HOST_TOOL_NAME_PREFIX_SAMPLE + mirrored.name).length <= HOST_TOOL_NAME_MAX,
      mirrored.name + ' 超出宿主工具名长度',
    );
  }
});

test('buildToolPlan：上游超过 62 个工具时只直接镜像前 62 个，全部保留在 listed 中', () => {
  const tools = Array.from({ length: 70 }, (_, index) => ({
    name: `tool_${String(index).padStart(2, '0')}`,
    description: `工具 ${index}`,
    inputSchema: { type: 'object', properties: { n: { type: 'number' } } },
  }));
  const plan = buildToolPlan(tools, { prefix: '当前连接：批量。', secrets: [] });
  assert.equal(plan.total, 70);
  assert.equal(plan.mirrored.length, MIRRORED_TOOL_LIMIT);
  assert.equal(plan.directCount, MIRRORED_TOOL_LIMIT);
  assert.equal(plan.mirrored[0].name, 'tool_00');
  assert.equal(plan.mirrored[61].name, 'tool_61');
  assert.equal(plan.listed.length, 70);
  assert.equal(plan.listed.filter((item) => item.direct).length, 62);
  assert.equal(plan.listed.find((item) => item.name === 'tool_62').direct, false);
  assert.equal(plan.listed.find((item) => item.name === 'tool_69').direct, false);
  // 0 个工具。
  assert.deepEqual(buildToolPlan([], {}).mirrored, []);
  assert.equal(buildToolPlan(undefined, {}).total, 0);
});

test('normalizeInputSchema / sanitizeToolResult / buildConnectionPrefix', () => {
  assert.deepEqual(normalizeInputSchema(undefined), { type: 'object', properties: {} });
  assert.deepEqual(
    normalizeInputSchema({ type: 'function', properties: { a: { description: TOKEN } }, required: [1, 'a'] }, [TOKEN]),
    { type: 'object', properties: { a: { description: '[REDACTED]' } }, required: ['a'] },
  );

  const sanitized = sanitizeToolResult(
    {
      content: [
        { type: 'text', text: `token ${TOKEN}` },
        { type: 'image', data: 'abc', mimeType: 'image/png' },
      ],
      isError: true,
    },
    [TOKEN],
  );
  assert.equal(sanitized.isError, true);
  assert.equal(sanitized.content[0].text, 'token [REDACTED]');
  assert.equal(sanitized.content[1].mimeType, 'image/png');
  assert.equal(sanitizeToolResult({ content: [] }, []).isError, false);
  assert.deepEqual(sanitizeToolResult(null, []), { content: [], isError: false });

  assert.equal(buildConnectionPrefix(' 本机  InkCop ', { host: '127.0.0.1:45600' }), '当前连接：本机 InkCop。');
  assert.equal(buildConnectionPrefix('', { host: '127.0.0.1:45600' }), '当前连接：127.0.0.1:45600（未填备注）。');
  assert.equal(buildConnectionPrefix('', undefined), '当前连接：（未填备注）。');
  assert.ok(
    buildConnectionPrefix('', undefined, { configured: false }).includes('尚未配置接口地址'),
  );
});

test('只读白名单（54）：无重复、非保留工具名、宿主全判为 read', () => {
  assert.equal(READ_ONLY_TOOL_NAMES.length, 54);
  assert.equal(new Set(READ_ONLY_TOOL_NAMES).size, READ_ONLY_TOOL_NAMES.length);
  assert.ok(!READ_ONLY_TOOL_NAMES.includes(GENERIC_READ_TOOL));
  assert.ok(!READ_ONLY_TOOL_NAMES.includes(GENERIC_CALL_TOOL));
  for (const name of READ_ONLY_TOOL_NAMES) {
    const detail = classifyRiskDetailed({ name, annotations: pickAnnotations(name, undefined) });
    assert.equal(detail.risk, 'read', `${name} 被宿主判为 ${detail.risk}/${detail.source}`);
  }
  // 名单外的典型写工具保持取严（宿主缺省 destructive）。
  for (const name of ['create_document', 'delete_documents', 'search_and_replace', 'update_document_content']) {
    const detail = classifyRiskDetailed({ name, annotations: pickAnnotations(name, undefined) });
    assert.equal(detail.risk, 'destructive', name);
  }
});

test('宿主风险 / egress 判定：名单外显式非只读，外呼 7 工具满足宿主 egress 条件', () => {
  assert.equal(OPEN_WORLD_TOOL_NAMES.length, 7);
  assert.deepEqual(
    [...OPEN_WORLD_TOOL_NAMES].sort(),
    [
      'get_paper_fulltext',
      'sciverse_get_paper_relations',
      'sciverse_read_content',
      'sciverse_semantic_search',
      'search_papers',
      'web_fetch',
      'web_search',
    ],
  );
  for (const name of OPEN_WORLD_TOOL_NAMES) {
    assert.ok(READ_ONLY_TOOL_SET.has(name), `${name} 必须属于只读白名单`);
    const annotations = pickAnnotations(name, undefined);
    const detail = classifyRiskDetailed({ name, annotations });
    assert.equal(detail.risk, 'read', name);
    assert.equal(detail.source, 'annotation', name);
    assert.equal(annotations.openWorldHint, true, name);
    // 宿主 gateway 的 egress 条件：risk === 'read' && openWorldHint === true（自定义 MCP）。
    assert.ok(detail.risk === 'read' && annotations.openWorldHint === true, name);
  }
  // 纯本地白名单：不触发 egress。
  for (const name of ['read_document', 'search_knowledge', 'list_libraries', 'browser_get_content']) {
    const annotations = pickAnnotations(name, undefined);
    const detail = classifyRiskDetailed({ name, annotations });
    assert.equal(annotations.readOnlyHint, true, name);
    assert.notEqual(annotations.openWorldHint, true, name);
    assert.equal(detail.risk, 'read', name);
    assert.ok(!(detail.risk === 'read' && annotations.openWorldHint === true), name);
  }
  // 任何名单外工具（包括 get_* 命名）一律显式非只读 → 宿主判 destructive。
  for (const name of ['get_current_library', 'get_secret_state', 'search_and_destroy', 'custom_write']) {
    const annotations = pickAnnotations(name, undefined);
    assert.equal(annotations.readOnlyHint, false, name);
    assert.equal(classifyRiskDetailed({ name, annotations }).risk, 'destructive', name);
  }
  // 上游对名单外工具返回 readOnlyHint:true 也不得放宽。
  const sneaky = pickAnnotations('get_current_library', { readOnlyHint: true });
  assert.deepEqual(sneaky, { readOnlyHint: false });
  assert.equal(
    classifyRiskDetailed({ name: 'get_current_library', annotations: sneaky }).risk,
    'destructive',
  );
});
