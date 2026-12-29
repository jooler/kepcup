import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  RELAY_PUSH_DEFAULT_BODY,
  RELAY_PUSH_DEFAULT_TITLE,
  type Approval,
  type RelayPushRequest,
  type RelayPushResult,
} from '@kepcup/shared';
import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { openDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { createEventBus } from '../../src/infra/events.js';
import { RemotePushService } from '../../src/remote/push.js';
import type { CoreEventsMap } from '../../src/start-types.js';
import { ApprovalsService } from '../../src/permissions/approvals.js';
import { BotsService } from '../../src/domain/bots.js';
import { ConversationsService } from '../../src/domain/conversations.js';
import { MessagesService } from '../../src/domain/messages.js';
import { resolvePaths } from '../../src/infra/paths.js';
import type { RunIdentity } from '../../src/agent/types.js';
import type { PermissionMode, PermissionModeSource } from '@kepcup/shared';

/**
 * 远程推送（APNs，官方中转；阶段 2 的 anchor 侧）：token 登记 / 授权请求触发 /
 * 去重 / payload 不泄露 / push.result 清理 token / 超时清理。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'remote-push-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const fakeLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
  child: () => fakeLogger,
} as never;

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);

function approval(id: string, payload: Record<string, unknown> = {}): Approval {
  return {
    id,
    kind: 'command',
    botId: 'bot_1',
    conversationId: 'conv_1',
    runId: 'run_1',
    payload: { command: 'cat ~/.ssh/id_rsa', ...payload },
    status: 'pending',
    decision: null,
    autoApproved: false,
    messageId: null,
    createdAt: 1,
    decidedAt: null,
  };
}

async function insertApprovalRow(
  db: Rig['db'],
  id: string,
  status: Approval['status'],
  autoApproved: boolean,
): Promise<void> {
  await db
    .prepare(
      `insert into approvals (id, kind, bot_id, conversation_id, run_id, payload_json, status, decision_json, auto_approved, message_id, created_at, decided_at)
       values (?, 'command', 'bot_1', 'conv_1', 'run_1', '{}', ?, null, ?, null, 1, null)`,
    )
    .run(id, status, autoApproved ? 1 : 0);
}

interface Rig {
  push: RemotePushService;
  db: ReturnType<typeof createSqliteDatabase>;
  clock: { now: () => number; advance: (ms: number) => void };
  events: ReturnType<typeof createEventBus<CoreEventsMap>>;
  sent: Array<{ deviceId: string; request: RelayPushRequest }>;
  sendResult: { value: boolean };
  stop: () => void;
}

function makeRig(options?: { resultTimeoutMs?: number }): Rig {
  const home = path.join(dir, `home-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(home, { recursive: true });
  const raw = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(raw, migrationsUrl('main'));
  const db = createSqliteDatabase(raw);
  let now = 1_800_000_000_000;
  const clock = { now: () => now, advance: (ms: number) => void (now += ms) };
  const events = createEventBus<CoreEventsMap>();
  const sent: Array<{ deviceId: string; request: RelayPushRequest }> = [];
  const sendResult = { value: true };
  const push = new RemotePushService({
    db,
    clock,
    logger: fakeLogger,
    events,
    send: async (deviceId, request) => {
      sent.push({ deviceId, request });
      return sendResult.value;
    },
    ...(options?.resultTimeoutMs !== undefined ? { resultTimeoutMs: options.resultTimeoutMs } : {}),
  });
  const stop = push.start();
  return { push, db, clock, events, sent, sendResult, stop };
}

async function addDevice(
  db: Rig['db'],
  deviceId: string,
  revokedAt: number | null = null,
): Promise<void> {
  await db
    .prepare(
      `insert into remote_devices (device_id, name, key_fingerprint, psk_mode, token_hash, created_at, last_seen_at, revoked_at)
       values (?, ?, ?, 'x25519', null, 1, 1, ?)`,
    )
    .run(deviceId, '李的 iPhone', 'f'.repeat(64), revokedAt);
}

async function tokenRows(db: Rig['db']): Promise<Array<{ device_id: string; token: string }>> {
  return (await db
    .prepare('select device_id, token from remote_push_tokens order by device_id')
    .all()) as unknown as Array<{ device_id: string; token: string }>;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

describe('RemotePushService: token 登记', () => {
  it('已配对设备上报 token：落库；同设备重复上报覆盖（token / environment 更新）', async () => {
    const rig = makeRig();
    await addDevice(rig.db, 'dev_a');
    await rig.push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_A,
      environment: 'sandbox',
    });
    expect(await rig.push.listTargets()).toEqual([
      { deviceId: 'dev_a', token: TOKEN_A, platform: 'ios', environment: 'sandbox' },
    ]);
    await rig.push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_B,
      environment: 'production',
    });
    expect(await rig.push.listTargets()).toEqual([
      { deviceId: 'dev_a', token: TOKEN_B, platform: 'ios', environment: 'production' },
    ]);
    expect(await tokenRows(rig.db)).toEqual([{ device_id: 'dev_a', token: TOKEN_B }]);
    rig.stop();
  });

  it('未配对 / 已撤销设备上报被拒（NOT_FOUND），不落库', async () => {
    const rig = makeRig();
    await addDevice(rig.db, 'dev_revoked', 123);
    await expect(
      rig.push.registerToken('dev_missing', {
        platform: 'ios',
        token: TOKEN_A,
        environment: 'production',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      rig.push.registerToken('dev_revoked', {
        platform: 'ios',
        token: TOKEN_A,
        environment: 'production',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await tokenRows(rig.db)).toEqual([]);
    rig.stop();
  });

  it('listTargets 只列未撤销设备', async () => {
    const rig = makeRig();
    await addDevice(rig.db, 'dev_a');
    await rig.push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_A,
      environment: 'production',
    });
    // 直接模拟历史残留：设备被撤销后行还在（正常撤销路径会 clearToken）。
    await addDevice(rig.db, 'dev_b');
    await rig.push.registerToken('dev_b', {
      platform: 'ios',
      token: TOKEN_B,
      environment: 'production',
    });
    await rig.db
      .prepare("update remote_devices set revoked_at = 2 where device_id = 'dev_b'")
      .run();
    expect((await rig.push.listTargets()).map((t) => t.deviceId)).toEqual(['dev_a']);
    rig.stop();
  });
});

describe('RemotePushService: 授权请求触发推送', () => {
  it('approval.created → 向全部登记设备发 push.request；只含通用字段，不传 payload（无审批内容）', async () => {
    const rig = makeRig();
    await addDevice(rig.db, 'dev_a');
    await addDevice(rig.db, 'dev_b');
    await rig.push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_A,
      environment: 'sandbox',
    });
    await rig.push.registerToken('dev_b', {
      platform: 'ios',
      token: TOKEN_B,
      environment: 'production',
    });

    rig.events.emit('approval.created', { conversationId: 'conv_1', approval: approval('ap_1') });
    await flush();

    expect(rig.sent.map((s) => s.deviceId).sort()).toEqual(['dev_a', 'dev_b']);
    const requestA = rig.sent.find((s) => s.deviceId === 'dev_a')!.request;
    const requestB = rig.sent.find((s) => s.deviceId === 'dev_b')!.request;
    expect(requestA).toMatchObject({
      token: TOKEN_A,
      platform: 'ios',
      environment: 'sandbox',
    });
    expect(requestB).toMatchObject({
      token: TOKEN_B,
      platform: 'ios',
      environment: 'production',
    });
    // 请求只带投递必需字段：payload 缺省走中转通用文案（RELAY_PUSH_DEFAULT_*），
    // 审批详情 / 命令 / 工具参数 / 用户输入 / 对话正文一律不进入推送。
    for (const request of [requestA, requestB]) {
      expect(Object.keys(request).sort()).toEqual(
        ['environment', 'platform', 'requestId', 'token'].sort(),
      );
      expect(request.payload).toBeUndefined();
      expect(request.requestId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      const serialized = JSON.stringify(request);
      for (const secret of [
        'cat ~/.ssh',
        'ap_1',
        'conv_1',
        'bot_1',
        'run_1',
        RELAY_PUSH_DEFAULT_TITLE,
        RELAY_PUSH_DEFAULT_BODY,
      ]) {
        expect(serialized).not.toContain(secret);
      }
    }
    rig.stop();
  });

  it('同一授权请求（同一 approval.id）只推一次（事件重复投递去重）', async () => {
    const rig = makeRig();
    await addDevice(rig.db, 'dev_a');
    await rig.push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_A,
      environment: 'production',
    });
    rig.events.emit('approval.created', { conversationId: 'conv_1', approval: approval('ap_1') });
    rig.events.emit('approval.created', { conversationId: 'conv_1', approval: approval('ap_1') });
    await flush();
    expect(rig.sent).toHaveLength(1);
    // 不同授权请求正常再推。
    rig.events.emit('approval.created', { conversationId: 'conv_1', approval: approval('ap_2') });
    await flush();
    expect(rig.sent).toHaveLength(2);
    rig.stop();
  });

  it('没有登记 token 的授权请求不发送', async () => {
    const rig = makeRig();
    await addDevice(rig.db, 'dev_a');
    rig.events.emit('approval.created', { conversationId: 'conv_1', approval: approval('ap_1') });
    await flush();
    expect(rig.sent).toEqual([]);
    rig.stop();
  });

  it('中转不在线（send 返回 false）只跳过不发，不抛错、不影响后续', async () => {
    const rig = makeRig();
    await addDevice(rig.db, 'dev_a');
    await rig.push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_A,
      environment: 'production',
    });
    rig.sendResult.value = false;
    rig.events.emit('approval.created', { conversationId: 'conv_1', approval: approval('ap_1') });
    await flush();
    expect(rig.sent).toHaveLength(1);
    // 设备 token 保留（离线并非 token 失效）。
    expect(await tokenRows(rig.db)).toHaveLength(1);
    // 下一次授权请求照常尝试。
    rig.sendResult.value = true;
    rig.events.emit('approval.created', { conversationId: 'conv_1', approval: approval('ap_2') });
    await flush();
    expect(rig.sent).toHaveLength(2);
    rig.stop();
  });
});

describe('RemotePushService: 仅真弹卡才推送（自动授权不推）', () => {
  it('自动裁决定的 approval.created（approved/denied + autoApproved）不推送', async () => {
    const rig = makeRig();
    await addDevice(rig.db, 'dev_a');
    await rig.push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_A,
      environment: 'production',
    });
    rig.events.emit('approval.created', {
      conversationId: 'conv_1',
      approval: { ...approval('ap_auto_ok'), status: 'approved', autoApproved: true },
    });
    rig.events.emit('approval.created', {
      conversationId: 'conv_1',
      approval: { ...approval('ap_auto_no'), status: 'denied', autoApproved: true },
    });
    await flush();
    expect(rig.sent).toEqual([]);
    // 之后的真弹卡仍照常推。
    rig.events.emit('approval.created', {
      conversationId: 'conv_1',
      approval: approval('ap_user'),
    });
    await flush();
    expect(rig.sent).toHaveLength(1);
    rig.stop();
  });

  it('库内已 resolved / 自动决定的审批不推送（事件投递期间已被处理）', async () => {
    const rig = makeRig();
    await addDevice(rig.db, 'dev_a');
    await rig.push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_A,
      environment: 'production',
    });
    await insertApprovalRow(rig.db, 'ap_done', 'approved', true);
    await insertApprovalRow(rig.db, 'ap_cancelled', 'cancelled', false);
    await rig.push.handleApprovalCreated({
      conversationId: 'conv_1',
      approval: approval('ap_done'),
    });
    await rig.push.handleApprovalCreated({
      conversationId: 'conv_1',
      approval: approval('ap_cancelled'),
    });
    expect(rig.sent).toEqual([]);
    await insertApprovalRow(rig.db, 'ap_waiting', 'pending', false);
    await rig.push.handleApprovalCreated({
      conversationId: 'conv_1',
      approval: approval('ap_waiting'),
    });
    expect(rig.sent).toHaveLength(1);
    rig.stop();
  });

  it('真实审批链路：自动授权不推，manual 弹卡才推', async () => {
    const root = realpathSync(mkdtempSync(path.join(dir, 'approvals-')));
    const raw = openDatabase({
      path: path.join(root, 'main.db'),
      key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
    });
    runMigrations(raw, migrationsUrl('main'));
    const db = createSqliteDatabase(raw);
    const events = createEventBus<CoreEventsMap>();
    const sent: Array<{ deviceId: string; request: RelayPushRequest }> = [];
    const push = new RemotePushService({
      db,
      clock: { now: () => 1_800_000_000_000 },
      logger: fakeLogger,
      events,
      send: async (deviceId, request) => {
        sent.push({ deviceId, request });
        return true;
      },
    });
    const stopPush = push.start();
    await addDevice(db, 'dev_a');
    await push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_A,
      environment: 'production',
    });

    let mode: PermissionMode = 'auto';
    let source: PermissionModeSource = 'conversation';
    const clock = { now: () => 1_800_000_000_000 };
    const bots = new BotsService(db, clock);
    const conversations = new ConversationsService(db, clock);
    const messages = new MessagesService(db, clock);
    const bot = await bots.create({ identity: { name: 'Pusher' } });
    const conversationId = (await conversations.openDirect(bot.id)).conversation.id;
    const identity: RunIdentity = {
      runId: 'run_push',
      botId: bot.id,
      conversationId,
      loopType: 'task',
    };
    const approvals = new ApprovalsService({
      db,
      clock,
      logger: fakeLogger,
      paths: resolvePaths(root),
      homeDir: root,
      messages,
      conversations,
      bots,
      runs: { get: () => null, update: () => null } as never,
      secrets: { redact: (input: string) => input } as never,
      permissionMode: { effective: async () => ({ mode, source }) },
      botHomeTrusted: async () => false,
      workdirPath: async () => null,
      publish: (event, payload) => events.emit(event as never, payload as never),
      notify: () => {},
      audit: () => {},
    });

    // 自动档：非敏感 access 静态自动批准（#autoDecideSync 同样发 approval.created）→ 不推。
    const autoOutcome = await approvals.request(identity, 'access', {
      path: '/tmp/somewhere-auto',
      access: 'write',
      reason: 'build',
      sensitive: false,
    });
    expect(autoOutcome.decision).toBe('approved');
    expect(autoOutcome.approval.autoApproved).toBe(true);
    await flush();
    expect(sent).toEqual([]);

    // 非自动档：真弹卡等用户决定 → 推一次。
    mode = 'manual';
    source = 'conversation';
    const running = approvals.request(identity, 'access', {
      path: '/tmp/somewhere-manual',
      access: 'write',
      reason: 'build',
      sensitive: false,
    });
    const pending = await vi.waitFor(async () => {
      const items = await approvals.list(conversationId);
      const found = items.find((item) => item.status === 'pending');
      if (found === undefined) throw new Error('no pending approval yet');
      return found;
    });
    await flush();
    expect(sent).toHaveLength(1);
    await approvals.decide(pending.id, true, 'once');
    await expect(running).resolves.toMatchObject({ decision: 'approved' });
    await flush();
    expect(sent).toHaveLength(1);
    stopPush();
    push.dispose();
  });
});

describe('RemotePushService: push.result 处理', () => {
  async function sentFixture(): Promise<{ rig: Rig; request: RelayPushRequest }> {
    const rig = makeRig();
    await addDevice(rig.db, 'dev_a');
    await rig.push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_A,
      environment: 'production',
    });
    rig.events.emit('approval.created', { conversationId: 'conv_1', approval: approval('ap_1') });
    await flush();
    return { rig, request: rig.sent[0]!.request };
  }

  it('unregistered：清掉该设备 token；后续授权请求不再向它发送', async () => {
    const { rig, request } = await sentFixture();
    await rig.push.handleResult({
      requestId: request.requestId,
      status: 'unregistered',
      httpStatus: 410,
    });
    expect(await tokenRows(rig.db)).toEqual([]);
    rig.events.emit('approval.created', { conversationId: 'conv_1', approval: approval('ap_2') });
    await flush();
    expect(rig.sent).toHaveLength(1);
    rig.stop();
  });

  it('invalid：清掉该设备 token', async () => {
    const { rig, request } = await sentFixture();
    await rig.push.handleResult({
      requestId: request.requestId,
      status: 'invalid',
      reason: 'invalid token',
    });
    expect(await tokenRows(rig.db)).toEqual([]);
    rig.stop();
  });

  it('unregistered 但设备已重新上报新 token：不误清新的 token', async () => {
    const { rig, request } = await sentFixture();
    // 推送在途期间设备重新上报了新 token（旧 token 失效）。
    await rig.push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_B,
      environment: 'production',
    });
    await rig.push.handleResult({ requestId: request.requestId, status: 'unregistered' });
    expect(await tokenRows(rig.db)).toEqual([{ device_id: 'dev_a', token: TOKEN_B }]);
    rig.stop();
  });

  it('disabled / throttled / 可重试 failed：只记录，保留 token', async () => {
    const { rig, request } = await sentFixture();
    for (const result of [
      { requestId: request.requestId, status: 'disabled', reason: 'apns_not_configured' },
      { requestId: request.requestId, status: 'throttled', retryable: true },
      { requestId: request.requestId, status: 'failed', httpStatus: 503, retryable: true },
    ] satisfies RelayPushResult[]) {
      await rig.push.handleResult(result);
      expect(await tokenRows(rig.db)).toEqual([{ device_id: 'dev_a', token: TOKEN_A }]);
    }
    rig.stop();
  });

  it('sent：保留 token（正常成功）', async () => {
    const { rig, request } = await sentFixture();
    await rig.push.handleResult({ requestId: request.requestId, status: 'sent', httpStatus: 200 });
    expect(await tokenRows(rig.db)).toEqual([{ device_id: 'dev_a', token: TOKEN_A }]);
    rig.stop();
  });

  it('等不到 push.result：超时后清掉待决项（迟到的 unregistered 不再清 token）', async () => {
    vi.useFakeTimers();
    try {
      const rig = makeRig({ resultTimeoutMs: 5_000 });
      await addDevice(rig.db, 'dev_a');
      await rig.push.registerToken('dev_a', {
        platform: 'ios',
        token: TOKEN_A,
        environment: 'production',
      });
      rig.events.emit('approval.created', { conversationId: 'conv_1', approval: approval('ap_1') });
      await flush();
      const request = rig.sent[0]!.request;
      await vi.advanceTimersByTimeAsync(6_000);
      await flush();
      // 待决项已超时清理：迟到结果（无 pending）找不到目标设备，不动 token。
      await rig.push.handleResult({ requestId: request.requestId, status: 'unregistered' });
      expect(await tokenRows(rig.db)).toEqual([{ device_id: 'dev_a', token: TOKEN_A }]);
      rig.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RemotePushService: dispose', () => {
  it('stop 后不再响应 approval.created', async () => {
    const rig = makeRig();
    await addDevice(rig.db, 'dev_a');
    await rig.push.registerToken('dev_a', {
      platform: 'ios',
      token: TOKEN_A,
      environment: 'production',
    });
    rig.stop();
    rig.events.emit('approval.created', { conversationId: 'conv_1', approval: approval('ap_1') });
    await flush();
    expect(rig.sent).toEqual([]);
  });
});
