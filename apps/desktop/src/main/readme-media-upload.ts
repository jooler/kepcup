import {
  README_MEDIA_MEDIA_KEY_RE,
  README_MEDIA_ALLOWED_MIME,
  type ReadmeMediaMime,
} from '@kepcup/shared';

/**
 * README 图片转存——上传薄封装（对齐 Connect 开发 2026-12-31 的上传端点契约）：
 *
 *   POST /api/v1/me/plugins/media（登录态 Bearer，multipart/form-data，字段 `file`）
 *   限制：单文件 ≤10MiB，仅 png/jpeg/webp/gif；返回 201
 *        `{ mediaKey, mime, sizeBytes, sha256, width?, height? }`
 *   同一用户同内容幂等返回同一 mediaKey；路径不带 pluginId（上传与绑定分离，
 *   绑定发生在提交 / 编辑 README 时服务端解析 `kepcup-media://` 引用）。
 *
 * ⚠️ 唯一待替换点（README 媒体转存）：端点路径、表单字段名与返回字段解析全部集中在
 * 本文件。服务端定稿如有偏差（路径 / 请求格式 / 返回字段），只需改这里：
 * {@link README_MEDIA_UPLOAD_PATH}、{@link README_MEDIA_UPLOAD_FIELD} 与
 * {@link uploadReadmeMedia}。
 */

export const README_MEDIA_UPLOAD_PATH = '/api/v1/me/plugins/media';
export const README_MEDIA_UPLOAD_FIELD = 'file';

export interface ReadmeMediaUploadInput {
  buffer: Buffer;
  filename: string;
  contentType: ReadmeMediaMime;
}

export interface ReadmeMediaUploadResult {
  mediaKey: string;
}

/** 底层带 Bearer 的请求（401 刷新重试由 ConnectPluginMarket 负责）。 */
export type ReadmeMediaUploadRequest = (
  method: string,
  path: string,
  options: { formData: FormData },
) => Promise<unknown>;

export class ReadmeMediaUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReadmeMediaUploadError';
  }
}

/** 上传一张 README 图片，返回 `mediaKey`（写入 `kepcup-media://{mediaKey}`）。 */
export async function uploadReadmeMedia(
  input: ReadmeMediaUploadInput,
  request: ReadmeMediaUploadRequest,
): Promise<ReadmeMediaUploadResult> {
  if (!README_MEDIA_ALLOWED_MIME.includes(input.contentType)) {
    throw new ReadmeMediaUploadError('不支持的图片类型');
  }
  const form = new FormData();
  const bytes = new Uint8Array(input.buffer);
  form.append(
    README_MEDIA_UPLOAD_FIELD,
    new Blob([bytes], { type: input.contentType }),
    input.filename,
  );
  const response = await request('POST', README_MEDIA_UPLOAD_PATH, { formData: form });
  if (response === null || typeof response !== 'object') {
    throw new ReadmeMediaUploadError('上传响应格式错误');
  }
  const mediaKey = (response as { mediaKey?: unknown }).mediaKey;
  if (typeof mediaKey !== 'string' || !README_MEDIA_MEDIA_KEY_RE.test(mediaKey)) {
    throw new ReadmeMediaUploadError('上传响应缺少合法的 mediaKey');
  }
  return { mediaKey };
}
