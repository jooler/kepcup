/**
 * KepCup Cloud Console 插件的固定配置（scope = ops）。
 * 与 portal 插件唯一的差异都集中在这里（外加 scripts/generate-catalog.mjs 的 SCOPE 与生成目录）。
 */

/** API Key scope：ops（运营台）。 */
export const SCOPE = 'ops';
/** scope 的中文名。 */
export const SCOPE_LABEL = '运营台';
/** 工具名 / 日志前缀（版本号在 src/main.mjs 的 SERVER_VERSION 中，与 plugin.json 保持一致）。 */
export const SERVER_NAME = 'kepcup-cloud-console';
/** 固定的运营台服务地址（不提供账号配置；如需变更随插件升级更新）。 */
export const BASE_URL = 'https://console.inkcop.com';
/** 本插件期望的 API Key 前缀（kcp_ops_ / kcp_portal_）。 */
export const EXPECTED_KEY_PREFIX = 'kcp_ops_';
/** 另一端 API Key 的前缀（用于提前识别用错端的 Key）。 */
export const OTHER_KEY_PREFIX = 'kcp_portal_';
export const OTHER_SCOPE_LABEL = 'portal（用户门户）';
export const OTHER_PLUGIN_LABEL = 'KepCup Cloud Portal';
/** API Key 管理入口说明（给用户看的操作路径）。 */
export const KEY_MANAGE_HINT = ' console 的「运营与治理 → API Keys」页面';
/** 连接条目的添加 / 编辑入口说明。 */
export const ACCOUNT_MANAGE_HINT = '「扩展中心 → 已安装 → KepCup Cloud Console → 管理」';
/** test_connection 的探测端点（只读、无必填参数）。 */
export const PROBE_ENDPOINT_ID = 'GET /api/ops/dashboard';
/** 请求超时（毫秒）与 429 退避上限。 */
export const REQUEST_TIMEOUT_MS = 30_000;
export const RATE_LIMIT_MAX_RETRIES = 2;
export const RATE_LIMIT_MAX_WAIT_MS = 15_000;
