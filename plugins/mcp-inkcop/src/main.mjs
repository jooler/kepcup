#!/usr/bin/env node
/**
 * InkCop 连接 MCP server（stdio，newline-delimited JSON-RPC 2.0）。
 *
 * 每个「连接条目」= 插件里的一个本地 MCP 实例；宿主把实例字段（备注、接口地址、
 * 访问令牌）注入为环境变量。一条实例对应一个 InkCop 服务端点；多连接由用户在
 * 扩展中心添加多个条目、分别绑定给 Bot 实现。
 *
 * 代理职责：
 * - 每次 tools/list 向上游 InkCop 服务现拉最新工具清单（不缓存），最多直接镜像
 *   62 个工具 + 总是额外提供 2 个通用工具（read_inkcop_tools / call_inkcop_tool），
 *   共 ≤ 64（宿主单 server 硬上限）；
 * - 上游工具不带 annotations 时，按插件侧核实的只读白名单注入 readOnlyHint:true；
 * - tools/call 原样转发工具名与参数，透传 { content, isError }，并把上游错误映射为
 *   中文可操作提示；访问令牌只在进程内存，不进入输出 / 日志 / 错误。
 */
import readline from 'node:readline';
import {
  GENERIC_CALL_TOOL,
  GENERIC_READ_TOOL,
  GENERIC_TOOL_NAMES,
  MIRRORED_TOOL_LIMIT,
  SERVER_NAME,
  ToolError,
  buildConnectionPrefix,
  buildToolPlan,
  errorText,
  isPlainObject,
  normalizeEndpoint,
  normalizeToken,
  redactSecrets,
  sanitizeToolResult,
  truncateText,
} from './lib.mjs';
import { InkcopClient } from './upstream.mjs';

const SERVER_VERSION = '0.1.0';
const PROTOCOL_FALLBACK = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
]);

const rawNote = String(process.env.INKCOP_NOTE ?? '')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 80);
const rawEndpoint = String(process.env.INKCOP_ENDPOINT ?? '');
const rawToken = String(process.env.INKCOP_TOKEN ?? '');

/** @param {string} line */
function debug(line) {
  if (process.env.INKCOP_DEBUG === '1') process.stderr.write('[inkcop] ' + line + '\n');
}

/** @type {{ url: string, origin: string, host: string, pathname: string } | null} */
let endpointInfo = null;
/** @type {ToolError | null} */
let endpointError = null;
try {
  endpointInfo = normalizeEndpoint(rawEndpoint);
} catch (error) {
  endpointError =
    error instanceof ToolError ? error : new ToolError('ENDPOINT_INVALID', '接口地址配置无效。');
}

/** @type {string | null} */
let token = null;
/** @type {ToolError | null} */
let tokenError = null;
try {
  token = normalizeToken(rawToken);
} catch (error) {
  tokenError =
    error instanceof ToolError ? error : new ToolError('TOKEN_MISSING', '访问令牌配置无效。');
}

const secrets = token === null ? [] : [token];
const connectionPrefix =
  endpointInfo !== null
    ? buildConnectionPrefix(rawNote, endpointInfo)
    : buildConnectionPrefix(rawNote, undefined, { configured: false });

const client =
  endpointInfo !== null && token !== null
    ? new InkcopClient({ endpoint: endpointInfo, token, version: SERVER_VERSION, log: debug })
    : null;

const READ_ANNOTATIONS = { readOnlyHint: true };
const CALL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const genericTools = [
  {
    name: GENERIC_READ_TOOL,
    description:
      connectionPrefix +
      '列出当前 InkCop 服务开放的全部工具（名称、说明、是否只读；可选返回完整参数结构）。工具数量超过 62 个时，未直接出现在工具清单里的工具可以用 call_inkcop_tool 调用；可先用本工具按关键词查找工具与参数。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '选填：按工具名或说明里的关键词筛选（不区分大小写）。',
        },
        full: {
          type: 'boolean',
          description: '选填：为 true 时同时返回每个工具的完整参数结构（默认只返回简要列表）。',
        },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: GENERIC_CALL_TOOL,
    description:
      connectionPrefix +
      '调用当前 InkCop 服务开放的任意工具（包括未直接列在工具清单里的工具）。调用前可先用 read_inkcop_tools 查明工具名与参数；tool_name 必须是 InkCop 工具清单里的名称。写入或删除类工具会按宿主确认流程先征得用户同意。',
    inputSchema: {
      type: 'object',
      properties: {
        tool_name: {
          type: 'string',
          description: '要调用的 InkCop 工具名称（来自 read_inkcop_tools 或当前工具清单）。',
        },
        arguments: {
          type: 'object',
          description: '选填：传给该工具的参数对象（默认 {}）。',
          additionalProperties: true,
        },
      },
      required: ['tool_name'],
    },
    annotations: CALL_ANNOTATIONS,
  },
];

const INSTRUCTIONS =
  connectionPrefix +
  '这些工具来自用户绑定的 InkCop 服务：开放哪些工具由用户在 InkCop 中为该服务勾选决定，实际清单以当前注册的工具和 read_inkcop_tools 的结果为准。' +
  '工具描述前缀的「当前连接」用于确认目标；Bot 绑定了多个连接时，先确认用户指的是哪个连接，不要混淆。' +
  '每次列工具都会向 InkCop 现拉最新清单；如果所需能力没有直接出现在工具清单里（例如该服务开放了超过 62 个工具），先用 read_inkcop_tools 找到工具名与参数，再用 call_inkcop_tool 调用。' +
  '写入、删除或会改变 InkCop 数据 / 执行外部操作的工具，调用前必须先向用户复述对象并取得明确同意（宿主也会请求确认）；只读工具可直接调用。' +
  'InkCop 服务单次工具调用有 30 秒上限，耗时操作请拆成多步；InkCop 未运行或该服务未启动时调用会报错，提示用户启动后重试。' +
  '不要尝试读取或复述访问令牌，工具输出与错误中只显示脱敏信息。';

/** @returns {InkcopClient} */
function ensureReady() {
  if (endpointInfo === null) throw endpointError ?? new ToolError('NOT_CONFIGURED', '接口地址尚未配置。');
  if (token === null) throw tokenError ?? new ToolError('TOKEN_MISSING', '访问令牌尚未配置。');
  if (client === null) throw new ToolError('NOT_CONFIGURED', 'InkCop 连接尚未配置。');
  return client;
}

/** @param {Record<string, unknown>} args */
function parseReadArgs(args) {
  const rawQuery = args.query;
  if (rawQuery !== undefined && typeof rawQuery !== 'string') {
    throw new ToolError('INVALID_ARGS', 'query 必须是字符串（选填）。');
  }
  const rawFull = args.full;
  if (rawFull !== undefined && typeof rawFull !== 'boolean') {
    throw new ToolError('INVALID_ARGS', 'full 必须是 true 或 false（选填）。');
  }
  return { query: typeof rawQuery === 'string' ? rawQuery.trim() : '', full: rawFull === true };
}

/**
 * @param {Record<string, unknown>} args
 * @param {AbortSignal} signal
 */
async function handleReadTools(args, signal) {
  const { query, full } = parseReadArgs(args);
  const active = ensureReady();
  const upstreamTools = await active.listTools({ signal });
  const plan = buildToolPlan(upstreamTools, { prefix: connectionPrefix, secrets });
  const needle = query.toLowerCase();
  const matched =
    needle === ''
      ? plan.listed
      : plan.listed.filter(
          (item) =>
            item.name.toLowerCase().includes(needle) ||
            item.description.toLowerCase().includes(needle),
        );
  const tools = matched.map((item) => {
    const row = {
      name: item.name,
      description: truncateText(item.description, full ? 1000 : 200),
      read_only: item.readOnly,
      direct: item.direct,
    };
    if (full) row.input_schema = item.inputSchema;
    return row;
  });
  const payload = {
    connection: {
      note: rawNote === '' ? null : rawNote,
      endpoint: `${endpointInfo.host}${endpointInfo.pathname}`,
      token_configured: true,
      total_tools: plan.total,
      directly_listed: plan.directCount,
      via_call_tool: plan.total - plan.directCount,
      direct_tool_limit: MIRRORED_TOOL_LIMIT,
    },
    matched: matched.length,
    total: plan.total,
    tools,
  };
  const notes = [];
  if (matched.length === 0) {
    notes.push(
      query === ''
        ? '该 InkCop 服务当前没有开放任何工具；请让用户在 InkCop 设置的服务页为这个服务勾选要开放的工具，并重启该服务。'
        : `没有名称或说明包含「${truncateText(query, 60)}」的工具；可去掉 query 再查看全部。`,
    );
  } else if (plan.total > plan.directCount) {
    notes.push(
      'direct=false 的工具没有直接出现在工具清单里；用 call_inkcop_tool（tool_name + arguments）调用。',
    );
  }
  if (full) notes.push('full=true 时返回完整参数结构；内容过长可先用 query 缩小范围。');
  if (notes.length > 0) payload.note = notes.join(' ');
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: false,
  };
}

/**
 * @param {Record<string, unknown>} args
 * @param {AbortSignal} signal
 */
async function handleCallGeneric(args, signal) {
  const rawToolName = args.tool_name;
  if (typeof rawToolName !== 'string' || rawToolName.trim() === '') {
    throw new ToolError(
      'INVALID_ARGS',
      '缺少 tool_name：请先用 read_inkcop_tools 查出要调用的工具名称，并作为 tool_name 传入。',
    );
  }
  const toolName = rawToolName.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(toolName)) {
    throw new ToolError(
      'INVALID_ARGS',
      'tool_name 只能包含字母、数字、下划线、点号和连字符；请使用 read_inkcop_tools 返回的工具名称。',
    );
  }
  if (GENERIC_TOOL_NAMES.includes(toolName)) {
    throw new ToolError(
      'INVALID_ARGS',
      '不能通过 call_inkcop_tool 调用 read_inkcop_tools 或 call_inkcop_tool 自身；直接调用对应工具即可。',
    );
  }
  let toolArgs = {};
  if (args.arguments !== undefined) {
    if (!isPlainObject(args.arguments)) {
      throw new ToolError(
        'INVALID_ARGS',
        'arguments 必须是 JSON 对象（键值对），例如 {"documentId": 123}；不能是数组、字符串或 null。',
      );
    }
    toolArgs = args.arguments;
  }
  const active = ensureReady();
  return await active.callTool(toolName, toolArgs, { signal });
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {AbortSignal} signal
 */
async function handleMirroredTool(name, args, signal) {
  const active = ensureReady();
  return await active.callTool(name, args, { signal });
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {AbortSignal} signal
 */
async function dispatch(name, args, signal) {
  if (name === GENERIC_READ_TOOL) return await handleReadTools(args, signal);
  if (name === GENERIC_CALL_TOOL) return await handleCallGeneric(args, signal);
  return await handleMirroredTool(name, args, signal);
}

/** 每次向上游现拉最新工具清单；失败时仍暴露两个通用工具（调用时会给出可操作错误）。 */
async function listServerTools() {
  if (client === null) return [...genericTools];
  let upstreamTools = [];
  try {
    upstreamTools = await client.listTools();
  } catch (error) {
    debug('tools/list upstream failed: ' + truncateText(redactSecrets(errorText(error), secrets), 300));
  }
  const plan = buildToolPlan(upstreamTools, { prefix: connectionPrefix, secrets });
  return [...plan.mirrored, ...genericTools];
}

// --- JSON-RPC / MCP stdio ---------------------------------------------------------

/** @type {Map<string, AbortController>} */
const inFlight = new Map();

/** @param {unknown} message */
function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

/** @param {unknown} id @param {number} code @param {string} message */
function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

/** @param {Record<string, unknown>} request */
async function handleRequest(request) {
  const id = request.id;
  const method = typeof request.method === 'string' ? request.method : '';
  if (method === 'initialize') {
    const params =
      request.params !== null && typeof request.params === 'object' ? request.params : {};
    const requested = params.protocolVersion;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion:
          typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
            ? requested
            : PROTOCOL_FALLBACK,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      },
    });
    return;
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    const tools = await listServerTools();
    send({ jsonrpc: '2.0', id, result: { tools } });
    return;
  }
  if (method === 'tools/call') {
    const params =
      request.params !== null && typeof request.params === 'object' ? request.params : {};
    const name = typeof params.name === 'string' ? params.name : '';
    const args = isPlainObject(params.arguments) ? params.arguments : {};
    const controller = new AbortController();
    const key = String(id);
    inFlight.set(key, controller);
    try {
      const result = await dispatch(name, args, controller.signal);
      const safe = sanitizeToolResult(result, secrets);
      send({ jsonrpc: '2.0', id, result: safe });
    } catch (error) {
      const message = redactSecrets(errorText(error), secrets);
      debug(`tool ${name} failed: ${truncateText(message, 300)}`);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: '错误：' + message }],
          isError: true,
        },
      });
    } finally {
      inFlight.delete(key);
    }
    return;
  }
  sendError(id, -32601, 'Method not found: ' + method);
}

/** @param {string} line */
async function handleLine(line) {
  const raw = line.trim();
  if (raw === '') return;
  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }
  // JSON-RPC notification（没有 id）：初始化完成通知 / 取消通知。
  if (typeof request.id === 'undefined') {
    if (request.method === 'notifications/cancelled') {
      const params =
        request.params !== null && typeof request.params === 'object' ? request.params : {};
      const controller = inFlight.get(String(params.requestId));
      if (controller !== undefined) controller.abort();
    }
    return;
  }
  try {
    await handleRequest(request);
  } catch (error) {
    debug(
      'request failed: ' +
        (error instanceof Error ? (error.stack ?? error.message) : String(error)),
    );
    sendError(request.id, -32603, 'Internal error');
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  void handleLine(line);
});
rl.on('close', () => {
  process.exit(0);
});
process.stdout.on('error', (error) => {
  if (error.code !== 'EPIPE') throw error;
});
process.on('uncaughtException', (error) => {
  debug('uncaught: ' + (error.stack ?? error.message));
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  debug('unhandled: ' + (error instanceof Error ? (error.stack ?? error.message) : String(error)));
});
