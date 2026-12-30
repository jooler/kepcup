import { describe, expect, it } from 'vitest';
import { storageActionIdSchema } from '@kepcup/shared';
import {
  STORAGE_ACTION_META,
  STORAGE_CATEGORY_LABEL_KEYS,
  buildCleanupActions,
  initialStorageParamValues,
  parseStorageParam,
} from './storage-section';

describe('storage section metadata', () => {
  it('每个 storage action 都有界面元数据与参数默认值契约', () => {
    for (const id of storageActionIdSchema.options) {
      const meta = STORAGE_ACTION_META[id];
      expect(meta, id).toBeDefined();
      if (meta.param === 'none') {
        expect(meta.defaultValue, id).toBeUndefined();
      } else {
        expect(meta.defaultValue, id).toEqual(expect.any(Number));
        expect(meta.min, id).toEqual(expect.any(Number));
        expect(meta.max, id).toEqual(expect.any(Number));
        expect(meta.unitKey, id).toEqual(expect.any(String));
      }
    }
    // 默认值与 core 的保留策略一致（7 天 / 1 天 / 7 天 / 保留 2 份）。
    expect(STORAGE_ACTION_META['prune-old-requests'].defaultValue).toBe(7);
    expect(STORAGE_ACTION_META['compress-old-requests'].defaultValue).toBe(1);
    expect(STORAGE_ACTION_META['purge-old-runs'].defaultValue).toBe(7);
    expect(STORAGE_ACTION_META['prune-backups'].defaultValue).toBe(2);
  });

  it('分类 id 都有文案 key', () => {
    for (const id of [
      'request-payloads',
      'extracted-media',
      'widget-posters',
      'logs',
      'backups',
      'cache',
      'browser',
      'toolchains',
      'workdir-checkpoints',
      'share-inbox',
      'bots',
      'conversation-workspaces',
      'runs-db',
      'main-db',
    ]) {
      expect(STORAGE_CATEGORY_LABEL_KEYS[id], id).toEqual(expect.any(String));
    }
  });

  it('initialStorageParamValues 填入带参 action 的默认值', () => {
    const values = initialStorageParamValues();
    expect(values['prune-old-requests']).toBe('7');
    expect(values['compress-old-requests']).toBe('1');
    expect(values['purge-old-runs']).toBe('7');
    expect(values['prune-backups']).toBe('2');
    expect(values['clear-logs']).toBe('');
  });
});

describe('parseStorageParam', () => {
  const days = STORAGE_ACTION_META['prune-old-requests'];
  const keep = STORAGE_ACTION_META['prune-backups'];

  it('接受范围内的整数（字符串或数字）', () => {
    expect(parseStorageParam(days, '7')).toBe(7);
    expect(parseStorageParam(days, 30)).toBe(30);
    expect(parseStorageParam(days, ' 12 ')).toBe(12);
    expect(parseStorageParam(keep, '1')).toBe(1);
  });

  it('拒绝非整数、空值与越界值', () => {
    expect(parseStorageParam(days, '')).toBeNull();
    expect(parseStorageParam(days, 'abc')).toBeNull();
    expect(parseStorageParam(days, '1.5')).toBeNull();
    expect(parseStorageParam(days, '-1')).toBeNull();
    expect(parseStorageParam(days, '0')).toBeNull();
    expect(parseStorageParam(days, '3651')).toBeNull();
    expect(parseStorageParam(keep, '0')).toBeNull();
    expect(parseStorageParam(keep, '1001')).toBeNull();
    expect(parseStorageParam(days, undefined)).toBeNull();
  });
});

describe('buildCleanupActions', () => {
  it('无参 action 只带 id（不带多余 params）', () => {
    const { actions, invalid } = buildCleanupActions(['clear-logs', 'vacuum-dbs'], {});
    expect(invalid).toEqual([]);
    expect(actions).toEqual([{ id: 'clear-logs' }, { id: 'vacuum-dbs' }]);
  });

  it('带参 action 使用用户输入并放进对应参数名', () => {
    const { actions, invalid } = buildCleanupActions(
      ['prune-old-requests', 'compress-old-requests', 'prune-backups', 'purge-old-runs'],
      {
        'prune-old-requests': '14',
        'compress-old-requests': '3',
        'prune-backups': '5',
        'purge-old-runs': '30',
      },
    );
    expect(invalid).toEqual([]);
    expect(actions).toEqual([
      { id: 'prune-old-requests', params: { olderThanDays: 14 } },
      { id: 'compress-old-requests', params: { olderThanDays: 3 } },
      { id: 'prune-backups', params: { keep: 5 } },
      { id: 'purge-old-runs', params: { olderThanDays: 30 } },
    ]);
  });

  it('缺省输入退回契约默认值', () => {
    const { actions } = buildCleanupActions(['prune-old-requests', 'prune-backups'], {});
    expect(actions).toEqual([
      { id: 'prune-old-requests', params: { olderThanDays: 7 } },
      { id: 'prune-backups', params: { keep: 2 } },
    ]);
  });

  it('非法参数进 invalid 且不构造 action', () => {
    const { actions, invalid } = buildCleanupActions(
      ['clear-logs', 'prune-old-requests', 'prune-backups'],
      { 'prune-old-requests': '0', 'prune-backups': '1.5' },
    );
    expect(actions).toEqual([{ id: 'clear-logs' }]);
    expect(invalid).toEqual(['prune-old-requests', 'prune-backups']);
  });

  it('保留 0 份备份被拒绝（至少保留 1 份）', () => {
    const { actions, invalid } = buildCleanupActions(['prune-backups'], { 'prune-backups': '0' });
    expect(invalid).toEqual(['prune-backups']);
    expect(actions).toEqual([]);
  });
});
