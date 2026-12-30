import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { systemClock } from '../../src/infra/clock.js';
import { resolvePaths } from '../../src/infra/paths.js';
import { BotsService } from '../../src/domain/bots.js';
import { ConversationsService } from '../../src/domain/conversations.js';
import { MessagesService } from '../../src/domain/messages.js';
import { DelegationsService } from '../../src/domain/delegations.js';
import { JobsService } from '../../src/domain/jobs.js';
import { FileReadState } from '../../src/tools/fs-state.js';
import { buildResponseTools, type ResponseToolDeps } from '../../src/tools/index.js';
import { approvalAudienceOf } from '../../src/permissions/approval-audience.js';
import type { RunIdentity } from '../../src/agent/types.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import type { RunsService } from '../../src/domain/runs.js';
import {
  BOT_CHAT_MAX_CONSECUTIVE_HOPS,
  BOT_CHAT_MAX_SAME_SENDER_STREAK,
  DelegationHost,
} from '../../src/dispatch/delegation.js';
import { parseReflectionEntries, reflectionStepRunIds } from '../../src/memory/reflection.js';
import { MemoryService } from '../../src/memory/service.js';

const dir = mkdtempSync(path.join(tmpdir(), 'bot-direct-stage1-fixes-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const silentLogger = { warn() {}, info() {}, error() {}, debug() {} };

async function makeDomain() {
  const home = path.join(dir, `home-${Math.random().toString(36).slice(2)}`);
  mkdirSync(home, { recursive: true });
  const db: SqliteDatabase = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const mainDb = createSqliteDatabase(db);
  const bots = new BotsService(mainDb, systemClock);
  const conversations = new ConversationsService(mainDb, systemClock);
  const messages = new MessagesService(mainDb, systemClock);
  const delegations = new DelegationsService(mainDb, systemClock);
  const jobs = new JobsService(mainDb, systemClock);
  const a = await bots.create({ identity: { name: '甲', bio: '' } });
  const b = await bots.create({ identity: { name: '乙', bio: '' } });
  const aConv = (await conversations.openDirect(a.id)).conversation.id;
  const bConv = (await conversations.openDirect(b.id)).conversation.id;
  return { home, db, mainDb, bots, conversations, messages, delegations, jobs, a, b, aConv, bConv };
}

function toolDeps(
  messages: MessagesService,
  conversations: ConversationsService,
  principalId?: string | null,
  principalScoped = false,
): ResponseToolDeps {
  return {
    messages,
    conversations,
    attachments: {} as never,
    runs: {} as never,
    secrets: { redact: (text: string) => text },
    renderOptions: { selfBotId: null, timeZone: 'UTC', botNames: new Map() },
    gateway: {} as never,
    workspacePath: '/tmp/none',
    workdirPath: null,
    workdirs: {} as never,
    network: { mode: 'none', allowDomains: [] },
    fsState: new FileReadState(),
    onBotMessage: () => {},
    environment: {} as never,
    ...(principalId !== undefined ? { principalId } : {}),
    ...(principalScoped ? { principalScoped: true } : {}),
  } as unknown as ResponseToolDeps;
}

async function readTool(
  identity: RunIdentity,
  deps: ResponseToolDeps,
): Promise<{ execute: (p: Record<string, unknown>, ctx: never) => Promise<never> }> {
  const tools = await buildResponseTools({ identity, deps });
  const tool = tools.find((candidate) => candidate.name === 'get_messages_around');
  if (tool === undefined) throw new Error('get_messages_around not registered');
  return tool as never;
}

describe('独立主体跨对话读取：Bot 参与的任意对话，团队部署叠主体可访问性（fail-closed）', () => {
  it('单用户桌面：本 Bot 成员的配对会话都能读；团队成员只有本人可读自己的配对会话', async () => {
    const d = await makeDomain();
    const alicePair = await d.conversations.openPair(d.a.id, d.b.id, 'mbr_A');
    const singleUserPair = await d.conversations.openPair(d.a.id, d.b.id, null);
    for (const [pair, text] of [
      [alicePair, '爱丽丝的配对消息'],
      [singleUserPair, '单用户的配对消息'],
    ] as const) {
      await d.messages.append({
        conversationId: pair.id,
        senderType: 'bot',
        senderBotId: d.a.id,
        kind: 'text',
        text,
      });
    }
    const identity: RunIdentity = {
      runId: 'run_1',
      botId: d.a.id,
      conversationId: d.aConv,
      loopType: 'turn',
    };

    // 桌面单用户（无主体过滤）：本 Bot 参与的配对会话可读（含 owner-null）。
    const desktop = await readTool(identity, toolDeps(d.messages, d.conversations));
    for (const [pair, text] of [
      [alicePair, '爱丽丝的配对消息'],
      [singleUserPair, '单用户的配对消息'],
    ] as const) {
      const result = (await desktop.execute({ conversation_id: pair.id }, {} as never)) as {
        ok: boolean;
        content: string;
      };
      expect(result.ok).toBe(true);
      expect(result.content).toContain(text);
    }

    // 团队部署：同 principal（配对 owner）→ 允许。
    const asAlice = await readTool(identity, toolDeps(d.messages, d.conversations, 'mbr_A', true));
    const own = (await asAlice.execute({ conversation_id: alicePair.id }, {} as never)) as {
      ok: boolean;
      content: string;
    };
    expect(own.ok).toBe(true);
    expect(own.content).toContain('爱丽丝的配对消息');

    // 团队部署：同一 Bot 的另一主体 → 拒绝。
    const asBob = await readTool(identity, toolDeps(d.messages, d.conversations, 'mbr_B', true));
    const foreign = (await asBob.execute({ conversation_id: alicePair.id }, {} as never)) as {
      ok: boolean;
      errorCode?: string;
    };
    expect(foreign.ok).toBe(false);
    expect(foreign.errorCode).toBe('NOT_FOUND');

    // 团队部署：无主体的调用 fail-closed，配对会话一律不读。
    const anonymous = await readTool(
      identity,
      toolDeps(d.messages, d.conversations, undefined, true),
    );
    for (const pair of [alicePair, singleUserPair]) {
      const result = (await anonymous.execute({ conversation_id: pair.id }, {} as never)) as {
        ok: boolean;
        errorCode?: string;
      };
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('NOT_FOUND');
    }

    // 团队部署：owner 为空的本地配对会话（如项目组发起的纯 message_bot）
    // 对**参与该会话的 Bot** 按主体 fail-closed 放行（非参与 Bot 仍不可读）。
    const aliceSingle = (await asAlice.execute(
      { conversation_id: singleUserPair.id },
      {} as never,
    )) as { ok: boolean };
    expect(aliceSingle.ok).toBe(true);
  });
});

describe('D157 P2.1: approval audience for pair conversations', () => {
  it('a bot_chat run in a pair conversation widens to both participant direct chats and the pair', async () => {
    const d = await makeDomain();
    const c = await d.bots.create({ identity: { name: '丙', bio: '' } });
    const cConv = (await d.conversations.openDirect(c.id)).conversation.id;
    const pair = await d.conversations.openPair(d.a.id, d.b.id, null);
    const delegation = await d.delegations.create({
      fromBotId: d.a.id,
      toBotId: d.b.id,
      fromConversationId: d.aConv,
      taskText: '早先的委派',
      depth: 1,
      fromRunId: null,
    });
    await d.delegations.patch(delegation.id, { exchangeConversationId: pair.id });
    await d.delegations.transition(delegation.id, ['submitted'], 'working', {
      toConversationId: d.bConv,
      runId: 'run_delegated',
    });
    // Another delegation on the same shared pair: its issuer chat is unrelated
    // to the bot_chat wake and must stay out of the audience.
    const unrelated = await d.delegations.create({
      fromBotId: c.id,
      toBotId: d.b.id,
      fromConversationId: cConv,
      taskText: '丙的委派',
      depth: 1,
      fromRunId: null,
    });
    await d.delegations.patch(unrelated.id, { exchangeConversationId: pair.id });
    const runConversations = new Map<string, string>([
      ['run_delegated', pair.id],
      ['run_bot_chat', pair.id],
    ]);
    const runs = {
      get: async (id: string) =>
        runConversations.has(id)
          ? ({ conversationId: runConversations.get(id)!, originRunId: null } as never)
          : null,
    };
    const audience = await approvalAudienceOf(
      { runs, delegations: d.delegations, conversations: d.conversations },
      // bot_chat approval: its home is the executing bot's direct chat, its run
      // lives in the pair conversation and owns no delegation.
      { runId: 'run_bot_chat', conversationId: d.bConv },
    );
    // Both participants' user chats + the pair itself are visible.
    expect(audience).toEqual(expect.arrayContaining([d.aConv, d.bConv, pair.id]));
    // Never widened to an unrelated delegation's issuer / other chats.
    expect(audience).not.toContain(cConv);

    // Delegation-owned run still resolves its issuer chats.
    const delegated = await approvalAudienceOf(
      { runs, delegations: d.delegations, conversations: d.conversations },
      { runId: 'run_delegated', conversationId: d.aConv },
    );
    expect(delegated).toEqual(expect.arrayContaining([d.aConv, d.bConv, pair.id]));
  });

  it('pair audience is owner-bucketed and skips bots without a direct chat of their own', async () => {
    const d = await makeDomain();
    const c = await d.bots.create({ identity: { name: '丙', bio: '' } });
    // Owner P1: pair AB + both direct chats; owner P2: same pair in its own
    // bucket and its own direct chats (must never leak into P1's audience).
    const p1Pair = await d.conversations.openPair(d.a.id, d.b.id, 'mbr_p1');
    const p1A = (await d.conversations.openDirect(d.a.id, { ownerPrincipalId: 'mbr_p1' }))
      .conversation.id;
    const p1B = (await d.conversations.openDirect(d.b.id, { ownerPrincipalId: 'mbr_p1' }))
      .conversation.id;
    const p2Pair = await d.conversations.openPair(d.a.id, d.b.id, 'mbr_p2');
    const p2A = (await d.conversations.openDirect(d.a.id, { ownerPrincipalId: 'mbr_p2' }))
      .conversation.id;
    const p2B = (await d.conversations.openDirect(d.b.id, { ownerPrincipalId: 'mbr_p2' }))
      .conversation.id;
    const runs = {
      get: async (id: string) =>
        id === 'run_p1' ? ({ conversationId: p1Pair.id, originRunId: null } as never) : null,
    };
    const audience = await approvalAudienceOf(
      { runs, delegations: d.delegations, conversations: d.conversations },
      { runId: 'run_p1', conversationId: p1B },
    );
    expect(audience).toEqual(expect.arrayContaining([p1A, p1B, p1Pair.id]));
    expect(audience).not.toContain(p2Pair.id);
    expect(audience).not.toContain(p2A);
    expect(audience).not.toContain(p2B);

    // Pair B↔C under owner null (desktop bucket): C never chatted with the user
    // — no direct chat is created, the audience just keeps B + the pair.
    const pairBC = await d.conversations.openPair(d.b.id, c.id, null);
    const before = (await d.conversations.listDirectByBot(c.id)).length;
    const bcAudience = await approvalAudienceOf(
      {
        runs: {
          get: async (id: string) =>
            id === 'run_bc' ? ({ conversationId: pairBC.id, originRunId: null } as never) : null,
        },
        delegations: d.delegations,
        conversations: d.conversations,
      },
      { runId: 'run_bc', conversationId: d.bConv },
    );
    expect(bcAudience).toEqual(expect.arrayContaining([d.bConv, pairBC.id]));
    expect((await d.conversations.listDirectByBot(c.id)).length).toBe(before);
  });

  it('remote (hidden) pair conversations do not widen to local direct chats', async () => {
    const d = await makeDomain();
    const remotePair = await d.conversations.openPair(
      d.a.id,
      d.b.id,
      null,
      d.mainDb,
      'inbound:mbr',
    );
    const audience = await approvalAudienceOf(
      {
        runs: {
          get: async (id: string) =>
            id === 'run_remote'
              ? ({ conversationId: remotePair.id, originRunId: null } as never)
              : null,
        },
        delegations: d.delegations,
        conversations: d.conversations,
      },
      { runId: 'run_remote', conversationId: d.bConv },
    );
    expect(audience).toEqual(expect.arrayContaining([d.bConv, remotePair.id]));
    expect(audience).not.toContain(d.aConv);
  });

  it('nested delegation chain landing on a pair conversation widens to both participants direct chats', async () => {
    const d = await makeDomain();
    const c = await d.bots.create({ identity: { name: '丙', bio: '' } });
    const cConv = (await d.conversations.openDirect(c.id)).conversation.id;
    const pairAB = await d.conversations.openPair(d.a.id, d.b.id, null);
    const pairBC = await d.conversations.openPair(d.b.id, c.id, null);
    // B's run lives in pair AB (nested chain: C's approval reaches pair AB).
    const bc = await d.delegations.create({
      fromBotId: d.b.id,
      toBotId: c.id,
      fromConversationId: pairAB.id,
      taskText: 'B 交给 C',
      depth: 2,
      fromRunId: 'run_b',
    });
    await d.delegations.patch(bc.id, { exchangeConversationId: pairBC.id });
    await d.delegations.transition(bc.id, ['submitted'], 'working', {
      toConversationId: cConv,
      runId: 'run_c',
    });
    const runConversations = new Map<string, string>([
      ['run_c', pairBC.id],
      ['run_b', pairAB.id],
    ]);
    const runs = {
      get: async (id: string) =>
        runConversations.has(id)
          ? ({ conversationId: runConversations.get(id)!, originRunId: null } as never)
          : null,
    };
    const audience = await approvalAudienceOf(
      { runs, delegations: d.delegations, conversations: d.conversations },
      { runId: 'run_c', conversationId: cConv },
    );
    expect(audience).toEqual(
      expect.arrayContaining([d.aConv, d.bConv, cConv, pairAB.id, pairBC.id]),
    );
  });

  it('a plain direct-chat approval keeps the legacy audience and never queries direct chats', async () => {
    const d = await makeDomain();
    let listCalls = 0;
    const audience = await approvalAudienceOf(
      {
        runs: {
          get: async (id: string) =>
            id === 'run_plain' ? ({ conversationId: d.aConv, originRunId: null } as never) : null,
        },
        delegations: d.delegations,
        conversations: {
          get: (id: string) => d.conversations.get(id),
          listDirectByBot: async (botId: string) => {
            listCalls += 1;
            return d.conversations.listDirectByBot(botId);
          },
        },
      },
      { runId: 'run_plain', conversationId: d.aConv },
    );
    expect(audience).toEqual([d.aConv]);
    expect(listCalls).toBe(0);
  });

  it('legacy (non-pair) exchange conversations still fall back to byExchange when the run is gone', async () => {
    const d = await makeDomain();
    const legacyId = 'conv_legacy_exchange';
    await d.mainDb
      .prepare(
        "insert into conversations (id, type, from_bot_id, to_bot_id, created_at) values (?, 'bot_direct', ?, ?, ?)",
      )
      .run(legacyId, d.a.id, d.b.id, 500);
    const delegation = await d.delegations.create({
      fromBotId: d.a.id,
      toBotId: d.b.id,
      fromConversationId: d.aConv,
      taskText: '遗留委派',
      depth: 1,
      fromRunId: null,
    });
    await d.delegations.patch(delegation.id, { exchangeConversationId: legacyId });
    await d.delegations.transition(delegation.id, ['submitted'], 'working', {
      toConversationId: d.bConv,
      runId: 'run_legacy',
    });
    const runs = { get: async () => null };
    const audience = await approvalAudienceOf(
      { runs, delegations: d.delegations, conversations: d.conversations },
      { runId: null, conversationId: legacyId },
    );
    expect(audience).toEqual(expect.arrayContaining([legacyId, d.aConv, d.bConv]));
  });
});

describe('D157 P2.2: pair reflection carries no private process', () => {
  it('keeps the pairReflection marker and excludes those entries from execution steps', () => {
    const entries = parseReflectionEntries({
      entries: [
        {
          runId: 'run_own',
          triggerMessageIds: ['msg_1'],
          batchId: 'batch_1',
          continuedFromRunIds: ['run_prev'],
        },
        {
          runId: 'run_peer',
          triggerMessageIds: ['msg_2'],
          batchId: 'batch_2',
          principalId: 'mbr_A',
          pairReflection: true,
        },
      ],
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]!.pairReflection).toBeUndefined();
    expect(entries[1]!.pairReflection).toBe(true);
    // Only the bot's own runs contribute private steps; the peer reflection
    // gets the shared dialogue only.
    expect(reflectionStepRunIds(entries)).toEqual(['run_own']);
    expect(reflectionStepRunIds([{ runId: 'run_peer', pairReflection: true }])).toEqual([]);
  });

  it('pair reflections debounce on their own key and never merge with the bot’s own turns', async () => {
    const d = await makeDomain();
    const memory = new MemoryService({
      paths: resolvePaths(d.home),
      provider: {} as never,
      mainDb: d.mainDb,
      runsDb: {} as never,
      clock: systemClock,
      logger: silentLogger as unknown as CoreLogger,
      settings: {} as never,
      secrets: {} as never,
      bots: {} as never,
      conversations: {} as never,
      messages: {} as never,
      jobs: d.jobs,
      runs: {} as never,
      timeZone: 'UTC',
      reflectionDebounceMs: 60_000,
    } as never);
    const pair = await d.conversations.openPair(d.a.id, d.b.id, null);
    await memory.registerReflection({
      runId: 'run_own',
      botId: d.a.id,
      conversationId: pair.id,
      triggerMessageIds: ['msg_1'],
      batchId: 'batch_1',
      kind: 'turn',
    });
    await memory.registerReflection({
      runId: 'run_peer',
      botId: d.a.id,
      conversationId: pair.id,
      triggerMessageIds: ['msg_2'],
      batchId: 'batch_2',
      kind: 'turn',
      pairReflection: true,
    });
    const rows = (await d.mainDb
      .prepare(
        "select dedupe_key, payload_json from jobs where type = 'reflection' order by dedupe_key",
      )
      .all()) as Array<{ dedupe_key: string; payload_json: string }>;
    expect(rows.map((row) => row.dedupe_key).sort()).toEqual(
      [
        `reflection_debounce:${d.a.id}:${pair.id}`,
        `reflection_debounce:pair:${d.a.id}:${pair.id}`,
      ].sort(),
    );
    const ownJob = rows.find(
      (row) => row.dedupe_key === `reflection_debounce:${d.a.id}:${pair.id}`,
    )!;
    const pairJob = rows.find(
      (row) => row.dedupe_key === `reflection_debounce:pair:${d.a.id}:${pair.id}`,
    )!;
    expect(ownJob.payload_json).not.toContain('pairReflection');
    expect(pairJob.payload_json).toContain('"pairReflection":true');
  });
});

describe('D157 P2.3: message_bot circuit breaker is direction-aware', () => {
  async function makeHostRig() {
    const d = await makeDomain();
    const turnRuns = new Map<string, unknown>();
    let runCounter = 0;
    const runs = {
      get: (id: string) => turnRuns.get(id) ?? null,
      listTasks: () => [],
      stepsFor: async () => [],
    } as unknown as RunsService;
    const delivered: Array<{ botId: string; conversationId: string }> = [];
    const host = new DelegationHost({
      delegations: d.delegations,
      bots: d.bots,
      conversations: d.conversations,
      messages: d.messages,
      runs,
      jobs: d.jobs,
      db: d.mainDb,
      clock: systemClock,
      timeZone: 'UTC',
      logger: silentLogger as unknown as CoreLogger,
      publish: () => {},
      isMailboxIdle: () => true,
      deliverToBot: async (input) => {
        delivered.push({ botId: input.botId, conversationId: input.conversationId });
        runCounter += 1;
        return `run_b${runCounter}`;
      },
      injectTask: () => {},
      cancelRun: () => {},
      cancelTask: () => {},
      deliverEvent: () => {},
      deliverRelay: async () => 'accepted' as const,
    });
    const identity = (runId: string, botId: string, conversationId: string): RunIdentity => ({
      runId,
      botId,
      conversationId,
      loopType: 'turn',
    });
    return { ...d, host, delivered, identity };
  }

  it('one bot sending a burst does not trip the round-trip breaker; its own cap applies', async () => {
    const rig = await makeHostRig();
    const fromA = rig.identity('run_a1', rig.a.id, rig.aConv);
    for (let index = 0; index < BOT_CHAT_MAX_SAME_SENDER_STREAK; index += 1) {
      const sent = await rig.host.messageBot(fromA, {
        botId: rig.b.id,
        message: `连发 ${index}`,
      });
      expect(sent.ok, `message ${index}`).toBe(true);
    }
    // The alternating counter never moved (never a direction change).
    const pair = await rig.conversations.findPair(rig.a.id, rig.b.id);
    const state = rig.db
      .prepare('select consecutive_hops from bot_chat_state where pair_key = ?')
      .get(pair!.pairKey) as { consecutive_hops: number } | undefined;
    expect(state?.consecutive_hops).toBe(1);

    // One more in the same direction hits the same-sender cap.
    const blocked = await rig.host.messageBot(fromA, { botId: rig.b.id, message: '超限' });
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain('暂停');
    expect(rig.delivered).toHaveLength(BOT_CHAT_MAX_SAME_SENDER_STREAK);

    // The pause notice breaks the same-sender streak; after the cooldown a
    // further message is accepted again.
    rig.db
      .prepare('update bot_chat_state set paused_until = ? where pair_key = ?')
      .run(Date.now() - 1000, pair!.pairKey);
    const again = await rig.host.messageBot(fromA, { botId: rig.b.id, message: '恢复' });
    expect(again.ok).toBe(true);
  });

  it('a normal alternating conversation is allowed up to the limit; a ping-pong loop trips it', async () => {
    const rig = await makeHostRig();
    const fromA = rig.identity('run_a1', rig.a.id, rig.aConv);
    const fromB = rig.identity('run_b1', rig.b.id, rig.bConv);
    const first = await rig.host.messageBot(fromA, { botId: rig.b.id, message: '开始' });
    expect(first.ok).toBe(true);
    for (let index = 1; index < BOT_CHAT_MAX_CONSECUTIVE_HOPS; index += 1) {
      const bSpeaker = index % 2 === 1;
      const sent = await rig.host.messageBot(bSpeaker ? fromB : fromA, {
        botId: bSpeaker ? rig.a.id : rig.b.id,
        message: `往返 ${index}`,
      });
      expect(sent.ok, `turn ${index}`).toBe(true);
    }
    // The next direction switch exceeds the alternating limit.
    const blocked = await rig.host.messageBot(fromA, { botId: rig.b.id, message: '刷屏' });
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain('暂停');
    expect(rig.delivered).toHaveLength(BOT_CHAT_MAX_CONSECUTIVE_HOPS);

    // A same-direction follow-up after a peer reply does not add to the
    // round-trip counter: reset the pause, let the peer reply, then A bursts.
    const pair = await rig.conversations.findPair(rig.a.id, rig.b.id);
    rig.db
      .prepare(
        'update bot_chat_state set paused_until = ?, consecutive_hops = 0 where pair_key = ?',
      )
      .run(Date.now() - 1000, pair!.pairKey);
    const reply = await rig.host.messageBot(fromB, { botId: rig.a.id, message: '收到' });
    expect(reply.ok).toBe(true);
    for (let index = 0; index < 3; index += 1) {
      const burst = await rig.host.messageBot(fromA, { botId: rig.b.id, message: `补充 ${index}` });
      expect(burst.ok).toBe(true);
    }
  });
});
