import { afterEach, describe, expect, it } from 'vitest';
import { createTestStack, makeBot, openDirect, waitFor, type TestStack } from '@kepcup/testkit';
import type { Bot, MailAccount } from '@kepcup/shared';
import type { MailAccountRecord } from '../../src/mail/store.js';
import type { FetchedMail } from '../../src/mail/message.js';
import type { JobRow } from '../../src/domain/jobs.js';
import { MailService } from '../../src/mail/service.js';
import { rawMain } from '../support/raw-db.js';

/**
 * 邮件账号作用域（P2 注入模型 + 绑定）：Bot 只能看到 / 接收 / 处理自己插件设置里
 * 勾选（绑定）的账号，且该账号的属主插件必须在 Bot 的启用集里。插件被移除 / 停用后
 * 残留的绑定不得继续推送，未勾选的账号不得推送，跨账号也不得串台。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

let seedSeq = 0;

function seedPluginInstance(stack: TestStack, pluginId: string): string {
  const db = rawMain(stack.core.services);
  db.prepare(
    `insert into plugins (id, version, origin, tier, state, enabled, package_sha256, marketplace, dir, update_to, update_snapshot, config_json, installed_at, updated_at)
     values (?, '1.0.0', 'local', 'developer', 'installed', 1, 'seeded', NULL, ?, NULL, NULL, '{}', 0, 0)
     on conflict(id) do nothing`,
  ).run(pluginId, `${pluginId}@1.0.0`);
  const id = `pli_scope_${seedSeq++}`;
  db.prepare(
    `insert into plugin_instances (id, plugin_id, kind, title, config_json, created_at, updated_at)
     values (?, ?, 'mail', 'seeded', '{}', 0, 0)`,
  ).run(id, pluginId);
  return id;
}

async function seedAccount(
  stack: TestStack,
  options: { id: string; address: string; pluginId: string | null },
): Promise<string> {
  const mail = stack.core.services.mail!;
  const now = Date.now();
  const row: MailAccountRecord = {
    id: options.id,
    address: options.address,
    label: options.address,
    provider: 'custom',
    instanceId: options.pluginId === null ? null : seedPluginInstance(stack, options.pluginId),
    imapHost: '127.0.0.1',
    imapPort: 993,
    imapSecure: 'ssl',
    smtpHost: '127.0.0.1',
    smtpPort: 465,
    smtpSecure: 'ssl',
    username: options.address,
    mode: 'auto',
    pollIntervalSec: 300,
    status: 'paused',
    listen: null,
    lastUid: 0,
    uidValidity: null,
    unseenCount: null,
    lastError: null,
    lastOkAt: null,
    failureStreak: 0,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  await mail.store.insert(row);
  return options.id;
}

async function setPlugins(stack: TestStack, bot: Bot, pluginIds: string[]): Promise<Bot> {
  const domain = stack.core.services.domain!;
  return await domain.bots.update(bot.id, {
    ...bot.profile,
    runtime: { ...bot.profile.runtime, plugin_ids: pluginIds },
  });
}

function message(uid: number): FetchedMail {
  return {
    uid,
    from: 'sender@example.com',
    to: ['dest@example.com'],
    subject: `邮件 ${uid}`,
    date: '',
    text: `正文 ${uid}`,
    attachments: [],
  };
}

function alertBotIds(stack: TestStack, accountId: string, uid: number): string[] {
  const rows = rawMain(stack.core.services)
    .prepare(
      `select bot_id from jobs where type = 'mail_alert' and dedupe_key like ? order by bot_id`,
    )
    .all(`mail:${accountId}:${uid}:%`) as Array<{ bot_id: string }>;
  return rows.map((row) => row.bot_id);
}

async function clearAlerts(stack: TestStack): Promise<void> {
  rawMain(stack.core.services).prepare("delete from jobs where type = 'mail_alert'").run();
}

describe('mail account scoping (binding + owning plugin enabled)', () => {
  it('only pushes an account to bots that checked it AND enabled its plugin', async () => {
    const stack = await start();
    const { core } = stack;
    const mail = core.services.mail!;
    const checked = await makeBot(core, '已勾选');
    const unchecked = await makeBot(core, '未勾选');
    const plugin = 'io.github.tester/scope-mail';
    await setPlugins(stack, checked, [plugin]);
    await setPlugins(stack, unchecked, [plugin]);
    const accountId = await seedAccount(stack, {
      id: 'mal_scope_1',
      address: 'one@example.com',
      pluginId: plugin,
    });
    // 只把账号勾给 checked；unchecked 启用了插件但没勾选任何账号。
    await mail.setBots(accountId, [checked.id]);

    await mail.ingest(accountId, [message(1)]);
    expect(alertBotIds(stack, accountId, 1)).toEqual([checked.id]);

    // 勾选取消后不再推送。
    await mail.setBots(accountId, []);
    await mail.ingest(accountId, [message(2)]);
    expect(alertBotIds(stack, accountId, 2)).toEqual([]);

    // 勾选恢复、但 Bot 移除了该插件（插件设置里没有它）→ 不推送。
    await mail.setBots(accountId, [checked.id]);
    await setPlugins(stack, checked, []);
    await mail.ingest(accountId, [message(3)]);
    expect(alertBotIds(stack, accountId, 3)).toEqual([]);

    // 两个 Bot 分别勾选不同账号时各收各的。
    await clearAlerts(stack);
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    await setPlugins(stack, botA, [plugin]);
    await setPlugins(stack, botB, [plugin]);
    const other = await seedAccount(stack, {
      id: 'mal_scope_2',
      address: 'two@example.com',
      pluginId: plugin,
    });
    await mail.setBots(accountId, [botA.id]);
    await mail.setBots(other, [botB.id]);
    await mail.ingest(accountId, [message(4)]);
    await mail.ingest(other, [message(5)]);
    expect(alertBotIds(stack, accountId, 4)).toEqual([botA.id]);
    expect(alertBotIds(stack, other, 5)).toEqual([botB.id]);
  });

  it('runAlertJob re-checks the owning plugin before delivering a queued alert', async () => {
    const stack = await start();
    const { core } = stack;
    const production = core.services.mail!;
    const domain = core.services.domain!;
    const services = core.services;
    const bot = await makeBot(core, '排队的提醒');
    const plugin = 'io.github.tester/scope-queued';
    await setPlugins(stack, bot, [plugin]);
    const accountId = await seedAccount(stack, {
      id: 'mal_scope_queued',
      address: 'queued@example.com',
      pluginId: plugin,
    });
    await production.setBots(accountId, [bot.id]);
    const direct = await openDirect(core, bot.id);

    // 独立 MailService：可注入桩 jobs / deliverAlert，避免后台作业真的先跑掉。
    const pluginEnabled = new Set([bot.id]);
    const enqueued: Array<Record<string, unknown>> = [];
    const alerts: Array<{ botId: string; conversationId: string; text: string }> = [];
    const standalone = new MailService({
      db: services.mainDb!,
      clock: { now: () => Date.now() },
      logger: services.logger,
      secrets: domain.secrets,
      bots: domain.bots,
      conversations: domain.conversations,
      messages: domain.messages,
      jobs: {
        enqueue: (input: Record<string, unknown>) => {
          enqueued.push(input);
          return input;
        },
        cancelByDedupePrefix: () => 0,
        pendingByDedupePrefix: async () => [],
        cancelPending: async () => undefined,
      } as never,
      taint: services.taint!,
      requestApproval: async () => ({ decision: 'denied' }),
      deliverAlert: (input) => {
        alerts.push(input);
      },
      publishAccount: () => undefined,
      publishMessage: () => undefined,
      notice: () => undefined,
      instanceOwner: {
        ownerOf: async (instanceId) => {
          const instance = await services.pluginInstances!.ownerOf(instanceId);
          return instance === null ? null : { pluginId: instance.pluginId };
        },
        pluginName: async () => '作用域测试',
        passwordSecretName: (pluginId, instanceId) => `${pluginId}:${instanceId}:password`,
        pollBounds: async () => ({ minPollSec: 60, defaultPollSec: 300 }),
      },
      pluginEnabledForBot: async (botId, pluginId) =>
        pluginId === plugin && pluginEnabled.has(botId),
    });

    await standalone.ingest(accountId, [message(9)]);
    expect(enqueued).toHaveLength(1);
    const job = enqueued[0]!;
    const jobRow = {
      id: 'job_queued_mail_alert',
      type: 'mail_alert',
      bot_id: bot.id,
      conversation_id: direct.id,
      payload_json: JSON.stringify(job['payload']),
      priority: 2,
    } as unknown as JobRow;

    // 投递前 Bot 移除了插件：排队中的作业不再贴卡 / 唤醒。
    pluginEnabled.delete(bot.id);
    await standalone.runAlertJob(jobRow);
    expect(alerts).toEqual([]);
    const cards = (
      (await core.rpc.call('messages.list', {
        conversationId: direct.id,
        limit: 50,
      })) as { messages: Array<{ kind: string }> }
    ).messages;
    expect(cards.some((entry) => entry.kind === 'card')).toBe(false);

    // 恢复启用后同一作业正常投递（对照，避免测试恒真）。
    pluginEnabled.add(bot.id);
    await standalone.runAlertJob(jobRow);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ botId: bot.id, conversationId: direct.id });
  }, 60_000);

  it('keeps legacy system accounts (no owning plugin) bound-only', async () => {
    const stack = await start();
    const { core } = stack;
    const mail = core.services.mail!;
    const bot = await makeBot(core, '历史账号');
    const accountId = await seedAccount(stack, {
      id: 'mal_scope_legacy',
      address: 'legacy@example.com',
      pluginId: null,
    });
    await mail.setBots(accountId, [bot.id]);
    await mail.ingest(accountId, [message(1)]);
    expect(alertBotIds(stack, accountId, 1)).toEqual([bot.id]);
  });

  it('tool account resolution only accepts accounts whose plugin is enabled for the bot', async () => {
    const stack = await start();
    const { core } = stack;
    const mail = core.services.mail!;
    const bot = await makeBot(core, '工具');
    const pluginA = 'io.github.tester/scope-a';
    const pluginB = 'io.github.tester/scope-b';
    await setPlugins(stack, bot, [pluginA]);
    const accountA = await seedAccount(stack, {
      id: 'mal_tool_a',
      address: 'a@example.com',
      pluginId: pluginA,
    });
    const accountB = await seedAccount(stack, {
      id: 'mal_tool_b',
      address: 'b@example.com',
      pluginId: pluginB,
    });
    await mail.setBots(accountA, [bot.id]);
    await mail.setBots(accountB, [bot.id]);
    const direct = await openDirect(core, bot.id);

    // pluginB 未启用：即使账号 B 绑定了本 Bot，工具也解析不到它（NOT_FOUND，不会去连 IMAP）。
    await expect(
      mail.readMessage(bot.id, direct.id, { accountId: accountB, uid: 1 }, new Set([pluginA])),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // 已启用插件 A 的绑定账号 A 可以解析（这里会走到无 IMAP 连接失败，但不是 NOT_FOUND）。
    await expect(
      mail.readMessage(bot.id, direct.id, { accountId: accountA, uid: 1 }, new Set([pluginA])),
    ).rejects.not.toMatchObject({ code: 'NOT_FOUND' });

    // 未勾选给本 Bot 的账号（绑定在别的 Bot）即使插件启用也解析不到。
    const otherBot = await makeBot(core, '别人');
    await setPlugins(stack, otherBot, [pluginA]);
    const unbound = await seedAccount(stack, {
      id: 'mal_tool_unbound',
      address: 'unbound@example.com',
      pluginId: pluginA,
    });
    await mail.setBots(unbound, [otherBot.id]);
    await expect(
      mail.readMessage(bot.id, direct.id, { accountId: unbound, uid: 1 }, new Set([pluginA])),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('mail.accounts.list keeps reporting all accounts for the admin UI (not Bot-visible)', async () => {
    const stack = await start();
    const { core } = stack;
    const mail = core.services.mail!;
    const bot = await makeBot(core, '管理员视图');
    const plugin = 'io.github.tester/scope-admin';
    await setPlugins(stack, bot, [plugin]);
    const accountId = await seedAccount(stack, {
      id: 'mal_scope_admin',
      address: 'admin@example.com',
      pluginId: plugin,
    });
    await mail.setBots(accountId, [bot.id]);
    const result = (await core.rpc.call('mail.accounts.list', undefined)) as {
      accounts: MailAccount[];
    };
    expect(result.accounts.map((account) => account.id)).toContain(accountId);
    await waitFor(async () => (mail !== null ? true : null));
  });
});
