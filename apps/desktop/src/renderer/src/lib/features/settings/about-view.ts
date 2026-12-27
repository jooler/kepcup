import type { ExternalUpdateChannel, UpdateStatusPayload, UpdateStatusPhase } from '@kepcup/shared';

/**
 * 「关于」页的更新状态呈现（纯映射，node 单测直接覆盖）。语义与改版前的
 * 「通用 → 更新」行一致，不新增状态：
 * - `updateChannel === undefined`：`platform.info` 尚未返回，不渲染可点击入口；
 * - 非 null：商店 / Flatpak / Snap 由平台负责，只显示「由 {store} 提供」；
 * - null：应用内更新，主按钮随相位切换（检查 / 重启并应用更新 / 中断执行
 *   并更新 / 下载此版本），下载与安装中不提供重复动作入口。
 *
 * 注意：`ready-to-install` 表示更新包已下载完成，主按钮是「重启并应用更新」
 * （`update.applyNow`），不是「更新到 vX」——后者会让人误以为还要下载。
 */
export type AboutUpdateAction = 'none' | 'check' | 'restart' | 'interrupt' | 'download-skipped';

/** 卡片右上角主按钮的文案 key（`action === 'none'` 时无按钮 → null）。 */
export type AboutUpdateLabelKey =
  | 'update.checkNow'
  | 'update.checking'
  | 'update.applyNow'
  | 'update.installAnyway'
  | 'update.downloadSkipped';

interface AboutUpdateViewBase {
  /** false = 平台信息未到，整块更新状态不渲染（避免闪过误导性的检查按钮）。 */
  show: boolean;
  /** 非 null = 外部渠道（文字里的 {store} 取自该渠道）。 */
  managed: ExternalUpdateChannel | null;
  checking: boolean;
  phase: UpdateStatusPhase | 'managed';
  version: string | null;
  percent: number | null;
  activeRuns: number | null;
  message: string | null;
}

/**
 * 动作与按钮文案 key 用判别联合绑定：`action === 'none'` 必无按钮（labelKey 为 null），
 * 其余动作必带对应文案 key——`restart` 配 `null` 这类组合在类型层面就不成立。
 */
export type AboutUpdateView = AboutUpdateViewBase &
  (
    | { action: 'check'; labelKey: 'update.checkNow' | 'update.checking' }
    | { action: 'restart'; labelKey: 'update.applyNow' }
    | { action: 'interrupt'; labelKey: 'update.installAnyway' }
    | { action: 'download-skipped'; labelKey: 'update.downloadSkipped' }
    | { action: 'none'; labelKey: null }
  );

export function aboutUpdateView(
  channel: ExternalUpdateChannel | null | undefined,
  status: UpdateStatusPayload,
): AboutUpdateView {
  const common: AboutUpdateViewBase = {
    show: true,
    managed: null,
    checking: false,
    phase: status.phase,
    version: status.version ?? null,
    percent: status.percent ?? null,
    activeRuns: status.activeRuns ?? null,
    message: status.message ?? null,
  };
  if (channel === undefined) {
    return { ...common, show: false, action: 'none', labelKey: null };
  }
  if (channel !== null) {
    return {
      ...common,
      managed: channel,
      phase: 'managed',
      version: null,
      percent: null,
      activeRuns: null,
      message: null,
      action: 'none',
      labelKey: null,
    };
  }
  const phase = status.phase;
  if (phase === 'idle' || phase === 'error') {
    return { ...common, action: 'check', labelKey: 'update.checkNow' };
  }
  if (phase === 'checking') {
    return { ...common, checking: true, action: 'check', labelKey: 'update.checking' };
  }
  if (phase === 'ready-to-install') {
    // 下载已完成：主按钮就地变成重启按钮，点击即安装并重启。
    return { ...common, action: 'restart', labelKey: 'update.applyNow' };
  }
  if (phase === 'awaiting-user') {
    return { ...common, action: 'interrupt', labelKey: 'update.installAnyway' };
  }
  if (phase === 'available-skipped') {
    return { ...common, action: 'download-skipped', labelKey: 'update.downloadSkipped' };
  }
  return { ...common, action: 'none', labelKey: null };
}
