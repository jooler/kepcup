import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { SIDEBAR_UNASSIGNED_ID, type SidebarLayout } from '@kepcup/shared';
import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import type { Clock } from '../../src/infra/clock.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationTargetVersion, runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { SidebarService } from '../../src/domain/sidebar.js';

/**
 * main 0100：Connect 真人会话左栏映射（connect_conversation_sidebar）。
 * - 映射表独立于 conversations，不碰 conversation_sidebar 外键；
 * - sync 只刷新标记与展示元数据，不动已保存的分组归属；
 * - assign 移动分组 / 移回未指定，折叠目标自动展开；删分组回落未指定。
 */
const dir = mkdtempSync(path.join(tmpdir(), 'connect-sidebar-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let db: SqliteDatabase;
let service: SidebarService;
let now = 1_000;
const clock: Clock = { now: () => now };

beforeEach(() => {
  db = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 9), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  now = 1_000;
  service = new SidebarService(createSqliteDatabase(db), clock);
});

afterAll(() => {
  if (db?.open) closeDatabase(db);
});

describe('0100 connect_conversation_sidebar migration', () => {
  it('creates table with FK to sidebar_sections and item_kind check', () => {
    expect(db.pragma('user_version', { simple: true })).toBe(
      migrationTargetVersion(migrationsUrl('main')),
    );
    const columns = db.prepare('pragma table_info(connect_conversation_sidebar)').all() as Array<{
      name: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    expect(columns.map((c) => c.name)).toEqual([
      'connect_conversation_id',
      'section_id',
      'item_kind',
      'title',
      'last_preview',
      'unread_count',
      'last_active_at',
      'created_at',
      'updated_at',
    ]);
    expect(columns.find((c) => c.name === 'section_id')).toMatchObject({
      notnull: 1,
      dflt_value: "'unassigned'",
    });
    const fks = db.prepare('pragma foreign_key_list(connect_conversation_sidebar)').all() as Array<{
      table: string;
      on_delete: string;
    }>;
    expect(fks).toContainEqual(
      expect.objectContaining({ table: 'sidebar_sections', on_delete: 'SET DEFAULT' }),
    );
    const indexes = db.prepare('pragma index_list(connect_conversation_sidebar)').all() as Array<{
      name: string;
    }>;
    expect(indexes.some((entry) => entry.name === 'connect_conversation_sidebar_section')).toBe(
      true,
    );
    // item_kind CHECK 拒绝未知取值
    expect(() =>
      db
        .prepare(
          "insert into connect_conversation_sidebar (connect_conversation_id, section_id, item_kind, created_at, updated_at) values ('c_bad', 'unassigned', 'alien', 1, 1)",
        )
        .run(),
    ).toThrow();
  });
});

function connectItems(layout: SidebarLayout) {
  return layout.connectItems;
}

describe('SidebarService connect items', () => {
  it('sync 插入未指定条目并保留元数据；再次 sync 不覆盖分组归属', async () => {
    await service.create({ id: 'ssc_im', name: '真人朋友' });
    let layout = await service.syncConnectItems([
      {
        conversationId: 'c_im_1',
        itemKind: 'human',
        title: '张三',
        lastPreview: '你好',
        unreadCount: 2,
        lastActiveAt: 100,
      },
      {
        conversationId: 'c_im_2',
        itemKind: 'official',
        title: null,
        lastPreview: null,
        unreadCount: 0,
        lastActiveAt: null,
      },
    ]);
    expect(connectItems(layout)).toEqual([
      {
        conversationId: 'c_im_1',
        sectionId: SIDEBAR_UNASSIGNED_ID,
        itemKind: 'human',
        title: '张三',
        lastPreview: '你好',
        unreadCount: 2,
        lastActiveAt: 100,
      },
      {
        conversationId: 'c_im_2',
        sectionId: SIDEBAR_UNASSIGNED_ID,
        itemKind: 'official',
        title: null,
        lastPreview: null,
        unreadCount: 0,
        lastActiveAt: null,
      },
    ]);

    await service.assignConnect('c_im_1', 'ssc_im');
    layout = await service.syncConnectItems([
      {
        conversationId: 'c_im_1',
        itemKind: 'human',
        title: '张三改名',
        lastPreview: '最新一条',
        unreadCount: 5,
        lastActiveAt: 200,
      },
    ]);
    expect(connectItems(layout).find((item) => item.conversationId === 'c_im_1')).toEqual({
      conversationId: 'c_im_1',
      sectionId: 'ssc_im',
      itemKind: 'human',
      title: '张三改名',
      lastPreview: '最新一条',
      unreadCount: 5,
      lastActiveAt: 200,
    });
  });

  it('assign 移动分组并展开折叠目标；null 移回未指定；未知分组拒绝', async () => {
    await service.create({ id: 'ssc_im', name: '真人' });
    await service.setCollapsed('ssc_im', true);
    await service.syncConnectItems([{ conversationId: 'c_im_1', itemKind: 'bot' }]);
    const moved = await service.assignConnect('c_im_1', 'ssc_im');
    expect(moved.connectItems[0]?.sectionId).toBe('ssc_im');
    expect(moved.collapsed.ssc_im).toBeUndefined();

    // 未先 sync 的会话也能直接移入分组（默认 human 标记）
    const fresh = await service.assignConnect('c_im_2', 'ssc_im');
    expect(fresh.connectItems.find((item) => item.conversationId === 'c_im_2')).toMatchObject({
      sectionId: 'ssc_im',
      itemKind: 'human',
    });

    const unassigned = await service.assignConnect('c_im_1', null);
    expect(
      unassigned.connectItems.find((item) => item.conversationId === 'c_im_1')?.sectionId,
    ).toBe(SIDEBAR_UNASSIGNED_ID);
    await expect(service.assignConnect('c_im_1', 'missing')).rejects.toThrow(/目标分组/);
  });

  it('删分组时映射行回落未指定（ON DELETE SET DEFAULT），行本身保留', async () => {
    await service.create({ id: 'ssc_im', name: '真人' });
    await service.syncConnectItems([
      { conversationId: 'c_im_1', itemKind: 'human', title: '张三' },
    ]);
    await service.assignConnect('c_im_1', 'ssc_im');
    const removed = await service.remove('ssc_im');
    expect(removed.connectItems).toEqual([
      {
        conversationId: 'c_im_1',
        sectionId: SIDEBAR_UNASSIGNED_ID,
        itemKind: 'human',
        title: '张三',
        lastPreview: null,
        unreadCount: 0,
        lastActiveAt: null,
      },
    ]);
    const row = db.prepare('select count(*) as n from connect_conversation_sidebar').get() as {
      n: number;
    };
    expect(row.n).toBe(1);
  });

  it('不动 conversation_sidebar 与 conversations 表', async () => {
    await service.syncConnectItems([{ conversationId: 'c_im_1', itemKind: 'human' }]);
    await service.assignConnect('c_im_1', null);
    const convRows = db.prepare('select count(*) as n from conversations').get() as { n: number };
    const sidebarRows = db.prepare('select count(*) as n from conversation_sidebar').get() as {
      n: number;
    };
    expect(convRows.n).toBe(0);
    expect(sidebarRows.n).toBe(0);
  });
});
