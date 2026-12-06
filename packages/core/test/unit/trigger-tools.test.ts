import { describe, expect, it, vi } from 'vitest';
import type { Trigger } from '@kepcup/shared';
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

function build() {
  const create = vi.fn(async () => baseTrigger());
  const trigger: TriggerToolFacade = {
    create,
    listForBotInConversation: async () => [],
    cancelOwn: async () => ({ ok: true, message: 'ok' }),
    describe: () => '每次应用重启后触发一次',
    fireabilityWarnings: async () => [],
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
    expect(properties).toEqual(['kind', 'note', 'title', 'once', 'expires_at']);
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
});
