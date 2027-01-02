import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkflowInputSummary,
  WorkflowRunHistoryItem,
  WorkflowVersion,
  WorkflowsGetOutput,
  WorkflowsListItem,
  WorkflowsRunsOutput,
  WorkflowsVersionsOutput,
} from '@kepcup/shared';
import type { SourceId } from '$lib/rpc/connections.svelte';
import type { WorkflowFileDialogs } from './workflow-transfer';

/**
 * 右栏「产物 → 工作流」控制器（BotWorkflowsTabController）的行为：列表 / 详情读取与失败
 * 重试、运行（无参数直跑 / 有参数弹表单并校验必填与数字 / 防重 / 运行中禁删 / 无会话落点 /
 * 失败保留表单）、删除二次确认后刷新列表（成功 / 失败）；P1：详情编辑保存（基础校验 /
 * 服务端失败 / 未修改不保存）、另存为新工作流、运行历史分页、版本预览与回滚确认。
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
  t: (key: string, params?: Record<string, string | number>) =>
    key === 'common.labelValue' ? `${params?.label}：${params?.value}` : key,
  errorText: (_code: string | undefined, fallback: string) => fallback,
}));

const { BotWorkflowsTabController, WORKFLOW_RUNS_PAGE_SIZE, WORKFLOW_VERSIONS_LIMIT } =
  await import('./bot-workflows-tab.svelte');

const VALID_CONTENT = `---
name: 流程 wf-a
steps:
  - id: s1
    type: tool
    tool: read
---
说明`;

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

function detailOf(
  item: WorkflowsListItem,
  overrides: Partial<WorkflowsGetOutput> = {},
): WorkflowsGetOutput {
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
    ...overrides,
  };
}

function runItem(
  runId: string,
  overrides: Partial<WorkflowRunHistoryItem> = {},
): WorkflowRunHistoryItem {
  return {
    runId,
    taskId: `task_${runId}`,
    status: 'completed',
    createdAt: 2000,
    startedAt: 2100,
    finishedAt: 2200,
    errorSummary: null,
    conversationId: 'conv_1',
    ...overrides,
  };
}

function runsPage(runs: WorkflowRunHistoryItem[], hasMore = false): WorkflowsRunsOutput {
  return { runs, hasMore };
}

function versionItem(commit: string, overrides: Partial<WorkflowVersion> = {}): WorkflowVersion {
  return { commit, message: `save wf-a`, createdAt: 1500, current: false, ...overrides };
}

const NO_RUNS: WorkflowsRunsOutput = { runs: [], hasMore: false };
const NO_VERSIONS: WorkflowsVersionsOutput = { versions: [] };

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

function mount(initial: {
  botId: string;
  conversationId?: string;
  source?: SourceId;
  dialogs?: WorkflowFileDialogs;
}) {
  const props = $state({
    botId: initial.botId,
    conversationId: initial.conversationId,
    source: initial.source ?? 'local',
  });
  const tab = new BotWorkflowsTabController({
    botId: () => props.botId,
    conversationId: () => props.conversationId,
    source: () => props.source,
    ...(initial.dialogs !== undefined ? { dialogs: initial.dialogs } : {}),
  });
  const stop = $effect.root(() => {
    $effect(() => tab.sync());
    $effect(() => tab.syncDetail());
  });
  stops.push(stop);
  return { tab, props };
}

function callsOf(method: string) {
  return mocks.calls.filter((call) => call.method === method);
}

/** 在已挂载且列表已加载后进入详情（同时喂详情 / 运行历史 / 版本历史三条响应的排队）。 */
async function openDetail(
  tab: InstanceType<typeof BotWorkflowsTabController>,
  wf: WorkflowsListItem,
  opts: {
    detail?: Partial<WorkflowsGetOutput>;
    runs?: WorkflowsRunsOutput;
    versions?: WorkflowsVersionsOutput;
  } = {},
): Promise<void> {
  mocks.responses.push(
    detailOf(wf, opts.detail),
    opts.runs ?? NO_RUNS,
    opts.versions ?? NO_VERSIONS,
  );
  tab.openDetail(wf.workflowId);
  await settle();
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
    const wf = listItem('wf-a');
    mocks.responses.push(new Error('boom'), { workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();
    expect(mocks.calls[0]).toEqual({ method: 'workflows.list', payload: { botId: 'bot_1' } });
    expect(tab.loadError).toBe('workflowsTab.loadFailed');
    expect(tab.loaded).toBe(true);
    expect(tab.workflows).toEqual([]);

    await tab.loadList();
    expect(tab.loadError).toBeNull();
    expect(tab.workflows.map((entry) => entry.workflowId)).toEqual(['wf-a']);
  });

  it('进入详情拉详情 / 运行历史 / 版本历史，返回列表清空', async () => {
    const wf = listItem('wf-a', { inputs: [input('topic', { required: true })] });
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();

    await openDetail(tab, wf);
    expect(tab.detailId).toBe('wf-a');
    expect(callsOf('workflows.get')[0]).toEqual({
      method: 'workflows.get',
      payload: { botId: 'bot_1', workflowId: 'wf-a' },
    });
    expect(callsOf('workflows.runs')[0]).toEqual({
      method: 'workflows.runs',
      payload: { botId: 'bot_1', workflowId: 'wf-a', limit: WORKFLOW_RUNS_PAGE_SIZE },
    });
    expect(callsOf('workflows.versions')[0]).toEqual({
      method: 'workflows.versions',
      payload: { botId: 'bot_1', workflowId: 'wf-a', limit: WORKFLOW_VERSIONS_LIMIT },
    });
    expect(tab.detail?.name).toBe('流程 wf-a');
    expect(tab.runsLoaded).toBe(true);
    expect(tab.versionsLoaded).toBe(true);

    tab.backToList();
    await settle();
    expect(tab.detailId).toBeNull();
    expect(tab.detail).toBeNull();
    expect(tab.runs).toEqual([]);
    expect(tab.versions).toEqual([]);
  });

  it('详情加载失败进错误态，可重试', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    mocks.responses.push(new Error('boom'), NO_RUNS, NO_VERSIONS);
    tab.openDetail('wf-a');
    await settle();
    expect(tab.detailError).toBe('workflowsTab.actionFailed');
    expect(tab.detail).toBeNull();

    mocks.responses.push(detailOf(wf));
    await tab.loadDetail('wf-a');
    expect(tab.detailError).toBeNull();
    expect(tab.detail?.workflowId).toBe('wf-a');
  });

  it('无效定义不可运行', async () => {
    const wf = listItem('wf-a', { valid: false, error: '缺步骤' });
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();
    tab.requestRun(wf);
    await settle();
    expect(tab.runOpen).toBe(false);
    expect(mocks.calls).toHaveLength(1);
  });

  it('有参数时弹表单并预填默认值；必填缺失 / 数字非法阻断提交', async () => {
    const wf = listItem('wf-a', {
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
    expect(tab.runTarget).toEqual({ workflowId: 'wf-a', name: '流程 wf-a', inputs: wf.inputs });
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
    const wf = listItem('wf-a', {
      inputs: [input('topic', { required: true }), input('count', { type: 'number' })],
    });
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();
    await openDetail(tab, wf);

    tab.requestRun({ ...wf, valid: true });
    tab.setRunValue('topic', '周报');
    tab.setRunValue('count', '5');
    mocks.responses.push({ taskId: 't1', runId: 'r1' }, { workflows: [wf] }, detailOf(wf), NO_RUNS);
    await tab.submitRun();
    expect(callsOf('workflows.run')[0]).toEqual({
      method: 'workflows.run',
      payload: {
        botId: 'bot_1',
        workflowId: 'wf-a',
        conversationId: 'conv_1',
        inputs: { topic: '周报', count: 5 },
      },
    });
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.started');
    expect(tab.runOpen).toBe(false);
    expect(tab.runTarget).toBeNull();
    expect(tab.running).toBe(false);
    expect(tab.runningWorkflowId).toBeNull();
    expect(callsOf('workflows.list')).toHaveLength(2);
    expect(callsOf('workflows.get')).toHaveLength(2);
    expect(callsOf('workflows.runs')).toHaveLength(2);
  });

  it('无参数的工作流直接运行（不弹表单，不带 inputs）', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();
    mocks.responses.push({ taskId: 't1', runId: 'r1' }, { workflows: [wf] });
    tab.requestRun(wf);
    expect(tab.runOpen).toBe(false);
    await settle();
    expect(callsOf('workflows.run')[0]).toEqual({
      method: 'workflows.run',
      payload: { botId: 'bot_1', workflowId: 'wf-a', conversationId: 'conv_1' },
    });
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.started');
  });

  it('运行进行中：防重提交、禁用删除入口、running 置位', async () => {
    const wf = listItem('wf-a', { inputs: [input('topic', { required: true })] });
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();

    tab.requestRun(wf);
    tab.setRunValue('topic', '周报');
    const pending = deferred<unknown>();
    mocks.responses.push(() => pending.promise);
    const submitting = tab.submitRun();
    expect(tab.running).toBe(true);
    expect(tab.runningWorkflowId).toBe('wf-a');

    // 重复提交不发起第二次 workflows.run。
    await tab.submitRun();
    expect(callsOf('workflows.run')).toHaveLength(1);
    // 运行进行中不允许请求删除。
    tab.requestDelete(wf);
    expect(tab.deleteTarget).toBeNull();

    mocks.responses.push({ workflows: [wf] });
    pending.resolve({ taskId: 't1', runId: 'r1' });
    await submitting;
    expect(tab.running).toBe(false);
    expect(tab.runOpen).toBe(false);
    expect(callsOf('workflows.run')).toHaveLength(1);
  });

  it('没有会话落点时拒绝运行并 toast 提示', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await tab.startRun(wf, {});
    expect(mocks.toast.error).toHaveBeenCalledWith('workflowsTab.noConversation');
    expect(callsOf('workflows.run')).toHaveLength(0);
  });

  it('运行失败：toast + 表单内错误，保留对话框与输入', async () => {
    const wf = listItem('wf-a', { inputs: [input('topic', { required: true })] });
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
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();

    tab.requestDelete(wf);
    expect(tab.deleteTarget?.workflowId).toBe('wf-a');
    tab.cancelDelete();
    expect(tab.deleteTarget).toBeNull();
    expect(mocks.calls).toHaveLength(1);

    tab.requestDelete(wf);
    mocks.responses.push({ ok: true }, { workflows: [] });
    await tab.confirmDelete();
    expect(mocks.calls[1]).toEqual({
      method: 'workflows.delete',
      payload: { botId: 'bot_1', workflowId: 'wf-a' },
    });
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.deleted');
    expect(tab.deleteTarget).toBeNull();
    expect(tab.deleting).toBe(false);
    expect(tab.workflows).toEqual([]);
    expect(mocks.calls[2]).toEqual({ method: 'workflows.list', payload: { botId: 'bot_1' } });
  });

  it('删除失败（ok false / RPC 异常）不关确认框、不刷新列表', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    tab.requestDelete(wf);
    mocks.responses.push({ ok: false });
    await tab.confirmDelete();
    expect(mocks.toast.error).toHaveBeenCalledWith('workflowsTab.actionFailed');
    expect(tab.deleteTarget?.workflowId).toBe('wf-a');
    expect(mocks.calls).toHaveLength(2);

    mocks.responses.push(new Error('boom'));
    await tab.confirmDelete();
    expect(mocks.calls).toHaveLength(3);
    expect(tab.deleting).toBe(false);
    expect(tab.deleteTarget?.workflowId).toBe('wf-a');
  });

  it('换 Bot 重拉列表并复位详情 / 运行 / 删除 / 历史状态', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab, props } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, {
      runs: runsPage([runItem('r1')]),
      versions: { versions: [versionItem('abc1234', { current: true })] },
    });
    tab.requestDelete(wf);
    tab.requestRun(wf);
    expect(tab.runs).toHaveLength(1);
    expect(tab.versions).toHaveLength(1);

    mocks.responses.push({ workflows: [] });
    props.botId = 'bot_2';
    await settle();
    expect(tab.detailId).toBeNull();
    expect(tab.detail).toBeNull();
    expect(tab.deleteTarget).toBeNull();
    expect(tab.runOpen).toBe(false);
    expect(tab.runs).toEqual([]);
    expect(tab.versions).toEqual([]);
    expect(tab.workflows).toEqual([]);
    expect(mocks.calls[mocks.calls.length - 1]).toEqual({
      method: 'workflows.list',
      payload: { botId: 'bot_2' },
    });
  });
});

describe('BotWorkflowsTabController P1：编辑与另存为', () => {
  it('编辑保存成功：基础校验通过 → workflows.save → 刷新详情 / 列表 / 版本并退出编辑', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });

    tab.startEdit();
    expect(tab.editing).toBe(true);
    expect(tab.draft).toBe(VALID_CONTENT);
    expect(tab.dirty).toBe(false);

    const next = `${VALID_CONTENT}\n补充说明`;
    tab.setDraft(next);
    expect(tab.dirty).toBe(true);

    mocks.responses.push(
      // 保存前重拉服务端内容（与编辑基线一致才继续）。
      detailOf(wf, { content: VALID_CONTENT }),
      { ok: true, workflowId: 'wf-a', valid: true },
      detailOf(wf, { content: next }),
      { workflows: [wf] },
      { versions: [versionItem('abc1234', { current: true })] },
    );
    const ok = await tab.saveEdit();
    expect(ok).toBe(true);
    expect(callsOf('workflows.save').at(-1)).toEqual({
      method: 'workflows.save',
      payload: { botId: 'bot_1', workflowId: 'wf-a', content: next },
    });
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.saved');
    expect(tab.editing).toBe(false);
    expect(tab.editError).toBeNull();
    expect(tab.saving).toBe(false);
    expect(tab.detail?.content).toBe(next);
    expect(callsOf('workflows.get')).toHaveLength(3);
    expect(callsOf('workflows.list')).toHaveLength(2);
    expect(callsOf('workflows.versions')).toHaveLength(2);
  });

  it('基础校验失败：不调 RPC，提示待翻译的文案键', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });

    tab.startEdit();
    tab.setDraft('不是 frontmatter');
    const ok = await tab.saveEdit();
    expect(ok).toBe(false);
    expect(tab.editError).toBe('workflowsTab.draftBadFrontmatter');
    expect(callsOf('workflows.save')).toHaveLength(0);
    expect(tab.editing).toBe(true);
    expect(tab.draft).toBe('不是 frontmatter');
    expect(tab.saving).toBe(false);
  });

  it('服务端校验失败（ok:false）：显示服务端原因并保留编辑态', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });

    tab.startEdit();
    tab.setDraft(`${VALID_CONTENT}\n改`);
    mocks.responses.push(detailOf(wf, { content: VALID_CONTENT }), {
      ok: false,
      workflowId: 'wf-a',
      valid: false,
      error: 'steps 必填',
    });
    const ok = await tab.saveEdit();
    expect(ok).toBe(false);
    expect(tab.editError).toBe('steps 必填');
    expect(mocks.toast.error).toHaveBeenCalledWith('steps 必填');
    expect(tab.editing).toBe(true);
    expect(tab.draft).toBe(`${VALID_CONTENT}\n改`);
    expect(tab.saving).toBe(false);
  });

  it('保存 RPC 异常：落到 saveFailed 文案并保留编辑态', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });

    tab.startEdit();
    tab.setDraft(`${VALID_CONTENT}\n改`);
    mocks.responses.push(detailOf(wf, { content: VALID_CONTENT }), new Error('boom'));
    const ok = await tab.saveEdit();
    expect(ok).toBe(false);
    expect(tab.editError).toBe('workflowsTab.saveFailed');
    expect(mocks.toast.error).toHaveBeenCalledWith('workflowsTab.saveFailed');
    expect(tab.editing).toBe(true);
    expect(tab.saving).toBe(false);
  });

  it('未修改时不触发保存；取消编辑清空草稿与错误', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });

    tab.startEdit();
    expect(await tab.saveEdit()).toBe(false);
    expect(callsOf('workflows.save')).toHaveLength(0);

    tab.setDraft('bad');
    await tab.saveEdit();
    expect(tab.editError).toBe('workflowsTab.draftBadFrontmatter');
    tab.cancelEdit();
    expect(tab.editing).toBe(false);
    expect(tab.draft).toBe('');
    expect(tab.editError).toBeNull();
  });

  it('另存为：非法 id / 重复 id 阻断；成功后调 workflows.duplicate 并切到新工作流', async () => {
    const wf = listItem('wf-a');
    const withId = `---\nid: wf-a\nname: 流程 wf-a\nsteps:\n  - id: s1\n    type: tool\n    tool: read\n---\n`;
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: withId } });

    tab.openSaveAs();
    expect(tab.saveAsOpen).toBe(true);

    tab.setSaveAsId('Bad_Id');
    expect(await tab.confirmSaveAs()).toBe(false);
    expect(tab.saveAsError).toBe('workflowsTab.saveAsInvalidId');

    tab.setSaveAsId('wf-a');
    expect(await tab.confirmSaveAs()).toBe(false);
    expect(tab.saveAsError).toBe('workflowsTab.saveAsDuplicate');

    const wfNew = listItem('wf-new');
    const rewritten = withId.replace('id: wf-a', 'id: wf-new');
    tab.setSaveAsId('wf-new');
    mocks.responses.push(
      // 另存前重拉列表查重。
      { workflows: [wf] },
      { workflowId: 'wf-new', name: '流程 wf-new', scripts: [] },
      { workflows: [wf, wfNew] },
      detailOf(wfNew, { content: rewritten }),
      NO_RUNS,
      NO_VERSIONS,
    );
    expect(await tab.confirmSaveAs()).toBe(true);
    // 未编辑：不带 content，服务端直接读源 workflow.md 并改写 id。
    expect(callsOf('workflows.duplicate').at(-1)).toEqual({
      method: 'workflows.duplicate',
      payload: { botId: 'bot_1', workflowId: 'wf-a', newWorkflowId: 'wf-new' },
    });
    expect(callsOf('workflows.save')).toHaveLength(0);
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.saveAsDone');
    expect(tab.saveAsOpen).toBe(false);
    expect(tab.saving).toBe(false);
    await settle();
    expect(tab.detailId).toBe('wf-new');
    expect(tab.detail?.workflowId).toBe('wf-new');
    expect(callsOf('workflows.list')).toHaveLength(3);
  });

  it('编辑中另存：草稿作为 content 传给 workflows.duplicate（id 由服务端改写）；草稿不合法不调 RPC', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });

    tab.startEdit();
    tab.setDraft('bad');
    tab.openSaveAs();
    tab.setSaveAsId('wf-new');
    expect(await tab.confirmSaveAs()).toBe(false);
    expect(tab.saveAsError).toBe('workflowsTab.draftBadFrontmatter');
    expect(callsOf('workflows.duplicate')).toHaveLength(0);

    const draft = `${VALID_CONTENT}\n改`;
    tab.setDraft(draft);
    const wfNew = listItem('wf-new');
    mocks.responses.push(
      { workflows: [wf] },
      { workflowId: 'wf-new', name: '流程 wf-new', scripts: ['scripts/run.mjs'] },
      { workflows: [wf, wfNew] },
      detailOf(wfNew, { content: draft, scripts: ['scripts/run.mjs'] }),
      NO_RUNS,
      NO_VERSIONS,
    );
    expect(await tab.confirmSaveAs()).toBe(true);
    expect(callsOf('workflows.duplicate').at(-1)).toEqual({
      method: 'workflows.duplicate',
      payload: {
        botId: 'bot_1',
        workflowId: 'wf-a',
        newWorkflowId: 'wf-new',
        content: draft,
      },
    });
    expect(tab.editing).toBe(false);
    expect(tab.draft).toBe('');
    expect(tab.saveAsOpen).toBe(false);
  });

  it('另存为失败保留对话框：后端原因不吞掉；服务端复查撞名转「已存在」文案', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });

    tab.openSaveAs();
    tab.setSaveAsId('wf-new');
    mocks.responses.push(
      { workflows: [wf] },
      Object.assign(new Error('每个 Bot 最多 50 个工作流，已达上限'), {
        code: 'INVALID_INPUT',
      }),
    );
    expect(await tab.confirmSaveAs()).toBe(false);
    expect(tab.saveAsOpen).toBe(true);
    expect(tab.saveAsError).toBe('workflowsTab.saveFailed：每个 Bot 最多 50 个工作流，已达上限');
    expect(mocks.toast.error).toHaveBeenCalledWith(
      'workflowsTab.saveFailed：每个 Bot 最多 50 个工作流，已达上限',
    );

    mocks.responses.push({ workflows: [wf] }, new Error('boom'));
    expect(await tab.confirmSaveAs()).toBe(false);
    expect(tab.saveAsError).toBe('workflowsTab.saveFailed：boom');
    expect(tab.saveAsOpen).toBe(true);
    expect(tab.saving).toBe(false);

    // 另一窗口刚建了同名 → 服务端返回结构化冲突标记。
    mocks.responses.push(
      { workflows: [wf] },
      Object.assign(new Error('目标 Bot 已有工作流 `wf-new`'), {
        code: 'INVALID_INPUT',
        details: { reason: 'workflow_exists', workflowId: 'wf-new' },
      }),
    );
    expect(await tab.confirmSaveAs()).toBe(false);
    expect(tab.saveAsError).toBe('workflowsTab.saveAsDuplicate');
    expect(tab.saveAsOpen).toBe(true);
  });
});

describe('BotWorkflowsTabController P1：运行历史', () => {
  it('加载更多按最后一条 (createdAt, runId) 作为 before 游标追加，没有更多时不再请求', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    const first = runsPage(
      [
        runItem('r2', { createdAt: 3000, status: 'failed', errorSummary: '脚本报错' }),
        runItem('r1', { createdAt: 2000, conversationId: null }),
      ],
      true,
    );
    await openDetail(tab, wf, { runs: first });
    expect(tab.runs.map((run) => run.runId)).toEqual(['r2', 'r1']);
    expect(tab.runsHasMore).toBe(true);

    mocks.responses.push(runsPage([runItem('r0', { createdAt: 1000 })], false));
    await tab.loadMoreRuns();
    expect(callsOf('workflows.runs').at(-1)).toEqual({
      method: 'workflows.runs',
      payload: {
        botId: 'bot_1',
        workflowId: 'wf-a',
        limit: WORKFLOW_RUNS_PAGE_SIZE,
        before: { createdAt: 2000, runId: 'r1' },
      },
    });
    expect(tab.runs.map((run) => run.runId)).toEqual(['r2', 'r1', 'r0']);
    expect(tab.runsHasMore).toBe(false);
    expect(tab.runsLoading).toBe(false);

    await tab.loadMoreRuns();
    expect(callsOf('workflows.runs')).toHaveLength(2);
  });

  it('运行历史加载失败进入错误态，可重试恢复', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    mocks.responses.push(detailOf(wf), new Error('boom'), NO_VERSIONS);
    tab.openDetail('wf-a');
    await settle();
    expect(tab.runsError).toBe('workflowsTab.actionFailed');
    expect(tab.runs).toEqual([]);
    expect(tab.runsLoaded).toBe(false);

    mocks.responses.push(runsPage([runItem('r1')], false));
    await tab.loadRuns(true);
    expect(tab.runsError).toBeNull();
    expect(tab.runsLoaded).toBe(true);
    expect(tab.runs.map((run) => run.runId)).toEqual(['r1']);
  });
});

describe('BotWorkflowsTabController P1：版本历史与回滚', () => {
  it('点击版本调用 workflows.versionGet 预览内容，再点同一版本收起', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, {
      versions: {
        versions: [
          versionItem('aaaaaaa1111', { current: true }),
          versionItem('bbbbbbb2222', { createdAt: 1200 }),
        ],
      },
    });
    expect(tab.versions.map((version) => version.commit)).toEqual(['aaaaaaa1111', 'bbbbbbb2222']);

    mocks.responses.push({
      workflowId: 'wf-a',
      commit: 'bbbbbbb2222',
      content: '旧版本内容',
      createdAt: 1200,
    });
    await tab.previewVersion('bbbbbbb2222');
    expect(callsOf('workflows.versionGet').at(-1)).toEqual({
      method: 'workflows.versionGet',
      payload: { botId: 'bot_1', workflowId: 'wf-a', commit: 'bbbbbbb2222' },
    });
    expect(tab.previewCommit).toBe('bbbbbbb2222');
    expect(tab.previewContent).toBe('旧版本内容');
    expect(tab.previewLoading).toBe(false);

    await tab.previewVersion('bbbbbbb2222');
    expect(tab.previewCommit).toBeNull();
    expect(tab.previewContent).toBeNull();
    expect(callsOf('workflows.versionGet')).toHaveLength(1);
  });

  it('版本预览失败显示错误，不残留 loading', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, {
      versions: { versions: [versionItem('aaaaaaa1111', { current: true })] },
    });

    mocks.responses.push(new Error('boom'));
    await tab.previewVersion('aaaaaaa1111');
    expect(tab.previewError).toBe('workflowsTab.actionFailed');
    expect(tab.previewContent).toBeNull();
    expect(tab.previewLoading).toBe(false);
    expect(tab.previewCommit).toBe('aaaaaaa1111');
  });

  it('版本列表加载失败进入错误态，可重试', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    mocks.responses.push(detailOf(wf), NO_RUNS, new Error('boom'));
    tab.openDetail('wf-a');
    await settle();
    expect(tab.versionsError).toBe('workflowsTab.actionFailed');
    expect(tab.versions).toEqual([]);
    expect(tab.versionsLoaded).toBe(false);

    mocks.responses.push({ versions: [versionItem('aaaaaaa1111', { current: true })] });
    await tab.loadVersions();
    expect(tab.versionsError).toBeNull();
    expect(tab.versionsLoaded).toBe(true);
    expect(tab.versions).toHaveLength(1);
  });

  it('回滚必须二次确认：确认后调 workflows.restoreVersion 并刷新详情 / 列表 / 版本', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    const old = versionItem('bbbbbbb2222', { createdAt: 1200 });
    const current = versionItem('aaaaaaa1111', { current: true });
    await openDetail(tab, wf, {
      detail: { content: VALID_CONTENT },
      versions: { versions: [current, old] },
    });

    tab.requestRestore(old);
    expect(tab.restoreTarget?.commit).toBe('bbbbbbb2222');
    tab.cancelRestore();
    expect(tab.restoreTarget).toBeNull();
    expect(callsOf('workflows.restoreVersion')).toHaveLength(0);

    tab.startEdit();
    tab.setDraft(`${VALID_CONTENT}\n草稿`);
    mocks.responses.push({
      workflowId: 'wf-a',
      commit: 'bbbbbbb2222',
      content: '旧版本内容',
      createdAt: 1200,
    });
    await tab.previewVersion('bbbbbbb2222');
    expect(tab.previewContent).toBe('旧版本内容');

    tab.requestRestore(old);
    mocks.responses.push(
      { ok: true, commit: 'ccccccc3333', workflowId: 'wf-a' },
      detailOf(wf, { content: VALID_CONTENT }),
      { workflows: [wf] },
      { versions: [versionItem('ccccccc3333', { current: true }), current, old] },
    );
    await tab.confirmRestore();
    expect(callsOf('workflows.restoreVersion')[0]).toEqual({
      method: 'workflows.restoreVersion',
      payload: { botId: 'bot_1', workflowId: 'wf-a', commit: 'bbbbbbb2222' },
    });
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.versionRestored');
    expect(tab.restoreTarget).toBeNull();
    expect(tab.restoring).toBe(false);
    expect(tab.editing).toBe(false);
    expect(tab.draft).toBe('');
    expect(tab.previewCommit).toBeNull();
    expect(callsOf('workflows.get')).toHaveLength(2);
    expect(callsOf('workflows.list')).toHaveLength(2);
    expect(callsOf('workflows.versions')).toHaveLength(2);
    expect(tab.versions[0]?.commit).toBe('ccccccc3333');
  });

  it('回滚失败（RPC 异常 / ok:false）toast 报错、保留确认框', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    const old = versionItem('bbbbbbb2222', { createdAt: 1200 });
    await openDetail(tab, wf, { versions: { versions: [old] } });

    tab.requestRestore(old);
    mocks.responses.push(new Error('boom'));
    await tab.confirmRestore();
    expect(mocks.toast.error).toHaveBeenCalledWith('workflowsTab.actionFailed');
    expect(tab.restoreTarget?.commit).toBe('bbbbbbb2222');
    expect(tab.restoring).toBe(false);

    mocks.responses.push({ ok: false, commit: '', workflowId: 'wf-a' });
    await tab.confirmRestore();
    expect(tab.restoreTarget?.commit).toBe('bbbbbbb2222');
    expect(tab.restoring).toBe(false);
    expect(callsOf('workflows.restoreVersion')).toHaveLength(2);
  });

  it('保存 / 运行进行中不可发起回滚；回滚进行中忽略重复确认', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_1' });
    await settle();
    const old = versionItem('bbbbbbb2222', { createdAt: 1200 });
    await openDetail(tab, wf, {
      detail: { content: VALID_CONTENT },
      versions: { versions: [old] },
    });

    tab.startEdit();
    tab.setDraft(`${VALID_CONTENT}\n改`);
    mocks.responses.push(new Error('pending'));
    const saving = tab.saveEdit();
    expect(tab.saving).toBe(true);
    tab.requestRestore(old);
    expect(tab.restoreTarget).toBeNull();
    await saving;

    tab.requestRestore(old);
    const pending = deferred<unknown>();
    mocks.responses.push(() => pending.promise);
    const restoring = tab.confirmRestore();
    expect(tab.restoring).toBe(true);
    await tab.confirmRestore();
    expect(callsOf('workflows.restoreVersion')).toHaveLength(1);
    tab.cancelRestore();
    expect(tab.restoreTarget?.commit).toBe('bbbbbbb2222');
    pending.resolve({ ok: false, commit: '', workflowId: 'wf-a' });
    await restoring;
    expect(tab.restoring).toBe(false);
  });
});

describe('BotWorkflowsTabController P1 审查遗留守卫', () => {
  it('未保存草稿：返回列表先弹确认，确认才离开；取消保留草稿', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });

    tab.startEdit();
    tab.setDraft(`${VALID_CONTENT}\n草稿`);
    tab.requestBack();
    expect(tab.pendingDiscard).toBe('back');
    expect(tab.detailId).toBe('wf-a');
    expect(tab.editing).toBe(true);

    tab.cancelDiscard();
    expect(tab.pendingDiscard).toBeNull();
    expect(tab.detailId).toBe('wf-a');
    expect(tab.draft).toBe(`${VALID_CONTENT}\n草稿`);

    tab.requestBack();
    tab.confirmDiscard();
    await settle();
    expect(tab.pendingDiscard).toBeNull();
    expect(tab.detailId).toBeNull();
    expect(tab.editing).toBe(false);
    expect(tab.draft).toBe('');
  });

  it('没有改动时返回列表不弹确认', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });

    tab.startEdit();
    tab.requestBack();
    await settle();
    expect(tab.pendingDiscard).toBeNull();
    expect(tab.detailId).toBeNull();
  });

  it('未保存草稿时切 Bot：先拦下；取消后仍写回原 Bot，保存完成才切到新 Bot', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab, props } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });

    tab.startEdit();
    const draft = `${VALID_CONTENT}\n草稿`;
    tab.setDraft(draft);
    props.botId = 'bot_2';
    await settle();
    expect(tab.pendingDiscard).toBe('switch');
    expect(tab.detail?.workflowId).toBe('wf-a');
    expect(callsOf('workflows.list')).toHaveLength(1);

    tab.cancelDiscard();
    expect(tab.pendingDiscard).toBeNull();
    expect(tab.draft).toBe(draft);

    mocks.responses.push(
      detailOf(wf, { content: VALID_CONTENT }),
      { ok: true, workflowId: 'wf-a', valid: true },
      { workflows: [wf] },
    );
    expect(await tab.saveEdit()).toBe(true);
    expect(callsOf('workflows.save').at(-1)).toEqual({
      method: 'workflows.save',
      payload: { botId: 'bot_1', workflowId: 'wf-a', content: draft },
    });
    await settle();
    expect(callsOf('workflows.list').at(-1)).toEqual({
      method: 'workflows.list',
      payload: { botId: 'bot_2' },
    });
    expect(tab.detailId).toBeNull();
    expect(tab.workflows).toEqual([wf]);
  });

  it('未保存草稿时切 Bot：确认放弃后直接切到新 Bot', async () => {
    const wf = listItem('wf-a');
    const wfB = listItem('wf-b');
    mocks.responses.push({ workflows: [wf] });
    const { tab, props } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });
    tab.startEdit();
    tab.setDraft(`${VALID_CONTENT}\n草稿`);
    props.botId = 'bot_2';
    await settle();
    expect(tab.pendingDiscard).toBe('switch');

    mocks.responses.push({ workflows: [wfB] });
    tab.confirmDiscard();
    await settle();
    expect(tab.pendingDiscard).toBeNull();
    expect(tab.draft).toBe('');
    expect(tab.detailId).toBeNull();
    expect(callsOf('workflows.list').at(-1)).toEqual({
      method: 'workflows.list',
      payload: { botId: 'bot_2' },
    });
    expect(tab.workflows).toEqual([wfB]);
  });

  it('保存前重拉服务端内容：与编辑基线不一致时弹覆盖确认，确认后才覆盖保存', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });
    tab.startEdit();
    const draft = `${VALID_CONTENT}\n草稿`;
    tab.setDraft(draft);

    mocks.responses.push(detailOf(wf, { content: `${VALID_CONTENT}\nBOT 改过` }));
    expect(await tab.saveEdit()).toBe(false);
    expect(tab.saveConflict).toBe(true);
    expect(callsOf('workflows.save')).toHaveLength(0);
    expect(tab.editing).toBe(true);
    expect(tab.draft).toBe(draft);
    expect(tab.saving).toBe(false);

    tab.cancelOverwriteSave();
    expect(tab.saveConflict).toBe(false);
    expect(tab.editing).toBe(true);

    mocks.responses.push(detailOf(wf, { content: `${VALID_CONTENT}\nBOT 改过` }));
    expect(await tab.saveEdit()).toBe(false);
    expect(tab.saveConflict).toBe(true);

    mocks.responses.push(
      { ok: true, workflowId: 'wf-a', valid: true },
      detailOf(wf, { content: draft }),
      { workflows: [wf] },
      { versions: [versionItem('abc1234', { current: true })] },
    );
    expect(await tab.confirmOverwriteSave()).toBe(true);
    expect(callsOf('workflows.save').at(-1)).toEqual({
      method: 'workflows.save',
      payload: { botId: 'bot_1', workflowId: 'wf-a', content: draft },
    });
    expect(tab.saveConflict).toBe(false);
    expect(tab.editing).toBe(false);
    expect(tab.detail?.content).toBe(draft);
  });

  it('保存进行中草稿又被改动：保存成功保留编辑态与新草稿', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });
    tab.startEdit();
    const submitted = `${VALID_CONTENT}\n第一次`;
    tab.setDraft(submitted);

    const pendingSave = deferred<unknown>();
    mocks.responses.push(detailOf(wf, { content: VALID_CONTENT }), () => pendingSave.promise);
    const saving = tab.saveEdit();
    await settle();
    expect(tab.saving).toBe(true);
    const later = `${VALID_CONTENT}\n第二次`;
    tab.setDraft(later);
    mocks.responses.push(detailOf(wf, { content: submitted }));
    pendingSave.resolve({ ok: true, workflowId: 'wf-a', valid: true });
    expect(await saving).toBe(true);
    expect(callsOf('workflows.save').at(-1)).toEqual({
      method: 'workflows.save',
      payload: { botId: 'bot_1', workflowId: 'wf-a', content: submitted },
    });
    expect(tab.editing).toBe(true);
    expect(tab.draft).toBe(later);
    expect(tab.detail?.content).toBe(submitted);
    expect(tab.dirty).toBe(true);
    expect(tab.saving).toBe(false);
  });

  it('含脚本的工作流可另存：调 workflows.duplicate 一并复制 scripts，前端不再拦截', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, {
      detail: { content: VALID_CONTENT, scripts: ['scripts/run.mjs'] },
    });
    tab.openSaveAs();
    tab.setSaveAsId('wf-new');
    const wfNew = listItem('wf-new');
    mocks.responses.push(
      { workflows: [wf] },
      { workflowId: 'wf-new', name: '流程 wf-new', scripts: ['scripts/run.mjs'] },
      { workflows: [wf, wfNew] },
      detailOf(wfNew, { content: VALID_CONTENT, scripts: ['scripts/run.mjs'] }),
      NO_RUNS,
      NO_VERSIONS,
    );
    expect(await tab.confirmSaveAs()).toBe(true);
    expect(callsOf('workflows.duplicate').at(-1)).toEqual({
      method: 'workflows.duplicate',
      payload: { botId: 'bot_1', workflowId: 'wf-a', newWorkflowId: 'wf-new' },
    });
    expect(tab.saveAsOpen).toBe(false);
    await settle();
    expect(tab.detail?.scripts).toEqual(['scripts/run.mjs']);
  });

  it('另存为查重以重拉的服务端列表为准：内存列表过期时仍拦下重复 id', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });
    tab.openSaveAs();
    tab.setSaveAsId('wf-new');
    mocks.responses.push({ workflows: [wf, listItem('wf-new')] });
    expect(await tab.confirmSaveAs()).toBe(false);
    expect(tab.saveAsError).toBe('workflowsTab.saveAsDuplicate');
    expect(callsOf('workflows.save')).toHaveLength(0);
    expect(tab.saving).toBe(false);
  });

  it('loadDetail 过期响应不落地：A 的详情在途时切到 B', async () => {
    const wfA = listItem('wf-a');
    const wfB = listItem('wf-b');
    mocks.responses.push({ workflows: [wfA, wfB] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    const pendingA = deferred<unknown>();
    mocks.responses.push(() => pendingA.promise, NO_RUNS, NO_VERSIONS);
    tab.openDetail('wf-a');
    await settle();
    mocks.responses.push(detailOf(wfB), NO_RUNS, NO_VERSIONS);
    tab.openDetail('wf-b');
    await settle();
    expect(tab.detail?.workflowId).toBe('wf-b');
    expect(tab.detailId).toBe('wf-b');

    pendingA.resolve(detailOf(wfA));
    await settle();
    expect(tab.detail?.workflowId).toBe('wf-b');
    expect(tab.detailLoading).toBe(false);
  });

  it('保存在途时切到别的工作流：保存返回后不覆盖当前详情', async () => {
    const wfA = listItem('wf-a');
    const wfB = listItem('wf-b');
    mocks.responses.push({ workflows: [wfA, wfB] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wfA, { detail: { content: VALID_CONTENT } });
    tab.startEdit();
    tab.setDraft(`${VALID_CONTENT}\n草稿`);
    const pendingSave = deferred<unknown>();
    mocks.responses.push(detailOf(wfA, { content: VALID_CONTENT }), () => pendingSave.promise);
    const saving = tab.saveEdit();
    await settle();
    expect(tab.saving).toBe(true);

    mocks.responses.push(detailOf(wfB), NO_RUNS, NO_VERSIONS);
    tab.openDetail('wf-b');
    await settle();
    expect(tab.detail?.workflowId).toBe('wf-b');

    mocks.responses.push({ workflows: [wfA, wfB] });
    pendingSave.resolve({ ok: true, workflowId: 'wf-a', valid: true });
    expect(await saving).toBe(true);
    await settle();
    expect(tab.detailId).toBe('wf-b');
    expect(tab.detail?.workflowId).toBe('wf-b');
    expect(tab.detail?.content).toBe('# workflow');
  });

  it('刷新详情保留旧内容直到新值到达（不闪 loading）', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });
    const pendingDetail = deferred<unknown>();
    mocks.responses.push(() => pendingDetail.promise);
    const refreshing = tab.loadDetail('wf-a');
    expect(tab.detailLoading).toBe(true);
    expect(tab.detail?.workflowId).toBe('wf-a');
    const next = `${VALID_CONTENT}\n更新`;
    pendingDetail.resolve(detailOf(wf, { content: next }));
    await refreshing;
    expect(tab.detailLoading).toBe(false);
    expect(tab.detail?.content).toBe(next);
  });

  it('加载更多运行记录失败：保留已有记录、置 runsError 且可重试', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    await openDetail(tab, wf, { runs: runsPage([runItem('r2', { createdAt: 3000 })], true) });

    mocks.responses.push(new Error('boom'));
    await tab.loadMoreRuns();
    expect(tab.runsError).toBe('workflowsTab.actionFailed');
    expect(tab.runs.map((run) => run.runId)).toEqual(['r2']);
    expect(tab.runsHasMore).toBe(true);
    expect(tab.runsLoading).toBe(false);

    mocks.responses.push(runsPage([runItem('r1', { createdAt: 2000 })], false));
    await tab.loadMoreRuns();
    expect(tab.runsError).toBeNull();
    expect(tab.runs.map((run) => run.runId)).toEqual(['r2', 'r1']);
    expect(tab.runsHasMore).toBe(false);
  });

  it('当前版本不允许回滚；保存进行中 confirmRestore 不发起回滚', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    const current = versionItem('aaaaaaa1111', { current: true });
    const old = versionItem('bbbbbbb2222', { createdAt: 1200 });
    await openDetail(tab, wf, {
      detail: { content: VALID_CONTENT },
      versions: { versions: [current, old] },
    });
    tab.requestRestore(current);
    expect(tab.restoreTarget).toBeNull();
    tab.requestRestore(old);
    expect(tab.restoreTarget?.commit).toBe('bbbbbbb2222');

    tab.startEdit();
    tab.setDraft(`${VALID_CONTENT}\n改`);
    mocks.responses.push(detailOf(wf, { content: VALID_CONTENT }), new Error('pending'));
    const saving = tab.saveEdit();
    expect(tab.saving).toBe(true);
    await tab.confirmRestore();
    expect(callsOf('workflows.restoreVersion')).toHaveLength(0);
    await saving;
    expect(tab.restoring).toBe(false);
  });
});

/** D74 P2：导出 / 导入、列表搜索与标签筛选。 */
describe('BotWorkflowsTabController P2（导出 / 导入 / 搜索筛选）', () => {
  function dialogs(overrides: Partial<WorkflowFileDialogs> = {}): WorkflowFileDialogs {
    return {
      saveFile: async () => null,
      selectFile: async () => null,
      ...overrides,
    };
  }

  function rpcError(code: string, message: string, details?: unknown): Error {
    return Object.assign(new Error(message), details === undefined ? { code } : { code, details });
  }

  it('导出：保存对话框默认文件名 <id>.kepworkflow；成功后提示路径', async () => {
    const wf = listItem('wf-a', { name: '日报' });
    mocks.responses.push({ workflows: [wf] });
    const saveFile = vi.fn(async () => '/tmp/export/wf-a.kepworkflow');
    const { tab } = mount({ botId: 'bot_1', dialogs: dialogs({ saveFile }) });
    await settle();
    await openDetail(tab, wf);

    mocks.responses.push({
      path: '/tmp/export/wf-a.kepworkflow',
      bytes: 123,
      workflowId: 'wf-a',
      scripts: [],
    });
    expect(await tab.exportCurrent()).toBe(true);
    expect(saveFile).toHaveBeenCalledWith({
      title: 'workflowsTab.exportDialogTitle',
      defaultFileName: 'wf-a.kepworkflow',
      extensions: ['kepworkflow'],
    });
    expect(callsOf('workflows.export')[0]).toEqual({
      method: 'workflows.export',
      payload: { botId: 'bot_1', workflowId: 'wf-a', path: '/tmp/export/wf-a.kepworkflow' },
    });
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.exportDone');
    expect(tab.exporting).toBe(false);
  });

  it('导出：取消保存对话框静默（不调 RPC、不弹 toast）', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const saveFile = vi.fn(async () => null);
    const { tab } = mount({ botId: 'bot_1', dialogs: dialogs({ saveFile }) });
    await settle();
    await openDetail(tab, wf);
    expect(await tab.exportCurrent()).toBe(false);
    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(callsOf('workflows.export')).toHaveLength(0);
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(tab.exporting).toBe(false);
  });

  it('导出：失败时 toast 带上后端具体原因', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const { tab } = mount({
      botId: 'bot_1',
      dialogs: dialogs({ saveFile: async () => '/tmp/out.kepworkflow' }),
    });
    await settle();
    await openDetail(tab, wf);
    mocks.responses.push(rpcError('INVALID_INPUT', '写入工作流包失败：磁盘已满'));
    expect(await tab.exportCurrent()).toBe(false);
    expect(mocks.toast.error).toHaveBeenCalledWith(
      'workflowsTab.exportFailed：写入工作流包失败：磁盘已满',
    );
    expect(tab.exporting).toBe(false);
  });

  it('导出：编辑中 / 无详情 / 版本回滚中不发起导出', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const saveFile = vi.fn(async () => '/tmp/x.kepworkflow');
    const { tab } = mount({ botId: 'bot_1', dialogs: dialogs({ saveFile }) });
    await settle();
    expect(await tab.exportCurrent()).toBe(false);
    await openDetail(tab, wf, { detail: { content: VALID_CONTENT } });
    tab.startEdit();
    expect(await tab.exportCurrent()).toBe(false);
    tab.cancelEdit();
    tab.restoring = true;
    expect(await tab.exportCurrent()).toBe(false);
    expect(saveFile).not.toHaveBeenCalled();
  });

  it('导入：选文件 → 确认导入成功 → 刷新列表并进入新工作流详情', async () => {
    const wf = listItem('wf-a');
    mocks.responses.push({ workflows: [wf] });
    const selectFile = vi.fn(async () => '/tmp/pkg/wf-b.kepworkflow');
    const { tab } = mount({
      botId: 'bot_1',
      conversationId: 'conv_1',
      dialogs: dialogs({ selectFile }),
    });
    await settle();

    tab.openImport();
    expect(tab.importOpen).toBe(true);
    expect(await tab.pickImportFile()).toBe('/tmp/pkg/wf-b.kepworkflow');
    expect(selectFile).toHaveBeenCalledWith(['kepworkflow']);
    expect(tab.importPath).toBe('/tmp/pkg/wf-b.kepworkflow');

    mocks.responses.push(
      { workflowId: 'wf-b', name: '流程 B', scripts: ['scripts/run.sh'], overwritten: false },
      { workflows: [wf, listItem('wf-b')] },
      detailOf(listItem('wf-b')),
      NO_RUNS,
      NO_VERSIONS,
    );
    expect(await tab.confirmImport()).toBe(true);
    expect(callsOf('workflows.import')[0]).toEqual({
      method: 'workflows.import',
      payload: { botId: 'bot_1', path: '/tmp/pkg/wf-b.kepworkflow' },
    });
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.importDone');
    expect(tab.importOpen).toBe(false);
    expect(tab.importPath).toBe('');
    await settle();
    expect(tab.detailId).toBe('wf-b');
    expect(tab.detail?.workflowId).toBe('wf-b');
  });

  it('导入：目标已存在 → 冲突确认 → 带 overwrite: true 重试成功', async () => {
    mocks.responses.push({ workflows: [] });
    const { tab } = mount({
      botId: 'bot_1',
      dialogs: dialogs({ selectFile: async () => '/tmp/wf-a.kepworkflow' }),
    });
    await settle();
    tab.openImport();
    await tab.pickImportFile();

    mocks.responses.push(
      rpcError('INVALID_INPUT', '目标已存在', { reason: 'workflow_exists', workflowId: 'wf-a' }),
    );
    expect(await tab.confirmImport()).toBe(false);
    expect(tab.importConflict).toBe(true);
    expect(tab.importError).toBeNull();
    expect(mocks.toast.error).not.toHaveBeenCalled();

    mocks.responses.push(
      { workflowId: 'wf-a', name: '流程 A', scripts: [], overwritten: true },
      { workflows: [listItem('wf-a')] },
      detailOf(listItem('wf-a')),
      NO_RUNS,
      NO_VERSIONS,
    );
    expect(await tab.confirmImportOverwrite()).toBe(true);
    expect(callsOf('workflows.import')[1]).toEqual({
      method: 'workflows.import',
      payload: { botId: 'bot_1', path: '/tmp/wf-a.kepworkflow', overwrite: true },
    });
    expect(mocks.toast.success).toHaveBeenCalledWith('workflowsTab.importOverwritten');
    expect(tab.importConflict).toBe(false);
  });

  it('导入：指定目标 id 另存（带上 workflowId）；非法 id 与空路径被拦下', async () => {
    mocks.responses.push({ workflows: [] });
    const { tab } = mount({
      botId: 'bot_1',
      dialogs: dialogs({ selectFile: async () => '/tmp/wf-a.kepworkflow' }),
    });
    await settle();
    tab.openImport();
    expect(await tab.confirmImport()).toBe(false);
    expect(tab.importError).toBe('workflowsTab.importNoFile');
    expect(callsOf('workflows.import')).toHaveLength(0);

    await tab.pickImportFile();
    tab.setImportTargetId('Bad_ID');
    expect(await tab.confirmImport()).toBe(false);
    expect(tab.importError).toBe('workflowsTab.importInvalidId');
    expect(callsOf('workflows.import')).toHaveLength(0);

    tab.setImportTargetId('wf-copy');
    mocks.responses.push(
      { workflowId: 'wf-copy', name: '流程 A', scripts: [], overwritten: false },
      { workflows: [listItem('wf-copy')] },
      detailOf(listItem('wf-copy')),
      NO_RUNS,
      NO_VERSIONS,
    );
    expect(await tab.confirmImport()).toBe(true);
    expect(callsOf('workflows.import')[0]).toEqual({
      method: 'workflows.import',
      payload: { botId: 'bot_1', path: '/tmp/wf-a.kepworkflow', workflowId: 'wf-copy' },
    });
  });

  it('导入：message 含 overwrite 但没有结构化冲突标记 → 按普通失败处理，不弹覆盖确认', async () => {
    mocks.responses.push({ workflows: [] });
    const { tab } = mount({
      botId: 'bot_1',
      dialogs: dialogs({ selectFile: async () => '/tmp/wf-a.kepworkflow' }),
    });
    await settle();
    tab.openImport();
    await tab.pickImportFile();
    mocks.responses.push(rpcError('INVALID_INPUT', '参数 overwrite 只能是布尔值'));
    expect(await tab.confirmImport()).toBe(false);
    expect(tab.importConflict).toBe(false);
    expect(tab.importError).toBe('workflowsTab.importFailed：参数 overwrite 只能是布尔值');
    expect(tab.importOpen).toBe(true);
    expect(mocks.toast.error).toHaveBeenCalledWith(
      'workflowsTab.importFailed：参数 overwrite 只能是布尔值',
    );
  });

  it('导入：成功后清除列表搜索 / 标签筛选', async () => {
    mocks.responses.push({ workflows: [listItem('wf-a', { tags: ['daily'] })] });
    const { tab } = mount({
      botId: 'bot_1',
      dialogs: dialogs({ selectFile: async () => '/tmp/wf-b.kepworkflow' }),
    });
    await settle();
    tab.setListQuery('daily');
    tab.toggleListTag('daily');
    expect(tab.hasListFilter).toBe(true);
    tab.openImport();
    await tab.pickImportFile();
    mocks.responses.push(
      { workflowId: 'wf-b', name: '流程 B', scripts: [], overwritten: false },
      { workflows: [listItem('wf-a', { tags: ['daily'] }), listItem('wf-b')] },
      detailOf(listItem('wf-b')),
      NO_RUNS,
      NO_VERSIONS,
    );
    expect(await tab.confirmImport()).toBe(true);
    expect(tab.listQuery).toBe('');
    expect(tab.listTags).toEqual([]);
    expect(tab.hasListFilter).toBe(false);
    await settle();
    expect(tab.detailId).toBe('wf-b');
  });

  it('导入：过程中切换 Bot 不打开旧 Bot 的详情，仍按新上下文刷新列表', async () => {
    mocks.responses.push({ workflows: [listItem('wf-a')] });
    const { tab, props } = mount({
      botId: 'bot_1',
      dialogs: dialogs({ selectFile: async () => '/tmp/wf-b.kepworkflow' }),
    });
    await settle();
    tab.openImport();
    await tab.pickImportFile();
    const pendingImport = deferred<unknown>();
    mocks.responses.push(pendingImport.promise);
    const pending = tab.confirmImport();
    expect(tab.importing).toBe(true);

    // 导入在途时切到另一个 Bot：同步重置视图并按新 Bot 拉列表。
    props.botId = 'bot_2';
    mocks.responses.push({ workflows: [] });
    await settle();

    pendingImport.resolve({
      workflowId: 'wf-b',
      name: '流程 B',
      scripts: [],
      overwritten: false,
    });
    mocks.responses.push({ workflows: [listItem('wf-c')] });
    expect(await pending).toBe(true);
    expect(callsOf('workflows.import')[0]).toEqual({
      method: 'workflows.import',
      payload: { botId: 'bot_1', path: '/tmp/wf-b.kepworkflow' },
    });
    expect(callsOf('workflows.get')).toHaveLength(0);
    expect(tab.detailId).toBeNull();
    expect(callsOf('workflows.list').at(-1)).toEqual({
      method: 'workflows.list',
      payload: { botId: 'bot_2' },
    });
    expect(tab.importing).toBe(false);
  });

  it('导入：非冲突失败保留对话框、内联显示后端原因并 toast', async () => {
    mocks.responses.push({ workflows: [] });
    const { tab } = mount({
      botId: 'bot_1',
      dialogs: dialogs({ selectFile: async () => '/tmp/bad.kepworkflow' }),
    });
    await settle();
    tab.openImport();
    await tab.pickImportFile();
    mocks.responses.push(rpcError('INVALID_INPUT', '工作流包缺少 manifest.json'));
    expect(await tab.confirmImport()).toBe(false);
    expect(tab.importConflict).toBe(false);
    expect(tab.importError).toBe('workflowsTab.importFailed：工作流包缺少 manifest.json');
    expect(tab.importOpen).toBe(true);
    expect(tab.importing).toBe(false);
    expect(mocks.toast.error).toHaveBeenCalledWith(
      'workflowsTab.importFailed：工作流包缺少 manifest.json',
    );
  });

  it('导入：取消选文件静默；冲突取消保留已选路径', async () => {
    mocks.responses.push({ workflows: [] });
    const { tab } = mount({ botId: 'bot_1', dialogs: dialogs({ selectFile: async () => null }) });
    await settle();
    tab.openImport();
    expect(await tab.pickImportFile()).toBeNull();
    expect(tab.importPath).toBe('');
    expect(tab.importError).toBeNull();

    tab.setImportPath('/tmp/wf-a.kepworkflow');
    mocks.responses.push(rpcError('INVALID_INPUT', '目标 Bot 已有工作流 `wf-a`'));
    await tab.confirmImport();
    expect(tab.importConflict).toBe(true);
    tab.cancelImportConflict();
    expect(tab.importConflict).toBe(false);
    expect(tab.importOpen).toBe(true);
    expect(tab.importPath).toBe('/tmp/wf-a.kepworkflow');
  });

  it('列表搜索与标签筛选：过滤、聚合、切换与清除；切 Bot 时清空', async () => {
    const wfA = listItem('wf-a', { name: '每日日报', tags: ['daily', '日报'] });
    const wfB = listItem('wf-b', { name: '发布检查', description: '跑测试', tags: ['dev'] });
    mocks.responses.push({ workflows: [wfA, wfB] });
    const { tab, props } = mount({ botId: 'bot_1' });
    await settle();
    expect(tab.allTags).toEqual([...tab.allTags].sort((a, b) => a.localeCompare(b)));
    expect([...tab.allTags].sort()).toEqual(['daily', 'dev', '日报'].sort());
    expect(tab.filteredWorkflows.map((w) => w.workflowId)).toEqual(['wf-a', 'wf-b']);

    tab.setListQuery('测试');
    expect(tab.hasListFilter).toBe(true);
    expect(tab.filteredWorkflows.map((w) => w.workflowId)).toEqual(['wf-b']);

    tab.setListQuery('');
    tab.toggleListTag('日报');
    expect(tab.listTags).toEqual(['日报']);
    expect(tab.filteredWorkflows.map((w) => w.workflowId)).toEqual(['wf-a']);

    tab.toggleListTag('日报');
    expect(tab.listTags).toEqual([]);

    tab.clearListFilter();
    expect(tab.hasListFilter).toBe(false);
    expect(tab.filteredWorkflows).toHaveLength(2);

    tab.setListQuery('daily');
    tab.toggleListTag('daily');
    props.botId = 'bot_2';
    mocks.responses.push({ workflows: [] });
    await settle();
    expect(tab.listQuery).toBe('');
    expect(tab.listTags).toEqual([]);
  });

  it('列表刷新后剔除已不存在的已选标签', async () => {
    const wfA = listItem('wf-a', { tags: ['daily'] });
    const wfB = listItem('wf-b', { tags: ['dev'] });
    mocks.responses.push({ workflows: [wfA, wfB] });
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    tab.toggleListTag('daily');
    expect(tab.filteredWorkflows.map((w) => w.workflowId)).toEqual(['wf-a']);

    mocks.responses.push({ workflows: [wfB] });
    await tab.loadList();
    expect(tab.listTags).toEqual([]);
    expect(tab.filteredWorkflows.map((w) => w.workflowId)).toEqual(['wf-b']);
  });
});
