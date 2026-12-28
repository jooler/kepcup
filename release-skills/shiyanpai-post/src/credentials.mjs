/**
 * 登录凭据的本地持久化（单账号）。
 *
 * - 目录：`~/.config/shiyanpai-post/`（0700）；
 * - 凭据文件：`credentials.json`（0600，原子写入）：`{ version, token, savedAt, mobileMasked, account }`；
 *   只存 token、保存时间、脱敏手机号与账号展示信息，**不存原始手机号**；
 * - 两段式登录的临时状态：`pending-login.json`（0600，15 分钟有效），只存待验证的手机号与发送时间，
 *   验证成功 / logout 后删除；
 * - 这里不记录 token 到日志，也不把 token 拼进任何错误消息。
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { text } from './lib.mjs';

export const CONFIG_DIR_NAME = 'shiyanpai-post';
export const CREDENTIALS_FILE = 'credentials.json';
export const PENDING_FILE = 'pending-login.json';
/** 两段式登录的等待窗口：超过后要求重新发送验证码。 */
export const PENDING_TTL_MS = 15 * 60_000;

/** 固定放在用户 home 下的 `.config/shiyanpai-post`（不支持用环境变量改路径）。 */
export function defaultConfigDir() {
  return path.join(os.homedir(), '.config', CONFIG_DIR_NAME);
}

/** 原子写一个 0600 的 JSON 文件；目录 0700。 */
async function writePrivateJson(dir, filename, value) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // mkdir 的 mode 只对新建目录生效；已存在时补一次 chmod（失败忽略：Windows 无 POSIX 位）。
  await chmod(dir, 0o700).catch(() => {});
  const target = path.join(dir, filename);
  const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600).catch(() => {});
    await rename(temporary, target);
    await chmod(target, 0o600).catch(() => {});
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function readJson(dir, filename) {
  let raw;
  try {
    raw = await readFile(path.join(dir, filename), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unreadable' };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'corrupt' };
    }
    return { status: 'ok', value: parsed };
  } catch {
    return { status: 'corrupt' };
  }
}

export class CredentialStore {
  /** @param {{ dir: string }} input */
  constructor(input) {
    this.dir = path.resolve(input.dir);
  }

  get credentialsPath() {
    return path.join(this.dir, CREDENTIALS_FILE);
  }

  get pendingPath() {
    return path.join(this.dir, PENDING_FILE);
  }

  /**
   * 读取本机保存的凭据。
   * @returns {Promise<
   *   | { status: 'missing' }
   *   | { status: 'corrupt' }
   *   | { status: 'ok', credentials: {
   *       token: string,
   *       savedAt: number,
   *       mobileMasked: string,
   *       account: { userId: number | null, nickName: string, postPermission: number | null } | null,
   *     } }
   * >}
   */
  async load() {
    const result = await readJson(this.dir, CREDENTIALS_FILE);
    if (result.status !== 'ok')
      return { status: result.status === 'missing' ? 'missing' : 'corrupt' };
    const value = result.value;
    const token = typeof value.token === 'string' ? value.token.trim() : '';
    if (token === '') return { status: 'corrupt' };
    const rawAccount = value.account;
    const account =
      rawAccount !== null && typeof rawAccount === 'object' && !Array.isArray(rawAccount)
        ? {
            userId: Number.isInteger(rawAccount.userId) ? rawAccount.userId : null,
            nickName: text(rawAccount.nickName),
            postPermission:
              typeof rawAccount.postPermission === 'number' &&
              Number.isFinite(rawAccount.postPermission)
                ? rawAccount.postPermission
                : null,
          }
        : null;
    return {
      status: 'ok',
      credentials: {
        token,
        savedAt: Number.isFinite(value.savedAt) ? value.savedAt : 0,
        mobileMasked: text(value.mobileMasked),
        account,
      },
    };
  }

  /**
   * 保存凭据（原子替换）。失败由调用方转成友好提示。
   * @param {{ token: string, mobileMasked: string, account: { userId: number | null, nickName: string, postPermission?: number | null } | null }} input
   */
  async save(input) {
    const token = text(input.token);
    if (token === '') throw new Error('empty token');
    await writePrivateJson(this.dir, CREDENTIALS_FILE, {
      version: 1,
      token,
      savedAt: Date.now(),
      mobileMasked: text(input.mobileMasked),
      account: input.account ?? null,
    });
  }

  /** 删除凭据文件；返回是否真的删掉了文件。 */
  async clear() {
    try {
      await rm(this.credentialsPath);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }

  /** 记录两段式登录第 1 步发送验证码用的手机号（仅 15 分钟有效）。 */
  async savePending(mobile, sentAt = Date.now()) {
    await writePrivateJson(this.dir, PENDING_FILE, {
      version: 1,
      mobile,
      sentAt,
    });
  }

  /**
   * @returns {Promise<
   *   | { status: 'missing' }
   *   | { status: 'invalid' }
   *   | { status: 'expired' }
   *   | { status: 'ok', mobile: string, sentAt: number }
   * >}
   */
  async loadPending(now = Date.now()) {
    const result = await readJson(this.dir, PENDING_FILE);
    if (result.status === 'missing') return { status: 'missing' };
    if (result.status !== 'ok') return { status: 'invalid' };
    const value = result.value;
    const mobile = typeof value.mobile === 'string' ? value.mobile.replace(/[\s-]+/g, '') : '';
    const sentAt = Number.isFinite(value.sentAt) ? value.sentAt : 0;
    if (!/^1\d{10}$/.test(mobile) || sentAt <= 0) return { status: 'invalid' };
    if (now - sentAt > PENDING_TTL_MS || sentAt > now + 60_000) return { status: 'expired' };
    return { status: 'ok', mobile, sentAt };
  }

  async clearPending() {
    try {
      await rm(this.pendingPath);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }
}
