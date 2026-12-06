import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { systemClock } from '../../src/infra/clock.js';
import { BotsService } from '../../src/domain/bots.js';
import { ConversationsService } from '../../src/domain/conversations.js';
import { MessagesService } from '../../src/domain/messages.js';
import { DelegationsService } from '../../src/domain/delegations.js';
import { ApprovalsService } from '../../src/permissions/approvals.js';
import { approvalAudienceOf } from '../../src/permissions/approval-audience.js';
import type { RunIdentity } from '../../src/agent/types.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import type { Paths } from '../../src/infra/paths.js';

/**
 * v2.3 §3.7 执行归属映射（approvals 侧）：委派执行的审批行与卡片（含中途
 * 权限弹窗的数据源）落在**发起方 A** 与用户的私聊——谁发出委派，用户就在
 * 谁的对话里操作。委派轮与委派任务都住交换会话，按会话（byExchange）即可
 * 命中同一行；TaskHost 侧的提问归属由集成测试断言（delegation.test.ts）。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'delegation-home-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('approvals 执行归属映射（v2.3 §3.7）', () => {
  it('委派轮与委派任务的审批行与卡片落 A 的用户私聊；非委派 run 不受影响', async () => {
    const db: SqliteDatabase = openDatabase({
      path: path.join(dir, 'main.db'),
      key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
    });
    runMigrations(db, migrationsUrl('main'));
    const clock = systemClock;
    const mainDb = createSqliteDatabase(db);
    const bots = new BotsService(mainDb, clock);
    const conversations = new ConversationsService(mainDb, clock);
    const messages = new MessagesService(mainDb, clock);
    const delegations = new DelegationsService(mainDb, clock);
    const logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };
    const runConversations = new Map<string, string>();
    const runs = {
      get: async (id: string) =>
        runConversations.has(id) ? ({ conversationId: runConversations.get(id)! } as never) : null,
      update: async () => null,
    };
    const approvals = new ApprovalsService({
      db: mainDb,
      clock,
      logger: logger as unknown as CoreLogger,
      paths: { home: dir } as unknown as Paths,
      homeDir: dir,
      messages,
      conversations,
      bots,
      runs: runs as never,
      secrets: { redact: (input: string) => input } as never,
      publish: () => {},
      notify: () => {},
      audit: () => {},
    });
    const a = await bots.create({ identity: { name: '甲' } });
    const b = await bots.create({ identity: { name: '乙' } });
    const aConv = (await conversations.openDirect(a.id)).conversation.id;
    const bConv = (await conversations.openDirect(b.id)).conversation.id;

    // 委派：B 的委派轮与它派的任务都住交换会话（v2.3）。
    const exchange = await conversations.openExchange(a.id, b.id);
    const created = await delegations.create({
      fromBotId: a.id,
      toBotId: b.id,
      fromConversationId: aConv,
      taskText: '需要审批的任务',
      depth: 1,
      fromRunId: null,
    });
    await delegations.patch(created.id, { exchangeConversationId: exchange.id });
    await delegations.transition(created.id, ['submitted'], 'working', {
      toConversationId: bConv,
      runId: 'run_b1',
    });

    // 注册归属映射（orchestrator 的接线同一形状：byExchange 优先、workingByRun 兜底）。
    await approvals.setUserConversationResolver(async (identity: RunIdentity) => {
      if (identity.conversationId === null) return null;
      const delegation =
        (await delegations.byExchange(identity.conversationId)) ??
        (await delegations.workingByRun(identity.runId));
      return delegation?.fromConversationId ?? identity.conversationId;
    });
    await approvals.setConversationAudienceResolver(async (input) =>
      approvalAudienceOf({ runs, delegations }, input),
    );
    runConversations.set('run_b1', exchange.id);
    runConversations.set('run_t1', exchange.id);

    // 委派轮（run_b1，会话 = 交换会话）提交一张持久审批卡 → 落 A 的私聊。
    const delegated = await approvals.submitNonBlocking(
      { runId: 'run_b1', botId: b.id, conversationId: exchange.id, loopType: 'turn' },
      'environment',
      { needs: ['node'] },
      () => {},
    );
    expect(delegated.conversationId).toBe(aConv);
    const cards = (await messages.list(aConv)).filter((m) => m.kind === 'card');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.content).toMatchObject({ approvalId: delegated.id });
    // 交换会话与执行方 B 的私聊里都没有卡片。
    expect((await messages.list(exchange.id)).filter((m) => m.kind === 'card')).toHaveLength(0);
    expect((await messages.list(bConv)).filter((m) => m.kind === 'card')).toHaveLength(0);

    // 委派任务（run_t1，会话 = 交换会话，任务住交换会话）→ 同样落 A 的私聊。
    const fromTask = await approvals.submitNonBlocking(
      { runId: 'run_t1', botId: b.id, conversationId: exchange.id, loopType: 'task' },
      'environment',
      { needs: ['python'] },
      () => {},
    );
    expect(fromTask.conversationId).toBe(aConv);
    // 按会话检索（dock 的数据源）：`list` 保持严格按 conversation_id（内部去重 /
    // 归属判断依赖它），界面取卡 `listVisibleIn` 把同一条行带到三个界面。
    const pending = await approvals.list(aConv);
    expect(pending.map((row) => row.id).sort()).toEqual([delegated.id, fromTask.id].sort());
    expect(await approvals.list(exchange.id)).toHaveLength(0);
    expect(await approvals.list(bConv)).toHaveLength(0);
    const expected = [delegated.id, fromTask.id].sort();
    expect((await approvals.listVisibleIn(aConv)).map((row) => row.id).sort()).toEqual(expected);
    expect((await approvals.listVisibleIn(bConv)).map((row) => row.id).sort()).toEqual(expected);
    const inExchange = await approvals.listVisibleIn(exchange.id);
    expect(inExchange.map((row) => row.id).sort()).toEqual(expected);
    expect(inExchange[0]!.visibleConversationIds).toEqual(
      expect.arrayContaining([bConv, exchange.id]),
    );
    expect(inExchange[0]!.visibleConversationIds).not.toContain(aConv);

    // 非委派 run：保持 run 自己的会话（B 的私聊）。
    const plain = await approvals.submitNonBlocking(
      { runId: 'run_plain', botId: b.id, conversationId: bConv, loopType: 'turn' },
      'environment',
      { needs: ['node'] },
      () => {},
    );
    expect(plain.conversationId).toBe(bConv);
    closeDatabase(db);
  });

  it('v1 存量轮（workingByRun 兜底）与更新轮重绑窗口同样落 A 的私聊', async () => {
    const db: SqliteDatabase = openDatabase({
      path: path.join(dir, 'main.db'),
      key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
    });
    runMigrations(db, migrationsUrl('main'));
    const clock = systemClock;
    const mainDb = createSqliteDatabase(db);
    const bots = new BotsService(mainDb, clock);
    const conversations = new ConversationsService(mainDb, clock);
    const messages = new MessagesService(mainDb, clock);
    const delegations = new DelegationsService(mainDb, clock);
    const logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };
    const runConversations = new Map<string, string>();
    const runs = {
      get: async (id: string) =>
        runConversations.has(id) ? ({ conversationId: runConversations.get(id)! } as never) : null,
      update: async () => null,
    };
    const approvals = new ApprovalsService({
      db: mainDb,
      clock,
      logger: logger as unknown as CoreLogger,
      paths: { home: dir } as unknown as Paths,
      homeDir: dir,
      messages,
      conversations,
      bots,
      runs: runs as never,
      secrets: { redact: (input: string) => input } as never,
      publish: () => {},
      notify: () => {},
      audit: () => {},
    });
    const a = await bots.create({ identity: { name: '甲' } });
    const b = await bots.create({ identity: { name: '乙' } });
    const aConv = (await conversations.openDirect(a.id)).conversation.id;
    const bConv = (await conversations.openDirect(b.id)).conversation.id;

    // v1 存量：无交换会话，代发消息在 B 的私聊里。
    const created = await delegations.create({
      fromBotId: a.id,
      toBotId: b.id,
      fromConversationId: aConv,
      taskText: '存量委派',
      depth: 1,
      fromRunId: null,
    });
    await delegations.transition(created.id, ['submitted'], 'working', {
      toConversationId: bConv,
      runId: 'run_legacy',
    });
    await approvals.setUserConversationResolver(async (identity: RunIdentity) => {
      if (identity.conversationId === null) return null;
      const delegation =
        (await delegations.byExchange(identity.conversationId)) ??
        (await delegations.workingByRun(identity.runId));
      return delegation?.fromConversationId ?? identity.conversationId;
    });
    await approvals.setConversationAudienceResolver(async (input) =>
      approvalAudienceOf({ runs, delegations }, input),
    );
    runConversations.set('run_legacy', bConv);
    const legacy = await approvals.submitNonBlocking(
      { runId: 'run_legacy', botId: b.id, conversationId: bConv, loopType: 'turn' },
      'environment',
      { needs: ['node'] },
      () => {},
    );
    expect(legacy.conversationId).toBe(aConv);
    expect((await messages.list(bConv)).filter((m) => m.kind === 'card')).toHaveLength(0);
    // v1 存量：交换会话不存在，卡仍要回到双方的用户私聊（audience 由 workingByRun 提供）。
    expect((await approvals.listVisibleIn(bConv)).map((row) => row.id)).toEqual([legacy.id]);
    expect((await approvals.listVisibleIn(aConv)).map((row) => row.id)).toEqual([legacy.id]);
    closeDatabase(db);
  });

  it('审批行很多时，pending 卡不会被别的会话积累的 200 条历史挤掉', async () => {
    const db: SqliteDatabase = openDatabase({
      path: path.join(dir, 'audience-limit.db'),
      key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
    });
    runMigrations(db, migrationsUrl('main'));
    const clock = systemClock;
    const mainDb = createSqliteDatabase(db);
    const bots = new BotsService(mainDb, clock);
    const conversations = new ConversationsService(mainDb, clock);
    const messages = new MessagesService(mainDb, clock);
    const delegations = new DelegationsService(mainDb, clock);
    const logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };
    const runConversations = new Map<string, string>();
    const runs = {
      get: async (id: string) =>
        runConversations.has(id) ? ({ conversationId: runConversations.get(id)! } as never) : null,
      update: async () => null,
    };
    const approvals = new ApprovalsService({
      db: mainDb,
      clock,
      logger: logger as unknown as CoreLogger,
      paths: { home: dir } as unknown as Paths,
      homeDir: dir,
      messages,
      conversations,
      bots,
      runs: runs as never,
      secrets: { redact: (input: string) => input } as never,
      publish: () => {},
      notify: () => {},
      audit: () => {},
    });
    const a = await bots.create({ identity: { name: '甲' } });
    const b = await bots.create({ identity: { name: '乙' } });
    const aConv = (await conversations.openDirect(a.id)).conversation.id;
    const bConv = (await conversations.openDirect(b.id)).conversation.id;
    const exchange = await conversations.openExchange(a.id, b.id);
    const created = await delegations.create({
      fromBotId: a.id,
      toBotId: b.id,
      fromConversationId: aConv,
      taskText: '需要审批的任务',
      depth: 1,
      fromRunId: null,
    });
    await delegations.patch(created.id, { exchangeConversationId: exchange.id });
    await delegations.transition(created.id, ['submitted'], 'working', {
      toConversationId: bConv,
      runId: 'run_b1',
    });
    await approvals.setUserConversationResolver(async (identity: RunIdentity) => {
      if (identity.conversationId === null) return null;
      const delegation =
        (await delegations.byExchange(identity.conversationId)) ??
        (await delegations.workingByRun(identity.runId));
      return delegation?.fromConversationId ?? identity.conversationId;
    });
    await approvals.setConversationAudienceResolver(async (input) =>
      approvalAudienceOf({ runs, delegations }, input),
    );
    runConversations.set('run_b1', exchange.id);

    const pending = await approvals.submitNonBlocking(
      { runId: 'run_b1', botId: b.id, conversationId: exchange.id, loopType: 'turn' },
      'environment',
      { needs: ['node'] },
      () => {},
    );
    // 别的会话里 210 条更新的已结束审批：旧实现「全局最新 200 再过滤」会把
    // 上面这张 pending 卡挤出窗口，用户在 A / B / 交换会话都看不到它。
    const insert = db.prepare(
      "insert into approvals (id, kind, bot_id, conversation_id, run_id, payload_json, status, decision_json, auto_approved, created_at) values (?, 'environment', ?, 'conv_filler', 'run_other', '{}', 'approved', null, 0, ?)",
    );
    for (let index = 0; index < 210; index += 1) {
      insert.run(`apr_filler_${index}`, b.id, clock.now() + 1000 + index);
    }
    for (const conversationId of [aConv, bConv, exchange.id]) {
      expect(
        (await approvals.listVisibleIn(conversationId)).some((row) => row.id === pending.id),
        conversationId,
      ).toBe(true);
    }
    // 另一端处理完、事件丢失时，reload 仍能拿到终态行把卡片收起。
    db.prepare('update approvals set status = ?, decided_at = ? where id = ?').run(
      'approved',
      clock.now() + 5000,
      pending.id,
    );
    expect(
      (await approvals.listVisibleIn(bConv)).find((row) => row.id === pending.id)?.status,
    ).toBe('approved');
    closeDatabase(db);
  });

  it('嵌套委派 A→B→C：C 的审批从 C 的对话一路带回到 A / B 的用户私聊', async () => {
    const db: SqliteDatabase = openDatabase({
      path: path.join(dir, 'audience-nested.db'),
      key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
    });
    runMigrations(db, migrationsUrl('main'));
    const clock = systemClock;
    const mainDb = createSqliteDatabase(db);
    const bots = new BotsService(mainDb, clock);
    const conversations = new ConversationsService(mainDb, clock);
    const messages = new MessagesService(mainDb, clock);
    const delegations = new DelegationsService(mainDb, clock);
    const logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };
    const runConversations = new Map<string, string>();
    const runs = {
      get: async (id: string) =>
        runConversations.has(id) ? ({ conversationId: runConversations.get(id)! } as never) : null,
      update: async () => null,
    };
    const approvals = new ApprovalsService({
      db: mainDb,
      clock,
      logger: logger as unknown as CoreLogger,
      paths: { home: dir } as unknown as Paths,
      homeDir: dir,
      messages,
      conversations,
      bots,
      runs: runs as never,
      secrets: { redact: (input: string) => input } as never,
      publish: () => {},
      notify: () => {},
      audit: () => {},
    });
    const a = await bots.create({ identity: { name: '甲' } });
    const b = await bots.create({ identity: { name: '乙' } });
    const c = await bots.create({ identity: { name: '丙' } });
    const aConv = (await conversations.openDirect(a.id)).conversation.id;
    const bConv = (await conversations.openDirect(b.id)).conversation.id;
    const cConv = (await conversations.openDirect(c.id)).conversation.id;
    const exchangeAb = await conversations.openExchange(a.id, b.id);
    const exchangeBc = await conversations.openExchange(b.id, c.id);
    // A→B：B 在交换会话 AB 里又把活转给 C，所以 B→C 的 from 是交换会话 AB。
    const ab = await delegations.create({
      fromBotId: a.id,
      toBotId: b.id,
      fromConversationId: aConv,
      taskText: 'A 交给 B',
      depth: 1,
      fromRunId: null,
    });
    await delegations.patch(ab.id, { exchangeConversationId: exchangeAb.id });
    await delegations.transition(ab.id, ['submitted'], 'working', {
      toConversationId: bConv,
      runId: 'run_b1',
    });
    const bc = await delegations.create({
      fromBotId: b.id,
      toBotId: c.id,
      fromConversationId: exchangeAb.id,
      taskText: 'B 交给 C',
      depth: 2,
      fromRunId: 'run_b1',
    });
    await delegations.patch(bc.id, { exchangeConversationId: exchangeBc.id });
    await delegations.transition(bc.id, ['submitted'], 'working', {
      toConversationId: cConv,
      runId: 'run_c1',
    });
    await approvals.setUserConversationResolver(async (identity: RunIdentity) => {
      if (identity.conversationId === null) return null;
      const delegation =
        (await delegations.byExchange(identity.conversationId)) ??
        (await delegations.workingByRun(identity.runId));
      return delegation?.fromConversationId ?? identity.conversationId;
    });
    await approvals.setConversationAudienceResolver(async (input) =>
      approvalAudienceOf({ runs, delegations }, input),
    );
    runConversations.set('run_b1', exchangeAb.id);
    runConversations.set('run_c1', exchangeBc.id);

    const fromC = await approvals.submitNonBlocking(
      { runId: 'run_c1', botId: c.id, conversationId: exchangeBc.id, loopType: 'turn' },
      'environment',
      { needs: ['node'] },
      () => {},
    );
    for (const conversationId of [aConv, bConv, cConv, exchangeAb.id, exchangeBc.id]) {
      expect(
        (await approvals.listVisibleIn(conversationId)).some((row) => row.id === fromC.id),
        conversationId,
      ).toBe(true);
    }
    closeDatabase(db);
  });
});
