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

export interface AboutUpdateView {
  /** false = 平台信息未到，整块更新状态不渲染（避免闪过误导性的检查按钮）。 */
  show: boolean;
  /** 非 null = 外部渠道（文字里的 {store} 取自该渠道）。 */
  managed: ExternalUpdateChannel | null;
  action: AboutUpdateAction;
  /** 与 action 一一对应的按钮文案 key（checking 相位为「正在检查更新…」）。 */
  labelKey: AboutUpdateLabelKey | null;
  checking: boolean;
  phase: UpdateStatusPhase | 'managed';
  version: string | null;
  percent: number | null;
  activeRuns: number | null;
  message: string | null;
}

export function aboutUpdateView(
  channel: ExternalUpdateChannel | null | undefined,
  status: UpdateStatusPayload,
): AboutUpdateView {
  const version = status.version ?? null;
  const percent = status.percent ?? null;
  const activeRuns = status.activeRuns ?? null;
  const message = status.message ?? null;
  if (channel === undefined) {
    return {
      show: false,
      managed: null,
      action: 'none',
      labelKey: null,
      checking: false,
      phase: status.phase,
      version,
      percent,
      activeRuns,
      message,
    };
  }
  if (channel !== null) {
    return {
      show: true,
      managed: channel,
      action: 'none',
      labelKey: null,
      checking: false,
      phase: 'managed',
      version: null,
      percent: null,
      activeRuns: null,
      message: null,
    };
  }
  const phase = status.phase;
  let action: AboutUpdateAction = 'none';
  let labelKey: AboutUpdateLabelKey | null = null;
  if (phase === 'idle' || phase === 'error') {
    action = 'check';
    labelKey = 'update.checkNow';
  } else if (phase === 'checking') {
    action = 'check';
    labelKey = 'update.checking';
  } else if (phase === 'ready-to-install') {
    // 下载已完成：主按钮就地变成重启按钮，点击即安装并重启。
    action = 'restart';
    labelKey = 'update.applyNow';
  } else if (phase === 'awaiting-user') {
    action = 'interrupt';
    labelKey = 'update.installAnyway';
  } else if (phase === 'available-skipped') {
    action = 'download-skipped';
    labelKey = 'update.downloadSkipped';
  }
  return {
    show: true,
    managed: null,
    action,
    labelKey,
    checking: phase === 'checking',
    phase,
    version,
    percent,
    activeRuns,
    message,
  };
}
