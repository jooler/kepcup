import { describe, expect, it } from 'vitest';
import type { Run, RunStep } from '@kepcup/shared';

import {
  buildGetRunStepsTool,
  buildResponseTools,
  buildSubagentResearchTools,
} from '../../src/tools/index.js';
import { buildExternalAgentTools } from '../../src/agent/external/capabilities.js';
import { FileReadState } from '../../src/tools/fs-state.js';
import type { RunIdentity, ToolContext } from '../../src/agent/types.js';

/**
 * D93 P3 详细历史读取：get_run_steps 只读自己的 run / 当前对话里本 Bot 的
 * run；任务与子代理可用，对话轮不改变工具面；结果按 TOOL_OUTPUT_MAX_CHARS
 * 截断并包 <untrusted>。
 */

const BOT = 'bot_x';
const CONV = 'conv_x';

function runOf(id: string, botId = BOT, conversationId = CONV): Run {
  return { id, botId, conversationId, loopType: 'task' } as Run;
}

function step(seq: number, type: RunStep['type'], payload: unknown): RunStep {
  return { id: `stp_${seq}`, runId: 'run_task', seq, type, payload, createdAt: seq };
}

function ctxFor(identity: RunIdentity): ToolContext {
  return {
    identity,
    signal: new AbortController().signal,
    terminate: () => {},
    progress: () => {},
  };
}

function conversationsFor(
  members: Record<string, string[]>,
  access: Record<string, string[]> = {},
) {
  return {
    get: async (id: string) => (id in members ? ({ id, type: 'bot_direct' } as never) : null),
    memberBotIds: async (id: string) => members[id] ?? [],
    accessibleByForBotRead: async (id: string, principalId: string) =>
      (access[id] ?? []).includes(principalId),
  };
}

function toolFor(
  identity: RunIdentity,
  runs: Run[],
  steps: RunStep[],
  options: {
    principalId?: string | null;
    principalScoped?: boolean;
    principalOf?: (runId: string) => Promise<string | null>;
    conversations?: ReturnType<typeof conversationsFor>;
  } = {},
) {
  return buildGetRunStepsTool({
    identity,
    runs: {
      get: async (id: string) => runs.find((run) => run.id === id) ?? null,
      stepsFor: async (id: string) => (id === 'run_task' || id === 'run_peer_task' ? steps : []),
      ...(options.principalOf !== undefined ? { principalOf: options.principalOf } : {}),
    },
    ...(options.principalId !== undefined ? { principalId: options.principalId } : {}),
    ...(options.principalScoped === true ? { principalScoped: true } : {}),
    ...(options.conversations !== undefined ? { conversations: options.conversations } : {}),
  });
}

const task: RunIdentity = { runId: 'run_task', botId: BOT, conversationId: CONV, loopType: 'task' };
const subagent: RunIdentity = {
  runId: 'run_sub',
  botId: BOT,
  conversationId: CONV,
  loopType: 'subagent',
};
const turn: RunIdentity = { runId: 'run_turn', botId: BOT, conversationId: CONV, loopType: 'turn' };

async function responseToolNames(identity: RunIdentity): Promise<string[]> {
  const runs = [
    runOf('run_task'),
    runOf('run_other_bot', 'bot_y'),
    runOf('run_other_conv', BOT, 'conv_y'),
  ];
  return (
    await buildResponseTools({
      identity,
      deps: {
        messages: {} as never,
        attachments: {} as never,
        runs: {
          get: (id: string) => runs.find((run) => run.id === id) ?? null,
          stepsFor: () => [],
          listByBotInConversation: () => [],
        } as never,
        secrets: { redact: (text: string) => text } as never,
        renderOptions: {},
        gateway: {} as never,
        workspacePath: '/ws',
        workdirPath: null,
        workdirs: {} as never,
        network: { mode: 'none', allowDomains: [] },
        fsState: new FileReadState(),
        onBotMessage: () => {},
        environment: {} as never,
      } as never,
    })
  ).map((tool) => tool.name);
}

describe('get_run_steps 工具面', () => {
  it('任务 / 子代理可用；对话轮不新增该工具', async () => {
    expect(await responseToolNames(task)).toContain('get_run_steps');
    expect(await responseToolNames(subagent)).toContain('get_run_steps');
    expect(await responseToolNames(turn)).not.toContain('get_run_steps');
  });

  it('子代理研究工具集也带 get_run_steps', () => {
    const tools = buildSubagentResearchTools({
      identity: subagent,
      deps: {
        runs: { get: () => null, stepsFor: () => [] } as never,
        gateway: {} as never,
        workspacePath: '/ws',
        workdirPath: null,
        network: { mode: 'none', allowDomains: [] },
        secrets: { redact: (text: string) => text } as never,
        fsState: new FileReadState(),
      },
    });
    expect(tools.map((tool) => tool.name)).toContain('get_run_steps');
  });

  it('外部智能体经能力包过滤不会注入 get_run_steps', () => {
    const tool = toolFor(task, [runOf('run_task')], []);
    const external = buildExternalAgentTools({
      responseTools: [tool],
      capabilities: ['core'],
    });
    expect(external.map((entry) => entry.name)).not.toContain('get_run_steps');
  });
});

describe('get_run_steps 读取范围', () => {
  const runs = [
    runOf('run_task'),
    runOf('run_other_bot', 'bot_y'),
    runOf('run_other_conv', BOT, 'conv_y'),
  ];
  const steps = [
    step(0, 'tool_call', { toolName: 'read', args: { path: '/ws/a.txt' } }),
    step(1, 'tool_result', {
      toolName: 'read',
      ok: true,
      content: `HEAD${'x'.repeat(200_000)}TAIL`,
    }),
    step(2, 'progress', { text: '计划 1/2：阅读文件' }),
    step(3, 'assistant', { text: '完成阅读', stopReason: 'stop' }),
    step(4, 'tool_call', { toolName: 'bash', args: {} }),
  ];

  it('自己的 run 可读，结果包 <untrusted> 且超长结果被截断', async () => {
    const tool = toolFor(task, runs, steps);
    const result = await tool.execute({ run_id: 'run_task' }, ctxFor(task));
    expect(result.ok).toBe(true);
    expect(result.content.startsWith('<untrusted>\n')).toBe(true);
    expect(result.content.endsWith('\n</untrusted>')).toBe(true);
    expect(result.content).toContain('[tool_call] read');
    expect(result.content).toContain('[tool_result] read（成功）');
    expect(result.content).toContain('[progress] 计划 1/2：阅读文件');
    expect(result.content).toContain('[assistant]');
    expect(result.content).toContain('[已截断]');
    expect(result.content.length).toBeLessThan(200_000);
  });

  it('当前对话里本 Bot 的其他 run 可读', async () => {
    const tool = toolFor(task, runs, steps);
    const result = await tool.execute({ run_id: 'run_task' }, ctxFor(subagent));
    expect(result.ok).toBe(true);
  });

  it('其他 Bot / 不存在的 run 一律 RUN_NOT_FOUND；自己的跨对话 run 可读', async () => {
    const tool = toolFor(task, runs, steps);
    for (const runId of ['run_other_bot', 'run_missing']) {
      const result = await tool.execute({ run_id: runId }, ctxFor(task));
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('RUN_NOT_FOUND');
    }
    const crossConversation = await tool.execute({ run_id: 'run_other_conv' }, ctxFor(task));
    expect(crossConversation.ok).toBe(true);
  });

  it('from_seq / limit 分页并给出继续位置', async () => {
    const tool = toolFor(task, runs, steps);
    const result = await tool.execute({ run_id: 'run_task', from_seq: 1, limit: 2 }, ctxFor(task));
    expect(result.content).toContain('1. [tool_result] read');
    expect(result.content).toContain('2. [progress]');
    expect(result.content).not.toContain('3. [assistant]');
    expect(result.content).toContain('from_seq=3');
  });

  it('非法 from_seq / limit 返回 INVALID_INPUT', async () => {
    const tool = toolFor(task, runs, steps);
    for (const params of [
      { run_id: 'run_task', from_seq: -1 },
      { run_id: 'run_task', from_seq: 1.5 },
      { run_id: 'run_task', limit: 0 },
    ]) {
      const result = await tool.execute(params, ctxFor(task));
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('INVALID_INPUT');
    }
  });
});

describe('get_run_steps 跨 Bot 只读（参与会话内的对方任务）', () => {
  const runs = [
    runOf('run_peer_task', 'bot_y', 'conv_pair'),
    runOf('run_peer_other', 'bot_y', 'conv_other'),
    { ...runOf('run_peer_turn', 'bot_y', 'conv_pair'), loopType: 'turn' as const },
  ];
  const steps = [
    step(0, 'tool_call', { toolName: 'read', args: {} }),
    step(1, 'progress', { text: '对方的任务步骤' }),
  ];

  it('参与会话内对方的 task 可读；非参与会话与对方 turn 拒绝', async () => {
    const tool = toolFor(task, runs, steps, {
      conversations: conversationsFor({ conv_pair: [BOT, 'bot_y'], conv_other: ['bot_y'] }),
    });
    const allowed = await tool.execute({ run_id: 'run_peer_task' }, ctxFor(task));
    expect(allowed.ok).toBe(true);
    expect(allowed.content).toContain('对方的任务步骤');
    for (const runId of ['run_peer_other', 'run_peer_turn']) {
      expect(await tool.execute({ run_id: runId }, ctxFor(task))).toMatchObject({
        ok: false,
        errorCode: 'RUN_NOT_FOUND',
      });
    }
  });

  it('任务工具面（buildResponseTools）完整装配后可读参与会话内对方 task', async () => {
    const peerTask = runOf('run_peer_task', 'bot_y', 'conv_pair');
    const peerSteps = [
      step(0, 'tool_call', { toolName: 'read', args: {} }),
      step(1, 'progress', { text: '对方的任务步骤' }),
    ];
    const conversations = conversationsFor({ conv_pair: [BOT, 'bot_y'] });
    const tools = await buildResponseTools({
      identity: task,
      deps: {
        messages: {} as never,
        attachments: {} as never,
        runs: {
          get: async (id: string) => (id === peerTask.id ? peerTask : null),
          stepsFor: async (id: string) => (id === peerTask.id ? peerSteps : []),
          listByBotInConversation: async () => [],
          principalOf: async () => null,
        } as never,
        conversations: conversations as never,
        secrets: { redact: (text: string) => text } as never,
        renderOptions: {},
        gateway: {} as never,
        workspacePath: '/ws',
        workdirPath: null,
        workdirs: {} as never,
        network: { mode: 'none', allowDomains: [] },
        fsState: new FileReadState(),
        onBotMessage: () => {},
        environment: {} as never,
      } as never,
    });
    const tool = tools.find((candidate) => candidate.name === 'get_run_steps')!;
    expect(tool).toBeDefined();
    const result = (await tool.execute({ run_id: peerTask.id }, ctxFor(task))) as {
      ok: boolean;
      content: string;
    };
    expect(result.ok).toBe(true);
    expect(result.content).toContain('对方的任务步骤');
  });

  it('团队 principalScoped：无主体 fail-closed；有主体时按会话可访问性过滤', async () => {
    const conversations = conversationsFor({ conv_pair: [BOT, 'bot_y'] }, { conv_pair: ['m1'] });
    const noPrincipal = toolFor(task, runs, steps, {
      conversations,
      principalId: null,
      principalScoped: true,
    });
    expect(await noPrincipal.execute({ run_id: 'run_peer_task' }, ctxFor(task))).toMatchObject({
      ok: false,
      errorCode: 'RUN_NOT_FOUND',
    });

    const asM1 = toolFor(task, runs, steps, {
      conversations,
      principalId: 'm1',
      principalScoped: true,
    });
    expect((await asM1.execute({ run_id: 'run_peer_task' }, ctxFor(task))).ok).toBe(true);

    const asM2 = toolFor(task, runs, steps, {
      conversations,
      principalId: 'm2',
      principalScoped: true,
    });
    expect(await asM2.execute({ run_id: 'run_peer_task' }, ctxFor(task))).toMatchObject({
      ok: false,
      errorCode: 'RUN_NOT_FOUND',
    });
  });
});

describe('get_run_steps 团队多成员主体隔离（P2-1 / P3-4）', () => {
  const runs = [
    runOf('run_task'),
    runOf('run_other_conv', BOT, 'conv_y'),
    runOf('run_owned_other_conv', BOT, 'conv_z'),
  ];
  const owners: Record<string, string | null> = {
    run_task: null,
    run_other_conv: null,
    run_owned_other_conv: 'm1',
  };

  it('principalScoped 且主体为空：只允许当前对话里的 run', async () => {
    const tool = toolFor(task, runs, [], {
      principalId: null,
      principalScoped: true,
      principalOf: async (id) => owners[id] ?? null,
    });
    expect((await tool.execute({ run_id: 'run_task' }, ctxFor(task))).ok).toBe(true);
    expect(await tool.execute({ run_id: 'run_other_conv' }, ctxFor(task))).toMatchObject({
      ok: false,
      errorCode: 'RUN_NOT_FOUND',
    });
    expect(await tool.execute({ run_id: 'run_owned_other_conv' }, ctxFor(task))).toMatchObject({
      ok: false,
      errorCode: 'RUN_NOT_FOUND',
    });
  });

  it('principalScoped 且有主体：同主体放行，无主体旧行仅同对话放行，他人拒绝', async () => {
    const tool = toolFor(task, runs, [], {
      principalId: 'm1',
      principalScoped: true,
      principalOf: async (id) => owners[id] ?? null,
    });
    expect((await tool.execute({ run_id: 'run_task' }, ctxFor(task))).ok).toBe(true);
    expect((await tool.execute({ run_id: 'run_owned_other_conv' }, ctxFor(task))).ok).toBe(true);
    expect(await tool.execute({ run_id: 'run_other_conv' }, ctxFor(task))).toMatchObject({
      ok: false,
      errorCode: 'RUN_NOT_FOUND',
    });

    const otherPrincipal = toolFor(task, runs, [], {
      principalId: 'm2',
      principalScoped: true,
      principalOf: async (id) => owners[id] ?? null,
    });
    expect(
      await otherPrincipal.execute({ run_id: 'run_owned_other_conv' }, ctxFor(task)),
    ).toMatchObject({
      ok: false,
      errorCode: 'RUN_NOT_FOUND',
    });
  });
});
