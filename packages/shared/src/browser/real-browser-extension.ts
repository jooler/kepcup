/**
 * 真实浏览器扩展（infra/chrome-extension）的固定扩展 ID 与安装地址。
 *
 * 扩展 ID 由 manifest.json 的 `key`（infra/chrome-extension.pem 对应的公钥）推导：
 * 本地打包的 CRX、以及上传 Edge 加载项商店后的上架版本都使用这个 ID。
 * 应用 / 网页无法静默安装第三方扩展，设置页的「从 Edge 扩展商店安装」按钮经系统浏览器
 * 打开扩展商店详情页。
 */
export const REAL_BROWSER_EXTENSION_ID = 'dadnflioflaefjdeafmlbojpdpffojij';

/** Chrome 应用商店详情页（占位；Chrome 商店暂缓上架）。 */
export const REAL_BROWSER_EXTENSION_STORE_URL = `https://chromewebstore.google.com/detail/${REAL_BROWSER_EXTENSION_ID}`;

/** Microsoft Edge 加载项商店详情页（已上架，设置页「从 Edge 扩展商店安装」按钮的打开地址）。 */
export const REAL_BROWSER_EXTENSION_EDGE_STORE_URL =
  'https://microsoftedge.microsoft.com/addons/detail/kepcup-%E7%9C%9F%E5%AE%9E%E6%B5%8F%E8%A7%88%E5%99%A8%E6%A1%A5%E6%8E%A5/peaepahlajfkekkckhfpdmokmnaomnjg';
