/**
 * 登录凭据的本地持久化。
 *
 * 插件用 poster_generator 自己的邮箱 + 密码登录，服务端下发 `pg_session` Cookie
 * （HttpOnly JWT，7 天）。插件把 Cookie 的 **token 值**保存到本机，后续请求以
 * `Cookie: pg_session=<token>` 发出——不等同于浏览器 Cookie 存储，密码本身不落盘。
 *
 * - 目录：`{KEPCUP_HOME 或 ~/.kepcup}/plugin-data/io.kepcup/poster-generator/`
 *   （0700；与宿主给执行型插件分配的私有数据目录同一约定，卸载插件时会被清理）；
 * - 文件：`session-<sha256(邮箱) 前 24 位>.json`（0600，原子写入）；内容只有
 *   session token、保存时间与账号展示信息——**不写邮箱 / 密码**；
 * - 测试 / 联调可用 `POSTER_GENERATOR_STATE_DIR` 覆盖目录。
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { text } from './lib.mjs';

export const PLUGIN_DATA_ID = ['io.kepcup', 'poster-generator'];

/**
 * 插件的私有数据目录：`{home}/plugin-data/{ns}/{name}/`。
 * `KEPCUP_HOME` 与宿主一致（默认 `~/.kepcup`）；MCP 子进程继承宿主环境变量。
 * @param {Record<string, string | undefined>} [env]
 */
export function defaultStateDir(env = process.env) {
  const home = text(env.KEPCUP_HOME) || path.join(os.homedir(), '.kepcup');
  return path.join(home, 'plugin-data', ...PLUGIN_DATA_ID);
}

/** 邮箱 → 文件名（不可逆；同一邮箱稳定，不同邮箱互不影响）。 */
function sessionFileName(email) {
  return `session-${createHash('sha256').update(email).digest('hex').slice(0, 24)}.json`;
}

/**
 * 账号存储分区：同一插件的多个账号共用一个插件数据目录，但图片 / 任务快照
 * 必须按账号隔离，避免绑定不同账号的 Bot 互相看到对方生成的内容。
 * @param {string} email
 */
export function accountScope(email) {
  return createHash('sha256').update(email).digest('hex').slice(0, 16);
}

export class SessionStore {
  /** @type {string} */
  #dir;

  /** @param {{ dir: string }} input */
  constructor(input) {
    this.#dir = path.resolve(input.dir);
  }

  get dir() {
    return this.#dir;
  }

  /** @param {string} email */
  #fileFor(email) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('invalid email');
    return path.join(this.#dir, sessionFileName(email));
  }

  /**
   * 读取该邮箱已保存的凭据；文件不存在 / 损坏 / 结构不对都按「未登录」处理。
   * @param {string} email
   * @returns {Promise<{ token: string, savedAt: number, account: { id: string, nickname: string } | null } | null>}
   */
  async load(email) {
    let raw;
    try {
      raw = await readFile(this.#fileFor(email), 'utf8');
    } catch {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const token = text(parsed.token);
    if (token === '') return null;
    const account =
      parsed.account !== null &&
      typeof parsed.account === 'object' &&
      !Array.isArray(parsed.account)
        ? {
            id: text(parsed.account.id),
            nickname: text(parsed.account.nickname),
          }
        : null;
    return {
      token,
      savedAt: Number.isFinite(parsed.savedAt) ? parsed.savedAt : 0,
      account,
    };
  }

  /**
   * 保存凭据（原子替换：先写临时文件再 rename）。目录 / 文件权限尽力收紧到 0700 / 0600。
   * @param {string} email
   * @param {{ token: string, account: { id: string, nickname: string } | null }} input
   */
  async save(email, input) {
    const target = this.#fileFor(email);
    const token = text(input.token);
    if (token === '') throw new Error('empty token');
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    // mkdir 的 mode 只对新建目录生效；已存在时补一次 chmod（失败可以忽略：Windows）。
    await chmod(this.#dir, 0o700).catch(() => {});
    const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    const body = JSON.stringify(
      {
        version: 1,
        token,
        savedAt: Date.now(),
        account: input.account ?? null,
      },
      null,
      2,
    );
    try {
      await writeFile(temporary, body, { mode: 0o600 });
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  /**
   * 删除该邮箱的凭据；返回是否真的删掉了文件。
   * @param {string} email
   */
  async clear(email) {
    try {
      await rm(this.#fileFor(email));
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }

  /**
   * 只有在磁盘上的 token 仍是 `expectedToken` 时才删除：旧的 401 不能抹掉
   * 另一进程刚写入的新会话。expectedToken 省略时等同于 clear。
   * @param {string} email
   * @param {string} expectedToken
   */
  async clearIfToken(email, expectedToken) {
    if (expectedToken === '') return false;
    const saved = await this.load(email);
    if (saved === null) return false;
    if (saved.token !== expectedToken) return false;
    return this.clear(email);
  }
}
