import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { WORKFLOW_IMPORT_CONFLICT_REASON } from '@kepcup/shared';
import { resolvePaths, type AppPaths } from '../../src/infra/paths.js';
import {
  WorkflowService,
  workflowDirFor,
  workflowsRootDir,
  type WorkflowServiceDeps,
} from '../../src/workflows/service.js';
import { bindWorkflowsMethods } from '../../src/rpc/workflows-bindings.js';
import type { CoreServices } from '../../src/start.js';

/**
 * `workflows.duplicate`（桌面端「另存为新工作流」：连同 scripts/ 一起复制为新 id）——
 * 服务层与 RPC 绑定（2027-01-02）。
 */

const base = mkdtempSync(path.join(tmpdir(), 'kepcup-workflow-duplicate-'));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const BOT = 'bot_wf_dup';
let counter = 0;

function makeService(): { service: WorkflowService; paths: AppPaths } {
  counter += 1;
  const paths = resolvePaths(path.join(base, `data-${counter}`));
  mkdirSync(paths.home, { recursive: true });
  const runs: WorkflowServiceDeps['runs'] = {
    create: async (input) => ({ id: 'run_1', ...input }) as never,
    update: async (id, patch) => ({ id, ...patch }) as never,
    appendStep: async () => ({ id: 'stp_1' }) as never,
    get: async () => null,
    listActiveByParent: async () => [],
    setParent: async () => {},
  };
  const service = new WorkflowService({
    paths,
    runs,
    clock: { now: () => 1_700_000_000_000 },
  });
  return { service, paths };
}

const FLOW = `---
id: report
name: 周报
description: 生成周报
tags:
  - 报表
  - 周报
inputs:
  - name: week
    required: true
steps:
  - id: collect
    type: script
    run: node scripts/collect.mjs
    args: ["{{inputs.week}}"]
---
`;

/** 写定义 + scripts 文件（含子目录与可执行位）到工作流目录并保存（save 会带版本快照）。 */
async function seedFlow(
  h: { service: WorkflowService; paths: AppPaths },
  workflowId = 'report',
): Promise<void> {
  const dir = workflowDirFor(h.paths, BOT, workflowId);
  mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
  writeFileSync(path.join(dir, 'scripts', 'collect.mjs'), 'console.log("collect")\n');
  writeFileSync(path.join(dir, 'scripts', 'lib', 'util.mjs'), 'export const x = 1;\n');
  chmodSync(path.join(dir, 'scripts', 'collect.mjs'), 0o755);
  const saved = await h.service.save(
    BOT,
    workflowId,
    FLOW.replace('id: report', `id: ${workflowId}`),
  );
  expect(saved.ok).toBe(true);
}

interface ErrorLike {
  code?: string;
  message?: string;
  details?: unknown;
}

async function errorOf(promise: Promise<unknown>): Promise<ErrorLike | null> {
  return await promise.then(
    () => null,
    (error: unknown) => error as ErrorLike,
  );
}

describe('workflows.duplicate（另存为新工作流：复制 workflow.md + scripts/）', () => {
  it('复制 workflow.md（改写 id）与 scripts（含子目录与可执行位）为新 id，源不变、新 id 版本历史从零开始', async () => {
    const h = makeService();
    await seedFlow(h);
    const sourceVersions = await h.service.versions(BOT, 'report');

    const result = await h.service.duplicate(BOT, 'report', 'report-copy');
    expect(result).toEqual({
      workflowId: 'report-copy',
      name: '周报',
      scripts: ['scripts/collect.mjs', 'scripts/lib/util.mjs'],
    });

    const copied = await h.service.get(BOT, 'report-copy');
    expect(copied.valid).toBe(true);
    expect(copied.content).toContain('id: report-copy');
    expect(copied.content).not.toMatch(/^id: report$/m);
    expect(copied.scripts).toEqual(['collect.mjs', 'lib/util.mjs']);
    expect(copied.tags).toEqual(['报表', '周报']);

    const copyDir = workflowDirFor(h.paths, BOT, 'report-copy');
    expect(readFileSync(path.join(copyDir, 'scripts', 'collect.mjs'), 'utf8')).toBe(
      'console.log("collect")\n',
    );
    expect(readFileSync(path.join(copyDir, 'scripts', 'lib', 'util.mjs'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
    // 可执行位只在 POSIX 有意义（Windows NTFS 不存 mode 位，statSync 读到的恒为 0）。
    if (process.platform !== 'win32') {
      expect(statSync(path.join(copyDir, 'scripts', 'collect.mjs')).mode & 0o111).not.toBe(0);
    }

    // 源工作流本身与它的版本历史都不受影响。
    expect(
      readFileSync(path.join(workflowDirFor(h.paths, BOT, 'report'), 'workflow.md'), 'utf8'),
    ).toBe(FLOW);
    expect((await h.service.get(BOT, 'report')).scripts).toEqual(['collect.mjs', 'lib/util.mjs']);
    expect(await h.service.versions(BOT, 'report')).toEqual(sourceVersions);

    // 新工作流只有「另存」这一条版本快照（不共享源版本历史）。
    const copiedVersions = await h.service.versions(BOT, 'report-copy');
    expect(copiedVersions).toHaveLength(1);
    expect(copiedVersions[0]!.current).toBe(true);
    expect(copiedVersions[0]!.message).toContain('report-copy');
  });

  it('content 覆盖（编辑中的草稿）：用传入的 workflow.md 并改写 frontmatter id，scripts 仍从源复制', async () => {
    const h = makeService();
    await seedFlow(h);
    const draft = FLOW.replace('name: 周报', 'name: 新周报（草稿）');
    const result = await h.service.duplicate(BOT, 'report', 'report-copy', draft);
    expect(result.name).toBe('新周报（草稿）');
    const copied = await h.service.get(BOT, 'report-copy');
    expect(copied.content).toContain('id: report-copy');
    expect(copied.content).toContain('name: 新周报（草稿）');
    expect(copied.scripts).toEqual(['collect.mjs', 'lib/util.mjs']);
    // 草稿只写进新工作流，源不变。
    expect(
      readFileSync(path.join(workflowDirFor(h.paths, BOT, 'report'), 'workflow.md'), 'utf8'),
    ).toBe(FLOW);
  });

  it('源无效但草稿有效：传入 content 时放宽源定义校验，用草稿内容 + 源 scripts 另存成功；源 scripts 仍须安全可读', async () => {
    const h = makeService();
    const srcDir = workflowDirFor(h.paths, BOT, 'broken');
    mkdirSync(path.join(srcDir, 'scripts'), { recursive: true });
    writeFileSync(path.join(srcDir, 'scripts', 'collect.mjs'), 'console.log("collect")\n');
    // 源 frontmatter 无 steps，解析失败（#loadParsed 返回 ok:false）。
    writeFileSync(path.join(srcDir, 'workflow.md'), '---\nsteps: []\n---\n');

    const draft = FLOW.replace('id: report', 'id: broken');
    const result = await h.service.duplicate(BOT, 'broken', 'broken-copy', draft);
    expect(result).toEqual({
      workflowId: 'broken-copy',
      name: '周报',
      scripts: ['scripts/collect.mjs'],
    });
    const copied = await h.service.get(BOT, 'broken-copy');
    expect(copied.valid).toBe(true);
    expect(copied.content).toContain('id: broken-copy');
    expect(copied.scripts).toEqual(['collect.mjs']);
    // 源工作流本身仍保持无效，不被草稿覆盖。
    expect((await h.service.get(BOT, 'broken')).valid).toBe(false);

    // 源 scripts 里有符号链接：即使传了草稿仍拒绝，不建新目录。
    symlinkSync('/etc/hosts', path.join(srcDir, 'scripts', 'leak.mjs'));
    const linked = await errorOf(h.service.duplicate(BOT, 'broken', 'broken-copy-2', draft));
    expect(linked).toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('符号链接'),
    });
    expect(existsSync(workflowDirFor(h.paths, BOT, 'broken-copy-2'))).toBe(false);
  });

  it('源 frontmatter 无 id：按目录名兜底，另存改写为新 id', async () => {
    const h = makeService();
    const srcDir = workflowDirFor(h.paths, BOT, 'no-id');
    mkdirSync(path.join(srcDir, 'scripts'), { recursive: true });
    writeFileSync(path.join(srcDir, 'scripts', 'run.mjs'), 'console.log("x")\n');
    writeFileSync(
      path.join(srcDir, 'workflow.md'),
      '---\nname: 无 id 流程\nsteps:\n  - id: run\n    type: script\n    run: node scripts/run.mjs\n---\n',
    );
    const result = await h.service.duplicate(BOT, 'no-id', 'no-id-copy');
    expect(result).toEqual({
      workflowId: 'no-id-copy',
      name: '无 id 流程',
      scripts: ['scripts/run.mjs'],
    });
    const copied = await h.service.get(BOT, 'no-id-copy');
    expect(copied.valid).toBe(true);
    expect(copied.workflowId).toBe('no-id-copy');
    expect(copied.content).not.toMatch(/^id:/m);
    expect(copied.scripts).toEqual(['run.mjs']);
  });

  it('只复制 workflow.md 与 scripts/：源目录里的其他文件不带走', async () => {
    const h = makeService();
    await seedFlow(h);
    const srcDir = workflowDirFor(h.paths, BOT, 'report');
    writeFileSync(path.join(srcDir, 'notes.txt'), 'stray');
    mkdirSync(path.join(srcDir, 'drafts'), { recursive: true });
    writeFileSync(path.join(srcDir, 'drafts', 'x.md'), 'stray');
    await h.service.duplicate(BOT, 'report', 'report-copy');
    const copyDir = workflowDirFor(h.paths, BOT, 'report-copy');
    expect(readdirSync(copyDir).sort()).toEqual(['scripts', 'workflow.md']);
    expect(existsSync(path.join(copyDir, 'notes.txt'))).toBe(false);
    expect(existsSync(path.join(copyDir, 'drafts'))).toBe(false);
  });

  it('目标已存在拒绝并带结构化标记（details.reason = workflow_exists）；同 id / 非法 id / 源不存在 / 源无效各自拒绝', async () => {
    const h = makeService();
    await seedFlow(h);
    await seedFlow(h, 'other');

    const conflict = await errorOf(h.service.duplicate(BOT, 'report', 'other'));
    expect(conflict).toMatchObject({
      code: 'INVALID_INPUT',
      details: { reason: WORKFLOW_IMPORT_CONFLICT_REASON, workflowId: 'other' },
    });
    // 目标工作流原样未动。
    expect(
      readFileSync(path.join(workflowDirFor(h.paths, BOT, 'other'), 'workflow.md'), 'utf8'),
    ).toContain('id: other');

    // 悬空符号链接占着目标路径：同样视为已存在，不沿它写到工作流根目录之外。
    const outside = path.join(base, 'outside-target');
    symlinkSync(outside, workflowDirFor(h.paths, BOT, 'dangling-copy'));
    const dangling = await errorOf(h.service.duplicate(BOT, 'report', 'dangling-copy'));
    expect(dangling).toMatchObject({
      code: 'INVALID_INPUT',
      details: { reason: WORKFLOW_IMPORT_CONFLICT_REASON, workflowId: 'dangling-copy' },
    });
    expect(existsSync(outside)).toBe(false);

    const self = await errorOf(h.service.duplicate(BOT, 'report', 'report'));
    expect(self).toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('自身') });

    const badId = await errorOf(h.service.duplicate(BOT, 'report', 'Bad_Id'));
    expect(badId).toMatchObject({ code: 'INVALID_INPUT' });

    const missing = await errorOf(h.service.duplicate(BOT, 'nope', 'nope-copy'));
    expect(missing).toMatchObject({ code: 'NOT_FOUND' });
    expect(existsSync(workflowDirFor(h.paths, BOT, 'nope-copy'))).toBe(false);

    const brokenDir = workflowDirFor(h.paths, BOT, 'broken');
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(path.join(brokenDir, 'workflow.md'), '---\nsteps: []\n---\n');
    const broken = await errorOf(h.service.duplicate(BOT, 'broken', 'broken-copy'));
    expect(broken).toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('不可用'),
    });
    expect(existsSync(workflowDirFor(h.paths, BOT, 'broken-copy'))).toBe(false);
  });

  it('草稿内容不合法拒绝（不建新目录）；scripts 里的符号链接拒绝', async () => {
    const h = makeService();
    await seedFlow(h);
    const badDraft = FLOW.replace('    type: script', '    type: nope');
    const invalid = await errorOf(h.service.duplicate(BOT, 'report', 'report-copy', badDraft));
    expect(invalid).toMatchObject({ code: 'INVALID_INPUT' });
    expect(existsSync(workflowDirFor(h.paths, BOT, 'report-copy'))).toBe(false);

    symlinkSync(
      '/etc/hosts',
      path.join(workflowDirFor(h.paths, BOT, 'report'), 'scripts', 'leak.mjs'),
    );
    const linked = await errorOf(h.service.duplicate(BOT, 'report', 'report-copy'));
    expect(linked).toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('符号链接'),
    });
    expect(existsSync(workflowDirFor(h.paths, BOT, 'report-copy'))).toBe(false);
  });

  it('每 Bot 最多 50 个工作流：另存不超出上限', async () => {
    const h = makeService();
    await seedFlow(h);
    const root = workflowsRootDir(h.paths, BOT);
    for (let i = 1; i < 50; i += 1) {
      const dir = path.join(root, `flow-${i}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'workflow.md'),
        '---\nsteps: [{id: s, type: script, run: "echo hi"}]\n---\n',
      );
    }
    await expect(h.service.duplicate(BOT, 'report', 'report-copy')).rejects.toThrow(
      /最多 50 个工作流/,
    );
    expect(existsSync(workflowDirFor(h.paths, BOT, 'report-copy'))).toBe(false);
  });

  it('RPC 绑定：workflows.duplicate 经 bindWorkflowsMethods 调用，输出通过 schema', async () => {
    const h = makeService();
    await seedFlow(h);
    const app = bindWorkflowsMethods({ workflows: h.service } as unknown as CoreServices).app;
    const spec = app['workflows.duplicate']!;
    const parsed = spec.input.parse({
      botId: BOT,
      workflowId: 'report',
      newWorkflowId: 'report-rpc',
    });
    const output = (await spec.handle(parsed)) as {
      workflowId: string;
      name: string;
      scripts: string[];
    };
    expect(output).toEqual({
      workflowId: 'report-rpc',
      name: '周报',
      scripts: ['scripts/collect.mjs', 'scripts/lib/util.mjs'],
    });
    expect(spec.output.safeParse(output).success).toBe(true);

    // 带草稿（content）调用：草稿透传到 service，输出同样通过 schema。
    const draft = FLOW.replace('name: 周报', 'name: RPC 草稿');
    const parsedDraft = spec.input.parse({
      botId: BOT,
      workflowId: 'report',
      newWorkflowId: 'report-rpc-draft',
      content: draft,
    });
    const draftOutput = (await spec.handle(parsedDraft)) as {
      workflowId: string;
      name: string;
      scripts: string[];
    };
    expect(draftOutput).toEqual({
      workflowId: 'report-rpc-draft',
      name: 'RPC 草稿',
      scripts: ['scripts/collect.mjs', 'scripts/lib/util.mjs'],
    });
    expect(spec.output.safeParse(draftOutput).success).toBe(true);
  });
});
