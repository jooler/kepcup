import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createTestStack,
  listAllMessages,
  listMessages,
  listRuns,
  makeBot,
  makeProject,
  openDirect,
  sendBatch,
  sendDrafts,
  step,
  isTaskRequest,
  viaTask,
  waitFor,
  waitForEvent,
  waitForMessage,
  waitForRun,
  type TestStack,
} from '@kepcup/testkit';

import { rawMain } from '../support/raw-db.js';
const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

async function start(options: Parameters<typeof createTestStack>[0] = {}): Promise<TestStack> {
  const stack = await createTestStack(options);
  stacks.push(stack);
  return stack;
}

describe('response loop', () => {
  it('a direct send creates one message, one batch and a single run', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [step().replyText('收到')]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    const sent = (await core.rpc.call('messages.send', {
      conversationId: conv.id,
      text: '第一条',
    })) as { message: { id: string; batchId: string } };

    const run = await waitForRun(core, conv.id, 'completed');
    expect(run.triggerMessageIds).toEqual([sent.message.id]);
    // P07：响应之后还有后台反思 run——响应 run 本身仍只有一个。
    const runs = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn');
    expect(runs).toHaveLength(1);

    const all = await listMessages(core, conv.id);
    expect(all.filter((m) => m.senderType === 'user')).toHaveLength(1);
    const botMessage = all.find((m) => m.senderBotId === bot.id);
    expect(botMessage?.content).toMatchObject({ text: '收到' });
  });

  // D147 P1 (§3.4): turns are still never steered mid-tool, and instead check
  // the mailbox right before sending final text (turn_end BoundaryResult) so a
  // follow-up user message cancels the stale draft and continues the same turn.
  it('absorbs a new user batch arrived mid-turn before sending the draft reply (D147 P1)', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().hold().replyText('先看看'),
      step().replyText('好的，已经调整'),
    ]);
    const [first] = await sendBatch(core, conv.id, ['开始干活']);
    await waitForRun(core, conv.id, 'running');

    // While the first request is held, deliver another batch.
    const [second] = await sendBatch(core, conv.id, ['等一下，先别改配置']);

    // Wait for the first request to actually reach the mock before releasing.
    await waitFor(() => (llm.requests().length >= 1 ? true : null), { label: 'first request' });
    llm.releaseAll();
    const settled = await waitForRun(core, conv.id, 'completed');
    // Give mailbox release a tick to verify no duplicate follow-up turn starts.
    await new Promise((r) => setTimeout(r, 150));

    const turns = (await listRuns(core, conv.id)).filter(
      (r) => r.loopType === 'turn' && r.status === 'completed',
    );
    expect(turns).toHaveLength(1);
    expect(settled.triggerMessageIds).toEqual([first!.id, second!.id]);

    const requests = llm.requestsFor('mock-main');
    expect(requests).toHaveLength(2);
    const secondRequest = requests[1]!;
    expect(JSON.stringify(secondRequest.body.messages)).not.toContain('<new_messages>');
    expect(secondRequest.lastUserText()).toMatch(
      /<trigger reason="direct">[\s\S]*等一下，先别改配置/,
    );

    const visibleTexts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(visibleTexts).toEqual(['好的，已经调整']);
  }, 20_000);

  it('cancelling keeps send_message output and marks the run cancelled', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      step().replyToolCall('send_message', { text: '收到，我看一下' }),
      step().hold().replyText('这条永远不会到达'),
    ]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['帮我查一下']);
    await waitForMessage(core, conv.id, (m) => m.senderType === 'bot');

    const run = await waitForRun(core, conv.id, 'running');
    await core.rpc.call('runs.cancel', { runId: run.id });
    const cancelled = await waitForRun(core, conv.id, 'cancelled');

    const all = await listMessages(core, conv.id);
    const botMessages = all.filter((m) => m.senderBotId === bot.id);
    expect(botMessages).toHaveLength(1);
    expect(botMessages[0]?.content).toMatchObject({ text: '收到，我看一下' });
    expect(cancelled.outputMessageIds).toHaveLength(1);
    llm.releaseAll();
    void llm;
  });

  it('send_message twice plus the final text yields three bot messages', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      step().replyToolCall('send_message', { text: '第一条' }),
      step().replyToolCall('send_message', { text: '第二条' }),
      step().replyText('第三条，最终结论'),
    ]);
    const bot = await makeBot(core, '话痨');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['讲三句']);
    await waitForRun(core, conv.id, 'completed');

    const all = await listMessages(core, conv.id);
    const botMessages = all.filter((m) => m.senderBotId === bot.id);
    expect(botMessages.map((m) => ('text' in m.content ? m.content.text : ''))).toEqual([
      '第一条',
      '第二条',
      '第三条，最终结论',
    ]);
    void llm;
  });

  it('skip_reply ends the run without a final message', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [step().replyToolCall('skip_reply', { reason: '无需回应' })]);
    const bot = await makeBot(core, '安静');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['谢谢']);
    await waitForRun(core, conv.id, 'completed');

    const all = await listMessages(core, conv.id);
    expect(all.filter((m) => m.senderBotId === bot.id)).toHaveLength(0);
    void llm;
  });

  it('a 401 fails the run with an auth error and retry succeeds', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      step().failWith(401, 'Incorrect API key provided'),
      step().replyText('重试后成功'),
    ]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['你好']);
    const failed = await waitForRun(core, conv.id, 'failed');
    expect(failed.error ?? '').toMatch(/401|api key/i);

    const result = (await core.rpc.call('runs.retry', { runId: failed.id })) as {
      run: { id: string } | null;
    };
    expect(result.run).not.toBeNull();
    // The returned run is the one that actually executes — the mailbox-owned
    // create path, not a phantom second record (BR-P01-001).
    await waitForMessage(core, conv.id, (m) => m.senderType === 'bot');
    const completed = await waitForRun(core, conv.id, 'completed');
    expect(completed.id).toBe(result.run!.id);
    expect(completed.triggerMessageIds).toEqual(failed.triggerMessageIds);
    // The retry path adds exactly one run record (failed + retried).
    const runs = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn');
    expect(runs).toHaveLength(2);
  });

  it('a run without any configured model fails with a structured main-model setup requirement', async () => {
    // KEPCUP_MOCK_LLM_URL 置空：seedMockLlm 不注册 mock 供应商、不设默认
    // 模型——模拟全新环境（docs/design/18-inline-setup.md 锚定场景 1）。
    const { core, llm } = await start({ env: { KEPCUP_MOCK_LLM_URL: '' } });
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['你好']);
    const failed = await waitForRun(core, conv.id, 'failed');
    expect(failed.setup).toEqual({ kind: 'main-model' });
    expect(failed.error ?? '').toContain('未配置模型');

    // 用户在设置卡片里完成配置（添加供应商 + 设默认主模型）→ 原消息自动重试。
    const settings = (await core.rpc.call('settings.get')) as { modelProviders: unknown[] };
    await core.rpc.call('settings.update', {
      modelProviders: [
        ...settings.modelProviders,
        {
          id: 'custom:mock',
          vendor: null,
          name: 'Mock LLM',
          baseUrl: llm.url,
          enabled: true,
          models: [{ id: 'mock-main', name: 'Mock Main', input: ['text'], output: ['text'] }],
        },
      ],
      defaultMainModel: 'custom:mock/mock-main',
    });
    await core.rpc.call('providers.setKey', { provider: 'custom:mock', key: 'sk-test' });

    llm.script('mock-main', [step().replyText('模型已配置，你好！')]);
    const retried = (await core.rpc.call('runs.retry', { runId: failed.id })) as {
      run: { id: string } | null;
    };
    expect(retried.run).not.toBeNull();
    await waitForMessage(core, conv.id, (m) => m.senderType === 'bot');
    const completed = await waitForRun(core, conv.id, 'completed');
    expect(completed.triggerMessageIds).toEqual(failed.triggerMessageIds);
  });

  // D75 W2: media generation is a task's work (a turn has no generate_speech);
  // the task fails with the structured setup and the retry (setup card) starts
  // a task continuing it. DEV-133：image / video 无全局槽位（生成能力走插件
  // 条目），槽位「配置 → 自动续跑」链路用保留的 tts 验证（失败形态同源：
  // MediaService CAPABILITY_NOT_CONFIGURED → 工具 SETUP_REQUIRED）。
  it('generate_speech (in a task) without a configured tts capability fails the task into a capability-model setup failure', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      ...viaTask({
        taskSteps: [step().replyToolCall('generate_speech', { text: '把这句话读出来' })],
        relay: '朗读前需要先配置语音合成模型',
      }),
    ]);
    const bot = await makeBot(core, '画师');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['帮我读一段话']);
    const failed = await waitForRun(core, conv.id, 'failed', { loopType: 'task' });
    expect(failed.setup).toEqual({ kind: 'capability-model', capability: 'tts' });

    // 失败条目带确定性指引：Bot 等卡片、勿代产（配置完成后任务自动继续）。
    // task_event 条目是内部行（用户可见列表只渲染任务卡），走 domain 级列表。
    const entries = await listAllMessages(core, conv.id);
    const failureEntry = entries.find(
      (m) => m.kind === 'task_event' && (m.content as { phase?: string }).phase === 'failure',
    );
    expect((failureEntry?.content as { text?: string }).text ?? '').toContain('自动继续');

    // 设置卡片完成语音合成模型配置后重试：工具不再报 SETUP_REQUIRED，对话继续。
    const settings = (await core.rpc.call('settings.get')) as {
      capabilityModels: Record<string, unknown>;
      modelProviders: unknown[];
    };
    await core.rpc.call('settings.update', {
      capabilityModels: {
        ...settings.capabilityModels,
        tts: { provider: 'dashscope', model: 'qwen3-tts-flash' },
      },
      // 能力引用必须指向已存在的实例（读路径会把悬空引用置空）。
      modelProviders: [
        ...settings.modelProviders,
        {
          id: 'dashscope',
          vendor: 'dashscope',
          name: '阿里云百炼',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          enabled: true,
          models: [{ id: 'qwen3-tts-flash', contextWindow: 128_000, capabilities: ['tts'] }],
        },
      ],
    });
    llm.script('mock-main', [
      step().inTask().replyText('语音能力已就绪'),
      step().inTurn().replyText('读好了'),
    ]);
    const retried = (await core.rpc.call('runs.retry', { runId: failed.id })) as {
      run: { id: string; loopType: string } | null;
    };
    expect(retried.run).toMatchObject({ loopType: 'task' });
    await waitForRun(core, conv.id, 'completed', { loopType: 'task' });
    const tasks = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'task');
    expect(tasks.filter((r) => r.setup !== null)).toHaveLength(1);
    expect(tasks.find((r) => r.id === retried.run!.id)?.continuedFromRunIds).toEqual([failed.id]);
  }, 30_000);

  // 用户关闭「缺设置」卡片（放弃配置，runs.setupDismissed）：Bot 收到一次性
  // 通知（internal event 唤醒对话轮）并给新的反馈；同一 run 只通知一次。
  it('closing the setup card without configuring wakes the bot into a new reply', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      ...viaTask({
        taskSteps: [step().replyToolCall('generate_image', { prompt: '一只猫' })],
        relay: '需要先完成图像生成设置，完成后任务会自动继续',
      }),
      step().inTurn().replyText('设置卡片已关闭，任务停在这里；需要我给替代方案吗？'),
    ]);
    const bot = await makeBot(core, '画师');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['帮我画张图']);
    const failed = await waitForRun(core, conv.id, 'failed', { loopType: 'task' });
    expect(failed.setup).toEqual({ kind: 'capability-model', capability: 'image' });
    // 失败条目先唤醒一轮转述（等设置卡）。
    await waitForMessage(core, conv.id, (m) => m.senderBotId === bot.id);

    const first = (await core.rpc.call('runs.setupDismissed', { runId: failed.id })) as {
      notified: boolean;
    };
    expect(first.notified).toBe(true);
    await waitForMessage(
      core,
      conv.id,
      (m) =>
        m.senderBotId === bot.id &&
        ((m.content as { text?: string }).text?.includes('替代方案') ?? false),
    );
    // 幂等：同一 run 只通知一次。
    const second = (await core.rpc.call('runs.setupDismissed', { runId: failed.id })) as {
      notified: boolean;
    };
    expect(second.notified).toBe(false);
  }, 30_000);

  // 生成产物的确定性投递：generate_speech 落盘后由工具本身把音频作为消息
  // 附件发出（任务内 = 进度消息），不再依赖模型记得调 send_message——漏发
  // 会让「已生成」的报告无声可听。DEV-133：image 的内置引擎已移除（条目
  // 通道的产物交付由 plugin-host / media-tools 单测覆盖），投递链路用保留
  // 的 tts 全局槽位端到端验证。
  it('generate_speech delivers the audio as a message attachment without send_message', async () => {
    const { core, llm } = await start();
    // 能力配置 + 厂商 key（#resolveProvider 读密钥表，缺 key 会在厂商请求前失败）。
    // 能力引用指向已存在的厂商实例；媒体调用按实例 baseUrl + 原生适配器路由。
    // modelProviders 是整体覆盖 patch：读最新设置、map/filter 后回写（保留 mock 实例）。
    const before = (await core.rpc.call('settings.get')) as {
      modelProviders: Array<{ id: string }>;
    };
    await core.rpc.call('settings.update', {
      capabilityModels: {
        tts: { provider: 'dashscope', model: 'qwen3-tts-flash' },
      },
      modelProviders: [
        ...before.modelProviders.filter((p) => p.id !== 'dashscope'),
        {
          id: 'dashscope',
          vendor: 'dashscope',
          name: '阿里云百炼',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          enabled: true,
          models: [],
        },
      ],
    });
    await core.rpc.call('providers.setKey', { provider: 'dashscope', key: 'sk-test' });
    // 厂商端点返回 b64 音频（qwen3-tts 走 multimodal-generation 端点，
    // output.audio.data）；其余请求（mock LLM 等）透传真实 fetch。
    const mp3 = Buffer.from('fake-mp3-bytes');
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes('/services/aigc/multimodal-generation/generation')) {
        return new Response(
          JSON.stringify({ output: { audio: { data: mp3.toString('base64') } } }),
        );
      }
      return realFetch(url, init);
    });
    try {
      // 实时通道断言：message.created 载荷必须已带附件（append 返回值本身
      // attachments 为空，发布前须重读——否则界面实时渲染成空气泡）。
      const createdPromise = waitForEvent<{ message: { id: string; attachments: unknown[] } }>(
        core,
        'message.created',
        (payload) => payload.message.attachments.length > 0,
      );
      // 唤醒轮的触发段必须带「已投递附件」宿主备注：投递消息是任务自己的行，
      // 不进对话轮的上下文——没有备注，对话轮只知道报告里的路径，容易把同一
      // 份音频用 send_message 再发一遍（同一文件出现两条消息）。
      let wakeTriggerText = '';
      llm.script('mock-main', [
        ...viaTask({
          taskSteps: [
            step().replyToolCall('generate_speech', {
              text: '读一下这段话',
              file_name: 'pelican-bicycle',
            }),
            step().replyText('音频已经生成好了'),
          ],
        }),
        step()
          .inTurn()
          .expect((req) => {
            const text = req.lastUserText();
            if (!text.includes('<trigger reason="task"')) return false;
            wakeTriggerText = text;
            return true;
          })
          .replyText('读好了，语音已经发给你了'),
      ]);
      const bot = await makeBot(core, '画师');
      const conv = await openDirect(core, bot.id);

      await sendBatch(core, conv.id, ['帮我读一段话']);
      const created = await createdPromise;
      expect(created.message.attachments).toHaveLength(1);
      await waitForRun(core, conv.id, 'completed', { loopType: 'task' });
      const withAudio = await waitFor(
        async () => {
          const all = await listAllMessages(core, conv.id);
          return all.find((m) => m.senderBotId === bot.id && m.attachments.length > 0) ?? null;
        },
        { label: 'bot message with audio attachment' },
      );
      expect(withAudio?.attachments[0]?.mime).toBe('audio/mpeg');
      // 唤醒触发段带宿主备注：文件已随投递消息展示，不必重发。wake 轮的模型
      // 请求可能在 run 置 completed 之后才落地——等 .expect 回调捕获到触发段
      // 再断言，否则是竞态（负载高时偶发）。
      const wakeText = await waitFor(
        async () => (wakeTriggerText.includes('<trigger reason="task"') ? wakeTriggerText : null),
        { label: 'wake trigger carrying the shown-attachments note' },
      );
      expect(wakeText).toContain('宿主备注：任务执行中已把 pelican-bicycle.mp3');
      expect(wakeText).toContain('无需再用 send_message 发送这些文件');
      // 终态条目记录已投递附件的文件名（执行报告的正文不受影响）。
      const taskRun = (await listRuns(core, conv.id)).find((r) => r.loopType === 'task')!;
      const terminal = rawMain(core.services)
        .prepare(
          "select content_json from messages where task_id = ? and kind = 'task_event' and json_extract(content_json, '$.phase') = 'result'",
        )
        .get(taskRun.id) as { content_json: string };
      expect(JSON.parse(terminal.content_json).shownAttachments).toEqual(['pelican-bicycle.mp3']);
      // 媒体工具调用记入所在 task run 的用量：一行、归属 Bot / 对话 / run、token 为 0。
      const rows = rawMain(core.services)
        .prepare(
          "select run_id, bot_id, conversation_id, loop_type, provider, model, input_tokens, output_tokens, cost_usd from usage_ledger where provider = 'dashscope'",
        )
        .all();
      expect(rows).toEqual([
        {
          run_id: taskRun.id,
          bot_id: bot.id,
          conversation_id: conv.id,
          loop_type: 'task',
          provider: 'dashscope',
          model: 'qwen3-tts-flash',
          input_tokens: 0,
          output_tokens: 0,
          cost_usd: null,
        },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  }, 30_000);

  it('deleting one conversation leaves a running loop in another conversation alone', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      step()
        .expect((req) => req.lastUserText().includes('TAG-A'))
        .hold(),
      step()
        .expect((req) => req.lastUserText().includes('TAG-B'))
        .replyText('B 完成'),
    ]);
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);

    await sendBatch(core, convA.id, ['TAG-A 开始干活']);
    await waitForRun(core, convA.id, 'running');
    await sendBatch(core, convB.id, ['TAG-B 开始干活']);
    await waitForRun(core, convB.id, 'completed');

    // Deleting conversation A aborts A's loops only; B's state is untouched.
    await core.rpc.call('conversations.delete', { id: convA.id });
    llm.releaseAll();

    const botMessage = await waitForMessage(core, convB.id, (m) => m.senderBotId === botB.id);
    expect(botMessage.content).toMatchObject({ text: 'B 完成' });
    const runsB = (await listRuns(core, convB.id)).filter((r) => r.loopType === 'turn');
    expect(runsB[0]?.status).toBe('completed');
    void llm;
  }, 20_000);

  it('records the full context of every request as redacted steps', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [step().replyText('完成')]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['记录检查']);
    await waitForRun(core, conv.id, 'completed');

    const runs = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn');
    const stepsResult = (await core.rpc.call('runs.steps', { runId: runs[0]!.id })) as {
      steps: Array<{ type: string; payload: unknown }>;
    };
    const requestSteps = stepsResult.steps.filter((s) => s.type === 'request');
    expect(requestSteps.length).toBeGreaterThanOrEqual(1);
    const payload = JSON.stringify(requestSteps[0]!.payload);
    expect(payload).toContain('<platform_rules>');
    expect(payload).toContain('记录检查');
    expect(payload).toContain('send_message');
    void llm;
  });

  it('records usage entries for every model call', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      step().replyToolCall(
        'send_message',
        { text: '好' },
        { prompt_tokens: 100, completion_tokens: 10 },
      ),
      step().replyText('完成', { prompt_tokens: 200, completion_tokens: 20 }),
    ]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['你好']);
    await waitForRun(core, conv.id, 'completed');

    const responseRunId = (await listRuns(core, conv.id)).find((r) => r.loopType === 'turn')!.id;
    const rows = rawMain(core.services)
      .prepare('select * from usage_ledger where run_id = ?')
      .all(responseRunId) as Array<{
      input_tokens: number;
      output_tokens: number;
      provider: string;
      model: string;
    }>;
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.map((r) => r.input_tokens)).toContain(100);
    expect(rows.map((r) => r.input_tokens)).toContain(200);
    expect(rows[0]?.provider).toBe('custom:mock');
    expect(rows[0]?.model).toBe('mock-main');
    void llm;
  });

  // --- 状态覆盖（D148）：工具旁文字不落气泡，只刷新 narration ----------------

  it('tool prose is a narration overlay, not a chat bubble', async () => {
    const { core, llm } = await start();
    const narrations: string[] = [];
    core.onEvent('run.progress', (payload) => {
      const narration = (payload as { narration?: string }).narration;
      if (narration !== undefined) narrations.push(narration);
    });
    llm.script('mock-main', [
      step().replyTextAndToolCall('收到，我先看看项目结构', 'search_messages', { query: '计划' }),
      step().replyTextAndToolCall('让我再检索一些细节', 'search_messages', { query: '细节' }),
      step().replyText('最终结论'),
    ]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['帮我调研一下']);
    const run = await waitForRun(core, conv.id, 'completed');

    const all = await listMessages(core, conv.id);
    const botMessages = all.filter((m) => m.senderBotId === bot.id);
    expect(botMessages.map((m) => ('text' in m.content ? m.content.text : ''))).toEqual([
      '最终结论',
    ]);
    expect(narrations).toEqual(['收到，我先看看项目结构', '让我再检索一些细节']);
    expect(botMessages.every((m) => m.runId === run.id)).toBe(true);
    expect(run.outputMessageIds).toHaveLength(1);
    expect(run.lastProgress ?? null).toBeNull();
    void llm;
  });

  it('a tool call without text stays out of the conversation', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      step().replyToolCall('search_messages', { query: '无文本' }),
      step().replyText('只有最终结果'),
    ]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['查一下']);
    await waitForRun(core, conv.id, 'completed');

    const botMessages = (await listMessages(core, conv.id)).filter((m) => m.senderBotId === bot.id);
    expect(botMessages.map((m) => ('text' in m.content ? m.content.text : ''))).toEqual([
      '只有最终结果',
    ]);
    void llm;
  });

  // Task narration is a single status line (last_progress), not chat bubbles.
  // Its final text is the private result the waking turn relays. A turn itself
  // has no step ceiling.
  it('task interim prose updates last_progress only; all assistant steps stay in the run log', async () => {
    const { core, llm } = await start();
    const script = Array.from({ length: 9 }, (_, i) =>
      step().replyTextAndToolCall(`中间说明 ${i + 1}`, 'search_messages', { query: `q${i + 1}` }),
    );
    script.push(step().replyText('最终结果'));
    llm.script('mock-main', viaTask({ taskSteps: script, ack: '开始', relay: '最终结果' }));
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    await sendBatch(core, conv.id, ['长任务']);
    const run = await waitForRun(core, conv.id, 'completed', { loopType: 'task' });
    await waitForMessage(
      core,
      conv.id,
      (m) => 'text' in m.content && m.content.text === '最终结果',
    );

    const botMessages = (await listMessages(core, conv.id)).filter((m) => m.senderBotId === bot.id);
    const texts = botMessages.map((m) => ('text' in m.content ? m.content.text : ''));
    // Task loops no longer stack interim chat bubbles — status lives on runs.last_progress
    // (cleared on successful settle). Chat only keeps the turn ack and the final relay.
    expect(texts).toContain('开始');
    expect(texts.filter((t) => t !== '开始')).toEqual(['最终结果']);
    expect(run.lastProgress ?? null).toBeNull();
    // 全部 10 条 assistant 消息仍完整进入执行记录（含未进对话的中间说明）。
    const stepsResult = (await core.rpc.call('runs.steps', { runId: run.id })) as {
      steps: Array<{ type: string }>;
    };
    expect(stepsResult.steps.filter((s) => s.type === 'assistant')).toHaveLength(10);
    void llm;
  });

  it('task interim prose is published on run.progress before settle clears the status line', async () => {
    const { core, llm } = await start();
    llm.script(
      'mock-main',
      viaTask({
        taskSteps: [
          step().replyTextAndToolCall('先跑一遍现有测试', 'search_messages', { query: '覆盖率' }),
          step().replyText('任务结果'),
        ],
        ack: '开始',
        relay: '跑完了',
      }),
    );
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    const seen: Array<{ text?: string; toolName?: string; runId?: string }> = [];
    core.onEvent('run.progress', (payload) => {
      seen.push(payload as { text?: string; toolName?: string; runId?: string });
    });
    await sendBatch(core, conv.id, ['补测试']);
    const run = await waitForRun(core, conv.id, 'completed', { loopType: 'task' });
    expect(seen.map((entry) => entry.text).filter((text) => text !== undefined)).toContain(
      '先跑一遍现有测试',
    );
    expect(run.lastProgress ?? null).toBeNull();
    void llm;
  }, 20_000);

  it('publishes run.progress with the tool name when the loop calls a tool', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      step().replyToolCall('search_messages', { query: '进度' }),
      step().replyText('完成'),
    ]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    const progressPromise = waitForEvent<{
      runId: string;
      conversationId: string | null;
      toolName?: string;
    }>(core, 'run.progress', (p) => p.toolName === 'search_messages');
    await sendBatch(core, conv.id, ['查一下']);
    const payload = await progressPromise;
    expect(payload.conversationId).toBe(conv.id);
    await waitForRun(core, conv.id, 'completed');
    void llm;
  });

  it('group turns do not turn tool prose into bubbles', async () => {
    const { core, llm } = await start();
    const a = await makeBot(core, '阿甲');
    const b = await makeBot(core, '阿乙');
    const conv = await makeProject(core, '中间消息群', [a.id, b.id]);
    const script = Array.from({ length: 5 }, (_, i) =>
      step().replyTextAndToolCall(`群里中间 ${i + 1}`, 'search_messages', { query: `q${i + 1}` }),
    );
    script.push(step().replyText('群里最终'));
    llm.script('mock-main', script);

    await sendDrafts(core, conv.id, [{ text: '开始干活', mentions: [a.id] }]);
    await waitForRun(core, conv.id, 'completed');

    const botMessages = (await listMessages(core, conv.id)).filter((m) => m.senderBotId === a.id);
    expect(botMessages.map((m) => ('text' in m.content ? m.content.text : ''))).toEqual([
      '群里最终',
    ]);
    void llm;
  });
});

// D75 W2 (design 30 §7.1): automatic continuation (L1 window + L2 arbiter) is
// off for turns and removed — the former three replay / arbiter tests became
// this one; tasks replay explicitly via continues_task_id (tasks.test.ts).
describe('loop continuation (Loop 续接, D56 revised by D75)', () => {
  it('a turn never replays the previous turn and never consults the arbiter', async () => {
    const { core, llm } = await start();
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().replyTextAndToolCall('收到，我先看看日志', 'read', { path: 'logs/error.log' }),
      step().replyText('已经定位到超时原因'),
      step().replyText('好的，接着刚才的结论继续'),
    ]);
    await sendBatch(core, conv.id, ['帮我看下报错']);
    const runA = await waitForRun(core, conv.id, 'completed');

    await sendBatch(core, conv.id, ['接着刚才继续']);
    const runB = await waitFor(
      async () => {
        const runs = await listRuns(core, conv.id);
        return (
          runs.find((r) => r.id !== runA.id && r.loopType === 'turn' && r.status === 'completed') ??
          null
        );
      },
      { label: 'run B completed' },
    );
    expect(runB.continuedFromRunIds).toEqual([]);
    const runBFirstRequest = llm
      .requestsFor('mock-main')
      .find((r) => r.lastUserText().includes('接着刚才继续'));
    expect(JSON.stringify(runBFirstRequest!.body.messages)).not.toContain('<continuation>');
    // The visible exchange is still there (conversation context).
    expect(JSON.stringify(runBFirstRequest!.body.messages)).toContain('已经定位到超时原因');
    expect(
      llm.requestsFor('mock-light').some((r) => JSON.stringify(r.body).includes('<candidates>')),
    ).toBe(false);
    expect(llm.requests().some(isTaskRequest)).toBe(false);
  });
});
