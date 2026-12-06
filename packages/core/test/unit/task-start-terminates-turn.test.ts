import { describe, expect, it } from 'vitest';
import {
  buildTaskTools,
  type StartTaskInput,
  type TaskToolFacade,
} from '../../src/tools/task-tools.js';
import {
  buildDelegationTools,
  type DelegationToolFacade,
} from '../../src/tools/delegation-tools.js';
import type { RunIdentity, ToolDefinition, ToolResult } from '../../src/agent/types.js';

/**
 * D148：派出成功即结束本轮。`start_task` / `delegate_to_bot` 成功时返回 pi 原生的
 * `terminate: true`（与 skip_reply 同机制）：对话轮没有第二次模型请求，也就不会再
 * 多出一句「我已经拉起了任务……」的最终回复。需要模型继续说话的情形不终止。
 */

const identity: RunIdentity = {
  runId: 'run_t',
  botId: 'bot_1',
  conversationId: 'conv_1',
  loopType: 'turn',
};

function ctx() {
  return {
    identity,
    signal: new AbortController().signal,
    terminate: () => {},
    progress: () => {},
  };
}

function startTool(
  result: Partial<Awaited<ReturnType<TaskToolFacade['start']>>> = {},
): ToolDefinition {
  const tasks = {
    start: async (_identity: RunIdentity, _input: StartTaskInput) => ({
      taskId: 'run_task',
      state: 'running' as const,
      queueReason: null,
      ...result,
    }),
  } as unknown as TaskToolFacade;
  return buildTaskTools({ identity, tasks }).find((t) => t.name === 'start_task')!;
}

async function start(
  tool: ToolDefinition,
  extra: Record<string, unknown> = {},
): Promise<ToolResult> {
  return tool.execute(
    { title: 't', instruction: 'i', source_message_ids: [], writes: false, ...extra },
    ctx(),
  );
}

describe('start_task：派出成功即结束本轮（D148）', () => {
  it('正在执行 → terminate', async () => {
    expect((await start(startTool({ state: 'running' }))).terminate).toBe(true);
  });

  it('排队中 → 同样 terminate（排队原因任务卡上有显示）', async () => {
    const result = await start(startTool({ state: 'submitted', queueReason: '并发已满' }));
    expect(result.ok).toBe(true);
    expect(result.terminate).toBe(true);
  });

  it('重试轮里「已经派出过」（alreadyStarted）→ terminate', async () => {
    const result = await start(startTool({ state: 'running', alreadyStarted: true }));
    expect(result.terminate).toBe(true);
  });

  it('continue_turn:true → 不 terminate，模型继续本轮', async () => {
    const result = await start(startTool(), { continue_turn: true });
    expect(result.ok).toBe(true);
    expect(result.terminate).toBeUndefined();
  });

  it('continue_turn:false 与省略等价 → terminate', async () => {
    expect((await start(startTool(), { continue_turn: false })).terminate).toBe(true);
  });

  it('有能力未就绪的提示 → 不 terminate（模型要告诉用户）', async () => {
    const result = await start(startTool({ notReadyCapabilities: ['app:gcalendar'] }));
    expect(result.ok).toBe(true);
    expect(result.content).toContain('app:gcalendar');
    expect(result.terminate).toBeUndefined();
  });

  it.each(['completed', 'failed', 'cancelled', 'interrupted'] as const)(
    '任务已同步结束（%s）→ 不 terminate（模型要读结果）',
    async (state) => {
      const result = await start(startTool({ state }));
      expect(result.ok).toBe(true);
      expect(result.terminate).toBeUndefined();
    },
  );

  it('参数校验失败 → ok:false，不 terminate', async () => {
    const result = await start(startTool(), { source_message_ids: 'not-an-array' });
    expect(result.ok).toBe(false);
    expect(result.terminate).toBeUndefined();
  });

  it('声明了可选布尔参数 continue_turn，且不是必填', () => {
    const tool = startTool();
    const schema = tool.parameters as { properties: Record<string, unknown>; required?: string[] };
    expect(schema.properties['continue_turn']).toBeDefined();
    expect(schema.required ?? []).not.toContain('continue_turn');
    expect(tool.description).toContain('派出成功后本轮会自动结束');
    expect(tool.description).toContain('同一条回复里只要还有不结束本轮的工具');
    expect(tool.description).toContain('continue_turn');
  });
});

function delegateTool(outcome: { ok: boolean; message: string }): ToolDefinition {
  const delegation = {
    delegate: () => outcome,
  } as unknown as DelegationToolFacade;
  return buildDelegationTools({ identity, delegation }).find((t) => t.name === 'delegate_to_bot')!;
}

async function delegate(
  tool: ToolDefinition,
  extra: Record<string, unknown> = {},
): Promise<ToolResult> {
  return tool.execute({ bot_id: 'bot_b', task: '请帮忙查一下', ...extra }, ctx());
}

function injectTool(
  delivery: 'delivered' | 'queued',
  options: { updateNotice?: boolean } = {},
): ToolDefinition {
  const tasks = {
    inject: () => ({ delivery }),
  } as unknown as TaskToolFacade;
  return buildTaskTools({
    identity,
    tasks,
    ...(options.updateNotice === true
      ? { updateNotice: { messageIds: ['msg_notice'], startBlocked: () => null } }
      : {}),
  }).find((t) => t.name === 'inject_task')!;
}

async function inject(
  tool: ToolDefinition,
  extra: Record<string, unknown> = {},
): Promise<ToolResult> {
  return tool.execute({ task_id: 'run_task', text: '再加一个圆角', ...extra }, ctx());
}

describe('inject_task：转入成功即结束本轮（D148）', () => {
  it('delivered → terminate，不再有「已转给任务」的收尾回复', async () => {
    const result = await inject(injectTool('delivered'));
    expect(result.ok).toBe(true);
    expect(result.terminate).toBe(true);
  });

  it('continue_turn:true → 不 terminate（这条消息还要直接回答）', async () => {
    const result = await inject(injectTool('delivered'), { continue_turn: true });
    expect(result.ok).toBe(true);
    expect(result.terminate).toBeUndefined();
  });

  it('queued（没能转入）→ 不 terminate，模型要在最终回复里说明', async () => {
    const result = await inject(injectTool('queued'));
    expect(result.ok).toBe(true);
    expect(result.content).toContain('没能转入');
    expect(result.terminate).toBeUndefined();
  });

  it('工作台事项更新轮 → 不 terminate（仍要回复一两句处理说明）', async () => {
    const result = await inject(injectTool('delivered', { updateNotice: true }));
    expect(result.terminate).toBeUndefined();
  });

  it('参数不合法 → ok:false，不 terminate', async () => {
    const result = await inject(injectTool('delivered'), { text: '   ' });
    expect(result.ok).toBe(false);
    expect(result.terminate).toBeUndefined();
  });
});

describe('delegate_to_bot：转交成功即结束本轮（D148）', () => {
  it('成功 → terminate', async () => {
    const result = await delegate(delegateTool({ ok: true, message: '已转交给 B' }));
    expect(result.ok).toBe(true);
    expect(result.terminate).toBe(true);
  });

  it('告知（fyi）成功同样 terminate', async () => {
    const result = await delegate(delegateTool({ ok: true, message: '已告知 B' }), {
      intent: 'fyi',
    });
    expect(result.terminate).toBe(true);
  });

  it('continue_turn:true → 不 terminate', async () => {
    const result = await delegate(delegateTool({ ok: true, message: '已转交给 B' }), {
      continue_turn: true,
    });
    expect(result.ok).toBe(true);
    expect(result.terminate).toBeUndefined();
  });

  it('转交失败（重复委派、对方不存在等）→ ok:false，不 terminate，模型能解释或改道', async () => {
    const result = await delegate(delegateTool({ ok: false, message: '已有一个转交还没结束' }));
    expect(result.ok).toBe(false);
    expect(result.terminate).toBeUndefined();
  });

  it('声明了可选布尔参数 continue_turn，说明里写明成功后本轮自动结束', () => {
    const tool = delegateTool({ ok: true, message: 'x' });
    const schema = tool.parameters as { properties: Record<string, unknown>; required?: string[] };
    expect(schema.properties['continue_turn']).toBeDefined();
    expect(schema.required ?? []).not.toContain('continue_turn');
    expect(tool.description).toContain('调用成功后本轮会自动结束');
    expect(tool.description).toContain('同一条回复里只要还有不结束本轮的工具');
  });
});
