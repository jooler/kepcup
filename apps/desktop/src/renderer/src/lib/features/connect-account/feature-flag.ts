/**
 * KepCup Connect 入口开关（用户决定：阶段 2 本地开发测试通过、部署生产后再开启）。
 *
 * 生产默认关闭（`ENABLE_KEPCUP_CONNECT_ENTRY = false`），设置 → 个人资料与左栏
 * 聊天入口都不显示。本地联调可在渲染层 localStorage 写 `kepcup.connectEntry = "1"`
 * 临时打开（仅界面入口，无其它权限含义）。
 */
export const ENABLE_KEPCUP_CONNECT_ENTRY = false;

const DEV_OVERRIDE_KEY = 'kepcup.connectEntry';

export function connectEntryVisible(): boolean {
  if (ENABLE_KEPCUP_CONNECT_ENTRY) return true;
  try {
    return globalThis.localStorage?.getItem(DEV_OVERRIDE_KEY) === '1';
  } catch {
    return false;
  }
}
