import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowInputSummary, WorkflowsGetOutput, WorkflowsListItem } from '@kepcup/shared';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * 右栏「产物 → 工作流」控制器（BotWorkflowsTabController）的行为：列表 / 详情读取与失败
 * 重试、运行（无参数直跑 / 有参数弹表单并校验必填与数字 / 防重 / 运行中禁删 / 无会话落点 /
 * 失败保留表单）、删除二次确认后刷新列表（成功 / 失败）。
 */

const mocks = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; payload: unknown }>,
  responses: [] as unknown[],
  toast: { success: vi.fn(), error: vi.fn() },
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

vi.mock('svelte-sonner', () => ({ toast: mocks.toast }));

vi.mock('$lib/i18n', () => ({
  t: (key: string) => key,
  errorText: (_code: string | undefined, fallback: string) => fallback,
}));

const { BotWorkflowsTabController } = await import('./bot-workflows-tab.svelte');

function input(name: string, overrides: Partial<WorkflowInputSummary> = {}): WorkflowInputSummary {
  return { name, type: 'string', description: '', required: false, ...overrides };
}

function listItem(
  workflowId: string,
  overrides: Partial<WorkflowsListItem> = {},
): WorkflowsListItem {
  return {
    workflowId,
    name: `流程 ${workflowId}`,
    description: '',
    valid: true,
    inputs: [],
    stepCount: 2,
    updatedAt: 1000,
    ...overrides,
  };
}

function detailOf(item: WorkflowsListItem): WorkflowsGetOutput {
  return {
    workflowId: item.workflowId,
    name: item.name,
    description: item.description,
    valid: item.valid,
    ...(item.error !== undefined ? { error: item.error } : {}),
    content: '# workflow',
    inputs: item.inputs,
    steps: [{ id: 's1', name: '第一步', type: 'tool', summary: '读取' }],
    timeoutMs: 60000,
    scripts: [],
    updatedAt: item.updatedAt,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function settle(): Promise<void> {
  flushSync();
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

const stops: Array<() => void> = [];

function mount(initial: { botId: string; conversationId?: string; source?: SourceId }) {
  const props = $state({
    botId: initial.botId,
    conversationId: initial.conversationId,
    source: initial.source ?? 'local',
  });
  const tab = new BotWorkflowsTabController({
    botId: () => props.botId,
    conversationId: () => props.conversationId,
    source: () => props.source,
  });
  const stop = $effect.root(() => {
    $effect(() => tab.sync());
    $effect(() => tab.syncDetail());
  });
  stops.push(stop);
  return { tab, props };
}

beforeEach(() => {
  mocks.calls.length = 0;
  mocks.responses.length = 0;
  mocks.toast.success.mockClear();
  mocks.toast.error.mockClear();
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe('BotWorkflowsTabController', () => {
  it('挂载即拉列表；失败进错误态，重试可恢复', async () => {
    const wf = listItem('wf_a');
    mocks.responses.push(new Error('boom'), { workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();
    expect(mocks.calls[0]).toEqual({ method: 'workflows.list', payload: { botId: 'bot_1' } });
    expect(tab.loadError).toBe('workflowsTab.loadFailed');
    expect(tab.loaded).toBe(true);
    expect(tab.workflows).toEqual([]);

    await tab.loadList();
    expect(tab.loadError).toBeNull();
    expect(tab.workflows.map((entry) => entry.workflowId)).toEqual(['wf_a']);
  });

  it('进入详情拉 workflows.get，返回列表清空详情', async () => {
    const wf = listItem('wf_a', { inputs: [input('topic', { required: true })] });
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();

    mocks.responses.push(detailOf(wf));
    tab.openDetail('wf_a');
    await settle();
    expect(tab.detailId).toBe('wf_a');
    expect(mocks.calls[1]).toEqual({
      method: 'workflows.get',
      payload: { botId: 'bot_1', workflowId: 'wf_a' },
    });
    expect(tab.detail?.name).toBe('流程 wf_a');

    tab.backToList();
    await settle();
    expect(tab.detailId).toBeNull();
    expect(tab.detail).toBeNull();
  });

  it('详情加载失败进错误态，可重试', async () => {
    const wf = listItem('wf_a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    mocks.responses.push(new Error('boom'));
    tab.openDetail('wf_a');
    await settle();
    expect(tab.detailError).toBe('workflowsTab.actionFailed');
    expect(tab.detail).toBeNull();

    mocks.responses.push(detailOf(wf));
    await tab.loadDetail('wf_a');
    expect(tab.detailError).toBeNull();
    expect(tab.detail?.workflowId).toBe('wf_a');
  });

  it('无效定义不可运行', async () => {
    const wf = listItem('wf_a', { valid: false, error: '缺步骤' });
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();
    tab.requestRun(wf);
    await settle();
    expect(tab.runOpen).toBe(false);
    expect(mocks.calls).toHaveLength(1);
  });

  it('有参数时弹表单并预填默认值；必填缺失 / 数字非法阻断提交', async () => {
    const wf = listItem('wf_a', {
      inputs: [
        input('topic', { required: true }),
        input('count', { type: 'number', default: 3 }),
        input('dry', { type: 'boolean', default: true }),
      ],
    });
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();

    tab.requestRun(wf);
    expect(tab.runOpen).toBe(true);
    expect(tab.runTarget).toEqual({ workflowId: 'wf_a', name: '流程 wf_a', inputs: wf.inputs });
    expect(tab.runValues).toEqual({ topic: '', count: '3', dry: true });

    await tab.submitRun();
    expect(tab.runError).toBe('workflowsTab.runMissingRequired');
    expect(mocks.calls).toHaveLength(1);

    tab.setRunValue('topic', '周报');
    expect(tab.runError).toBeNull();
    tab.setRunValue('count', 'abc');
    await tab.submitRun();
    expect(tab.runError).toBe('workflowsTab.runInvalidNumber');
    expect(mocks.calls).toHaveLength(1);
    expect(tab.runOpen).toBe(true);
  });

  it('提交成功后带 inputs 调 workflows.run、toast 并刷新列表与详情', async () => {
    const wf = listItem('wf_a', {
      inputs: [input('topic', { required: true }), input('count', { type: 'number' })],
    });
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();
    mocks.responses.push(detailOf(wf));
    tab.openDetail('wf_a');
    await settle();

    tab.requestRun({ ...wf, valid: true });
    tab.setRunValue('topic', '周报');
    tab.setRunValue('count', '5');
    mocks.responses.push({ taskId: 't1', runId: 'r1' }, { workflows: [wf] }, detailOf(wf));
    await tab.submitRun();
    expect(mocks.calls[2]).toEqual({
      method: 'workflows.run',
      payload: {
        botId: 'bot_1',
        workflowId: 'wf_a',
        conversationId: 'conv_1',
        inputs: { topic: '周报', count: 5 },
      },
    });
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.started');
    expect(tab.runOpen).toBe(false);
    expect(tab.runTarget).toBeNull();
    expect(tab.running).toBe(false);
    expect(tab.runningWorkflowId).toBeNull();
    expect(mocks.calls[3]).toEqual({ method: 'workflows.list', payload: { botId: 'bot_1' } });
    expect(mocks.calls[4]).toEqual({
      method: 'workflows.get',
      payload: { botId: 'bot_1', workflowId: 'wf_a' },
    });
  });

  it('无参数的工作流直接运行（不弹表单，不带 inputs）', async () => {
    const wf = listItem('wf_a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();
    mocks.responses.push({ taskId: 't1', runId: 'r1' }, { workflows: [wf] });
    tab.requestRun(wf);
    expect(tab.runOpen).toBe(false);
    await settle();
    expect(mocks.calls[1]).toEqual({
      method: 'workflows.run',
      payload: { botId: 'bot_1', workflowId: 'wf_a', conversationId: 'conv_1' },
    });
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.started');
  });

  it('运行进行中：防重提交、禁用删除入口、running 置位', async () => {
    const wf = listItem('wf_a', { inputs: [input('topic', { required: true })] });
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();

    tab.requestRun(wf);
    tab.setRunValue('topic', '周报');
    const pending = deferred<unknown>();
    mocks.responses.push(() => pending.promise);
    const submitting = tab.submitRun();
    expect(tab.running).toBe(true);
    expect(tab.runningWorkflowId).toBe('wf_a');

    // 重复提交不发起第二次 workflows.run。
    await tab.submitRun();
    expect(mocks.calls.filter((call) => call.method === 'workflows.run')).toHaveLength(1);
    // 运行进行中不允许请求删除。
    tab.requestDelete(wf);
    expect(tab.deleteTarget).toBeNull();

    mocks.responses.push({ workflows: [wf] });
    pending.resolve({ taskId: 't1', runId: 'r1' });
    await submitting;
    expect(tab.running).toBe(false);
    expect(tab.runOpen).toBe(false);
    expect(mocks.calls.filter((call) => call.method === 'workflows.run')).toHaveLength(1);
  });

  it('没有会话落点时拒绝运行并 toast 提示', async () => {
    const wf = listItem('wf_a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await tab.startRun(wf, {});
    expect(mocks.toast.error).toHaveBeenCalledWith('workflowsTab.noConversation');
    expect(mocks.calls.filter((call) => call.method === 'workflows.run')).toHaveLength(0);
  });

  it('运行失败：toast + 表单内错误，保留对话框与输入', async () => {
    const wf = listItem('wf_a', { inputs: [input('topic', { required: true })] });
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();
    tab.requestRun(wf);
    tab.setRunValue('topic', '周报');
    mocks.responses.push(new Error('boom'));
    await tab.submitRun();
    expect(tab.runError).toBe('workflowsTab.actionFailed');
    expect(mocks.toast.error).toHaveBeenCalledWith('workflowsTab.actionFailed');
    expect(tab.runOpen).toBe(true);
    expect(tab.runValues['topic']).toBe('周报');
    expect(tab.running).toBe(false);
  });

  it('删除要二次确认：确认后调 workflows.delete、toast 并刷新列表', async () => {
    const wf = listItem('wf_a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();

    tab.requestDelete(wf);
    expect(tab.deleteTarget?.workflowId).toBe('wf_a');
    tab.cancelDelete();
    expect(tab.deleteTarget).toBeNull();
    expect(mocks.calls).toHaveLength(1);

    tab.requestDelete(wf);
    mocks.responses.push({ ok: true }, { workflows: [] });
    await tab.confirmDelete();
    expect(mocks.calls[1]).toEqual({
      method: 'workflows.delete',
      payload: { botId: 'bot_1', workflowId: 'wf_a' },
    });
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.deleted');
    expect(tab.deleteTarget).toBeNull();
    expect(tab.deleting).toBe(false);
    expect(tab.workflows).toEqual([]);
    expect(mocks.calls[2]).toEqual({ method: 'workflows.list', payload: { botId: 'bot_1' } });
  });

  it('删除失败（ok false / RPC 异常）不关确认框、不刷新列表', async () => {
    const wf = listItem('wf_a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    tab.requestDelete(wf);
    mocks.responses.push({ ok: false });
    await tab.confirmDelete();
    expect(mocks.toast.error).toHaveBeenCalledWith('workflowsTab.actionFailed');
    expect(tab.deleteTarget?.workflowId).toBe('wf_a');
    expect(mocks.calls).toHaveLength(2);

    mocks.responses.push(new Error('boom'));
    await tab.confirmDelete();
    expect(mocks.calls).toHaveLength(3);
    expect(tab.deleting).toBe(false);
    expect(tab.deleteTarget?.workflowId).toBe('wf_a');
  });

  it('换 Bot 重拉列表并复位详情 / 运行 / 删除状态', async () => {
    const wf = listItem('wf_a');
    mocks.responses.push({ workflows: [wf] });
    const { tab, props } = mount({ botId: 'bot_1' });
    await settle();
    mocks.responses.push(detailOf(wf));
    tab.openDetail('wf_a');
    await settle();
    tab.requestDelete(wf);
    tab.requestRun(wf);

    mocks.responses.push({ workflows: [] });
    props.botId = 'bot_2';
    await settle();
    expect(tab.detailId).toBeNull();
    expect(tab.detail).toBeNull();
    expect(tab.deleteTarget).toBeNull();
    expect(tab.runOpen).toBe(false);
    expect(tab.workflows).toEqual([]);
    expect(mocks.calls[mocks.calls.length - 1]).toEqual({
      method: 'workflows.list',
      payload: { botId: 'bot_2' },
    });
  });
});
