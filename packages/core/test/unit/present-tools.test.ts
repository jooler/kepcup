import { validateToolArguments } from '@earendil-works/pi-ai';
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
  it('description keeps report for genuinely long content, not a fixed 200-char trigger', () => {
    const facade: PresentToolFacade = {
      emit: async () => ({ ok: true, messageId: 'msg_1' }),
    };
    const [tool] = buildPresentTools({ identity, present: facade });
    expect(tool!.description).toContain('确实需要长文承载时才用 report 卡');
    expect(tool!.description).toContain('日常成功结果按结论规则压成一句');
    expect(tool!.description).not.toContain('超过约 200 字时优先发 report');
  });

  it('a bad payload is not emitted; the per-run cap refuses further cards', async () => {
    const emitted: string[] = [];
    const facade: PresentToolFacade = {
      emit: async ({ kind }) => {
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

  it('a JSON-string data is rejected at the schema layer by the same validator the host uses', () => {
    const facade: PresentToolFacade = {
      emit: async () => ({ ok: true, messageId: 'msg_1' }),
    };
    const [tool] = buildPresentTools({ identity, present: facade });
    // 生产链路：宿主用 pi-ai 的 validateToolArguments 在模型输出侧校验参数（pi-schema compile，
    // coerce:true）。data 声明带 type:'object' 时字符串在这一层就被拒；旧声明（Type.Unknown 序列化后
    // 没有 type 字段）会放行字符串，让它穿透到 execute 层——那是本用例防的回归。
    const call = (data: unknown) =>
      ({
        type: 'toolCall',
        id: 'call_1',
        name: 'present',
        arguments: { kind: 'report', data },
      }) as never;
    expect(() => validateToolArguments(tool as never, call('{"summary":"要点"}'))).toThrow(
      /data: expected object, got string/,
    );
    expect(() =>
      validateToolArguments(
        tool as never,
        call({ summary: '要点', sections: [{ heading: '一', body: '正文' }] }),
      ),
    ).not.toThrow();
  });

  it('a JSON-string data that reaches execute is still rejected by the zod guard, not emitted', async () => {
    const emitted: string[] = [];
    const facade: PresentToolFacade = {
      emit: async ({ kind }) => {
        emitted.push(kind);
        return { ok: true, messageId: `msg_${emitted.length}` };
      },
    };
    const [tool] = buildPresentTools({ identity, present: facade });
    // 模型把 data 写成字符串字面量（曾让 report 卡连发失败）。这里定位 execute 层的兜底：字符串若
    // 穿透到 execute（schema 层失守时），validatePresent 的 zod 顶层类型仍拒、不发卡。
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
      emit: async () => ({ ok: true, messageId: 'msg_1' }),
    };
    const [tool] = buildPresentTools({ identity, present: facade });
    // 9 个 kind 的 data 全是 z.object().strict()：声明必须写出真实语义。Type.Unknown 序列化后没有
    // type 字段（=「任意值」），模型可以合法发字符串，pi-schema 校验层也拦不住，只能透传到 zod 才拒。
    const params = tool!.parameters as { properties: { data: { type?: string } } };
    expect(params.properties.data.type).toBe('object');
  });
});
