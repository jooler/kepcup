import { describe, expect, it } from 'vitest';
import type { ExternalUpdateChannel } from '@kepcup/shared';
import { externalUpdateChannelLabelKey, resolveUpdateAvailability } from './external-update';

/**
 * 商店 / Flatpak / Snap 版的更新 UI 门控（docs/dev/06-release.md「各渠道的更新
 * 方式」）：这四个渠道由平台负责更新，渲染层必须隐藏应用内入口；platform.info
 * 尚未返回（undefined）时也不能先放出可点击入口。
 */
describe('resolveUpdateAvailability', () => {
  it('platform.info 未到：unknown（不渲染任何可点击更新入口）', () => {
    expect(resolveUpdateAvailability(undefined)).toBe('unknown');
  });

  it('普通安装：in-app（保持既有更新 UI）', () => {
    expect(resolveUpdateAvailability(null)).toBe('in-app');
  });

  it('四个外部渠道全部为 external', () => {
    const channels: ExternalUpdateChannel[] = [
      'microsoft-store',
      'mac-app-store',
      'flatpak',
      'snap',
    ];
    for (const channel of channels) {
      expect(resolveUpdateAvailability(channel)).toBe('external');
    }
  });
});

describe('externalUpdateChannelLabelKey', () => {
  it('每个渠道都有展示名 key', () => {
    expect(externalUpdateChannelLabelKey('microsoft-store')).toBe('update.storeMicrosoft');
    expect(externalUpdateChannelLabelKey('mac-app-store')).toBe('update.storeMacAppStore');
    expect(externalUpdateChannelLabelKey('flatpak')).toBe('update.storeFlatpak');
    expect(externalUpdateChannelLabelKey('snap')).toBe('update.storeSnap');
  });
});
