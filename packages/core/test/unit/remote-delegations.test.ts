import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createSqliteDatabase } from '../../src/data/index.js';
import { BotsService } from '../../src/domain/bots.js';
import { ConversationsService, pairConversationKey } from '../../src/domain/conversations.js';
import { DelegationsService } from '../../src/domain/delegations.js';
import { RemoteDelegationsService } from '../../src/domain/remote-delegations.js';
import type { Clock } from '../../src/infra/clock.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { openDatabase } from '../../src/infra/db.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import type { SqliteDatabase } from '../../src/infra/db.js';

/**
 * 跨实例委派数据层：delegations 远程字段与查询、remote_delegations 账本服务、
 * conversations remoteScope 配对键与 remote_delegation 类型排除。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'remote-delegations-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  let now = 1_000;
  const clock: Clock = { now: () => ++now };
  const raw: SqliteDatabase = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 17), KEY_INFO.mainDb),
  });
  runMigrations(raw, migrationsUrl('main'));
  const db = createSqliteDatabase(raw);
  const bots = new BotsService(db, clock);
  const conversations = new ConversationsService(db, clock);
  const delegations = new DelegationsService(db, clock);
  const remoteDelegations = new RemoteDelegationsService(db, clock);
  return { raw, db, bots, conversations, delegations, remoteDelegations, clock };
}

describe('delegations 远程字段与查询', () => {
  it('create 接受远程字段并回读；findRemoteInbound / listActiveRemoteOutbound / ForPrincipal 按语义过滤', async () => {
    const { bots, conversations, delegations } = await setup();
    const localA = await bots.create({ identity: { name: '本机甲', bio: '测试' } });
    const localB = await bots.create({ identity: { name: '本机乙', bio: '测试' } });
    const owned = await conversations.openDirect(localA.id, { ownerPrincipalId: 'mbr_1' });
    const ownedB = await conversations.openDirect(localB.id, { ownerPrincipalId: 'mbr_2' });

    const outbound = await delegations.create({
      fromBotId: localA.id,
      toBotId: 'bot_team_1',
      fromConversationId: owned.conversation.id,
      taskText: '去问团队 Bot',
      depth: 1,
      fromRunId: null,
      remoteDirection: 'outbound',
      remoteServerId: 'srv_1',
      remoteServerName: '团队A',
      remotePeerName: '团队甲',
      remoteDelegationId: 'req_1',
    });
    expect(outbound.remoteDirection).toBe('outbound');
    expect(outbound.remoteServerId).toBe('srv_1');
    expect(outbound.remoteServerName).toBe('团队A');
    expect(outbound.remotePeerName).toBe('团队甲');
    expect(outbound.remoteDelegationId).toBe('req_1');

    const outboundOther = await delegations.create({
      fromBotId: localB.id,
      toBotId: 'bot_team_2',
      fromConversationId: ownedB.conversation.id,
      taskText: '另一个服务器的任务',
      depth: 1,
      fromRunId: null,
      remoteDirection: 'outbound',
      remoteServerId: 'srv_2',
      remoteDelegationId: 'req_2',
    });

    const inbound = await delegations.create({
      fromBotId: 'bot_team_1',
      toBotId: localA.id,
      fromConversationId: owned.conversation.id,
      taskText: '团队端发来的任务',
      depth: 1,
      fromRunId: null,
      remoteDirection: 'inbound',
      remoteServerId: 'srv_1',
      remotePeerName: '团队甲',
      remoteDelegationId: 'req_in',
    });
    // 普通本地委派不受远程查询影响。
    await delegations.create({
      fromBotId: localA.id,
      toBotId: localB.id,
      fromConversationId: owned.conversation.id,
      taskText: '本地委派',
      depth: 1,
      fromRunId: null,
    });

    expect((await delegations.findRemoteInbound('srv_1', 'req_in'))?.id).toBe(inbound.id);
    expect(await delegations.findRemoteInbound('srv_2', 'req_in')).toBeNull();
    // 方向不匹配：outbound 行不算 inbound。
    expect(await delegations.findRemoteInbound('srv_1', 'req_1')).toBeNull();

    expect((await delegations.listActiveRemoteOutbound('srv_1')).map((d) => d.id)).toEqual([
      outbound.id,
    ]);
    expect((await delegations.listActiveRemoteOutbound()).map((d) => d.id)).toEqual([
      outbound.id,
      outboundOther.id,
    ]);
    expect(
      (await delegations.listActiveRemoteOutboundForPrincipal('mbr_1')).map((d) => d.id),
    ).toEqual([outbound.id]);
    expect(
      (await delegations.listActiveRemoteOutboundForPrincipal('mbr_2')).map((d) => d.id),
    ).toEqual([outboundOther.id]);

    // 终态后不再出现在活跃远程列表。
    await delegations.transition(outbound.id, ['submitted'], 'completed');
    expect((await delegations.listActiveRemoteOutbound('srv_1')).map((d) => d.id)).toEqual([]);
    expect(
      (await delegations.listActiveRemoteOutboundForPrincipal('mbr_1')).map((d) => d.id),
    ).toEqual([]);
  });
});

describe('RemoteDelegationsService（团队端跨实例账本）', () => {
  const base = {
    id: 'req_1',
    direction: 'inbound' as const,
    principalId: 'mbr_1',
    fromBotId: 'bot_local',
    fromBotName: '本机甲',
    fromConversationId: 'conv_user',
    toBotId: 'bot_team',
    toBotName: '团队乙',
    taskText: '帮我整理一下',
  };

  it('insert 幂等（重复 id 原样返回既有行）；getById / listByPrincipal 过滤生效', async () => {
    const { remoteDelegations } = await setup();
    const inserted = await remoteDelegations.insert({ ...base, intent: 'question' });
    expect(inserted).toMatchObject({
      id: 'req_1',
      direction: 'inbound',
      principalId: 'mbr_1',
      fromConversationId: 'conv_user',
      intent: 'question',
      status: 'working',
      taskIds: [],
      cancelRequested: false,
      localTerminalAck: false,
    });

    const duplicate = await remoteDelegations.insert({
      ...base,
      taskText: '改写',
      status: 'completed',
    });
    expect(duplicate.taskText).toBe('帮我整理一下');
    expect(duplicate.status).toBe('working');
    expect((await remoteDelegations.listByPrincipal('mbr_1')).length).toBe(1);

    await remoteDelegations.insert({
      ...base,
      id: 'req_2',
      direction: 'outbound',
      fromBotId: 'bot_team',
      fromBotName: '团队乙',
      toBotId: 'bot_local',
      toBotName: '本机甲',
      taskText: '反向任务',
    });
    await remoteDelegations.insert({ ...base, id: 'req_3', principalId: 'mbr_2' });
    await remoteDelegations.updateStatus('req_3', 'completed');

    expect((await remoteDelegations.listByPrincipal('mbr_1')).map((r) => r.id)).toEqual([
      'req_1',
      'req_2',
    ]);
    expect(
      (
        await remoteDelegations.listByPrincipal('mbr_1', {
          direction: 'outbound',
        })
      ).map((r) => r.id),
    ).toEqual(['req_2']);
    expect(
      (
        await remoteDelegations.listByPrincipal('mbr_1', {
          statuses: ['completed'],
        })
      ).map((r) => r.id),
    ).toEqual([]);
    expect(
      (await remoteDelegations.listByPrincipal('mbr_1', { limit: 1 })).map((r) => r.id),
    ).toEqual(['req_1']);
    expect(await remoteDelegations.getById('missing')).toBeNull();
  });

  it('updateStatus 合并补丁；cancelRequested / localTerminalAck 可置位；listActive 只列活跃', async () => {
    const { remoteDelegations } = await setup();
    await remoteDelegations.insert(base);

    const updated = await remoteDelegations.updateStatus('req_1', 'awaiting_tasks', {
      conversationId: 'conv_hidden',
      runId: 'run_1',
      taskIds: ['task_1', 'task_2'],
      resultExcerpt: '阶段结果',
      errorText: '暂无',
      localDelegationId: 'dlg_local_1',
      targetConnectionId: 'conn_1',
    });
    expect(updated).toMatchObject({
      status: 'awaiting_tasks',
      conversationId: 'conv_hidden',
      runId: 'run_1',
      taskIds: ['task_1', 'task_2'],
      resultExcerpt: '阶段结果',
      errorText: '暂无',
      localDelegationId: 'dlg_local_1',
      targetConnectionId: 'conn_1',
      cancelRequested: false,
      localTerminalAck: false,
    });

    expect((await remoteDelegations.listActive('inbound')).map((r) => r.id)).toEqual(['req_1']);
    expect((await remoteDelegations.listActive('outbound')).length).toBe(0);

    const cancelled = await remoteDelegations.setCancelRequested('req_1');
    expect(cancelled?.cancelRequested).toBe(true);
    const acked = await remoteDelegations.setLocalTerminalAck('req_1');
    expect(acked?.localTerminalAck).toBe(true);
    expect(await remoteDelegations.setCancelRequested('missing')).toBeNull();
    expect(await remoteDelegations.setLocalTerminalAck('missing')).toBeNull();
    expect(await remoteDelegations.updateStatus('missing', 'completed')).toBeNull();

    const terminal = await remoteDelegations.updateStatus('req_1', 'completed', {
      resultExcerpt: '最终结果',
    });
    expect(terminal).toMatchObject({
      status: 'completed',
      resultExcerpt: '最终结果',
      // 未提供的补丁字段保持不变。
      conversationId: 'conv_hidden',
      localTerminalAck: true,
    });
    expect((await remoteDelegations.listActive()).length).toBe(0);
  });
});

describe('remote_delegations 账本：条件转移与纯补丁列', () => {
  it('transitionStatus 只在允许状态命中；并发终态只一个胜出；终态后不可倒退；patch 不碰 status', async () => {
    const { remoteDelegations } = await setup();
    await remoteDelegations.insert({
      id: 'req_1',
      direction: 'inbound',
      principalId: 'mbr_1',
      fromBotId: 'bot_local',
      fromBotName: '本机甲',
      fromConversationId: 'conv_user',
      toBotId: 'bot_team',
      toBotName: '团队乙',
      taskText: '任务',
    });

    const patched = await remoteDelegations.patch('req_1', { runId: 'run_9', taskIds: ['t_1'] });
    expect(patched).toMatchObject({ status: 'working', runId: 'run_9', taskIds: ['t_1'] });
    expect(await remoteDelegations.patch('missing', { runId: 'x' })).toBeNull();

    const results = await Promise.all([
      remoteDelegations.transitionStatus('req_1', ['working', 'awaiting_tasks'], 'completed', {
        resultExcerpt: 'done',
      }),
      remoteDelegations.transitionStatus('req_1', ['working', 'awaiting_tasks'], 'cancelled', {
        errorText: 'cancel',
      }),
    ]);
    const winners = results.filter((row) => row !== null);
    expect(winners).toHaveLength(1);
    const row = (await remoteDelegations.getById('req_1'))!;
    expect(['completed', 'cancelled']).toContain(row.status);
    if (row.status === 'completed') expect(row.resultExcerpt).toBe('done');
    else expect(row.errorText).toBe('cancel');

    // 终态后条件转移不再命中（不能 completed → cancelled 或 → failed）。
    expect(
      await remoteDelegations.transitionStatus('req_1', ['working', 'awaiting_tasks'], 'failed'),
    ).toBeNull();
    expect((await remoteDelegations.getById('req_1'))!.status).toBe(row.status);
    // 允许从自身终态改写（团队端对账用）+ 空 from 直接 null。
    expect(await remoteDelegations.transitionStatus('req_1', [], 'failed')).toBeNull();
    expect(
      await remoteDelegations.transitionStatus('missing', ['working'], 'completed'),
    ).toBeNull();

    // 纯补丁列不影响 status。
    const after = await remoteDelegations.patch('req_1', { localTerminalAck: true });
    expect(after).toMatchObject({ status: row.status, localTerminalAck: true });
  });
});

describe('conversations：remoteScope 配对键与 remote_delegation 类型排除', () => {
  it('pairConversationKey 追加 |remote:<scope>；openPair / findPair 按 scope 隔离', async () => {
    const { bots, conversations } = await setup();
    const a = await bots.create({ identity: { name: '甲', bio: '测试' } });
    const b = await bots.create({ identity: { name: '乙', bio: '测试' } });

    expect(pairConversationKey('b', 'a', 'mbr_1')).toBe('owner:mbr_1|a:b');
    expect(pairConversationKey('b', 'a', 'mbr_1', 'srv_1')).toBe('owner:mbr_1|a:b|remote:srv_1');
    expect(pairConversationKey('a', 'b', null, '')).toBe('owner:|a:b');

    const plain = await conversations.openPair(a.id, b.id, 'mbr_1');
    const scoped = await conversations.openPair(a.id, b.id, 'mbr_1', undefined, 'srv_1');
    expect(scoped.id).not.toBe(plain.id);
    expect(scoped.pairKey).toBe(`owner:mbr_1|${[a.id, b.id].sort().join(':')}|remote:srv_1`);

    expect((await conversations.findPair(a.id, b.id, 'mbr_1'))?.id).toBe(plain.id);
    expect((await conversations.findPair(a.id, b.id, 'mbr_1', undefined, 'srv_1'))?.id).toBe(
      scoped.id,
    );
    expect(await conversations.findPair(a.id, b.id, 'mbr_1', undefined, 'srv_2')).toBeNull();
  });

  it('remoteScope 配对只登记本地执行方：远端 fromBotId 撞本地 Bot id 也不进成员 / 成员列', async () => {
    const { bots, conversations } = await setup();
    const localA = await bots.create({ identity: { name: '本地甲', bio: '测试' } });
    const localB = await bots.create({ identity: { name: '本地乙', bio: '测试' } });
    const hidden = await conversations.openPair(
      localA.id,
      localB.id,
      null,
      undefined,
      'inbound:mbr_7',
    );
    expect(hidden.ownerPrincipalId ?? null).toBeNull();
    expect(await conversations.memberBotIds(hidden.id)).toEqual([localB.id]);
    // 远端 id 撞本地 Bot 也不影响本地配对：按原 pair 打开（无 scope）是另一行。
    const plain = await conversations.openPair(localA.id, localB.id, null);
    expect(plain.id).not.toBe(hidden.id);
    expect(await conversations.memberBotIds(plain.id)).toEqual(
      [localA.id, localB.id].sort() as string[],
    );
  });

  it('list / listVisible / listForPrincipal 排除 remote_delegation，accessibleBy 恒 false', async () => {
    const { raw, bots, conversations } = await setup();
    const local = await bots.create({ identity: { name: '甲', bio: '测试' } });
    const direct = await conversations.openDirect(local.id, { ownerPrincipalId: 'mbr_1' });
    raw
      .prepare(
        "insert into conversations (id, type, title, owner_principal_id, created_at) values ('conv_remote_hidden', 'remote_delegation', '隐藏委派', 'mbr_1', 100)",
      )
      .run();

    const ids = (rows: ReadonlyArray<{ id: string }>): string[] => rows.map((row) => row.id);
    expect(ids(await conversations.list())).not.toContain('conv_remote_hidden');
    expect(ids(await conversations.listVisible())).not.toContain('conv_remote_hidden');
    expect(ids(await conversations.listForPrincipal('mbr_1', { visibleOnly: true }))).not.toContain(
      'conv_remote_hidden',
    );
    expect(
      ids(await conversations.listForPrincipal('mbr_1', { visibleOnly: false })),
    ).not.toContain('conv_remote_hidden');
    expect(ids(await conversations.list())).toContain(direct.conversation.id);
    // 按 id 仍可取到（内部执行按 id 读取隐藏会话）。
    expect((await conversations.get('conv_remote_hidden'))?.type).toBe('remote_delegation');
    expect(await conversations.accessibleBy('conv_remote_hidden', 'mbr_1')).toBe(false);
  });
});
