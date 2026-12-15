#!/usr/bin/env node
/**
 * 海报生成 MCP server（stdio，newline-delimited JSON-RPC 2.0）。
 *
 * 插件不登录、不调远端：设计由当前 Bot 的模型完成；这里只提供
 * 指导（渐进披露）、确定性校验/lint、应用内置 Electron 浏览器渲染与保存。
 */
import readline from 'node:readline';
import { config, debug } from './config.js';
import { callTool, TOOLS } from './tools.js';

const SERVER_NAME = 'poster-generator';
const SERVER_VERSION = '0.4.3';
const LATEST_PROTOCOL = '2025-06-18';
const SUPPORTED_PROTOCOLS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07']);

let initialized = false;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
}

async function handleRequest(request) {
  const { id, method, params } = request;
  if (typeof method !== 'string') {
    if (id !== undefined) fail(id, -32600, 'Invalid Request');
    return;
  }
  if (id === undefined) {
    // Notifications: initialized / cancelled / cancelled progress; nothing to do.
    if (method === 'notifications/initialized') initialized = true;
    debug(`notification ${method}`);
    return;
  }
  switch (method) {
    case 'initialize': {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : LATEST_PROTOCOL;
      initialized = true;
      reply(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: SERVER_NAME,
          title: '海报生成',
          version: SERVER_VERSION,
        },
        instructions:
          '用 poster_brief（传 bot_home）获取本次简报；通用指导、字体目录、尺寸预算表、DSL、渲染前检查与风格方向索引已内联在技能提示词（SKILL.md）中。决定方向后用 poster_guide 按需读方向卡（可一次读一个或多个），用 render_poster 校验并渲染 PNG。设计由当前 Bot 的模型完成，不需要登录或 API Key。调用保存/读取工具时传 bot_home（系统提示 <bot_home> 的 path），插件会在其中 generator/plugins/poster-generator 保存 PNG 与自带字体的 HTML；渲染使用 KepCup 应用内置的 Electron 浏览器。',
      });
      return;
    }
    case 'ping':
      reply(id, {});
      return;
    case 'tools/list':
      reply(id, { tools: TOOLS });
      return;
    case 'tools/call': {
      const name = typeof params?.name === 'string' ? params.name : '';
      if (name === '') {
        fail(id, -32602, 'tools/call 缺少 name');
        return;
      }
      const args = params?.arguments;
      const result = await callTool(name, args);
      reply(id, result);
      return;
    }
    case 'logging/setLevel':
      reply(id, {});
      return;
    case 'resources/list':
    case 'resources/templates/list':
    case 'prompts/list':
      reply(id, method === 'resources/list' ? { resources: [] } : method === 'resources/templates/list' ? { resourceTemplates: [] } : { prompts: [] });
      return;
    default:
      fail(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let closed = false;

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let payload;
  try {
    payload = JSON.parse(trimmed);
  } catch (error) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${error.message}` } });
    return;
  }
  const messages = Array.isArray(payload) ? payload : [payload];
  for (const message of messages) {
    if (message === null || typeof message !== 'object') {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      continue;
    }
    void handleRequest(message).catch((error) => {
      const id = message.id;
      if (id !== undefined) {
        fail(id, -32603, error instanceof Error ? error.message : String(error));
      }
    });
  }
});

function shutdown() {
  if (closed) return;
  closed = true;
  process.exit(0);
}

rl.on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', (error) => {
  process.stderr.write(`[poster-generator] uncaught: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
});
process.on('unhandledRejection', (error) => {
  process.stderr.write(`[poster-generator] unhandled: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
});

debug(`started v${SERVER_VERSION}; home=${config.kepcupHome}; assets=${config.assetsDir}; initialized=${initialized}`);
