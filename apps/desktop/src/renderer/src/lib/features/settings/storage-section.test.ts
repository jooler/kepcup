import { describe, expect, it } from 'vitest';
import { AppError, storageActionIdSchema } from '@kepcup/shared';
import {
  STORAGE_ACTION_META,
  STORAGE_CATEGORY_LABEL_KEYS,
  buildCleanupActions,
  initialStorageParamValues,
  parseStorageParam,
  storageErrorReason,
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

describe('storageErrorReason', () => {
  it('非 INTERNAL 的 AppError 仍只显示错误码', () => {
    expect(
      storageErrorReason(new AppError('NOT_IMPLEMENTED', 'storage maintenance unavailable')),
    ).toBe('NOT_IMPLEMENTED');
  });

  it('INTERNAL 附上 core 给的可读原因', () => {
    expect(storageErrorReason(new AppError('INTERNAL', 'Invalid output for storage.usage'))).toBe(
      'INTERNAL: Invalid output for storage.usage',
    );
    expect(storageErrorReason(new AppError('INTERNAL', '   '))).toBe('INTERNAL');
  });

  it('INTERNAL 原因里的绝对路径脱敏为 <path>，并压成单行、截断', () => {
    const posix = storageErrorReason(
      new AppError(
        'INTERNAL',
        "ENOENT: no such file or directory, open '/Users/alice/.kepcup/logs/kepcup.1.log'",
      ),
    );
    expect(posix).toBe("INTERNAL: ENOENT: no such file or directory, open '<path>'");
    expect(posix).not.toContain('/Users/alice');

    const win = storageErrorReason(
      new AppError('INTERNAL', 'EACCES: permission denied, open C:\\Users\\alice\\secret.txt'),
    );
    expect(win).toBe('INTERNAL: EACCES: permission denied, open <path>');

    const url = storageErrorReason(
      new AppError('INTERNAL', 'upstream https://connect.yihu.team/healthz failed'),
    );
    expect(url).toBe('INTERNAL: upstream https://connect.yihu.team/healthz failed');

    const long = storageErrorReason(new AppError('INTERNAL', `line1\n${'x'.repeat(300)}`));
    expect(long).toHaveLength('INTERNAL: '.length + 160 + 1);
    expect(long.endsWith('…')).toBe(true);
    expect(long).not.toContain('\n');
  });

  it('含空格的路径整段脱敏（引号内外），不泄漏尾段也不吞掉后文', () => {
    const quotedPosix = storageErrorReason(
      new AppError(
        'INTERNAL',
        "ENOENT: no such file or directory, open '/Users/John Smith/Library/Application Support/KepCup/main.db'",
      ),
    );
    expect(quotedPosix).toBe("INTERNAL: ENOENT: no such file or directory, open '<path>'");
    expect(quotedPosix).not.toContain('Smith');
    expect(quotedPosix).not.toContain('Application Support');

    const quotedWindows = storageErrorReason(
      new AppError(
        'INTERNAL',
        "EACCES: permission denied, open 'C:\\Users\\John Smith\\AppData\\Roaming\\KepCup\\main.db'",
      ),
    );
    expect(quotedWindows).toBe("INTERNAL: EACCES: permission denied, open '<path>'");
    expect(quotedWindows).not.toContain('Smith');

    const trailing = storageErrorReason(
      new AppError(
        'INTERNAL',
        "ENOENT: no such file or directory, open '/Users/John Smith/foo.db' failed, retry later",
      ),
    );
    expect(trailing).toBe(
      "INTERNAL: ENOENT: no such file or directory, open '<path>' failed, retry later",
    );

    const unquotedWithSpace = storageErrorReason(
      new AppError('INTERNAL', 'cannot open /Users/John Smith/Library/KepCup/main.db now'),
    );
    expect(unquotedWithSpace).toBe('INTERNAL: cannot open <path> now');
    expect(unquotedWithSpace).not.toContain('Smith');

    const apostropheDir = storageErrorReason(
      new AppError(
        'INTERNAL',
        "ENOENT: no such file or directory, open '/tmp/O'Brien/Projects (2024)/x.db'",
      ),
    );
    expect(apostropheDir).toBe("INTERNAL: ENOENT: no such file or directory, open '<path>'");
  });

  it('未加引号的其它路径形态（file:/、C:/、UNC、紧跟冒号后的 /）同样脱敏', () => {
    expect(
      storageErrorReason(new AppError('INTERNAL', 'open file:/Users/alice/x.log failed')),
    ).toBe('INTERNAL: open <path> failed');
    expect(
      storageErrorReason(
        new AppError('INTERNAL', 'open C:/Users/alice/AppData/Roaming/KepCup/main.db failed'),
      ),
    ).toBe('INTERNAL: open <path> failed');
    expect(
      storageErrorReason(
        new AppError('INTERNAL', 'open \\\\fileserver\\share\\alice\\secret.txt failed'),
      ),
    ).toBe('INTERNAL: open <path> failed');
    expect(storageErrorReason(new AppError('INTERNAL', 'path:/Users/alice/x.db failed'))).toBe(
      'INTERNAL: path:<path> failed',
    );
    expect(
      storageErrorReason(new AppError('INTERNAL', 'file:///Users/alice/x.log and /Users/bob/y.db')),
    ).toBe('INTERNAL: <path> and <path>');
    expect(storageErrorReason(new AppError('INTERNAL', 'at (/Users/alice/foo.mjs:12:3)'))).toBe(
      'INTERNAL: at (<path>)',
    );
  });

  it('非 AppError 的错误原因同样脱敏路径', () => {
    expect(storageErrorReason(new Error('boom'))).toBe('boom');
    expect(storageErrorReason('raw')).toBe('raw');
    expect(
      storageErrorReason(
        new Error("ENOENT: no such file or directory, open '/Users/John Smith/main.db'"),
      ),
    ).toBe("ENOENT: no such file or directory, open '<path>'");
    expect(storageErrorReason(new Error('   '))).toBe('Error');
  });

  it('截断不切在代理对中间', () => {
    const reason = storageErrorReason(new AppError('INTERNAL', `a${'😀'.repeat(120)}`));
    expect(reason.endsWith('…')).toBe(true);
    const body = reason.slice('INTERNAL: '.length, -1);
    // 第 160 个 code unit 落在高位代理上，回退一位，保留完整的 79 个 emoji。
    expect(body).toBe(`a${'😀'.repeat(79)}`);
  });
});
