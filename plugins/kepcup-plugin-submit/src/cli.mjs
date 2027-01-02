#!/usr/bin/env node
/**
 * 独立终端登录 CLI（随 MCPB 打包为同目录 cli.mjs）。
 *
 *   <node> "<安装目录>/cli.mjs" login                     交互式短信验证码登录
 *   <node> "<安装目录>/cli.mjs" login --phone +86...      指定手机号
 *   <node> "<安装目录>/cli.mjs" status [--phone +86...]   查看本机登录状态
 *   <node> "<安装目录>/cli.mjs" logout --phone +86...     登出并删除本机凭据
 *
 * 验证码只在用户自己的终端输入；CLI 不打印 token，也不把手机号写进凭据文件
 * （凭据按 sha256(手机号) 寻址，与插件进程读取同一份文件）。
 */
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { ConnectApi, credentialsFromTokenPair, DEFAULT_BASE_URL } from './connect.mjs';
import { devicePlatformOf, maskPhone, normalizePhone, redactText, text } from './lib.mjs';
import { CredentialStore, defaultStateDir } from './session.mjs';

const CLI_VERSION = '0.1.0';

const USAGE = `KepCup 插件投稿 · Connect 登录 CLI（v${CLI_VERSION}）

用法：
  login [--phone <E.164>]    短信验证码登录并保存本机凭据
  status [--phone <E.164>]   查看本机保存的登录状态（不显示 token）
  logout --phone <E.164>     登出并删除本机凭据
  help                       显示本帮助

说明：
  - 手机号必须与 KepCup 插件条目里填写的手机号一致（E.164，如 +8613800000000）。
  - 验证码 5 分钟有效、60 秒后可重发、单条最多 5 次尝试；验证码只需在本终端输入。
  - 凭据保存在 ~/.kepcup/plugin-data/io.kepcup/plugin-submit/（目录 0700、文件 0600），
    按 sha256(手机号) 命名，不保存明文手机号，也不打印 token。
`;

async function defaultAsk(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** @param {string[]} argv */
export function parseCliArgs(argv) {
  const list = [...argv];
  const flags = {};
  let command = '';
  for (let index = 0; index < list.length; index += 1) {
    const token = list[index];
    if (token === '--help' || token === '-h') {
      flags.help = true;
      continue;
    }
    if (token === '--version' || token === '-v') {
      flags.version = true;
      continue;
    }
    if (token.startsWith('--phone=')) {
      flags.phone = token.slice('--phone='.length);
      continue;
    }
    if (token === '--phone') {
      const value = list[index + 1];
      if (value === undefined || value.startsWith('--')) {
        return {
          command: 'error',
          message: '--phone 需要一个手机号参数（E.164，如 +8613800000000）',
        };
      }
      flags.phone = value;
      index += 1;
      continue;
    }
    if (token.startsWith('-')) {
      return { command: 'error', message: `未知参数：${token}` };
    }
    if (command === '') {
      command = token;
      continue;
    }
    return { command: 'error', message: `多余的参数：${token}` };
  }
  if (flags.version) return { command: 'version', flags };
  if (flags.help || command === '') return { command: 'help', flags };
  if (!['login', 'status', 'logout'].includes(command)) {
    return { command: 'error', message: `未知命令：${command}` };
  }
  return { command, flags };
}

function sanitizeError(error, phone = '') {
  let message = error instanceof Error ? error.message : String(error);
  if (phone !== '') message = message.split(phone).join(maskPhone(phone));
  message = redactText(message, phone === '' ? [] : [phone]);
  return message;
}

function isoTime(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '—';
  return new Date(Number(ms)).toISOString();
}

/**
 * CLI 主入口。io 可注入（测试用），默认读写 process.stdin / stdout / stderr 与全局 fetch。
 * @param {string[]} argv
 * @param {{
 *   stdout?: (text: string) => void,
 *   stderr?: (text: string) => void,
 *   ask?: (question: string) => Promise<string>,
 *   env?: Record<string, string | undefined>,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   platform?: string,
 *   hostname?: string,
 * }} [io]
 * @returns {Promise<number>}
 */
export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? ((value) => void process.stdout.write(value));
  const stderr = io.stderr ?? ((value) => void process.stderr.write(value));
  const ask = io.ask ?? defaultAsk;
  const env = io.env ?? process.env;
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;
  const now = io.now ?? (() => Date.now());
  const platform = io.platform ?? process.platform;
  const hostname = io.hostname ?? (os.hostname() || 'KepCup 插件投稿 CLI');

  const parsed = parseCliArgs(argv);
  if (parsed.command === 'help') {
    stdout(USAGE);
    return 0;
  }
  if (parsed.command === 'version') {
    stdout(`${CLI_VERSION}\n`);
    return 0;
  }
  if (parsed.command === 'error') {
    stderr(`kepcup-plugin-submit: ${parsed.message}\n\n${USAGE}`);
    return 2;
  }

  const stateDir = text(env.KEPCUP_PLUGIN_SUBMIT_STATE_DIR) || defaultStateDir(env);
  const baseUrl = text(env.KEPCUP_PLUGIN_SUBMIT_API_BASE) || DEFAULT_BASE_URL;
  const store = new CredentialStore({ dir: stateDir });
  let api;
  try {
    api = new ConnectApi({ baseUrl, store, fetchImpl });
  } catch (error) {
    stderr(`kepcup-plugin-submit: ${sanitizeError(error)}\n`);
    return 2;
  }
  const phoneFlag =
    parsed.flags.phone !== undefined && text(parsed.flags.phone) !== ''
      ? text(parsed.flags.phone)
      : undefined;

  if (parsed.command === 'login')
    return await login({ api, store, ask, stdout, stderr, phoneFlag, now, platform, hostname });
  if (parsed.command === 'status') return await status({ store, stdout, stderr, phoneFlag, now });
  if (parsed.command === 'logout') return await logout({ api, store, stdout, stderr, phoneFlag });
  return 2;
}

async function login({ api, store, ask, stdout, stderr, phoneFlag, now, platform, hostname }) {
  let phoneInput = phoneFlag;
  if (phoneInput === undefined) {
    try {
      phoneInput = await ask('Connect 账号手机号（E.164，如 +8613800000000）：');
    } catch {
      stderr('已取消。\n');
      return 1;
    }
  }
  let phone;
  try {
    phone = normalizePhone(phoneInput);
  } catch (error) {
    stderr(`错误：${sanitizeError(error)}\n`);
    return 1;
  }

  stdout(`正在向 ${maskPhone(phone)} 发送短信验证码...\n`);
  let sent;
  try {
    sent = await api.sendSmsCode({ phone, clientType: 'cli', purpose: 'login' });
  } catch (error) {
    stderr(`发送验证码失败：${sanitizeError(error, phone)}\n`);
    return 1;
  }
  const requestId = text(sent?.requestId);
  const expiresSec = Number.isFinite(Number(sent?.expiresInSec)) ? Number(sent.expiresInSec) : 300;
  const resendSec = Number.isFinite(Number(sent?.resendAfterSec))
    ? Number(sent.resendAfterSec)
    : 60;
  stdout(
    `验证码已发送到 ${maskPhone(phone)}（${expiresSec} 秒内有效，${resendSec} 秒后可重发；单条最多 5 次尝试）。\n`,
  );

  let codeInput;
  try {
    codeInput = await ask('请输入短信验证码（4–8 位数字）：');
  } catch {
    stderr('已取消。\n');
    return 1;
  }
  const code = text(codeInput).replace(/\s+/g, '');
  if (!/^\d{4,8}$/.test(code)) {
    stderr('错误：验证码格式不正确（应为 4–8 位数字）。\n');
    return 1;
  }

  let pair;
  try {
    pair = await api.verifySmsCode({
      phone,
      code,
      requestId: requestId === '' ? undefined : requestId,
      device: {
        platform: devicePlatformOf(platform),
        deviceName: hostname.slice(0, 120),
        appVersion: CLI_VERSION,
      },
    });
  } catch (error) {
    stderr(`登录失败：${sanitizeError(error, phone)}\n`);
    return 1;
  }

  let creds;
  try {
    creds = credentialsFromTokenPair(pair, now());
  } catch (error) {
    stderr(`登录响应异常：${sanitizeError(error, phone)}\n`);
    return 1;
  }
  try {
    await store.saveLocked(phone, creds);
  } catch (error) {
    stderr(`登录成功，但保存本机凭据失败：${sanitizeError(error, phone)}\n`);
    return 1;
  }
  const display = creds.user?.displayName ? `（${creds.user.displayName}）` : '';
  stdout(`登录成功${display}：${maskPhone(phone)}。凭据已保存到本机，可以回到 KepCup 对话继续。\n`);
  return 0;
}

async function status({ store, stdout, stderr, phoneFlag, now }) {
  if (phoneFlag !== undefined) {
    let phone;
    try {
      phone = normalizePhone(phoneFlag);
    } catch (error) {
      stderr(`错误：${sanitizeError(error)}\n`);
      return 2;
    }
    const creds = await store.load(phone);
    if (creds === null) {
      stdout(`手机号 ${maskPhone(phone)} 在本机尚未登录（没有保存的凭据）。\n`);
      return 0;
    }
    const accessValid = creds.accessExpiresAt > now();
    const refreshExpired = creds.refreshExpiresAt > 0 && creds.refreshExpiresAt <= now();
    stdout(
      [
        `账号：${creds.user?.displayName || '（未知）'}`,
        `手机号：${maskPhone(phone)}`,
        `状态：${refreshExpired ? 'refresh token 已过期，需要重新登录' : accessValid ? '已登录（access token 有效）' : '已登录（access token 已过期，使用时自动刷新）'}`,
        `access 过期时间：${isoTime(creds.accessExpiresAt)}`,
        `refresh 过期时间：${isoTime(creds.refreshExpiresAt)}`,
        `凭据文件目录：${store.dir}`,
      ].join('\n') + '\n',
    );
    return 0;
  }
  const rows = await store.listSummaries();
  if (rows.length === 0) {
    stdout('本机没有已保存的登录凭据。用 login 登录；查看指定账号请加 --phone <E.164>。\n');
    return 0;
  }
  stdout(`本机共有 ${rows.length} 份登录凭据（加 --phone <E.164> 查看指定账号详情）：\n`);
  for (const row of rows) {
    const expired = row.refreshExpiresAt > 0 && row.refreshExpiresAt <= now();
    stdout(
      `- ${row.file}  账号：${row.displayName || '（未知）'}  状态：${expired ? 'refresh 已过期' : '已保存'}  保存于 ${isoTime(row.savedAt)}\n`,
    );
  }
  return 0;
}

async function logout({ api, store, stdout, stderr, phoneFlag }) {
  if (phoneFlag === undefined) {
    stderr('用法：logout --phone <E.164 手机号>\n');
    return 2;
  }
  let phone;
  try {
    phone = normalizePhone(phoneFlag);
  } catch (error) {
    stderr(`错误：${sanitizeError(error)}\n`);
    return 2;
  }
  const lockPath = store.lockFileFor(phone);
  // logout / clear 与刷新共用同一把凭据锁：避免并发中的刷新在登出之后把新凭据写回。
  const { creds, removed } = await store.withLock(lockPath, async () => {
    const loaded = await store.load(phone);
    if (loaded === null) {
      const cleared = await store.clear(phone).catch(() => false);
      return { creds: null, removed: cleared };
    }
    await store.clear(phone);
    return { creds: loaded, removed: true };
  });
  if (creds === null) {
    stdout(
      `手机号 ${maskPhone(phone)} 本机没有登录凭据${removed ? '（已清理残留）' : ''}，无需退出。\n`,
    );
    return 0;
  }
  let remoteOk = true;
  try {
    await api.logout({ refreshToken: creds.refreshToken });
  } catch (error) {
    remoteOk = false;
    stderr(`通知服务端登出失败（仍会删除本机凭据）：${sanitizeError(error, phone)}\n`);
  }
  stdout(
    `已退出登录并删除本机凭据（${maskPhone(phone)}）${remoteOk ? '，服务端会话已吊销' : ''}。\n`,
  );
  return 0;
}

function isMain() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMain()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
