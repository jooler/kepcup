import { describe, expect, it } from 'vitest';
import {
  APP_RPC_METHODS,
  OKR_GOAL_TITLE_MAX_CHARS,
  OKR_KEY_RESULTS_MAX,
  OKR_KEY_RESULT_TITLE_MAX_CHARS,
  RPC_EVENT_NAMES,
  isId,
  newId,
  okrGoalSchema,
  okrGoalStatusSchema,
  okrKeyResultSchema,
  rpcEventSchemas,
  rpcMethodSchemas,
} from '../../src/index.js';

/** Bot OKR 契约：数据形状、RPC 方法、事件、常量与 id 前缀。 */

const keyResult = {
  id: 'okrk_01H0000000000000000000001',
  goalId: 'okr_01H0000000000000000000000',
  title: '完成调研',
  done: false,
  doneAt: null,
  createdAt: 1,
  updatedAt: 1,
};

const goal = {
  id: 'okr_01H0000000000000000000000',
  botId: 'bot_1',
  title: '上线新功能',
  status: 'active',
  completedAt: null,
  createdAt: 1,
  updatedAt: 1,
  keyResults: [keyResult],
};

describe('okr schemas', () => {
  it('parses goals and key results, including completed goals', () => {
    expect(okrGoalSchema.parse(goal)).toEqual(goal);
    expect(okrKeyResultSchema.parse(keyResult)).toEqual(keyResult);
    expect(
      okrGoalSchema.parse({
        ...goal,
        status: 'completed',
        completedAt: 9,
        keyResults: [{ ...keyResult, done: true, doneAt: 8 }],
      }),
    ).toMatchObject({ status: 'completed', completedAt: 9 });
    expect(okrGoalStatusSchema.options).toEqual(['active', 'completed']);
    expect(okrGoalSchema.safeParse({ ...goal, status: 'done' }).success).toBe(false);
  });

  it('uses its own okr_ / okrk_ id prefixes', () => {
    const goalId = newId('okr');
    expect(goalId.startsWith('okr_')).toBe(true);
    expect(isId('okr', goalId)).toBe(true);
    const krId = newId('okrk');
    expect(krId.startsWith('okrk_')).toBe(true);
    expect(isId('okrk', krId)).toBe(true);
    expect(isId('okr', krId)).toBe(false);
  });
});

describe('okr RPC contracts', () => {
  const methods = [
    'okr.list',
    'okr.create',
    'okr.update',
    'okr.delete',
    'okr.addKeyResult',
    'okr.updateKeyResult',
    'okr.deleteKeyResult',
  ] as const;

  it('registers the seven okr methods in both the schema map and APP_RPC_METHODS', () => {
    for (const name of methods) {
      expect(rpcMethodSchemas[name]).toBeDefined();
      expect(APP_RPC_METHODS).toContain(name);
    }
  });

  it('validates list scope and goal / key result title bounds', () => {
    const list = rpcMethodSchemas['okr.list'].input;
    expect(list.parse({ botId: 'bot_1' })).toEqual({ botId: 'bot_1' });
    expect(list.parse({ botId: 'bot_1', scope: 'done' })).toEqual({
      botId: 'bot_1',
      scope: 'done',
    });
    expect(list.safeParse({ botId: '' }).success).toBe(false);
    expect(list.safeParse({ botId: 'bot_1', scope: 'whatever' }).success).toBe(false);

    const create = rpcMethodSchemas['okr.create'].input;
    expect(create.parse({ botId: 'bot_1', title: '上线功能' })).toEqual({
      botId: 'bot_1',
      title: '上线功能',
    });
    expect(
      create.parse({ botId: 'bot_1', title: '上线功能', keyResults: ['KR 1', 'KR 2'] }),
    ).toEqual({ botId: 'bot_1', title: '上线功能', keyResults: ['KR 1', 'KR 2'] });
    expect(create.safeParse({ botId: 'bot_1', title: '   ' }).success).toBe(false);
    expect(
      create.safeParse({ botId: 'bot_1', title: 'x'.repeat(OKR_GOAL_TITLE_MAX_CHARS + 1) }).success,
    ).toBe(false);
    expect(
      create.safeParse({
        botId: 'bot_1',
        title: 'ok',
        keyResults: Array.from({ length: OKR_KEY_RESULTS_MAX + 1 }, () => 'KR'),
      }).success,
    ).toBe(false);
    expect(
      create.safeParse({
        botId: 'bot_1',
        title: 'ok',
        keyResults: ['x'.repeat(OKR_KEY_RESULT_TITLE_MAX_CHARS + 1)],
      }).success,
    ).toBe(false);

    const update = rpcMethodSchemas['okr.update'].input;
    expect(update.parse({ goalId: 'okr_1', title: '改标题' })).toEqual({
      goalId: 'okr_1',
      title: '改标题',
    });
    expect(update.safeParse({ goalId: 'okr_1' }).success).toBe(false);

    const updateKr = rpcMethodSchemas['okr.updateKeyResult'].input;
    expect(updateKr.parse({ keyResultId: 'okrk_1', done: true })).toEqual({
      keyResultId: 'okrk_1',
      done: true,
    });
    expect(updateKr.safeParse({ keyResultId: 'okrk_1', done: 'yes' }).success).toBe(false);
    expect(
      rpcMethodSchemas['okr.addKeyResult'].input.safeParse({ goalId: 'okr_1', title: '  ' })
        .success,
    ).toBe(false);
  });

  it('declares the okr.changed event', () => {
    expect(RPC_EVENT_NAMES).toContain('okr.changed');
    expect(rpcEventSchemas['okr.changed'].parse({ goalId: 'okr_1', botId: 'bot_1' })).toEqual({
      goalId: 'okr_1',
      botId: 'bot_1',
    });
    expect(rpcEventSchemas['okr.changed'].parse({})).toEqual({});
  });
});
