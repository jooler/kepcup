import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Approval, Settings } from '@kepcup/shared';
import {
  createTestStack,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitForMessage,
  type MockLlmStep,
  type TestStack,
} from '@kepcup/testkit';

const stacks: TestStack[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function inTask(taskSteps: MockLlmStep[], relay: string): MockLlmStep[] {
  return [
    step().inTurn().replyToolCall('start_task', {
      title: '处理请求',
      instruction: '按用户的消息完成这件事',
      source_message_ids: [],
      writes: true,
      cwd: 'workspace',
      continue_turn: true,
    }),
    step().inTurn().replyText('好的，我去处理。'),
    ...taskSteps.map((taskStep) => taskStep.inTask()),
    step().inTurn().replyText(relay),
  ];
}

async function stackWithDecision(verdict: string) {
  const stack = await createTestStack();
  stacks.push(stack);
  const { core, llm } = stack;
  const current = (await core.rpc.call('settings.get')) as Settings;
  const mock = current.modelProviders.find((provider) => provider.id === 'custom:mock');
  expect(mock).toBeDefined();
  const modelProviders = current.modelProviders.map((provider) =>
    provider.id === 'custom:mock'
      ? {
          ...provider,
          models: [
            ...provider.models,
            {
              id: 'mock-judge',
              name: 'Mock Judge',
              contextWindow: 128_000,
              capabilities: ['decision'] as const,
            },
          ],
        }
      : provider,
  );
  await core.rpc.call('settings.update', {
    modelProviders,
    capabilityModels: {
      ...current.capabilityModels,
      decision: { provider: 'custom:mock', model: 'mock-judge' },
    },
  });
  await core.rpc.call('providers.setKey', { provider: 'custom:mock', key: 'sk-mock-judge' });
  llm.script('mock-judge', [
    step().replyText(JSON.stringify({ verdict, confidence: 0.95, reason: 'test' })),
  ]);
  return stack;
}

describe('permission decision model wiring (integration)', () => {
  it('calls the configured decision model via pi-ai and suppresses a manual access card', async () => {
    const stack = await stackWithDecision('safe');
    const { core, llm } = stack;
    const bot = await makeBot(core, '决策测试');
    const conversation = await openDirect(core, bot.id);
    const identity = {
      runId: 'run_decision_model',
      botId: bot.id,
      conversationId: conversation.id,
      loopType: 'task' as const,
    };
    const outcome = await core.services.domain!.approvals.request(identity, 'access', {
      path: '/tmp/outside-permission-decision/file.txt',
      access: 'write',
      reason: 'build output',
      sensitive: false,
    });
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
    expect(outcome.approval.decision).toMatchObject({ via: 'decision', duration: 'once' });

    const requests = llm.requestsFor('mock-judge');
    expect(requests).toHaveLength(1);
    const body = JSON.stringify(requests[0]!.body);
    expect(body).toContain('手动确认（manual）');
    expect(body).toContain('/tmp/outside-permission-decision/file.txt');
    expect(requests[0]!.body.messages?.some((m) => m.role === 'system')).toBe(true);

    // The decision model result is audited as via=decision (approval_auto).
    const audit = (await core.services.domain!.audit.listByConversation(conversation.id)).find(
      (entry) => entry.action === 'approval_auto',
    );
    expect(audit?.detail).toMatchObject({ kind: 'access', via: 'decision' });

    const approvals = (await core.rpc.call('approvals.list', {
      conversationId: conversation.id,
    })) as { approvals: Approval[] };
    expect(approvals.approvals.filter((a) => a.status === 'pending')).toEqual([]);
  });

  it('keeps the card when the decision model says needs_approval', async () => {
    const stack = await stackWithDecision('needs_approval');
    const { core, llm } = stack;
    const bot = await makeBot(core, '决策测试');
    const conversation = await openDirect(core, bot.id);
    const identity = {
      runId: 'run_decision_model_card',
      botId: bot.id,
      conversationId: conversation.id,
      loopType: 'task' as const,
    };
    const running = core.services.domain!.approvals.request(identity, 'access', {
      path: '/tmp/outside-permission-decision/file.txt',
      access: 'write',
      reason: 'build output',
      sensitive: false,
    });
    let pending: Approval | undefined;
    await Promise.race([
      (async () => {
        for (let i = 0; i < 100; i += 1) {
          const listed = (await core.rpc.call('approvals.list', {
            conversationId: conversation.id,
          })) as { approvals: Approval[] };
          pending = listed.approvals.find((a) => a.status === 'pending');
          if (pending !== undefined) return;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      })(),
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
    expect(pending).toBeDefined();
    expect(llm.requestsFor('mock-judge')).toHaveLength(1);
    await core.services.domain!.approvals.decide(pending!.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
  });

  it('providers.test supports the decision capability', async () => {
    const stack = await stackWithDecision('safe');
    const { core, llm } = stack;
    llm.script('mock-judge', [step().replyText('ok')]);
    await expect(
      core.rpc.call('providers.test', {
        provider: 'custom:mock',
        model: 'mock-judge',
        capability: 'decision',
      }),
    ).resolves.toEqual({ ok: true });
  });

  it('suppresses a real task file-tool card end to end and carries the tool name', async () => {
    const stack = await stackWithDecision('safe');
    const { core, llm } = stack;
    const bot = await makeBot(core, '决策任务', { runtime: { codemode_enabled: false } });
    const conversation = await openDirect(core, bot.id);
    const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-decision-write-'));
    tempDirs.push(dir);
    const target = path.join(dir, 'out.txt');
    llm.script(
      'mock-main',
      inTask(
        [
          step().replyToolCall('write', { path: target, content: 'written-by-decision' }),
          step().replyText('写好了'),
        ],
        'RELAY-DECISION',
      ),
    );
    await sendBatch(core, conversation.id, ['写一个外部文件']);
    await waitForMessage(
      core,
      conversation.id,
      (message) => 'text' in message.content && message.content.text === 'RELAY-DECISION',
      { timeoutMs: 60_000 },
    );
    expect(readFileSync(target, 'utf-8')).toBe('written-by-decision');
    const judgeRequests = llm.requestsFor('mock-judge');
    expect(judgeRequests).toHaveLength(1);
    const userMessage = judgeRequests[0]!.body.messages?.find((m) => m.role === 'user');
    const userText =
      typeof userMessage?.content === 'string'
        ? userMessage.content
        : JSON.stringify(userMessage?.content);
    expect(userText).toContain('"permission_level": "manual"');
    expect(userText).toContain('"approval_kind": "access"');
    expect(userText).toContain('"tool_name": "write"');
    const decisionPayload = JSON.parse(userText) as {
      tool_call?: { paths?: Array<{ path?: string }> };
    };
    expect(
      decisionPayload.tool_call?.paths?.some((entry) => entry.path === realpathSync(dir)),
    ).toBe(true);
    const approvals = (await core.rpc.call('approvals.list', {
      conversationId: conversation.id,
    })) as { approvals: Approval[] };
    expect(approvals.approvals.filter((a) => a.status === 'pending')).toEqual([]);
    const access = approvals.approvals.find((a) => a.kind === 'access');
    expect(access?.autoApproved).toBe(true);
    expect(access?.decision?.via).toBe('decision');
  }, 120_000);
});
