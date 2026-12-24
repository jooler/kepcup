import {
  decideBrowserRequest,
  matchesAllowedOrigins,
  type BrowserNetworkContext,
  type RequestDecision,
} from '@kepcup/shared';
import type { HostDnsResolver } from './dns-resolver.js';

/**
 * 真实浏览器请求判定（docs/design/69-real-browser-driver.md §5）：扩展在每个
 * http/https 请求暂停（CDP Fetch.requestPaused）并回问桌面端；这里复用内置
 * 驱动的同一套 DNS fail-closed 规则（`decideBrowserRequest` + `HostDnsResolver`），
 * 再叠加可选的允许域名后缀白名单（设置 `browserRealAllowedOrigins`）。
 *
 * 纯决策模块（注入 resolver，单测无需网络）：服务 worker 自己发起的请求不经过
 * 页面目标的 Fetch 域，这是真实浏览器的已知限制（设计文档写明）。
 */
export interface RealBrowserRequestInput {
  url: string;
  context: BrowserNetworkContext;
  /** 允许域名后缀（空 = 只走内置网络规则）。 */
  allowedOrigins: readonly string[];
}

export async function decideRealBrowserRequest(
  input: RealBrowserRequestInput,
  resolver: Pick<HostDnsResolver, 'resolve'>,
): Promise<RequestDecision> {
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    return { action: 'cancel', reason: 'unsupported-scheme' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { action: 'cancel', reason: 'unsupported-scheme' };
  }
  const host = parsed.hostname.toLowerCase();
  if (input.allowedOrigins.length > 0 && !matchesAllowedOrigins(host, input.allowedOrigins)) {
    return { action: 'cancel', reason: 'origin-not-allowed' };
  }
  const addresses = await resolver.resolve(host);
  return decideBrowserRequest({
    host,
    addresses,
    scheme: parsed.protocol,
    context: input.context,
  });
}
