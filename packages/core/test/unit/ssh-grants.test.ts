import { afterEach, describe, expect, it } from 'vitest';
import { SSH_GRANT_TTL_MS } from '@kepcup/shared';

import { SshHostGrants } from '../../src/ssh/grants.js';
import { openRealMainDb, type RealMainDb } from '../support/real-secrets.js';

/**
 * D152 Phase 3A 命令级持续授权（65 号文档 §4.5 / §9.2）：精确 hash 匹配、
 * conversation 优先于 bot、过期 / 撤销不命中、创建幂等、按主机 / Bot / 对话撤销、
 * 列表只返回 live 行、审计只写展示串与 hash 前缀。
 */

let env: RealMainDb | undefined;
afterEach(() => {
  env?.dispose();
  env = undefined;
});

const HOST = 'ssh_hosttest';
const HOST2 = 'ssh_hosttest2';
const NOW = 1_000;
const HASH = 'a'.repeat(64);
const HASH2 = 'b'.repeat(64);

function prepare(redact?: (text: string) => string): {
  env: RealMainDb;
  grants: SshHostGrants;
  audits: Array<{ action: string; detail: Record<string, unknown> }>;
} {
  env = openRealMainDb();
  for (const id of [HOST, HOST2]) {
    env.db
      .prepare(
        `insert into ssh_hosts (id, label, host, port, username, auth_method, created_at, updated_at)
         values (?, ?, 'example.com', 22, 'deploy', 'private_key', ?, ?)`,
      )
      .run(id, id, NOW, NOW);
  }
  // conversation-scoped grants have a FK to conversations.
  env.db
    .prepare(
      `insert into conversations (id, type, created_at) values ('conv_1', 'direct', ?),
       ('conv_2', 'direct', ?)`,
    )
    .run(NOW, NOW);
  const audits: Array<{ action: string; detail: Record<string, unknown> }> = [];
  const grants = new SshHostGrants({
    db: env.data,
    clock: env.clock,
    ...(redact !== undefined ? { redact } : {}),
    audit: {
      recordSystem: (action, detail) => {
        audits.push({ action, detail });
      },
    },
  });
  env.clock.set(NOW);
  return { env, grants, audits };
}

function rowCount(env: RealMainDb): number {
  return (env.db.prepare('select count(*) as n from ssh_host_grants').get() as { n: number }).n;
}

describe('SshHostGrants.create / find', () => {
  it('creates a bot-scoped grant with the fixed 7-day TTL', async () => {
    const { grants } = prepare();
    const grant = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
      approvalId: 'apr_1',
    });
    expect(grant.id).toMatch(/^sshg_/);
    expect(grant.conversationId).toBeNull();
    expect(grant.createdAt).toBe(NOW);
    expect(grant.expiresAt).toBe(NOW + SSH_GRANT_TTL_MS);
    expect(grant.revokedAt).toBeNull();
    expect(grant.approvalId).toBe('apr_1');

    const found = await grants.find({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      conversationId: null,
    });
    expect(found?.id).toBe(grant.id);
  });

  it('matches the exact action hash only', async () => {
    const { grants } = prepare();
    await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    const other = await grants.find({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH2,
      conversationId: null,
    });
    expect(other).toBeNull();
  });

  it('is idempotent for the same key (no duplicate row, same id)', async () => {
    const { env, grants } = prepare();
    const first = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      conversationId: 'conv_1',
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    const second = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      conversationId: 'conv_1',
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime again',
    });
    expect(second.id).toBe(first.id);
    expect(rowCount(env)).toBe(1);
    // The first preview is kept — a live grant is reused, not rewritten.
    expect(second.actionPreview).toBe('uptime');
  });

  it('is idempotent under concurrent creates (single atomic insert)', async () => {
    const { env, grants, audits } = prepare();
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        grants.create({
          botId: 'bot_1',
          hostId: HOST,
          verb: 'exec',
          actionHash: HASH,
          actionPreview: 'uptime',
        }),
      ),
    );
    const ids = new Set(results.map((grant) => grant.id));
    expect(ids.size).toBe(1);
    expect(rowCount(env)).toBe(1);
    expect(audits.filter((entry) => entry.action === 'ssh_grant_created')).toHaveLength(1);
  });

  it('redacts actionPreview before persisting and auditing', async () => {
    const { grants, audits } = prepare((text) => text.replaceAll('SECRET', '[redacted]'));
    const grant = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'run SECRET command',
    });
    expect(grant.actionPreview).toBe('run [redacted] command');
    const listed = await grants.list();
    expect(listed[0]?.actionPreview).toBe('run [redacted] command');
    const created = audits.find((entry) => entry.action === 'ssh_grant_created');
    expect(JSON.stringify(created?.detail)).not.toContain('SECRET');
    expect(created?.detail['actionPreview']).toBe('run [redacted] command');
  });

  it('prefers the conversation-scoped row, then falls back to the bot-level row', async () => {
    const { grants } = prepare();
    const bot = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    const conversation = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      conversationId: 'conv_1',
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });

    const exact = await grants.find({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      conversationId: 'conv_1',
    });
    expect(exact?.id).toBe(conversation.id);

    // Another conversation only sees the bot-level grant.
    const otherConversation = await grants.find({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      conversationId: 'conv_2',
    });
    expect(otherConversation?.id).toBe(bot.id);
  });

  it('does not match expired rows and re-creates after expiry', async () => {
    const { env, grants } = prepare();
    const first = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    env.clock.set(NOW + SSH_GRANT_TTL_MS + 1);
    expect(
      await grants.find({
        botId: 'bot_1',
        hostId: HOST,
        verb: 'exec',
        actionHash: HASH,
        conversationId: null,
      }),
    ).toBeNull();
    expect(await grants.list()).toEqual([]);

    const second = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    expect(second.id).not.toBe(first.id);
    expect(rowCount(env)).toBe(2);
  });
});

describe('SshHostGrants.revoke', () => {
  it('revokes one grant (row kept, no longer found) and is idempotent', async () => {
    const { env, grants } = prepare();
    const grant = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    expect(await grants.revoke(grant.id)).toBe(true);
    expect(await grants.revoke(grant.id)).toBe(false);

    const row = (await env.db
      .prepare('select revoked_at from ssh_host_grants where id = ?')
      .get(grant.id)) as { revoked_at: number };
    expect(row.revoked_at).toBe(NOW);
    expect(
      await grants.find({
        botId: 'bot_1',
        hostId: HOST,
        verb: 'exec',
        actionHash: HASH,
        conversationId: null,
      }),
    ).toBeNull();
    expect(await grants.list()).toEqual([]);
  });

  it('revokes every grant of a host, a bot or a conversation', async () => {
    const { grants } = prepare();
    const hostGrant = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    const botGrant = await grants.create({
      botId: 'bot_1',
      hostId: HOST2,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    const conversationGrant = await grants.create({
      botId: 'bot_2',
      hostId: HOST,
      conversationId: 'conv_1',
      verb: 'exec',
      actionHash: HASH2,
      actionPreview: 'uptime',
    });

    expect(await grants.revokeForHost(HOST)).toBe(2);
    expect(await grants.revokeForHost(HOST)).toBe(0);
    // The conversation grant on HOST was revoked with the host.
    expect(
      await grants.find({
        botId: 'bot_2',
        hostId: HOST,
        verb: 'exec',
        actionHash: HASH2,
        conversationId: 'conv_1',
      }),
    ).toBeNull();

    const botGrant2 = await grants.create({
      botId: 'bot_2',
      hostId: HOST2,
      verb: 'exec',
      actionHash: HASH2,
      actionPreview: 'uptime',
    });
    const convGrant2 = await grants.create({
      botId: 'bot_2',
      hostId: HOST2,
      conversationId: 'conv_2',
      verb: 'exec',
      actionHash: HASH2,
      actionPreview: 'uptime',
    });
    expect(await grants.revokeForConversation('conv_2')).toBe(1);
    // The bot-level grant of bot_2 survives a conversation revoke.
    expect(
      await grants.find({
        botId: 'bot_2',
        hostId: HOST2,
        verb: 'exec',
        actionHash: HASH2,
        conversationId: null,
      }),
    ).not.toBeNull();
    expect(await grants.revokeForBot('bot_2')).toBe(1);

    // Only bot_1's bot-level grant on HOST2 survives.
    expect((await grants.list()).map((grant) => grant.id)).toEqual([botGrant.id]);
    expect(hostGrant.id).toBeTruthy();
    expect(botGrant.id).toBeTruthy();
    expect(conversationGrant.id).toBeTruthy();
    expect(botGrant2.id).toBeTruthy();
    expect(convGrant2.id).toBeTruthy();
  });

  it('D152: revokeForBotAndHost touches only the pair; sweepExpired marks expired live rows', async () => {
    const { env, grants } = prepare();
    const pair = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    const sameBotOtherHost = await grants.create({
      botId: 'bot_1',
      hostId: HOST2,
      verb: 'exec',
      actionHash: HASH2,
      actionPreview: 'df -h',
    });
    const otherBotSameHost = await grants.create({
      botId: 'bot_2',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH2,
      actionPreview: 'df -h',
    });

    expect(await grants.revokeForBotAndHost('bot_1', HOST)).toBe(1);
    expect(await grants.revokeForBotAndHost('bot_1', HOST)).toBe(0);
    expect((await grants.get(pair.id))?.revokedAt).not.toBeNull();
    expect((await grants.get(sameBotOtherHost.id))?.revokedAt).toBeNull();
    expect((await grants.get(otherBotSameHost.id))?.revokedAt).toBeNull();

    // Expired live rows are marked revoked_at = expires_at; live unexpired rows stay.
    env.db
      .prepare('update ssh_host_grants set expires_at = ? where id = ?')
      .run(NOW - 1, sameBotOtherHost.id);
    expect(await grants.sweepExpired()).toBe(1);
    expect((await grants.get(sameBotOtherHost.id))?.revokedAt).toBe(NOW - 1);
    expect((await grants.get(otherBotSameHost.id))?.revokedAt).toBeNull();
    expect(await grants.sweepExpired()).toBe(0);
  });
});

describe('SshHostGrants.list / noteUsed / audit', () => {
  it('lists live grants newest first and filters by bot / host', async () => {
    const { env, grants } = prepare();
    const first = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    env.clock.set(NOW + 5);
    const second = await grants.create({
      botId: 'bot_2',
      hostId: HOST2,
      verb: 'exec',
      actionHash: HASH2,
      actionPreview: 'df -h',
    });
    const all = await grants.list();
    expect(all.map((grant) => grant.id)).toEqual([second.id, first.id]);
    expect(all[0]).toMatchObject({
      botId: 'bot_2',
      hostId: HOST2,
      verb: 'exec',
      actionPreview: 'df -h',
      conversationId: null,
      lastUsedAt: null,
      revokedAt: null,
    });
    expect('actionHash' in all[0]!).toBe(false);
    expect(await grants.list({ botId: 'bot_1' })).toHaveLength(1);
    expect(await grants.list({ hostId: HOST2 })).toHaveLength(1);
    expect(await grants.list({ botId: 'bot_1', hostId: HOST2 })).toEqual([]);
  });

  it('notes use and audits created / used / revoked without the full hash or command text', async () => {
    const { grants, audits } = prepare();
    const grant = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    expect(await grants.noteUsed(grant.id)).toBe(true);
    const used = await grants.get(grant.id);
    expect(used?.lastUsedAt).toBe(NOW);
    expect(await grants.revoke(grant.id)).toBe(true);

    const actions = audits.map((entry) => entry.action);
    expect(actions).toEqual(['ssh_grant_created', 'ssh_grant_used', 'ssh_grant_revoked']);
    for (const entry of audits) {
      expect(entry.detail['grantId']).toBe(grant.id);
      expect(entry.detail['actionSha256']).toBe(HASH.slice(0, 12));
      expect(entry.detail['actionPreview']).toBe('uptime');
      const serialized = JSON.stringify(entry.detail);
      expect(serialized).not.toContain(HASH);
      expect(serialized).not.toContain('actionHash');
    }
  });

  it('records use only for live, unexpired grants', async () => {
    const { env, grants, audits } = prepare();
    const grant = await grants.create({
      botId: 'bot_1',
      hostId: HOST,
      verb: 'exec',
      actionHash: HASH,
      actionPreview: 'uptime',
    });
    env.clock.set(grant.expiresAt);
    expect(await grants.noteUsed(grant.id)).toBe(false);
    const row = (await env.db
      .prepare('select last_used_at from ssh_host_grants where id = ?')
      .get(grant.id)) as { last_used_at: number | null };
    expect(row.last_used_at).toBeNull();
    expect(audits.some((entry) => entry.action === 'ssh_grant_used')).toBe(false);

    // Revoked rows are equally not usable.
    env.clock.set(NOW);
    expect(await grants.revoke(grant.id)).toBe(true);
    expect(await grants.noteUsed(grant.id)).toBe(false);
    expect(audits.filter((entry) => entry.action === 'ssh_grant_used')).toHaveLength(0);
  });
});
