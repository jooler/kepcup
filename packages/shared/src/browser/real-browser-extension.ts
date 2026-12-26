/**
 * 真实浏览器扩展（infra/chrome-extension）的固定扩展 ID 与安装地址。
 *
 * 扩展 ID 由 manifest.json 的 `key`（infra/chrome-extension.pem 对应的公钥）推导：
 * 本地打包的 CRX、以及用同一 key 上传 Chrome 应用商店后的上架版本都使用这个 ID。
 * Chrome 应用商店禁止应用 / 网页静默安装第三方扩展，设置页的「安装浏览器扩展」
 * 按钮经系统浏览器打开下面的地址。
 */
export const REAL_BROWSER_EXTENSION_ID = 'dadnflioflaefjdeafmlbojpdpffojij';

/** Chrome 应用商店详情页（占位；Chrome 商店暂缓上架）。 */
export const REAL_BROWSER_EXTENSION_STORE_URL = `https://chromewebstore.google.com/detail/${REAL_BROWSER_EXTENSION_ID}`;

/**
 * 扩展包下载地址（R2 bucket `kepcup-updates`，公共域名 updates.kepcup.com）。
 *
 * Edge 加载项商店审核通过前，设置页「安装浏览器扩展」按钮打开这个 zip（下载后解压、
 * 开发者模式「加载解压缩的扩展」安装）；审核通过后改为打开 Edge 商店地址，替换本常量
 * 即可（Chrome 商店原占位地址见 `REAL_BROWSER_EXTENSION_STORE_URL`）。
 */
export const REAL_BROWSER_EXTENSION_DOWNLOAD_URL =
  'https://updates.kepcup.com/browser-extension/kepcup-browser-extension-0.1.0.zip';
