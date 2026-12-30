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
import { MessagesService } from '../../src/domain/messages.js';
import { FileReadState } from '../../src/tools/fs-state.js';
import { buildResponseTools, type ResponseToolDeps } from '../../src/tools/index.js';
import type { RunIdentity } from '../../src/agent/types.js';

const dir = mkdtempSync(path.join(tmpdir(), 'pair-readback-'));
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
  const messages = new MessagesService(mainDb, systemClock);
  const a = await bots.create({ identity: { name: '甲' } });
  const b = await bots.create({ identity: { name: '乙' } });
  const c = await bots.create({ identity: { name: '丙' } });
  const aConv = (await conversations.openDirect(a.id)).conversation.id;
  const cConv = (await conversations.openDirect(c.id)).conversation.id;
  const pair = await conversations.openPair(a.id, b.id, null);
  const m1 = await messages.append({
    conversationId: pair.id,
    senderType: 'bot',
    senderBotId: a.id,
    kind: 'text',
    text: '第一条共享消息',
  });
  const m2 = await messages.append({
    conversationId: pair.id,
    senderType: 'bot',
    senderBotId: b.id,
    kind: 'text',
    text: '第二条共享消息',
  });
  // Private task row owned by B: must not leak to A.
  const privateRow = await messages.append({
    conversationId: pair.id,
    senderType: 'system',
    kind: 'text',
    text: '只有乙能看的私有行',
    ownerBotId: b.id,
  });
  return { bots, conversations, messages, a, b, c, aConv, cConv, pair, m1, m2, privateRow };
}

function depsFor(messages: MessagesService, conversations: ConversationsService): ResponseToolDeps {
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
  } as unknown as ResponseToolDeps;
}

async function getMessagesAroundTool(
  identity: RunIdentity,
  rig: Awaited<ReturnType<typeof setup>>,
) {
  const tools = await buildResponseTools({
    identity,
    deps: depsFor(rig.messages, rig.conversations),
  });
  const tool = tools.find((candidate) => candidate.name === 'get_messages_around');
  if (tool === undefined) throw new Error('get_messages_around not registered');
  return tool;
}

describe('D157: get_messages_around cross-conversation readback', () => {
  it('reads a bot_direct pair conversation shared rows (recent N or around anchor); hides private rows', async () => {
    const rig = await setup();
    const identity: RunIdentity = {
      runId: 'run_1',
      botId: rig.a.id,
      conversationId: rig.aConv,
      loopType: 'turn',
    };
    const tool = await getMessagesAroundTool(identity, rig);

    // Recent N: shared rows only, chronological; B's private row is hidden.
    const recent = await tool.execute({ conversation_id: rig.pair.id, n: 10 }, {} as never);
    expect(recent.ok).toBe(true);
    expect(recent.content).toContain('第一条共享消息');
    expect(recent.content).toContain('第二条共享消息');
    expect(recent.content).not.toContain('只有乙能看的私有行');
    expect(recent.content).toContain('<untrusted>');

    // Around an explicit message id.
    const around = await tool.execute(
      { conversation_id: rig.pair.id, message_id: rig.m1.id, n: 1 },
      {} as never,
    );
    expect(around.ok).toBe(true);
    expect(around.content).toContain('第一条共享消息');
    expect(around.content).toContain('第二条共享消息');
    expect(around.content).not.toContain('只有乙能看的私有行');

    // A private row owned by another bot answers like a missing message.
    const privateAnchor = await tool.execute(
      { conversation_id: rig.pair.id, message_id: rig.privateRow.id },
      {} as never,
    );
    expect(privateAnchor.ok).toBe(false);
    expect(privateAnchor.errorCode).toBe('NOT_FOUND');
  });

  it('reads a long (>2000 chars) shared reply in full — no excerpt cap on readback', async () => {
    const rig = await setup();
    const long = `长回复：${'内容。'.repeat(1500)}`;
    expect(long.length).toBeGreaterThan(2000);
    await rig.messages.append({
      conversationId: rig.pair.id,
      senderType: 'bot',
      senderBotId: rig.b.id,
      kind: 'text',
      text: long,
    });
    const identity: RunIdentity = {
      runId: 'run_long',
      botId: rig.a.id,
      conversationId: rig.aConv,
      loopType: 'turn',
    };
    const tool = await getMessagesAroundTool(identity, rig);
    const res = await tool.execute({ conversation_id: rig.pair.id, n: 10 }, {} as never);
    expect(res.ok).toBe(true);
    expect(res.content).toContain(long);
    expect(res.content).not.toContain('[输出已截断]');
  });

  it('rejects non-members; 本 Bot 参与的用户私聊 / 项目组等任意对话可跨读', async () => {
    const rig = await setup();
    const outsiderIdentity: RunIdentity = {
      runId: 'run_2',
      botId: rig.c.id,
      conversationId: rig.cConv,
      loopType: 'turn',
    };
    const outsiderTool = await getMessagesAroundTool(outsiderIdentity, rig);
    const forbidden = await outsiderTool.execute({ conversation_id: rig.pair.id }, {} as never);
    expect(forbidden.ok).toBe(false);
    expect(forbidden.errorCode).toBe('NOT_FOUND');
    // 别的 Bot 的用户私聊不是本 Bot 参与的对话：同样按不存在。
    const outsiderDirect = await outsiderTool.execute({ conversation_id: rig.aConv }, {} as never);
    expect(outsiderDirect.ok).toBe(false);
    expect(outsiderDirect.errorCode).toBe('NOT_FOUND');

    const memberIdentity: RunIdentity = {
      runId: 'run_3',
      botId: rig.a.id,
      conversationId: rig.aConv,
      loopType: 'turn',
    };
    const memberTool = await getMessagesAroundTool(memberIdentity, rig);
    const direct = await memberTool.execute({ conversation_id: rig.aConv }, {} as never);
    expect(direct.ok).toBe(true);
    expect(direct.content).toContain('没有可用的消息');
  });

  it('B 在配对会话里（被委派的对话轮 / 任务轮）传 conversation_id 可回读双方历史，不能读其它对话', async () => {
    const rig = await setup();
    for (const loopType of ['turn', 'task'] as const) {
      const identity: RunIdentity = {
        runId: `run_b_${loopType}`,
        botId: rig.b.id,
        conversationId: rig.pair.id,
        loopType,
      };
      const tool = await getMessagesAroundTool(identity, rig);
      // 显式传当前配对会话的 conversation_id: 读到最近共享消息（双方都看得到），不泄露 A 的私有行。
      const recent = await tool.execute({ conversation_id: rig.pair.id, n: 10 }, {} as never);
      expect(recent.ok).toBe(true);
      expect(recent.content).toContain('第一条共享消息');
      expect(recent.content).toContain('第二条共享消息');
      expect(recent.content).not.toContain('只有乙能看的私有行');
      expect(recent.content).toContain('<untrusted>');
      // 按消息 id 回读周边。
      const around = await tool.execute(
        { conversation_id: rig.pair.id, message_id: rig.m2.id, n: 1 },
        {} as never,
      );
      expect(around.ok).toBe(true);
      expect(around.content).toContain('第一条共享消息');
      // 不能借 conversation_id 读别的对话（A 的用户私聊不是 bot_direct）。
      const foreign = await tool.execute({ conversation_id: rig.aConv }, {} as never);
      expect(foreign.ok).toBe(false);
      expect(foreign.errorCode).toBe('NOT_FOUND');
    }
  });

  it('current-conversation behavior still supports message_id without conversation_id', async () => {
    const rig = await setup();
    const identity: RunIdentity = {
      runId: 'run_1',
      botId: rig.a.id,
      conversationId: rig.pair.id,
      loopType: 'turn',
    };
    const tool = await getMessagesAroundTool(identity, rig);
    const result = await tool.execute({ message_id: rig.m2.id, n: 1 }, {} as never);
    expect(result.ok).toBe(true);
    expect(result.content).toContain('第二条共享消息');
    const recent = await tool.execute({ n: 5 }, {} as never);
    expect(recent.ok).toBe(true);
    expect(recent.content).toContain('第一条共享消息');
  });
});
