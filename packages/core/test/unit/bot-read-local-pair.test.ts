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
  const a = await bots.create({ identity: { name: '甲' } });
  const b = await bots.create({ identity: { name: '乙' } });
  const c = await bots.create({ identity: { name: '丙' } });
  return { mainDb, bots, conversations, a, b, c };
}

/**
 * 团队多成员部署（principalScoped）下，本地（非 `|remote:`）配对会话对参与 Bot
 * 可读：项目组发起的纯 `message_bot` 配对会话 owner 为空且没有委派行，旧规则
 * 会让参与 Bot 的跨对话读取 / list_my_conversations / runs 过滤都看不到它。
 * 隐藏远端配对仍按主体收口（不可放宽）。
 */
describe('团队多成员部署：本地配对会话对参与 Bot 可读', () => {
  it('owner 为空且无委派行的本地配对会话：参与 Bot 可读（TS 与 SQL 一致），非参与 Bot 不可读', async () => {
    const rig = await setup();
    const localPair = await rig.conversations.openPair(rig.a.id, rig.b.id, null);
    expect(localPair.ownerPrincipalId ?? null).toBeNull();
    expect(localPair.pairKey ?? '').not.toContain('|remote:');

    // TS 侧判定（调用方已核验成员资格）。
    expect(await rig.conversations.accessibleByForBotRead(localPair.id, 'm1')).toBe(true);
    const readable = await resolveBotReadableConversation({
      conversationId: localPair.id,
      botId: rig.a.id,
      deps: {
        conversations: rig.conversations,
        principalId: 'm1',
        principalScoped: true,
      },
    });
    expect(readable?.id).toBe(localPair.id);
    // 非参与 Bot（即使主体非空）不可读：成员资格 fail-closed。
    expect(
      await resolveBotReadableConversation({
        conversationId: localPair.id,
        botId: rig.c.id,
        deps: {
          conversations: rig.conversations,
          principalId: 'm1',
          principalScoped: true,
        },
      }),
    ).toBeNull();
    // 主体为空 fail-closed。
    expect(
      await resolveBotReadableConversation({
        conversationId: localPair.id,
        botId: rig.a.id,
        deps: { conversations: rig.conversations, principalId: null, principalScoped: true },
      }),
    ).toBeNull();

    // SQL 侧（list_my_conversations / runs 过滤）同一口径。
    const listed = (await rig.conversations.listReadableForBot(rig.a.id, 'm1')).map((c) => c.id);
    expect(listed).toContain(localPair.id);
    const ids = await rig.conversations.readableConversationIdsForBot(rig.a.id, 'm1');
    expect(ids).toContain(localPair.id);
    const cIds = await rig.conversations.readableConversationIdsForBot(rig.c.id, 'm1');
    expect(cIds).not.toContain(localPair.id);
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
