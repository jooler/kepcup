import {
  README_MEDIA_FAILURE_REASONS,
  README_MEDIA_MAX_IMAGES,
  replaceReadmeImageUrls,
  scanReadmeImages,
  type ReadmeMediaFailureReason,
  type ReadmeMediaMime,
  type ReadmeMediaTransferResult,
  type ReadmeMediaWarning,
} from '@kepcup/shared';
import { connectRpcError, type IpcRegistrar } from './connect-account';
import { ReadmeMediaDownloadError, type ReadmeMediaDownloader } from './readme-media-download';
import type { ReadmeMediaUploadInput, ReadmeMediaUploadResult } from './readme-media-upload';

/**
 * README 图片转存服务（主进程）：扫描 readmeMarkdown 中的远程图片 → 拒绝私网地址后
 * 下载校验（≤10MiB / 10s 超时 / png·jpeg·webp·gif）→ 上传到 Connect 媒体端点 →
 * 把成功的 URL 替换为 `kepcup-media://{mediaKey}`。
 *
 * 单张失败（下载 / 校验 / 上传任一步）或超过 20 张上限都保留原外链、不阻断投稿，
 * 原因以 warnings / skippedOverLimit 返回给 UI 提示。
 */

export const README_MEDIA_TRANSFER_CONCURRENCY = 4;

export interface ReadmeMediaTransferDeps {
  download: ReadmeMediaDownloader;
  upload: (input: ReadmeMediaUploadInput) => Promise<ReadmeMediaUploadResult>;
  log?(message: string, error?: unknown): void;
  maxImages?: number;
  concurrency?: number;
}

const EXTENSION_BY_MIME: Record<ReadmeMediaMime, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/** 取 URL 路径里的文件名做上传文件名；保守清理非法字符，缺省按类型补 image.<ext>。 */
export function readmeMediaFilename(url: string, mime: ReadmeMediaMime): string {
  let base: string;
  try {
    const pathname = new URL(url).pathname;
    base = decodeURIComponent(pathname.slice(pathname.lastIndexOf('/') + 1));
  } catch {
    base = '';
  }
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[-.]+/, '')
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : `image.${EXTENSION_BY_MIME[mime]}`;
}

function downloadFailureReason(error: unknown): ReadmeMediaFailureReason {
  if (error instanceof ReadmeMediaDownloadError) return error.reason;
  const reason = (error as { reason?: unknown } | null)?.reason;
  if (typeof reason === 'string' && README_MEDIA_FAILURE_REASONS.has(reason)) {
    return reason as ReadmeMediaFailureReason;
  }
  return 'network';
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runners = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    async () => {
      for (;;) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        const item = items[index];
        if (item === undefined) continue;
        results[index] = await worker(item);
      }
    },
  );
  await Promise.all(runners);
  return results;
}

export class ReadmeMediaTransferService {
  readonly #deps: ReadmeMediaTransferDeps;
  readonly #maxImages: number;
  readonly #concurrency: number;

  constructor(deps: ReadmeMediaTransferDeps) {
    this.#deps = deps;
    this.#maxImages = deps.maxImages ?? README_MEDIA_MAX_IMAGES;
    this.#concurrency = deps.concurrency ?? README_MEDIA_TRANSFER_CONCURRENCY;
  }

  registerIpc(register: IpcRegistrar): void {
    register('platform:connectPlugins:transferReadmeMedia', (_event, input) =>
      this.transfer((input as { markdown?: unknown } | undefined)?.markdown),
    );
  }

  async transfer(markdown: unknown): Promise<ReadmeMediaTransferResult> {
    if (typeof markdown !== 'string') {
      throw connectRpcError('INVALID_REQUEST', 'README 内容不合法');
    }
    const scan = scanReadmeImages(markdown, this.#maxImages);
    const empty: ReadmeMediaTransferResult = {
      markdown,
      converted: 0,
      warnings: [],
      skippedOverLimit: scan.overLimitUrls.length,
      maxImages: this.#maxImages,
    };
    if (scan.urls.length === 0) return empty;

    type Outcome =
      { url: string; mediaKey: string } | { url: string; reason: ReadmeMediaFailureReason };
    const outcomes = await mapWithConcurrency(
      scan.urls,
      this.#concurrency,
      async (url): Promise<Outcome> => {
        let downloaded;
        try {
          downloaded = await this.#deps.download(url);
        } catch (error) {
          this.#deps.log?.(`README 图片下载失败 ${url}`, error);
          return { url, reason: downloadFailureReason(error) };
        }
        try {
          const uploaded = await this.#deps.upload({
            buffer: downloaded.buffer,
            filename: readmeMediaFilename(url, downloaded.mime),
            contentType: downloaded.mime,
          });
          return { url, mediaKey: uploaded.mediaKey };
        } catch (error) {
          this.#deps.log?.(`README 图片上传失败 ${url}`, error);
          return { url, reason: 'upload-failed' };
        }
      },
    );

    const replacements = new Map<string, string>();
    const warnings: ReadmeMediaWarning[] = [];
    for (const outcome of outcomes) {
      if ('mediaKey' in outcome) replacements.set(outcome.url, outcome.mediaKey);
      else warnings.push({ url: outcome.url, reason: outcome.reason });
    }
    const next = replaceReadmeImageUrls(markdown, replacements, this.#maxImages);
    return {
      markdown: next,
      converted: replacements.size,
      warnings,
      skippedOverLimit: scan.overLimitUrls.length,
      maxImages: this.#maxImages,
    };
  }
}
