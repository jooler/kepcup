import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  TestClock,
  buildPluginFixture,
  createTestStack,
  listAllMessages,
  listMessages,
  listRuns,
  makeBot,
  openDirect,
  step,
  waitFor,
  waitForRun,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import type { Message, Run } from '@kepcup/shared';
import { rawMain } from '../support/raw-db.js';

/**
 * D153 P2：插件激活通报是**后台事务**（todo/bot-independence-and-background-transactions.md
 * §4.9 / §6.2）。通报触发的轮 `runs.background = true`：
 * - 有未完成前置步骤 → Bot 用 `send_message` 发一条用户可见的提醒；
 * - 全部就绪 → `skip_reply`，对话里不出现任何新消息，也不推 `run.progress`。
 * 通报本身仍是 `internal` 系统事件（用户可见消息流里看不到）。
 */

const MAIL_PLUGIN_ID = 'io.github.tester/mail-background';
const SKILL_PLUGIN_ID = 'io.github.tester/skill-background';

const root = mkdtempSync(path.join(tmpdir(), 'plugin-activation-background-'));
const stacks: TestStack[] = [];
afterAll(async () => {
  for (const stack of stacks) await stack.cleanup();
  rmSync(root, { recursive: true, force: true });
});

const isNoticeTurn = (req: MockChatRequest) =>
  req.lastUserText().includes('plugin_activation_changed');

function botTexts(messages: Message[], botId: string): string[] {
  return messages.flatMap((message) =>
    message.kind === 'text' && message.senderBotId === botId
      ? [String((message.content as { text?: unknown }).text ?? '')]
      : [],
  );
}

async function waitForEventTurn(core: TestStack['core'], conversationId: string): Promise<Run> {
  const run = await waitForRun(core, conversationId, 'completed', { timeoutMs: 30_000 });
  expect(run.triggerReason).toBe('event');
  return run;
}

describe('plugin activation notice as a background transaction', () => {
  it('wakes a background run and reports a missing prerequisite with send_message', async () => {
    const clock = new TestClock();
    const stack = await createTestStack({ clock, timers: clock });
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '甲');
    const conversation = await openDirect(core, bot.id);
    const built = await buildPluginFixture({
      dir: path.join(root, 'mail-demo'),
      manifest: {
        id: MAIL_PLUGIN_ID,
        usage: '启用后还需要添加邮箱账号，并在 Bot 详情勾选绑定。',
        instances: ['mail'],
      },
      mail: [
        {
          id: 'demo',
          label: 'Demo 邮箱',
          imap: { host: 'imap.demo.test', port: 993, secure: 'ssl' },
          smtp: { host: 'smtp.demo.test', port: 465, secure: 'ssl' },
        },
      ],
    });
    await core.rpc.call('plugins.install', {
      source: { kind: 'file', path: built.path },
      sha256: built.sha256,
      userConfig: {},
    });
    const progress: Array<{ runId?: string }> = [];
    core.onEvent('run.progress', (payload) => {
      progress.push(payload as { runId?: string });
    });
    const reminder = '请在 Bot 详情的插件卡里添加邮箱账号，并勾选绑定到这个 Bot。';
    llm.script('mock-main', [
      step().expect(isNoticeTurn).replyToolCall('send_message', { text: reminder }),
      step().expect(isNoticeTurn).replyToolCall('skip_reply', { reason: '已经提醒过用户' }),
    ]);

    await core.rpc.call('plugins.setBotPlugins', { botId: bot.id, pluginIds: [MAIL_PLUGIN_ID] });
    clock.advance(30_000);
    const run = await waitForEventTurn(core, conversation.id);

    // (a) 通报触发的轮是后台事务：触发段带 background="true"，runs.background 落库。
    expect(run.background).toBe(true);
    expect(llm.requestsFor('mock-main')[0]!.lastUserText()).toContain('background="true"');
    // 通报仍是内部事件：上下文里有，用户可见消息流里没有。
    const internal = (await listAllMessages(core, conversation.id)).find(
      (message) =>
        message.kind === 'system_event' &&
        (message.content as { event?: string }).event === 'plugin_activation_changed',
    );
    expect(internal).toBeDefined();
    expect((internal!.content as { internal?: boolean }).internal).toBe(true);

    // (b) 有遗漏时 Bot 用 send_message 发出可见提醒；最终回复被抑制（脚本没有最终文本）。
    const visible = await listMessages(core, conversation.id);
    expect(
      visible.some(
        (message) => (message.content as { event?: string }).event === 'plugin_activation_changed',
      ),
    ).toBe(false);
    expect(botTexts(visible, bot.id)).toEqual([reminder]);
    // 后台轮不推状态行。
    expect(progress.filter((event) => event.runId === run.id)).toHaveLength(0);
  }, 90_000);

  it('ends silently when every prerequisite is already met: no message, no run.progress', async () => {
    const clock = new TestClock();
    const stack = await createTestStack({ clock, timers: clock });
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '乙');
    const conversation = await openDirect(core, bot.id);
    const built = await buildPluginFixture({
      dir: path.join(root, 'skill-demo'),
      manifest: {
        id: SKILL_PLUGIN_ID,
        usage: '启用即可使用，无需额外步骤。',
      },
      skills: [{ name: 'demo-skill', description: '演示技能' }],
    });
    await core.rpc.call('plugins.install', {
      source: { kind: 'file', path: built.path },
      sha256: built.sha256,
      userConfig: {},
    });
    const progress: Array<{ runId?: string }> = [];
    core.onEvent('run.progress', (payload) => {
      progress.push(payload as { runId?: string });
    });
    llm.script('mock-main', [
      step().expect(isNoticeTurn).replyToolCall('skip_reply', { reason: '所有插件都已就绪' }),
    ]);

    await core.rpc.call('plugins.setBotPlugins', { botId: bot.id, pluginIds: [SKILL_PLUGIN_ID] });
    clock.advance(30_000);
    const run = await waitForEventTurn(core, conversation.id);

    // (c) 全部就绪：后台轮 skip_reply 结束，对话没有新可见消息、没有状态行。
    expect(run.background).toBe(true);
    expect(botTexts(await listMessages(core, conversation.id), bot.id)).toEqual([]);
    expect(progress.filter((event) => event.runId === run.id)).toHaveLength(0);
    const internal = (await listAllMessages(core, conversation.id)).find(
      (message) =>
        message.kind === 'system_event' &&
        (message.content as { event?: string }).event === 'plugin_activation_changed',
    );
    expect(internal).toBeDefined();
  }, 90_000);

  it('keeps the background flag across a quiet-hours park and stays silent after it', async () => {
    const clock = new TestClock();
    const stack = await createTestStack({ clock, timers: clock });
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '丙');
    const conversation = await openDirect(core, bot.id);
    const wallTime = (ms: number): string =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(ms));
    await core.rpc.call('bots.update', {
      id: bot.id,
      profile: {
        ...bot.profile,
        behavior: {
          ...bot.profile.behavior,
          quiet_hours: [wallTime(clock.now()), wallTime(clock.now() + 30 * 60_000)],
        },
      },
    });
    const pluginId = 'io.github.tester/skill-quiet';
    const built = await buildPluginFixture({
      dir: path.join(root, 'quiet-demo'),
      manifest: { id: pluginId, usage: '启用即可使用，无需额外步骤。' },
      skills: [{ name: 'quiet-skill', description: '演示技能' }],
    });
    await core.rpc.call('plugins.install', {
      source: { kind: 'file', path: built.path },
      sha256: built.sha256,
      userConfig: {},
    });
    llm.script('mock-main', [
      step().expect(isNoticeTurn).replyText('BG-QUIET 内部收尾，不该出现在对话里'),
    ]);

    await core.rpc.call('plugins.setBotPlugins', { botId: bot.id, pluginIds: [pluginId] });
    clock.advance(30_000);
    // 免打扰窗口内：事件立即落库，响应触发停成 `event_delivery` job，且 payload 带 background。
    const parked = await waitFor(
      async () => {
        const rows = rawMain(core.services)
          .prepare(
            "select payload_json from jobs where type = 'event_delivery' and status = 'pending'",
          )
          .all() as Array<{ payload_json: string }>;
        return rows.length === 1 ? rows : null;
      },
      { label: 'plugin notice parked for quiet hours' },
    );
    expect(JSON.parse(parked[0]!.payload_json)).toMatchObject({ background: true });
    expect(
      (await listRuns(core, conversation.id)).filter((run) => run.triggerReason === 'event'),
    ).toHaveLength(0);

    clock.advance(31 * 60_000);
    const run = await waitForEventTurn(core, conversation.id);
    // 停放跨过窗口后仍是后台事务：最终回复被抑制，用户没有看到任何东西。
    expect(run.background).toBe(true);
    expect(llm.requestsFor('mock-main')[0]!.lastUserText()).toContain('background="true"');
    expect(botTexts(await listMessages(core, conversation.id), bot.id)).toEqual([]);
  }, 90_000);
});
