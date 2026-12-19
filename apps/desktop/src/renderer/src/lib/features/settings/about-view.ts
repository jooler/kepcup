import type { ExternalUpdateChannel, UpdateStatusPayload, UpdateStatusPhase } from '@kepcup/shared';

/**
 * 「关于」页的更新状态呈现（纯映射，node 单测直接覆盖）。语义与改版前的
 * 「通用 → 更新」行一致，不新增状态：
 * - `updateChannel === undefined`：`platform.info` 尚未返回，不渲染可点击入口；
 * - 非 null：商店 / Flatpak / Snap 由平台负责，只显示「由 {store} 提供」；
 * - null：应用内更新，主按钮随相位切换（检查 / 更新到 vX / 中断执行并更新 /
 *   下载此版本），下载与安装中不提供重复动作入口。
 */
export type AboutUpdateAction = 'none' | 'check' | 'apply' | 'interrupt' | 'download-skipped';

export interface AboutUpdateView {
  /** false = 平台信息未到，整块更新状态不渲染（避免闪过误导性的检查按钮）。 */
  show: boolean;
  /** 非 null = 外部渠道（文字里的 {store} 取自该渠道）。 */
  managed: ExternalUpdateChannel | null;
  action: AboutUpdateAction;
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
  if (phase === 'idle' || phase === 'error' || phase === 'checking') action = 'check';
  else if (phase === 'ready-to-install') action = 'apply';
  else if (phase === 'awaiting-user') action = 'interrupt';
  else if (phase === 'available-skipped') action = 'download-skipped';
  return {
    show: true,
    managed: null,
    action,
    checking: phase === 'checking',
    phase,
    version,
    percent,
    activeRuns,
    message,
  };
}
