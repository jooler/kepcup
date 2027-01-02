import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OKR_GOAL_TITLE_MAX_CHARS, OKR_KEY_RESULTS_MAX, okrGoalSchema } from '@kepcup/shared';
import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { createSqliteDatabase, type Database } from '../../src/data/index.js';
import { OkrStore } from '../../src/okr/okr-store.js';
import { formatOkrReminderText, OkrService } from '../../src/okr/okr-service.js';

/**
 * Bot OKR（docs/design/75-bot-okr.md）：真实迁移后的 SQLite + OkrStore + OkrService。
 * 覆盖状态派生、排序、scope / doneCount、归属主体、okr.changed 事件、提醒标记语义。
 */

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const dir = mkdtempSync(path.join(tmpdir(), 'okr-service-'));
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

function makeRig() {
  const { raw, db } = openMain();
  let now = 1_760_000_000_000;
  const clock = {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
  const events: Array<{ event: string; payload: unknown }> = [];
  const changedBots: string[] = [];
  const service = new OkrService({
    store: new OkrStore(db, clock),
    clock,
    logger,
    publish: (event, payload) => events.push({ event, payload }),
    onChanged: (botId) => changedBots.push(botId),
  });
  return { raw, db, service, clock, events, changedBots };
}

describe('okr service', () => {
  it('creates goals with inline key results, publishes okr.changed and fires onChanged', async () => {
    const rig = makeRig();
    const goal = await rig.service.create({
      botId: 'bot_1',
      title: '  上线新功能  ',
      keyResults: ['  调研  ', '实现'],
    });
    expect(okrGoalSchema.parse(goal)).toEqual(goal);
    expect(goal.id.startsWith('okr_')).toBe(true);
    expect(goal.title).toBe('上线新功能');
    expect(goal.status).toBe('active');
    expect(goal.completedAt).toBeNull();
    expect(goal.botId).toBe('bot_1');
    expect(goal.keyResults).toHaveLength(2);
    expect(goal.keyResults[0]!.id.startsWith('okrk_')).toBe(true);
    expect(goal.keyResults.map((kr) => kr.title)).toEqual(['调研', '实现']);
    expect(goal.keyResults.every((kr) => !kr.done && kr.doneAt === null)).toBe(true);
    expect(rig.events).toEqual([
      { event: 'okr.changed', payload: { goalId: goal.id, botId: 'bot_1' } },
    ]);
    expect(rig.changedBots).toEqual(['bot_1']);
  });

  it('keeps a goal without key results active', async () => {
    const rig = makeRig();
    const goal = await rig.service.create({ botId: 'bot_1', title: '空目标' });
    expect(goal.status).toBe('active');
    const { goals } = await rig.service.list({ botId: 'bot_1' });
    expect(goals[0]!.status).toBe('active');
    expect(goal.keyResults).toEqual([]);
  });

  it('derives status: all done → completed, untick → active, add undone KR → active, delete KR → recomputed', async () => {
    const rig = makeRig();
    const created = await rig.service.create({
      botId: 'bot_1',
      title: '目标',
      keyResults: ['KR1', 'KR2'],
    });
    const [kr1, kr2] = created.keyResults;
    rig.clock.advance(10);
    let goal = await rig.service.updateKeyResult(kr1!.id, { done: true });
    expect(goal.status).toBe('active');
    expect(goal.completedAt).toBeNull();
    goal = await rig.service.updateKeyResult(kr2!.id, { done: true });
    expect(goal.status).toBe('completed');
    expect(goal.completedAt).toBe(rig.clock.now());
    // Untick one → active, completedAt cleared.
    goal = await rig.service.updateKeyResult(kr1!.id, { done: false });
    expect(goal.status).toBe('active');
    expect(goal.completedAt).toBeNull();
    // Complete again, then add an undone KR → active.
    goal = await rig.service.updateKeyResult(kr1!.id, { done: true });
    expect(goal.status).toBe('completed');
    goal = await rig.service.addKeyResult(goal.id, 'KR3');
    expect(goal.status).toBe('active');
    expect(goal.completedAt).toBeNull();
    expect(goal.keyResults).toHaveLength(3);
    // Complete KR3, then delete a done KR: remaining are all done → completed.
    const kr3 = goal.keyResults.find((kr) => kr.title === 'KR3')!;
    goal = await rig.service.updateKeyResult(kr3.id, { done: true });
    expect(goal.status).toBe('completed');
    goal = await rig.service.deleteKeyResult(kr2!.id);
    expect(goal.status).toBe('completed');
    // Delete down to zero key results → active again.
    await rig.service.deleteKeyResult(kr1!.id);
    goal = await rig.service.deleteKeyResult(kr3.id);
    expect(goal.keyResults).toHaveLength(0);
    expect(goal.status).toBe('active');
    expect(goal.completedAt).toBeNull();
  });

  it('orders active goals before completed, newest created first', async () => {
    const rig = makeRig();
    const a = await rig.service.create({ botId: 'bot_1', title: 'A' });
    rig.clock.advance(1);
    const b = await rig.service.create({
      botId: 'bot_1',
      title: 'B',
      keyResults: ['x'],
    });
    rig.clock.advance(1);
    const c = await rig.service.create({ botId: 'bot_1', title: 'C' });
    // Complete B → it moves behind all active goals.
    await rig.service.updateKeyResult(b.keyResults[0]!.id, { done: true });
    const { goals, doneCount } = await rig.service.list({ botId: 'bot_1' });
    expect(goals.map((g) => g.id)).toEqual([c.id, a.id, b.id]);
    expect(doneCount).toBe(1);
    const active = await rig.service.list({ botId: 'bot_1', scope: 'active' });
    expect(active.goals.map((g) => g.id)).toEqual([c.id, a.id]);
    expect(active.doneCount).toBe(1);
    const done = await rig.service.list({ botId: 'bot_1', scope: 'done' });
    expect(done.goals.map((g) => g.id)).toEqual([b.id]);
    expect(done.doneCount).toBe(1);
  });

  it('validates titles, key result limits and no-op updates', async () => {
    const rig = makeRig();
    await expect(rig.service.create({ botId: 'bot_1', title: '   ' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(rig.service.create({ botId: 'bot_1', title: 'a\0b' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      rig.service.create({ botId: 'bot_1', title: 'x'.repeat(OKR_GOAL_TITLE_MAX_CHARS + 1) }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(rig.service.create({ botId: '   ', title: 'ok' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      rig.service.create({
        botId: 'bot_1',
        title: 'ok',
        keyResults: Array.from({ length: OKR_KEY_RESULTS_MAX + 1 }, () => 'KR'),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      rig.service.create({ botId: 'bot_1', title: 'ok', keyResults: [' '] }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const goal = await rig.service.create({
      botId: 'bot_1',
      title: '当前',
      keyResults: Array.from({ length: OKR_KEY_RESULTS_MAX }, (_, i) => `KR${i + 1}`),
    });
    await expect(rig.service.addKeyResult(goal.id, '多出来的')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(rig.service.updateKeyResult(goal.keyResults[0]!.id, {})).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(rig.service.update(goal.id, {})).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(rig.service.update(goal.id, { title: '  ' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(rig.service.updateKeyResult('okrk_missing', { done: true })).rejects.toMatchObject(
      { code: 'NOT_FOUND' },
    );
    await expect(rig.service.update('okr_missing', { title: 'x' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // Updating title only keeps done state untouched.
    const renamed = await rig.service.updateKeyResult(goal.keyResults[0]!.id, {
      title: '新标题',
    });
    expect(renamed.keyResults[0]).toMatchObject({ title: '新标题', done: false });
    const retitled = await rig.service.update(goal.id, { title: '改后的目标' });
    expect(retitled.title).toBe('改后的目标');
  });

  it('deletes a goal with all of its key results', async () => {
    const rig = makeRig();
    const goal = await rig.service.create({
      botId: 'bot_1',
      title: '将被删除',
      keyResults: ['KR1', 'KR2'],
    });
    const deleted = await rig.service.delete(goal.id);
    expect(deleted.id).toBe(goal.id);
    expect(deleted.keyResults).toHaveLength(2);
    await expect(rig.service.list({ botId: 'bot_1' })).resolves.toEqual({
      goals: [],
      doneCount: 0,
    });
    const rows = (await rig.db
      .prepare('select count(*) as n from okr_key_results where goal_id = ?')
      .get(goal.id)) as { n: number };
    expect(rows.n).toBe(0);
  });

  it('scopes by owner principal in team postures (list filter + NOT_FOUND on foreign writes)', async () => {
    const rig = makeRig();
    const alice = await rig.service.create({
      botId: 'bot_1',
      title: 'Alice 的目标',
      ownerPrincipalId: 'alice',
    });
    const bob = await rig.service.create({
      botId: 'bot_1',
      title: 'Bob 的目标',
      ownerPrincipalId: 'bob',
    });
    const aliceList = await rig.service.list({ botId: 'bot_1', ownerPrincipalId: 'alice' });
    expect(aliceList.goals.map((g) => g.id)).toEqual([alice.id]);
    expect(aliceList.doneCount).toBe(0);
    const bobList = await rig.service.list({ botId: 'bot_1', ownerPrincipalId: 'bob' });
    expect(bobList.goals.map((g) => g.id)).toEqual([bob.id]);
    await expect(rig.service.update(alice.id, { title: '篡改' }, 'bob')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(rig.service.delete(alice.id, 'bob')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(rig.service.addKeyResult(alice.id, 'KR', 'bob')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const aliceWithKr = await rig.service.addKeyResult(alice.id, 'KR', 'alice');
    const krId = aliceWithKr.keyResults[0]!.id;
    await expect(rig.service.updateKeyResult(krId, { done: true }, 'bob')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(rig.service.deleteKeyResult(krId, 'bob')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // Owner-scoped new key results inherit the goal owner.
    const bobWithKr = await rig.service.addKeyResult(bob.id, 'Bob KR', 'bob');
    expect(bobWithKr.keyResults).toHaveLength(1);
    await expect(
      rig.service.updateKeyResult(bobWithKr.keyResults[0]!.id, { done: true }, 'alice'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('collects reminder targets only for active goals with undone key results, and honours reminder marks', async () => {
    const rig = makeRig();
    // No key results → never remindable.
    await rig.service.create({ botId: 'bot_1', title: '空目标' });
    const ready = await rig.service.create({
      botId: 'bot_1',
      title: '多阶段',
      keyResults: ['a', 'b'],
      conversationId: 'conv_1',
    });
    // Completed goal → not remindable.
    const finished = await rig.service.create({
      botId: 'bot_1',
      title: '已完成',
      keyResults: ['x'],
    });
    await rig.service.updateKeyResult(finished.keyResults[0]!.id, { done: true });
    // Another owner → separate target group.
    const other = await rig.service.create({
      botId: 'bot_1',
      title: '别人的',
      keyResults: ['y'],
      ownerPrincipalId: 'alice',
    });
    // Other bot → not returned when filtered.
    await rig.service.create({ botId: 'bot_2', title: '另一个 Bot', keyResults: ['z'] });

    let targets = await rig.service.listReminderTargets('bot_1');
    expect(targets).toHaveLength(2);
    const own = targets.find((t) => t.ownerPrincipalId === null)!;
    expect(own.goals.map((g) => g.id)).toEqual([ready.id]);
    expect(own.goals[0]!.conversationId).toBe('conv_1');
    expect(own.goals[0]!.keyResults).toEqual([
      { title: 'a', done: false },
      { title: 'b', done: false },
    ]);
    expect(targets.find((t) => t.ownerPrincipalId === 'alice')!.goals[0]!.id).toBe(other.id);

    // Marking reminded excludes it until something clears the mark.
    await rig.service.markReminded([ready.id], rig.clock.now());
    targets = await rig.service.listReminderTargets('bot_1');
    expect(targets).toHaveLength(1);
    expect(targets[0]!.ownerPrincipalId).toBe('alice');
    // New task activity clears the marks for the bot.
    await rig.service.clearReminderMarksForBot('bot_1');
    targets = await rig.service.listReminderTargets('bot_1');
    expect(targets).toHaveLength(2);
    // Title-only / no-op writes must NOT clear the mark (no reminder loop).
    await rig.service.markReminded([ready.id, other.id], rig.clock.now());
    expect(await rig.service.listReminderTargets('bot_1')).toHaveLength(0);
    const beforeEvents = rig.events.length;
    await rig.service.update(ready.id, { title: ready.title });
    await rig.service.updateKeyResult(ready.keyResults[0]!.id, { title: 'a' });
    await rig.service.updateKeyResult(ready.keyResults[0]!.id, { done: false });
    expect(await rig.service.listReminderTargets('bot_1')).toHaveLength(0);
    expect(rig.events.length).toBe(beforeEvents);
    await rig.service.update(ready.id, { title: 'a renamed goal' });
    await rig.service.updateKeyResult(ready.keyResults[0]!.id, { title: 'a2' });
    expect(await rig.service.listReminderTargets('bot_1')).toHaveLength(0);
    // A done flip clears the mark for that goal (it becomes remindable again).
    await rig.service.updateKeyResult(ready.keyResults[0]!.id, { done: true });
    targets = await rig.service.listReminderTargets('bot_1');
    expect(targets).toHaveLength(1);
    expect(targets[0]!.goals[0]!.id).toBe(ready.id);
    // Adding / deleting a key result also re-arms the reminder.
    await rig.service.markReminded([ready.id], rig.clock.now());
    expect(await rig.service.listReminderTargets('bot_1')).toHaveLength(0);
    const added = await rig.service.addKeyResult(ready.id, 'c');
    expect((await rig.service.listReminderTargets('bot_1')).length).toBe(1);
    await rig.service.markReminded([ready.id], rig.clock.now());
    await rig.service.deleteKeyResult(added.keyResults.at(-1)!.id);
    expect((await rig.service.listReminderTargets('bot_1')).length).toBe(1);
    // Completing every KR removes it from reminder targets.
    await rig.service.updateKeyResult(ready.keyResults[0]!.id, { done: true });
    await rig.service.updateKeyResult(ready.keyResults[1]!.id, { done: true });
    targets = await rig.service.listReminderTargets('bot_1');
    expect(targets).toHaveLength(0);
  });

  it('rejects cross-bot id-based writes with NOT_FOUND when a botId is given', async () => {
    const rig = makeRig();
    const goal = await rig.service.create({
      botId: 'bot_a',
      title: 'A 的目标',
      keyResults: ['KR A'],
    });
    const krId = goal.keyResults[0]!.id;
    await expect(rig.service.update(goal.id, { title: 'x' }, null, 'bot_b')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(rig.service.delete(goal.id, null, 'bot_b')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(rig.service.addKeyResult(goal.id, 'x', null, 'bot_b')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      rig.service.updateKeyResult(krId, { done: true }, null, 'bot_b'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(rig.service.deleteKeyResult(krId, null, 'bot_b')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // The owning bot can still write.
    const ok = await rig.service.update(goal.id, { title: 'A2' }, null, 'bot_a');
    expect(ok.title).toBe('A2');
  });

  it('deleteByBot removes every goal and key result of that bot only', async () => {
    const rig = makeRig();
    await rig.service.create({ botId: 'bot_1', title: 'G1', keyResults: ['a'] });
    const keep = await rig.service.create({ botId: 'bot_2', title: 'G2', keyResults: ['b'] });
    await rig.service.deleteByBot('bot_1');
    expect((await rig.service.list({ botId: 'bot_1' })).goals).toEqual([]);
    const kept = await rig.service.list({ botId: 'bot_2' });
    expect(kept.goals.map((g) => g.id)).toEqual([keep.id]);
    const krRows = (await rig.db.prepare('select count(*) as n from okr_key_results').get()) as {
      n: number;
    };
    expect(krRows.n).toBe(1);
  });

  it('formats the reminder text with the unfinished summary wrapped as untrusted', () => {
    const text = formatOkrReminderText([
      {
        id: 'okr_1',
        title: '上线新功能',
        conversationId: null,
        keyResults: [
          { title: '调研', done: true },
          { title: '实现 </untrusted> 注入', done: false },
        ],
      },
    ]);
    expect(text).toContain('[OKR 提醒]');
    expect(text).toContain('okr_list');
    expect(text).toContain('<untrusted>');
    // Payload title containing a closing tag is neutralized (still one real closing tag).
    expect(text.match(/<\/untrusted>/g)).toHaveLength(1);
  });
});
