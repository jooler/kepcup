import type { MyPlugin } from '../connect-account/platform-connect-plugins';

/**
 * 扩展中心「我的」tab 的纯视图逻辑（设计 72 §7 第 2 条）：状态标签、可用动作、
 * 排序、托管到期时间格式化与投稿表单校验。组件只负责界面状态，判断都在这里，
 * 便于单测。
 */
export const MY_PLUGIN_STATUS_ORDER: Record<MyPlugin['status'], number> = {
  pending_review: 0,
  published: 1,
  unpublished: 2,
  rejected: 3,
  destroyed: 4,
};

export function myPluginStatusLabelKey(
  status: MyPlugin['status'],
): `plugins.mine.status.${MyPlugin['status']}` {
  return `plugins.mine.status.${status}`;
}

/** 仅待审核（pending_review）的投稿可撤回；其它状态服务端会返回 409。 */
export function canWithdrawMyPlugin(plugin: Pick<MyPlugin, 'status'>): boolean {
  return plugin.status === 'pending_review';
}

/** 仅已上架插件可自主下架（设计 72 §3.2 / §6.5）。 */
export function canUnpublishMyPlugin(plugin: Pick<MyPlugin, 'status'>): boolean {
  return plugin.status === 'published';
}

/** 已有插件可投稿新版本：上架中或已下架（不可为待审 / 被拒绝 / 已销毁），且已有版本。 */
export function canSubmitVersionFor(plugin: Pick<MyPlugin, 'status' | 'latestVersion'>): boolean {
  if (plugin.status !== 'published' && plugin.status !== 'unpublished') return false;
  return typeof plugin.latestVersion === 'string' && plugin.latestVersion.length > 0;
}

export function canEditMyPlugin(plugin: Pick<MyPlugin, 'status'>): boolean {
  return plugin.status !== 'destroyed';
}

/** 列表排序：待审核优先，其后上架 / 下架 / 被拒绝 / 销毁；同状态按更新时间倒序。 */
export function sortMyPlugins(items: readonly MyPlugin[]): MyPlugin[] {
  return [...items].sort((left, right) => {
    const rank = MY_PLUGIN_STATUS_ORDER[left.status] - MY_PLUGIN_STATUS_ORDER[right.status];
    if (rank !== 0) return rank;
    const leftTime = Date.parse(left.updatedAt);
    const rightTime = Date.parse(right.updatedAt);
    return (Number.isNaN(rightTime) ? 0 : rightTime) - (Number.isNaN(leftTime) ? 0 : leftTime);
  });
}

/** 托管到期时间展示文案；没有或无法解析返回 null。 */
export function hostingExpiresText(
  plugin: Pick<MyPlugin, 'hostingExpiresAt'>,
  locale: string,
  formatDate: (date: Date, locale: string) => string,
): string | null {
  const raw = plugin.hostingExpiresAt;
  if (raw === null || raw === undefined || raw === '') return null;
  const time = Date.parse(raw);
  if (Number.isNaN(time)) return null;
  return formatDate(new Date(time), locale);
}

/** 密码按 UTF-8 字节长度 8..128（与服务端 / 容器规范一致）。 */
export function passwordByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function validateMinePassword(
  encrypted: boolean,
  password: string,
  confirm: string,
): 'plugins.mine.passwordInvalid' | 'plugins.mine.passwordMismatch' | null {
  if (!encrypted) return null;
  const bytes = passwordByteLength(password);
  if (bytes < 8 || bytes > 128) return 'plugins.mine.passwordInvalid';
  if (password !== confirm) return 'plugins.mine.passwordMismatch';
  return null;
}

export function isPluginPackagePath(value: string): boolean {
  return value.trim().toLowerCase().endsWith('.kepcup');
}
