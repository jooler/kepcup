/**
 * 真实浏览器扩展（infra/chrome-extension）的固定扩展 ID、商店地址、本地 relay
 * 候选端口段与签名公钥。
 *
 * 扩展 ID 由 manifest.json 的 `key`（infra/chrome-extension.pem 对应的公钥）推导：
 * 本地打包的 CRX、以及上传 Edge 加载项商店后的上架版本都使用这个 ID。
 * 应用 / 网页无法静默安装第三方扩展，设置页的「从 Edge 扩展商店安装」按钮经系统浏览器
 * 打开扩展商店详情页。
 */
export const REAL_BROWSER_EXTENSION_ID = 'dadnflioflaefjdeafmlbojpdpffojij';

/**
 * Microsoft Edge 加载项商店为同一扩展分配的 ID（商店详情页 URL 中的最后一段）。
 * 商店构建的扩展在 WebSocket 握手里发送 `Origin: chrome-extension://<该 ID>`，
 * 因此 relay 的 Origin 白名单必须同时包含侧载 ID 与商店 ID。
 */
export const REAL_BROWSER_EXTENSION_EDGE_ID = 'peaepahlajfkekkckhfpdmokmnaomnjg';

/** Chrome 应用商店详情页（占位；Chrome 商店暂缓上架）。 */
export const REAL_BROWSER_EXTENSION_STORE_URL = `https://chromewebstore.google.com/detail/${REAL_BROWSER_EXTENSION_ID}`;

/** Microsoft Edge 加载项商店详情页（已上架，设置页「从 Edge 扩展商店安装」按钮的打开地址）。 */
export const REAL_BROWSER_EXTENSION_EDGE_STORE_URL =
  'https://microsoftedge.microsoft.com/addons/detail/kepcup-%E7%9C%9F%E5%AE%9E%E6%B5%8F%E8%A7%88%E5%99%A8%E6%A1%A5%E6%8E%A5/peaepahlajfkekkckhfpdmokmnaomnjg';

/** relay 只接受的扩展 Origin 白名单（侧载 + Edge 商店版，精确匹配，大小写不敏感）。 */
export const REAL_BROWSER_ALLOWED_EXTENSION_ORIGINS: ReadonlySet<string> = new Set(
  [REAL_BROWSER_EXTENSION_ID, REAL_BROWSER_EXTENSION_EDGE_ID].map(
    (id) => `chrome-extension://${id}`,
  ),
);

/**
 * 本地 relay 的固定候选端口段（127.0.0.1 上连续 16 个端口）。
 * 桌面端优先复用上次监听的端口，否则在此段内顺延取空闲端口；扩展按同一列表
 * （+ 上次端口）探测，实现「免配对自动连接」。该段避开了操作系统常用的
 * 临时端口段起点（Linux/macOS ephemeral 多在 32768+），同时不在特权端口段。
 * 扩展 service-worker.js 内嵌同一列表（单测校验一致）。
 */
export const REAL_BROWSER_RELAY_PORTS: readonly number[] = Object.freeze([
  17420, 17421, 17422, 17423, 17424, 17425, 17426, 17427, 17428, 17429, 17430, 17431, 17432, 17433,
  17434, 17435,
]);

/**
 * 应用签名公钥（Ed25519，raw 32 字节，base64）。对应私钥固化在桌面端代码里，
 * 用于对扩展发来的 nonce 签名；扩展内嵌同一公钥验签（service-worker.js 内嵌同值，
 * 单测校验一致），只信任真正的 KepCup relay。
 *
 * 威胁模型（如实说明，详见 docs/design/69-real-browser-driver.md）：
 * - Origin 白名单只阻止普通网页与其它扩展，不阻止本机同用户进程伪造 Origin 头；
 * - relay 对 auto 握手客户端无认证：任意本机同用户进程伪造白名单 Origin 走
 *   hello → signed → auth 即可拿到持久 token 并冒充扩展；
 * - 签名不绑定连接通道：本机进程可先占候选端口起伪 relay，把 hello 代理给真 relay
 *   换取合法 signed 再做 MITM；
 * 因此方案 A 把「本机同用户进程」整体视为可信边界；签名私钥随桌面端分发也可被逆向
 * 提取。若要防本机伪装需方案外改动（如 wss + 固定自签证书钉扎）。手动配对码仍作为兜底。
 */
export const REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY = 'O19HBrq+FS23rGluWUAXy8+flBQjNrcgUl/tT63//w4=';

/** 签名消息的域分隔前缀（UTF-8），防跨用途重放：签的是 prefix + nonce。 */
export const REAL_BROWSER_RELAY_SIGNING_PREFIX = 'kepcup-real-browser-relay-auth/v1:';

/** 自动握手 nonce 格式：16–64 字节的小写十六进制串。 */
export const REAL_BROWSER_RELAY_NONCE_PATTERN = /^[0-9a-f]{32,128}$/u;
