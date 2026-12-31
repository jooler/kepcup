import {
  STORAGE_BACKUPS_KEEP_DEFAULT,
  STORAGE_COMPRESS_OLD_REQUESTS_DEFAULT_DAYS,
  STORAGE_OLD_RUNS_PRUNE_DEFAULT_DAYS,
  STORAGE_REQUEST_PAYLOAD_RETENTION_DAYS,
  type StorageActionId,
  type StorageCleanupAction,
} from '@kepcup/shared';
import type { MessageKey } from '../../i18n/locales/zh-CN';

/**
 * 设置页「存储」分区的纯数据与纯函数（组件只管界面状态）。
 *
 * action / 分类 id 的白名单与参数契约在 `@kepcup/shared`（storageActionIdSchema /
 * storageCleanupInputSchema）；这里只放界面文案映射与入参构造，方便 node 单测直接覆盖。
 * 不带 `$lib` 运行时依赖（node 测试项目没有 `$lib` 别名）。
 */

export type StorageActionParam = 'none' | 'olderThanDays' | 'keep';

export interface StorageActionMeta {
  labelKey: MessageKey;
  descriptionKey: MessageKey;
  param: StorageActionParam;
  /** 参数默认值（仅 param !== 'none'；与 core 的默认契约一致）。 */
  defaultValue?: number;
  min?: number;
  max?: number;
  unitKey?: MessageKey;
}

/** 所有 storage action 的界面元数据（穷举 StorageActionId，漏一项编译报错）。 */
export const STORAGE_ACTION_META: Record<StorageActionId, StorageActionMeta> = {
  'clean-orphan-requests': {
    labelKey: 'storage.action.clean-orphan-requests.label',
    descriptionKey: 'storage.action.clean-orphan-requests.desc',
    param: 'none',
  },
  'prune-old-requests': {
    labelKey: 'storage.action.prune-old-requests.label',
    descriptionKey: 'storage.action.prune-old-requests.desc',
    param: 'olderThanDays',
    defaultValue: STORAGE_REQUEST_PAYLOAD_RETENTION_DAYS,
    min: 1,
    max: 3650,
    unitKey: 'storage.unitDays',
  },
  'compress-old-requests': {
    labelKey: 'storage.action.compress-old-requests.label',
    descriptionKey: 'storage.action.compress-old-requests.desc',
    param: 'olderThanDays',
    defaultValue: STORAGE_COMPRESS_OLD_REQUESTS_DEFAULT_DAYS,
    min: 1,
    max: 3650,
    unitKey: 'storage.unitDays',
  },
  'clean-unreferenced-media': {
    labelKey: 'storage.action.clean-unreferenced-media.label',
    descriptionKey: 'storage.action.clean-unreferenced-media.desc',
    param: 'none',
  },
  'clean-unreferenced-widget-posters': {
    labelKey: 'storage.action.clean-unreferenced-widget-posters.label',
    descriptionKey: 'storage.action.clean-unreferenced-widget-posters.desc',
    param: 'none',
  },
  'clear-logs': {
    labelKey: 'storage.action.clear-logs.label',
    descriptionKey: 'storage.action.clear-logs.desc',
    param: 'none',
  },
  'prune-backups': {
    labelKey: 'storage.action.prune-backups.label',
    descriptionKey: 'storage.action.prune-backups.desc',
    param: 'keep',
    defaultValue: STORAGE_BACKUPS_KEEP_DEFAULT,
    min: 1,
    max: 1000,
    unitKey: 'storage.unitKeep',
  },
  'clear-cache': {
    labelKey: 'storage.action.clear-cache.label',
    descriptionKey: 'storage.action.clear-cache.desc',
    param: 'none',
  },
  'clear-browser-cache': {
    labelKey: 'storage.action.clear-browser-cache.label',
    descriptionKey: 'storage.action.clear-browser-cache.desc',
    param: 'none',
  },
  'clear-expired-share': {
    labelKey: 'storage.action.clear-expired-share.label',
    descriptionKey: 'storage.action.clear-expired-share.desc',
    param: 'none',
  },
  'purge-old-runs': {
    labelKey: 'storage.action.purge-old-runs.label',
    descriptionKey: 'storage.action.purge-old-runs.desc',
    param: 'olderThanDays',
    defaultValue: STORAGE_OLD_RUNS_PRUNE_DEFAULT_DAYS,
    min: 1,
    max: 3650,
    unitKey: 'storage.unitDays',
  },
  'vacuum-dbs': {
    labelKey: 'storage.action.vacuum-dbs.label',
    descriptionKey: 'storage.action.vacuum-dbs.desc',
    param: 'none',
  },
  'gc-workdir-checkpoints': {
    labelKey: 'storage.action.gc-workdir-checkpoints.label',
    descriptionKey: 'storage.action.gc-workdir-checkpoints.desc',
    param: 'none',
  },
};

/** 分类 id → 文案 key（core 返回未知分类时组件退回显示原始 id）。 */
export const STORAGE_CATEGORY_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  'request-payloads': 'storage.category.request-payloads',
  'extracted-media': 'storage.category.extracted-media',
  'widget-posters': 'storage.category.widget-posters',
  logs: 'storage.category.logs',
  backups: 'storage.category.backups',
  cache: 'storage.category.cache',
  browser: 'storage.category.browser',
  toolchains: 'storage.category.toolchains',
  plugins: 'storage.category.plugins',
  'skills-library': 'storage.category.skills-library',
  sandbox: 'storage.category.sandbox',
  projects: 'storage.category.projects',
  'plugin-data': 'storage.category.plugin-data',
  'conversation-attachments': 'storage.category.conversation-attachments',
  agents: 'storage.category.agents',
  'workdir-checkpoints': 'storage.category.workdir-checkpoints',
  'share-inbox': 'storage.category.share-inbox',
  bots: 'storage.category.bots',
  'conversation-workspaces': 'storage.category.conversation-workspaces',
  'runs-db': 'storage.category.runs-db',
  'main-db': 'storage.category.main-db',
};

/** 参数输入框的初始值：所有带参 action 填契约默认值（字符串，供 input 绑定）。 */
export function initialStorageParamValues(): Record<StorageActionId, string> {
  const values = {} as Record<StorageActionId, string>;
  for (const [id, meta] of Object.entries(STORAGE_ACTION_META) as Array<
    [StorageActionId, StorageActionMeta]
  >) {
    values[id] = meta.defaultValue === undefined ? '' : String(meta.defaultValue);
  }
  return values;
}

/** 解析并校验一个 action 的数字参数；非法（非整数 / 越界）返回 null。 */
export function parseStorageParam(meta: StorageActionMeta, raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isInteger(value)) return null;
  if (meta.min !== undefined && value < meta.min) return null;
  if (meta.max !== undefined && value > meta.max) return null;
  return value;
}

/**
 * 勾选集合 + 参数输入 → `storage.cleanup` 的 actions 入参。
 * 参数非法的 action 不进 actions，记进 invalid（界面据此禁用确认并按项提示）。
 */
export function buildCleanupActions(
  selected: readonly StorageActionId[],
  paramValues: Readonly<Partial<Record<StorageActionId, string | number>>>,
): { actions: StorageCleanupAction[]; invalid: StorageActionId[] } {
  const actions: StorageCleanupAction[] = [];
  const invalid: StorageActionId[] = [];
  for (const id of selected) {
    const meta = STORAGE_ACTION_META[id];
    if (meta.param === 'none') {
      switch (id) {
        case 'clean-orphan-requests':
        case 'clean-unreferenced-media':
        case 'clean-unreferenced-widget-posters':
        case 'clear-logs':
        case 'clear-cache':
        case 'clear-browser-cache':
        case 'clear-expired-share':
        case 'vacuum-dbs':
        case 'gc-workdir-checkpoints':
          actions.push({ id });
          break;
        default:
          invalid.push(id);
      }
      continue;
    }
    const raw = paramValues[id] ?? meta.defaultValue;
    const parsed = parseStorageParam(meta, raw);
    if (parsed === null) {
      invalid.push(id);
      continue;
    }
    switch (id) {
      case 'prune-old-requests':
        actions.push({ id, params: { olderThanDays: parsed } });
        break;
      case 'compress-old-requests':
        actions.push({ id, params: { olderThanDays: parsed } });
        break;
      case 'purge-old-runs':
        actions.push({ id, params: { olderThanDays: parsed } });
        break;
      case 'prune-backups':
        actions.push({ id, params: { keep: parsed } });
        break;
      default:
        invalid.push(id);
    }
  }
  return { actions, invalid };
}
