#!/usr/bin/env node
/**
 * LoomVec 连接 MCP server（stdio，newline-delimited JSON-RPC 2.0）。
 *
 * 每个「连接条目」= 插件里的一个本地 MCP 实例；宿主把实例字段（备注、服务地址、
 * API Key）注入为环境变量。一个条目对应一个 LoomVec 连接；多连接由用户在扩展中心
 * 添加多个条目、分别绑定给 Bot 实现。
 *
 * 所有请求经 api.mjs 用 Node fetch 直接调用 LoomVec 的 /api/v1 用户态 REST 接口
 * （X-API-Key 头鉴权）；API Key 只存在于本进程内存，不回显到工具结果或错误消息。
 */
import readline from 'node:readline';
import { LoomvecApi } from './api.mjs';
import {
  DEFAULT_TIMEOUT_MS,
  ToolError,
  hostOf,
  maskApiKey,
  normalizeBaseUrl,
  text,
} from './lib.mjs';
import { createTools } from './tools.mjs';

const SERVER_NAME = 'loomvec';
const SERVER_VERSION = '0.1.0';
const PROTOCOL_FALLBACK = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
]);

const config = {
  note: text(process.env.LOOMVEC_NOTE).replace(/\s+/g, ' '),
  baseUrlRaw: text(process.env.LOOMVEC_BASE_URL),
  apiKeyRaw: text(process.env.LOOMVEC_API_KEY),
  uploadOriginsRaw: text(process.env.LOOMVEC_UPLOAD_ORIGINS),
};

/** @param {string} line */
function debug(line) {
  if (process.env.LOOMVEC_DEBUG === '1') process.stderr.write('[loomvec] ' + line + '\n');
}

let resolvedBaseUrl = '';
let configError = null;
try {
  resolvedBaseUrl = normalizeBaseUrl(config.baseUrlRaw);
} catch (error) {
  configError = error instanceof ToolError ? error : new ToolError('BASE_URL_INVALID', '服务地址配置无效。');
}

const api = new LoomvecApi({
  baseUrl: resolvedBaseUrl,
  apiKey: config.apiKeyRaw,
  allowedUploadOrigins: config.uploadOriginsRaw,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  log: debug,
});

/** 当前连接的标识，写在每个工具描述前面，多连接时 Bot 据此确认目标。 */
function buildConnectionPrefix() {
  if (config.note !== '') {
    const note = config.note.length > 80 ? config.note.slice(0, 80) + '…' : config.note;
    return '当前连接：' + note + '。';
  }
  const host = hostOf(resolvedBaseUrl);
  if (host !== '') return '当前连接：' + host + '（未填备注）。';
  return '当前连接：（尚未配置，请到「扩展中心 → 已安装 → LoomVec 连接 → 管理」填写服务地址与 API Key）。';
}

const ctx = {
  config,
  api,
  connectionPrefix: buildConnectionPrefix(),
  connectionInfo() {
    return {
      note: config.note === '' ? null : config.note,
      baseUrl: resolvedBaseUrl === '' ? null : resolvedBaseUrl,
      host: hostOf(resolvedBaseUrl) || null,
      apiKey: maskApiKey(config.apiKeyRaw),
      apiKeyConfigured: config.apiKeyRaw !== '',
    };
  },
  ensureReady() {
    if (configError !== null) throw configError;
    if (config.apiKeyRaw === '') {
      throw new ToolError(
        'NOT_CONFIGURED',
        '这个连接条目还没有填写 API Key。请让用户打开「扩展中心 → 已安装 → LoomVec 连接 → 管理」编辑该条目，填入在 LoomVec 用户中心创建的 API Key 后再试。',
      );
    }
  },
};

const tools = createTools(ctx);
const toolMap = new Map(tools.map((tool) => [tool.name, tool]));

/** @param {unknown} error */
function errorText(error) {
  if (error instanceof ToolError) return error.message;
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

const INSTRUCTIONS =
  ctx.connectionPrefix +
  '这是 LoomVec 知识库连接。先调用 get_connection_context 确认当前连接备注、身份与 Key 状态；' +
  '用 list_spaces 找到空间，用 search_knowledge 检索知识，用 list_assets / get_asset / list_asset_units 查看资产与分片；' +
  '上传、创建或其它写入后用 list_asset_jobs 轮询处理进度（asset.status：pending → processing → ready / failed）。' +
  '破坏性 / 不可恢复工具（delete_asset / delete_folder / delete_space / delete_units / rebuild_space_graph / delete_knowledge_base / remove_space_member / remove_knowledge_base_member / rollback_graph_merge）调用前必须先向用户复述对象并取得明确同意；call_loomvec_api 可发起任意写请求（含 DELETE），同样只在用户明确要求时使用。' +
  '多个连接时每次都要核对连接备注，不要混淆。';

// --- JSON-RPC / MCP stdio ---------------------------------------------------------

const inFlight = new Map();

/** @param {string} name @param {Record<string, unknown>} args @param {AbortSignal} signal */
async function dispatch(name, args, signal) {
  const tool = toolMap.get(name);
  if (tool === undefined) {
    throw new ToolError('UNKNOWN_TOOL', '未知工具：' + name);
  }
  return tool.run(ctx, args, signal);
}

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
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
        })),
      },
    });
    return;
  }
  if (method === 'tools/call') {
    const params =
      request.params !== null && typeof request.params === 'object' ? request.params : {};
    const name = typeof params.name === 'string' ? params.name : '';
    const args =
      params.arguments !== null &&
      typeof params.arguments === 'object' &&
      !Array.isArray(params.arguments)
        ? params.arguments
        : {};
    const controller = new AbortController();
    inFlight.set(String(id), controller);
    try {
      const content = await dispatch(name, args, controller.signal);
      // S3：成功响应统一兜底脱敏（不只依赖各工具自己调用 redact）。
      const safeContent = api.redact(content);
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: safeContent }], isError: false },
      });
    } catch (error) {
      const message = api.redact(errorText(error));
      debug('tool ' + name + ' failed: ' + message);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: '错误：' + message }],
          isError: true,
        },
      });
    } finally {
      inFlight.delete(String(id));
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
