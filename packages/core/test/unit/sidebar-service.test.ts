import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { SIDEBAR_UNASSIGNED_ID, type SidebarLayout } from '@kepcup/shared';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import type { Clock } from '../../src/infra/clock.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { SidebarService } from '../../src/domain/sidebar.js';

/**
 * main 0065：左栏对话分组（sidebar_sections / conversation_sidebar）。
 * 内置「未指定」是真实行（参与顺序与折叠，但不能改名 / 删除）；会话归属与置顶
 * 是稀疏偏好行，删分组回落「未指定」、删会话级联清掉。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'sidebar-service-'));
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
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  now = 1_000;
  service = new SidebarService(createSqliteDatabase(db), clock);
  for (const id of ['conv_1', 'conv_2', 'conv_3']) {
    db.prepare("insert into conversations (id, type, created_at) values (?, 'direct', ?)").run(
      id,
      now,
    );
  }
});

function sectionIds(layout: SidebarLayout): string[] {
  return layout.order;
}

describe('SidebarService', () => {
  it('缺省只有内置「未指定」', async () => {
    const layout = await service.layout();
    expect(layout.sections).toEqual([]);
    expect(layout.order).toEqual([SIDEBAR_UNASSIGNED_ID]);
    expect(layout.assignments).toEqual({});
    expect(layout.collapsed).toEqual({});
    expect(layout.pinned).toEqual({});
    expect(layout.leaders).toEqual({});
    expect(layout.connectItems).toEqual([]);
  });

  it('新建分组排到最前，并可在同一次调用里归类', async () => {
    const first = await service.create({
      id: 'ssc_work',
      name: '  工作  ',
      conversationId: 'conv_1',
    });
    expect(first.sectionId).toBe('ssc_work');
    expect(first.layout.sections).toEqual([{ id: 'ssc_work', name: '工作' }]);
    expect(first.layout.order).toEqual(['ssc_work', SIDEBAR_UNASSIGNED_ID]);
    expect(first.layout.assignments).toEqual({ conv_1: 'ssc_work' });

    const second = await service.create({ id: 'ssc_life', name: '生活' });
    expect(second.layout.order).toEqual(['ssc_life', 'ssc_work', SIDEBAR_UNASSIGNED_ID]);
    // 未指定仍留在顺序里
    expect(sectionIds(second.layout)).toContain(SIDEBAR_UNASSIGNED_ID);
  });

  it('重命名去空白；「未指定」不能改名或删除；未知 id 报 NOT_FOUND', async () => {
    await service.create({ id: 'ssc_work', name: '工作' });
    expect((await service.rename('ssc_work', ' 项目 ')).sections).toEqual([
      { id: 'ssc_work', name: '项目' },
    ]);
    await expect(service.rename(SIDEBAR_UNASSIGNED_ID, 'x')).rejects.toThrow(/未指定/);
    await expect(service.remove(SIDEBAR_UNASSIGNED_ID)).rejects.toThrow(/未指定/);
    await expect(service.rename('missing', 'x')).rejects.toThrow(/不存在/);
  });

  it('删分组后组内会话回到「未指定」；删掉最后一个分组时清掉未指定的折叠', async () => {
    await service.create({ id: 'ssc_work', name: '工作', conversationId: 'conv_1' });
    await service.setCollapsed(SIDEBAR_UNASSIGNED_ID, true);
    const layout = await service.remove('ssc_work');
    expect(layout.sections).toEqual([]);
    expect(layout.assignments).toEqual({});
    expect(layout.order).toEqual([SIDEBAR_UNASSIGNED_ID]);
    expect(layout.collapsed).toEqual({});
  });

  it('排序包含「未指定」，落回原位不写库', async () => {
    await service.create({ id: 'ssc_a', name: '甲' });
    await service.create({ id: 'ssc_b', name: '乙' });
    expect((await service.layout()).order).toEqual(['ssc_b', 'ssc_a', SIDEBAR_UNASSIGNED_ID]);

    expect((await service.move(SIDEBAR_UNASSIGNED_ID, 'ssc_b')).order).toEqual([
      SIDEBAR_UNASSIGNED_ID,
      'ssc_b',
      'ssc_a',
    ]);
    expect((await service.move('ssc_a', null)).order).toEqual([
      SIDEBAR_UNASSIGNED_ID,
      'ssc_b',
      'ssc_a',
    ]);
    // 已经在其后：不动
    expect((await service.move(SIDEBAR_UNASSIGNED_ID, 'ssc_b')).order).toEqual([
      SIDEBAR_UNASSIGNED_ID,
      'ssc_b',
      'ssc_a',
    ]);
    await expect(service.move('ssc_a', 'missing')).rejects.toThrow(/目标分组/);
    await expect(service.move('missing', null)).rejects.toThrow(/不存在/);
  });

  it('折叠可持久化（按条折叠的隐藏集合）；移进折叠的分组会自动展开', async () => {
    await service.create({ id: 'ssc_a', name: '甲' });
    await service.setCollapsed('ssc_a', true, ['conv_1', 'conv_2']);
    await service.setCollapsed(SIDEBAR_UNASSIGNED_ID, true, ['conv_3']);
    const folded = await service.layout();
    expect(folded.collapsed).toEqual({
      ssc_a: true,
      [SIDEBAR_UNASSIGNED_ID]: true,
    });
    expect(folded.hiddenEntries).toEqual({
      ssc_a: ['conv_1', 'conv_2'],
      [SIDEBAR_UNASSIGNED_ID]: ['conv_3'],
    });

    // 移进折叠着的分组：目标自动展开（折叠标记与隐藏集合一起清掉）
    const assigned = await service.assign('conv_1', 'ssc_a');
    expect(assigned.collapsed).toEqual({ [SIDEBAR_UNASSIGNED_ID]: true });
    expect(assigned.hiddenEntries).toEqual({ [SIDEBAR_UNASSIGNED_ID]: ['conv_3'] });
    expect(assigned.assignments).toEqual({ conv_1: 'ssc_a' });

    // 用户移回未指定会展开它；后台清理（unassign）不展开。
    expect((await service.assign('conv_1', null)).collapsed).toEqual({});
    expect((await service.assign('conv_1', null)).hiddenEntries).toEqual({});
    await service.setCollapsed(SIDEBAR_UNASSIGNED_ID, true, ['conv_1']);
    const cleaned = await service.unassign('conv_1');
    expect(cleaned.assignments).toEqual({});
    expect(cleaned.collapsed).toEqual({ [SIDEBAR_UNASSIGNED_ID]: true });
    expect(cleaned.hiddenEntries).toEqual({ [SIDEBAR_UNASSIGNED_ID]: ['conv_1'] });

    expect((await service.setCollapsed(SIDEBAR_UNASSIGNED_ID, false)).collapsed).toEqual({});
    expect((await service.layout()).hiddenEntries).toEqual({});
    await expect(service.setCollapsed('missing', true, ['conv_1'])).rejects.toThrow(/不存在/);
  });

  it('折叠传入空 / 全无效的隐藏集合 → 视为展开（不落折叠标记）；写入时去空去重限长', async () => {
    await service.create({ id: 'ssc_a', name: '甲' });
    const empty = await service.setCollapsed('ssc_a', true, []);
    expect(empty.collapsed).toEqual({});
    expect(empty.hiddenEntries).toEqual({});
    const invalid = await service.setCollapsed('ssc_a', true, ['  ', '', 'conv_1']);
    expect(invalid.hiddenEntries).toEqual({ ssc_a: ['conv_1'] });
    const deduped = await service.setCollapsed('ssc_a', true, ['conv_1', 'conv_1', ' conv_2 ']);
    expect(deduped.hiddenEntries).toEqual({ ssc_a: ['conv_1', 'conv_2'] });
    // 展开清掉隐藏集合
    const unfolded = await service.setCollapsed('ssc_a', false, ['conv_1']);
    expect(unfolded.collapsed).toEqual({});
    expect(unfolded.hiddenEntries).toEqual({});
    // 旧版只有 collapsed=1、没有隐藏集合的行（旧整组折叠）按展开读
    await db
      .prepare(
        "update sidebar_sections set collapsed = 1, hidden_entries = null where id = 'ssc_a'",
      )
      .run();
    const legacy = await service.layout();
    expect(legacy.collapsed).toEqual({});
    expect(legacy.hiddenEntries).toEqual({});
    // 坏 JSON 也当空
    await db
      .prepare(
        "update sidebar_sections set collapsed = 1, hidden_entries = 'not-json' where id = 'ssc_a'",
      )
      .run();
    expect((await service.layout()).collapsed).toEqual({});
  });

  it('分配 Connect 会话进折叠的分组也会展开它', async () => {
    await service.create({ id: 'ssc_im', name: '真人' });
    await service.syncConnectItems([
      {
        conversationId: 'im_1',
        itemKind: 'human',
        title: '甲',
        lastPreview: null,
        unreadCount: 0,
        lastActiveAt: null,
      },
    ]);
    await service.setCollapsed('ssc_im', true, ['im_2']);
    const moved = await service.assignConnect('im_1', 'ssc_im');
    expect(moved.collapsed).toEqual({});
    expect(moved.hiddenEntries).toEqual({});
  });

  it('会话移出源分组时从源分组隐藏集合移除（本地 / Connect / 未指定）', async () => {
    await service.create({ id: 'ssc_a', name: '甲' });
    await service.create({ id: 'ssc_b', name: '乙' });
    await service.assign('conv_1', 'ssc_a');
    await service.assign('conv_2', 'ssc_a');
    await service.setCollapsed('ssc_a', true, ['conv_1', 'conv_2']);
    // 移走 conv_2：源分组隐藏集合只留 conv_1
    const movedOne = await service.assign('conv_2', 'ssc_b');
    expect(movedOne.hiddenEntries).toEqual({ ssc_a: ['conv_1'] });
    expect(movedOne.collapsed).toEqual({ ssc_a: true });
    // 再移走 conv_1：源分组隐藏集合清空，折叠一并结束
    const movedAll = await service.assign('conv_1', 'ssc_b');
    expect(movedAll.hiddenEntries).toEqual({});
    expect(movedAll.collapsed).toEqual({});
    // 后台清理 unassign 同样从源分组隐藏集合移除
    await service.assign('conv_1', 'ssc_a');
    await service.setCollapsed('ssc_a', true, ['conv_1']);
    const cleaned = await service.unassign('conv_1');
    expect(cleaned.hiddenEntries).toEqual({});
    expect(cleaned.collapsed).toEqual({});
    // 从「未指定」移进命名分组：清掉未指定的隐藏集合（目标展开）
    await service.setCollapsed(SIDEBAR_UNASSIGNED_ID, true, ['conv_3']);
    const fromUnassigned = await service.assign('conv_3', 'ssc_b');
    expect(fromUnassigned.hiddenEntries).toEqual({});
    expect(fromUnassigned.collapsed).toEqual({});
  });

  it('Connect 会话移出源分组时从源分组隐藏集合移除', async () => {
    await service.create({ id: 'ssc_im', name: '真人' });
    await service.create({ id: 'ssc_im2', name: '朋友' });
    await service.syncConnectItems([
      {
        conversationId: 'im_1',
        itemKind: 'human',
        title: '甲',
        lastPreview: null,
        unreadCount: 0,
        lastActiveAt: null,
      },
      {
        conversationId: 'im_2',
        itemKind: 'human',
        title: '乙',
        lastPreview: null,
        unreadCount: 0,
        lastActiveAt: null,
      },
    ]);
    await service.assignConnect('im_1', 'ssc_im');
    await service.assignConnect('im_2', 'ssc_im');
    await service.setCollapsed('ssc_im', true, ['im_1', 'im_2']);
    const moved = await service.assignConnect('im_2', 'ssc_im2');
    expect(moved.hiddenEntries).toEqual({ ssc_im: ['im_1'] });
    expect(moved.collapsed).toEqual({ ssc_im: true });
    const cleared = await service.assignConnect('im_1', null);
    expect(cleared.hiddenEntries).toEqual({});
    expect(cleared.collapsed).toEqual({});
  });

  it('归属与置顶是稀疏行：移回未指定且未置顶时删行', async () => {
    await service.create({ id: 'ssc_a', name: '甲' });
    await service.assign('conv_1', 'ssc_a');
    await service.setPinned('conv_1', true);
    let layout = await service.layout();
    expect(layout.assignments).toEqual({ conv_1: 'ssc_a' });
    expect(layout.pinned).toEqual({ conv_1: true });

    await service.assign('conv_1', null);
    layout = await service.layout();
    expect(layout.assignments).toEqual({});
    expect(layout.pinned).toEqual({ conv_1: true });

    await service.setPinned('conv_1', false);
    expect(db.prepare('select count(*) as n from conversation_sidebar').get()).toEqual({ n: 0 });
  });

  it('未知会话或分组写入报错', async () => {
    await expect(service.assign('conv_missing', null)).rejects.toThrow(/会话不存在/);
    await expect(service.setPinned('conv_missing', true)).rejects.toThrow(/会话不存在/);
    await expect(service.assign('conv_1', 'missing')).rejects.toThrow(/目标分组/);
    await expect(service.create({ name: 'x', conversationId: 'conv_missing' })).rejects.toThrow(
      /会话不存在/,
    );
  });

  it('物理删除会话时偏好行级联清掉', async () => {
    await service.create({ id: 'ssc_a', name: '甲', conversationId: 'conv_1' });
    db.prepare('delete from conversations where id = ?').run('conv_1');
    expect((await service.layout()).assignments).toEqual({});
    expect(db.prepare('select count(*) as n from conversation_sidebar').get()).toEqual({ n: 0 });
  });

  it('旧 localStorage 数据只在库为空时导入一次，坏条目丢弃', async () => {
    const imported = await service.importLayout({
      sections: [
        { id: 'sec_old', name: '旧分组' },
        { id: SIDEBAR_UNASSIGNED_ID, name: '冒名' },
        { id: 'sec_old', name: '重复' },
        { id: 'sec_empty', name: '' },
      ],
      order: ['sec_old', SIDEBAR_UNASSIGNED_ID, 'sec_ghost'],
      assignments: { conv_1: 'sec_old', conv_2: 'sec_ghost', conv_missing: 'sec_old' },
      collapsed: { sec_old: true, sec_ghost: true, [SIDEBAR_UNASSIGNED_ID]: true },
      hiddenEntries: { sec_old: ['conv_1'], sec_ghost: ['conv_1'] },
      pinned: { conv_2: true, conv_missing: true },
      leaders: {},
      connectItems: [],
    });

    expect(imported.imported).toBe(true);
    expect(imported.layout.sections).toEqual([{ id: 'sec_old', name: '旧分组' }]);
    expect(imported.layout.order).toEqual(['sec_old', SIDEBAR_UNASSIGNED_ID]);
    // 指向已删除分组的归属被丢掉；不存在的会话不落行
    expect(imported.layout.assignments).toEqual({ conv_1: 'sec_old' });
    // 只有带隐藏集合的折叠才导入；旧版整组折叠（只有 collapsed、无 hiddenEntries）按展开
    expect(imported.layout.collapsed).toEqual({ sec_old: true });
    expect(imported.layout.hiddenEntries).toEqual({ sec_old: ['conv_1'] });
    expect(imported.layout.pinned).toEqual({ conv_2: true });

    // 第二次导入不再生效（库里已有分组状态）
    const again = await service.importLayout({
      sections: [{ id: 'sec_other', name: '不应导入' }],
      order: ['sec_other', SIDEBAR_UNASSIGNED_ID],
      assignments: {},
      collapsed: {},
      hiddenEntries: {},
      pinned: {},
      leaders: {},
      connectItems: [],
    });
    expect(again.imported).toBe(false);
    expect(again.layout.sections).toEqual([{ id: 'sec_old', name: '旧分组' }]);
  });

  it('旧 localStorage 导入：折叠事实来源统一为 hiddenEntries（collapsed 不单独生效）', async () => {
    const imported = await service.importLayout({
      sections: [{ id: 'sec_old', name: '旧分组' }],
      order: ['sec_old', SIDEBAR_UNASSIGNED_ID],
      assignments: {},
      collapsed: {},
      hiddenEntries: { sec_old: ['conv_1'], [SIDEBAR_UNASSIGNED_ID]: ['conv_2'] },
      pinned: {},
      leaders: {},
      connectItems: [],
    });
    expect(imported.imported).toBe(true);
    expect(imported.layout.collapsed).toEqual({
      sec_old: true,
      [SIDEBAR_UNASSIGNED_ID]: true,
    });
    expect(imported.layout.hiddenEntries).toEqual({
      sec_old: ['conv_1'],
      [SIDEBAR_UNASSIGNED_ID]: ['conv_2'],
    });
  });

  it('长度上限按 code point 截断（导入 / 建组共用 cleanName）', async () => {
    const long = '😀'.repeat(60);
    const created = await service.create({ id: 'ssc_long', name: long });
    expect([...(created.layout.sections[0]?.name ?? '')].length).toBe(40);
  });
});
