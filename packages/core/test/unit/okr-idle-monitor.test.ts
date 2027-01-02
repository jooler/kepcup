import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Conversation } from '@kepcup/shared';
import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { createSqliteDatabase, type Database } from '../../src/data/index.js';
import { OkrStore } from '../../src/okr/okr-store.js';
import { OkrService } from '../../src/okr/okr-service.js';
import { OkrIdleMonitor } from '../../src/okr/okr-idle-monitor.js';

/**
 * 空闲 30 秒 OKR 提醒状态机（docs/design/75-bot-okr.md）：假定时器 + 真实 SQLite。
 * 覆盖：任务清零 30 秒后提醒一次、等待期间新任务重置计时、任务活动重置标记、
 * OKR 变更重新允许提醒、无关键结果 / 全完成不提醒、重启恢复不重复提醒。
 */

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const dir = mkdtempSync(path.join(tmpdir(), 'okr-monitor-'));
const openDbs: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) closeDatabase(db);
});
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

class FakeTimers {
  #now = 0;
  #seq = 0;
  #tasks = new Map<number, { at: number; fn: () => void }>();

  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = ++this.#seq;
    this.#tasks.set(id, { at: this.#now + ms, fn });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.#tasks.delete(handle as number);
  };

  get pending(): number {
    return this.#tasks.size;
  }

  advance(ms: number): void {
    const target = this.#now + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Number.POSITIVE_INFINITY;
      for (const [id, task] of this.#tasks) {
        if (task.at <= target && task.at < nextAt) {
          nextAt = task.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const task = this.#tasks.get(nextId)!;
      this.#tasks.delete(nextId);
      this.#now = task.at;
      task.fn();
    }
    this.#now = target;
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

function directConv(id: string, ownerPrincipalId: string | null = null): Conversation {
  return {
    id,
    type: 'direct',
    readOnly: false,
    ownerPrincipalId,
  } as unknown as Conversation;
}

interface Rig {
  service: OkrService;
  monitor: OkrIdleMonitor;
  timers: FakeTimers;
  active: Map<string, number>;
  delivered: Array<{
    botId: string;
    conversationId: string;
    text: string;
    ownerPrincipalId?: string | null;
  }>;
  conversations: Map<string, Conversation>;
  memberOf: Map<string, string[]>;
  directs: Map<string, Conversation[]>;
  busy: Set<string>;
  setDeliverResult: (value: boolean) => void;
  clock: { now: () => number; advance: (ms: number) => void };
}

function makeRig(): Rig {
  const raw = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  openDbs.push(raw);
  runMigrations(raw, migrationsUrl('main'));
  const db: Database = createSqliteDatabase(raw);
  let now = 1_760_000_000_000;
  const clock = {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
  const timers = new FakeTimers();
  const active = new Map<string, number>();
  const delivered: Rig['delivered'] = [];
  const conversations = new Map<string, Conversation>();
  const memberOf = new Map<string, string[]>();
  const directs = new Map<string, Conversation[]>();
  const busy = new Set<string>();
  let deliverResult = true;

  const conversationsDep = {
    get: async (id: string) => conversations.get(id) ?? null,
    listDirectByBot: async (botId: string) => directs.get(botId) ?? [],
    memberBotIds: async (conversationId: string) => memberOf.get(conversationId) ?? [],
  };

  let monitor: OkrIdleMonitor | null = null;
  const service = new OkrService({
    store: new OkrStore(db, clock),
    clock,
    logger,
    onChanged: (botId) => monitor?.noteOkrChanged(botId),
  });
  monitor = new OkrIdleMonitor({
    okr: service,
    runs: { countTasksByBot: async (botId) => active.get(botId) ?? 0 },
    conversations: conversationsDep,
    deliver: async (input) => {
      delivered.push(input);
      return deliverResult;
    },
    isConversationBusy: (botId, conversationId) => busy.has(`${botId}\u0000${conversationId}`),
    logger,
    timers,
    now: () => clock.now(),
  });

  return {
    service,
    monitor,
    timers,
    active,
    delivered,
    conversations,
    memberOf,
    directs,
    busy,
    setDeliverResult: (value) => {
      deliverResult = value;
    },
    clock,
  };
}

async function reminderGoal(
  rig: Rig,
  input: {
    botId?: string;
    title?: string;
    keyResults?: string[];
    ownerPrincipalId?: string | null;
  } = {},
) {
  const botId = input.botId ?? 'bot_1';
  const goal = await rig.service.create({
    botId,
    title: input.title ?? '多阶段目标',
    keyResults: input.keyResults ?? ['阶段一', '阶段二'],
    conversationId: 'conv_1',
    ...(input.ownerPrincipalId !== undefined ? { ownerPrincipalId: input.ownerPrincipalId } : {}),
  });
  await flush();
  return goal;
}

describe('okr idle monitor', () => {
  it('reminds once 30 s after tasks clear and persists the mark (no repeat)', async () => {
    const rig = makeRig();
    rig.conversations.set(directConv('conv_1').id, directConv('conv_1'));
    rig.memberOf.set('conv_1', ['bot_1']);
    await reminderGoal(rig);

    rig.active.set('bot_1', 1);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'running' });
    await flush();
    expect(rig.timers.pending).toBe(0);

    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    expect(rig.timers.pending).toBe(1);

    rig.timers.advance(29_999);
    await flush();
    expect(rig.delivered).toHaveLength(0);

    rig.timers.advance(1);
    await flush();
    expect(rig.delivered).toHaveLength(1);
    expect(rig.delivered[0]!.conversationId).toBe('conv_1');
    expect(rig.delivered[0]!.text).toContain('[OKR 提醒]');
    expect(rig.delivered[0]!.text).toContain('多阶段目标');
    expect(rig.delivered[0]!.text).toContain('[ ] 阶段一');
    expect(rig.delivered[0]!.text).toContain('<untrusted>');
    expect(rig.timers.pending).toBe(0);

    // Same idle round: a duplicate terminal event must not remind again.
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    expect(rig.timers.pending).toBe(1);
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(1);
  });

  it('cancels and resets the countdown when new task activity appears', async () => {
    const rig = makeRig();
    rig.conversations.set('conv_1', directConv('conv_1'));
    rig.memberOf.set('conv_1', ['bot_1']);
    await reminderGoal(rig);

    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'failed' });
    await flush();
    expect(rig.timers.pending).toBe(1);
    rig.timers.advance(10_000);
    await flush();

    // A new task starts before the 30 s elapsed.
    rig.active.set('bot_1', 1);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'running' });
    await flush();
    expect(rig.timers.pending).toBe(0);
    rig.timers.advance(60_000);
    await flush();
    expect(rig.delivered).toHaveLength(0);

    // It settles again → fresh 30 s countdown.
    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    expect(rig.timers.pending).toBe(1);
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(1);
  });

  it('waits until every active task of the bot has settled', async () => {
    const rig = makeRig();
    rig.conversations.set('conv_1', directConv('conv_1'));
    rig.memberOf.set('conv_1', ['bot_1']);
    rig.active.set('bot_1', 1);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'running' });
    await flush();
    await reminderGoal(rig);

    // One task finished while another is still in flight: no countdown yet.
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    expect(rig.timers.pending).toBe(0);

    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    expect(rig.timers.pending).toBe(1);
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(1);
  });

  it('new task activity clears the persisted mark and allows a later reminder round', async () => {
    const rig = makeRig();
    rig.conversations.set('conv_1', directConv('conv_1'));
    rig.memberOf.set('conv_1', ['bot_1']);
    await reminderGoal(rig);

    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(1);

    // New task activity clears the marker; when the queue clears again a new reminder fires.
    rig.active.set('bot_1', 1);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'running' });
    await flush();
    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(2);
  });

  it('an OKR change while idle re-arms the countdown; title-only edits keep the mark', async () => {
    const rig = makeRig();
    rig.conversations.set('conv_1', directConv('conv_1'));
    rig.memberOf.set('conv_1', ['bot_1']);
    const goal = await reminderGoal(rig);

    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(1);

    // Editing only a key-result title while idle keeps the reminder mark: the
    // countdown re-arms but nothing repeats until a done state flips.
    await rig.service.updateKeyResult(goal.keyResults[0]!.id, { title: '阶段一（细化）' });
    await flush();
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(1);

    // A done flip clears the mark and restarts the 30 s countdown.
    await rig.service.updateKeyResult(goal.keyResults[0]!.id, { done: true });
    await flush();
    expect(rig.timers.pending).toBe(1);
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(2);

    // Completing every key result leaves nothing to remind about.
    await rig.service.updateKeyResult(goal.keyResults[1]!.id, { done: true });
    await flush();
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(2);
  });

  it('does not remind for goals without key results or completed goals', async () => {
    const rig = makeRig();
    rig.conversations.set('conv_1', directConv('conv_1'));
    rig.memberOf.set('conv_1', ['bot_1']);
    await rig.service.create({ botId: 'bot_1', title: '空目标', conversationId: 'conv_1' });
    const done = await rig.service.create({
      botId: 'bot_1',
      title: '已完成',
      keyResults: ['x'],
      conversationId: 'conv_1',
    });
    await rig.service.updateKeyResult(done.keyResults[0]!.id, { done: true });
    await flush();

    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(0);
  });

  it('falls back to the bot direct conversation when the goal has none, and skips without a conversation', async () => {
    const rig = makeRig();
    rig.directs.set('bot_1', [directConv('conv_direct')]);
    await rig.service.create({
      botId: 'bot_1',
      title: '无会话目标',
      keyResults: ['KR'],
    });
    await flush();
    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(1);
    expect(rig.delivered[0]!.conversationId).toBe('conv_direct');

    // No usable conversation at all: nothing is delivered and the goal stays unmarked.
    const second = makeRig();
    const goal = await reminderGoal(second);
    second.active.set('bot_1', 0);
    second.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    second.timers.advance(30_000);
    await flush();
    expect(second.delivered).toHaveLength(0);
    const targets = await second.service.listReminderTargets('bot_1');
    expect(targets[0]!.goals[0]!.id).toBe(goal.id);
  });

  it('still marks the goal after a failed delivery attempt (no repeated nudges)', async () => {
    const rig = makeRig();
    rig.conversations.set('conv_1', directConv('conv_1'));
    rig.memberOf.set('conv_1', ['bot_1']);
    rig.setDeliverResult(false);
    await reminderGoal(rig);

    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(1);

    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(1);
  });

  it('recover() rebuilds timers on startup and never repeats an already-reminded round after restart', async () => {
    const raw = openDatabase({
      path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
      key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
    });
    openDbs.push(raw);
    runMigrations(raw, migrationsUrl('main'));
    const db: Database = createSqliteDatabase(raw);
    let now = 1_760_000_000_000;
    const clock = {
      now: () => now,
      advance: (ms: number) => {
        now += ms;
      },
    };
    const conversations = new Map<string, Conversation>([['conv_1', directConv('conv_1')]]);
    const delivered: Array<{ botId: string; conversationId: string; text: string }> = [];
    const conversationsDep = {
      get: async (id: string) => conversations.get(id) ?? null,
      listDirectByBot: async () => [],
      memberBotIds: async () => ['bot_1'],
    };
    const makeMonitor = (service: OkrService, timers: FakeTimers): OkrIdleMonitor =>
      new OkrIdleMonitor({
        okr: service,
        runs: { countTasksByBot: async () => 0 },
        conversations: conversationsDep,
        deliver: async (input) => {
          delivered.push(input);
          return true;
        },
        logger,
        timers,
        now: () => clock.now(),
      });
    const service = new OkrService({
      store: new OkrStore(db, clock),
      clock,
      logger,
    });
    await service.create({
      botId: 'bot_1',
      title: '重启前目标',
      keyResults: ['KR'],
      conversationId: 'conv_1',
    });

    // First process: recover arms a 30 s timer; one reminder is delivered.
    const timers1 = new FakeTimers();
    const monitor1 = makeMonitor(service, timers1);
    await monitor1.recover();
    await flush();
    expect(timers1.pending).toBe(1);
    timers1.advance(30_000);
    await flush();
    expect(delivered).toHaveLength(1);
    monitor1.dispose();

    // Restart: marker is persisted, so recovery arms nothing and nothing repeats.
    const timers2 = new FakeTimers();
    const monitor2 = makeMonitor(service, timers2);
    await monitor2.recover();
    await flush();
    expect(timers2.pending).toBe(0);
    timers2.advance(60_000);
    await flush();
    expect(delivered).toHaveLength(1);
    monitor2.dispose();

    // A new unreminded goal is picked up by recovery on the next restart.
    await service.create({
      botId: 'bot_2',
      title: '新目标',
      keyResults: ['KR'],
      conversationId: 'conv_1',
    });
    const conversationsDepAny = {
      get: async (id: string) => conversations.get(id) ?? null,
      listDirectByBot: async () => [],
      memberBotIds: async () => ['bot_1', 'bot_2'],
    };
    const timers3 = new FakeTimers();
    const monitor3 = new OkrIdleMonitor({
      okr: service,
      runs: { countTasksByBot: async () => 0 },
      conversations: conversationsDepAny,
      deliver: async (input) => {
        delivered.push(input);
        return true;
      },
      logger,
      timers: timers3,
      now: () => clock.now(),
    });
    await monitor3.recover();
    await flush();
    expect(timers3.pending).toBe(1);
    timers3.advance(30_000);
    await flush();
    expect(delivered).toHaveLength(2);
    expect(delivered[1]!.botId).toBe('bot_2');
    monitor3.dispose();
  });

  it('defers the reminder while a conversation turn is in progress and still delivers it once', async () => {
    const rig = makeRig();
    rig.conversations.set('conv_1', directConv('conv_1'));
    rig.memberOf.set('conv_1', ['bot_1']);
    await reminderGoal(rig);
    rig.busy.add('bot_1\u0000conv_1');

    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    expect(rig.timers.pending).toBe(1);
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(0);
    // Nothing was marked and the countdown was re-armed.
    expect(await rig.service.listReminderTargets('bot_1')).toHaveLength(1);
    expect(rig.timers.pending).toBe(1);

    // Still busy another cycle later: keeps deferring without delivering.
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(0);
    expect(rig.timers.pending).toBe(1);

    // The turn finished: the next check delivers exactly once and marks the goal.
    rig.busy.clear();
    rig.timers.advance(30_000);
    await flush();
    expect(rig.delivered).toHaveLength(1);
    expect(rig.delivered[0]!.conversationId).toBe('conv_1');
    expect(await rig.service.listReminderTargets('bot_1')).toHaveLength(0);
    rig.timers.advance(60_000);
    await flush();
    expect(rig.delivered).toHaveLength(1);
  });

  it('marks before delivering so task activity during the delivery await clears the mark', async () => {
    const rig = makeRig();
    rig.conversations.set('conv_1', directConv('conv_1'));
    rig.memberOf.set('conv_1', ['bot_1']);
    const goal = await reminderGoal(rig);
    const timers = new FakeTimers();
    let releaseDeliver: () => void = () => {};
    let signalStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let deliveries = 0;
    const monitor = new OkrIdleMonitor({
      okr: rig.service,
      runs: { countTasksByBot: async (botId) => rig.active.get(botId) ?? 0 },
      conversations: {
        get: async (id) => rig.conversations.get(id) ?? null,
        listDirectByBot: async () => [],
        memberBotIds: async (conversationId) => rig.memberOf.get(conversationId) ?? [],
      },
      deliver: async () => {
        deliveries += 1;
        if (deliveries === 1) {
          signalStarted();
          await new Promise<void>((resolve) => {
            releaseDeliver = resolve;
          });
        }
        return true;
      },
      logger,
      timers,
      now: () => rig.clock.now(),
    });
    rig.active.set('bot_1', 0);
    monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    timers.advance(30_000);
    await started;

    // During the delivery await a new task starts: task activity clears the marks.
    rig.active.set('bot_1', 1);
    monitor.noteTaskView({ botId: 'bot_1', state: 'running' });
    await flush();
    releaseDeliver();
    await flush();
    expect(deliveries).toBe(1);
    // The clear survives the in-flight delivery (the mark is not written back).
    expect((await rig.service.listReminderTargets('bot_1')).map((t) => t.goals[0]!.id)).toEqual([
      goal.id,
    ]);

    // Once the new task settles the goal gets a fresh reminder round.
    rig.active.set('bot_1', 0);
    monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    timers.advance(30_000);
    await flush();
    expect(deliveries).toBe(2);
    monitor.dispose();
  });

  it('forgetBot cancels the pending timer for a deleted bot', async () => {
    const rig = makeRig();
    rig.conversations.set('conv_1', directConv('conv_1'));
    rig.memberOf.set('conv_1', ['bot_1']);
    await reminderGoal(rig);
    rig.active.set('bot_1', 0);
    rig.monitor.noteTaskView({ botId: 'bot_1', state: 'completed' });
    await flush();
    expect(rig.timers.pending).toBe(1);
    rig.monitor.forgetBot('bot_1');
    expect(rig.timers.pending).toBe(0);
    rig.timers.advance(60_000);
    await flush();
    expect(rig.delivered).toHaveLength(0);
  });
});
