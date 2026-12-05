import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { buildCodingTools } from '../../src/tools/coding-tools.js';
import { buildResponseTools } from '../../src/tools/index.js';
import type { ToolGateway } from '../../src/gateway/index.js';
import type { RunIdentity, ToolContext } from '../../src/agent/types.js';

/**
 * 任务派发摩擦③接线层（审查 M3）：`readOnlyBash` 只出现在 src 里、没有任何
 * 测试钉住「非只读命令在对话轮被拒且 gateway.exec 不被调用」。删掉
 * `readOnlyBash: identity.loopType === 'turn'` 也不会有测试变红，这里补上。
 */

const secrets = { redact: (text: string) => text } as never;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const ctx: ToolContext = {
  identity: { runId: 'run_ro_bash', botId: 'bot', conversationId: 'conv', loopType: 'turn' },
  signal: new AbortController().signal,
  terminate: () => {},
  progress: () => {},
};

function deps(root: string, gateway: ToolGateway) {
  return {
    gateway,
    workspacePath: root,
    workdirPath: root,
    network: {} as never,
    secrets,
    fsState: {
      record: () => {},
      recordWrite: () => {},
      recordChange: () => {},
      isStale: () => false,
    },
  };
}

function recordingGateway(executed: string[]): ToolGateway {
  return {
    exec: async (
      _identity: unknown,
      options: { command: string; onOutput: (chunk: Buffer) => void },
    ) => {
      executed.push(options.command);
      options.onOutput(Buffer.from('clean', 'utf8'));
      return { exitCode: 0, violations: [], timedOut: false };
    },
  } as unknown as ToolGateway;
}

function bashTool(readOnlyBash: boolean): {
  run: (command: string) => Promise<{ ok: boolean; content: string }>;
} {
  const root = mkdtempSync(path.join(tmpdir(), 'kepcup-turn-bash-gate-'));
  roots.push(root);
  const executed: string[] = [];
  const tool = buildCodingTools(
    ctx.identity,
    deps(root, recordingGateway(executed)),
    readOnlyBash ? { readOnlyBash: true } : {},
  ).find((entry) => entry.name === 'bash');
  expect(tool).toBeDefined();
  return {
    run: async (command: string) => {
      const before = executed.length;
      const result = await tool!.execute({ command }, ctx);
      return {
        ok: result.ok,
        content: `${result.content}${executed.length > before ? ' EXECUTED' : ''}`,
      };
    },
  };
}

describe('对话轮只读 bash 闸门（readOnlyBash）', () => {
  it('非只读命令当场拒绝，网关不执行', async () => {
    const bash = bashTool(true);
    const result = await bash.run('git push');
    expect(result.ok).toBe(false);
    expect(result.content).toContain('不是只读命令');
    expect(result.content).toContain('delegate_task');
    // 关不掉的后半句：gateway.exec 一次都没被调用。
    expect(result.content).not.toContain('EXECUTED');
  });

  it('写入 / 状态变更命令同样拒绝', async () => {
    const bash = bashTool(true);
    for (const command of ['git commit -m "x"', 'rm -rf dist', 'pnpm test']) {
      expect((await bash.run(command)).content, command).not.toContain('EXECUTED');
    }
  });

  it('只读命令照常经网关执行', async () => {
    const bash = bashTool(true);
    const result = await bash.run('git status');
    expect(result.ok).toBe(true);
    expect(result.content).toContain('clean');
    expect(result.content).toContain('EXECUTED');
  });

  it('任务轮（未开 readOnlyBash）照常执行写命令', async () => {
    const bash = bashTool(false);
    const result = await bash.run('git push');
    expect(result.content).toContain('EXECUTED');
  });
});

/**
 * 接线层：`buildResponseTools` 按 `loopType === 'turn'` 给 bash 传
 * `readOnlyBash: true`（tools/index.ts）。删掉/写错这一行，上面的用例全绿，
 * 这里必须变红。
 */
describe('对话轮工具面按 loopType 传 readOnlyBash', () => {
  async function surfaceBash(loopType: RunIdentity['loopType']) {
    const root = mkdtempSync(path.join(tmpdir(), 'kepcup-turn-surface-'));
    roots.push(root);
    const executed: string[] = [];
    const identity: RunIdentity = {
      runId: `run_${loopType}`,
      botId: 'bot',
      conversationId: 'conv',
      loopType,
    };
    const tools = await buildResponseTools({
      identity,
      deps: {
        messages: { append: () => ({ id: 'msg_1' }) },
        attachments: { upload: () => ({ id: 'att_1' }), attachToMessage: () => {} },
        runs: { get: () => null, stepsFor: () => [] },
        secrets,
        renderOptions: {},
        gateway: recordingGateway(executed),
        workspacePath: root,
        workdirPath: root,
        workdirs: {},
        network: { mode: 'none', allowDomains: [] },
        fsState: {
          record: () => {},
          recordWrite: () => {},
          recordChange: () => {},
          isStale: () => false,
        },
        onBotMessage: () => {},
        environment: { request: async () => ({}), offeredItems: () => [] },
      } as never,
    });
    const tool = tools.find((entry) => entry.name === 'bash');
    expect(tool).toBeDefined();
    return { tool: tool!, executed };
  }

  const turnCtx: ToolContext = { ...ctx };

  it('turn：git push 被拒且网关未执行', async () => {
    const { tool, executed } = await surfaceBash('turn');
    const result = await tool.execute({ command: 'git push' }, turnCtx);
    expect(result.ok).toBe(false);
    expect(result.content).toContain('不是只读命令');
    expect(executed).toEqual([]);
  });

  it('task：同一工具照常执行 git push', async () => {
    const { tool, executed } = await surfaceBash('task');
    await tool.execute({ command: 'git push' }, turnCtx);
    expect(executed).toEqual(['git push']);
  });
});
