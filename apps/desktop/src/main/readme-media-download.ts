import dns from 'node:dns/promises';
import {
  README_MEDIA_MAX_BYTES,
  detectReadmeMediaMime,
  isBlockedReadmeMediaAddress,
  isBlockedReadmeMediaHostname,
  isIpLiteralHost,
  normalizeReadmeMediaMime,
  type ReadmeMediaFailureReason,
  type ReadmeMediaMime,
} from '@kepcup/shared';

/**
 * README 图片转存——远程图片下载与校验（主进程侧：渲染层 fetch 受 CSP connect-src
 * 限制）。防线：
 * - 仅 http/https；拒绝 localhost / 私网 / 链路本地 / 云元数据 IP 字面量；
 * - 域名字面量先做 DNS 解析（`lookup all`）并逐个地址校验，命中私网即拒；
 * - `redirect: 'manual'` 逐跳处理重定向，每一跳目标都重新走上面的校验（防 redirect
 *   绕过），最多 5 跳；
 * - `AbortSignal.timeout(10s)` 覆盖重定向与响应体读取；
 * - 流式读取并累计字节数，超过 10MiB 立即中断；
 * - 校验响应 content-type ∈ png/jpeg/webp/gif，且文件头魔数与声明一致。
 */

export const README_MEDIA_TIMEOUT_MS = 10_000;
export const README_MEDIA_MAX_REDIRECTS = 5;

export class ReadmeMediaDownloadError extends Error {
  readonly reason: ReadmeMediaFailureReason;

  constructor(reason: ReadmeMediaFailureReason, message?: string) {
    super(message ?? reason);
    this.name = 'ReadmeMediaDownloadError';
    this.reason = reason;
  }
}

export interface DownloadedReadmeMedia {
  buffer: Buffer;
  mime: ReadmeMediaMime;
}

export type ReadmeMediaDownloader = (url: string) => Promise<DownloadedReadmeMedia>;

export interface ReadmeMediaDownloadDeps {
  fetch?: typeof fetch;
  /** DNS 解析（测试可注入）；返回该主机的全部地址，解析失败抛错。 */
  lookup?: (hostname: string) => Promise<string[]>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

async function defaultLookup(hostname: string): Promise<string[]> {
  const entries = await dns.lookup(hostname, { all: true, verbatim: true });
  return entries.map((entry) => entry.address);
}

function parseHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ReadmeMediaDownloadError('invalid-url', `无效的图片地址：${raw.slice(0, 200)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ReadmeMediaDownloadError('unsupported-scheme', '仅支持 http/https 图片地址');
  }
  if (url.hostname.length === 0) {
    throw new ReadmeMediaDownloadError('invalid-url', '图片地址缺少主机名');
  }
  return url;
}

/** 校验单跳目标：主机名预检 + IP 字面量判定 + 域名 DNS 解析结果逐地址判定。 */
async function assertAllowedTarget(
  url: URL,
  lookup: (hostname: string) => Promise<string[]>,
): Promise<void> {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedReadmeMediaHostname(host)) {
    throw new ReadmeMediaDownloadError('blocked-address', `拒绝访问内网/本机地址：${host}`);
  }
  if (isIpLiteralHost(host)) return;
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch (error) {
    throw new ReadmeMediaDownloadError(
      'dns-failed',
      `无法解析主机 ${host}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (addresses.length === 0) {
    throw new ReadmeMediaDownloadError('dns-failed', `无法解析主机 ${host}`);
  }
  for (const address of addresses) {
    if (isBlockedReadmeMediaAddress(address)) {
      throw new ReadmeMediaDownloadError(
        'blocked-address',
        `主机 ${host} 解析到内网地址：${address}`,
      );
    }
  }
}

function isTimeoutError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) {
    const reason = signal.reason as { name?: string } | undefined;
    if (reason?.name === 'TimeoutError') return true;
  }
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

async function readBodyCapped(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer | null> {
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (isTimeoutError(error, signal)) {
      throw new ReadmeMediaDownloadError('timeout', '下载超时');
    }
    throw new ReadmeMediaDownloadError(
      'network',
      `读取响应失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return Buffer.concat(chunks);
}

/** 创建下载器（依赖可注入，便于单测 mock fetch / lookup）。 */
export function createReadmeMediaDownloader(
  deps: ReadmeMediaDownloadDeps = {},
): ReadmeMediaDownloader {
  const fetchImpl = deps.fetch ?? fetch;
  const lookup = deps.lookup ?? defaultLookup;
  const timeoutMs = deps.timeoutMs ?? README_MEDIA_TIMEOUT_MS;
  const maxBytes = deps.maxBytes ?? README_MEDIA_MAX_BYTES;
  const maxRedirects = deps.maxRedirects ?? README_MEDIA_MAX_REDIRECTS;

  return async (rawUrl: string): Promise<DownloadedReadmeMedia> => {
    const signal = AbortSignal.timeout(timeoutMs);
    let current = rawUrl;
    for (let hop = 0; ; hop += 1) {
      const target = parseHttpUrl(current);
      await assertAllowedTarget(target, lookup);

      let response: Response;
      try {
        response = await fetchImpl(target.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: { accept: 'image/png,image/jpeg,image/webp,image/gif;q=0.9,*/*;q=0.1' },
        });
      } catch (error) {
        if (isTimeoutError(error, signal)) {
          throw new ReadmeMediaDownloadError('timeout', '下载超时');
        }
        throw new ReadmeMediaDownloadError(
          'network',
          `下载失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (location === null || location.length === 0) {
          throw new ReadmeMediaDownloadError(
            'http-status',
            `HTTP ${response.status}（缺少 Location）`,
          );
        }
        if (hop >= maxRedirects) {
          throw new ReadmeMediaDownloadError('too-many-redirects', '重定向次数过多');
        }
        let next: URL;
        try {
          next = new URL(location, target);
        } catch {
          throw new ReadmeMediaDownloadError('invalid-url', '重定向目标地址不合法');
        }
        current = next.toString();
        continue;
      }

      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new ReadmeMediaDownloadError('http-status', `HTTP ${response.status}`);
      }

      const declaredMime = normalizeReadmeMediaMime(response.headers.get('content-type'));
      if (declaredMime === null) {
        void response.body?.cancel().catch(() => undefined);
        throw new ReadmeMediaDownloadError('not-image', '响应不是支持的图片类型');
      }
      const declaredLength = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        void response.body?.cancel().catch(() => undefined);
        throw new ReadmeMediaDownloadError('too-large', '图片超过 10MiB 上限');
      }
      const buffer = await readBodyCapped(response, maxBytes, signal);
      if (buffer === null) {
        throw new ReadmeMediaDownloadError('too-large', '图片超过 10MiB 上限');
      }
      if (buffer.length === 0) {
        throw new ReadmeMediaDownloadError('empty', '图片内容为空');
      }
      const sniffed = detectReadmeMediaMime(buffer);
      if (sniffed === null || sniffed !== declaredMime) {
        throw new ReadmeMediaDownloadError('not-image', '图片文件头与声明的类型不一致');
      }
      return { buffer, mime: sniffed };
    }
  };
}
