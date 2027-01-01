#!/usr/bin/env node
/**
 * KepCup 插件投稿 MCP server 入口（stdio）。
 * 实例字段（note / phone）由宿主通过环境变量注入；登录凭据由 CLI 写入本机私有目录，
 * 本进程每次调用前从同一文件读取（CLI 登录 / 重新登录后无需重启即可生效）。
 */
import { ConnectApi, DEFAULT_BASE_URL } from './connect.mjs';
import { text } from './lib.mjs';
import { createJsonRpcServer } from './server.mjs';
import { CredentialStore, defaultStateDir, PendingUploadStore } from './session.mjs';
import { createToolHandler } from './tools.mjs';

const SERVER_NAME = 'kepcup-plugin-submit';
const SERVER_VERSION = '0.1.0';

function debug(line) {
  if (process.env.KEPCUP_PLUGIN_SUBMIT_DEBUG === '1') {
    process.stderr.write(`[plugin-submit] ${line}\n`);
  }
}

const stateDir = text(process.env.KEPCUP_PLUGIN_SUBMIT_STATE_DIR) || defaultStateDir();
const baseUrl = text(process.env.KEPCUP_PLUGIN_SUBMIT_API_BASE) || DEFAULT_BASE_URL;
const store = new CredentialStore({ dir: stateDir });
const pending = new PendingUploadStore({ dir: stateDir });
const api = new ConnectApi({ baseUrl, store, log: debug });
const handler = createToolHandler({
  config: {
    note: text(process.env.KEPCUP_PLUGIN_SUBMIT_NOTE),
    phone: text(process.env.KEPCUP_PLUGIN_SUBMIT_PHONE),
  },
  api,
  store,
  pending,
});

const server = createJsonRpcServer({
  serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  instructions:
    'KepCup 插件投稿：开发者指南 / init_plugin / validate_plugin / check_plugin_package 可直接使用；' +
    '需要 Connect 账号的操作先 get_connect_account，未登录时调用 get_login_command 让用户在终端执行命令完成短信登录（不要把验证码发到对话里）。' +
    '投稿流程：validate_plugin → 打成 .kepcup → check_plugin_package → 用户明确确认 → create_plugin_upload → put_plugin_package → submit_plugin / submit_plugin_version（小包可传 package_path 单步）。' +
    '提交、撤回、下架都是写操作，必须先得到用户明确确认；被拒后提升版本号重提；状态用 list_my_plugins 轮询。',
  tools: handler.tools,
  callTool: handler.callTool,
  debug,
});
server.runStdio();
