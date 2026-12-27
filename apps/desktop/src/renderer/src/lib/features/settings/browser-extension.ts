import {
  REAL_BROWSER_EXTENSION_EDGE_STORE_URL,
  REAL_BROWSER_EXTENSION_ID,
  REAL_BROWSER_EXTENSION_STORE_URL,
} from '@kepcup/shared';
import { openExternalLink, type OpenExternalLinkDeps } from '../chats/external-link';

/**
 * 真实浏览器扩展（infra/chrome-extension）的安装入口。
 *
 * Chromium 不允许应用 / 网页静默安装第三方扩展；系统策略（ExtensionInstallForcelist /
 * External Extensions）需要管理员权限，而且商店外扩展会被拦截。设置页的
 * 「从 Edge 扩展商店安装」按钮经系统默认浏览器打开 Microsoft Edge 加载项商店详情页
 * （`REAL_BROWSER_EXTENSION_EDGE_STORE_URL`），用户在商店页「获取」安装扩展。
 */
export {
  REAL_BROWSER_EXTENSION_EDGE_STORE_URL,
  REAL_BROWSER_EXTENSION_ID,
  REAL_BROWSER_EXTENSION_STORE_URL,
};

export async function openBrowserExtensionInstall(deps: OpenExternalLinkDeps): Promise<void> {
  await openExternalLink(REAL_BROWSER_EXTENSION_EDGE_STORE_URL, deps);
}
