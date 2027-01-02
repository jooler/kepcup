import type { MessageKey } from '$lib/i18n';

/**
 * 「设置 → KepCup Connect」分区的左侧条目注册表（可扩展）：新增条目时在这里
 * 按展示顺序追加一条，并在 ConnectSection 的内容分派里接上对应组件。
 * 第一项为默认选中项（'account'）；第二项「我的插件」复用 ExtensionMine（原扩展中心「我的」组件）。
 */
export type ConnectSettingsEntryId = 'account' | 'my-plugins';

export interface ConnectSettingsEntry {
  id: ConnectSettingsEntryId;
  labelKey: MessageKey;
}

export const CONNECT_SETTINGS_ENTRIES: readonly ConnectSettingsEntry[] = [
  { id: 'account', labelKey: 'settings.connectEntryAccount' },
  { id: 'my-plugins', labelKey: 'settings.connectEntryMyPlugins' },
];

/** 默认选中条目：列表第一项（「账户」）。 */
export const CONNECT_SETTINGS_DEFAULT_ENTRY: ConnectSettingsEntryId =
  CONNECT_SETTINGS_ENTRIES[0]!.id;

/** 条目文案 key（未知 id 兜底第一项）。 */
export function connectSettingsEntryLabelKey(id: ConnectSettingsEntryId): MessageKey {
  return (
    CONNECT_SETTINGS_ENTRIES.find((entry) => entry.id === id)?.labelKey ??
    CONNECT_SETTINGS_ENTRIES[0]!.labelKey
  );
}
