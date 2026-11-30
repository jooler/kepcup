import type { ExternalUpdateChannel } from '@kepcup/shared';
import type { MessageKey } from '$lib/i18n/locales/zh-CN';

/**
 * 外部更新渠道（Microsoft Store / Mac App Store / Flatpak / Snap）的渲染层
 * 口径：平台拥有更新时，应用内所有「检查 / 下载 / 安装更新」入口必须隐藏，
 * 只保留版本号与一句「由 {store} 提供」的说明。主进程侧同一判定见
 * `apps/desktop/src/main/update-channel.ts`；渠道经 `platform.info().updateChannel`
 * 送到渲染层，两边读同一份快照。
 *
 * `unknown` 与 `in-app` 必须区分：platform.info 尚未返回时不能先渲染可点击
 * 的检查按钮，否则商店版会在信息到达前短暂出现误导入口。
 */
export type UpdateAvailability = 'unknown' | 'in-app' | 'external';

export function resolveUpdateAvailability(
  channel: ExternalUpdateChannel | null | undefined,
): UpdateAvailability {
  if (channel === undefined) return 'unknown';
  return channel === null ? 'in-app' : 'external';
}

const CHANNEL_LABEL_KEYS: Record<ExternalUpdateChannel, MessageKey> = {
  'microsoft-store': 'update.storeMicrosoft',
  'mac-app-store': 'update.storeMacAppStore',
  flatpak: 'update.storeFlatpak',
  snap: 'update.storeSnap',
};

/** 渠道的展示名 key（调用点用 t() 翻译，随语言切换更新）。 */
export function externalUpdateChannelLabelKey(channel: ExternalUpdateChannel): MessageKey {
  return CHANNEL_LABEL_KEYS[channel];
}
