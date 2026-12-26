import {
  REAL_BROWSER_EXTENSION_DOWNLOAD_URL,
  REAL_BROWSER_EXTENSION_ID,
  REAL_BROWSER_EXTENSION_STORE_URL,
} from '@kepcup/shared';
import { openExternalLink, type OpenExternalLinkDeps } from '../chats/external-link';

/**
 * 真实浏览器扩展（infra/chrome-extension）的安装入口。
 *
 * Chromium 不允许应用 / 网页静默安装第三方扩展；系统策略（ExtensionInstallForcelist /
 * External Extensions）需要管理员权限，而且商店外扩展会被拦截。Edge 加载项商店审核
 * 通过前，设置页「安装浏览器扩展」按钮经系统默认浏览器打开 R2 上的扩展包 zip
 * （`REAL_BROWSER_EXTENSION_DOWNLOAD_URL`），用户解压后在 edge://extensions 开发者
 * 模式「加载解压缩的扩展」安装；审核通过后改为打开 Edge 商店地址。
 */
export {
  REAL_BROWSER_EXTENSION_DOWNLOAD_URL,
  REAL_BROWSER_EXTENSION_ID,
  REAL_BROWSER_EXTENSION_STORE_URL,
};

export async function openBrowserExtensionInstall(deps: OpenExternalLinkDeps): Promise<void> {
  await openExternalLink(REAL_BROWSER_EXTENSION_DOWNLOAD_URL, deps);
}
