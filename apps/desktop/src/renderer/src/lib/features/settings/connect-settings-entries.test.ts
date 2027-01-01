import { describe, expect, it } from 'vitest';
import { zhCN } from '../../i18n/locales/zh-CN';
import { enUS } from '../../i18n/locales/en-US';
import {
  CONNECT_SETTINGS_DEFAULT_ENTRY,
  CONNECT_SETTINGS_ENTRIES,
  connectSettingsEntryLabelKey,
} from './connect-settings-entries';

describe('KepCup Connect 分区条目注册表', () => {
  it('条目顺序：账户第一，我的插件第二；默认选中第一项', () => {
    expect(CONNECT_SETTINGS_ENTRIES.map((entry) => entry.id)).toEqual(['account', 'my-plugins']);
    expect(CONNECT_SETTINGS_DEFAULT_ENTRY).toBe('account');
    expect(connectSettingsEntryLabelKey('account')).toBe('settings.connectEntryAccount');
    expect(connectSettingsEntryLabelKey('my-plugins')).toBe('settings.connectEntryMyPlugins');
  });

  it('条目文案中文按用户原话命名，中英 key 都存在且一致', () => {
    expect(zhCN['settings.connectEntryAccount']).toBe('账户');
    expect(zhCN['settings.connectEntryMyPlugins']).toBe('我的插件');
    expect(zhCN['settings.navConnect']).toBe('KepCup Connect');
    for (const entry of CONNECT_SETTINGS_ENTRIES) {
      expect(zhCN[entry.labelKey]).toBeTruthy();
      expect(enUS[entry.labelKey]).toBeTruthy();
    }
    expect(enUS['settings.navConnect']).toBe('KepCup Connect');
  });
});
