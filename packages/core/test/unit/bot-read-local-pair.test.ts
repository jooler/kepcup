import { mkdtempSync, rmSync } from 'node:fs';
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
import { DelegationsService } from '../../src/domain/delegations.js';
import { resolveBotReadableConversation } from '../../src/tools/conversation-access.js';

const dir = mkdtempSync(path.join(tmpdir(), 'bot-read-local-pair-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const db: SqliteDatabase = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const mainDb = createSqliteDatabase(db);
  const bots = new BotsService(mainDb, systemClock);
  const conversations = new ConversationsService(mainDb, systemClock);
  const delegations = new DelegationsService(mainDb, systemClock);
  const a = await bots.create({ identity: { name: '甲' } });
  const b = await bots.create({ identity: { name: '乙' } });
  const c = await bots.create({ identity: { name: '丙' } });
  return { mainDb, bots, conversations, delegations, a, b, c };
}

/**
 * 团队多成员部署（principalScoped）下，本地（非 `|remote:`）配对会话按归属主体 /
 * 委派来源隔离：owner 为空的旧行为不再对任意主体放行；由项目组发起的配对会话
 * 创建时记录发起者主体（owner），旧的 owner-null 行只按委派源会话放行。
 * 隐藏远端配对仍按主体收口（不可放宽）。
 */
describe('团队多成员部署：本地配对会话按归属主体 / 来源收口', () => {
  it('owner 为空且无委派来源的本地配对会话不再对任意主体放行（fail-closed）', async () => {
    const rig = await setup();
    const localPair = await rig.conversations.openPair(rig.a.id, rig.b.id, null);
    expect(localPair.ownerPrincipalId ?? null).toBeNull();
    expect(localPair.pairKey ?? '').not.toContain('|remote:');

    // TS 侧判定（调用方已核验成员资格）。
    expect(await rig.conversations.accessibleByForBotRead(localPair.id, 'm1')).toBe(false);
    expect(
      await resolveBotReadableConversation({
        conversationId: localPair.id,
        botId: rig.a.id,
        deps: {
          conversations: rig.conversations,
          principalId: 'm1',
          principalScoped: true,
        },
      }),
    ).toBeNull();
    // SQL 侧（list_my_conversations / runs 过滤）同一口径。
    const listed = (await rig.conversations.listReadableForBot(rig.a.id, 'm1')).map((c) => c.id);
    expect(listed).not.toContain(localPair.id);
    const ids = await rig.conversations.readableConversationIdsForBot(rig.a.id, 'm1');
    expect(ids).not.toContain(localPair.id);
  });

  it('owner 为空的本地配对会话按委派来源会话放行：直接会话 owner 或项目组在册成员', async () => {
    const rig = await setup();
    const directPair = await rig.conversations.openPair(rig.a.id, rig.b.id, null);
    const m1Direct = (await rig.conversations.openDirect(rig.a.id, { ownerPrincipalId: 'm1' }))
      .conversation.id;
    const directDelegation = await rig.delegations.create({
      fromBotId: rig.a.id,
      toBotId: rig.b.id,
      fromConversationId: m1Direct,
      taskText: 'm1 的委派',
      depth: 1,
      fromRunId: null,
    });
    await rig.delegations.patch(directDelegation.id, { exchangeConversationId: directPair.id });
    expect(await rig.conversations.accessibleByForBotRead(directPair.id, 'm1')).toBe(true);
    expect(await rig.conversations.accessibleByForBotRead(directPair.id, 'm2')).toBe(false);
    const body = await resolveBotReadableConversation({
      conversationId: directPair.id,
      botId: rig.a.id,
      deps: { conversations: rig.conversations, principalId: 'm1', principalScoped: true },
    });
    expect(body?.id).toBe(directPair.id);
    expect(await rig.conversations.readableConversationIdsForBot(rig.a.id, 'm2')).not.toContain(
      directPair.id,
    );
    expect(
      await resolveBotReadableConversation({
        conversationId: directPair.id,
        botId: rig.c.id,
        deps: { conversations: rig.conversations, principalId: 'm1', principalScoped: true },
      }),
    ).toBeNull();

    // 项目组来源：owner 为空，只在该项目组在册的主体可读。
    const projectId = 'conv_proj_pair_read';
    const projectPair = await rig.conversations.openPair(rig.a.id, rig.c.id, null);
    await rig.mainDb
      .prepare(
        'insert into conversations (id, type, title, lead_bot_id, created_at) values (?, ?, ?, ?, ?)',
      )
      .run(projectId, 'project', '项目', rig.a.id, 1_000);
    await rig.mainDb
      .prepare(
        'insert into conversation_principals (conversation_id, principal_id, role, joined_at) values (?, ?, ?, ?)',
      )
      .run(projectId, 'm1', 'member', 1_000);
    const projectDelegation = await rig.delegations.create({
      fromBotId: rig.a.id,
      toBotId: rig.c.id,
      fromConversationId: projectId,
      taskText: '项目委派',
      depth: 1,
      fromRunId: null,
    });
    await rig.delegations.patch(projectDelegation.id, {
      exchangeConversationId: projectPair.id,
    });
    expect(await rig.conversations.accessibleByForBotRead(projectPair.id, 'm1')).toBe(true);
    expect(await rig.conversations.accessibleByForBotRead(projectPair.id, 'm2')).toBe(false);
  });

  it('owner 非空的本地配对会话仍保持 owner 隔离（另一主体不可读）', async () => {
    const rig = await setup();
    const ownedPair = await rig.conversations.openPair(rig.a.id, rig.b.id, 'm1');
    expect(ownedPair.ownerPrincipalId).toBe('m1');
    expect(await rig.conversations.accessibleByForBotRead(ownedPair.id, 'm1')).toBe(true);
    expect(await rig.conversations.accessibleByForBotRead(ownedPair.id, 'm2')).toBe(false);
    expect(await rig.conversations.readableConversationIdsForBot(rig.a.id, 'm2')).not.toContain(
      ownedPair.id,
    );
    expect(
      await resolveBotReadableConversation({
        conversationId: ownedPair.id,
        botId: rig.a.id,
        deps: {
          conversations: rig.conversations,
          principalId: 'm2',
          principalScoped: true,
        },
      }),
    ).toBeNull();
  });

  it('隐藏远端配对会话仍按主体收口：匹配主体可读，其它主体不可读', async () => {
    const rig = await setup();
    const remotePair = await rig.conversations.openPair(
      rig.b.id,
      rig.a.id,
      null,
      undefined,
      'local:m1',
    );
    expect(remotePair.pairKey ?? '').toContain('|remote:local:m1');
    expect(await rig.conversations.accessibleByForBotRead(remotePair.id, 'm1')).toBe(true);
    expect(await rig.conversations.accessibleByForBotRead(remotePair.id, 'm2')).toBe(false);
    const m1 = await rig.conversations.readableConversationIdsForBot(rig.a.id, 'm1');
    expect(m1).toContain(remotePair.id);
    const m2 = await rig.conversations.readableConversationIdsForBot(rig.a.id, 'm2');
    expect(m2).not.toContain(remotePair.id);
    expect(
      await resolveBotReadableConversation({
        conversationId: remotePair.id,
        botId: rig.a.id,
        deps: {
          conversations: rig.conversations,
          principalId: 'm2',
          principalScoped: true,
        },
      }),
    ).toBeNull();
  });
});
