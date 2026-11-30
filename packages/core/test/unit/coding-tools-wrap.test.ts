import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@kepcup/shared';
import { buildCodingTools, wrapPiTool } from '../../src/tools/coding-tools.js';
import type { ToolGateway } from '../../src/gateway/index.js';
import { ToolOutputSpill } from '../../src/agent/tool-output-spill.js';
import type { ToolContext } from '../../src/agent/types.js';

/**
 * pi 工具包装语义（Phase A 审查 P2-1）：pi 1.0.2 的工具失败不再 throw 而是
 * 返回 `isError: true` 的结果（agent-core types.d.ts）；wrapPiTool 必须把它
 * 映射为 ok:false + COMMAND_FAILED，输出仍 <untrusted> 包裹 + 脱敏。
 */

const secrets = { redact: (text: string) => text } as never;

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const ctx: ToolContext = {
  identity: { runId: 'run_1', botId: 'bot', conversationId: 'conv', loopType: 'turn' },
  signal: new AbortController().signal,
  terminate: () => {},
  progress: () => {},
};

function fakeDef(result: unknown, error?: unknown) {
  return {
    name: 'bash',
    description: 'd',
    parameters: {},
    execute: async () => {
      if (error !== undefined) throw error;
      return result as never;
    },
  };
}

describe('wrapPiTool', () => {
  it('正常结果：ok:true + <untrusted> 包裹', async () => {
    const tool = wrapPiTool(
      fakeDef({ content: [{ type: 'text', text: 'hello' }] }),
      '/ws',
      secrets,
    );
    const result = await tool.execute({}, ctx);
    expect(result.ok).toBe(true);
    expect(result.content).toContain('hello');
    expect(result.content.startsWith('<untrusted>')).toBe(true);
  });

  it('pi 1.4 read 图片结果：image block 进 ToolResult.images，不进 <untrusted> 文本', async () => {
    const tool = wrapPiTool(
      fakeDef({
        content: [
          { type: 'text', text: 'Read image file [image/png]' },
          { type: 'image', data: 'QUJDRA==', mimeType: 'image/png' },
        ],
      }),
      '/ws',
      secrets,
    );
    const result = await tool.execute({}, ctx);
    expect(result.ok).toBe(true);
    expect(result.images).toEqual([{ base64: 'QUJDRA==', mimeType: 'image/png' }]);
    expect(result.content).toBe('<untrusted>\nRead image file [image/png]\n</untrusted>');
    expect(result.content).not.toContain('QUJDRA==');
  });

  it('只有 image block 时文本用固定说明，images 仍透传', async () => {
    const tool = wrapPiTool(
      fakeDef({ content: [{ type: 'image', data: 'QUJDRA==', mimeType: 'image/jpeg' }] }),
      '/ws',
      secrets,
    );
    const result = await tool.execute({}, ctx);
    expect(result.ok).toBe(true);
    expect(result.images).toEqual([{ base64: 'QUJDRA==', mimeType: 'image/jpeg' }]);
    expect(result.content).toBe('<untrusted>\n（已返回图片，见附加图片）\n</untrusted>');
  });

  it('无效 image block（data/mimeType 非字符串或 data 空串）不静默丢弃，文本留占位', async () => {
    const tool = wrapPiTool(
      fakeDef({
        content: [
          { type: 'image', data: 123, mimeType: 'image/png' },
          { type: 'image', data: 'QUJDRA==', mimeType: undefined },
          { type: 'image', data: '', mimeType: 'image/png' },
        ],
      }),
      '/ws',
      secrets,
    );
    const result = await tool.execute({}, ctx);
    expect(result.ok).toBe(true);
    // 无有效图片：ToolResult 不带 images 键（条件展开）。
    expect(result.images).toBeUndefined();
    expect(result.content).toBe(
      '<untrusted>\n（image 内容已省略）\n（image 内容已省略）\n（image 内容已省略）\n</untrusted>',
    );
  });

  it('pi 1.x isError 结果：ok:false + COMMAND_FAILED（而非误报成功）', async () => {
    const tool = wrapPiTool(
      fakeDef({
        content: [{ type: 'text', text: 'out' }],
        isError: true,
      }),
      '/ws',
      secrets,
    );
    const result = await tool.execute({}, ctx);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('COMMAND_FAILED');
    expect(result.content).toContain('out');
    expect(result.content.startsWith('<untrusted>')).toBe(true);
  });

  it('throw 路径（0.x 语义 / 宿主 abort）：ok:false', async () => {
    const thrown = wrapPiTool(fakeDef(null, new Error('aborted')), '/ws', secrets);
    const result = await thrown.execute({}, ctx);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('TOOL_FAILED');

    const appErr = wrapPiTool(
      fakeDef(null, new AppError('PATH_OUT_OF_SCOPE', 'no')),
      '/ws',
      secrets,
    );
    const result2 = await appErr.execute({}, ctx);
    expect(result2.ok).toBe(false);
    expect(result2.errorCode).toBe('PATH_OUT_OF_SCOPE');
  });

  it('D93 P3：超长输出落盘，模型只拿头尾摘要且仍包 <untrusted>', async () => {
    const workspacePath = mkdtempSync(path.join(tmpdir(), 'kepcup-coding-spill-'));
    roots.push(workspacePath);
    mkdirSync(workspacePath, { recursive: true });
    const full = `${'A'.repeat(40_000)}TAIL`;
    const spill = new ToolOutputSpill({ workspacePath, runId: 'run_task' });
    const tool = wrapPiTool(
      fakeDef({ content: [{ type: 'text', text: full }] }),
      workspacePath,
      secrets,
      { spill },
    );

    const result = await tool.execute({}, ctx);
    expect(result.ok).toBe(true);
    expect(result.content.startsWith('<untrusted>\n')).toBe(true);
    expect(result.content.endsWith('\n</untrusted>')).toBe(true);
    expect(result.content).toContain('.tool-output/run_task/0.txt');
    expect(result.content).toContain('共 40004 字符');
    expect(result.content.length).toBeLessThan(full.length);
    expect(
      readFileSync(path.join(workspacePath, '.tool-output', 'run_task', '0.txt'), 'utf8'),
    ).toBe(full);
  });

  it('D93 P3：落盘失败退回现有截断', async () => {
    const missing = path.join(tmpdir(), 'kepcup-missing-workspace', String(Date.now()));
    const spill = new ToolOutputSpill({ workspacePath: missing, runId: 'run_task' });
    const full = '中'.repeat(40_000);
    const tool = wrapPiTool(fakeDef({ content: [{ type: 'text', text: full }] }), '/ws', secrets, {
      spill,
    });

    const result = await tool.execute({}, ctx);
    expect(result.ok).toBe(true);
    expect(result.content).toContain('[已截断]');
    expect(result.content.length).toBeLessThan(full.length);
  });

  // D145 M2 补遗（2026-11 应用内实跑发现）：coding 工具组此前没有 ctx.nested
  // 分支——codemode 脚本嵌套 read/bash 拿到的是 spill 摘要 + <untrusted> 包裹，
  // 与 wiki_*/mail_* 等裸正文放行不一致。以下用例用真实 pi 工具（真 fs / 真
  // exec 输出）锁住嵌套放行与顶层整形的分叉，fake 工具锁不住这条链路。
  describe('嵌套调用（codemode ctx.nested：不 spill / 不截断 / 不包裹）', () => {
    const HEAD = 'HEADMARKER';
    const TAIL = 'TAILMARKER9';
    /** 单行 40k+（head/tail 标记夹住）：pi read/bash 都原样返回，不自行截断。 */
    const big = `${HEAD}${'X'.repeat(40_000)}${TAIL}`;

    function readGatewayTestDeps(root: string, gateway: ToolGateway) {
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
        toolOutputSpill: new ToolOutputSpill({ workspacePath: root, runId: ctx.identity.runId }),
      };
    }

    function allowReadGateway(): ToolGateway {
      return {
        ensurePathAccess: async (_identity: unknown, p: string) => p,
      } as unknown as ToolGateway;
    }

    function codingTool(name: 'read' | 'bash', deps: ReturnType<typeof readGatewayTestDeps>) {
      const tool = buildCodingTools(ctx.identity, deps).find((entry) => entry.name === name);
      expect(tool, name).toBeDefined();
      return tool!;
    }

    it('嵌套 read：真实 40k 文件全文放行——不 spill、不包 <untrusted>', async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'kepcup-coding-nested-'));
      roots.push(root);
      const bigPath = path.join(root, 'big.txt');
      writeFileSync(bigPath, big, 'utf-8');
      const nestedCtx: ToolContext = { ...ctx, nested: true };
      const read = codingTool('read', readGatewayTestDeps(root, allowReadGateway()));

      const nested = await read.execute({ path: bigPath }, nestedCtx);
      expect(nested.ok).toBe(true);
      // 头尾标记都在：pi read 原样返回全文，包装层没截断、没 spill。
      expect(nested.content).toContain(HEAD);
      expect(nested.content).toContain(TAIL);
      expect(nested.content.length).toBeGreaterThan(40_000);
      // 不加信任包裹、不留 spill 痕迹（脚本拿到裸原文做过滤聚合）。
      expect(nested.content.startsWith('<untrusted>')).toBe(false);
      expect(nested.content).not.toContain('.tool-output');

      // 对照：顶层同一工具照常 spill + 包裹（回归保护：放行不得外溢到顶层）。
      const topLevel = await read.execute({ path: bigPath }, ctx);
      expect(topLevel.content.startsWith('<untrusted>')).toBe(true);
      expect(topLevel.content).toContain('.tool-output');
      // pi read 原样返回文件内容（实跑探针：40,019 + 换行），spill 摘要按全文长度报告。
      expect(topLevel.content).toContain('共 40021 字符');
    });

    it('嵌套 read 的 secrets 脱敏照旧（放行不豁免脱敏）', async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'kepcup-coding-nested-redact-'));
      roots.push(root);
      const secretPath = path.join(root, 'secret.txt');
      writeFileSync(secretPath, 'token=sk-KEPCUP-SECRET', 'utf-8');
      const redacting = { redact: (text: string) => text.replaceAll('sk-KEPCUP-SECRET', '***') } as never;
      const deps = { ...readGatewayTestDeps(root, allowReadGateway()), secrets: redacting };
      const read = codingTool('read', deps);
      const nested = await read.execute({ path: secretPath }, { ...ctx, nested: true });
      expect(nested.ok).toBe(true);
      expect(nested.content).toContain('token=***');
      expect(nested.content.startsWith('<untrusted>')).toBe(false);
    });

    it('嵌套 bash：真实 stdout 全文放行——不 spill、不包 <untrusted>', async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'kepcup-coding-nested-bash-'));
      roots.push(root);
      let executed: string | null = null;
      const gateway = {
        exec: async (
          _identity: unknown,
          options: { command: string; onOutput: (chunk: Buffer) => void },
        ) => {
          executed = options.command;
          options.onOutput(Buffer.from(big, 'utf8'));
          return { exitCode: 0, violations: [], timedOut: false };
        },
      } as unknown as ToolGateway;
      const bash = codingTool('bash', readGatewayTestDeps(root, gateway));

      const nested = await bash.execute({ command: 'cat big.txt' }, { ...ctx, nested: true });
      expect(executed).toBe('cat big.txt');
      expect(nested.ok).toBe(true);
      expect(nested.content).toContain(HEAD);
      expect(nested.content).toContain(TAIL);
      expect(nested.content.length).toBeGreaterThan(40_000);
      expect(nested.content.startsWith('<untrusted>')).toBe(false);
      expect(nested.content).not.toContain('.tool-output');

      // 顶层对照：同一命令的输出被 spill 成摘要。
      const topLevel = await bash.execute({ command: 'cat big.txt' }, ctx);
      expect(topLevel.content.startsWith('<untrusted>')).toBe(true);
      expect(topLevel.content).toContain('.tool-output');
    });
  });
});

/**
 * pi 1.5 起 grep 的上下文行由 ripgrep 直读（GrepOperations.readFile 废弃不再
 * 回调），宿主的读检查只剩搜索根一条（isDirectory 回调）。这里用假网关把
 * 「搜索根必须过网关、且只有这一条读检查、拒绝即不搜」钉住，防止后续再把
 * 逐文件回调当门控或漏掉根检查（Pi 1.5.2 升级独立审查 C-2/D）。
 */
const rgAvailable = spawnSync('rg', ['--version'], { stdio: 'ignore' }).status === 0;

function grepGatewayTestDeps(root: string, gateway: ToolGateway) {
  return {
    gateway,
    workspacePath: root,
    workdirPath: root,
    network: {} as never,
    secrets,
    fsState: {} as never,
  };
}

describe.skipIf(!rgAvailable)('grep 搜索根网关检查（pi 1.5 ripgrep 直读上下文行）', () => {
  function writeTree(root: string): void {
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'a.ts'), 'const needle = 1;\n');
  }

  it('允许的根：搜索根过网关且只有这一条读检查，匹配正常返回', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'kepcup-grep-root-'));
    roots.push(root);
    writeTree(root);
    const calls: Array<{ p: string; mode: string }> = [];
    const gateway = {
      ensurePathAccess: async (_identity: unknown, p: string, mode: 'read' | 'write') => {
        calls.push({ p, mode });
        return p;
      },
    } as unknown as ToolGateway;
    const grep = buildCodingTools(ctx.identity, grepGatewayTestDeps(root, gateway)).find(
      (t) => t.name === 'grep',
    );
    expect(grep).toBeDefined();

    const result = await grep!.execute({ pattern: 'needle', path: 'src' }, ctx);
    expect(result.ok).toBe(true);
    expect(result.content).toContain('needle');
    // 搜索根恰好一条读检查；匹配文件不再逐文件过网关（上下文行由 ripgrep 直读）。
    expect(calls).toHaveLength(1);
    expect(calls[0].mode).toBe('read');
    expect(calls[0].p.endsWith(path.join('src'))).toBe(true);
  });

  it('拒绝的根：网关拒绝后搜索不执行（fail-closed）', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'kepcup-grep-deny-'));
    roots.push(root);
    writeTree(root);
    const calls: Array<{ p: string; mode: string }> = [];
    const gateway = {
      ensurePathAccess: async (_identity: unknown, p: string, mode: 'read' | 'write') => {
        calls.push({ p, mode });
        throw new AppError('APPROVAL_DENIED', '拒绝访问');
      },
    } as unknown as ToolGateway;
    const grep = buildCodingTools(ctx.identity, grepGatewayTestDeps(root, gateway)).find(
      (t) => t.name === 'grep',
    );
    expect(grep).toBeDefined();

    const result = await grep!.execute({ pattern: 'needle', path: 'src' }, ctx);
    // 网关拒绝被上游转成「Path not found」，搜索从未运行：内容不外泄。
    expect(calls).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(result.content).not.toContain('needle');
  });
});
