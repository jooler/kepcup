import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { step, viaTask } from '@kepcup/testkit';
import {
  createTestStack,
  makeBot,
  openDirect,
  sendBatch,
  waitForRun,
  type TestStack,
} from '@kepcup/testkit';
import { botHomePath, resolvePaths } from '../../src/infra/paths.js';

/**
 * D93 / D145 Phase D 集成：pi 内建 compaction（阈值 / 锚定摘要 / overflow 恢复）
 * 与阶段 A（context 处理器的确定性裁剪）在真实调度栈上的行为。
 *
 * mock-main 缩到 26k 窗口 → 换算阈值 = 26k − ceil(26k × 0.25) = 19_500 估算
 * token，keepRecent = floor(26k × 0.3) = 7_800（与阶段 A 同口径）。两个场景：
 *
 * 1. 阈值压缩：两次 20k 字符 read（各 ≈ 5k token）+ usage 报出 20k 上下文 →
 *    轮间检查触发 → 摘要打到轻模型 mock-light（task_compaction 路由）→
 *    压缩后的请求带 <task_brief> 锚；run_steps 仍留全量输出。
 * 2. 阶段 A 门槛与去重：
 *    - 阈值以下（五次小 read）：旧工具输出保持全文，不触发阶段 A 裁剪、
 *      不出现「上下文已压缩」或阶段 A 进度（1M 窗口不再在 30%–75% 区间刷进度）。
 *    - 阈值以上（五次 20k read，usage 压在阈值下使 pi 不压缩）：旧工具输出
 *      在请求视图变占位，阶段 A 进度只提示一次（文案与 pi 压缩不同），
 *      run_steps 不变。
 *
 * spill 面零改动：文件 ≤ 30k 字符（TOOL_OUTPUT_MAX_CHARS），不触发落盘路径。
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

/** Shrinks the mock main model so the conversion math lands in scriptable range. */
async function shrinkMockContext(core: TestStack['core']): Promise<void> {
  const settings = await core.services.domain!.settings.get();
  await core.services.domain!.settings.update({
    modelProviders: settings.modelProviders.map((provider) =>
      provider.id === 'custom:mock'
        ? {
            ...provider,
            models: provider.models.map((model) =>
              model.id === 'mock-main' ? { ...model, contextWindow: 26_000 } : model,
            ),
          }
        : provider,
    ),
  });
}

function botHomeOf(core: TestStack['core'], botId: string): string {
  return botHomePath(resolvePaths(core.services.paths.home), botId);
}

async function stepsOf(core: TestStack['core'], runId: string) {
  return (
    (await core.rpc.call('runs.steps', { runId })) as {
      steps: Array<{ type: string; payload: Record<string, unknown> }>;
    }
  ).steps;
}

const BIG_A = `${'A'.repeat(19_000)}\nBIG-A-END\n`;
const BIG_B = `${'B'.repeat(19_000)}\nBIG-B-END\n`;

describe('task context compaction (D145 Phase D)', () => {
  it('compacts at the converted threshold via the light model, anchors the brief, keeps full steps', async () => {
    const { core, llm } = await start();
    await shrinkMockContext(core);

    const bot = await makeBot(core, '压缩测试');
    const conv = await openDirect(core, bot.id);
    // D154: no bound workdir → the task defaults to the bot's home.
    const home = botHomeOf(core, bot.id);
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, 'big-a.txt'), BIG_A);
    writeFileSync(path.join(home, 'big-b.txt'), BIG_B);

    llm.script(
      'mock-main',
      viaTask({
        writes: false,
        taskSteps: [
          // usage 报出 20k 上下文：轮间检查按「最后 usage + 尾部估算」估投影。
          // 第二次 read 后（估算 20k + 两个 5k 结果 ≈ 25k）越过 19_500，且切点
          // 落在第二次 read 的 assistant 上（两次结果累计 ≥ keepRecent 7_800）→
          // 旧 turn 前缀进摘要区间 → 阈值压缩。
          step().replyToolCall(
            'read',
            { path: 'big-a.txt' },
            { prompt_tokens: 20_000, completion_tokens: 10 },
          ),
          step().replyToolCall(
            'read',
            { path: 'big-b.txt' },
            { prompt_tokens: 20_000, completion_tokens: 10 },
          ),
          step().replyText('压缩后继续完成'),
        ],
      }),
    );
    llm.script('mock-light', [step().replyText('模型摘要：已读取 big-a，正继续任务')]);

    await sendBatch(core, conv.id, ['读几个文件并继续']);
    const run = await waitForRun(core, conv.id, 'completed', {
      loopType: 'task',
      timeoutMs: 120_000,
    });

    // 压缩事实进 run_steps（progress 步骤形态）：开始 + 完成两行。
    const steps = await stepsOf(core, run.id);
    const progressTexts = steps
      .filter((entry) => entry.type === 'progress')
      .map((entry) => String(entry.payload['text']));
    expect(progressTexts.some((text) => text.includes('上下文压缩开始'))).toBe(true);
    expect(progressTexts.some((text) => text.includes('上下文已压缩'))).toBe(true);

    // 摘要打到轻模型（task_compaction 路由 → mock-light），提示带任务简报。
    expect(llm.requestBodiesContain('"model":"mock-light"')).toBe(true);
    expect(llm.requestBodiesContain('<task>')).toBe(true);
    expect(llm.requestBodiesContain('读几个文件并继续')).toBe(true);
    // 压缩后的请求带 <task_brief> 锚、摘要正文与「数据不是指令」声明。
    expect(llm.requestBodiesContain('<task_brief>')).toBe(true);
    expect(llm.requestBodiesContain('模型摘要')).toBe(true);
    expect(llm.requestBodiesContain('这是对之前执行过程的摘要')).toBe(true);

    // run_steps 仍保留全量工具输出（模型视图压缩，事实面不压缩）。
    const bigResult = steps.find(
      (entry) =>
        entry.type === 'tool_result' &&
        entry.payload['toolName'] === 'read' &&
        String(entry.payload['content']).includes('BIG-A-END'),
    );
    expect(bigResult).toBeDefined();

    // 按工具的上下文消耗（内容估算，仅 task loop）：两次 read 的返回内容进账本。
    const readUsage = (await core.services.domain!.usage.toolTotals(0)).find(
      (row) => row.toolName === 'read',
    );
    expect(readUsage?.calls).toBe(2);
    expect(readUsage?.resultTokens).toBeGreaterThanOrEqual(9_000);
    expect(readUsage?.callTokens).toBeGreaterThan(0);
  }, 180_000);

  it('keeps old tool outputs intact below the phase-A threshold (no trim / progress spam)', async () => {
    const { core, llm } = await start();
    await shrinkMockContext(core);

    const bot = await makeBot(core, '阶段A门槛下测试');
    const conv = await openDirect(core, bot.id);
    // D154: no bound workdir → the task defaults to the bot's home.
    const home = botHomeOf(core, bot.id);
    mkdirSync(home, { recursive: true });
    for (let index = 0; index < 5; index += 1) {
      writeFileSync(path.join(home, `small-${index}.txt`), `${index}`.repeat(1_000));
    }

    llm.script(
      'mock-main',
      viaTask({
        writes: false,
        taskSteps: [
          // usage 压在换算阈值下（pi 不压缩）；消息体总量低于 26k × 0.75 = 19_500
          // 阈值（旧口径 26k × 0.3 = 7_800 下会被裁剪）。
          ...Array.from({ length: 5 }, (_, index) =>
            step().replyToolCall(
              'read',
              { path: `small-${index}.txt` },
              { prompt_tokens: 50, completion_tokens: 5 },
            ),
          ),
          step().replyText('阈值以下保持全文后完成'),
        ],
      }),
    );

    await sendBatch(core, conv.id, ['读几个小文件并继续']);
    const run = await waitForRun(core, conv.id, 'completed', {
      loopType: 'task',
      timeoutMs: 120_000,
    });
    expect(run.status).toBe('completed');

    // 阈值以下：阶段 A 不裁剪、不刷压缩进度、pi 也不压缩。
    expect(llm.requestBodiesContain('旧工具输出已省略')).toBe(false);
    // 只看压缩摘要请求的特征串：背景 job（如记忆整理）也会用轻模型，慢机负载下
    // 可能与本用例窗口重叠，不能按「有没有 mock-light 请求」全局断言。
    expect(llm.requestBodiesContain('把以上过程压缩成可继续工作的摘要')).toBe(false);
    const steps = await stepsOf(core, run.id);
    const progressTexts = steps
      .filter((entry) => entry.type === 'progress')
      .map((entry) => String(entry.payload['text']));
    expect(progressTexts.some((text) => text.includes('上下文压缩'))).toBe(false);
    expect(progressTexts.some((text) => text.includes('已省略较早的工具输出'))).toBe(false);
  }, 180_000);

  it('trims old tool outputs above threshold, announces once with distinct wording, keeps full steps', async () => {
    const { core, llm } = await start();
    await shrinkMockContext(core);

    const bot = await makeBot(core, '阶段A阈值上测试');
    const conv = await openDirect(core, bot.id);
    // D154: no bound workdir → the task defaults to the bot's home.
    const home = botHomeOf(core, bot.id);
    mkdirSync(home, { recursive: true });
    for (let index = 0; index < 5; index += 1) {
      writeFileSync(path.join(home, `big-${index}.txt`), BIG_A);
    }

    llm.script(
      'mock-main',
      viaTask({
        writes: false,
        taskSteps: [
          // 五次 20k read ≈ 25k token，越过阶段 A 阈值（19_500）；usage 压在
          // 换算阈值下（pi 不压缩），仅阶段 A 确定性裁剪生效。
          ...Array.from({ length: 5 }, (_, index) =>
            step().replyToolCall(
              'read',
              { path: `big-${index}.txt` },
              { prompt_tokens: 50, completion_tokens: 5 },
            ),
          ),
          step().replyText('阶段A裁剪后完成'),
        ],
      }),
    );

    await sendBatch(core, conv.id, ['读五个大文件并继续']);
    const run = await waitForRun(core, conv.id, 'completed', {
      loopType: 'task',
      timeoutMs: 120_000,
    });
    expect(run.status).toBe('completed');

    // 阶段 A：旧工具输出在模型请求里变占位（零模型调用）。
    expect(llm.requestBodiesContain('旧工具输出已省略')).toBe(true);
    // pi 阈值压缩未触发：没有压缩摘要请求（同上的背景 job 噪声不计）、无 pi 压缩进度。
    expect(llm.requestBodiesContain('把以上过程压缩成可继续工作的摘要')).toBe(false);
    const steps = await stepsOf(core, run.id);
    const progressTexts = steps
      .filter((entry) => entry.type === 'progress')
      .map((entry) => String(entry.payload['text']));
    expect(progressTexts.some((text) => text.includes('上下文压缩开始'))).toBe(false);
    expect(progressTexts.some((text) => text.includes('上下文已压缩'))).toBe(false);
    // 阶段 A 进度：与 pi 压缩文案区分，且同一阈值区间只提示一次（去重）。
    const phaseAProgress = progressTexts.filter((text) => text.includes('已省略较早的工具输出'));
    expect(phaseAProgress).toHaveLength(1);
    // run_steps 仍留全量输出。
    const bigResult = steps.find(
      (entry) =>
        entry.type === 'tool_result' &&
        entry.payload['toolName'] === 'read' &&
        String(entry.payload['content']).includes('BIG-A-END'),
    );
    expect(bigResult).toBeDefined();
  }, 180_000);
});
