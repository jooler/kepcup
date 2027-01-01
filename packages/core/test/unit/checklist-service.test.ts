import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHECKLIST_NOTES_MAX_CHARS,
  CHECKLIST_TITLE_MAX_CHARS,
  checklistItemSchema,
} from '@kepcup/shared';
import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { createSqliteDatabase, type Database } from '../../src/data/index.js';
import { SettingsService } from '../../src/domain/settings.js';
import {
  ChecklistService,
  createChecklistWorkbenchLink,
  type ChecklistWorkbenchLinkPort,
} from '../../src/workbench/checklist-service.js';
import { ChecklistStore } from '../../src/workbench/checklist-store.js';

/**
 * 工作台待办清单（「待办」tab）：真实迁移后的 SQLite + ChecklistStore + ChecklistService。
 * 覆盖 CRUD / 校验 / 排序与筛选 / 归属主体 / checklist.changed 事件，以及「Bot 创建待办时
 * 若未开启『显示工作台』则自动开启」的联动（用户自建 / 更新 / 删除不触发）。
 */

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const dir = mkdtempSync(path.join(tmpdir(), 'checklist-service-'));
const openDbs: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) closeDatabase(db);
});
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

function openMain(): { raw: SqliteDatabase; db: Database } {
  const raw = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  openDbs.push(raw);
  runMigrations(raw, migrationsUrl('main'));
  return { raw, db: createSqliteDatabase(raw) };
}

interface Rig {
  raw: SqliteDatabase;
  db: Database;
  service: ChecklistService;
  clock: { now: () => number; advance: (ms: number) => void };
  events: Array<{ event: string; payload: unknown }>;
  link: { enabled: boolean; enabledCalls: number; checks: number };
}

function makeRig(): Rig {
  const { raw, db } = openMain();
  let now = 1_760_000_000_000;
  const clock = {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
  const events: Rig['events'] = [];
  const link = { enabled: false, enabledCalls: 0, checks: 0 };
  const workbenchLink: ChecklistWorkbenchLinkPort = {
    isWorkbenchEnabled: async () => {
      link.checks += 1;
      return link.enabled;
    },
    enableWorkbench: async () => {
      link.enabledCalls += 1;
      link.enabled = true;
    },
  };
  const service = new ChecklistService({
    store: new ChecklistStore(db, clock),
    logger,
    publish: (event, payload) => events.push({ event, payload }),
    workbenchLink,
  });
  return { raw, db, service, clock, events, link };
}

describe('checklist service', () => {
  it('creates a user item: trims title, defaults notes, not done, publishes checklist.changed', async () => {
    const rig = makeRig();
    const item = await rig.service.create({ title: '  交水费  ', source: 'user' });
    expect(checklistItemSchema.parse(item)).toEqual(item);
    expect(item.id.startsWith('chk_')).toBe(true);
    expect(item.title).toBe('交水费');
    expect(item.notes).toBe('');
    expect(item.done).toBe(false);
    expect(item.doneAt).toBeNull();
    expect(item.source).toBe('user');
    expect(item.botId).toBeNull();
    expect(item.createdAt).toBe(rig.clock.now());
    expect(item.updatedAt).toBe(rig.clock.now());
    expect(rig.events).toEqual([{ event: 'checklist.changed', payload: { itemId: item.id } }]);
    // 用户自建不触发「显示工作台」联动。
    expect(rig.link).toMatchObject({ enabled: false, checks: 0, enabledCalls: 0 });
  });

  it('validates title / notes bounds and required botId for bot-created items', async () => {
    const rig = makeRig();
    await expect(rig.service.create({ title: '   ' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      rig.service.create({ title: 'x'.repeat(CHECKLIST_TITLE_MAX_CHARS + 1) }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      rig.service.create({ title: 'ok', notes: 'n'.repeat(CHECKLIST_NOTES_MAX_CHARS + 1) }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(rig.service.create({ title: 'a\0b' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      rig.service.create({ title: 'bot item', source: 'bot', botId: null }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await rig.service.list()).toEqual([]);
  });

  it('update edits title / notes only and rejects an empty patch or unknown id', async () => {
    const rig = makeRig();
    const item = await rig.service.create({ title: '原标题', notes: '原说明' });
    rig.clock.advance(1000);
    const updated = await rig.service.update(item.id, { title: '新标题', notes: '新说明' });
    expect(updated.title).toBe('新标题');
    expect(updated.notes).toBe('新说明');
    expect(updated.updatedAt).toBe(item.createdAt + 1000);
    expect(updated.done).toBe(false);
    // 传空说明 = 清空。
    const cleared = await rig.service.update(item.id, { notes: '' });
    expect(cleared.notes).toBe('');
    await expect(rig.service.update(item.id, {})).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(rig.service.update('chk_missing', { title: 'x' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(rig.link).toMatchObject({ checks: 0, enabledCalls: 0 });
  });

  it('setDone sets / clears doneAt; same value is a no-op without an event', async () => {
    const rig = makeRig();
    const item = await rig.service.create({ title: '写周报' });
    rig.events.length = 0;
    rig.clock.advance(500);
    const done = await rig.service.setDone(item.id, true);
    expect(done.done).toBe(true);
    expect(done.doneAt).toBe(item.createdAt + 500);
    expect(rig.events).toHaveLength(1);
    // 重复勾选：幂等，不发事件、不改 doneAt。
    const again = await rig.service.setDone(item.id, true);
    expect(again).toEqual(done);
    expect(rig.events).toHaveLength(1);
    // 重新打开：清空 doneAt。
    rig.clock.advance(500);
    const reopened = await rig.service.setDone(item.id, false);
    expect(reopened.done).toBe(false);
    expect(reopened.doneAt).toBeNull();
    expect(rig.events).toHaveLength(2);
    await expect(rig.service.setDone('chk_missing', true)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(rig.link).toMatchObject({ checks: 0, enabledCalls: 0 });
  });

  it('delete removes the row for good and returns the deleted item', async () => {
    const rig = makeRig();
    const item = await rig.service.create({ title: '临时' });
    rig.events.length = 0;
    const removed = await rig.service.delete(item.id);
    expect(removed.id).toBe(item.id);
    expect(rig.events).toEqual([{ event: 'checklist.changed', payload: { itemId: item.id } }]);
    expect(await rig.service.list()).toEqual([]);
    await expect(rig.service.delete(item.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(rig.link).toMatchObject({ checks: 0, enabledCalls: 0 });
  });

  it('lists open items first, newest first; filters by status and keyword', async () => {
    const rig = makeRig();
    const a = await rig.service.create({ title: 'A 报税', notes: '三月前' });
    rig.clock.advance(10);
    const b = await rig.service.create({ title: 'B 交水费', notes: '含 100%_off' });
    rig.clock.advance(10);
    const c = await rig.service.create({ title: 'C 取快递' });
    await rig.service.setDone(a.id, true);
    await rig.service.setDone(c.id, true);

    expect((await rig.service.list()).map((x) => x.id)).toEqual([b.id, c.id, a.id]);
    expect((await rig.service.list({ status: 'open' })).map((x) => x.id)).toEqual([b.id]);
    expect((await rig.service.list({ status: 'done' })).map((x) => x.id)).toEqual([c.id, a.id]);
    // 关键词匹配标题或说明；LIKE 元字符按字面匹配。
    expect((await rig.service.list({ query: '报税' })).map((x) => x.id)).toEqual([a.id]);
    expect((await rig.service.list({ query: '三月' })).map((x) => x.id)).toEqual([a.id]);
    expect((await rig.service.list({ query: '100%_off' })).map((x) => x.id)).toEqual([b.id]);
    expect(await rig.service.list({ query: '%' })).toHaveLength(1);
  });

  it('scopes list / writes by ownerPrincipalId when provided (62.11 C13)', async () => {
    const rig = makeRig();
    const mine = await rig.service.create({ title: '我的', ownerPrincipalId: 'prf_a' });
    const theirs = await rig.service.create({ title: '别人的', ownerPrincipalId: 'prf_b' });
    expect((await rig.service.list({ ownerPrincipalId: 'prf_a' })).map((x) => x.id)).toEqual([
      mine.id,
    ]);
    expect((await rig.service.list({ ownerPrincipalId: 'prf_b' })).map((x) => x.id)).toEqual([
      theirs.id,
    ]);
    // 归属不符按不存在处理（不泄露存在性）。
    await expect(rig.service.update(theirs.id, { title: 'x' }, 'prf_a')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(rig.service.setDone(theirs.id, true, 'prf_a')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(rig.service.delete(theirs.id, 'prf_a')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // 无归属校验（null）照旧可用。
    expect((await rig.service.setDone(theirs.id, true, null)).done).toBe(true);
  });

  it('bot-created item auto-enables 显示工作台 only when it is off; other operations never do', async () => {
    const rig = makeRig();
    const botItem = await rig.service.create({
      title: '确认报销单',
      source: 'bot',
      botId: 'bot_x',
    });
    expect(botItem.source).toBe('bot');
    expect(botItem.botId).toBe('bot_x');
    expect(rig.link).toEqual({ enabled: true, checks: 1, enabledCalls: 1 });

    // 已开启时不再写设置，也不会重复调用 enableWorkbench。
    await rig.service.create({ title: '再留一条', source: 'bot', botId: 'bot_x' });
    expect(rig.link).toEqual({ enabled: true, checks: 2, enabledCalls: 1 });

    // 即使没开，更新 / 勾选 / 删除也不触发。
    rig.link.enabled = false;
    await rig.service.update(botItem.id, { notes: '补充' });
    await rig.service.setDone(botItem.id, true);
    await rig.service.create({ title: '用户自建', source: 'user' });
    expect(rig.link).toMatchObject({ enabled: false, enabledCalls: 1 });
    await rig.service.delete(botItem.id);
    expect(rig.link).toMatchObject({ enabled: false, enabledCalls: 1 });
  });

  it('keeps the item when the workbench link throws, and logs a warning', async () => {
    const { db } = openMain();
    const warnings: unknown[] = [];
    const service = new ChecklistService({
      store: new ChecklistStore(db, { now: () => 1 }),
      logger: {
        info() {},
        warn: (...args: unknown[]) => warnings.push(args),
        error() {},
        debug() {},
      } as never,
      workbenchLink: {
        isWorkbenchEnabled: async () => false,
        enableWorkbench: async () => {
          throw new Error('settings locked');
        },
      },
    });
    const item = await service.create({ title: '照常建好', source: 'bot', botId: 'bot_x' });
    expect(item.title).toBe('照常建好');
    expect(warnings.length).toBe(1);
  });
});

describe('createChecklistWorkbenchLink（设置目录条目 general.workbench）', () => {
  it('reads settings.workbenchEnabled and writes via the catalog item when off', async () => {
    const { raw, db } = openMain();
    const now = 1_760_000_000_000;
    const settings = new SettingsService(db, { now: () => now }, { warn() {} } as never);
    expect((await settings.get()).workbenchEnabled).toBe(false);
    const calls: unknown[] = [];
    const link = createChecklistWorkbenchLink({
      settings,
      applyItem: async (input) => {
        calls.push(input);
        // 模拟设置目录条目的写入效果（generic 适配器写 settings.workbenchEnabled）。
        await settings.update({ workbenchEnabled: input.values.enabled });
        return { status: 'applied' };
      },
    });
    expect(await link.isWorkbenchEnabled()).toBe(false);
    await link.enableWorkbench();
    expect(calls).toEqual([
      { itemId: 'general.workbench', values: { enabled: true }, expected: null },
    ]);
    expect((await settings.get()).workbenchEnabled).toBe(true);
    expect(await link.isWorkbenchEnabled()).toBe(true);
    expect(raw).toBeTruthy();
  });
});

describe('main 0105 checklist_items 迁移', () => {
  it('creates the table with its indexes and source CHECK', () => {
    const rig = makeRig();
    const cols = rig.raw.prepare('pragma table_info(checklist_items)').all() as Array<{
      name: string;
    }>;
    expect(cols.map((col) => col.name)).toEqual([
      'id',
      'title',
      'notes',
      'done',
      'done_at',
      'source',
      'bot_id',
      'created_at',
      'updated_at',
      'owner_principal_id',
    ]);
    const indexes = rig.raw
      .prepare(
        "select name from sqlite_master where type = 'index' and tbl_name = 'checklist_items' order by name",
      )
      .all() as Array<{ name: string }>;
    expect(
      indexes.map((row) => row.name).filter((name) => !name.startsWith('sqlite_autoindex')),
    ).toEqual(['checklist_items_order', 'checklist_items_owner']);
    const insert = rig.raw.prepare(
      'insert into checklist_items (id, title, notes, done, source, created_at, updated_at) values (?, ?, ?, 0, ?, 0, 0)',
    );
    insert.run('chk_ok', 'ok', '', 'bot');
    expect(() => insert.run('chk_bad', 'bad', '', 'butler')).toThrow(/CHECK/);
  });
});
