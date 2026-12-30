/**
 * 「右栏（Bot 详情）开合状态」持久化（纯函数，便于 node 环境单测）：
 * 单键存 `collapsed` / `expanded`，localStorage 落盘，前端 reload / 应用重启后
 * 由 shell 初始化读回，不再一律重置为收起（此前只存在内存 `$state(true)`）。
 *
 * 渲染层本机偏好（与右栏 tab、上次会话、侧栏宽度同层）：不进 core 用户数据，
 * localStorage 不可用 / 配额满时尽力而为，读取失败按默认收起处理。
 */

export const RIGHT_PANEL_COLLAPSED_STORAGE_KEY = 'kepcup.rightPanel.collapsed.v1';

export type RightPanelCollapsedStorage = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * 读上次保存的开合状态：`true` = 收起，`false` = 展开。
 * 没有记录 / 值无法识别 / 存储不可用时返回 null，由调用方按默认（收起）处理。
 */
export function loadRightPanelCollapsed(
  storage: RightPanelCollapsedStorage | null,
): boolean | null {
  if (storage === null) return null;
  try {
    const raw = storage.getItem(RIGHT_PANEL_COLLAPSED_STORAGE_KEY);
    if (raw === 'collapsed') return true;
    if (raw === 'expanded') return false;
    return null;
  } catch {
    return null;
  }
}

/** 保存开合状态（`true` = 收起，`false` = 展开）；写失败吞掉不影响界面。 */
export function saveRightPanelCollapsed(
  storage: RightPanelCollapsedStorage | null,
  collapsed: boolean,
): void {
  if (storage === null) return;
  try {
    storage.setItem(RIGHT_PANEL_COLLAPSED_STORAGE_KEY, collapsed ? 'collapsed' : 'expanded');
  } catch {
    // 尽力而为：写不进去只影响下次 reload 的还原。
  }
}
