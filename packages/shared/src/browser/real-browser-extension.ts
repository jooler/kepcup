/**
 * 真实浏览器扩展（infra/chrome-extension）的固定扩展 ID 与安装地址。
 *
 * 扩展 ID 由 manifest.json 的 `key`（infra/chrome-extension.pem 对应的公钥）推导：
 * 本地打包的 CRX、以及用同一 key 上传 Chrome 应用商店后的上架版本都使用这个 ID。
 * Chrome 应用商店禁止应用 / 网页静默安装第三方扩展，设置页的「安装浏览器扩展」
 * 按钮经系统浏览器打开下面的商店详情页（上架后生效）。
 */
export const REAL_BROWSER_EXTENSION_ID = 'dadnflioflaefjdeafmlbojpdpffojij';

export const REAL_BROWSER_EXTENSION_STORE_URL = `https://chromewebstore.google.com/detail/${REAL_BROWSER_EXTENSION_ID}`;
