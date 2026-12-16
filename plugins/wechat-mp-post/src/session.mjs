/**
 * access_token 的本地缓存。
 *
 * 每个公众号（按 AppID 的 SHA-256 前缀）一个文件，互不干扰：
 * - 目录：`{KEPCUP_HOME 或 ~/.kepcup}/plugin-data/io.kepcup/wechat-mp-post/`（0700）；
 * - 文件：`token-<hash>.json`（0600，原子写入）；内容只有缓存的 access_token、
 *   过期时间与保存时间——**不写 AppSecret**，也不把 token 写进日志 / 错误消息；
 * - 测试 / 联调可用 `WECHAT_MP_STATE_DIR` 覆盖目录。
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { text } from './lib.mjs';

export const PLUGIN_DATA_ID = ['io.kepcup', 'wechat-mp-post'];

/**
 * 插件的私有数据目录：`{home}/plugin-data/{ns}/{name}/`。
 * @param {Record<string, string | undefined>} [env]
 */
export function defaultStateDir(env = process.env) {
  const home = text(env.KEPCUP_HOME) || path.join(os.homedir(), '.kepcup');
  return path.join(home, 'plugin-data', ...PLUGIN_DATA_ID);
}

/** AppID → 文件名（不可逆；同一 AppID 稳定，不同 AppID 互不影响）。 */
function tokenFileName(appId) {
  return `token-${createHash('sha256').update(appId).digest('hex').slice(0, 24)}.json`;
}

export class TokenStore {
  /** @type {string} */
  #dir;

  /** @param {{ dir: string }} input */
  constructor(input) {
    this.#dir = path.resolve(input.dir);
  }

  get dir() {
    return this.#dir;
  }

  /** @param {string} appId */
  #fileFor(appId) {
    if (text(appId) === '') throw new Error('invalid appId');
    return path.join(this.#dir, tokenFileName(appId));
  }

  /**
   * 读取该 AppID 的 token 缓存；不存在 / 损坏 / 过期都返回 null。
   * @param {string} appId
   * @returns {Promise<{ accessToken: string, expiresAt: number, savedAt: number } | null>}
   */
  async load(appId) {
    let raw;
    try {
      raw = await readFile(this.#fileFor(appId), 'utf8');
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
    const accessToken = text(parsed.accessToken);
    const expiresAt = Number(parsed.expiresAt);
    if (accessToken === '' || !Number.isFinite(expiresAt)) return null;
    return {
      accessToken,
      expiresAt,
      savedAt: Number.isFinite(parsed.savedAt) ? parsed.savedAt : 0,
    };
  }

  /**
   * 保存 token 缓存（原子替换：先写临时文件再 rename）。权限尽力收紧到 0700 / 0600。
   * @param {string} appId
   * @param {{ accessToken: string, expiresAt: number }} input
   */
  async save(appId, input) {
    const target = this.#fileFor(appId);
    const accessToken = text(input.accessToken);
    if (accessToken === '') throw new Error('empty token');
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await chmod(this.#dir, 0o700).catch(() => {});
    const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    const body = JSON.stringify(
      {
        version: 1,
        accessToken,
        expiresAt: Number(input.expiresAt),
        savedAt: Date.now(),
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
   * 删除该 AppID 的 token 缓存；返回是否真的删掉了文件。
   * @param {string} appId
   */
  async clear(appId) {
    try {
      await rm(this.#fileFor(appId));
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }
}
