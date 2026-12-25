import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  IM_ALERT_EVENT,
  IM_FORWARD_TRUNCATED_SUFFIX,
  imAccountSetBotsInputSchema,
  type ImAccount,
} from '@kepcup/shared';

import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations, migrationTargetVersion } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { ImStore, type ImAccountRecord } from '../../src/im/store.js';
import { ImSessionHub } from '../../src/im/session.js';
import { renderForwardText, ImForwarder } from '../../src/im/forwarder.js';
import { ImService } from '../../src/im/service.js';
import { ILinkClient, ILinkSessionExpiredError } from '../../src/im/ilink.js';
import type { ILinkMessage } from '../../src/im/ilink.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import type { Message } from '@kepcup/shared';

/**
 * IM 通道（D107–D111，54 号文档）单测：迁移 0066 的表与枚举、store 的绑定 /
 * 转发开关语义、会话退避与 -14 暂停、转发文本渲染与入队过滤、ingest 扇出
 * （去重键含 botId、D111 自动补勾、风暴暂停、启用集过滤）。
 */

const logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as CoreLogger;

// --- 迁移 0066 -----------------------------------------------------------------

const root = mkdtempSync(path.join(tmpdir(), 'im-channel-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeDb(): SqliteDatabase {
  const home = path.join(root, `home-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(home, { recursive: true });
  const db = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  return db;
}

describe('migration 0066 (plugin im)', () => {
  it('creates im_accounts / im_account_bots and widens the kind CHECKs', () => {
    const db = makeDb();
    expect(migrationTargetVersion(migrationsUrl('main'))).toBeGreaterThanOrEqual(66);
    // plugin_instances 接受 'im'，拒绝未知 kind。
    db.prepare(
      "insert into plugins (id, version, origin, tier, state, enabled, package_sha256, dir, installed_at, updated_at) values ('io.a/im', '1.0.0', 'local', 'developer', 'installed', 1, 'a', 'io.a/im@1.0.0', 0, 0)",
    ).run();
    db.prepare(
      "insert into plugin_instances (id, plugin_id, kind, title, config_json, created_at, updated_at) values ('pli_1', 'io.a/im', 'im', 'x', '{}', 0, 0)",
    ).run();
    expect(() =>
      db
        .prepare(
          "insert into plugin_instances (id, plugin_id, kind, title, config_json, created_at, updated_at) values ('pli_2', 'io.a/im', 'sms', 'x', '{}', 0, 0)",
        )
        .run(),
    ).toThrow();
    // im_accounts：卸载级联（FK CASCADE）。
    db.prepare(
      "insert into im_accounts (id, instance_id, transport, api_base, label, status, config_json, created_at, updated_at) values ('ima_1', 'pli_1', 'ilink', 'https://ilinkai.weixin.qq.com', '微信', 'connecting', '{}', 0, 0)",
    ).run();
    db.prepare(
      "insert into im_account_bots (account_id, bot_id, forward_enabled, created_at) values ('ima_1', 'bot_a', 1, 0)",
    ).run();
    db.prepare('delete from plugin_instances where id = ?').run('pli_1');
    expect(db.prepare('select count(*) as n from im_accounts').get()).toEqual({ n: 0 });
    expect(db.prepare('select count(*) as n from im_account_bots').get()).toEqual({ n: 0 });
  });
});

// --- store ---------------------------------------------------------------------

function seedInstance(db: SqliteDatabase, pluginId = 'io.a/im', instanceId = 'pli_test'): void {
  db.prepare(
    "insert into plugins (id, version, origin, tier, state, enabled, package_sha256, dir, installed_at, updated_at) values (?, '1.0.0', 'local', 'developer', 'installed', 1, 'a', ?, 0, 0)",
  ).run(pluginId, `${pluginId}@1.0.0`);
  db.prepare(
    "insert into plugin_instances (id, plugin_id, kind, title, config_json, created_at, updated_at) values (?, ?, 'im', 'x', '{}', 0, 0)",
  ).run(instanceId, pluginId);
}

function accountRow(overrides: Partial<ImAccountRecord> = {}): ImAccountRecord {
  return {
    id: 'ima_test',
    instanceId: 'pli_test',
    transport: 'ilink',
    apiBase: 'https://ilinkai.weixin.qq.com',
    label: '微信',
    status: 'ready',
    lastError: null,
    lastInboundAt: null,
    lastOutboundAt: null,
    configJson: '{}',
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

describe('ImStore', () => {
  it('round-trips accounts and bindings; setForward is idempotent and reports change', async () => {
    const db = makeDb();
    seedInstance(db);
    const store = new ImStore(createSqliteDatabase(db));
    await store.insert(accountRow());
    expect((await store.get('ima_test'))?.label).toBe('微信');
    expect(await store.idByInstance('pli_test')).toBe('ima_test');
    expect(await store.countActiveForPlugin('io.a/im')).toBe(1);
    expect(await store.countActiveForPlugin('io.a/other')).toBe(0);

    expect(await store.setForward('ima_test', 'bot_a', true, 10)).toBe(false); // 绑定不存在
    expect(await store.replaceBots('ima_test', ['bot_a'], 1)).toBe(true);
    await store.setForward('ima_test', 'bot_a', true, 2);
    expect(await store.setForward('ima_test', 'bot_a', true, 3)).toBe(false); // 幂等
    expect(await store.setForward('ima_test', 'bot_a', false, 4)).toBe(true);
    let bindings = await store.bindings('ima_test');
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      botId: 'bot_a',
      forwardEnabled: false,
      forwardUpdatedAt: 4,
    });

    // 重复指定同一 Bot 幂等：保留同步开关与时间，不写库。
    await store.setForward('ima_test', 'bot_a', true, 5);
    expect(await store.replaceBots('ima_test', ['bot_a'], 6)).toBe(false);
    bindings = await store.bindings('ima_test');
    expect(bindings[0]!.forwardEnabled).toBe(true);
    expect(bindings[0]!.forwardUpdatedAt).toBe(5);
    expect(bindings[0]!.createdAt).toBe(1);

    // D156 多绑定：新集合是完整绑定集合（diff）——移除不在集合里的 Bot，补新 Bot。
    expect(await store.replaceBots('ima_test', ['bot_b'], 7)).toBe(true);
    bindings = await store.bindings('ima_test');
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      botId: 'bot_b',
      forwardEnabled: false,
      forwardUpdatedAt: null,
      createdAt: 7,
    });
    expect(await store.setForward('ima_test', 'bot_a', true, 8)).toBe(false);
    expect(await store.bindingsForBot('bot_a')).toEqual([]);
    expect((await store.bindingsForBot('bot_b')).map((row) => row.accountId)).toEqual(['ima_test']);

    // 同时绑定两个 Bot：新加的 bot_a 从默认态开始，已有的 bot_b 原样保留。
    expect(await store.replaceBots('ima_test', ['bot_a', 'bot_b'], 9)).toBe(true);
    bindings = await store.bindings('ima_test');
    expect(bindings).toHaveLength(2);
    expect(bindings.find((row) => row.botId === 'bot_a')).toMatchObject({
      forwardEnabled: false,
      forwardUpdatedAt: null,
      createdAt: 9,
    });
    expect(bindings.find((row) => row.botId === 'bot_b')).toMatchObject({
      forwardEnabled: false,
      createdAt: 7,
    });

    // 收敛回单个 Bot 时保留其同步开关与原始 created_at（diff 不重建保留行）。
    await store.setForward('ima_test', 'bot_b', true, 10);
    expect(await store.replaceBots('ima_test', ['bot_b'], 11)).toBe(true);
    bindings = await store.bindings('ima_test');
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      botId: 'bot_b',
      forwardEnabled: true,
      forwardUpdatedAt: 10,
      createdAt: 7,
    });
    expect(await store.bindingsForBot('bot_a')).toEqual([]);

    // 解除全部绑定；删 Bot 只清它的绑定。
    expect(await store.replaceBots('ima_test', [], 12)).toBe(true);
    expect(await store.bindings('ima_test')).toEqual([]);
    expect(await store.replaceBots('ima_test', [], 13)).toBe(false);
    await store.replaceBots('ima_test', ['bot_b'], 14);
    expect(await store.deleteBindingsForBot('bot_b')).toBe(1);
    expect((await store.bindings('ima_test')).length).toBe(0);
    await store.delete('ima_test');
    expect(await store.get('ima_test')).toBeNull();
  });
});

// --- session hub ---------------------------------------------------------------

interface FakeClientState {
  getUpdates: (
    token: string,
    cursor: string,
  ) => Promise<{ cursor: string; msgs: ILinkMessage[] } | null>;
}

describe('ImSessionHub', () => {
  it('long-polls, forwards batches, and pauses on -14 without crashing', async () => {
    const state: FakeClientState = {
      // 生产里 getupdates 是长轮询（服务器挂住 ~35s）——测试桩必须同样「等」，
      // 否则 hub 的成功循环会变成微任务风暴把测试进程饿死。
      getUpdates: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { cursor: 'c1', msgs: [basicMessage('m1')] };
      },
    };
    const hubDb = makeDb();
    seedInstance(hubDb);
    const store = new ImStore(createSqliteDatabase(hubDb));
    await store.insert(accountRow({ configJson: '{}' }));
    const batches: string[][] = [];
    let expired = 0;
    const hub = new ImSessionHub({
      load: async (id) => store.get(id),
      token: async () => 'token',
      saveCursor: async (id, cursor) => {
        const row = await store.get(id);
        if (row !== null) await store.patch(id, { configJson: JSON.stringify({ cursor }) });
      },
      onReady: () => undefined,
      onMessages: (id, msgs) => {
        batches.push(msgs.map((m) => String(m.message_id)));
      },
      onFailure: () => undefined,
      onSessionExpired: () => {
        expired += 1;
      },
      onAuthFailed: () => undefined,
      openClient: () =>
        ({
          notify: async () => undefined,
          getUpdates: (token: string, cursor: string) => state.getUpdates(token, cursor),
        }) as never,
      backoffMs: () => 1,
      sessionPauseMs: 5,
    });
    hub.start('ima_test');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(batches).toEqual([['m1']]);
    // -14：会话暂停回调触发，一小时后自动重试（暂停时长注入为 5ms）。
    state.getUpdates = async () => {
      throw new ILinkSessionExpiredError(-14, 'session timeout');
    };
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(expired).toBeGreaterThanOrEqual(1);
    hub.stopAll();
  });
});

function basicMessage(messageId: string): ILinkMessage {
  return {
    message_id: messageId,
    from_user_id: 'user_a',
    message_type: 1,
    item_list: [{ type: 1, text_item: { text: '今天天气怎么样' } }],
    context_token: 'ctx_1',
  };
}

// --- forwarder -----------------------------------------------------------------

describe('renderForwardText', () => {
  it('strips markdown and truncates with the suffix', () => {
    expect(renderForwardText('## 标题\n**加粗** 与 `code`')).toBe('标题\n加粗 与 code');
    expect(renderForwardText('[链接](https://a.example.com)')).toBe(
      '链接（https://a.example.com）',
    );
    const long = 'K'.repeat(2500);
    const rendered = renderForwardText(long);
    expect(rendered.startsWith('K'.repeat(2000))).toBe(true);
    expect(rendered.endsWith(IM_FORWARD_TRUNCATED_SUFFIX)).toBe(true);
  });
});

describe('ImForwarder', () => {
  function message(overrides: Partial<Message> = {}): Message {
    return {
      id: 'msg_1',
      conversationId: 'conv_1',
      seq: 1,
      senderType: 'bot',
      senderBotId: 'bot_a',
      kind: 'text',
      content: { text: '回复内容' },
      replyTo: null,
      mentions: [],
      batchId: null,
      runId: null,
      status: 'normal',
      editedAt: null,
      createdAt: 0,
      attachments: [],
      ownerBotId: null,
      taskId: null,
      ...overrides,
    } as Message;
  }

  function rig(conversation: { type: string; directBotId: string | null } | null) {
    const enqueued: Array<{ messageId: string; botId: string; text: string }> = [];
    const forwarder = new ImForwarder({
      im: {
        enqueueForwards: (input: { messageId: string; botId: string; text: string }) =>
          enqueued.push(input),
      } as never,
      conversations: {
        get: (id: string) => (conversation === null ? null : ({ id, ...conversation } as never)),
      } as never,
      logger,
    });
    return { forwarder, enqueued };
  }

  it('mirrors bot text replies in direct conversations only', async () => {
    const direct = rig({ type: 'direct', directBotId: 'bot_a' });
    await direct.forwarder.handleMessage(message());
    expect(direct.enqueued).toEqual([
      { conversationId: 'conv_1', messageId: 'msg_1', botId: 'bot_a', text: '回复内容' },
    ]);
    // 项目会话 / 用户消息 / 非文本：不转发。
    const project = rig({ type: 'project', directBotId: null });
    await project.forwarder.handleMessage(message({ conversationId: 'conv_p' }));
    expect(project.enqueued).toEqual([]);
    const none = rig(null);
    await none.forwarder.handleMessage(message());
    expect(none.enqueued).toEqual([]);
    const user = rig({ type: 'direct', directBotId: 'bot_a' });
    await user.forwarder.handleMessage(message({ senderType: 'user', senderBotId: null }));
    expect(user.enqueued).toEqual([]);
  });
});

describe('ILinkClient long-poll timeouts', () => {
  /** 永不响应的 fetch：只在客户端 abort 时以 AbortError 拒绝（模拟服务器挂住）。 */
  function hangingFetch(): typeof fetch {
    return ((_url: unknown, init?: { signal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('This operation was aborted', 'AbortError')),
        );
      })) as unknown as typeof fetch;
  }

  it('qrcode status poll maps the long-poll abort to wait', async () => {
    const client = new ILinkClient({
      apiBase: 'https://x.example.com',
      logger,
      fetchImpl: hangingFetch(),
      qrPollTimeoutMs: 30,
    });
    const status = await client.pollQrcodeStatus('qr');
    expect(status.status).toBe('wait');
  }, 10_000);

  it('getUpdates maps the long-poll abort to no data (null)', async () => {
    const client = new ILinkClient({
      apiBase: 'https://x.example.com',
      logger,
      fetchImpl: hangingFetch(),
      pollTimeoutMs: 30,
    });
    const batch = await client.getUpdates('token', 'c0');
    expect(batch).toBeNull();
  }, 10_000);

  it('sendText 每个请求都带 X-WECHAT-UIN（缺它 sendmessage 被 ret -2 invalid arguments 打回）', async () => {
    const seen: Array<Record<string, string>> = [];
    const fetchImpl = ((_url: unknown, init?: { headers?: Record<string, string> }) => {
      seen.push(init?.headers ?? {});
      return Promise.resolve(new Response(JSON.stringify({ ret: 0 }), { status: 200 }));
    }) as unknown as typeof fetch;
    const client = new ILinkClient({ apiBase: 'https://x.example.com', logger, fetchImpl });
    const result = await client.sendText({ token: 't', toUserId: 'u', text: 'hi' });
    expect(result.ok).toBe(true);
    expect(seen.length).toBe(1);
    expect(seen[0]!['X-WECHAT-UIN']).toBeTruthy();
  });
});

// --- service ingest ------------------------------------------------------------

async function serviceRig(
  options: {
    pluginEnabled?: boolean;
    /** 预置绑定的归属 Bot；null = 未绑定；缺省 'bot_a'。 */
    boundBot?: string | null;
    /** 覆盖账号 config_json（回归 legacy camelCase 形态用）。 */
    configJson?: string;
    /** 注入 sendmessage 响应；默认成功。 */
    sendResult?: { ok: boolean; code: number; errmsg: string };
  } = {},
) {
  const db = makeDb();
  seedInstance(db);
  const dataDb = createSqliteDatabase(db);
  const store = new ImStore(dataDb);
  await store.insert(
    accountRow({
      configJson: options.configJson ?? JSON.stringify({ ilink_user_id: 'user_a', cursor: '' }),
    }),
  );
  const sent: Array<{ toUserId: string; text: string; contextToken?: string }> = [];
  const enqueued: Array<{
    type: string;
    payload: Record<string, unknown>;
    dedupeKey?: string;
    botId?: string;
  }> = [];
  const notices: Array<{ key: string; text: string }> = [];
  const systemEvents: string[] = [];
  const alerts: Array<{ botId: string; conversationId: string; text: string }> = [];
  // messages.append / deliverAlert 都往真实 messages 表落行：runAlertJob 的幂等
  // 查询（#cardExists / #wakeExists 走 json_extract SQL）要在真实 schema 上编译
  // 执行——回归：wakeExists 曾引用不存在的 event 列，作业在线上 prepare 即崩。
  let fakeSeq = 1;
  const insertFakeMessage = (conversationId: string, content: Record<string, unknown>): string => {
    const id = `msg_${fakeSeq++}`;
    db.pragma('foreign_keys = OFF');
    try {
      db.prepare(
        "insert into messages (id, conversation_id, seq, sender_type, kind, content_json, created_at) values (?, ?, ?, 'system', ?, ?, 1000)",
      ).run(
        id,
        conversationId,
        fakeSeq - 1,
        content.event === undefined ? 'card' : 'system_event',
        JSON.stringify(content),
      );
    } finally {
      db.pragma('foreign_keys = ON');
    }
    return id;
  };
  const forwardToggles: Array<{ botId: string; enabled: boolean }> = [];
  const boundBot = options.boundBot === undefined ? 'bot_a' : options.boundBot;
  // 预置独占归属（允许空 = 未绑定；forward_enabled 初始为 0，模拟 D111 初始态）。
  if (boundBot !== null) await store.replaceBots('ima_test', [boundBot], 0);
  const service = new ImService({
    db: dataDb,
    clock: { now: () => 1000 },
    logger,
    secrets: {
      getValue: () => 'token',
      setValue: () => undefined,
      removeValue: () => undefined,
      hasValue: () => true,
      names: () => [],
    } as never,
    bots: {
      get: (botId: string) => ({ id: botId, name: botId, status: 'active' }) as never,
    } as never,
    conversations: {
      openDirect: (botId: string) => ({
        conversation: { id: `conv_${botId}`, created: true },
        created: true,
      }),
    } as never,
    messages: {
      append: (input: {
        conversationId: string;
        kind: string;
        event?: string;
        text?: string;
        cardIm?: Record<string, unknown>;
      }) => {
        const id = insertFakeMessage(input.conversationId, {
          ...(input.event !== undefined ? { event: input.event } : {}),
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.cardIm ?? {}),
        });
        systemEvents.push(input.event ?? input.kind);
        return { id, content: {} } as never;
      },
    } as never,
    jobs: {
      enqueue: (input: {
        type: string;
        payload: Record<string, unknown>;
        dedupeKey?: string;
        botId?: string;
      }) => enqueued.push(input),
    } as never,
    taint: { mark: async () => undefined },
    deliverAlert: (input: { botId: string; conversationId: string; text: string }) => {
      alerts.push(input);
      // 模拟 orchestrator.deliverEventToBot：唤醒系统事件落 messages 表（$.event/$.text）。
      insertFakeMessage(input.conversationId, { event: IM_ALERT_EVENT, text: input.text });
    },
    publishAccount: () => undefined,
    publishMessage: () => undefined,
    notice: (notice: { key: string; text: string }) => notices.push(notice),
    instanceOwner: {
      ownerOf: async () => ({ pluginId: 'io.a/im' }),
      pluginName: async () => '微信',
      botTokenSecretName: () => 'plugin:io_a_sim:instance:pli_test:bot_token',
    },
    instances: {
      create: async () => ({ id: 'pli_new' }) as never,
      update: async () => ({ id: 'pli_test' }) as never,
    },
    pluginEnabledForBot: async () => options.pluginEnabled ?? true,
    openClient: () =>
      ({
        notify: async () => undefined,
        getUpdates: async () => null,
        sendText: async (input: { toUserId: string; text: string; contextToken?: string }) => {
          sent.push(input);
          return options.sendResult ?? { ok: true, code: 0, errmsg: '' };
        },
      }) as never,
  });
  return { store, service, enqueued, notices, systemEvents, forwardToggles, alerts, db, sent };
}

describe('ImService ingest', () => {
  it('独占绑定：入站只扇出到归属 Bot 并自动补勾（D111）', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a' });
    await rig.service.ingest('ima_test', [basicMessage('m1')]);
    expect(rig.enqueued.map((job) => job.type)).toEqual(['im_alert']);
    expect(rig.enqueued[0]!.dedupeKey).toBe('im:ima_test:m1:bot_a');
    // D111：归属绑定自动补勾 + 一次性提示 + 对话内系统事件。
    expect((await rig.store.bindings('ima_test'))[0]!.forwardEnabled).toBe(true);
    expect(rig.notices.filter((notice) => notice.key.startsWith('im-sync:')).length).toBe(1);
    expect(rig.systemEvents.filter((event) => event === 'im_sync_enabled').length).toBe(1);
  });

  it('already-enabled bindings do not re-notify; unbound accounts get one notice', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a' });
    await rig.service.ingest('ima_test', [basicMessage('m1')]);
    expect(rig.notices.length).toBe(1);
    // 第二条入站：开关已开，不再提示。
    await rig.service.ingest('ima_test', [basicMessage('m2')]);
    expect(rig.notices.length).toBe(1);
    expect(rig.enqueued.length).toBe(2);
    expect(rig.enqueued[1]!.dedupeKey).toBe('im:ima_test:m2:bot_a');

    const unbound = await serviceRig({ boundBot: null });
    await unbound.service.ingest('ima_test', [basicMessage('m1')]);
    expect(unbound.enqueued.length).toBe(0);
    expect(unbound.notices.some((notice) => notice.key === 'im-unbound:ima_test')).toBe(true);
  });

  it('drops unauthorized sources and pauses bindings over the hourly alert cap', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a' });
    // 陌生来源（ilinkUserId 已知）：丢弃。
    await rig.service.ingest('ima_test', [{ ...basicMessage('m1'), from_user_id: 'stranger' }]);
    expect(rig.enqueued.length).toBe(0);
    // 风暴：超过 IM_MAX_ALERTS_PER_HOUR 后该绑定暂停、不再入队。
    for (let index = 0; index < 32; index++) {
      await rig.service.ingest('ima_test', [basicMessage(`m${index}`)]);
    }
    const paused = (await rig.store.bindings('ima_test'))[0]!;
    expect(paused.alertsPaused).toBe(true);
    expect(rig.enqueued.length).toBeLessThan(32);
    expect(rig.notices.some((notice) => notice.key.startsWith('im-paused:'))).toBe(true);
  });

  it('bindings of bots without the owning plugin enabled are invisible (启用集过滤)', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a', pluginEnabled: false });
    await rig.service.ingest('ima_test', [basicMessage('m1')]);
    expect(rig.enqueued.length).toBe(0);
    expect((await rig.store.bindings('ima_test'))[0]!.forwardEnabled).toBe(false);
  });

  it('config 缺 ilink_user_id 时用首条入站锁定授权用户，之后陌生来源被拒（自愈）', async () => {
    const rig = await serviceRig({
      boundBot: 'bot_a',
      configJson: JSON.stringify({ cursor: 'c0' }),
    });
    await rig.service.ingest('ima_test', [basicMessage('m1')]);
    const row = rig.db
      .prepare('select config_json from im_accounts where id = ?')
      .get('ima_test') as {
      config_json: string;
    };
    expect((JSON.parse(row.config_json) as Record<string, unknown>).ilink_user_id).toBe('user_a');
    expect(rig.enqueued.length).toBe(1);
    await rig.service.ingest('ima_test', [{ ...basicMessage('m2'), from_user_id: 'stranger' }]);
    expect(rig.enqueued.length).toBe(1);
  });
});

describe('ImService 多 Bot 绑定（D156）', () => {
  async function addSecondAccount(
    rig: Awaited<ReturnType<typeof serviceRig>>,
    accountId: string,
    instanceId: string,
    label: string,
  ): Promise<void> {
    rig.db
      .prepare(
        "insert into plugin_instances (id, plugin_id, kind, title, config_json, created_at, updated_at) values (?, 'io.a/im', 'im', ?, '{}', 0, 0)",
      )
      .run(instanceId, label);
    await rig.store.insert(accountRow({ id: accountId, instanceId, label }));
  }

  it('X 改绑到 B 时自动移除 A 的指定；Y 的归属与同步开关不受影响', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a' });
    await addSecondAccount(rig, 'ima_y', 'pli_y', '微信Y');
    await rig.store.replaceBots('ima_y', ['bot_a'], 1);
    await rig.store.setForward('ima_y', 'bot_a', true, 2);
    await rig.store.setForward('ima_test', 'bot_a', true, 3);

    await rig.service.setBots('ima_test', ['bot_b']);

    expect(await rig.store.bindings('ima_test')).toEqual([
      expect.objectContaining({ accountId: 'ima_test', botId: 'bot_b', forwardEnabled: false }),
    ]);
    expect((await rig.store.bindings('ima_y'))[0]).toMatchObject({
      accountId: 'ima_y',
      botId: 'bot_a',
      forwardEnabled: true,
    });
    expect(await rig.store.bindingsForBot('bot_a')).toEqual([
      expect.objectContaining({ accountId: 'ima_y' }),
    ]);
    expect(await rig.store.bindingsForBot('bot_b')).toEqual([
      expect.objectContaining({ accountId: 'ima_test' }),
    ]);

    // 列表投影：重开 A 的卡片时 X 显示为未绑定；B 的卡片显示已绑定（未开同步）；Y 仍在 A。
    const views = await rig.service.listAccounts();
    const xView = views.find((account) => account.id === 'ima_test')!;
    const yView = views.find((account) => account.id === 'ima_y')!;
    expect(xView.botIds).toEqual(['bot_b']);
    expect(xView.forwardBotIds).toEqual([]);
    expect(yView.botIds).toEqual(['bot_a']);
    expect(yView.forwardBotIds).toEqual(['bot_a']);
  });

  it('重复指定同一 Bot 幂等（保留同步开关）；可同时绑定多个 Bot，超过上限报 INVALID_INPUT', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a' });
    await rig.store.setForward('ima_test', 'bot_a', true, 2);
    await rig.service.setBots('ima_test', ['bot_a']);
    expect((await rig.store.bindings('ima_test'))[0]).toMatchObject({
      botId: 'bot_a',
      forwardEnabled: true,
      forwardUpdatedAt: 2,
    });

    // 同一个 Bot 重复传入按去重后的 1 个处理（幂等）。
    await rig.service.setBots('ima_test', ['bot_a', 'bot_a']);
    expect((await rig.store.bindings('ima_test'))[0]).toMatchObject({
      botId: 'bot_a',
      forwardEnabled: true,
      forwardUpdatedAt: 2,
    });

    // 多绑定：bot_b 新加入（默认态），bot_a 保留同步开关。
    await rig.service.setBots('ima_test', ['bot_a', 'bot_b']);
    const bindings = await rig.store.bindings('ima_test');
    expect(bindings.map((row) => row.botId).sort()).toEqual(['bot_a', 'bot_b']);
    expect(bindings.find((row) => row.botId === 'bot_a')).toMatchObject({
      forwardEnabled: true,
      forwardUpdatedAt: 2,
    });
    expect(bindings.find((row) => row.botId === 'bot_b')).toMatchObject({ forwardEnabled: false });

    // 超过绑定上限（32）拒绝且不改绑定集合。
    const tooMany = Array.from({ length: 33 }, (_, index) => `bot_${index}`);
    await expect(rig.service.setBots('ima_test', tooMany)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    expect((await rig.store.bindings('ima_test')).length).toBe(2);
  });

  it('改绑后读取路径：旧 Bot 不再入站唤醒/出站转发 X，Y 仍正常；入站只唤醒新 Bot', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a' });
    await addSecondAccount(rig, 'ima_y', 'pli_y', '微信Y');
    await rig.store.replaceBots('ima_y', ['bot_a'], 1);
    await rig.store.setForward('ima_y', 'bot_a', true, 2);
    await rig.store.setForward('ima_test', 'bot_a', true, 3);

    await rig.service.setBots('ima_test', ['bot_b']);
    // 旧的同步开关写入被条件守卫拒绝，不会在 A 上复活。
    await rig.service.setForward('ima_test', 'bot_a', true);
    expect((await rig.store.bindings('ima_test'))[0]).toMatchObject({
      botId: 'bot_b',
      forwardEnabled: false,
    });

    // 入站 X：只唤醒 B，并只给 B 自动补勾（A 不再受影响）。
    await rig.service.ingest('ima_test', [basicMessage('m1')]);
    expect(rig.enqueued.filter((job) => job.type === 'im_alert').map((job) => job.botId)).toEqual([
      'bot_b',
    ]);
    expect((await rig.store.bindings('ima_test'))[0]!.forwardEnabled).toBe(true);

    // 历史排队中的 A 告警作业：绑定校验不通过 → 不贴卡不唤醒。
    const alertsBefore = rig.alerts.length;
    await rig.service.runAlertJob({
      id: 'job_im_old',
      type: 'im_alert',
      bot_id: 'bot_a',
      conversation_id: 'conv_bot_a',
      payload_json: JSON.stringify({
        accountId: 'ima_test',
        botId: 'bot_a',
        msgId: 'm1',
        key: 'im:ima_test:m1:bot_a',
        channel: '微信',
        summary: '早先的消息',
      }),
    } as never);
    expect(rig.alerts.length).toBe(alertsBefore);

    // 出站：A 的回复只转发到 Y，不含已转走的 X。
    const beforeA = rig.enqueued.length;
    await rig.service.enqueueForwards({
      conversationId: 'conv_bot_a',
      messageId: 'msg_a1',
      botId: 'bot_a',
      text: 'A 的回复',
    });
    expect(
      rig.enqueued
        .slice(beforeA)
        .filter((job) => job.type === 'im_forward')
        .map((job) => job.payload.accountId),
    ).toEqual(['ima_y']);

    // 历史排队中的 A→X 转发作业：绑定校验不通过 → 静默丢弃。
    await rig.service.runForwardJob({
      id: 'job_f_old',
      type: 'im_forward',
      bot_id: 'bot_a',
      conversation_id: 'conv_bot_a',
      payload_json: JSON.stringify({
        accountId: 'ima_test',
        botId: 'bot_a',
        conversationId: 'conv_bot_a',
        messageId: 'msg_old',
        text: '旧回复',
      }),
    } as never);
    expect(rig.sent).toEqual([]);

    // B 的回复转发到 X。
    const beforeB = rig.enqueued.length;
    await rig.service.enqueueForwards({
      conversationId: 'conv_bot_b',
      messageId: 'msg_b1',
      botId: 'bot_b',
      text: 'B 的回复',
    });
    expect(
      rig.enqueued
        .slice(beforeB)
        .filter((job) => job.type === 'im_forward')
        .map((job) => job.payload.accountId),
    ).toEqual(['ima_test']);
  });

  it('自动补勾写入未生效（归属已转走/并发失败）时不发提示与系统事件', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a' });
    const spy = vi.spyOn(ImStore.prototype, 'setForward').mockResolvedValue(false);
    try {
      await rig.service.ingest('ima_test', [basicMessage('m1')]);
      expect(rig.notices.filter((notice) => notice.key.startsWith('im-sync:'))).toEqual([]);
      expect(rig.systemEvents.filter((event) => event === 'im_sync_enabled')).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('RPC 契约：多 Bot 集合允许，超过 32 个拒绝', () => {
    expect(
      imAccountSetBotsInputSchema.safeParse({ id: 'ima_test', botIds: ['bot_a', 'bot_a'] }).success,
    ).toBe(true);
    expect(
      imAccountSetBotsInputSchema.safeParse({ id: 'ima_test', botIds: ['bot_a', 'bot_b'] }).success,
    ).toBe(true);
    expect(
      imAccountSetBotsInputSchema.safeParse({
        id: 'ima_test',
        botIds: Array.from({ length: 33 }, (_, index) => `bot_${index}`),
      }).success,
    ).toBe(false);
  });

  it('并发 setBots 同一账号最终落到其中一个集合（无半写）', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a' });
    const results = await Promise.allSettled([
      rig.service.setBots('ima_test', ['bot_b']),
      rig.service.setBots('ima_test', ['bot_c']),
    ]);
    for (const result of results) expect(result.status).toBe('fulfilled');
    const bindings = await rig.store.bindings('ima_test');
    expect(bindings).toHaveLength(1);
    expect(['bot_b', 'bot_c']).toContain(bindings[0]!.botId);
    const row = rig.db
      .prepare('select count(*) as n from im_account_bots where account_id = ?')
      .get('ima_test') as { n: number };
    expect(row.n).toBe(1);
  });
});

describe('ImService runAlertJob', () => {
  it('贴卡并唤醒一次；重跑幂等（幂等 SQL 在真实 messages 表 schema 上执行）', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a' });
    const job = {
      id: 'job_im1',
      type: 'im_alert',
      bot_id: 'bot_a',
      conversation_id: 'conv_bot_a',
      payload_json: JSON.stringify({
        accountId: 'ima_test',
        botId: 'bot_a',
        msgId: 'm1',
        key: 'im:ima_test:m1:bot_a',
        channel: '微信',
        summary: '今天天气怎么样',
      }),
    } as never;
    await rig.service.runAlertJob(job);
    // 贴卡 + 唤醒各一次（回归：wakeExists 引用不存在的列时 prepare 即抛 SQLITE_ERROR）。
    expect(rig.systemEvents).toContain('card');
    expect(rig.alerts).toEqual([
      {
        botId: 'bot_a',
        conversationId: 'conv_bot_a',
        text: expect.stringContaining('im_alert ima_test m1'),
      },
    ]);
    // 重跑：卡与唤醒都已存在 → 不再贴卡、不再唤醒。
    await rig.service.runAlertJob(job);
    expect(rig.systemEvents.filter((event) => event === 'card').length).toBe(1);
    expect(rig.alerts.length).toBe(1);
  });

  it('复检属主插件启用集：投递前 Bot 移除了插件则静默丢弃（不贴卡、不唤醒）', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a', pluginEnabled: false });
    const job = {
      id: 'job_im2',
      type: 'im_alert',
      bot_id: 'bot_a',
      conversation_id: 'conv_bot_a',
      payload_json: JSON.stringify({
        accountId: 'ima_test',
        botId: 'bot_a',
        msgId: 'm2',
        key: 'im:ima_test:m2:bot_a',
        channel: '微信',
        summary: '不应投递',
      }),
    } as never;
    await rig.service.runAlertJob(job);
    expect(rig.systemEvents).toEqual([]);
    expect(rig.alerts).toEqual([]);
  });
});

// --- config_json 存储契约（回归 2026-11-03 线上转发失败） ----------------------------

describe('ImService config_json 写入契约', () => {
  function accountConfig(rig: Awaited<ReturnType<typeof serviceRig>>): Record<string, unknown> {
    const row = rig.db
      .prepare('select config_json from im_accounts where id = ?')
      .get('ima_test') as {
      config_json: string;
    };
    return JSON.parse(row.config_json) as Record<string, unknown>;
  }

  it('入站写 context_token / cursor 时保留登录元数据（回归：写回解析视图把 ilink_user_id 冲掉）', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a' });
    await rig.service.ingest('ima_test', [basicMessage('m1')]);
    const config = accountConfig(rig);
    expect(config.ilink_user_id).toBe('user_a');
    expect(config.context_token).toBe('ctx_1');
    // 不再残留 camelCase 解析视图。
    expect(config.ilinkUserId).toBeUndefined();
    expect(config.forwardTimes).toBeUndefined();
  });

  it('legacy camelCase 配置自愈：转发用 ilinkUserId 恢复出的 to_user_id，写回后归一为 snake_case', async () => {
    const rig = await serviceRig({
      boundBot: 'bot_a',
      configJson: JSON.stringify({ ilinkUserId: 'user_legacy', ilinkBotId: 'bot_x', cursor: '' }),
    });
    await rig.store.setForward('ima_test', 'bot_a', true, 0);
    await rig.service.runForwardJob({
      id: 'job_f1',
      type: 'im_forward',
      bot_id: 'bot_a',
      conversation_id: 'conv_bot_a',
      payload_json: JSON.stringify({
        accountId: 'ima_test',
        botId: 'bot_a',
        conversationId: 'conv_bot_a',
        messageId: 'msg_bot_1',
        text: '回复文本',
      }),
    } as never);
    expect(rig.sent).toEqual([{ token: 'token', toUserId: 'user_legacy', text: '回复文本' }]);
    const config = accountConfig(rig);
    expect(config.ilink_user_id).toBe('user_legacy');
    expect(config.forward_times).toEqual([1000]);
    expect(config.ilinkUserId).toBeUndefined();
  });

  it('转发失败写回 forward_failures 时同样保留 ilink_user_id', async () => {
    const rig = await serviceRig({
      boundBot: 'bot_a',
      configJson: JSON.stringify({ ilink_user_id: 'user_a', ilink_bot_id: 'bot_x' }),
      sendResult: { ok: false, code: -2, errmsg: 'invalid arguments' },
    });
    await rig.store.setForward('ima_test', 'bot_a', true, 0);
    await expect(
      rig.service.runForwardJob({
        id: 'job_f2',
        type: 'im_forward',
        bot_id: 'bot_a',
        conversation_id: 'conv_bot_a',
        payload_json: JSON.stringify({
          accountId: 'ima_test',
          botId: 'bot_a',
          conversationId: 'conv_bot_a',
          messageId: 'msg_bot_2',
          text: '回复文本',
        }),
      } as never),
    ).rejects.toThrow(/im_forward failed/);
    const config = accountConfig(rig);
    expect(config.ilink_user_id).toBe('user_a');
    expect(config.ilink_bot_id).toBe('bot_x');
    expect(config.forward_failures).toBe(1);
  });
});

// --- public projection ----------------------------------------------------------

describe('ImService publicAccount', () => {
  it('hides cursors / tokens and projects binding flags', async () => {
    const rig = await serviceRig({ boundBot: 'bot_a' });
    await rig.store.setForward('ima_test', 'bot_a', true, 5);
    const account = (await rig.service.listAccounts())[0] as ImAccount;
    expect(account.botIds).toEqual(['bot_a']);
    expect(account.forwardBotIds).toEqual(['bot_a']);
    expect(account.pluginId).toBe('io.a/im');
    const serialized = JSON.stringify(account);
    expect(serialized).not.toContain('cursor');
    expect(serialized).not.toContain('context_token');
    expect(serialized).not.toContain('forward_times');
  });
});
