/**
 * 图片来源读取与格式 / 大小校验。
 *
 * 支持：
 * - 本机绝对路径（含 file:// URI）：读取文件并按文件头识别真实格式（不信扩展名）；
 * - data:image/...;base64,... URI。
 * 不支持远程 http(s) 图片下载（避免把内网地址当图片 URL 触发 SSRF）；远程图片由
 * 校验工具给出警告，由 Bot / 用户自行提供本机路径或 data URI。
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTENT_IMAGE_MAX_BYTES,
  CONTENT_IMAGE_MIMES,
  COVER_IMAGE_MAX_BYTES,
  COVER_IMAGE_MIMES,
  ToolError,
  text,
} from './lib.mjs';

/**
 * 按文件头识别图片格式；未知返回 null。
 * @param {Buffer} buffer
 */
export function sniffImageType(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png', extension: 'png' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: 'image/jpeg', extension: 'jpg' };
  }
  if (buffer.length >= 6 && buffer.subarray(0, 6).toString('ascii').match(/^GIF8[79]a$/)) {
    return { mime: 'image/gif', extension: 'gif' };
  }
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return { mime: 'image/bmp', extension: 'bmp' };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', extension: 'webp' };
  }
  return null;
}

function parseDataUri(source) {
  const match = /^data:([^;,]+)?(;[^,]*)?,(.*)$/is.exec(source);
  if (match === null) return null;
  const mime = text(match[1]).toLowerCase();
  const params = (match[2] ?? '').toLowerCase();
  const body = match[3] ?? '';
  if (!params.includes(';base64')) {
    throw new ToolError(
      'IMAGE_DATA_URI',
      '图片 data URI 必须使用 base64 编码（形如 data:image/png;base64,...）。',
    );
  }
  let buffer;
  try {
    buffer = Buffer.from(body.replace(/\s+/g, ''), 'base64');
  } catch {
    throw new ToolError('IMAGE_DATA_URI', '图片 data URI 的 base64 内容无法解码。');
  }
  if (buffer.length === 0) throw new ToolError('IMAGE_DATA_URI', '图片 data URI 内容为空。');
  return { declaredMime: mime, buffer };
}

function limitsFor(kind) {
  if (kind === 'cover') {
    return {
      maxBytes: COVER_IMAGE_MAX_BYTES,
      allowedMimes: COVER_IMAGE_MIMES,
      label: '封面图（永久素材）',
      sizeText: '10MB',
      formatText: 'jpg/png/bmp/gif',
    };
  }
  return {
    maxBytes: CONTENT_IMAGE_MAX_BYTES,
    allowedMimes: CONTENT_IMAGE_MIMES,
    label: '正文图片',
    sizeText: '1MB',
    formatText: 'jpg/png',
  };
}

/**
 * 读取并校验一张图片（本机绝对路径 / file:// / data URI）。
 * @param {string} source
 * @param {{ kind?: 'content' | 'cover' }} [options]
 * @returns {Promise<{ buffer: Buffer, mime: string, extension: string, bytes: number, filename: string }>}
 */
export async function loadImageSource(source, options = {}) {
  const kind = options.kind === 'cover' ? 'cover' : 'content';
  const limits = limitsFor(kind);
  const input = typeof source === 'string' ? source.trim() : '';
  if (input === '') {
    throw new ToolError('IMAGE_REQUIRED', `请提供${limits.label}：本机图片绝对路径或 data URI。`);
  }

  let buffer;
  let filename = '';
  if (/^data:/i.test(input)) {
    const parsed = parseDataUri(input);
    if (parsed === null) throw new ToolError('IMAGE_DATA_URI', '图片 data URI 格式无法识别。');
    buffer = parsed.buffer;
    filename = `upload.${sniffImageType(buffer)?.extension ?? 'bin'}`;
  } else {
    if (/^https?:\/\//i.test(input)) {
      throw new ToolError(
        'REMOTE_IMAGE_UNSUPPORTED',
        `出于安全考虑，插件不下载远程图片。请把${limits.label}保存到本机绝对路径，或提供 data URI 后重试。`,
      );
    }
    let localPath = input;
    if (input.startsWith('file://')) {
      try {
        localPath = fileURLToPath(input);
      } catch {
        throw new ToolError('IMAGE_PATH', 'file:// 图片路径无法解析。');
      }
    }
    if (!path.isAbsolute(localPath)) {
      throw new ToolError(
        'IMAGE_PATH',
        `${limits.label}必须使用本机绝对路径（例如 /Users/you/a.png 或 C:\\images\\a.png），收到的是相对路径。`,
      );
    }
    let info;
    try {
      info = await stat(localPath);
    } catch {
      throw new ToolError('IMAGE_NOT_FOUND', `找不到${limits.label}文件：${localPath}`);
    }
    if (!info.isFile()) {
      throw new ToolError('IMAGE_PATH', `图片路径不是文件：${localPath}`);
    }
    if (info.size === 0) {
      throw new ToolError('IMAGE_EMPTY', `图片文件为空：${localPath}`);
    }
    if (info.size > limits.maxBytes) {
      throw new ToolError(
        'IMAGE_TOO_LARGE',
        `${limits.label} ${localPath} 约 ${(info.size / 1024 / 1024).toFixed(2)}MB，超过微信限制 ${limits.sizeText}（${limits.maxBytes} 字节）。请压缩后再试。`,
      );
    }
    try {
      buffer = await readFile(localPath);
    } catch (error) {
      throw new ToolError(
        'IMAGE_READ_FAILED',
        `读取图片失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    filename = path.basename(localPath);
  }

  if (buffer.length > limits.maxBytes) {
    throw new ToolError(
      'IMAGE_TOO_LARGE',
      `${limits.label}约 ${(buffer.length / 1024 / 1024).toFixed(2)}MB，超过微信限制 ${limits.sizeText}。请压缩后再试。`,
    );
  }
  const sniffed = sniffImageType(buffer);
  if (sniffed === null) {
    throw new ToolError(
      'IMAGE_FORMAT',
      `无法识别${limits.label}的图片格式。支持 ${limits.formatText}；请确认文件内容确实是图片。`,
    );
  }
  if (!limits.allowedMimes.has(sniffed.mime)) {
    throw new ToolError(
      'IMAGE_FORMAT',
      `${limits.label}仅支持 ${limits.formatText}，当前文件是 ${sniffed.mime}。请转换格式后再试。`,
    );
  }

  // 文件名只用 ASCII 安全字符，避免 multipart filename 编码问题。
  const safeName = filename.replace(/[^A-Za-z0-9._-]/g, '_');
  const finalName = safeName === '' ? `upload.${sniffed.extension}` : safeName;
  return {
    buffer,
    mime: sniffed.mime,
    extension: sniffed.extension,
    bytes: buffer.length,
    filename: finalName,
  };
}
