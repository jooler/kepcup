import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import Database from 'better-sqlite3-multiple-ciphers';
import { Buffer } from 'node:buffer';
import { ChatStoreError } from './errors.js';
import { ensureFile0600 } from './paths.js';
import type { SqliteLike } from './migrations.js';

export type SqliteDatabase = InstanceType<typeof Database>;

const SQLITE_PLAINTEXT_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

/**
 * 打开加密 SQLite（SQLite3 Multiple Ciphers 的 ChaCha20，SQLCipher 4 等价强度）。
 * - pragma 顺序与 core `infra/db.ts` 一致：先 `cipher` 后 `key`；
 * - `journal_mode=WAL`（WAL 页同样由 SQLite3MC 加密）、`foreign_keys=ON`、
 *   `temp_store=MEMORY`（临时文件不落明文）、`busy_timeout=5000`；
 * - 打开即查询 `sqlite_master` 强制校验密钥，错密钥 / 损坏文件在此失败。
 */
export function openEncryptedDatabase(path: string, key: Uint8Array): SqliteDatabase {
  if (key.length !== 32) {
    throw new ChatStoreError('CHAT_KEY_INVALID', '库密钥必须是 32 字节');
  }
  let db: SqliteDatabase;
  try {
    db = new Database(path);
  } catch (error) {
    throw new ChatStoreError('CHAT_DB_OPEN_FAILED', '无法打开本地聊天库文件', { cause: error });
  }
  try {
    db.pragma("cipher='chacha20'");
    db.pragma(`key="x'${Buffer.from(key).toString('hex')}'"`);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    db.pragma('temp_store = MEMORY');
    db.prepare('select count(*) as n from sqlite_master').get();
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // 双重失败忽略。
    }
    throw new ChatStoreError('CHAT_DB_UNREADABLE', '本地聊天库无法解密或已损坏', {
      cause: error,
    });
  }
}

/** 关闭加密库：尽力 checkpoint 清空 WAL 并关闭连接。 */
export function closeEncryptedDatabase(db: SqliteDatabase): void {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // 库已损坏时的收尾尽力而为。
  }
  try {
    db.close();
  } catch {
    // 同上。
  }
}

/** 收紧库文件权限（db / -wal / -shm），Windows 上 chmod 是 no-op。 */
export function secureDatabaseFiles(paths: {
  dbFile: string;
  dbWalFile: string;
  dbShmFile: string;
}): void {
  for (const file of [paths.dbFile, paths.dbWalFile, paths.dbShmFile]) {
    if (existsSync(file)) ensureFile0600(file);
  }
}

/** 检查文件是否以明文 SQLite 魔数开头（用于验证加密落盘与测试断言）。 */
export function hasPlaintextSqliteHeader(file: string): boolean {
  if (!existsSync(file) || statSync(file).size < SQLITE_PLAINTEXT_MAGIC.length) return false;
  const fd = openSync(file, 'r');
  try {
    const head = Buffer.alloc(SQLITE_PLAINTEXT_MAGIC.length);
    const read = readSync(fd, head, 0, head.length, 0);
    return read === head.length && head.equals(SQLITE_PLAINTEXT_MAGIC);
  } finally {
    closeSync(fd);
  }
}

export function asSqliteLike(db: SqliteDatabase): SqliteLike {
  return db as unknown as SqliteLike;
}
