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
import { BotsService } from '../../src/domain/bots.js';
import { ConversationsService } from '../../src/domain/conversations.js';
import { MessagesService } from '../../src/domain/messages.js';
import { DelegationsService } from '../../src/domain/delegations.js';
import { approvalAudienceProjectionOf } from '../../src/permissions/approval-audience.js';

const root = mkdtempSync(path.join(tmpdir(), 'approval-source-projection-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

let seq = 0;
async function makeDomain() {
  const home = path.join(root, `d${seq++}`);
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
  const a = await bots.create({ identity: { name: '甲', bio: '' } });
  const b = await bots.create({ identity: { name: '乙', bio: '' } });
  const aConv = (await conversations.openDirect(a.id)).conversation.id;
  const bConv = (await conversations.openDirect(b.id)).conversation.id;
  return { db, mainDb, bots, conversations, messages, delegations, a, b, aConv, bConv };
}

describe('approvalAudienceProjectionOf: Bot↔Bot source conversation', () => {
  it('attaches the pair conversation and both participant names for a bot_chat run in a pair', async () => {
    const d = await makeDomain();
    const pair = await d.conversations.openPair(d.a.id, d.b.id, null);
    const runs = {
      get: async (id: string) =>
        id === 'run_chat' ? ({ conversationId: pair.id, originRunId: null } as never) : null,
    };
    const projection = await approvalAudienceProjectionOf(
      { runs, delegations: d.delegations, conversations: d.conversations, bots: d.bots },
      { runId: 'run_chat', conversationId: d.bConv },
    );
    expect(projection.conversationIds).toEqual(expect.arrayContaining([d.aConv, d.bConv, pair.id]));
    expect(projection.sourceConversation?.conversationId).toBe(pair.id);
    expect(projection.sourceConversation?.participants).toHaveLength(2);
    expect(projection.sourceConversation?.participants).toEqual(
      expect.arrayContaining([
        { botId: d.a.id, name: '甲' },
        { botId: d.b.id, name: '乙' },
      ]),
    );
  });

  it('leaves a plain direct-chat approval without any source conversation', async () => {
    const d = await makeDomain();
    const runs = {
      get: async (id: string) =>
        id === 'run_plain' ? ({ conversationId: d.aConv, originRunId: null } as never) : null,
    };
    const projection = await approvalAudienceProjectionOf(
      { runs, delegations: d.delegations, conversations: d.conversations, bots: d.bots },
      { runId: 'run_plain', conversationId: d.aConv },
    );
    expect(projection.conversationIds).toEqual([d.aConv]);
    expect(projection.sourceConversation).toBeUndefined();
  });

  it('picks the nearest pair conversation for a nested delegation chain and resolves its names', async () => {
    const d = await makeDomain();
    const c = await d.bots.create({ identity: { name: '丙', bio: '' } });
    const cConv = (await d.conversations.openDirect(c.id)).conversation.id;
    const pairAB = await d.conversations.openPair(d.a.id, d.b.id, null);
    const pairBC = await d.conversations.openPair(d.b.id, c.id, null);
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
    const projection = await approvalAudienceProjectionOf(
      { runs, delegations: d.delegations, conversations: d.conversations, bots: d.bots },
      { runId: 'run_c', conversationId: cConv },
    );
    expect(projection.sourceConversation?.conversationId).toBe(pairBC.id);
    expect(projection.sourceConversation?.participants).toEqual(
      expect.arrayContaining([
        { botId: d.b.id, name: '乙' },
        { botId: c.id, name: '丙' },
      ]),
    );
  });

  it('falls back to the legacy non-pair exchange conversation when no pair key exists', async () => {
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
    const projection = await approvalAudienceProjectionOf(
      {
        runs: { get: async () => null },
        delegations: d.delegations,
        conversations: d.conversations,
        bots: d.bots,
      },
      { runId: null, conversationId: legacyId },
    );
    expect(projection.conversationIds).toEqual(
      expect.arrayContaining([legacyId, d.aConv, d.bConv]),
    );
    expect(projection.sourceConversation).toEqual({
      conversationId: legacyId,
      participants: expect.arrayContaining([
        { botId: d.a.id, name: '甲' },
        { botId: d.b.id, name: '乙' },
      ]),
    });
  });

  it('keeps remote-scoped pair conversations without a source (safe default)', async () => {
    const d = await makeDomain();
    const remotePair = await d.conversations.openPair(
      d.a.id,
      d.b.id,
      null,
      d.mainDb,
      'inbound:mbr',
    );
    const projection = await approvalAudienceProjectionOf(
      {
        runs: {
          get: async (id: string) =>
            id === 'run_remote'
              ? ({ conversationId: remotePair.id, originRunId: null } as never)
              : null,
        },
        delegations: d.delegations,
        conversations: d.conversations,
        bots: d.bots,
      },
      { runId: 'run_remote', conversationId: d.bConv },
    );
    expect(projection.sourceConversation).toBeUndefined();
  });

  it('still reports bot ids when the name lookup fails', async () => {
    const d = await makeDomain();
    const pair = await d.conversations.openPair(d.a.id, d.b.id, null);
    const projection = await approvalAudienceProjectionOf(
      {
        runs: {
          get: async (id: string) =>
            id === 'run_chat' ? ({ conversationId: pair.id, originRunId: null } as never) : null,
        },
        delegations: d.delegations,
        conversations: d.conversations,
        bots: {
          get: async () => {
            throw new Error('lookup failed');
          },
        },
      },
      { runId: 'run_chat', conversationId: d.bConv },
    );
    expect(projection.sourceConversation?.conversationId).toBe(pair.id);
    expect(projection.sourceConversation?.participants).toHaveLength(2);
    expect(
      projection.sourceConversation?.participants.map((participant) => participant.botId),
    ).toEqual(expect.arrayContaining([d.a.id, d.b.id]));
    expect(
      projection.sourceConversation?.participants.every(
        (participant) => participant.name === undefined,
      ),
    ).toBe(true);
  });
});
