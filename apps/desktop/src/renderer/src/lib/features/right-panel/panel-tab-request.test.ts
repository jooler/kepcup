import { describe, expect, it } from 'vitest';
import { resolvePanelTabRequest, type PanelTabRequestInput } from './panel-tab-request';

const base: PanelTabRequestInput = {
  requested: null,
  targetConversationId: null,
  conversationId: 'conv-a',
  conversationType: 'direct',
};

describe('右栏页签请求解析（panel-tab-request）', () => {
  it('没有请求时不消费', () => {
    expect(resolvePanelTabRequest(base)).toBeNull();
  });

  it("'tasks'：落到任务 tab、详情归位首页", () => {
    expect(resolvePanelTabRequest({ ...base, requested: 'tasks' })).toEqual({
      kind: 'apply',
      tab: 'tasks',
      detail: null,
    });
  });

  it('跨对话请求：目标对话还没切过来时先等待', () => {
    expect(
      resolvePanelTabRequest({
        ...base,
        requested: 'tasks',
        targetConversationId: 'conv-b',
        conversationId: 'conv-a',
      }),
    ).toEqual({ kind: 'wait' });
  });

  it('跨对话请求：切到目标对话后消费', () => {
    expect(
      resolvePanelTabRequest({
        ...base,
        requested: 'tasks',
        targetConversationId: 'conv-b',
        conversationId: 'conv-b',
      }),
    ).toEqual({ kind: 'apply', tab: 'tasks', detail: null });
  });

  it('右栏重挂载（conversationId 仍为 null）不提前消费', () => {
    expect(
      resolvePanelTabRequest({
        ...base,
        requested: 'tasks',
        targetConversationId: 'conv-b',
        conversationId: null,
      }),
    ).toEqual({ kind: 'wait' });
  });

  it("'notes'：私聊进便签、不动下钻；非私聊回退第一个可用 tab（任务）", () => {
    expect(resolvePanelTabRequest({ ...base, requested: 'notes' })).toEqual({
      kind: 'apply',
      tab: 'notes',
      detail: undefined,
    });
    expect(
      resolvePanelTabRequest({ ...base, requested: 'notes', conversationType: 'project' }),
    ).toEqual({ kind: 'apply', tab: 'tasks', detail: undefined });
  });

  it('设置卡深链 / 通讯录详情：详情子页下钻（memory / skills / wiki / access / schedules / triggers / watches），其余归位首页', () => {
    for (const requested of [
      'memory',
      'skills',
      'wiki',
      'access',
      'schedules',
      'triggers',
      'watches',
    ] as const) {
      expect(resolvePanelTabRequest({ ...base, requested })).toEqual({
        kind: 'apply',
        tab: 'detail',
        detail: requested,
      });
    }
    for (const requested of ['profile', 'widgets', 'unknown']) {
      expect(resolvePanelTabRequest({ ...base, requested })).toEqual({
        kind: 'apply',
        tab: 'detail',
        detail: null,
      });
    }
  });
});
