/**
 * 对话正文 Markdown 外链确认卡（streamdown linkSafety）的打开逻辑。
 *
 * streamdown 自带的 `Open link` 直接调 `window.open(href, '_blank')`，但桌面主窗口的
 * `setWindowOpenHandler` 只在远程模式放行 http(s)，本地模式一律 deny——点击因此完全
 * 没反应。桌面端改走已有的 `shell:openExternal` IPC（http(s)/mailto/tel 白名单、拒凭据、
 * 令牌桶限流）；web / 远程端点没有该 IPC，才用浏览器新标签页打开。
 */
export interface OpenExternalLinkDeps {
  /** true = 走桌面 IPC（`window.kepcup.openExternal`）；false = 浏览器 window.open。 */
  desktop: boolean;
  openExternal?: (url: string) => Promise<void>;
  openWindow?: (url: string, target: string, features: string) => unknown;
}

export async function openExternalLink(url: string, deps: OpenExternalLinkDeps): Promise<void> {
  const target = url.trim();
  if (target.length === 0) throw new Error('external link url is empty');
  if (deps.desktop) {
    if (deps.openExternal === undefined) throw new Error('openExternal is unavailable');
    await deps.openExternal(target);
    return;
  }
  if (deps.openWindow === undefined) throw new Error('openWindow is unavailable');
  deps.openWindow(target, '_blank', 'noopener,noreferrer');
}
