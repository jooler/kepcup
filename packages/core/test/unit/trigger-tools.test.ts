import { describe, expect, it, vi } from 'vitest';
import { parseWorkflowActionNote, type Trigger } from '@kepcup/shared';
import { buildTriggerTools, type TriggerToolFacade } from '../../src/tools/trigger-tools.js';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * D146 工具面：`trigger_create` 的参数面。
 *
 * 2026-12-01 决策删掉冷却字段（`cooldown_minutes` → `cooldownSec`）后，工具 schema、
 * 描述与转发给服务层的入参都不该再出现它——留着会让人以为它真的限制触发频率
 * （todo/bot-triggers.md §5 开放问题 5）。
 */

function baseTrigger(over: Partial<Trigger> = {}): Trigger {
  return {
    id: 'trg_1',
    botId: 'bot_1',
    conversationId: 'conv_1',
    kind: 'app_start',
    source: { kind: 'app_start' },
    title: '重启后自检',
    note: '检查更新是否生效',
    once: true,
    expiresAt: null,
    status: 'active',
    fireCount: 0,
    lastFiredAt: null,
    nextEligibleAt: null,
    failures: 0,
    lastError: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function build(overrides: Partial<TriggerToolFacade> = {}) {
  const create = vi.fn(async (input: { note: string; title?: string }) =>
    baseTrigger({ note: input.note, ...(input.title !== undefined ? { title: input.title } : {}) }),
  );
  const trigger: TriggerToolFacade = {
    create,
    listForBotInConversation: async () => [],
    cancelOwn: async () => ({ ok: true, message: 'ok' }),
    describe: () => '每次应用重启后触发一次',
    fireabilityWarnings: async () => [],
    ...overrides,
  };
  const identity: RunIdentity = { conversationId: 'conv_1', botId: 'bot_1' } as RunIdentity;
  const tools = buildTriggerTools({ identity, trigger });
  const triggerCreate = tools.find((tool) => tool.name === 'trigger_create');
  if (triggerCreate === undefined) throw new Error('trigger_create missing');
  return { create, triggerCreate };
}

describe('trigger_create 工具面', () => {
  it('参数里没有冷却（cooldown_minutes），描述也不再提冷却', () => {
    const { triggerCreate } = build();
    const properties = Object.keys(
      (triggerCreate.parameters as { properties: Record<string, unknown> }).properties,
    );
    expect(properties).toEqual([
      'kind',
      'note',
      'title',
      'once',
      'expires_at',
      'workflow_id',
      'workflow_inputs',
    ]);
    expect(properties).not.toContain('cooldown_minutes');
    expect(triggerCreate.description).not.toContain('冷却');
  });

  it('转发给服务层的入参不带冷却字段', async () => {
    const { create, triggerCreate } = build();
    await triggerCreate.execute({ kind: 'app_start', note: '检查更新', once: true }, {
      nested: false,
    } as never);
    expect(create).toHaveBeenCalledTimes(1);
    const input = create.mock.calls[0]![0] as Record<string, unknown>;
    expect(input).toMatchObject({
      botId: 'bot_1',
      conversationId: 'conv_1',
      kind: 'app_start',
      note: '检查更新',
      once: true,
    });
    expect(Object.keys(input)).not.toContain('cooldownSec');
  });

  it('workflow_id + workflow_inputs：note 写入动作标记、默认标题，并预检工作流', async () => {
    const validateWorkflowAction = vi.fn(async () => ({ ok: true as const, name: '周报汇总' }));
    const { create, triggerCreate } = build({ validateWorkflowAction });
    const result = await triggerCreate.execute(
      { kind: 'app_start', workflow_id: 'weekly-report', workflow_inputs: { week: 'W01' } },
      { nested: false } as never,
    );
    expect(result.ok).toBe(true);
    expect(validateWorkflowAction).toHaveBeenCalledWith({
      botId: 'bot_1',
      workflowId: 'weekly-report',
      inputs: { week: 'W01' },
    });
    const input = create.mock.calls[0]![0] as { note: string; title?: string };
    expect(input.title).toBe('运行工作流 周报汇总');
    const action = parseWorkflowActionNote(input.note);
    expect(action?.spec).toEqual({ workflowId: 'weekly-report', inputs: { week: 'W01' } });
    expect(action?.text).toContain('运行工作流「周报汇总」');
    expect(result.content).toContain('已创建触发器');
  });

  it('workflow_id 预检失败：不创建触发器并返回原因', async () => {
    const { create, triggerCreate } = build({
      validateWorkflowAction: async () => ({ ok: false, error: '找不到工作流' }),
    });
    const result = await triggerCreate.execute({ kind: 'app_start', workflow_id: 'missing' }, {
      nested: false,
    } as never);
    expect(result.ok).toBe(false);
    expect(result.content).toContain('找不到工作流');
    expect(create).not.toHaveBeenCalled();
  });
});
