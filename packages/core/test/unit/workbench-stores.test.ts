import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { memoSchema, todoRunSchema, todoSchema, WORKBENCH_POSITION_STEP } from '@kepcup/shared';

import type { Clock } from '../../src/infra/clock.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { SchedulesStore } from '../../src/schedule/store.js';
import { migrationsUrl } from '../../src/start.js';
import { MemoStore } from '../../src/workbench/memo-store.js';
import { TodoStore } from '../../src/workbench/todo-store.js';
import { insertProjectConversation } from '../support/projects.js';

/** D90 workbench stores (todos / todo_runs / memos) and the schedules store changes. */

const dir = mkdtempSync(path.join(tmpdir(), 'workbench-stores-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let now = 1_000;
const clock: Clock = { now: () => now };

function openMainDb(): SqliteDatabase {
  const db = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  return db;
}

describe('TodoStore', () => {
  let db: SqliteDatabase;
  let store: TodoStore;
  beforeEach(() => {
    now = 1_000;
    db = openMainDb();
    store = new TodoStore(createSqliteDatabase(db), clock);
  });

  it('inserts a draft with defaults and maps the row to the shared Todo shape', async () => {
    const todo = await store.insert({ title: '整理竞品报告', source: 'user' });
    expect(todo.id.startsWith('todo_')).toBe(true);
    expect(todo).toEqual({
      id: todo.id,
      title: '整理竞品报告',
      notes: '',
      assignee: null,
      status: 'draft',
      source: 'user',
      memoId: null,
      blockedReason: null,
      pendingWhen: null,
      createdAt: 1_000,
      updatedAt: 1_000,
      closedAt: null,
      // 空道里的第一张卡从步长起步；后续插入取道内最小 position 之前（道顶）。
      position: WORKBENCH_POSITION_STEP,
    });
    expect(todoSchema.parse(todo)).toEqual(todo);
  });

  it('encodes bot / project / none assignees and reads them back', async () => {
    db.prepare(
      "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_2', 'B', '{}', 'active', 0, 0)",
    ).run();
    insertProjectConversation(db, { id: 'conv_g', leadBotId: 'bot_2' });
    const bot = await store.insert({
      title: 'a',
      source: 'user',
      assignee: { kind: 'bot', botId: 'bot_1' },
    });
    expect(bot.assignee).toEqual({ kind: 'bot', botId: 'bot_1' });
    const row = db
      .prepare('select assignee_bot_id, assignee_project_id from todos where id = ?')
      .get(bot.id);
    expect(row).toEqual({ assignee_bot_id: 'bot_1', assignee_project_id: null });

    const lead = await store.insert({
      title: 'b',
      source: 'butler',
      assignee: { kind: 'project', projectId: 'conv_g', leadBotId: 'bot_2' },
    });
    expect(lead.assignee).toEqual({ kind: 'project', projectId: 'conv_g', leadBotId: 'bot_2' });
    const noLead = await store.insert({
      title: 'c',
      source: 'user',
      assignee: { kind: 'project', projectId: 'conv_g', leadBotId: null },
    });
    expect(noLead.assignee).toEqual({ kind: 'project', projectId: 'conv_g', leadBotId: null });

    // Clearing the assignee clears both columns.
    const cleared = await store.update(lead.id, { assignee: null });
    expect(cleared?.assignee).toBeNull();
    expect(
      db
        .prepare('select assignee_bot_id, assignee_project_id from todos where id = ?')
        .get(lead.id),
    ).toEqual({ assignee_bot_id: null, assignee_project_id: null });
  });

  it('keeps the project assignee when the project conversation is deleted (no FK: TodoService / reconcile own that)', async () => {
    db.prepare(
      "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_2', 'B', '{}', 'active', 0, 0)",
    ).run();
    insertProjectConversation(db, { id: 'conv_g', leadBotId: 'bot_2' });
    const todo = await store.insert({
      title: 'a',
      source: 'user',
      assignee: { kind: 'project', projectId: 'conv_g', leadBotId: null },
    });
    const lead = await store.insert({
      title: 'b',
      source: 'user',
      assignee: { kind: 'project', projectId: 'conv_g', leadBotId: 'bot_2' },
    });
    db.prepare("delete from conversations where id = 'conv_g'").run();
    // Never silently degraded to a bot assignee ("project + lead" read as the lead bot).
    expect((await store.get(todo.id))?.assignee).toEqual({
      kind: 'project',
      projectId: 'conv_g',
      leadBotId: null,
    });
    expect((await store.get(lead.id))?.assignee).toEqual({
      kind: 'project',
      projectId: 'conv_g',
      leadBotId: 'bot_2',
    });
  });

  it('derives closed_at from the status: stamped entering done / cancelled, kept while closed, cleared on reopen', async () => {
    const todo = await store.insert({ title: 'a', source: 'user' });
    now = 2_000;
    expect((await store.update(todo.id, { status: 'done' }))?.closedAt).toBe(2_000);
    now = 3_000;
    // Editing a closed todo does not move the closing time.
    expect((await store.update(todo.id, { title: 'b' }))?.closedAt).toBe(2_000);
    expect((await store.update(todo.id, { status: 'cancelled' }))?.closedAt).toBe(2_000);
    expect((await store.update(todo.id, { status: 'draft' }))?.closedAt).toBeNull();
    now = 4_000;
    expect((await store.update(todo.id, { status: 'cancelled' }))?.closedAt).toBe(4_000);
  });

  it('reassignBot moves only open todos', async () => {
    const open = await store.insert({
      title: 'a',
      source: 'user',
      assignee: { kind: 'bot', botId: 'bot_1' },
    });
    const done = await store.insert({
      title: 'b',
      source: 'user',
      assignee: { kind: 'bot', botId: 'bot_1' },
      status: 'done',
    });
    expect(await store.reassignBot('bot_1', 'bot_2')).toBe(1);
    expect((await store.get(open.id))?.assignee).toEqual({ kind: 'bot', botId: 'bot_2' });
    expect((await store.get(done.id))?.assignee).toEqual({ kind: 'bot', botId: 'bot_1' });
  });

  it('updates fields, bumps updated_at and records closure', async () => {
    const todo = await store.insert({ title: 'a', notes: 'n', source: 'user', memoId: 'memo_1' });
    now = 2_000;
    const scheduled = await store.update(todo.id, { status: 'scheduled', title: 'b' });
    expect(scheduled).toMatchObject({
      title: 'b',
      notes: 'n',
      status: 'scheduled',
      memoId: 'memo_1',
      updatedAt: 2_000,
      createdAt: 1_000,
    });
    now = 3_000;
    const blocked = await store.update(todo.id, {
      status: 'draft',
      blockedReason: '项目里无人回应',
    });
    expect(blocked?.blockedReason).toBe('项目里无人回应');
    const done = await store.update(todo.id, {
      status: 'done',
      blockedReason: null,
      closedAt: 3_000,
    });
    expect(done).toMatchObject({ status: 'done', blockedReason: null, closedAt: 3_000 });
    const reopened = await store.update(todo.id, { status: 'draft', closedAt: null });
    expect(reopened?.closedAt).toBeNull();
    expect(await store.update('todo_missing', { title: 'x' })).toBeNull();
    // Inserting straight into a closed status stamps closed_at.
    expect((await store.insert({ title: 'x', source: 'user', status: 'cancelled' })).closedAt).toBe(
      3_000,
    );
  });

  it('lists by status / query / closed window, newest update first', async () => {
    const a = await store.insert({ title: '写周报', source: 'user' });
    now = 2_000;
    const b = await store.insert({ title: '调研竞品', notes: '关于 100% 的增长', source: 'user' });
    now = 3_000;
    const c = await store.insert({ title: '旧事项', source: 'user' });
    await store.update(c.id, { status: 'done', closedAt: 3_000 });
    now = 4_000;
    await store.update(a.id, { status: 'in_progress' });

    expect((await store.list()).map((t) => t.id)).toEqual([a.id, c.id, b.id]);
    expect((await store.list({ statuses: ['draft'] })).map((t) => t.id)).toEqual([b.id]);
    expect(await store.list({ statuses: [] })).toEqual([]);
    expect((await store.list({ query: '竞品' })).map((t) => t.id)).toEqual([b.id]);
    // LIKE wildcards in the query are literal.
    expect((await store.list({ query: '100%' })).map((t) => t.id)).toEqual([b.id]);
    expect((await store.list({ query: '%' })).map((t) => t.id)).toEqual([b.id]);
    expect(await store.list({ query: '_' })).toEqual([]);
    // Closed todos older than the window are hidden; open ones always show.
    expect((await store.list({ closedAfter: 4_000 })).map((t) => t.id)).toEqual([a.id, b.id]);
    expect((await store.list({ closedAfter: 3_000 })).map((t) => t.id)).toEqual([a.id, c.id, b.id]);
  });

  it('queries by assignee and reassigns a bot (D88 handover)', async () => {
    db.prepare(
      "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_2', 'B', '{}', 'active', 0, 0)",
    ).run();
    insertProjectConversation(db, { id: 'conv_g', leadBotId: 'bot_2' });
    const direct = await store.insert({
      title: 'a',
      source: 'user',
      assignee: { kind: 'bot', botId: 'bot_1' },
    });
    const lead = await store.insert({
      title: 'b',
      source: 'user',
      assignee: { kind: 'project', projectId: 'conv_g', leadBotId: 'bot_1' },
    });
    await store.insert({ title: 'c', source: 'user', assignee: { kind: 'bot', botId: 'bot_9' } });
    expect((await store.listByAssigneeBot('bot_1')).map((t) => t.id).sort()).toEqual(
      [direct.id, lead.id].sort(),
    );
    expect((await store.listByAssigneeProject('conv_g')).map((t) => t.id)).toEqual([lead.id]);
    expect(await store.reassignBot('bot_1', 'bot_2')).toBe(2);
    expect((await store.get(direct.id))?.assignee).toEqual({ kind: 'bot', botId: 'bot_2' });
    expect((await store.get(lead.id))?.assignee).toEqual({
      kind: 'project',
      projectId: 'conv_g',
      leadBotId: 'bot_2',
    });
    expect(await store.listByAssigneeBot('bot_1')).toEqual([]);
  });

  it('deletes a todo and cascades its runs', async () => {
    const todo = await store.insert({ title: 'a', source: 'user' });
    const run = await store.insertRun({ todoId: todo.id, conversationId: 'conv_1' });
    expect(await store.delete(todo.id)).toBe(true);
    expect(await store.delete(todo.id)).toBe(false);
    expect(await store.getRun(run.id)).toBeNull();
  });

  describe('runs', () => {
    it('inserts, updates and orders runs', async () => {
      const todo = await store.insert({ title: 'a', source: 'user' });
      const first = await store.insertRun({
        todoId: todo.id,
        conversationId: 'conv_1',
        messageId: 'msg_1',
      });
      expect(first.id.startsWith('tdr_')).toBe(true);
      expect(first).toEqual({
        id: first.id,
        todoId: todo.id,
        conversationId: 'conv_1',
        messageId: 'msg_1',
        status: 'dispatched',
        resultMessageId: null,
        dispatchedAt: 1_000,
        settledAt: null,
      });
      expect(todoRunSchema.parse(first)).toEqual(first);

      now = 2_000;
      const second = await store.insertRun({ todoId: todo.id, conversationId: 'conv_1' });
      expect(second.messageId).toBeNull();
      expect((await store.listRuns(todo.id)).map((r) => r.id)).toEqual([second.id, first.id]);
      expect((await store.lastRun(todo.id))?.id).toBe(second.id);
      expect(await store.lastRun('todo_none')).toBeNull();

      const attached = await store.updateRun(second.id, { messageId: 'msg_2' });
      expect(attached?.messageId).toBe('msg_2');
      const settled = await store.updateRun(second.id, {
        status: 'delivered',
        resultMessageId: 'msg_9',
        settledAt: 2_500,
      });
      expect(settled).toMatchObject({
        status: 'delivered',
        resultMessageId: 'msg_9',
        settledAt: 2_500,
        messageId: 'msg_2',
      });
      expect(await store.updateRun('tdr_missing', { status: 'failed' })).toBeNull();
    });

    it('derives settled_at from the status when not given', async () => {
      const todo = await store.insert({ title: 'a', source: 'user' });
      now = 5_000;
      const run = await store.insertRun({ todoId: todo.id, conversationId: 'conv_1' });
      expect(run.settledAt).toBeNull();
      now = 5_500;
      expect((await store.updateRun(run.id, { messageId: 'msg_1' }))?.settledAt).toBeNull();
      now = 6_000;
      expect((await store.updateRun(run.id, { status: 'failed' }))?.settledAt).toBe(6_000);
      now = 7_000;
      // A later result keeps the first settlement time; going back clears it.
      expect(
        (await store.updateRun(run.id, { status: 'delivered', resultMessageId: 'm' }))?.settledAt,
      ).toBe(6_000);
      expect((await store.updateRun(run.id, { status: 'dispatched' }))?.settledAt).toBeNull();
    });

    it('lists unsettled runs of one conversation in dispatch order', async () => {
      const todo = await store.insert({ title: 'a', source: 'user' });
      const open1 = await store.insertRun({ todoId: todo.id, conversationId: 'conv_1' });
      now = 1_500;
      const settled = await store.insertRun({ todoId: todo.id, conversationId: 'conv_1' });
      await store.updateRun(settled.id, { status: 'delivered', settledAt: 1_600 });
      now = 2_000;
      const open2 = await store.insertRun({ todoId: todo.id, conversationId: 'conv_1' });
      await store.insertRun({ todoId: todo.id, conversationId: 'conv_other' });
      expect((await store.listOpenRunsForConversation('conv_1')).map((r) => r.id)).toEqual([
        open1.id,
        open2.id,
      ]);
    });

    it('keeps runs readable after the dispatch conversation is gone (no FK)', async () => {
      const todo = await store.insert({ title: 'a', source: 'user' });
      const run = await store.insertRun({ todoId: todo.id, conversationId: 'conv_deleted' });
      expect((await store.getRun(run.id))?.conversationId).toBe('conv_deleted');
    });

    it('lanes: 新事项插到道顶（position 升序），listLaneOpen 排除已结束与看板卡', async () => {
      db.prepare(
        "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_2', 'B', '{}', 'active', 0, 0)",
      ).run();
      const a = await store.insert({
        title: 'a',
        source: 'user',
        assignee: { kind: 'bot', botId: 'bot_2' },
      });
      const b = await store.insert({
        title: 'b',
        source: 'user',
        assignee: { kind: 'bot', botId: 'bot_2' },
      });
      expect(b.position).toBeLessThan(a.position);
      // 未指派 / 项目组道互不干扰。
      const unassigned = await store.insert({ title: 'u', source: 'user' });
      expect((await store.listLaneOpen({ kind: 'bot', botId: 'bot_2' })).map((t) => t.id)).toEqual([
        b.id,
        a.id,
      ]);
      expect((await store.listLaneOpen(null)).map((t) => t.id)).toEqual([unassigned.id]);

      await store.update(a.id, { status: 'done', closedAt: 1 });
      expect((await store.listLaneOpen({ kind: 'bot', botId: 'bot_2' })).map((t) => t.id)).toEqual([
        b.id,
      ]);

      // 看板卡不在工作台道里。
      insertProjectConversation(db, { id: 'conv_b', leadBotId: 'bot_2' });
      db.prepare(
        "insert into board_columns (id, project_id, title, position, created_at) values ('col_x', 'conv_b', '待办', 1024, 0)",
      ).run();
      db.prepare(
        "insert into todos (id, title, notes, assignee_bot_id, status, source, created_at, updated_at, position) values ('todo_board', 'card', '', 'bot_2', 'draft', 'user', 0, 0, 1)",
      ).run();
      db.prepare(
        "insert into board_cards (todo_id, project_id, column_id, position, created_at) values ('todo_board', 'conv_b', 'col_x', 1, 0)",
      ).run();
      expect((await store.listLaneOpen({ kind: 'bot', botId: 'bot_2' })).map((t) => t.id)).toEqual([
        b.id,
      ]);

      await store.updatePositions([
        { id: b.id, position: 50 },
        { id: unassigned.id, position: 60 },
      ]);
      expect((await store.get(b.id))?.position).toBe(50);
    });
  });
});

describe('MemoStore', () => {
  let db: SqliteDatabase;
  let store: MemoStore;
  beforeEach(() => {
    now = 1_000;
    db = openMainDb();
    store = new MemoStore(createSqliteDatabase(db), clock);
  });

  it('inserts and maps the row to the shared Memo shape', async () => {
    const memo = await store.insert({ body: '下周和 A 公司谈价', source: 'user' });
    expect(memo.id.startsWith('memo_')).toBe(true);
    expect(memo).toEqual({
      id: memo.id,
      body: '下周和 A 公司谈价',
      pinned: false,
      source: 'user',
      createdAt: 1_000,
      updatedAt: 1_000,
      sortAt: 1_000,
      deletedAt: null,
      groupId: null,
      position: WORKBENCH_POSITION_STEP,
    });
    expect(memoSchema.parse(memo)).toEqual(memo);
    expect(await store.insert({ body: 'x', source: 'butler', pinned: true })).toMatchObject({
      pinned: true,
      source: 'butler',
      // 新备忘插到未分组顶（比现有最小 position 更小）。
      position: 0,
    });
    expect(await store.get('memo_missing')).toBeNull();
  });

  it('insert with groupId lands on top of that group; without it stays 未分组 (tab 新建落当前分组)', async () => {
    const g = await store.insertGroup('工作');
    const a = await store.insert({ body: '未分组', source: 'user' });
    const b = await store.insert({ body: '进工作', source: 'user', groupId: g.id });
    expect(b.groupId).toBe(g.id);
    // 插到所属组顶（该组只有自己 → 组内 position 与插到空未分组同款起步）。
    expect(b.position).toBe(WORKBENCH_POSITION_STEP);
    expect((await store.listInGroup(g.id)).map((m) => m.id)).toEqual([b.id]);
    expect((await store.listInGroup(null)).map((m) => m.id)).toEqual([a.id]);
    now = 2_000;
    const c = await store.insert({ body: '再进工作', source: 'user', groupId: g.id });
    // 组内插顶：比组内最小 position 更小，不影响未分组的 a。
    expect(c.position).toBeLessThan(b.position);
    expect((await store.listInGroup(g.id)).map((m) => m.id)).toEqual([c.id, b.id]);
    expect((await store.listInGroup(null)).map((m) => m.id)).toEqual([a.id]);
  });

  it('lists live memos pinned first then by manual position; editing the body keeps the place', async () => {
    const a = await store.insert({ body: 'alpha', source: 'user' });
    now = 2_000;
    const b = await store.insert({ body: 'beta 50%', source: 'user' });
    now = 3_000;
    const c = await store.insert({ body: 'gamma', source: 'user', pinned: true });
    expect((await store.list()).map((m) => m.id)).toEqual([c.id, b.id, a.id]);
    // 改正文：更新时间前移，但 position 不动 → 卡片不换位。
    now = 4_000;
    await store.update(a.id, { body: 'alpha edited' });
    expect((await store.list()).map((m) => m.id)).toEqual([c.id, b.id, a.id]);
    // 置顶：拖拽顺序不变，靠 `pinned desc` 浮到置顶组（position 仍是 b < ... 顺序）。
    await store.update(b.id, { pinned: true });
    expect((await store.list()).map((m) => m.id)).toEqual([c.id, b.id, a.id]);
    expect((await store.get(b.id))?.sortAt).toBe(4_000);

    expect((await store.list({ query: 'ALPHA' })).map((m) => m.id)).toEqual([a.id]);
    expect((await store.list({ query: '50%' })).map((m) => m.id)).toEqual([b.id]);
    expect((await store.list({ query: '%' })).map((m) => m.id)).toEqual([b.id]);
    expect(await store.list({ query: 'nothing' })).toEqual([]);
  });

  it('updates body and pin independently; only a pin change moves the sort key', async () => {
    const memo = await store.insert({ body: 'a', source: 'user' });
    now = 2_000;
    expect(await store.update(memo.id, { pinned: true })).toMatchObject({
      body: 'a',
      pinned: true,
      updatedAt: 2_000,
      sortAt: 2_000,
    });
    now = 3_000;
    expect(await store.update(memo.id, { body: 'b' })).toMatchObject({
      body: 'b',
      pinned: true,
      updatedAt: 3_000,
      sortAt: 2_000,
    });
    expect((await store.update(memo.id, { pinned: false }))?.pinned).toBe(false);
    expect(await store.update('memo_missing', { body: 'x' })).toBeNull();
  });

  it('soft-deletes into 最近删除 and restores in place', async () => {
    const a = await store.insert({ body: 'a', source: 'user' });
    now = 2_000;
    const b = await store.insert({ body: 'b', source: 'user' });
    now = 3_000;
    const deleted = await store.softDelete(a.id);
    expect(deleted).toMatchObject({ id: a.id, deletedAt: 3_000, updatedAt: 1_000 });
    expect(await store.softDelete(a.id)).toBeNull();
    expect((await store.list()).map((m) => m.id)).toEqual([b.id]);
    expect((await store.list({ trashed: true })).map((m) => m.id)).toEqual([a.id]);
    expect(await store.list({ trashed: true, query: 'zzz' })).toEqual([]);
    expect((await store.get(a.id))?.deletedAt).toBe(3_000);

    const restored = await store.restore(a.id);
    expect(restored).toMatchObject({ id: a.id, deletedAt: null });
    expect(await store.restore(a.id)).toBeNull();
    expect((await store.list()).map((m) => m.id)).toEqual([b.id, a.id]);
    expect(await store.softDelete('memo_missing')).toBeNull();
  });

  it('purgeTrashed removes only memos trashed before the cutoff', async () => {
    const old = await store.insert({ body: 'old', source: 'user' });
    const recent = await store.insert({ body: 'recent', source: 'user' });
    const live = await store.insert({ body: 'live', source: 'user' });
    now = 2_000;
    await store.softDelete(old.id);
    now = 5_000;
    await store.softDelete(recent.id);
    expect(await store.purgeTrashed(2_000)).toBe(0); // strictly before
    expect(await store.purgeTrashed(3_000)).toBe(1);
    expect(await store.get(old.id)).toBeNull();
    expect(await store.get(recent.id)).not.toBeNull();
    expect(await store.get(live.id)).not.toBeNull();
    expect(await store.purgeTrashed(10_000)).toBe(1);
    expect(await store.list({ trashed: true })).toEqual([]);
    expect((await store.list()).map((m) => m.id)).toEqual([live.id]);
  });
});

describe('MemoStore：分组与拖拽（D90 §5.4）', () => {
  let db: SqliteDatabase;
  let store: MemoStore;
  beforeEach(() => {
    now = 1_000;
    db = openMainDb();
    store = new MemoStore(createSqliteDatabase(db), clock);
  });

  it('分组按创建顺序排列，新分组追加在末尾；重命名只动标题与 updated_at', async () => {
    const g1 = await store.insertGroup('工作');
    now = 2_000;
    const g2 = await store.insertGroup('生活');
    expect((await store.listGroups()).map((g) => [g.id, g.title])).toEqual([
      [g1.id, '工作'],
      [g2.id, '生活'],
    ]);
    expect(g2.position).toBeGreaterThan(g1.position);
    now = 3_000;
    const renamed = await store.renameGroup(g1.id, '上班');
    expect(renamed).toMatchObject({ id: g1.id, title: '上班', createdAt: 1_000, updatedAt: 3_000 });
    expect(await store.renameGroup('mmg_missing', 'x')).toBeNull();
    expect(await store.getGroup('mmg_missing')).toBeNull();
  });

  it('moveGroup：beforeId 落位并持久化；重排不动 updated_at；锚点缺失 / 指向自己抛错', async () => {
    const g1 = await store.insertGroup('一');
    const g2 = await store.insertGroup('二');
    const g3 = await store.insertGroup('三');
    const updatedAt = (await store.getGroup(g3.id))!.updatedAt;

    expect((await store.moveGroup(g3.id, g1.id))!.group.id).toBe(g3.id);
    expect((await store.listGroups()).map((g) => g.id)).toEqual([g3.id, g1.id, g2.id]);
    expect((await store.getGroup(g3.id))!.updatedAt).toBe(updatedAt);

    expect((await store.moveGroup(g3.id, null))!.group.id).toBe(g3.id);
    expect((await store.listGroups()).map((g) => g.id)).toEqual([g1.id, g2.id, g3.id]);

    expect(await store.moveGroup('mmg_missing', null)).toBeNull();
    await expect(store.moveGroup(g1.id, g1.id)).rejects.toThrow();
    await expect(store.moveGroup(g1.id, 'mmg_missing')).rejects.toThrow();
  });

  it('move：换组 + beforeId 落位；组内重排不改 updated_at；锚点缺失 / 指向自己报错', async () => {
    const a = await store.insert({ body: 'a', source: 'user' });
    const b = await store.insert({ body: 'b', source: 'user' });
    const g = await store.insertGroup('工作');
    const updatedAtA = (await store.get(a.id))!.updatedAt;

    // a 进组（组尾），b 拖到 a 前面。
    expect((await store.move(a.id, g.id, null))?.memo.groupId).toBe(g.id);
    expect((await store.move(b.id, g.id, a.id))?.memo).toMatchObject({ groupId: g.id });
    expect((await store.listInGroup(g.id)).map((m) => m.id)).toEqual([b.id, a.id]);
    expect(await store.listInGroup(null)).toEqual([]);
    expect((await store.get(a.id))?.updatedAt).toBe(updatedAtA);

    // 未分组（null）也是合法目标。
    expect((await store.move(b.id, null, null))?.memo.groupId).toBeNull();
    expect((await store.listInGroup(g.id)).map((m) => m.id)).toEqual([a.id]);

    await expect(store.move(a.id, g.id, 'memo_missing')).rejects.toThrow();
    await expect(store.move(a.id, g.id, a.id)).rejects.toThrow();
  });

  it('move 后新备忘仍插到未分组顶；删除分组后备望回到未分组并保持相对次序', async () => {
    const a = await store.insert({ body: 'a', source: 'user' });
    const b = await store.insert({ body: 'b', source: 'user' });
    const g = await store.insertGroup('工作');
    await store.move(a.id, g.id, null);
    const c = await store.insert({ body: 'c', source: 'user' });
    // 未分组里只剩 b；c 插到 b 前面。
    expect((await store.listInGroup(null)).map((m) => m.id)).toEqual([c.id, b.id]);

    expect(await store.deleteGroup(g.id)).toBe(true);
    expect(await store.deleteGroup(g.id)).toBe(false);
    expect(await store.listGroups()).toEqual([]);
    // a 回到未分组：position 保持（c=-1024 < b=0 < a=1024），相对次序不变。
    expect((await store.listInGroup(null)).map((m) => m.id)).toEqual([c.id, b.id, a.id]);
    expect((await store.get(a.id))?.groupId).toBeNull();
  });
});

describe('SchedulesStore (D90 columns)', () => {
  let db: SqliteDatabase;
  let store: SchedulesStore;
  beforeEach(() => {
    now = 1_000;
    db = openMainDb();
    store = new SchedulesStore(createSqliteDatabase(db), clock);
    db.prepare(
      "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_2', 'B', '{}', 'active', 0, 0)",
    ).run();
    insertProjectConversation(db, { id: 'conv_g', leadBotId: 'bot_2' });
  });

  it('defaults todo_id to null and maps pre-workbench inserts as before', async () => {
    const row = await store.insert({
      botId: 'bot_1',
      conversationId: 'conv_g',
      kind: 'once',
      runAt: 5_000,
      timezone: 'UTC',
      note: 'n',
      nextFireAt: 5_000,
    });
    expect(row).toMatchObject({ botId: 'bot_1', todoId: null, origin: 'tool', status: 'active' });
  });

  it('stores a workbench schedule with a null bot and a todo link', async () => {
    const todos = new TodoStore(createSqliteDatabase(db), clock);
    const todo = await todos.insert({ title: 't', source: 'user' });
    const row = await store.insert({
      botId: null,
      conversationId: 'conv_g',
      kind: 'cron',
      cron: '0 9 * * 5',
      timezone: 'Asia/Shanghai',
      note: 'n',
      title: 't',
      origin: 'workbench',
      todoId: todo.id,
      nextFireAt: 9_000,
    });
    expect(row).toMatchObject({ botId: null, origin: 'workbench', todoId: todo.id });
    expect(await store.get(row.id)).toEqual(row);
    expect((await store.listActiveForTodo(todo.id)).map((r) => r.id)).toEqual([row.id]);
    expect(await store.listActiveForTodo('todo_none')).toEqual([]);
    // Bot-keyed queries skip the null-bot row.
    expect(await store.listActiveForBot('bot_1')).toEqual([]);
    expect(await store.cancelForBotInConversation('bot_1', 'conv_g')).toEqual([]);
    expect((await store.listActive()).map((r) => r.id)).toEqual([row.id]);
    expect((await store.due(9_000)).map((r) => r.id)).toEqual([row.id]);
    // Updating through the store keeps the link.
    expect(await store.update(row.id, { status: 'cancelled', nextFireAt: null })).toMatchObject({
      todoId: todo.id,
      status: 'cancelled',
    });
    expect(await store.listActiveForTodo(todo.id)).toEqual([]);
  });
});
