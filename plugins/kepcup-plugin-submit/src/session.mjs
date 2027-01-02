/**
 * 本机凭据与待上传票据的持久化。
 *
 * - 目录：`{KEPCUP_HOME 或 ~/.kepcup}/plugin-data/io.kepcup/plugin-submit/`（0700），
 *   与宿主给执行型插件分配的私有数据目录同一约定。
 * - 登录凭据：`session-<sha256(E.164 手机号) 前 32 位>.json`（0600，原子写入）；
 *   **不写明文手机号**——CLI 与插件按同一手机号的哈希定位同一份文件；
 *   内容只有 access / refresh token、过期时间、会话 / 设备 id 与账号展示信息。
 * - 刷新轮换必须串行：`/api/v1/auth/refresh` 的旧 refresh 重放会吊销整个会话，
 *   因此刷新与 CLI 登录写盘都在同一把文件锁（`session-*.lock`，O_EXCL 创建）内进行，
 *   写入用「临时文件 + rename」原子替换。
 * - 待上传票据：`pending-uploads.json`（0600），保存预签名 PUT 票据（含带签名的
 *   uploadUrl，按凭据同等对待：只在本机文件里，不进日志 / 工具输出）。
 *
 * 这里不记录 token 到日志，也不把 token 拼进任何错误消息。
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sleep, text, ToolError } from './lib.mjs';

export const PLUGIN_DATA_ID = ['io.kepcup', 'plugin-submit'];

/**
 * 插件的私有数据目录：`{home}/plugin-data/{ns}/{name}/`。
 * @param {Record<string, string | undefined>} [env]
 */
export function defaultStateDir(env = process.env) {
  const home = text(env.KEPCUP_HOME) || path.join(os.homedir(), '.kepcup');
  return path.join(home, 'plugin-data', ...PLUGIN_DATA_ID);
}

/** 手机号 → 文件寻址键（不可逆；同一手机号稳定，手机号不同的条目互不影响）。 */
export function phoneHash(phone) {
  return createHash('sha256').update(phone).digest('hex').slice(0, 32);
}

async function ensurePrivateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // mkdir 的 mode 只对新建目录生效；已存在时补一次 chmod（Windows 上会失败，忽略）。
  await chmod(dir, 0o700).catch(() => {});
}

async function atomicWriteJson(dir, target, value) {
  await ensurePrivateDir(dir);
  const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  const body = `${JSON.stringify(value, null, 2)}\n`;
  try {
    await writeFile(temporary, body, { mode: 0o600 });
    await chmod(temporary, 0o600).catch(() => {});
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** 从锁文件内容解析 owner；格式不对 / 读不到返回 null。 @param {string} raw */
function lockOwnerOf(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.owner === 'string') {
      return parsed.owner;
    }
  } catch {
    // 非 JSON 锁文件（旧版 / 手工构造）：没有可确认的 owner。
  }
  return null;
}

/**
 * 在一把文件锁内执行 fn（跨进程互斥）。锁文件用 `wx` 创建；超过 staleMs 的锁视为残留强制清理。
 * 锁文件内写随机 owner：释放与抢占 stale 锁前都先读文件比对 owner / 内容快照，不一致不删，
 * 避免两个进程互相删掉对方刚拿到的锁。
 * @template T
 * @param {string} lockPath
 * @param {() => Promise<T>} fn
 * @param {{ timeoutMs?: number, staleMs?: number }} [options]
 * @returns {Promise<T>}
 */
/**
 * 清理超过 staleMs 的残留锁；用 guard 文件把抢占串行化，避免多个等待者先后
 * 读快照、再执行 rm 时误删其他人刚重建的新锁。
 * @param {string} lockPath
 * @param {string} guardPath
 * @param {number} staleMs
 */
async function takeoverStaleLock(lockPath, guardPath, staleMs) {
  let guardHandle;
  try {
    guardHandle = await open(guardPath, 'wx', 0o600);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    // 负责清理的进程崩溃留下的 guard：超过 staleMs 视为残留，清掉后下一轮重试。
    try {
      const guardInfo = await stat(guardPath);
      if (Date.now() - guardInfo.mtimeMs > staleMs) {
        await rm(guardPath, { force: true }).catch(() => {});
      }
    } catch {
      // guard 已释放。
    }
    return;
  }
  try {
    await guardHandle.close().catch(() => {});
    const info = await stat(lockPath).catch(() => null);
    if (info === null || Date.now() - info.mtimeMs <= staleMs) return;
    // 抢占前比对内容 / owner：内容变了说明锁已被重建，不删。
    const snapshot = await readFile(lockPath, 'utf8').catch(() => null);
    if (snapshot === null) return;
    const latest = await stat(lockPath).catch(() => null);
    if (latest === null || Date.now() - latest.mtimeMs <= staleMs) return;
    const current = await readFile(lockPath, 'utf8').catch(() => null);
    if (current !== snapshot) return;
    await rm(lockPath, { force: true }).catch(() => {});
  } finally {
    await rm(guardPath, { force: true }).catch(() => {});
  }
}

/**
 * 在一把文件锁内执行 fn（跨进程互斥）。锁文件用 `wx` 创建；超过 staleMs 的锁视为残留强制清理。
 * 锁文件内写随机 owner：释放时先读文件比对 owner，不一致不删；抢占 stale 锁也先比对内容快照，
 * 且用 guard 文件串行化，避免两个进程互相删掉对方刚拿到的锁。
 * @template T
 * @param {string} lockPath
 * @param {() => Promise<T>} fn
 * @param {{ timeoutMs?: number, staleMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function withFileLock(lockPath, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const staleMs = options.staleMs ?? 60_000;
  await ensurePrivateDir(path.dirname(lockPath));
  const owner = randomBytes(12).toString('hex');
  const guardPath = `${lockPath}.takeover`;
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (!acquired) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ owner, pid: process.pid, at: Date.now() }));
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) {
          await takeoverStaleLock(lockPath, guardPath, staleMs);
          continue;
        }
      } catch {
        // 锁刚被释放：立即重试。
        continue;
      }
      if (Date.now() > deadline) {
        throw new ToolError('LOCK_TIMEOUT', '等待本机凭据文件锁超时，请稍后重试。');
      }
      await sleep(40 + Math.floor(Math.random() * 40));
    }
  }
  try {
    return await fn();
  } finally {
    // 只删除自己持有的锁：若锁在持有期间被判 stale 并由其他进程重建，owner 不一致。
    try {
      const raw = await readFile(lockPath, 'utf8');
      if (lockOwnerOf(raw) === owner) await rm(lockPath, { force: true }).catch(() => {});
    } catch {
      // 锁文件已被清理：无需处理。
    }
  }
}

/** 解析凭据 JSON 并校验结构；结构不对按未登录处理（返回 null）。 */
function parseCredentials(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const accessToken = text(parsed.accessToken);
  const refreshToken = text(parsed.refreshToken);
  if (accessToken === '' || refreshToken === '') return null;
  const accessExpiresAt = Number(parsed.accessExpiresAt);
  const refreshExpiresAt = Number(parsed.refreshExpiresAt);
  const savedAt = Number(parsed.savedAt);
  if (!Number.isFinite(accessExpiresAt)) return null;
  const user =
    parsed.user !== null && typeof parsed.user === 'object' && !Array.isArray(parsed.user)
      ? {
          id: text(parsed.user.id),
          displayName: text(parsed.user.displayName),
        }
      : null;
  return {
    version: 1,
    accessToken,
    refreshToken,
    accessExpiresAt,
    refreshExpiresAt: Number.isFinite(refreshExpiresAt) ? refreshExpiresAt : 0,
    sessionId: text(parsed.sessionId),
    deviceId: text(parsed.deviceId),
    user,
    savedAt: Number.isFinite(savedAt) ? savedAt : 0,
  };
}

export class CredentialStore {
  /** @param {{ dir: string }} input */
  constructor(input) {
    this.dir = path.resolve(input.dir);
  }

  /** @param {string} phone */
  fileFor(phone) {
    if (text(phone) === '') throw new Error('手机号为空');
    return path.join(this.dir, `session-${phoneHash(phone)}.json`);
  }

  /** @param {string} phone */
  lockFileFor(phone) {
    return `${this.fileFor(phone)}.lock`;
  }

  /**
   * 在指定锁文件内执行（跨进程互斥）。
   * @template T
   * @param {string} lockPath
   * @param {() => Promise<T>} fn
   * @param {{ timeoutMs?: number, staleMs?: number }} [options]
   * @returns {Promise<T>}
   */
  async withLock(lockPath, fn, options) {
    return withFileLock(lockPath, fn, options);
  }

  /**
   * 凭据文件变更指纹（inode + 修改时间 + 大小）；文件不存在返回 null。
   * @param {string} phone
   * @returns {Promise<string | null>}
   */
  async stamp(phone) {
    try {
      const info = await stat(this.fileFor(phone));
      return `${info.ino}:${info.mtimeMs}:${info.size}`;
    } catch {
      return null;
    }
  }

  /**
   * 读取已保存的凭据；文件不存在 / 损坏 / 结构不对都返回 null（按未登录处理）。
   * @param {string} phone
   */
  async load(phone) {
    let raw;
    try {
      raw = await readFile(this.fileFor(phone), 'utf8');
    } catch {
      return null;
    }
    return parseCredentials(raw);
  }

  /**
   * 原子写入凭据（不写手机号）。调用方需要跨进程互斥时用 {@link withFileLock} 包住。
   * @param {string} phone
   * @param {{ accessToken: string, refreshToken: string, accessExpiresAt: number, refreshExpiresAt?: number, sessionId?: string, deviceId?: string, user?: { id?: string, displayName?: string } | null, savedAt?: number }} input
   */
  async save(phone, input) {
    const accessToken = text(input.accessToken);
    const refreshToken = text(input.refreshToken);
    if (accessToken === '' || refreshToken === '') throw new Error('凭据缺少 token');
    const target = this.fileFor(phone);
    await atomicWriteJson(this.dir, target, {
      version: 1,
      accessToken,
      refreshToken,
      accessExpiresAt: Number(input.accessExpiresAt),
      refreshExpiresAt: Number(input.refreshExpiresAt ?? 0),
      sessionId: text(input.sessionId),
      deviceId: text(input.deviceId),
      user: input.user
        ? { id: text(input.user.id), displayName: text(input.user.displayName) }
        : null,
      savedAt: Number(input.savedAt ?? Date.now()),
    });
  }

  /**
   * 在凭据锁内写入（供刷新 / CLI 登录使用）。
   * @param {string} phone
   * @param {Parameters<CredentialStore['save']>[1]} input
   */
  async saveLocked(phone, input) {
    return withFileLock(this.lockFileFor(phone), () => this.save(phone, input));
  }

  /**
   * 删除该手机号的凭据；返回是否真的删掉了文件。
   * @param {string} phone
   */
  async clear(phone) {
    try {
      await rm(this.fileFor(phone));
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }

  /**
   * 列出全部凭据文件的摘要（不含手机号、不含 token；供 CLI status 无参数时使用）。
   * @returns {Promise<Array<{ file: string, savedAt: number, accessExpiresAt: number, refreshExpiresAt: number, displayName: string }>>}
   */
  async listSummaries() {
    let names;
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const rows = [];
    for (const name of names.sort()) {
      if (!/^session-[0-9a-f]+\.json$/.test(name)) continue;
      let raw;
      try {
        raw = await readFile(path.join(this.dir, name), 'utf8');
      } catch {
        continue;
      }
      const parsed = parseCredentials(raw);
      if (parsed === null) continue;
      rows.push({
        file: `${name.slice(0, 16)}…`,
        savedAt: parsed.savedAt,
        accessExpiresAt: parsed.accessExpiresAt,
        refreshExpiresAt: parsed.refreshExpiresAt,
        displayName: parsed.user?.displayName ?? '',
      });
    }
    return rows;
  }
}

/**
 * 待上传票据存储：uploadId → 预签名 PUT 票据（uploadUrl / uploadHeaders / 期望文件信息）。
 * 只存在本机私有目录（0600）；输出给 Agent 时只给 uploadId 等非敏感字段。
 */
export class PendingUploadStore {
  /** @param {{ dir: string }} input */
  constructor(input) {
    this.dir = path.resolve(input.dir);
    this.file = path.join(this.dir, 'pending-uploads.json');
    this.lockFile = path.join(this.dir, 'pending-uploads.lock');
  }

  /** @returns {Promise<Record<string, any>>} */
  async #readAll() {
    let raw;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch {
      return {};
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const uploads = parsed.uploads;
    if (uploads === null || typeof uploads !== 'object' || Array.isArray(uploads)) return {};
    return uploads;
  }

  async #writeAll(uploads) {
    await atomicWriteJson(this.dir, this.file, { version: 1, uploads });
  }

  /** 清理过期（默认 24h）与超出数量的旧票据。 */
  #prune(uploads) {
    const now = Date.now();
    const rows = Object.entries(uploads)
      .filter(([, value]) => {
        if (value === null || typeof value !== 'object') return false;
        const expiresAt = Date.parse(value.ticketExpiresAt ?? '');
        return Number.isFinite(expiresAt) && expiresAt > now;
      })
      .sort((a, b) => Number(b[1].createdAt ?? 0) - Number(a[1].createdAt ?? 0))
      .slice(0, 50);
    return Object.fromEntries(rows);
  }

  /**
   * @param {{ uploadId: string, pluginId: string, version: string, fileName: string, sizeBytes: number, sha256: string, uploadUrl: string, uploadMethod: string, uploadHeaders: Record<string, string>, expiresAt: string, encrypted: boolean }} ticket
   * @param {{ ticketExpiresAt: string }} meta
   */
  async put(ticket, meta) {
    await withFileLock(this.lockFile, async () => {
      const uploads = this.#prune(await this.#readAll());
      uploads[ticket.uploadId] = {
        uploadId: ticket.uploadId,
        pluginId: ticket.pluginId,
        version: ticket.version,
        fileName: ticket.fileName,
        sizeBytes: ticket.sizeBytes,
        sha256: ticket.sha256,
        uploadUrl: ticket.uploadUrl,
        uploadMethod: ticket.uploadMethod,
        uploadHeaders: ticket.uploadHeaders ?? {},
        expiresAt: ticket.expiresAt,
        encrypted: ticket.encrypted === true,
        ticketExpiresAt: meta.ticketExpiresAt,
        createdAt: Date.now(),
        uploadedAt: null,
      };
      await this.#writeAll(uploads);
    });
  }

  /** @param {string} uploadId */
  async get(uploadId) {
    const uploads = await this.#readAll();
    const row = uploads[uploadId];
    return row === undefined ? null : row;
  }

  /** @param {string} uploadId */
  async markUploaded(uploadId) {
    await withFileLock(this.lockFile, async () => {
      const uploads = await this.#readAll();
      const row = uploads[uploadId];
      if (row === undefined) return;
      row.uploadedAt = Date.now();
      await this.#writeAll(uploads);
    });
  }

  /** @param {string} uploadId */
  async remove(uploadId) {
    await withFileLock(this.lockFile, async () => {
      const uploads = await this.#readAll();
      if (!(uploadId in uploads)) return;
      delete uploads[uploadId];
      await this.#writeAll(uploads);
    });
  }
}
