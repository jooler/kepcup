/**
 * 登录凭据的本地持久化。
 *
 * 实研派用手机号 + 短信验证码换成员 JWT；JWT 由**插件自己**保存（不再让用户手填
 * API token）。每个条目对应一个手机号，凭据按手机号的 SHA-256 前缀分文件存放：
 *
 * - 目录：`{KEPCUP_HOME 或 ~/.kepcup}/plugin-data/io.kepcup/shiyanpai-post/`
 *   （0700；与宿主给执行型插件分配的私有数据目录同一约定，卸载插件时会被清理）；
 * - 文件：`session-<hash>.json`（0600，原子写入）；内容只有 token、保存时间与账号
 *   展示信息——**不写手机号**（手机号来自条目表单，文件本身按它的哈希寻址）；
 * - 测试 / 联调可用 `SHIYANPAI_STATE_DIR` 覆盖目录。
 *
 * 这里不记录 token 到日志，也不把 token 拼进任何错误消息。
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { text } from './lib.mjs';

export const PLUGIN_DATA_ID = ['io.kepcup', 'shiyanpai-post'];

/**
 * 插件的私有数据目录：`{home}/plugin-data/{ns}/{name}/`。
 * `KEPCUP_HOME` 与宿主一致（默认 `~/.kepcup`）；MCP 子进程继承宿主环境变量。
 * @param {Record<string, string | undefined>} [env]
 */
export function defaultStateDir(env = process.env) {
  const home = text(env.KEPCUP_HOME) || path.join(os.homedir(), '.kepcup');
  return path.join(home, 'plugin-data', ...PLUGIN_DATA_ID);
}

/** 手机号 → 文件名（不可逆；同一手机号稳定，不同手机号互不影响）。 */
function sessionFileName(mobile) {
  return `session-${createHash('sha256').update(mobile).digest('hex').slice(0, 24)}.json`;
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

  /** @param {string} mobile */
  #fileFor(mobile) {
    if (!/^1\d{10}$/.test(mobile)) throw new Error('invalid mobile');
    return path.join(this.#dir, sessionFileName(mobile));
  }

  /**
   * 凭据文件的变更指纹（inode + 修改时间 + 大小）；文件不存在返回 null。
   * 每次工具调用用它判断另一个进程（管理界面登录临时进程）是否刚写过新凭据，
   * 只有变了才重读，避免长驻实例进程一直用启动时缓存的旧 token。
   * @param {string} mobile
   * @returns {Promise<string | null>}
   */
  async stamp(mobile) {
    try {
      const info = await stat(this.#fileFor(mobile));
      return `${info.ino}:${info.mtimeMs}:${info.size}`;
    } catch {
      return null;
    }
  }

  /**
   * 读取该手机号已保存的凭据；文件不存在 / 损坏 / 结构不对都按「未登录」处理。
   * @param {string} mobile
   * @returns {Promise<{ token: string, savedAt: number, account: { userId: number | null, nickName: string } | null } | null>}
   */
  async load(mobile) {
    let raw;
    try {
      raw = await readFile(this.#fileFor(mobile), 'utf8');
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
            userId: Number.isInteger(parsed.account.userId) ? parsed.account.userId : null,
            nickName: text(parsed.account.nickName),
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
   * @param {string} mobile
   * @param {{ token: string, account: { userId: number | null, nickName: string } | null }} input
   */
  async save(mobile, input) {
    const target = this.#fileFor(mobile);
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
   * 删除该手机号的凭据；返回是否真的删掉了文件。
   * @param {string} mobile
   */
  async clear(mobile) {
    try {
      await rm(this.#fileFor(mobile));
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }
}
