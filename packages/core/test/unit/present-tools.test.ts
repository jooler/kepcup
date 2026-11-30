import { describe, expect, it } from 'vitest';

import { PRESENT_CARDS_PER_RUN_MAX } from '@kepcup/shared';
import type { RunIdentity } from '../../src/agent/types.js';
import { buildPresentTools, type PresentToolFacade } from '../../src/tools/present-tools.js';

/** `present`（D87 P4 L1）：校验失败不发卡；每个 run 最多发 PRESENT_CARDS_PER_RUN_MAX 张（防循环刷屏）。 */

const identity: RunIdentity = {
  runId: 'run_1',
  botId: 'bot_a',
  conversationId: 'conv_1',
  loopType: 'turn',
};

describe('present tool', () => {
  it('a bad payload is not emitted; the per-run cap refuses further cards', async () => {
    const emitted: string[] = [];
    const facade: PresentToolFacade = {
      emit: ({ kind }) => {
        emitted.push(kind);
        return { ok: true, messageId: `msg_${emitted.length}` };
      },
    };
    const [tool] = buildPresentTools({ identity, present: facade });
    const bad = await tool!.execute({ kind: 'pie', data: { slices: [] } }, {} as never);
    expect(bad.ok).toBe(false);
    expect(emitted).toEqual([]);

    const good = { kind: 'kpi', data: { items: [{ label: '收入', value: 1 }] } };
    for (let i = 0; i < PRESENT_CARDS_PER_RUN_MAX; i += 1) {
      expect((await tool!.execute(good, {} as never)).ok).toBe(true);
    }
    const over = await tool!.execute(good, {} as never);
    expect(over).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(over.content).toContain(`最多发 ${PRESENT_CARDS_PER_RUN_MAX} 张`);
    expect(emitted).toHaveLength(PRESENT_CARDS_PER_RUN_MAX);
  });

  it('a JSON-string data is rejected with a field-level error, not emitted', async () => {
    const emitted: string[] = [];
    const facade: PresentToolFacade = {
      emit: ({ kind }) => {
        emitted.push(kind);
        return { ok: true, messageId: `msg_${emitted.length}` };
      },
    };
    const [tool] = buildPresentTools({ identity, present: facade });
    // 模型把 data 写成字符串字面量（曾两次让 report 卡发不出去）：zod 顶层类型不匹配，报哪一字段。
    const bad = await tool!.execute(
      { kind: 'pie', data: '{"slices":[{"label":"a","value":1}]}' },
      {} as never,
    );
    expect(bad.ok).toBe(false);
    expect(bad).toMatchObject({ errorCode: 'INVALID_INPUT' });
    if (!bad.ok) {
      expect(bad.content).toContain(
        'pie 的 data 不对：Invalid input: expected object, received string',
      );
    }
    expect(emitted).toEqual([]);
  });

  it('the data parameter is declared as an object so the model-facing schema carries type object', () => {
    const facade: PresentToolFacade = {
      emit: () => ({ ok: true, messageId: 'msg_1' }),
    };
    const [tool] = buildPresentTools({ identity, present: facade });
    // 9 个 kind 的 data 全是 z.object().strict()：声明必须写出真实语义。Type.Unknown 序列化后没有
    // type 字段（=「任意值」），模型可以合法发字符串，pi-schema 校验层也拦不住，只能透传到 zod 才拒。
    const params = tool!.parameters as { properties: { data: { type?: string } } };
    expect(params.properties.data.type).toBe('object');
  });
});
