import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  isTaskRequest,
  listRuns,
  makeBot,
  openDirect,
  sendBatch,
  step,
  TestClock,
  viaTask,
  waitFor,
  waitForRun,
  type CoreHarness,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import { resolvePaths, workspacePathFor } from '../../src/infra/paths.js';

/**
 * prompt cache 的前缀稳定性（D93 任务 loop = 一个对话）。
 *
 * pi-ai 的 Anthropic 适配给断点标在「最后一个工具」「system 块」「最后一条消息」上
 * （anthropic-messages.ts buildParams），缓存按前缀匹配：断点之前的任何字节变化都会让
 * 之后的缓存全部失效。所以同一个 run 内 system 必须逐字节不变，动态内容（计划、
 * 记忆、授权、workspace 列表……）只能以消息形式追加在尾部。
 *
 * mock provider 是 OpenAI 兼容端点：system 是 messages 里的第一条 system 消息。
 */

const stacks: TestStack[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  const current = stacks.splice(0);
  for (const stack of current) stack.llm.releaseAll();
  for (const stack of current) await stack.cleanup();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

function workspaceOf(core: TestStack['core'], botId: string, conversationId: string): string {
  return workspacePathFor(resolvePaths(core.services.paths.home), botId, conversationId);
}

/** A throwaway git workdir whose top-level entries / git status can change between runs. */
function makeGitWorkdir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'd151-workdir-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(path.join(dir, 'first.txt'), 'first\n');
  return dir;
}

/** 建一个微应用并写入一条 context.update 进度摘要（进下一轮上下文）。 */
async function seedMicroAppContext(
  core: CoreHarness,
  botId: string,
  conversationId: string,
  headline: string,
): Promise<void> {
  const created = await core.services.widgets!.create({
    botId,
    conversationId,
    title: '小小英语角',
    description: '',
    html: '<!DOCTYPE html><html><body></body></html>',
    scope: 'conversation',
    runId: '',
    manifest: {
      spec: 'kepcup-micro-app/1',
      slug: 'prefix-test',
      name: '小小英语角',
      description: '',
      entry: 'index.html',
      permissions: ['context.update'],
    },
  });
  if (!created.ok) throw new Error(created.message);
  await core.services.microAppStore!.contextUpdate({
    widgetId: created.widgetId,
    conversationId,
    version: 1,
    summary: { headline },
    reason: 'gesture',
  });
}

/** 最后一条 user 消息的文本（视觉能力模型把它放在 content 块数组里）。 */
function lastUserText(request: MockChatRequest): string {
  const messages = (request.body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
  const content = messages.filter((message) => message.role === 'user').at(-1)?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        typeof (block as { text?: unknown }).text === 'string'
          ? (block as { text: string }).text
          : '',
      )
      .join('');
  }
  return '';
}

/** 请求里 system 段的原文（OpenAI 兼容端点：第一条 system / developer 消息）。 */
function systemText(request: MockChatRequest): string {
  const messages = (request.body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
  const system = messages.find(
    (message) => message.role === 'system' || message.role === 'developer',
  );
  return typeof system?.content === 'string' ? system.content : JSON.stringify(system?.content);
}

function userTexts(request: MockChatRequest): string[] {
  const messages = (request.body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
  return messages
    .filter((message) => message.role === 'user')
    .map((message) => (typeof message.content === 'string' ? message.content : ''));
}

function countPlanBlocks(request: MockChatRequest): number {
  return userTexts(request).filter((text) => text.includes('<current_plan>')).length;
}

describe('prompt cache: one run sends a byte-stable prefix', () => {
  it('同一 run 内 system 逐字节不变（workspace 顶层内容变了也不重建）', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '缓存稳定性');
    const conv = await openDirect(core, bot.id);
    const workspace = workspaceOf(core, bot.id, conv.id);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, 'before.txt'), 'before\n');

    llm.script(
      'mock-main',
      viaTask({
        writes: true,
        taskSteps: [
          // D154: the task's default cwd is the bot's home now; this test's
          // counter-proof is that the workspace top-level listing changes, so
          // write there by absolute path (a task may still write its workspace).
          step().replyToolCall('write', {
            path: path.join(workspace, 'after.txt'),
            content: 'after',
          }),
          step().replyToolCall('read', { path: path.join(workspace, 'after.txt') }),
          step().replyText('完成'),
        ],
      }),
    );

    await sendBatch(core, conv.id, ['跑一下缓存稳定性']);
    await waitForRun(core, conv.id, 'completed', { loopType: 'task', timeoutMs: 120_000 });

    const taskRequests = llm.requests().filter((request) => isTaskRequest(request));
    expect(taskRequests.length).toBeGreaterThanOrEqual(3);

    // 反证：system 的一个输入确实变了（workspace 顶层多了 after.txt），
    // 旧实现会在下一次请求重建 system，这里必须是同一份字节。
    expect(existsSync(path.join(workspace, 'after.txt'))).toBe(true);
    const systems = taskRequests.map((request) => systemText(request));
    expect(new Set(systems).size).toBe(1);
    expect(systems[0]).toContain('<workspace>');
    expect(systems[0]).not.toContain('after.txt');
    // D154: the bot folder is a stable path in the system prompt — no entries,
    // so it cannot break the prefix within a run.
    expect(systems[0]).toContain('<bot_home>');
    expect(systems[0]!.replaceAll('\\', '/')).toContain('/home');
    const homeStart = systems[0]!.indexOf('<bot_home>\n');
    const homeEnd = systems[0]!.indexOf('</bot_home>', homeStart);
    expect(systems[0]!.slice(homeStart, homeEnd)).not.toContain('顶层内容');

    // 断点之间的 tools 段同样稳定（最后一个工具之后就是 tools 的缓存断点）。
    const toolNames = taskRequests.map((request) =>
      JSON.stringify(
        ((request.body.tools ?? []) as Array<{ function?: { name?: string } }>).map(
          (tool) => tool.function?.name ?? '',
        ),
      ),
    );
    expect(new Set(toolNames).size).toBe(1);
  }, 180_000);

  it('计划只以尾部 user 消息下发，不改 system，也不每轮重复堆叠', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '计划缓存');
    const conv = await openDirect(core, bot.id);
    const workspace = workspaceOf(core, bot.id, conv.id);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, 'plan.txt'), 'plan body\n');

    llm.script(
      'mock-main',
      viaTask({
        writes: false,
        taskSteps: [
          step().replyToolCall('update_plan', {
            plan: [
              { step: '检查项目', status: 'in_progress' },
              { step: '汇报结果', status: 'pending' },
            ],
          }),
          step().replyToolCall('read', { path: 'plan.txt' }),
          step().replyToolCall('read', { path: 'plan.txt' }),
          step().replyText('完成'),
        ],
      }),
    );

    await sendBatch(core, conv.id, ['按计划做完']);
    await waitForRun(core, conv.id, 'completed', { loopType: 'task', timeoutMs: 120_000 });

    const taskRequests = llm.requests().filter((request) => isTaskRequest(request));
    expect(taskRequests.length).toBeGreaterThanOrEqual(4);

    // system 里不再有计划段，且整轮不变。
    const systems = taskRequests.map((request) => systemText(request));
    expect(new Set(systems).size).toBe(1);
    expect(systems.every((system) => !system.includes('<current_plan>'))).toBe(true);

    // 计划变化后的一次请求能看到计划；之后没有变化就不重复追加。
    const withPlan = taskRequests.filter((request) => countPlanBlocks(request) > 0);
    expect(withPlan.length).toBeGreaterThan(0);
    const last = taskRequests.at(-1)!;
    expect(countPlanBlocks(last)).toBe(1);
    expect(userTexts(last).some((text) => text.includes('[in_progress] 检查项目'))).toBe(true);
    // 计划块在消息流末尾（最后一条 user 消息），而不是历史中段。
    expect(userTexts(last).at(-1)).toContain('<current_plan>');
  }, 180_000);
});

describe('D151 P0.5: volatile sections live after the conversation segment', () => {
  it('跨两次运行只改了时间 / workdir 状态：system 不变，易变段只出现在 <conversation_context> 之后', async () => {
    const clock = new TestClock();
    const stack = await createTestStack({ clock, timers: clock });
    stacks.push(stack);
    const { core, llm } = stack;
    // 打开易变段下沉（默认就是 true；显式打开锁定口径）。
    await core.rpc.call('settings.update', { promptCacheStability: true });
    const bot = await makeBot(core, '前缀稳定');
    const conv = await openDirect(core, bot.id);
    // 绑一个 git workdir：两轮之间新增文件，顶层结构与 git 状态都会变。
    const workdir = makeGitWorkdir();
    await core.rpc.call('workdirs.select', { conversationId: conv.id, path: workdir });

    const completedTurns = async () =>
      (await listRuns(core, conv.id)).filter(
        (run) => run.loopType === 'turn' && run.status === 'completed',
      );

    llm.script('mock-main', [
      step().inTurn().replyText('第一轮'),
      step().inTurn().replyText('第二轮'),
    ]);
    await sendBatch(core, conv.id, ['第一句']);
    await waitFor(async () => ((await completedTurns()).length >= 1 ? true : null));
    // 跨运行推进时钟 + 改变 workdir：旧拼法下 system 里的当前时间到秒、git 状态
    // 与顶层结构都会变，必然打断 system 前缀。
    clock.advance(90_000);
    writeFileSync(path.join(workdir, 'second.txt'), 'second\n');
    await sendBatch(core, conv.id, ['第二句']);
    await waitFor(async () => ((await completedTurns()).length >= 2 ? true : null));

    const turnRequests = llm.requests().filter((request) => request.model === 'mock-main');
    expect(turnRequests).toHaveLength(2);
    const [first, second] = turnRequests as [MockChatRequest, MockChatRequest];

    // 验收：两次运行的 system 逐字节相等（只改了时间）；易变段不在 system 里。
    expect(systemText(first)).toBe(systemText(second));
    // D154: the stable bot-home path sits in the system prefix across runs.
    expect(systemText(first)).toContain('<bot_home>\n');
    expect(systemText(first).match(/<bot_home>\n/g)).toHaveLength(1);
    expect(systemText(first)).not.toContain('当前时间：');
    expect(systemText(first)).not.toContain('<my_state>');
    expect(systemText(first)).not.toContain('<relevant_memories>');
    expect(systemText(first)).not.toContain('<workdir>');
    expect(systemText(first)).not.toContain('<run_context>');

    // 同一条 user 消息的顺序：conversation_context → run_context → trigger。
    const timeOf = (request: MockChatRequest): string => {
      const text = lastUserText(request);
      const contextEnd = text.indexOf('</conversation_context>');
      const runStart = text.indexOf('<run_context>');
      expect(contextEnd).toBeGreaterThanOrEqual(0);
      expect(runStart).toBeGreaterThan(contextEnd);
      expect(text.indexOf('<trigger', runStart)).toBeGreaterThan(runStart);
      expect(text).toContain('<current_time>');
      expect(text.match(/<run_context>/g)).toHaveLength(1);
      return /当前时间：(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/.exec(text)?.[1] ?? '';
    };
    // currentTimeLine 的既有口径：ISO（UTC）时间 + 时区名标签。
    expect(timeOf(first)).toBe('2026-10-01 04:00:00');
    expect(timeOf(second)).toBe('2026-10-01 04:01:30');

    // workdir 整段也在 run_context 里：两轮的顶层结构 / git 状态不同，但 system
    // 不承载它，所以上面 systemText 仍然逐字节相等。
    const workdirOf = (request: MockChatRequest): string => {
      const text = lastUserText(request);
      const start = text.indexOf('<workdir>');
      const end = text.indexOf('</workdir>', start);
      expect(start).toBeGreaterThan(text.indexOf('</conversation_context>'));
      expect(end).toBeGreaterThan(start);
      return text.slice(start, end + '</workdir>'.length);
    };
    expect(workdirOf(first)).toContain('first.txt');
    expect(workdirOf(first)).not.toContain('second.txt');
    expect(workdirOf(second)).toContain('second.txt');
    expect(workdirOf(second)).not.toBe(workdirOf(first));
  }, 120_000);

  it('开关关：system 回到旧布局（含当前时间 / workdir），micro app 回到 conversation 内，无 run_context', async () => {
    const clock = new TestClock();
    const stack = await createTestStack({ clock, timers: clock });
    stacks.push(stack);
    const { core, llm } = stack;
    await core.rpc.call('settings.update', { promptCacheStability: false });
    const bot = await makeBot(core, '旧布局');
    const conv = await openDirect(core, bot.id);
    const workdir = makeGitWorkdir();
    await core.rpc.call('workdirs.select', { conversationId: conv.id, path: workdir });
    await seedMicroAppContext(core, bot.id, conv.id, '旧位置摘要');
    llm.script('mock-main', [step().inTurn().replyText('收到')]);
    await sendBatch(core, conv.id, ['你好']);
    await waitForRun(core, conv.id, 'completed', { loopType: 'turn' });

    const request = llm
      .requests()
      .filter((entry) => entry.model === 'mock-main')
      .at(-1);
    expect(request).toBeDefined();
    // 旧拼法：当前时间 / workdir 在 system；对话段里没有 run_context。
    expect(systemText(request!)).toContain('当前时间：');
    expect(systemText(request!)).toContain('<workdir>');
    expect(systemText(request!)).toContain('first.txt');
    expect(systemText(request!)).not.toContain('<run_context>');
    const user = lastUserText(request!);
    expect(user).not.toContain('<run_context>');
    // micro app 仍在 summary 与 recent 之间（旧位置）。
    expect(user.match(/<micro_app_context>/g)).toHaveLength(1);
    expect(user.indexOf('<micro_app_context>')).toBeLessThan(user.indexOf('<recent_messages>'));
  }, 120_000);

  it('开关开 + 内置：micro app 只在 <run_context> 内出现一次，不在 conversation 段', async () => {
    const clock = new TestClock();
    const stack = await createTestStack({ clock, timers: clock });
    stacks.push(stack);
    const { core, llm } = stack;
    await core.rpc.call('settings.update', { promptCacheStability: true });
    const bot = await makeBot(core, '微应用位置');
    const conv = await openDirect(core, bot.id);
    await seedMicroAppContext(core, bot.id, conv.id, '完成了第 4 课');

    llm.script('mock-main', [step().inTurn().replyText('好')]);
    await sendBatch(core, conv.id, ['看看进度']);
    await waitForRun(core, conv.id, 'completed', { loopType: 'turn' });

    const request = llm
      .requests()
      .filter((entry) => entry.model === 'mock-main')
      .at(-1);
    expect(request).toBeDefined();
    const user = lastUserText(request!);
    expect(user.match(/<micro_app_context>/g)).toHaveLength(1);
    // 在 <run_context> 内，且在 <conversation_context> 之后。
    const contextEnd = user.indexOf('</conversation_context>');
    const runStart = user.indexOf('<run_context>');
    const runEnd = user.indexOf('</run_context>');
    const micro = user.indexOf('<micro_app_context>');
    expect(contextEnd).toBeGreaterThanOrEqual(0);
    expect(runStart).toBeGreaterThan(contextEnd);
    expect(micro).toBeGreaterThan(runStart);
    expect(user.indexOf('</micro_app_context>')).toBeLessThan(runEnd);
    // conversation 段自身不含它（不重复打断 recent 前缀）。
    expect(user.slice(0, contextEnd)).not.toContain('<micro_app_context>');
    // system 也不含。
    expect(systemText(request!)).not.toContain('<micro_app_context>');
  }, 120_000);
});
