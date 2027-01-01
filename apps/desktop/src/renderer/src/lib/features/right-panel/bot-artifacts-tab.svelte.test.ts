import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * 右栏「产物」首页控制器（BotArtifactsTabController）的行为：分类计数（组件 / 工作流取
 * 列表长度，报告走 `present.listReports { limit: 1 }` 取 total）、团队来源只剩「组件」
 * 且不发工作流 / 报告请求、二级页切换与返回重算、团队态翻转复位首页、换 Bot 复位首页。
 */

const mocks = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; payload: unknown }>,
  responses: [] as unknown[],
}));

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    call: async (method: string, payload?: unknown) => {
      mocks.calls.push({ method, payload });
      const next = mocks.responses.shift();
      if (next === undefined) throw new Error(`unexpected ${method}`);
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? (next as () => unknown)() : next;
    },
  },
}));

vi.mock('$lib/rpc/connections.svelte', () => ({
  connections: { get: () => ({ call: async () => ({}) }) },
}));

vi.mock('$lib/i18n', () => ({ t: (key: string) => key }));

const { BotArtifactsTabController } = await import('./bot-artifacts-tab.svelte');

function countsPage(widgets: number, workflows: number, reportsTotal: number): unknown[] {
  return [
    { widgets: Array.from({ length: widgets }, (_, i) => ({ id: `w${i}` })) },
    { workflows: Array.from({ length: workflows }, (_, i) => ({ workflowId: `wf${i}` })) },
    { reports: [], total: reportsTotal, hasMore: false },
  ];
}

async function settle(): Promise<void> {
  flushSync();
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

const stops: Array<() => void> = [];

function mount(initial: { botId: string; teamMode?: boolean; source?: SourceId }) {
  const props = $state({
    botId: initial.botId,
    teamMode: initial.teamMode ?? false,
    source: initial.source ?? 'local',
  });
  const tab = new BotArtifactsTabController({
    botId: () => props.botId,
    source: () => props.source,
    teamMode: () => props.teamMode,
  });
  const stop = $effect.root(() => {
    $effect(() => tab.sync());
  });
  stops.push(stop);
  return { tab, props };
}

beforeEach(() => {
  mocks.calls.length = 0;
  mocks.responses.length = 0;
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe('BotArtifactsTabController', () => {
  it('首页计数：组件 / 工作流取列表长度，报告取 total（limit 1）', async () => {
    mocks.responses.push(...countsPage(2, 3, 7));
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    expect(mocks.calls).toEqual([
      { method: 'widgets.list', payload: { botId: 'bot_1' } },
      { method: 'workflows.list', payload: { botId: 'bot_1' } },
      { method: 'present.listReports', payload: { botId: 'bot_1', limit: 1 } },
    ]);
    expect(tab.counts).toEqual({ widgets: 2, workflows: 3, reports: 7 });
    expect(tab.visibleCategories.map((category) => category.id)).toEqual([
      'widgets',
      'workflows',
      'reports',
    ]);
    expect(tab.view).toEqual({ kind: 'home' });
  });

  it('单项计数失败记 null（行内不显示计数），不影响其它分类', async () => {
    mocks.responses.push({ widgets: [{ id: 'w1' }] }, new Error('boom'), {
      reports: [],
      total: 4,
      hasMore: false,
    });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    expect(tab.counts).toEqual({ widgets: 1, workflows: null, reports: 4 });
  });

  it('团队来源只剩「组件」，且不发工作流 / 报告请求', async () => {
    mocks.responses.push({ widgets: [{ id: 'w1' }] });
    const { tab } = mount({ botId: 'bot_1', teamMode: true });
    await settle();
    expect(tab.visibleCategories.map((category) => category.id)).toEqual(['widgets']);
    expect(mocks.calls.map((call) => call.method)).toEqual(['widgets.list']);
    expect(tab.counts).toEqual({ widgets: 1 });
  });

  it('进入二级页与返回首页（返回时重算计数）', async () => {
    mocks.responses.push(...countsPage(1, 1, 1));
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    tab.openCategory('reports');
    expect(tab.view).toEqual({ kind: 'reports' });
    tab.openCategory('workflows');
    expect(tab.view).toEqual({ kind: 'workflows' });

    mocks.responses.push(...countsPage(5, 6, 7));
    tab.backHome();
    expect(tab.view).toEqual({ kind: 'home' });
    await settle();
    expect(tab.counts).toEqual({ widgets: 5, workflows: 6, reports: 7 });
    expect(mocks.calls).toHaveLength(6);
  });

  it('团队态翻转：当前二级页不可用时复位首页并只统计可见分类', async () => {
    mocks.responses.push(...countsPage(1, 1, 1));
    const { tab, props } = mount({ botId: 'bot_1' });
    await settle();
    tab.openCategory('workflows');
    expect(tab.view).toEqual({ kind: 'workflows' });

    mocks.responses.push({ widgets: [{ id: 'w1' }] });
    props.teamMode = true;
    await settle();
    expect(tab.view).toEqual({ kind: 'home' });
    expect(mocks.calls[mocks.calls.length - 1]).toEqual({
      method: 'widgets.list',
      payload: { botId: 'bot_1' },
    });
    expect(tab.counts).toEqual({ widgets: 1 });
  });

  it('换 Bot 复位首页并重新统计', async () => {
    mocks.responses.push(...countsPage(1, 1, 1));
    const { tab, props } = mount({ botId: 'bot_1' });
    await settle();
    tab.openCategory('reports');

    mocks.responses.push(...countsPage(0, 0, 2));
    props.botId = 'bot_2';
    await settle();
    expect(tab.view).toEqual({ kind: 'home' });
    expect(mocks.calls.slice(-3)).toEqual([
      { method: 'widgets.list', payload: { botId: 'bot_2' } },
      { method: 'workflows.list', payload: { botId: 'bot_2' } },
      { method: 'present.listReports', payload: { botId: 'bot_2', limit: 1 } },
    ]);
    expect(tab.counts).toEqual({ widgets: 0, workflows: 0, reports: 2 });
  });
});
