/**
 * 左栏头像右上角「权限卡片」徽标的展示计数：卡片空间只够放一两个数字，
 * 超过 99 收敛为 `99+`，避免把头像角撑破；非正数 / 非法值不显示。
 */
export function pendingCardCountLabel(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  const value = Math.floor(count);
  return value > 99 ? '99+' : String(value);
}
