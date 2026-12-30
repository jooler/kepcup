import type { AttachmentVariant } from './types.js';

/**
 * 桌面端附件媒体代理协议（`kepcup-chat:`）。渲染层只拿协议 URL，不接触服务端预签名 URL；
 * 主进程协议处理器按 URL 换取预签名并向 OSS 转发取流（Range 原样透传），由主进程统一
 * 鉴权与转发，渲染层 CSP 无需放开远程来源。
 */
export const CHAT_MEDIA_SCHEME = 'kepcup-chat';

export interface ChatMediaUrlParts {
  attachmentId: string;
  variant: AttachmentVariant;
}

/** 构造 `kepcup-chat://attachment/<attachmentId>?variant=<variant>`。 */
export function buildChatMediaUrl(attachmentId: string, variant: AttachmentVariant): string {
  return `${CHAT_MEDIA_SCHEME}://attachment/${encodeURIComponent(attachmentId)}?variant=${variant}`;
}

/** 解析协议 URL；非本协议 / 形状不合法 / 变体非法一律返回 null。 */
export function parseChatMediaUrl(raw: string): ChatMediaUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== `${CHAT_MEDIA_SCHEME}:`) return null;
  if (
    url.hostname !== 'attachment' ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return null;
  }
  if (url.hash !== '') return null;
  const segments = url.pathname.split('/').filter((segment) => segment !== '');
  if (segments.length !== 1) return null;
  let attachmentId: string;
  try {
    attachmentId = decodeURIComponent(segments[0]!);
  } catch {
    return null;
  }
  // 附件 id 只允许稳妥的字符集与有限长度（服务端为 UUID；测试与旧数据可能带字母 / 连字符），
  // 防止任意串进入本地库键或换取签名调用。
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(attachmentId)) return null;
  let variant: AttachmentVariant | null = null;
  for (const key of url.searchParams.keys()) {
    if (key !== 'variant') return null;
  }
  for (const value of url.searchParams.getAll('variant')) {
    if (value !== 'thumb' && value !== 'preview' && value !== 'original') return null;
    if (variant !== null) return null;
    variant = value;
  }
  if (variant === null) return null;
  return { attachmentId, variant };
}
