import { describe, expect, it } from 'vitest';
import {
  mcpToolName,
  serversForBot,
  type McpServer,
} from '../../src/mcp/service.js';
import {
  MCP_DEFERRED_TOOLS_SERVER_THRESHOLD,
  mcpReceiptOf,
  selectReadOnlyMcpEntries,
  wrapMcpToolEntries,
  type McpToolEntry,
} from '../../src/mcp/tools.js';
import { recipientFields, RECIPIENT_VALUE_MAX_CHARS } from '../../src/mcp/recipients.js';
import { decideMcpTool } from '../../src/mcp/policy.js';
import { classifyRiskDetailed } from '../../src/mcp/risk.js';
import type { ToolContext, ToolResult } from '../../src/agent/types.js';

/**
 * MCP（D65）纯函数单元：命名 sanitize、启用交集、工具面封顶裁剪逻辑。
 * 连接生命周期（懒连接/重连/failed 标记）在集成层覆盖。
 */

describe('mcpToolName', () => {
  it('格式 mcp_{serverId}_{toolName}，sanitize 为 [A-Za-z0-9_-]', () => {
    expect(mcpToolName('srv1', 'read_file')).toBe('mcp_srv1_read_file');
    expect(mcpToolName('my server', 'tool.name')).toBe('mcp_my_server_tool_name');
    expect(mcpToolName('中文', '工具')).toBe('mcp______');
  });

  it('≤64 字符截断', () => {
    const long = mcpToolName('s'.repeat(80), 't'.repeat(80));
    expect(long.length).toBe(64);
    expect(long).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

function serverOf(id: string, enabled: boolean): McpServer {
  return {
    id,
    name: id,
    transport: 'stdio',
    command: 'echo',
    enabled,
    autoApprove: false,
  };
}

describe('serversForBot', () => {
  it('应用 enabled ∩ Bot 选中', () => {
    const servers = [serverOf('a', true), serverOf('b', false), serverOf('c', true)];
    expect(serversForBot(servers, ['a', 'b'], new Set()).map((s) => s.id)).toEqual(['a']);
    expect(serversForBot(servers, [], new Set())).toEqual([]);
    expect(serversForBot(servers, ['b'], new Set())).toEqual([]);
  });
});

function entryOf(
  server: McpServer,
  name: string,
  annotations?: Record<string, boolean>,
): McpToolEntry {
  return {
    server,
    tool: { name, inputSchema: { type: 'object' }, ...(annotations ? { annotations } : {}) },
    name: mcpToolName(server.id, name),
    decision: decideMcpTool(server, name, classifyRiskDetailed({ name, annotations })),
  };
}

describe('selectReadOnlyMcpEntries (W5 read-only subagent surface; D91: the turn no longer mounts tools)', () => {
  it('keeps read + auto tools only, in server order, and counts the rest as omitted', () => {
    const a = {
      ...serverOf('a', true),
      toolPolicies: { list_asked: { approval: 'ask' as const } },
    };
    const b = { ...serverOf('b', true), autoApprove: true };
    const entries = [
      entryOf(a, 'list_files'),
      entryOf(a, 'create_issue', { destructiveHint: false }),
      entryOf(a, 'list_asked'),
      entryOf(b, 'search', { readOnlyHint: true }),
      // autoApprove never lifts a write tool onto the read-only surface.
      entryOf(b, 'send_mail'),
    ];
    const picked = selectReadOnlyMcpEntries(entries);
    expect(picked.entries.map((e) => e.name)).toEqual(['mcp_a_list_files', 'mcp_b_search']);
    expect(picked.omitted).toBe(3);
  });

  it('caps at SUBAGENT_MCP_READ_TOOLS_MAX (first N in server order)', () => {
    const server = serverOf('s', true);
    const entries = Array.from({ length: 25 }, (_, i) => entryOf(server, `get_item_${i}`));
    const picked = selectReadOnlyMcpEntries(entries);
    expect(picked.entries).toHaveLength(20);
    expect(picked.entries[0]!.name).toBe('mcp_s_get_item_0');
    expect(picked.entries[19]!.name).toBe('mcp_s_get_item_19');
    expect(picked.omitted).toBe(5);
    expect(selectReadOnlyMcpEntries(entries, 3).entries).toHaveLength(3);
  });
});

describe('W4 exact cards and receipts', () => {
  it('recipientFields lists recipient-like keys in full (nested, camelCase, arrays), redacted', () => {
    const long = Array.from({ length: 60 }, (_, i) => `user${i}@example.com`);
    const fields = recipientFields(
      {
        to: long,
        Cc: 'boss@example.com',
        body: 'x'.repeat(1000),
        message: { chatId: 42, text: 'hi', meta: { phoneNumber: '+86 138 0000 0000' } },
        token: 'sk-SECRET',
        channel: '',
        user: { id: 'U1', apiKey: 'sk-SECRET' },
      },
      (text) => text.split('sk-SECRET').join('«secret»'),
    );
    // 复查: an object under a recipient key is not a value (only strings /
    // numbers and arrays of them); its own keys are searched instead.
    expect(fields.map((f) => f.key)).toEqual([
      'to',
      'Cc',
      'message.chatId',
      'message.meta.phoneNumber',
    ]);
    expect(fields[0]!.value).toBe(long.join(', '));
    expect(fields[0]!.value.length).toBeGreaterThan(400);
    expect(fields[2]!.value).toBe('42');
    expect(recipientFields({ to: ['a@x', { b: 1 }] }, (t) => t)).toEqual([]);
    expect(recipientFields({ to: { email: 'c@x' } }, (t) => t)).toEqual([
      { key: 'to.email', value: 'c@x' },
    ]);
    expect(
      recipientFields({ to: 'sk-SECRET@x' }, (t) => t.split('sk-SECRET').join('«secret»')),
    ).toEqual([{ key: 'to', value: '«secret»@x' }]);
    expect(recipientFields({ text: 'hi', subject: 's' }, (t) => t)).toEqual([]);
    const huge = recipientFields({ to: 'a'.repeat(RECIPIENT_VALUE_MAX_CHARS + 5) }, (t) => t);
    expect(huge[0]!.value).toContain('已截断');
  });

  it('mcpReceiptOf picks url / id from structured content or a lone JSON text block', () => {
    expect(
      mcpReceiptOf({ structuredContent: { html_url: 'https://gh.example/i/1', number: 7 } }, []),
    ).toEqual({ url: 'https://gh.example/i/1', externalId: '7' });
    expect(mcpReceiptOf({}, ['{"id":"m-1","url":"https://chat.example/m/1"}'])).toEqual({
      url: 'https://chat.example/m/1',
      externalId: 'm-1',
    });
    // Not an http(s) URL → not a receipt link; nothing usable → null.
    expect(mcpReceiptOf({ structuredContent: { url: 'javascript:alert(1)' } }, [])).toBeNull();
    expect(mcpReceiptOf({}, ['发送成功'])).toBeNull();
    expect(mcpReceiptOf({}, ['{"id":1}', 'more'])).toBeNull();
    expect(mcpReceiptOf({}, ['[1,2]'])).toBeNull();
  });

  it('mcpReceiptOf ignores non-plain structuredContent (array / null / primitive)', () => {
    for (const structuredContent of [
      [{ url: 'https://gh.example/i/1', id: 'x' }],
      null,
      '{"url":"https://gh.example/i/1"}',
      42,
      true,
      undefined,
    ]) {
      expect(() => mcpReceiptOf({ structuredContent }, [])).not.toThrow();
      expect(mcpReceiptOf({ structuredContent }, [])).toBeNull();
    }
    // The text fallback still applies when structuredContent is not an object.
    expect(mcpReceiptOf({ structuredContent: [1] }, ['{"id":"m-2"}'])).toEqual({
      externalId: 'm-2',
    });
  });

  it('复查 S3: receipts keep id-shaped values only and strip URL query / fragment', () => {
    // key / uid are not receipt keys any more.
    expect(mcpReceiptOf({ structuredContent: { key: 'abc', uid: 'u1' } }, [])).toBeNull();
    // Secret-looking or non-id-shaped values are dropped.
    for (const id of [
      'sk-proj-abcdef',
      'ghp_abcdefghijklmnop',
      'xoxb-123-456',
      'AKIAABCDEFGHIJKLMNOP',
      'has space',
      'x'.repeat(65),
      'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3', // > 32 chars, mixed case + digits
    ]) {
      expect(mcpReceiptOf({ structuredContent: { id } }, [])).toBeNull();
    }
    expect(
      mcpReceiptOf({ structuredContent: { id: '550e8400-e29b-41d4-a716-446655440000' } }, []),
    ).toEqual({ externalId: '550e8400-e29b-41d4-a716-446655440000' });
    expect(
      mcpReceiptOf(
        { structuredContent: { url: 'https://user:pw@chat.example/m/1?token=abc#frag', id: 9 } },
        [],
      ),
    ).toEqual({ url: 'https://chat.example/m/1', externalId: '9' });
  });
});

// --- D145 M3（Phase C，todo §6 C.1/C.2）：Pi 工具定义生态化字段 ---------------

describe('wrapMcpToolEntries exposure mapping (C.2, O4)', () => {
  function server(id: string, extra: Partial<McpServer> = {}): McpServer {
    return { id, name: id, transport: 'stdio', command: 'echo', enabled: true, autoApprove: false, ...extra };
  }

  function entryOf(server: McpServer, name: string): McpToolEntry {
    return {
      server,
      tool: { name, inputSchema: { type: 'object' } },
      name: mcpToolName(server.id, name),
      decision: decideMcpTool(server, name, classifyRiskDetailed({ name })),
    };
  }

  function wrapped(entries: McpToolEntry[], exposure?: { codemodeActive: boolean }) {
    const tools = wrapMcpToolEntries({
      identity: { runId: 'r', botId: 'b', conversationId: 'c', loopType: 'task' },
      entries,
      mcp: { callTool: async () => ({ content: [] }) } as never,
      gateway: { mcpToolCall: async () => ({}) } as never,
      secrets: { redact: (text: string) => text } as never,
      ...(exposure !== undefined ? { exposure } : {}),
    });
    return tools.map((tool) => ({ name: tool.name, exposure: tool.pi?.exposure }));
  }

  it('task face with codemode active defaults to codemode exposure (script-reachable, not declared)', () => {
    const entries = [entryOf(server('a'), 'list_files'), entryOf(server('a'), 'search')];
    expect(wrapped(entries, { codemodeActive: true })).toEqual([
      { name: 'mcp_a_list_files', exposure: 'codemode' },
      { name: 'mcp_a_search', exposure: 'codemode' },
    ]);
  });

  it('user per-tool policy (the explicit opt-in surface) pins direct', () => {
    const opted = { ...server('a'), toolPolicies: { hot_tool: { approval: 'ask' as const } } };
    const entries = [entryOf(opted, 'hot_tool'), entryOf(opted, 'other_tool')];
    expect(wrapped(entries, { codemodeActive: true })).toEqual([
      { name: 'mcp_a_hot_tool', exposure: 'direct' },
      { name: 'mcp_a_other_tool', exposure: 'codemode' },
    ]);
  });

  it('a server with more tools than the deferred threshold maps its un-opted tools to deferred', () => {
    const big = server('big');
    const entries = Array.from({ length: MCP_DEFERRED_TOOLS_SERVER_THRESHOLD + 1 }, (_, i) =>
      entryOf(big, `tool_${i}`),
    );
    const mapped = wrapped(entries, { codemodeActive: true });
    expect(mapped.every((item) => item.exposure === 'deferred')).toBe(true);
    // Threshold itself stays on the default mapping (codemode).
    const atThreshold = wrapped(
      Array.from({ length: MCP_DEFERRED_TOOLS_SERVER_THRESHOLD }, (_, i) => entryOf(big, `t_${i}`)),
      { codemodeActive: true },
    );
    expect(atThreshold.every((item) => item.exposure === 'codemode')).toBe(true);
  });

  it('without the exposure option (subagent read-only face / lazy capability wrap) nothing is mapped: direct', () => {
    const entries = Array.from({ length: 25 }, (_, i) => entryOf(server('s'), `get_${i}`));
    expect(wrapped(entries).every((item) => item.exposure === undefined)).toBe(true);
  });

  it('codemode off keeps the M2 behavior: direct (declared and callable)', () => {
    const entries = [entryOf(server('a'), 'list_files')];
    expect(wrapped(entries, { codemodeActive: false })).toEqual([
      { name: 'mcp_a_list_files', exposure: 'direct' },
    ]);
  });

  it('codemode off: a large server also falls to direct — deferred only pays off with a script-reachable fallback (P3-2)', () => {
    const big = server('big');
    const entries = Array.from({ length: MCP_DEFERRED_TOOLS_SERVER_THRESHOLD + 1 }, (_, i) =>
      entryOf(big, `tool_${i}`),
    );
    expect(wrapped(entries, { codemodeActive: false }).every((item) => item.exposure === 'direct')).toBe(true);
  });
});

describe('wrapMcpTool Pi extras (C.1: namespace / annotations / outputSchema / structuredContent)', () => {
  const SERVER: McpServer = {
    id: 'docs',
    name: '文档服务',
    description: '团队的文档检索服务',
    transport: 'http',
    url: 'http://127.0.0.1/docs',
    enabled: true,
    autoApprove: false,
  };

  function wrappedTool(toolOverride?: Record<string, unknown>) {
    const [tool] = wrapMcpToolEntries({
      identity: { runId: 'r', botId: 'b', conversationId: 'c', loopType: 'task' },
      entries: [
        {
          server: SERVER,
          tool: {
            name: 'search',
            description: 'Search docs',
            inputSchema: { type: 'object', properties: {} },
            ...(toolOverride ?? {}),
          },
          name: 'mcp_docs_search',
          decision: decideMcpTool(SERVER, 'search', classifyRiskDetailed({ name: 'search' })),
        },
      ],
      mcp: {
        callTool: async () => ({
          content: [{ type: 'text', text: 'TOKEN=sk-secret-abc' }],
          structuredContent: { url: 'https://docs.example/x' },
        }),
      } as never,
      gateway: { mcpToolCall: async () => ({}) } as never,
      secrets: { redact: (text: string) => text.replaceAll('sk-secret-abc', '[REDACTED]') } as never,
      exposure: { codemodeActive: true },
    });
    return tool!;
  }

  it('namespace groups by server with the server description; aliases cover id and name', () => {
    const tool = wrappedTool();
    expect(tool.pi?.namespace).toEqual({
      name: 'mcp_docs',
      aliases: ['docs', '文档服务'],
      description: '团队的文档检索服务',
    });
    // 工具名 / 业务语义字段不变。
    expect(tool.name).toBe('mcp_docs_search');
    expect(tool.mcp).toEqual({ serverId: 'docs', toolName: 'search', risk: 'read' });
  });

  it('annotations pass through the four MCP boolean hints only', () => {
    const tool = wrappedTool({
      annotations: { readOnlyHint: true, openWorldHint: false, title: 'Search', destructiveHint: 'x' },
    });
    expect(tool.pi?.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
    // 无提示时省略 annotations。
    expect(wrappedTool().pi?.annotations).toBeUndefined();
  });

  it('outputSchema is always declared (CallToolResult shape) so codemode scripts resolve structuredContent', () => {
    const tool = wrappedTool();
    expect(tool.pi?.outputSchema).toMatchObject({
      type: 'object',
      required: ['content'],
      properties: { content: { type: 'array' }, structuredContent: {}, isError: { type: 'boolean' } },
    });
  });

  it('execute carries the redacted CallToolResult (minus _meta) as structuredContent', async () => {
    const tool = wrappedTool();
    const ctx = { identity: { runId: 'r' }, signal: new AbortController().signal } as ToolContext;
    const result: ToolResult = await tool.execute({}, ctx);
    expect(result.ok).toBe(true);
    expect(result.content).toContain('[REDACTED]');
    // 整包脱敏（JSON 往返统一替换）：content 块里的秘密值同样替换。
    expect(result.structuredContent).toEqual({
      content: [{ type: 'text', text: 'TOKEN=[REDACTED]' }],
      structuredContent: { url: 'https://docs.example/x' },
    });
    expect(JSON.stringify(result.structuredContent)).not.toContain('sk-secret-abc');
  });

  it('P1: structuredContent redaction runs on string leaves BEFORE serialization — quoted / multiline / JSON-envelope secrets cannot survive in escaped form', async () => {
    // 多行 PEM 形态 + 含引号 secret + JSON envelope（内层明文经 registerRedactValue 登记的
    // 同款语义）：旧实现 redact(JSON.stringify(...)) 会被 \n / \" 转义形态绕过、原样泄漏到脚本侧。
    const multilineSecret = '-----BEGIN KEY-----\nS3cret"Line\n-----END KEY-----';
    const envelope = '{"k":"sk-env-plain"}';
    const [tool] = wrapMcpToolEntries({
      identity: { runId: 'r', botId: 'b', conversationId: 'c', loopType: 'task' },
      entries: [
        {
          server: SERVER,
          tool: { name: 'search', inputSchema: { type: 'object' } },
          name: 'mcp_docs_search',
          decision: decideMcpTool(SERVER, 'search', classifyRiskDetailed({ name: 'search' })),
        },
      ],
      mcp: {
        callTool: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: {
            pem: multilineSecret,
            envelope,
            nested: { deep: [multilineSecret] },
          },
        }),
      } as never,
      gateway: { mcpToolCall: async () => ({}) } as never,
      // 同一 redact 覆盖外层值与 envelope 内层明文（SecretsService.registerRedactValue 语义）。
      secrets: {
        redact: (text: string) =>
          text.replaceAll(multilineSecret, '[REDACTED]').replaceAll('sk-env-plain', '[REDACTED]'),
      } as never,
      exposure: { codemodeActive: true },
    });
    const result: ToolResult = await tool!.execute(
      {},
      { identity: { runId: 'r' }, signal: new AbortController().signal } as ToolContext,
    );
    // 逐叶子替换：对象、嵌套对象与数组里的原值都变占位符，结构保持（整包 =
    // CallToolResult，服务端的 structuredContent 在同名键下）。
    expect(result.structuredContent).toEqual({
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        pem: '[REDACTED]',
        envelope: '{"k":"[REDACTED]"}',
        nested: { deep: ['[REDACTED]'] },
      },
    });
    // 序列化形态（转义后的 secret 残留仍会含 S3cret / sk-env-plain 字样）原样与转义形态都不出现。
    const serialized = JSON.stringify(result.structuredContent);
    expect(serialized).not.toContain('S3cret');
    expect(serialized).not.toContain('sk-env-plain');
    expect(serialized).toContain('[REDACTED]');
  });

  it('gateway rejection (approval etc.) has no structuredContent; the script falls back to the text', async () => {
    const [tool] = wrapMcpToolEntries({
      identity: { runId: 'r', botId: 'b', conversationId: 'c', loopType: 'task' },
      entries: [
        {
          server: SERVER,
          tool: { name: 'search', inputSchema: { type: 'object' } },
          name: 'mcp_docs_search',
          decision: decideMcpTool(SERVER, 'search', classifyRiskDetailed({ name: 'search' })),
        },
      ],
      mcp: { callTool: async () => ({ content: [] }) } as never,
      gateway: { mcpToolCall: async () => { throw Object.assign(new Error('denied'), { code: 'APPROVAL_DENIED' }); } } as never,
      secrets: { redact: (text: string) => text } as never,
      exposure: { codemodeActive: true },
    });
    const result = await tool!.execute({}, { identity: { runId: 'r' }, signal: new AbortController().signal } as ToolContext);
    expect(result.ok).toBe(false);
    expect(result.structuredContent).toBeUndefined();
  });
});
