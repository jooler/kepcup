import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { assertAccountId, sanitizeSegment } from './ids.js';
import { ChatStoreError } from './errors.js';

export interface ChatAccountPaths {
  baseDir: string;
  accountId: string;
  accountDir: string;
  dbFile: string;
  dbWalFile: string;
  dbShmFile: string;
  dbBackupFile: string;
  attachmentsDir: string;
}

/** 按账号物理隔离：`<baseDir>/<userId>/`（`<baseDir>` = `<appData>/kepcup-chat`）。 */
export function chatAccountPaths(baseDir: string, accountId: string): ChatAccountPaths {
  let validId: string;
  try {
    validId = assertAccountId(accountId);
  } catch {
    throw new ChatStoreError('CHAT_INVALID_INPUT', '账号 id 不合法');
  }
  const accountDir = path.join(baseDir, sanitizeSegment(validId));
  return {
    baseDir,
    accountId: validId,
    accountDir,
    dbFile: path.join(accountDir, 'chat.db'),
    dbWalFile: path.join(accountDir, 'chat.db-wal'),
    dbShmFile: path.join(accountDir, 'chat.db-shm'),
    dbBackupFile: path.join(accountDir, 'chat.db.bak'),
    attachmentsDir: path.join(accountDir, 'attachments'),
  };
}

/** 创建目录并收紧为 0700（已存在也 chmod）。 */
export function ensureDir0700(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // 非 POSIX 文件系统不支持 chmod 时忽略权限位（不影响功能）。
  }
}

export function ensureFile0600(file: string): void {
  try {
    chmodSync(file, 0o600);
  } catch {
    // 同上。
  }
}

export function touchParentDir0700(file: string): void {
  ensureDir0700(path.dirname(file));
}

/** 把相对账号目录的路径解析为绝对路径；拒绝 `..` / 绝对路径。 */
export function resolveAccountRelativePath(accountDir: string, relPath: string): string {
  if (relPath.length === 0 || path.isAbsolute(relPath)) {
    throw new ChatStoreError('CHAT_INVALID_INPUT', '相对路径不合法');
  }
  const segments = relPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new ChatStoreError('CHAT_INVALID_INPUT', '相对路径不合法');
  }
  const resolved = path.resolve(accountDir, ...segments);
  const root = path.resolve(accountDir);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new ChatStoreError('CHAT_INVALID_INPUT', '相对路径越界');
  }
  return resolved;
}

/** 扩展名白名单化：仅保留字母数字（1–10 位），无扩展名返回空串。 */
export function sanitizeFileExtension(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  const raw = base.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(raw) ? raw : '';
}

/** `<yyyy>/<MM>` 子目录（UTC，按附件创建时间稳定）。 */
export function attachmentRelDirFor(timestampMs: number): string {
  const date = new Date(timestampMs);
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `attachments/${year}/${month}`;
}

export function attachmentRelPathFor(
  timestampMs: number,
  attachmentId: string,
  fileName: string,
): string {
  const ext = sanitizeFileExtension(fileName);
  const base = sanitizeSegment(attachmentId);
  return `${attachmentRelDirFor(timestampMs)}/${base}${ext === '' ? '' : `.${ext}`}`;
}

export function fileExists(file: string): boolean {
  try {
    return existsSync(file) && statSync(file).isFile();
  } catch {
    return false;
  }
}

export function fileSize(file: string): number | null {
  try {
    return statSync(file).size;
  } catch {
    return null;
  }
}
