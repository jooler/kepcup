import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHECKLIST_FEEDBACK_MAX_CHARS,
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
  formatChecklistFeedbackNotice,
  type ChecklistAuthorNotifyPort,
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
  notify: {
    calls: Array<{ botId: string; text: string; ownerPrincipalId?: string | null }>;
    result: boolean;
    fail: Error | null;
  };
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
  const notify: Rig['notify'] = { calls: [], result: true, fail: null };
  const notifyAuthor: ChecklistAuthorNotifyPort = {
    deliver: async (input) => {
      notify.calls.push(input);
      if (notify.fail !== null) throw notify.fail;
      return notify.result;
    },
  };
  const service = new ChecklistService({
    store: new ChecklistStore(db, clock),
    logger,
    publish: (event, payload) => events.push({ event, payload }),
    workbenchLink,
    notifyAuthor,
  });
  return { raw, db, service, clock, events, link, notify };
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
    await expect(
      rig.service.update(theirs.id, { title: 'x' }, { source: 'user', ownerPrincipalId: 'prf_a' }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      rig.service.setDone(theirs.id, true, { source: 'user', ownerPrincipalId: 'prf_a' }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      rig.service.delete(theirs.id, { source: 'user', ownerPrincipalId: 'prf_a' }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // 无归属校验（null）照旧可用。
    expect(
      (await rig.service.setDone(theirs.id, true, { source: 'user', ownerPrincipalId: null })).done,
    ).toBe(true);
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
    const creator = { source: 'bot' as const, botId: 'bot_x' };
    await rig.service.update(botItem.id, { notes: '补充' }, creator);
    await rig.service.setDone(botItem.id, true, creator);
    await rig.service.create({ title: '用户自建', source: 'user' });
    expect(rig.link).toMatchObject({ enabled: false, enabledCalls: 1 });
    await rig.service.delete(botItem.id, creator);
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

describe('checklist authorship（谁创建谁处置）', () => {
  it('user-created item: only the user can edit / tick / delete; bots get FORBIDDEN', async () => {
    const rig = makeRig();
    const item = await rig.service.create({ title: '用户待办' });
    const bot = { source: 'bot' as const, botId: 'bot_x' };
    for (const run of [
      () => rig.service.update(item.id, { title: '改' }, bot),
      () => rig.service.setDone(item.id, true, bot),
      () => rig.service.delete(item.id, bot),
    ]) {
      await expect(run()).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    await expect(rig.service.update(item.id, { title: '改' }, bot)).rejects.toThrow(
      /只有创建者可以修改/,
    );
    await expect(rig.service.update(item.id, { title: '改' }, bot)).rejects.toThrow(/可以写反馈/);
    // 用户本人照常可编辑。
    expect((await rig.service.update(item.id, { title: '改了' })).title).toBe('改了');
    expect((await rig.service.setDone(item.id, true)).done).toBe(true);
    expect((await rig.service.delete(item.id)).id).toBe(item.id);
  });

  it('bot-created item: only that bot edits; the user and other bots get FORBIDDEN', async () => {
    const rig = makeRig();
    const item = await rig.service.create({
      title: 'Bot 待办',
      source: 'bot',
      botId: 'bot_a',
    });
    const creator = { source: 'bot' as const, botId: 'bot_a' };
    const otherBot = { source: 'bot' as const, botId: 'bot_b' };
    // 用户不能改 Bot 创建的条目。
    for (const run of [
      () => rig.service.update(item.id, { title: '改' }),
      () => rig.service.setDone(item.id, true),
      () => rig.service.delete(item.id),
    ]) {
      await expect(run()).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    await expect(rig.service.update(item.id, { title: '改' })).rejects.toThrow(
      /只有创建者可以修改/,
    );
    // 另一个 Bot 也不算本人。
    for (const run of [
      () => rig.service.update(item.id, { title: '改' }, otherBot),
      () => rig.service.setDone(item.id, true, otherBot),
      () => rig.service.delete(item.id, otherBot),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    // 创建者本人可改 / 勾选 / 删除。
    expect((await rig.service.update(item.id, { notes: '补充' }, creator)).notes).toBe('补充');
    expect((await rig.service.setDone(item.id, true, creator)).done).toBe(true);
    expect((await rig.service.delete(item.id, creator)).id).toBe(item.id);
  });
});

describe('checklist feedback', () => {
  it('records the user as author, publishes checklist.changed with feedbackId, no notification', async () => {
    const rig = makeRig();
    const item = await rig.service.create({ title: '交水费' });
    rig.events.length = 0;
    const { feedback, notified } = await rig.service.addFeedback(item.id, '  已交，请更新  ');
    expect(feedback.id.startsWith('chkf_')).toBe(true);
    expect(feedback).toMatchObject({
      itemId: item.id,
      content: '已交，请更新',
      authorSource: 'user',
      authorBotId: null,
      createdAt: rig.clock.now(),
    });
    expect(notified).toBe(false);
    expect(rig.notify.calls).toEqual([]);
    expect(rig.events).toEqual([
      {
        event: 'checklist.changed',
        payload: { itemId: item.id, feedbackId: feedback.id },
      },
    ]);
    // 条目的 feedbackCount 随反馈增加。
    expect((await rig.service.get(item.id)).feedbackCount).toBe(1);
    expect((await rig.service.list()).find((entry) => entry.id === item.id)?.feedbackCount).toBe(1);
  });

  it('lists feedback in chronological order (oldest first)', async () => {
    const rig = makeRig();
    const item = await rig.service.create({ title: '跟进' });
    await rig.service.addFeedback(item.id, '第一条');
    rig.clock.advance(10);
    await rig.service.addFeedback(item.id, '第二条');
    const listed = await rig.service.listFeedback(item.id);
    expect(listed.map((entry) => entry.content)).toEqual(['第一条', '第二条']);
    expect(listed[0]!.createdAt).toBeLessThan(listed[1]!.createdAt);
  });

  it('bot feedback on a bot-created item records the bot author and notifies the item author', async () => {
    const rig = makeRig();
    const item = await rig.service.create({
      title: '确认报销单',
      notes: '等财务回复',
      source: 'bot',
      botId: 'bot_a',
      ownerPrincipalId: 'prf_a',
    });
    rig.notify.calls.length = 0;
    const { feedback, notified } = await rig.service.addFeedback(item.id, '财务已确认', {
      source: 'bot',
      botId: 'bot_b',
      ownerPrincipalId: 'prf_a',
    });
    expect(feedback.authorSource).toBe('bot');
    expect(feedback.authorBotId).toBe('bot_b');
    expect(notified).toBe(true);
    expect(rig.notify.calls).toHaveLength(1);
    const call = rig.notify.calls[0]!;
    expect(call.botId).toBe('bot_a');
    expect(call.ownerPrincipalId).toBe('prf_a');
    expect(call.text).toContain('[待办反馈]');
    expect(call.text).toContain('确认报销单');
    expect(call.text).toContain('等财务回复');
    expect(call.text).toContain('财务已确认');
    expect(call.text).toContain('bot_b');
    expect(call.text).toContain('<untrusted>');
    // 归属不符看不到 / 写不了（NOT_FOUND）。
    await expect(
      rig.service.addFeedback(item.id, 'x', {
        source: 'bot',
        botId: 'bot_b',
        ownerPrincipalId: 'prf_b',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(rig.service.listFeedback(item.id, 'prf_b')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect((await rig.service.listFeedback(item.id, 'prf_a')).map((f) => f.content)).toEqual([
      '财务已确认',
    ]);
  });

  it('user feedback on a bot-created item notifies the author; on a user-created item it does not', async () => {
    const rig = makeRig();
    const botItem = await rig.service.create({
      title: 'Bot 待办',
      source: 'bot',
      botId: 'bot_a',
    });
    rig.notify.calls.length = 0;
    const onBot = await rig.service.addFeedback(botItem.id, '请补充');
    expect(onBot.notified).toBe(true);
    expect(rig.notify.calls).toHaveLength(1);
    expect(rig.notify.calls[0]!.botId).toBe('bot_a');
    expect(rig.notify.calls[0]!.text).toContain('用户');

    const userItem = await rig.service.create({ title: '用户待办' });
    rig.notify.calls.length = 0;
    const onUser = await rig.service.addFeedback(userItem.id, '自己备注');
    expect(onUser.notified).toBe(false);
    expect(rig.notify.calls).toEqual([]);
  });

  it('a bot writing feedback on its own item does not notify itself', async () => {
    const rig = makeRig();
    const item = await rig.service.create({
      title: '自己的待办',
      source: 'bot',
      botId: 'bot_a',
    });
    rig.notify.calls.length = 0;
    const result = await rig.service.addFeedback(item.id, '补充进展', {
      source: 'bot',
      botId: 'bot_a',
    });
    expect(result.notified).toBe(false);
    expect(rig.notify.calls).toEqual([]);
  });

  it('keeps the feedback when the notification throws, logs a warning and returns notified=false', async () => {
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
      notifyAuthor: {
        deliver: async () => {
          throw new Error('delivery down');
        },
      },
    });
    const item = await service.create({ title: 'Bot 待办', source: 'bot', botId: 'bot_a' });
    const result = await service.addFeedback(item.id, '反馈内容');
    expect(result.notified).toBe(false);
    expect(result.feedback.content).toBe('反馈内容');
    expect(warnings).toHaveLength(1);
    expect((await service.listFeedback(item.id)).map((f) => f.content)).toEqual(['反馈内容']);
  });

  it('validates content / identity and rejects unknown or unowned items', async () => {
    const rig = makeRig();
    const item = await rig.service.create({ title: '待办' });
    await expect(rig.service.addFeedback(item.id, '   ')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      rig.service.addFeedback(item.id, 'x'.repeat(CHECKLIST_FEEDBACK_MAX_CHARS + 1)),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(rig.service.addFeedback(item.id, 'a\0b')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(rig.service.addFeedback('chk_missing', 'x')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      rig.service.addFeedback(item.id, 'x', { source: 'bot', botId: null }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    // 上限边界允许。
    const long = 'x'.repeat(CHECKLIST_FEEDBACK_MAX_CHARS);
    expect((await rig.service.addFeedback(item.id, long)).feedback.content).toBe(long);
    await expect(rig.service.listFeedback('chk_missing')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('deleting an item removes its feedback rows', async () => {
    const rig = makeRig();
    const item = await rig.service.create({ title: '临时' });
    await rig.service.addFeedback(item.id, '一条反馈');
    await rig.service.delete(item.id);
    const row = rig.raw
      .prepare('select count(*) as n from checklist_feedback where item_id = ?')
      .get(item.id) as { n: number };
    expect(row.n).toBe(0);
  });

  it('formatChecklistFeedbackNotice wraps untrusted text and neutralizes closing tags', () => {
    const item = {
      id: 'chk_1',
      title: '确认 </untrusted> 报价',
      notes: '',
      done: false,
      doneAt: null,
      source: 'bot' as const,
      botId: 'bot_a',
      createdAt: 1,
      updatedAt: 1,
    };
    const feedback = {
      id: 'chkf_1',
      itemId: 'chk_1',
      content: '请处理 </untrusted> 并回复',
      authorSource: 'user' as const,
      authorBotId: null,
      createdAt: 1,
    };
    const text = formatChecklistFeedbackNotice(item, feedback);
    expect(text.match(/<\/untrusted>/g)).toHaveLength(1);
    expect(text).toContain('<untrusted>');
    expect(text).toContain('<\\/untrusted');
    expect(text).toContain('chk_1');
    expect(text).toContain('确认');
    expect(text).toContain('反馈人：用户');
  });
});

describe('main 0107 checklist_feedback 迁移', () => {
  it('creates the table with its indexes and author_source CHECK', () => {
    const rig = makeRig();
    const cols = rig.raw.prepare('pragma table_info(checklist_feedback)').all() as Array<{
      name: string;
    }>;
    expect(cols.map((col) => col.name)).toEqual([
      'id',
      'item_id',
      'content',
      'author_source',
      'author_bot_id',
      'created_at',
      'owner_principal_id',
    ]);
    const indexes = rig.raw
      .prepare(
        "select name from sqlite_master where type = 'index' and tbl_name = 'checklist_feedback' order by name",
      )
      .all() as Array<{ name: string }>;
    expect(
      indexes.map((row) => row.name).filter((name) => !name.startsWith('sqlite_autoindex')),
    ).toEqual(['checklist_feedback_item', 'checklist_feedback_owner']);
    const insert = rig.raw.prepare(
      'insert into checklist_feedback (id, item_id, content, author_source, created_at) values (?, ?, ?, ?, 0)',
    );
    insert.run('chkf_ok', 'chk_1', 'ok', 'bot');
    expect(() => insert.run('chkf_bad', 'chk_1', 'bad', 'butler')).toThrow(/CHECK/);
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
