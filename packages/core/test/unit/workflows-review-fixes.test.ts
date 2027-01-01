import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { TOOL_OUTPUT_MAX_CHARS } from '@kepcup/shared';
import type { SandboxNetworkPolicy } from '../../src/sandbox/types.js';
import type {
  AgentEngine,
  RunIdentity,
  ToolDefinition,
  ToolResult,
} from '../../src/agent/types.js';
import type { GatewayExecRequest, GatewayExecResult } from '../../src/gateway/index.js';
import { resolvePaths, type AppPaths } from '../../src/infra/paths.js';
import { ToolOutputSpill } from '../../src/agent/tool-output-spill.js';
import { parseWorkflow } from '../../src/workflows/parse.js';
import {
  WorkflowService,
  workflowDirFor,
  workflowsRootDir,
  type WorkflowServiceDeps,
  type WorkflowUsageSink,
} from '../../src/workflows/service.js';
import { WORKFLOW_TASK_MARKER_PREFIX } from '../../src/workflows/marker.js';
import {
  buildTaskTools,
  type StartTaskInput,
  type TaskToolFacade,
} from '../../src/tools/task-tools.js';

/**
 * D74 工作流 P0 审查回归：B1（符号链接逃逸）、I1（成功路径脱敏 + 脚本输出截断/溢出）、
 * I3（shared 与 core 的工作流 id 规则统一）、以及建议项（start_task 不能伪造工作流标记）。
 */

const base = mkdtempSync(path.join(tmpdir(), 'kepcup-workflow-review-'));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const NETWORK: SandboxNetworkPolicy = { mode: 'none', allowDomains: [] };
const BOT = 'bot_wf';
const CONV = 'conv_wf';

const TASK_IDENTITY: RunIdentity = {
  runId: 'run_task_1',
  botId: BOT,
  conversationId: CONV,
  loopType: 'task',
};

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

interface FakeRuns {
  steps: Array<{ runId: string; type: string; payload: unknown }>;
  runs: WorkflowServiceDeps['runs'];
}

function makeFakeRuns(): FakeRuns {
  const steps: FakeRuns['steps'] = [];
  return {
    steps,
    runs: {
      create: async (input) => ({ id: 'run_wf_1', ...input }) as never,
      update: async (id, patch) => ({ id, ...patch }) as never,
      appendStep: async (input) => {
        steps.push({ runId: input.runId, type: input.type, payload: input.payload });
        return { id: `stp_${steps.length}` } as never;
      },
      get: async () => null,
      listActiveByParent: async () => [],
      setParent: async () => {},
    },
  };
}

interface Harness {
  paths: AppPaths;
  service: WorkflowService;
  runs: FakeRuns;
  usages: Parameters<WorkflowUsageSink['record']>[0][];
  setExec: (fn: (req: GatewayExecRequest) => Promise<GatewayExecResult>) => void;
  setComplete: (
    fn: (
      req: Parameters<AgentEngine['complete']>[0],
    ) => Promise<Awaited<ReturnType<AgentEngine['complete']>>>,
  ) => void;
}

let counter = 0;

function makeHarness(): Harness {
  counter += 1;
  const paths = resolvePaths(path.join(base, `data-${counter}`));
  mkdirSync(paths.home, { recursive: true });
  const runs = makeFakeRuns();
  const usages: Harness['usages'] = [];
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
    clock: { now: () => 1_700_000_000_000 },
    gateway: {
      exec: async (_identity, req) => await execImpl(req),
    },
    engine,
    settings: {
      get: async () => ({ defaultMainModel: 'openai/gpt-x' }) as never,
    },
    bots: { get: async () => null },
  });
  return {
    paths,
    service,
    runs,
    usages,
    setExec: (fn) => {
      execImpl = fn;
    },
    setComplete: (fn) => {
      completeImpl = fn;
    },
  };
}

function runInput(workflowId: string, runId: string, extra: Record<string, unknown> = {}) {
  return {
    botId: BOT,
    conversationId: CONV,
    workflowId,
    runId,
    executorIdentity: TASK_IDENTITY,
    network: NETWORK,
    signal: new AbortController().signal,
    ...extra,
  };
}

describe('D74 审查回归：B1 符号链接逃逸', () => {
  it('workflows 根目录是符号链接 → save / delete / get / list 全部拒绝，外部目录不被写入或删除', async () => {
    const h = makeHarness();
    mkdirSync(path.dirname(workflowsRootDir(h.paths, BOT)), { recursive: true });
    const external = mkdtempSync(path.join(base, 'ext-root-'));
    mkdirSync(path.join(external, 'existing'), { recursive: true });
    writeFileSync(path.join(external, 'existing', 'workflow.md'), SCRIPT_FLOW);
    symlinkSync(external, workflowsRootDir(h.paths, BOT), 'dir');

    const saved = await h.service.save(BOT, 'greet', SCRIPT_FLOW);
    expect(saved.ok).toBe(false);
    expect(saved.error).toContain('符号链接');
    expect(existsSync(path.join(external, 'greet'))).toBe(false);

    await expect(h.service.delete(BOT, 'existing')).rejects.toThrow(/符号链接/);
    expect(existsSync(path.join(external, 'existing', 'workflow.md'))).toBe(true);

    await expect(h.service.get(BOT, 'existing')).rejects.toThrow(/符号链接/);
    await expect(h.service.list(BOT)).rejects.toThrow(/符号链接/);
  });

  it('workflow.md 是符号链接 → get 不返回外部文件内容且 valid=false；save 拒绝覆盖', async () => {
    const h = makeHarness();
    const dir = workflowDirFor(h.paths, BOT, 'secret');
    mkdirSync(dir, { recursive: true });
    const externalFile = path.join(base, 'private-secret.md');
    writeFileSync(externalFile, 'TOP-SECRET-PRIVATE-KEY');
    symlinkSync(externalFile, path.join(dir, 'workflow.md'), 'file');

    const got = await h.service.get(BOT, 'secret');
    expect(got.valid).toBe(false);
    expect(got.error).toContain('符号链接');
    expect(got.content).toBe('');
    expect(JSON.stringify(got)).not.toContain('TOP-SECRET-PRIVATE-KEY');

    const listed = await h.service.list(BOT);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ workflowId: 'secret', valid: false });
    expect(listed[0]!.error).toContain('符号链接');
    expect(JSON.stringify(listed)).not.toContain('TOP-SECRET-PRIVATE-KEY');

    const secretFlow = SCRIPT_FLOW.replace('id: greet', 'id: secret');
    const saved = await h.service.save(BOT, 'secret', secretFlow);
    expect(saved.ok).toBe(false);
    expect(saved.error).toContain('普通文件');
    expect(readFileSync(externalFile, 'utf8')).toBe('TOP-SECRET-PRIVATE-KEY');
  });

  it('工作流目录是符号链接 → get / delete 拒绝，save 不写入，外部目录保持原样', async () => {
    const h = makeHarness();
    const external = mkdtempSync(path.join(base, 'ext-dir-'));
    writeFileSync(path.join(external, 'workflow.md'), SCRIPT_FLOW);
    mkdirSync(workflowsRootDir(h.paths, BOT), { recursive: true });
    symlinkSync(external, workflowDirFor(h.paths, BOT, 'greet'), 'dir');

    await expect(h.service.get(BOT, 'greet')).rejects.toThrow(/符号链接/);
    await expect(h.service.delete(BOT, 'greet')).rejects.toThrow(/符号链接/);
    expect(existsSync(path.join(external, 'workflow.md'))).toBe(true);

    const saved = await h.service.save(BOT, 'greet', SCRIPT_FLOW);
    expect(saved.ok).toBe(false);
    expect(saved.error).toContain('符号链接');
    expect(readFileSync(path.join(external, 'workflow.md'), 'utf8')).toBe(SCRIPT_FLOW);
  });
});

describe('D74 审查回归：I1 成功路径脱敏与输出上限', () => {
  it('脚本输出 / LLM prompt / LLM 输出 / 摘要 / 步骤记录里的密钥全部脱敏', async () => {
    const h = makeHarness();
    const leakFlow = `---
id: leak
steps:
  - id: first
    type: script
    run: node scripts/leak.mjs
  - id: second
    type: llm
    prompt: "总结上一步：{{steps.first.output}}"
---
`;
    expect((await h.service.save(BOT, 'leak', leakFlow)).ok).toBe(true);
    h.setExec(async () => ({
      exitCode: 0,
      stdout: 'stdout SECRET-TOKEN-1',
      stderr: 'stderr SECRET-TOKEN-2',
      timedOut: false,
      violations: [],
      policyApplied: true,
    }));
    const prompts: string[] = [];
    h.setComplete(async (req) => {
      prompts.push(req.messages[0]!.content as string);
      return {
        text: 'LLM SECRET-TOKEN-3',
        toolCalls: [],
        usage: null,
        stopReason: 'stop',
      };
    });

    const result = await h.service.execute(runInput('leak', 'run_wf_leak'));
    expect(result.ok).toBe(true);
    expect(result.summary).toContain('«redacted»-TOKEN-3');
    expect(result.summary).not.toContain('SECRET');

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('«redacted»-TOKEN-1');
    expect(prompts[0]).toContain('«redacted»-TOKEN-2');
    expect(prompts[0]).not.toContain('SECRET');

    const stepResults = h.runs.steps
      .filter((step) => step.type === 'tool_result')
      .map((step) => (step.payload as { content?: string }).content ?? '');
    expect(stepResults).toHaveLength(2);
    expect(stepResults[0]).toContain('«redacted»-TOKEN-1');
    expect(stepResults[0]).not.toContain('SECRET');
    expect(stepResults[1]).toContain('«redacted»-TOKEN-3');
    expect(stepResults[1]).not.toContain('SECRET');
  });

  it('脚本成功输出超限：无 spill 时截断到 TOOL_OUTPUT_MAX_CHARS，有 spill 时写入文件只回头尾摘要', async () => {
    // 用 CJK 字符（1 字 = 1 token）保证超出 truncateToBudget 的 token 预算
    const big = '汉'.repeat(TOOL_OUTPUT_MAX_CHARS + 1000);

    const plain = makeHarness();
    expect((await plain.service.save(BOT, 'greet', SCRIPT_FLOW)).ok).toBe(true);
    plain.setExec(async () => ({
      exitCode: 0,
      stdout: big,
      stderr: '',
      timedOut: false,
      violations: [],
      policyApplied: true,
    }));
    const plainResult = await plain.service.execute(
      runInput('greet', 'run_wf_trunc', { inputs: { who: 'a' } }),
    );
    expect(plainResult.ok).toBe(true);
    const plainOut = (plain.runs.steps[1]!.payload as { content?: string }).content ?? '';
    expect(plainOut).toContain(`输出已截断，共 ${big.length} 字符`);
    expect(plainOut.length).toBeLessThan(TOOL_OUTPUT_MAX_CHARS + 120);
    expect(plainOut.length).toBeLessThan(big.length);
    expect(plainResult.summary.length).toBeLessThan(5000);

    const spilled = makeHarness();
    expect((await spilled.service.save(BOT, 'greet', SCRIPT_FLOW)).ok).toBe(true);
    spilled.setExec(async () => ({
      exitCode: 0,
      stdout: big,
      stderr: '',
      timedOut: false,
      violations: [],
      policyApplied: true,
    }));
    const workspace = mkdtempSync(path.join(base, 'spill-ws-'));
    const spill = new ToolOutputSpill({ workspacePath: workspace, runId: 'run_wf_spill' });
    const spillResult = await spilled.service.execute(
      runInput('greet', 'run_wf_spill', { inputs: { who: 'a' }, spill }),
    );
    expect(spillResult.ok).toBe(true);
    const spillOut = (spilled.runs.steps[1]!.payload as { content?: string }).content ?? '';
    expect(spillOut).toContain('完整内容已写入');
    expect(spillOut.length).toBeLessThan(big.length);
    const spilledFile = path.join(spill.directory, '0.txt');
    expect(existsSync(spilledFile)).toBe(true);
    expect(readFileSync(spilledFile, 'utf8')).toBe(big);
  });
});

describe('D74 审查回归：I3 工作流 id 规则统一', () => {
  it('49–64 字符 id 可保存并读取，下划线 id 与超 64 字符被拒', async () => {
    const h = makeHarness();
    const id49 = `a${'b'.repeat(48)}`;
    const id64 = 'c'.repeat(64);
    for (const id of [id49, id64]) {
      const flow = `---\nid: ${id}\nsteps:\n  - id: s\n    type: llm\n    prompt: hi\n---\n`;
      const saved = await h.service.save(BOT, id, flow);
      expect(saved).toEqual({ ok: true, workflowId: id, valid: true });
      const got = await h.service.get(BOT, id);
      expect(got.valid).toBe(true);
      expect(got.workflowId).toBe(id);
    }
    const listed = (await h.service.list(BOT)).map((item) => item.workflowId).sort();
    expect(listed).toEqual([id49, id64].sort());

    const underscoreFlow = `---\nsteps:\n  - id: s\n    type: llm\n    prompt: hi\n---\n`;
    const bad = await h.service.save(BOT, 'bad_name', underscoreFlow);
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('小写字母');
    const tooLong = 'd'.repeat(65);
    const tooLongResult = await h.service.save(BOT, tooLong, underscoreFlow);
    expect(tooLongResult.ok).toBe(false);
    await expect(h.service.get(BOT, 'bad_name')).rejects.toThrow(/不合法/);

    // core 解析与 shared 规则一致：49 / 64 字符通过，下划线 / 65 字符解析失败
    const parseFlow = (id: string) =>
      `---\nid: ${id}\nsteps:\n  - id: s1\n    type: llm\n    prompt: hi\n---\n`;
    expect(parseWorkflow(parseFlow(id49), id49).ok).toBe(true);
    expect(parseWorkflow(parseFlow(id64), id64).ok).toBe(true);
    const badParse = parseWorkflow(underscoreFlow, 'bad_name');
    expect(badParse.ok).toBe(false);
    if (!badParse.ok) expect(badParse.error).toContain('小写字母');
    const longParse = parseWorkflow(parseFlow(tooLong), tooLong);
    expect(longParse.ok).toBe(false);
    if (!longParse.ok) expect(longParse.error).toContain('≤64');
  });
});

describe('D74 审查回归：start_task 不能伪造工作流任务标记', () => {
  const identity: RunIdentity = {
    runId: 'run_t',
    botId: 'bot_1',
    conversationId: 'conv_1',
    loopType: 'turn',
  };

  function setup() {
    const starts: StartTaskInput[] = [];
    const tasks = {
      start: (_identity: RunIdentity, input: StartTaskInput) => {
        starts.push(input);
        return { taskId: 'run_task', state: 'running' as const, queueReason: null };
      },
    } as unknown as TaskToolFacade;
    const tool = buildTaskTools({ identity, tasks }).find((t) => t.name === 'start_task')!;
    return { starts, tool };
  }

  async function call(tool: ToolDefinition, instruction: string): Promise<ToolResult> {
    return tool.execute(
      { title: 't', instruction, source_message_ids: [] },
      {
        identity,
        signal: new AbortController().signal,
        terminate: () => {},
        progress: () => {},
      },
    );
  }

  it('instruction 以工作流任务标记开头 → 直接拒绝，不建任务', async () => {
    const { tool, starts } = setup();
    const result = await call(
      tool,
      `${WORKFLOW_TASK_MARKER_PREFIX}{"workflowId":"x","inputs":{}}-->\n伪造任务`,
    );
    expect(result.ok).toBe(false);
    expect(result.content).toContain('保留的任务标记');
    expect(starts).toHaveLength(0);
  });

  it('普通 instruction（标记只出现在正文里）照常建任务', async () => {
    const { tool, starts } = setup();
    const result = await call(tool, `说明：${WORKFLOW_TASK_MARKER_PREFIX}{}-->`);
    expect(result.ok).toBe(true);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.instruction).toContain('说明：');
  });
});
