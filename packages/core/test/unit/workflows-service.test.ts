import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { WorkflowLastRun, WorkflowRunHistoryItem } from '@kepcup/shared';
import type { SandboxNetworkPolicy } from '../../src/sandbox/types.js';
import type { AgentEngine, RunIdentity, ToolResult } from '../../src/agent/types.js';
import type { GatewayExecRequest, GatewayExecResult } from '../../src/gateway/index.js';
import { resolvePaths, type AppPaths } from '../../src/infra/paths.js';
import {
  WorkflowService,
  workflowDirFor,
  workflowsRootDir,
  type WorkflowServiceDeps,
  type WorkflowUsageSink,
} from '../../src/workflows/service.js';
import { commitWorkflowsTree } from '../../src/workflows/versions.js';

const base = mkdtempSync(path.join(tmpdir(), 'kepcup-workflow-svc-'));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const NETWORK: SandboxNetworkPolicy = { mode: 'none', allowDomains: [] };
const BOT = 'bot_wf';
const CONV = 'conv_wf';

interface FakeRuns {
  created: Array<Record<string, unknown>>;
  updates: Array<{ id: string; patch: Record<string, unknown> }>;
  steps: Array<{ runId: string; type: string; payload: unknown }>;
  latestRuns: Map<string, WorkflowLastRun>;
  history: WorkflowRunHistoryItem[];
  runs: WorkflowServiceDeps['runs'];
}

function makeFakeRuns(): FakeRuns {
  const created: FakeRuns['created'] = [];
  const updates: FakeRuns['updates'] = [];
  const steps: FakeRuns['steps'] = [];
  const latestRuns = new Map<string, WorkflowLastRun>();
  const history: WorkflowRunHistoryItem[] = [];
  return {
    created,
    updates,
    steps,
    latestRuns,
    history,
    runs: {
      create: async (input) => {
        const row = { id: `run_wf_${created.length + 1}`, ...input };
        created.push(row as Record<string, unknown>);
        return row as never;
      },
      update: async (id, patch) => {
        updates.push({ id, patch: patch as Record<string, unknown> });
        return { id, ...patch } as never;
      },
      appendStep: async (input) => {
        steps.push({ runId: input.runId, type: input.type, payload: input.payload });
        return { id: `stp_${steps.length}` } as never;
      },
      get: async () => null,
      listActiveByParent: async () => [],
      setParent: async () => {},
      latestWorkflowRuns: async () => new Map(latestRuns),
      workflowRunHistory: async (_botId, _workflowId, opts) => ({
        runs: history.slice(0, opts.limit),
        hasMore: history.length > opts.limit,
      }),
    },
  };
}

interface Harness {
  paths: AppPaths;
  service: WorkflowService;
  runs: FakeRuns;
  usages: Parameters<WorkflowUsageSink['record']>[0][];
  execs: Array<{ identity: RunIdentity; req: GatewayExecRequest }>;
  setExec: (fn: (req: GatewayExecRequest) => Promise<GatewayExecResult>) => void;
  setComplete: (
    fn: (
      req: Parameters<AgentEngine['complete']>[0],
    ) => Promise<Awaited<ReturnType<AgentEngine['complete']>>>,
  ) => void;
  configuredModel: { value: boolean };
  /** Mutable fake clock (mutate `.now` to advance time). */
  clock: { now: number };
}

let counter = 0;

function makeHarness(): Harness {
  counter += 1;
  const paths = resolvePaths(path.join(base, `data-${counter}`));
  mkdirSync(paths.home, { recursive: true });
  const runs = makeFakeRuns();
  const usages: Harness['usages'] = [];
  const execs: Harness['execs'] = [];
  let execImpl: (req: GatewayExecRequest) => Promise<GatewayExecResult> = async (req) => ({
    exitCode: 0,
    stdout: `ok:${req.command}`,
    stderr: '',
    timedOut: false,
    violations: [],
    policyApplied: true,
  });
  let completeImpl: (
    req: Parameters<AgentEngine['complete']>[0],
  ) => Promise<Awaited<ReturnType<AgentEngine['complete']>>> = async () => ({
    text: 'llm-output',
    toolCalls: [],
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 },
    stopReason: 'stop',
  });
  const configuredModel = { value: true };
  const clock = { now: 1_700_000_000_000 };
  const engine = {
    complete: async (req: Parameters<AgentEngine['complete']>[0]) => await completeImpl(req),
    startRun: () => {
      throw new Error('not used');
    },
  } as unknown as AgentEngine;
  const service = new WorkflowService({
    paths,
    runs: runs.runs,
    usage: {
      record: async (input) => {
        usages.push(input);
      },
    },
    secrets: { redact: (text) => text.split('SECRET').join('«redacted»') },
    clock: { now: () => clock.now },
    gateway: {
      exec: async (identity, req) => {
        execs.push({ identity, req });
        return await execImpl(req);
      },
    },
    engine,
    settings: {
      get: async () => ({ defaultMainModel: configuredModel.value ? 'openai/gpt-x' : '' }) as never,
    },
    bots: { get: async () => null },
  });
  return {
    paths,
    service,
    runs,
    usages,
    execs,
    setExec: (fn) => {
      execImpl = fn;
    },
    setComplete: (fn) => {
      completeImpl = fn;
    },
    configuredModel,
    clock,
  };
}

const SCRIPT_FLOW = `---
id: greet
name: 问候
description: 打招呼
inputs:
  - name: who
    required: true
steps:
  - id: hello
    type: script
    run: node scripts/hi.mjs
    args: ["{{inputs.who}}"]
---
`;

const FULL_FLOW = `---
id: pipeline
name: 三步流程
inputs:
  - name: week
    default: W01
steps:
  - id: collect
    type: script
    run: node scripts/collect.mjs
    args: ["{{inputs.week}}"]
  - id: draft
    type: llm
    prompt: |
      根据以下记录总结：
      {{steps.collect.output}}
    max_chars: 100
  - id: save
    type: tool
    tool: write
    args:
      path: "out/{{inputs.week}}.md"
      content: "{{steps.draft.output}}"
---
`;

async function seed(h: Harness, workflowId: string): Promise<void> {
  const result = await h.service.save(
    BOT,
    workflowId,
    workflowId === 'pipeline' ? FULL_FLOW : SCRIPT_FLOW,
  );
  expect(result.ok).toBe(true);
}

const TASK_IDENTITY: RunIdentity = {
  runId: 'run_task_1',
  botId: BOT,
  conversationId: CONV,
  loopType: 'task',
};

describe('WorkflowService 存储', () => {
  it('save / list / get / delete 往返；文件落在 Bot Home 的 workflows/ 下', async () => {
    const h = makeHarness();
    const saved = await h.service.save(BOT, 'greet', SCRIPT_FLOW);
    expect(saved).toEqual({ ok: true, workflowId: 'greet', valid: true });
    const file = path.join(workflowDirFor(h.paths, BOT, 'greet'), 'workflow.md');
    expect(readFileSync(file, 'utf8')).toBe(SCRIPT_FLOW);
    expect(workflowsRootDir(h.paths, BOT)).toBe(
      path.join(h.paths.home, 'bots', BOT, 'home', 'workflows'),
    );

    const list = await h.service.list(BOT);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      workflowId: 'greet',
      name: '问候',
      description: '打招呼',
      valid: true,
      stepCount: 1,
    });
    expect(list[0]!.inputs).toEqual([
      { name: 'who', type: 'string', description: '', required: true },
    ]);

    const got = await h.service.get(BOT, 'greet');
    expect(got.content).toBe(SCRIPT_FLOW);
    expect(got.steps).toEqual([
      { id: 'hello', name: 'hello', type: 'script', summary: 'node scripts/hi.mjs {{inputs.who}}' },
    ]);
    expect(got.timeoutMs).toBe(600_000);

    expect(await h.service.delete(BOT, 'greet')).toBe(true);
    expect(existsSync(workflowDirFor(h.paths, BOT, 'greet'))).toBe(false);
    expect(await h.service.delete(BOT, 'greet')).toBe(false);
    expect(await h.service.list(BOT)).toEqual([]);
    await expect(h.service.get(BOT, 'greet')).rejects.toThrow(/找不到工作流/);
  });

  it('校验失败保留旧文件不动，并返回可读原因', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    const bad = await h.service.save(BOT, 'greet', '---\nsteps: []\n---\n');
    expect(bad.ok).toBe(false);
    expect(bad.valid).toBe(false);
    expect(bad.error).toContain('steps 必填');
    const file = path.join(workflowDirFor(h.paths, BOT, 'greet'), 'workflow.md');
    expect(readFileSync(file, 'utf8')).toBe(SCRIPT_FLOW);
  });

  it('非法 id / 超 64KiB 拒绝', async () => {
    const h = makeHarness();
    expect((await h.service.save(BOT, 'Bad_Id', SCRIPT_FLOW)).ok).toBe(false);
    const huge = `${SCRIPT_FLOW}\n${'x'.repeat(70 * 1024)}`;
    const result = await h.service.save(BOT, 'greet', huge);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('65536');
  });

  it('每 Bot 最多 50 个工作流', async () => {
    const h = makeHarness();
    const root = workflowsRootDir(h.paths, BOT);
    for (let i = 0; i < 50; i += 1) {
      const dir = path.join(root, `flow-${i}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'workflow.md'),
        `---\nsteps: [{id: s, type: script, run: "echo hi"}]\n---\n`,
      );
    }
    const result = await h.service.save(
      BOT,
      'one-more',
      `---\nsteps: [{id: s, type: script, run: "echo hi"}]\n---\n`,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('最多 50 个工作流');
    expect(existsSync(path.join(root, 'one-more'))).toBe(false);
  });

  it('scripts 超过 50 文件 / 单文件超 2MiB 时保存被拒', async () => {
    const h = makeHarness();
    const dir = workflowDirFor(h.paths, BOT, 'greet');
    mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    for (let i = 0; i < 51; i += 1) {
      writeFileSync(path.join(dir, 'scripts', `f${i}.sh`), 'echo hi\n');
    }
    const tooMany = await h.service.save(BOT, 'greet', SCRIPT_FLOW);
    expect(tooMany.ok).toBe(false);
    expect(tooMany.error).toContain('最多 50 个文件');

    rmSync(path.join(dir, 'scripts', 'f0.sh'), { force: true });
    writeFileSync(path.join(dir, 'scripts', 'big.bin'), Buffer.alloc(2 * 1024 * 1024 + 10));
    const tooBig = await h.service.save(BOT, 'greet', SCRIPT_FLOW);
    expect(tooBig.ok).toBe(false);
    expect(tooBig.error).toContain('字节上限');
  });

  it('解析失败的工作流仍出现在列表里（valid=false + error），get 也返回原因', async () => {
    const h = makeHarness();
    const dir = workflowDirFor(h.paths, BOT, 'broken');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'workflow.md'), '---\nfoo: 1\n---\n');
    const list = await h.service.list(BOT);
    expect(list).toEqual([
      expect.objectContaining({ workflowId: 'broken', valid: false, stepCount: 0 }),
    ]);
    expect(list[0]!.error).toContain('未知字段');
    const got = await h.service.get(BOT, 'broken');
    expect(got.valid).toBe(false);
    expect(got.error).toContain('未知字段');
  });

  it('list 忽略 .runs 与非目录条目，只看合法 slug 目录', async () => {
    const h = makeHarness();
    const root = workflowsRootDir(h.paths, BOT);
    mkdirSync(path.join(root, '.runs'), { recursive: true });
    mkdirSync(path.join(root, 'BadSlug'), { recursive: true });
    writeFileSync(path.join(root, 'BadSlug', 'workflow.md'), SCRIPT_FLOW);
    writeFileSync(path.join(root, 'stray.md'), 'x');
    expect(await h.service.list(BOT)).toEqual([]);
  });

  it('validateRunInputs：未知参数 / 类型不符 / 缺少必填', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    await seed(h, 'pipeline');
    expect(await h.service.validateRunInputs(BOT, 'greet', { who: 'alice' })).toEqual({ ok: true });
    expect(await h.service.validateRunInputs(BOT, 'greet', {})).toEqual({
      ok: false,
      error: expect.stringContaining('缺少必填输入参数'),
    });
    expect(await h.service.validateRunInputs(BOT, 'greet', { who: 3 })).toEqual({
      ok: false,
      error: expect.stringContaining('需要 string 类型'),
    });
    expect(await h.service.validateRunInputs(BOT, 'greet', { who: 'a', extra: 'x' })).toEqual({
      ok: false,
      error: expect.stringContaining('未知的输入参数'),
    });
    expect(await h.service.validateRunInputs(BOT, 'pipeline', undefined)).toEqual({ ok: true });
    expect(await h.service.validateRunInputs(BOT, 'missing', {})).toEqual({
      ok: false,
      error: expect.stringContaining('找不到工作流'),
    });
  });
});

describe('WorkflowService 执行', () => {
  it('script 步骤：在工作流目录执行、参数模板替换并转义、步骤落 run_steps', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    const child = await h.service.createWorkflowRun({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'greet',
      parentRunId: TASK_IDENTITY.runId,
    });
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'greet',
      inputs: { who: "it's me" },
      runId: child.runId,
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ ok: true, status: 'completed', runId: child.runId });
    expect(result.summary).toBe(`ok:${h.execs[0]!.req.command}`);
    expect(h.execs[0]!.req.command).toContain(workflowDirFor(h.paths, BOT, 'greet'));
    expect(h.execs[0]!.req.command).toContain("&& node scripts/hi.mjs 'it'\\''s me'");
    expect(h.execs).toHaveLength(1);
    expect(h.execs[0]!.identity).toEqual(TASK_IDENTITY);
    expect(h.execs[0]!.req.network).toEqual(NETWORK);
    expect(h.runs.steps.map((step) => step.type)).toEqual(['system', 'tool_call', 'tool_result']);
    expect(h.runs.steps[0]!.payload).toMatchObject({
      kind: 'workflow_start',
      workflowId: 'greet',
    });
    expect(h.runs.steps[1]!.payload).toMatchObject({
      toolCallId: 'wf_hello',
      toolName: 'workflow_script',
      title: 'hello',
      args: { run: 'node scripts/hi.mjs' },
    });
    expect(h.runs.steps[2]!.payload).toMatchObject({ ok: true });
    expect(h.runs.updates.map((entry) => entry.patch['status'])).toEqual(['running', 'completed']);
    // tmp 目录已清理
    const tmp = path.join(workflowsRootDir(h.paths, BOT), '.runs', child.runId);
    expect(existsSync(tmp)).toBe(false);
  });

  it('三步流水线：script → llm（不可信包裹 + 用量记 workflow）→ tool（参数模板）', async () => {
    const h = makeHarness();
    await seed(h, 'pipeline');
    const llmRequests: Array<Parameters<AgentEngine['complete']>[0]> = [];
    h.setComplete(async (req) => {
      llmRequests.push(req);
      return {
        text: 'DRAFT-OUTPUT',
        toolCalls: [],
        usage: { input: 12, output: 4, cacheRead: 1, cacheWrite: 2, costUsd: 0.02 },
        stopReason: 'stop',
      };
    });
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const child = await h.service.createWorkflowRun({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'pipeline',
      parentRunId: TASK_IDENTITY.runId,
    });
    const progress: string[] = [];
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'pipeline',
      runId: child.runId,
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
      onProgress: (text) => progress.push(text),
      invokeTool: async (name, args): Promise<ToolResult> => {
        toolCalls.push({ name, args });
        return { ok: true, content: 'written' };
      },
    });
    expect(result).toMatchObject({ ok: true, status: 'completed', summary: 'written' });
    expect(progress).toEqual([
      '工作流步骤 1/3：collect',
      '工作流步骤 2/3：draft',
      '工作流步骤 3/3：save',
    ]);
    expect(toolCalls).toEqual([
      { name: 'write', args: { path: 'out/W01.md', content: 'DRAFT-OUTPUT' } },
    ]);
    // LLM prompt 里上一步脚本输出被包在 untrusted 里
    expect(llmRequests).toHaveLength(1);
    const prompt = llmRequests[0]!.messages[0]!.content as string;
    expect(prompt).toContain('<untrusted>');
    expect(prompt).toContain('ok:cd');
    expect(llmRequests[0]!.model).toBe('openai/gpt-x');
    expect(llmRequests[0]!.identity).toMatchObject({ loopType: 'workflow', runId: child.runId });
    expect(h.usages).toEqual([
      expect.objectContaining({
        runId: child.runId,
        loopType: 'workflow',
        provider: 'openai',
        model: 'gpt-x',
        inputTokens: 12,
        outputTokens: 4,
        cacheReadTokens: 1,
        cacheWriteTokens: 2,
        costUsd: 0.02,
      }),
    ]);
    // 1 条 workflow_start 标记 + 六个步骤（3 步 × call/result）
    expect(h.runs.steps).toHaveLength(7);
    expect(h.runs.steps[0]!.payload).toMatchObject({
      kind: 'workflow_start',
      workflowId: 'pipeline',
    });
    expect(h.runs.steps[2]!.payload).toMatchObject({ toolCallId: 'wf_collect' });
    expect(h.runs.steps[3]!.payload).toMatchObject({ toolName: 'workflow_llm' });
    expect(h.runs.steps[5]!.payload).toMatchObject({ toolName: 'write' });
  });

  it('LLM 输出按 max_chars 截断', async () => {
    const h = makeHarness();
    await seed(h, 'pipeline');
    h.setComplete(async () => ({
      text: 'x'.repeat(200),
      toolCalls: [],
      usage: null,
      stopReason: 'stop',
    }));
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'pipeline',
      runId: 'run_wf_x',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
      invokeTool: async (_name, args) => {
        const content = String(args['content'] ?? '');
        expect(content.startsWith('x'.repeat(100))).toBe(true);
        expect(content).toContain('已截断至 100 字');
        return { ok: true, content };
      },
    });
    expect(result.ok).toBe(true);
    expect(h.usages).toEqual([]);
  });

  it('未配置模型时 LLM 步骤失败并给出原因', async () => {
    const h = makeHarness();
    h.configuredModel.value = false;
    await seed(h, 'pipeline');
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'pipeline',
      runId: 'run_wf_x',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
      invokeTool: async () => ({ ok: true, content: 'x' }),
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.failedStepId).toBe('draft');
    expect(result.summary).toContain('未配置可用的内置模型');
    expect(h.runs.updates.at(-1)?.patch['status']).toBe('failed');
  });

  it('失败即停（fail-fast）：脚本非 0 退出后不跑后续步骤；错误输出脱敏并截断 2000 字', async () => {
    const h = makeHarness();
    await seed(h, 'pipeline');
    h.setExec(async () => ({
      exitCode: 2,
      stdout: 'SECRET leaked',
      stderr: 'x'.repeat(5000),
      timedOut: false,
      violations: [],
      policyApplied: true,
    }));
    let toolCalled = false;
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'pipeline',
      runId: 'run_wf_x',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
      invokeTool: async () => {
        toolCalled = true;
        return { ok: true, content: 'x' };
      },
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.failedStepId).toBe('collect');
    expect(toolCalled).toBe(false);
    expect(result.summary).not.toContain('SECRET');
    expect(result.summary).toContain('«redacted»');
    expect(result.summary.length).toBeLessThan(2600);
    // 只记录了失败步骤的 call / result
    expect(h.runs.steps).toHaveLength(2);
    expect(h.runs.steps[1]!.payload).toMatchObject({
      ok: false,
      errorCode: 'WORKFLOW_STEP_FAILED',
    });
  });

  it('tool 步骤失败 / 工具不在本轮工具面时失败', async () => {
    const h = makeHarness();
    await seed(h, 'pipeline');
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'pipeline',
      runId: 'run_wf_x',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
      invokeTool: async () => ({ ok: false, content: '写文件被拒', errorCode: 'DENIED' }),
    });
    expect(result.ok).toBe(false);
    expect(result.failedStepId).toBe('save');
    expect(result.summary).toContain('写文件被拒');
  });

  it('脚本步骤的输出转成节流的 progress 活动事件（长静默轮询不被空转守卫杀掉）', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    const progress: string[] = [];
    let sawOnOutput = false;
    h.setExec(async (req) => {
      sawOnOutput = req.onOutput !== undefined;
      // 同一瞬间多个 chunk：只发一条 progress（节流）。
      req.onOutput?.('line 1\n');
      req.onOutput?.('line 2\n');
      req.onOutput?.('line 3\n');
      // 跨过节流间隔后再输出：再加一条。
      h.clock.now += 31_000;
      req.onOutput?.('line 4\n');
      req.onOutput?.('line 5\n');
      return {
        exitCode: 0,
        stdout: 'done',
        stderr: '',
        timedOut: false,
        violations: [],
        policyApplied: true,
      };
    });
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'greet',
      inputs: { who: 'a' },
      runId: 'run_wf_x',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
      onProgress: (text) => progress.push(text),
    });
    expect(result.ok).toBe(true);
    expect(sawOnOutput).toBe(true);
    const activity = progress.filter((text) => text.includes('持续有输出'));
    expect(activity).toHaveLength(2);
    expect(progress[0]).toContain('工作流步骤 1/1');
  });

  it('脚本步骤超时不因输出活动事件失效（abort 仍触发）', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    const slow = `---
inputs: [{name: who}]
steps:
  - id: slow
    type: script
    run: node scripts/slow.mjs
    timeout_ms: 20
---
`;
    expect((await h.service.save(BOT, 'slow', slow)).ok).toBe(true);
    h.setExec(
      (req) =>
        new Promise<GatewayExecResult>((resolve) => {
          req.onOutput?.('still working\n');
          req.signal?.addEventListener('abort', () => {
            resolve({
              exitCode: null,
              stdout: '',
              stderr: '',
              timedOut: true,
              violations: [],
              policyApplied: true,
            });
          });
        }),
    );
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'slow',
      inputs: { who: 'a' },
      runId: 'run_wf_x',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.summary).toContain('超时');
  });

  it('步骤超时：abort 命令并报超时步骤', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    const slow = `---
inputs: [{name: who}]
steps:
  - id: slow
    type: script
    run: node scripts/slow.mjs
    timeout_ms: 20
---
`;
    expect((await h.service.save(BOT, 'slow', slow)).ok).toBe(true);
    h.setExec(
      (req) =>
        new Promise<GatewayExecResult>((resolve) => {
          req.signal?.addEventListener('abort', () => {
            resolve({
              exitCode: null,
              stdout: '',
              stderr: '',
              timedOut: true,
              violations: [],
              policyApplied: true,
            });
          });
        }),
    );
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'slow',
      inputs: { who: 'a' },
      runId: 'run_wf_x',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.failedStepId).toBe('slow');
    expect(result.summary).toContain('超时');
  });

  it('取消：父信号中止 → 当前步骤取消，结果 cancelled', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    const controller = new AbortController();
    h.setExec(
      (req) =>
        new Promise<GatewayExecResult>((resolve) => {
          req.signal?.addEventListener('abort', () => {
            resolve({
              exitCode: null,
              stdout: '',
              stderr: '',
              timedOut: false,
              violations: [],
              policyApplied: true,
            });
          });
        }),
    );
    const pending = h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'greet',
      inputs: { who: 'a' },
      runId: 'run_wf_x',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort('stop'), 5);
    const result = await pending;
    expect(result.status).toBe('cancelled');
    expect(result.ok).toBe(false);
    expect(h.runs.updates.at(-1)?.patch['status']).toBe('cancelled');
  });

  it('已中止的信号在开始前就取消', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    const controller = new AbortController();
    controller.abort('already');
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'greet',
      inputs: { who: 'a' },
      runId: 'run_wf_x',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: controller.signal,
    });
    expect(result.status).toBe('cancelled');
    expect(h.execs).toHaveLength(0);
  });

  it('工作流不存在 / 无效时直接失败，不执行任何步骤', async () => {
    const h = makeHarness();
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'ghost',
      runId: 'run_wf_x',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.summary).toContain('无法执行');
    expect(h.execs).toHaveLength(0);
  });

  it('输入不合法直接失败', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'greet',
      runId: 'run_wf_x',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('缺少必填输入参数');
    expect(h.execs).toHaveLength(0);
  });

  it('vars.tmp 在执行期间存在并传给脚本，结束后清理', async () => {
    const h = makeHarness();
    const flow = `---
id: tmp
steps:
  - id: inspect
    type: script
    run: node scripts/show.mjs
    args: ["{{vars.tmp}}"]
---
`;
    expect((await h.service.save(BOT, 'tmp', flow)).ok).toBe(true);
    let seenTmp = '';
    h.setExec(async (req) => {
      const match = /node scripts\/show\.mjs '?([^\s']+)'?/.exec(req.command);
      seenTmp = match?.[1] ?? '';
      expect(existsSync(seenTmp)).toBe(true);
      writeFileSync(path.join(seenTmp, 'artifact.txt'), 'x');
      return {
        exitCode: 0,
        stdout: seenTmp,
        stderr: '',
        timedOut: false,
        violations: [],
        policyApplied: true,
      };
    });
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'tmp',
      runId: 'run_wf_tmp',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    expect(seenTmp).toBe(path.join(workflowsRootDir(h.paths, BOT), '.runs', 'run_wf_tmp'));
    expect(existsSync(seenTmp)).toBe(false);
  });
});

describe('P1 步骤控制流', () => {
  it('when 假值跳过步骤（记 skipped、不执行）', async () => {
    const h = makeHarness();
    const flow = `---
id: cond
inputs:
  - name: mode
    default: "0"
steps:
  - id: first
    type: script
    run: echo one
  - id: second
    type: script
    run: echo two
    when: "{{inputs.mode}}"
  - id: third
    type: script
    run: echo three
    when: "{{inputs.mode}}"
---
`;
    expect((await h.service.save(BOT, 'cond', flow)).ok).toBe(true);
    h.setExec(async (req) => ({
      exitCode: 0,
      stdout: `ran:${req.command}`,
      stderr: '',
      timedOut: false,
      violations: [],
      policyApplied: true,
    }));
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'cond',
      runId: 'run_cond_1',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    expect(result.summary).toContain('echo one');
    expect(h.execs).toHaveLength(1);
    // second / third 的 when 都为假：各记一条 system skipped。
    const skipped = h.runs.steps.filter(
      (step) =>
        step.type === 'system' && (step.payload as { status?: string }).status === 'skipped',
    );
    expect(skipped).toHaveLength(2);
    expect(skipped.map((step) => (step.payload as { workflowStep?: string }).workflowStep)).toEqual(
      ['second', 'third'],
    );

    // mode 改为 1：三步都执行
    h.execs.length = 0;
    const result2 = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'cond',
      inputs: { mode: '1' },
      runId: 'run_cond_2',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
    });
    expect(result2.ok).toBe(true);
    expect(h.execs).toHaveLength(3);
  });

  it('on_error: continue 记录失败步骤并继续，结果标注失败步骤', async () => {
    const h = makeHarness();
    const flow = `---
id: partial
steps:
  - id: boom
    type: script
    run: echo fail-step
    on_error: continue
  - id: after
    type: script
    run: echo after-step
---
`;
    expect((await h.service.save(BOT, 'partial', flow)).ok).toBe(true);
    h.setExec(async (req) => ({
      exitCode: req.command.includes('fail-step') ? 2 : 0,
      stdout: req.command.includes('fail-step') ? '' : 'AFTER-OK',
      stderr: req.command.includes('fail-step') ? 'STDERR-SECRET' : '',
      timedOut: false,
      violations: [],
      policyApplied: true,
    }));
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'partial',
      runId: 'run_partial_1',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({
      ok: true,
      status: 'completed',
      failedSteps: ['boom'],
    });
    expect(result.summary).toContain('AFTER-OK');
    expect(result.summary).toContain('on_error: continue');
    expect(result.summary).toContain('boom');
    expect(h.execs).toHaveLength(2);
    const failedStep = h.runs.steps.find(
      (step) =>
        step.type === 'system' &&
        (step.payload as { status?: string }).status === 'failed_continued',
    );
    expect(failedStep?.payload).toMatchObject({ workflowStep: 'boom' });
  });

  it('retries：只重跑失败步骤，成功后后续步骤照常（已完成步骤不重跑）', async () => {
    const h = makeHarness();
    const flow = `---
id: retry
steps:
  - id: ok1
    type: script
    run: echo ok1
  - id: flaky
    type: script
    run: echo flaky
    retries: 2
  - id: ok2
    type: script
    run: echo ok2
---
`;
    expect((await h.service.save(BOT, 'retry', flow)).ok).toBe(true);
    let flakyCalls = 0;
    let ok1Calls = 0;
    h.setExec(async (req) => {
      if (req.command.includes('echo ok1')) ok1Calls += 1;
      if (req.command.includes('echo flaky')) {
        flakyCalls += 1;
        if (flakyCalls < 3) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `fail-${flakyCalls}`,
            timedOut: false,
            violations: [],
            policyApplied: true,
          };
        }
      }
      return {
        exitCode: 0,
        stdout: `ok:${req.command}`,
        stderr: '',
        timedOut: false,
        violations: [],
        policyApplied: true,
      };
    });
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'retry',
      runId: 'run_retry_1',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ ok: true, status: 'completed' });
    expect(ok1Calls).toBe(1);
    expect(flakyCalls).toBe(3);
    const callIds = h.runs.steps
      .filter((step) => step.type === 'tool_call')
      .map((step) => (step.payload as { toolCallId?: string }).toolCallId);
    expect(callIds).toEqual(['wf_ok1', 'wf_flaky', 'wf_flaky_r2', 'wf_flaky_r3', 'wf_ok2']);
    const retrying = h.runs.steps.filter(
      (step) =>
        step.type === 'system' && (step.payload as { status?: string }).status === 'retrying',
    );
    expect(retrying).toHaveLength(2);
  });

  it('retries 用尽后失败（默认 on_error: stop）', async () => {
    const h = makeHarness();
    const flow = `---
id: retry-fail
steps:
  - id: bad
    type: script
    run: echo bad
    retries: 1
  - id: never
    type: script
    run: echo never
---
`;
    expect((await h.service.save(BOT, 'retry-fail', flow)).ok).toBe(true);
    let badCalls = 0;
    h.setExec(async (req) => {
      if (req.command.includes('echo bad')) badCalls += 1;
      return {
        exitCode: req.command.includes('echo bad') ? 1 : 0,
        stdout: '',
        stderr: 'always-fail',
        timedOut: false,
        violations: [],
        policyApplied: true,
      };
    });
    const result = await h.service.execute({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'retry-fail',
      runId: 'run_retry_2',
      executorIdentity: TASK_IDENTITY,
      network: NETWORK,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ ok: false, status: 'failed', failedStepId: 'bad' });
    expect(badCalls).toBe(2);
    expect(h.execs.some((entry) => entry.req.command.includes('echo never'))).toBe(false);
  });
});

describe('P1 运行历史与版本快照', () => {
  it('list 附带 lastRun；history 委派 runs 查询', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    h.runs.latestRuns.set('greet', {
      runId: 'run_wf_9',
      status: 'completed',
      finishedAt: 1234,
      conversationId: CONV,
    });
    const list = await h.service.list(BOT);
    expect(list[0]!.lastRun).toEqual({
      runId: 'run_wf_9',
      status: 'completed',
      finishedAt: 1234,
      conversationId: CONV,
    });
    h.runs.history.push({
      runId: 'run_wf_9',
      taskId: 'run_task_9',
      status: 'completed',
      createdAt: 1000,
      startedAt: 1001,
      finishedAt: 1234,
      errorSummary: null,
      conversationId: CONV,
    });
    const page = await h.service.history(BOT, 'greet', { limit: 1 });
    expect(page.runs).toHaveLength(1);
    expect(page.runs[0]!.runId).toBe('run_wf_9');
    await expect(h.service.history(BOT, 'Bad_Id')).rejects.toThrow(/不合法/);
  });

  it('版本快照：保存后提交、列出 / 读取旧版本、回滚生成新版本', async () => {
    const h = makeHarness();
    const v1 = SCRIPT_FLOW;
    const v2 = SCRIPT_FLOW.replace('description: 打招呼', 'description: 打个招呼 v2');
    expect((await h.service.save(BOT, 'greet', v1)).ok).toBe(true);
    expect((await h.service.save(BOT, 'greet', v2)).ok).toBe(true);
    const versions = await h.service.versions(BOT, 'greet');
    expect(versions).toHaveLength(2);
    expect(versions[0]!.current).toBe(true);
    expect(versions[0]!.message).toBe('save greet');
    expect(versions[1]!.current).toBe(false);
    const old = await h.service.versionGet(BOT, 'greet', versions[1]!.commit);
    expect(old.content).toBe(v1);
    expect(old.createdAt).toBeGreaterThan(0);

    const restored = await h.service.restoreVersion(BOT, 'greet', versions[1]!.commit);
    expect(restored.ok).toBe(true);
    expect(restored.commit).not.toBe(versions[1]!.commit);
    const after = await h.service.get(BOT, 'greet');
    // Windows 上 libgit2 checkout 会按系统 core.autocrlf 转成 CRLF，比较前统一 EOL。
    expect(after.content.replace(/\r\n/g, '\n')).toBe(v1);
    const versionsAfter = await h.service.versions(BOT, 'greet');
    expect(versionsAfter).toHaveLength(3);
    expect(versionsAfter[0]!.message).toContain('restore greet to');
  });

  it('版本接口：不存在 commit / .git 是符号链接时拒绝（防逃逸）', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    await expect(h.service.versionGet(BOT, 'greet', 'deadbeef')).rejects.toThrow(/不存在/);
    // 把 .git 换成指向外部的符号链接 → 版本查询直接拒绝。
    const root = workflowsRootDir(h.paths, BOT);
    rmSync(path.join(root, '.git'), { recursive: true, force: true });
    const outside = path.join(h.paths.home, 'outside-git');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, path.join(root, '.git'));
    await expect(h.service.versions(BOT, 'greet')).rejects.toThrow(/符号链接|版本库/);
  });

  it('B-I4：current 唯一——回滚到旧内容后只有最新提交为 current，restore 消息用规范 oid', async () => {
    const h = makeHarness();
    expect((await h.service.save(BOT, 'greet', SCRIPT_FLOW)).ok).toBe(true);
    const v2 = SCRIPT_FLOW.replace('description: 打招呼', 'description: 打个招呼 v2');
    expect((await h.service.save(BOT, 'greet', v2)).ok).toBe(true);
    const before = await h.service.versions(BOT, 'greet');
    expect(before).toHaveLength(2);
    const restored = await h.service.restoreVersion(BOT, 'greet', before[1]!.commit);
    expect(restored.ok).toBe(true);
    const after = await h.service.versions(BOT, 'greet');
    expect(after).toHaveLength(3);
    expect(after.filter((version) => version.current)).toHaveLength(1);
    expect(after[0]!.current).toBe(true);
    expect(after[0]!.commit).toBe(restored.commit);
    expect(after[0]!.message).toBe(`restore greet to ${before[1]!.commit.slice(0, 10)}`);
    expect((await h.service.get(BOT, 'greet')).content.replace(/\r\n/g, '\n')).toBe(SCRIPT_FLOW);
  });

  it('A-I1：restoreVersion 失败可回滚——目标版本带符号链接脚本时报错，工作树保持原样', async () => {
    const h = makeHarness();
    expect((await h.service.save(BOT, 'greet', SCRIPT_FLOW)).ok).toBe(true);
    const root = workflowsRootDir(h.paths, BOT);
    const dir = workflowDirFor(h.paths, BOT, 'greet');
    const scriptsDir = path.join(dir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    writeFileSync(path.join(scriptsDir, 'hi.mjs'), 'console.log(1)\n');
    const outsideFile = path.join(h.paths.home, 'outside-secret.sh');
    writeFileSync(outsideFile, 'echo secret\n');
    // 绕过 save 的 inspectScripts，直接造一个带符号链接脚本的提交。
    symlinkSync(outsideFile, path.join(scriptsDir, 'link.sh'));
    const badCommit = await commitWorkflowsTree(root, 'bad snapshot');
    expect(badCommit).not.toBeNull();
    // 工作树恢复成有效且未提交的 v3。
    rmSync(path.join(scriptsDir, 'link.sh'));
    const v3 = SCRIPT_FLOW.replace('description: 打招呼', 'description: v3-good');
    writeFileSync(path.join(dir, 'workflow.md'), v3, 'utf8');
    await expect(h.service.restoreVersion(BOT, 'greet', badCommit!)).rejects.toThrow(/符号链接/);
    const after = await h.service.get(BOT, 'greet');
    expect(after.valid).toBe(true);
    expect(after.content).toBe(v3);
    expect(existsSync(path.join(scriptsDir, 'link.sh'))).toBe(false);
    // 备份目录不残留（.runs/ 下）。
    const runsDir = path.join(root, '.runs');
    if (existsSync(runsDir)) {
      expect(readdirSync(runsDir).filter((name) => name.startsWith('restore-backup-'))).toEqual([]);
    }
  });

  it('A-I3：并发 save 与 restoreVersion 串行——保存的内容不会被回滚覆盖', async () => {
    const h = makeHarness();
    expect((await h.service.save(BOT, 'greet', SCRIPT_FLOW)).ok).toBe(true);
    const v2 = SCRIPT_FLOW.replace('description: 打招呼', 'description: v2');
    expect((await h.service.save(BOT, 'greet', v2)).ok).toBe(true);
    const versions = await h.service.versions(BOT, 'greet');
    const v3 = SCRIPT_FLOW.replace('description: 打招呼', 'description: v3-after-restore');
    const restoring = h.service.restoreVersion(BOT, 'greet', versions[1]!.commit);
    const saving = h.service.save(BOT, 'greet', v3);
    const [restored, saved] = await Promise.all([restoring, saving]);
    expect(restored.ok).toBe(true);
    expect(saved.ok).toBe(true);
    expect((await h.service.get(BOT, 'greet')).content).toBe(v3);
  });

  it('S1：.git 是悬空符号链接时 save / delete / versions / versionGet / restoreVersion 均拒绝', async () => {
    const h = makeHarness();
    await seed(h, 'greet');
    const root = workflowsRootDir(h.paths, BOT);
    rmSync(path.join(root, '.git'), { recursive: true, force: true });
    // 悬空：目标不存在（existsSync 对它是 false）。
    symlinkSync(path.join(h.paths.home, 'dangling-target'), path.join(root, '.git'));
    const saved = await h.service.save(BOT, 'greet', SCRIPT_FLOW);
    expect(saved.ok).toBe(false);
    expect(saved.error).toMatch(/版本库|符号链接/);
    await expect(h.service.delete(BOT, 'greet')).rejects.toThrow(/版本库|符号链接/);
    await expect(h.service.versions(BOT, 'greet')).rejects.toThrow(/版本库|符号链接/);
    await expect(h.service.versionGet(BOT, 'greet', 'deadbeef')).rejects.toThrow(/版本库|符号链接/);
    await expect(h.service.restoreVersion(BOT, 'greet', 'deadbeef')).rejects.toThrow(
      /版本库|符号链接/,
    );
    // 工作流本身仍可读（未被破坏）。
    expect((await h.service.get(BOT, 'greet')).valid).toBe(true);
  });

  it('B-I1：createWorkflowRun 把 triggerReason / principalId 写进子 run', async () => {
    const h = makeHarness();
    const { runId } = await h.service.createWorkflowRun({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'greet',
      triggerReason: 'scheduled',
      principalId: 'prin_1',
    });
    expect(runId).toBe('run_wf_1');
    expect(h.runs.created[0]).toMatchObject({
      loopType: 'workflow',
      triggerReason: 'scheduled',
      principalId: 'prin_1',
    });
    await h.service.createWorkflowRun({
      botId: BOT,
      conversationId: CONV,
      workflowId: 'greet',
    });
    expect(h.runs.created[1]).toMatchObject({ triggerReason: null });
    expect(h.runs.created[1]).not.toHaveProperty('principalId');
  });
});
