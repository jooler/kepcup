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
import { ApprovalsService } from '../../src/permissions/approvals.js';
import { approvalAudienceProjectionOf } from '../../src/permissions/approval-audience.js';
import type { RunIdentity } from '../../src/agent/types.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import type { Paths } from '../../src/infra/paths.js';

const root = mkdtempSync(path.join(tmpdir(), 'approval-event-source-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

let seq = 0;

async function makeRig() {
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
  const events: Array<{ event: string; payload: unknown }> = [];
  const runConversations = new Map<string, string>();
  const runs = {
    get: async (id: string) =>
      runConversations.has(id)
        ? ({ id, conversationId: runConversations.get(id)!, originRunId: null } as never)
        : null,
    update: async () => null,
  };
  const logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };
  const approvals = new ApprovalsService({
    db: mainDb,
    clock: systemClock,
    logger: logger as unknown as CoreLogger,
    paths: { home } as unknown as Paths,
    homeDir: home,
    messages,
    conversations,
    bots,
    runs: runs as never,
    secrets: { redact: (input: string) => input } as never,
    publish: (event: string, payload: unknown) => events.push({ event, payload }),
    notify: () => {},
    audit: () => {},
  });
  await approvals.setConversationAudienceResolver(async (input) =>
    approvalAudienceProjectionOf({ runs, delegations, conversations, bots }, input),
  );
  return {
    mainDb,
    bots,
    conversations,
    messages,
    delegations,
    approvals,
    events,
    runs,
    a,
    b,
    aConv,
    bConv,
    runConversations,
  };
}

describe('审批事件携带来源对话', () => {
  it('approval.created / approval.resolved 都带 sourceConversation（Bot 间对话）', async () => {
    const rig = await makeRig();
    const pair = await rig.conversations.openPair(rig.a.id, rig.b.id, null);
    rig.runConversations.set('run_chat', pair.id);
    const identity: RunIdentity = {
      runId: 'run_chat',
      botId: rig.b.id,
      conversationId: rig.bConv,
      loopType: 'turn',
    };
    const approval = await rig.approvals.submitNonBlocking(
      identity,
      'environment',
      { needs: ['node'] },
      () => {},
    );
    const created = rig.events.find((entry) => entry.event === 'approval.created');
    expect(created).toBeDefined();
    const createdApproval = (created!.payload as { approval: { sourceConversation?: unknown } })
      .approval;
    expect(createdApproval.sourceConversation).toEqual({
      conversationId: pair.id,
      participants: expect.arrayContaining([
        { botId: rig.a.id, name: '甲' },
        { botId: rig.b.id, name: '乙' },
      ]),
    });

    await rig.approvals.decide(approval.id, true);
    const resolved = rig.events.find((entry) => entry.event === 'approval.resolved');
    expect(resolved).toBeDefined();
    const resolvedApproval = (resolved!.payload as { approval: { sourceConversation?: unknown } })
      .approval;
    expect(resolvedApproval.sourceConversation).toEqual({
      conversationId: pair.id,
      participants: expect.arrayContaining([
        { botId: rig.a.id, name: '甲' },
        { botId: rig.b.id, name: '乙' },
      ]),
    });
  });

  it('入站远程委派的审批不附来源对话（远端 fromConversationId 不进本地受众）', async () => {
    const rig = await makeRig();
    const created = await rig.delegations.create({
      fromBotId: 'bot_remote',
      toBotId: rig.b.id,
      fromConversationId: 'conv_remote_side',
      taskText: '远端任务',
      depth: 1,
      fromRunId: null,
      remoteDirection: 'inbound',
      remoteServerId: 'srv_a',
      remotePeerName: '远端甲',
      remoteDelegationId: 'req_remote_1',
    });
    const pair = await rig.conversations.openPair(
      'bot_remote',
      rig.b.id,
      null,
      undefined,
      'inbound:srv_a',
    );
    await rig.delegations.patch(created.id, { exchangeConversationId: pair.id });
    await rig.delegations.transition(created.id, ['submitted'], 'working', {
      toConversationId: rig.bConv,
      runId: 'run_inbound',
    });
    rig.runConversations.set('run_inbound', pair.id);
    const identity: RunIdentity = {
      runId: 'run_inbound',
      botId: rig.b.id,
      conversationId: rig.bConv,
      loopType: 'turn',
    };
    await rig.approvals.submitNonBlocking(identity, 'environment', { needs: ['node'] }, () => {});
    const event = rig.events.find((entry) => entry.event === 'approval.created')!;
    const approval = (event.payload as { approval: { sourceConversation?: unknown } }).approval;
    expect(approval.sourceConversation).toBeUndefined();
  });
});
