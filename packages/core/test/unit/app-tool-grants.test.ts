import { afterEach, describe, expect, it } from 'vitest';

import { AppToolGrants } from '../../src/apps/grants.js';
import { openRealMainDb, type RealMainDb } from '../support/real-secrets.js';
import { insertProjectConversation } from '../support/projects.js';

/** D73 P1 `apps/grants.ts`：(Bot, 连接, 工具) 持续授权的创建 / 命中 / 撤销（真库）。 */

let env: RealMainDb | undefined;
afterEach(() => {
  env?.dispose();
  env = undefined;
});

function setup(): { env: RealMainDb; grants: AppToolGrants } {
  env = openRealMainDb();
  for (const id of ['conn_a', 'conn_b']) {
    env.db
      .prepare(
        "insert into app_connections (id, connector_id, label, status, created_at, updated_at) values (?, ?, ?, 'connected', 1, 1)",
      )
      .run(id, `x/${id}`, id);
  }
  env.db
    .prepare(
      "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_lead', 'lead', '{}', 'active', 0, 0)",
    )
    .run();
  for (const id of ['conv_1', 'conv_2']) {
    insertProjectConversation(env.db, { id, leadBotId: 'bot_lead' });
  }
  return { env, grants: new AppToolGrants({ db: env.data, clock: env.clock }) };
}

const key = { botId: 'bot_1', connectionId: 'conn_a', toolName: 'create_issue' };

describe('AppToolGrants', () => {
  it('create is idempotent per (bot, connection, tool, scope) and records the approval', async () => {
    const { grants } = setup();
    const first = await grants.create({ ...key, conversationId: 'conv_1', approvalId: 'apr_1' });
    expect(first).toMatchObject({
      id: expect.stringMatching(/^atg_/),
      conversationId: 'conv_1',
      approvalId: 'apr_1',
      revokedAt: null,
      createdAt: 1_000,
    });
    expect((await grants.create({ ...key, conversationId: 'conv_1' })).id).toBe(first.id);
    // 不同范围各是一条。
    const botWide = await grants.create(key);
    expect(botWide.conversationId).toBeNull();
    expect(botWide.id).not.toBe(first.id);
    expect(await grants.list()).toHaveLength(2);
  });

  it('find: conversation grant only matches its conversation; bot-wide matches everywhere; scoped per bot / connection / tool', async () => {
    const { grants } = setup();
    const scoped = await grants.create({ ...key, conversationId: 'conv_1' });
    expect((await grants.find({ ...key, conversationId: 'conv_1' }))?.id).toBe(scoped.id);
    expect(await grants.find({ ...key, conversationId: 'conv_2' })).toBeNull();
    expect(await grants.find({ ...key, conversationId: null })).toBeNull();

    const botWide = await grants.create(key);
    expect((await grants.find({ ...key, conversationId: 'conv_2' }))?.id).toBe(botWide.id);
    expect((await grants.find({ ...key, conversationId: null }))?.id).toBe(botWide.id);
    // 两种都有时返回 Bot 级。
    expect((await grants.find({ ...key, conversationId: 'conv_1' }))?.id).toBe(botWide.id);

    expect(await grants.find({ ...key, botId: 'bot_2', conversationId: 'conv_1' })).toBeNull();
    expect(
      await grants.find({ ...key, connectionId: 'conn_b', conversationId: 'conv_1' }),
    ).toBeNull();
    expect(await grants.find({ ...key, toolName: 'other', conversationId: 'conv_1' })).toBeNull();
  });

  it('revoke makes a grant not live; revoked rows stay for audit; re-create gives a new grant', async () => {
    const { env: e, grants } = setup();
    const grant = await grants.create(key);
    e.clock.set(5_000);
    expect(await grants.revoke(grant.id)).toBe(true);
    expect(await grants.revoke(grant.id)).toBe(false);
    expect(await grants.find({ ...key, conversationId: 'conv_1' })).toBeNull();
    expect((await grants.get(grant.id))?.revokedAt).toBe(5_000);
    expect(await grants.list()).toEqual([]);
    expect(await grants.list({ includeRevoked: true })).toHaveLength(1);

    const again = await grants.create(key);
    expect(again.id).not.toBe(grant.id);
    expect((await grants.find({ ...key, conversationId: null }))?.id).toBe(again.id);
  });

  it('list filters by connection and bot', async () => {
    const { grants } = setup();
    await grants.create(key);
    await grants.create({ ...key, connectionId: 'conn_b' });
    await grants.create({ ...key, botId: 'bot_2' });
    expect(await grants.list({ connectionId: 'conn_b' })).toHaveLength(1);
    expect(await grants.list({ botId: 'bot_1' })).toHaveLength(2);
    expect(await grants.list({ botId: 'bot_1', connectionId: 'conn_a' })).toHaveLength(1);
  });

  it('revokeForBot revokes every grant of that bot only', async () => {
    const { grants } = setup();
    await grants.create(key);
    await grants.create({ ...key, toolName: 'b', conversationId: 'conv_1' });
    const other = await grants.create({ ...key, botId: 'bot_2' });
    expect(await grants.revokeForBot('bot_1')).toBe(2);
    expect(await grants.find({ ...key, conversationId: 'conv_1' })).toBeNull();
    expect((await grants.find({ ...key, botId: 'bot_2', conversationId: null }))?.id).toBe(
      other.id,
    );
    expect(await grants.revokeForBot('bot_1')).toBe(0);
  });

  it('revokeForBotInConversation revokes only that conversation-scoped grants (bot-wide survive)', async () => {
    const { grants } = setup();
    const inConv = await grants.create({ ...key, conversationId: 'conv_1' });
    const inOther = await grants.create({ ...key, toolName: 'b', conversationId: 'conv_2' });
    const botWide = await grants.create({ ...key, toolName: 'c' });
    expect(await grants.revokeForBotInConversation('bot_1', 'conv_1')).toBe(1);
    expect((await grants.get(inConv.id))?.revokedAt).not.toBeNull();
    expect((await grants.get(inOther.id))?.revokedAt).toBeNull();
    expect((await grants.get(botWide.id))?.revokedAt).toBeNull();
  });

  it('revokeForTool revokes the tool across bots', async () => {
    const { grants } = setup();
    await grants.create(key);
    await grants.create({ ...key, botId: 'bot_2' });
    await grants.create({ ...key, toolName: 'other' });
    expect(await grants.revokeForTool('conn_a', 'create_issue')).toBe(2);
    expect(await grants.list()).toHaveLength(1);
  });

  it('deleting the conversation or the connection removes the rows (FK cascade)', async () => {
    const { env: e, grants } = setup();
    await grants.create({ ...key, conversationId: 'conv_1' });
    await grants.create({ ...key, conversationId: 'conv_2' });
    await grants.create({ ...key, connectionId: 'conn_b' });
    e.db.prepare('delete from conversations where id = ?').run('conv_1');
    expect(await grants.list({ includeRevoked: true })).toHaveLength(2);
    e.db.prepare('delete from app_connections where id = ?').run('conn_a');
    expect(
      (await grants.list({ includeRevoked: true })).map((grant) => grant.connectionId),
    ).toEqual(['conn_b']);
  });
});
