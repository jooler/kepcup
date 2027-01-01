import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { systemClock } from '../../src/infra/clock.js';
import { SidebarService } from '../../src/domain/sidebar.js';
import { mainVersionsAfter } from '../support/migration-versions.js';

/**
 * main 0104 sidebar_hidden_entries：`sidebar_sections` 追加 `hidden_entries`（可空
 * json）；旧版 `collapsed = 1` 的整组折叠清零（无法无损映射为按条隐藏，升级后按
 * 展开显示）；新列默认 NULL，之后写入的隐藏集合按 JSON 数组读出。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'sidebar-hidden-entries-migration-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function openMainDb(): SqliteDatabase {
  return openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
}

function migrationsUpTo(maxVersion: number): string {
  const source = migrationsUrl('main');
  const target = mkdtempSync(path.join(dir, 'migrations-'));
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    if (!/^\d{4}_.*\.sql$/.test(name)) continue;
    if (Number(name.slice(0, 4)) > maxVersion) continue;
    copyFileSync(path.join(source, name), path.join(target, name));
  }
  return target;
}

describe('0104 sidebar_hidden_entries 迁移', () => {
  it('0103 库升级：追加可空列并把旧 collapsed=1 清零，服务读路径按展开', async () => {
    const db = openMainDb();
    runMigrations(db, migrationsUpTo(103));
    db.prepare(
      "insert into sidebar_sections (id, name, position, collapsed, created_at, updated_at) values ('ssc_a', '甲', 2048, 1, 1, 1)",
    ).run();
    db.prepare("update sidebar_sections set collapsed = 1 where id = 'unassigned'").run();

    const applied = runMigrations(db, migrationsUrl('main'));
    expect(applied.map((m) => m.version)).toEqual(mainVersionsAfter(103));

    const rows = db
      .prepare('select id, collapsed, hidden_entries from sidebar_sections order by id')
      .all();
    expect(rows).toEqual([
      { id: 'ssc_a', collapsed: 0, hidden_entries: null },
      { id: 'unassigned', collapsed: 0, hidden_entries: null },
    ]);

    const service = new SidebarService(createSqliteDatabase(db), systemClock);
    const layout = await service.layout();
    expect(layout.collapsed).toEqual({});
    expect(layout.hiddenEntries).toEqual({});

    // 升级后新写入的隐藏集合正常读取
    await service.setCollapsed('ssc_a', true, ['conv_1']);
    expect((await service.layout()).hiddenEntries).toEqual({ ssc_a: ['conv_1'] });
    expect(
      db.prepare("select hidden_entries from sidebar_sections where id = 'ssc_a'").get(),
    ).toEqual({ hidden_entries: '["conv_1"]' });
    closeDatabase(db);
  });
});
