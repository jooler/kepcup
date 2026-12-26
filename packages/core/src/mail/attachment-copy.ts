import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '@kepcup/shared';

/**
 * 邮件附件的 workspace 副本落点（与 `get_attachment` 的 `.attachments/` 同属
 * 「宿主替只读运行写的固定目录」，经 gateway.checkHostCopyPath 放行）。
 *
 * 路径完全由宿主拼：`{workspace}/.mail-attachments/mail_{账号}_{uid}_{编号}_{safeName}`。
 * 文件名来自外部邮件，只取 basename、去控制字符 / 路径分隔符 / 前导点，并限长；
 * 账号 / uid / 编号都在前缀里，同名附件不会互相覆盖（同一封信同编号重下则覆盖同一份）。
 */
export const MAIL_ATTACHMENT_DIR = '.mail-attachments';

/** 副本文件的只读权限（宿主语义：Bot 要改先自己复制走）。 */
const COPY_FILE_MODE = 0o444;

const SAFE_NAME_MAX = 60;
const SAFE_EXT_MAX = 12;

/** 展示用文件名：只取 basename（去掉任何路径成分），不回显邮件里可能带的 `../`。 */
export function mailAttachmentDisplayName(filename: string): string {
  const base = path.posix.basename(filename.replaceAll('\\', '/'));
  return base.length > 0 ? base : 'attachment';
}

/** 清洗邮件附件文件名：单个 basename、去控制字符与路径分隔符、去前导点、限长（保留扩展名）。 */
export function safeMailAttachmentFileName(filename: string, fallback = 'attachment'): string {
  const base = path.posix.basename(filename.replaceAll('\\', '/'));
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^[.\s_]+/u, '');
  if (cleaned.length === 0) return fallback;
  if (cleaned.length <= SAFE_NAME_MAX) return cleaned;
  const ext = path.posix.extname(cleaned);
  if (ext.length === 0 || ext.length > SAFE_EXT_MAX) {
    return cleaned.slice(0, SAFE_NAME_MAX);
  }
  const stem = cleaned.slice(0, cleaned.length - ext.length);
  return `${stem.slice(0, SAFE_NAME_MAX - ext.length)}${ext}`;
}

/** 附件副本的绝对路径（调用方随后还要经 gateway.checkHostCopyPath 校验）。 */
export function mailAttachmentCopyPath(input: {
  workspacePath: string;
  accountId: string;
  uid: number;
  index: number;
  filename: string;
}): string {
  const account = input.accountId.replace(/[^A-Za-z0-9_-]+/g, '_');
  const safe = safeMailAttachmentFileName(input.filename);
  return path.join(
    input.workspacePath,
    MAIL_ATTACHMENT_DIR,
    `mail_${account}_${input.uid}_${input.index}_${safe}`,
  );
}

/**
 * 把附件字节写到已通过 gateway.checkHostCopyPath 校验的路径：先写临时文件再 rename
 * 原子替换（不跟随已存在的符号链接——先删旧副本），只读权限。返回 sha256。
 */
export function writeMailAttachmentCopy(
  resolvedPath: string,
  bytes: Buffer,
): { path: string; sha256: string; size: number } {
  const dir = path.dirname(resolvedPath);
  const temp = `${resolvedPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    mkdirSync(dir, { recursive: true });
    // 已存在的副本可能是符号链接或被改写的半成品：先删掉再原子替换。
    rmSync(resolvedPath, { force: true });
    writeFileSync(temp, bytes, { mode: COPY_FILE_MODE });
    renameSync(temp, resolvedPath);
    try {
      chmodSync(resolvedPath, COPY_FILE_MODE);
    } catch {
      // 权限修不了不影响读取。
    }
  } catch (error) {
    rmSync(temp, { force: true });
    throw new AppError(
      'MAIL_ATTACHMENT_WRITE_FAILED',
      `附件副本写入失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    path: resolvedPath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
  };
}
