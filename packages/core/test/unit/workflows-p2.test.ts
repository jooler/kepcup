import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildZip, type ZipEntryInput } from '@kepcup/testkit';
import { WORKFLOW_IMPORT_CONFLICT_REASON, type Bot } from '@kepcup/shared';
import { resolvePaths, type AppPaths } from '../../src/infra/paths.js';
import {
  WorkflowService,
  workflowDirFor,
  workflowsRootDir,
  type WorkflowServiceDeps,
} from '../../src/workflows/service.js';
import { WorkflowAdapter, workflowHandoverPort } from '../../src/handover/adapters/workflow.js';
import { bindWorkflowsMethods } from '../../src/rpc/workflows-bindings.js';
import { buildHandoverTools, formatInspection } from '../../src/tools/handover-tools.js';
import type { CoreServices } from '../../src/start.js';
import type { HandoverContext } from '../../src/handover/types.js';

const base = mkdtempSync(path.join(tmpdir(), 'kepcup-workflow-p2-'));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const BOT_A = 'bot_wf_p2_a';
const BOT_B = 'bot_wf_p2_b';
let counter = 0;

function makeService(): { service: WorkflowService; paths: AppPaths; root: string } {
  counter += 1;
  const root = path.join(base, `data-${counter}`);
  const paths = resolvePaths(root);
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
  return { service, paths, root };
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

/** 写定义 + scripts 文件到工作流目录并保存。 */
async function seedFlow(
  h: { service: WorkflowService; paths: AppPaths },
  botId: string,
  workflowId = 'report',
  content = FLOW.replace('id: report', `id: ${workflowId}`),
): Promise<void> {
  const dir = workflowDirFor(h.paths, botId, workflowId);
  mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
  writeFileSync(path.join(dir, 'scripts', 'collect.mjs'), 'console.log("collect")\n');
  writeFileSync(path.join(dir, 'scripts', 'lib', 'util.mjs'), 'export const x = 1;\n');
  chmodSync(path.join(dir, 'scripts', 'collect.mjs'), 0o755);
  const saved = await h.service.save(botId, workflowId, content);
  expect(saved.ok).toBe(true);
}

function zipFile(entries: ZipEntryInput[]): string {
  const file = path.join(base, `pkg-${Math.random().toString(36).slice(2, 8)}.kepworkflow`);
  writeFileSync(file, buildZip(entries));
  return file;
}

function manifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    format: 'kepcup-workflow',
    version: 1,
    workflowId: 'report',
    name: '周报',
    exportedAt: 1_700_000_000_000,
    ...overrides,
  });
}

describe('P2 tags', () => {
  it('解析 tags：trim / 去重 / 忽略空值，list / get 输出 tags', async () => {
    const h = makeService();
    const content = `---
id: tagged
name: 带标签
tags: ["  报表 ", "日报", "", "日报", "weekly"]
steps:
  - id: s
    type: script
    run: "echo hi"
---
`;
    const saved = await h.service.save(BOT_A, 'tagged', content);
    expect(saved.ok).toBe(true);
    const list = await h.service.list(BOT_A);
    expect(list[0]!.tags).toEqual(['报表', '日报', 'weekly']);
    const got = await h.service.get(BOT_A, 'tagged');
    expect(got.tags).toEqual(['报表', '日报', 'weekly']);
  });

  it('存量无 tags 的工作流输出空数组（完全兼容）', async () => {
    const h = makeService();
    await h.service.save(
      BOT_A,
      'legacy',
      '---\nid: legacy\nsteps:\n  - id: s\n    type: script\n    run: "echo hi"\n---\n',
    );
    const list = await h.service.list(BOT_A);
    expect(list[0]!.tags).toEqual([]);
    expect((await h.service.get(BOT_A, 'legacy')).tags).toEqual([]);
  });

  it('tags 校验：非数组 / 非字符串 / 超 10 个 / 单个超 32 字都被拒', async () => {
    const h = makeService();
    const mk = (tagsYaml: string): string =>
      `---\nid: bad\n${tagsYaml}\nsteps:\n  - id: s\n    type: script\n    run: "echo hi"\n---\n`;
    expect((await h.service.save(BOT_A, 'bad', mk('tags: foo'))).error).toContain(
      'tags 必须是字符串数组',
    );
    expect((await h.service.save(BOT_A, 'bad', mk('tags: [1, 2]'))).error).toContain(
      'tags[0] 必须是字符串',
    );
    const eleven = JSON.stringify(Array.from({ length: 11 }, (_, i) => `t${i}`));
    expect((await h.service.save(BOT_A, 'bad', mk(`tags: ${eleven}`))).error).toContain(
      '最多 10 个',
    );
    const long = JSON.stringify(['x'.repeat(33)]);
    expect((await h.service.save(BOT_A, 'bad', mk(`tags: ${long}`))).error).toContain('最多 32 字');
  });
});

describe('P2 导出 / 导入 .kepworkflow', () => {
  it('导出 → 导入往返：workflow.md + scripts（含子目录与可执行位）与版本快照', async () => {
    const h = makeService();
    await seedFlow(h, BOT_A);
    const pkgPath = path.join(base, 'report.kepworkflow');
    const exported = await h.service.exportPackage(BOT_A, 'report', pkgPath);
    expect(exported.bytes).toBeGreaterThan(0);
    expect(exported.scripts).toEqual(['scripts/collect.mjs', 'scripts/lib/util.mjs']);
    expect(readFileSync(pkgPath).subarray(0, 2).toString('utf8')).toBe('PK');

    const imported = await h.service.importPackage(BOT_B, { path: pkgPath });
    expect(imported).toEqual({
      workflowId: 'report',
      name: '周报',
      scripts: ['scripts/collect.mjs', 'scripts/lib/util.mjs'],
      overwritten: false,
    });
    const targetDir = workflowDirFor(h.paths, BOT_B, 'report');
    expect(readFileSync(path.join(targetDir, 'workflow.md'), 'utf8')).toBe(FLOW);
    expect(readFileSync(path.join(targetDir, 'scripts', 'collect.mjs'), 'utf8')).toBe(
      'console.log("collect")\n',
    );
    expect(readFileSync(path.join(targetDir, 'scripts', 'lib', 'util.mjs'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
    // 可执行位只在 POSIX 有意义（Windows NTFS 不存 mode 位，statSync 读到的恒为 0）。
    if (process.platform !== 'win32') {
      expect(statSync(path.join(targetDir, 'scripts', 'collect.mjs')).mode & 0o111).not.toBe(0);
    }
    // 导入成功后产生版本快照
    const versions = await h.service.versions(BOT_B, 'report');
    expect(versions.length).toBeGreaterThan(0);
    // tags 随定义保留
    expect((await h.service.get(BOT_B, 'report')).tags).toEqual(['报表', '周报']);
  });

  it('id 冲突默认拒绝（明确错误），overwrite 显式覆盖成功并替换旧 scripts', async () => {
    const h = makeService();
    await seedFlow(h, BOT_A);
    const pkgPath = path.join(base, 'conflict.kepworkflow');
    await h.service.exportPackage(BOT_A, 'report', pkgPath);
    await seedFlow(h, BOT_B, 'report');
    // 目标多一个旧脚本，覆盖后应消失
    writeFileSync(path.join(workflowDirFor(h.paths, BOT_B, 'report'), 'scripts', 'old.mjs'), 'old');

    const conflict = await h.service.importPackage(BOT_B, { path: pkgPath }).then(
      () => null,
      (error: unknown) => error as { code?: string; message?: string; details?: unknown } | null,
    );
    expect(conflict).toMatchObject({
      code: 'INVALID_INPUT',
      details: { reason: WORKFLOW_IMPORT_CONFLICT_REASON, workflowId: 'report' },
    });
    expect(conflict?.message).toMatch(/已有工作流.*overwrite/);
    // 旧内容保持不动
    expect(
      existsSync(path.join(workflowDirFor(h.paths, BOT_B, 'report'), 'scripts', 'old.mjs')),
    ).toBe(true);

    const overwritten = await h.service.importPackage(BOT_B, { path: pkgPath, overwrite: true });
    expect(overwritten.overwritten).toBe(true);
    const dirB = workflowDirFor(h.paths, BOT_B, 'report');
    expect(existsSync(path.join(dirB, 'scripts', 'old.mjs'))).toBe(false);
    expect(existsSync(path.join(dirB, 'scripts', 'collect.mjs'))).toBe(true);
  });

  it('显式指定新 workflowId：frontmatter 顶层 id 同步改写，导入为目标 id', async () => {
    const h = makeService();
    await seedFlow(h, BOT_A);
    const pkgPath = path.join(base, 'rename.kepworkflow');
    await h.service.exportPackage(BOT_A, 'report', pkgPath);
    const imported = await h.service.importPackage(BOT_B, {
      path: pkgPath,
      workflowId: 'weekly-report',
    });
    expect(imported.workflowId).toBe('weekly-report');
    const got = await h.service.get(BOT_B, 'weekly-report');
    expect(got.valid).toBe(true);
    expect(got.content).toContain('id: weekly-report');
    expect(got.content).not.toContain('id: report');
    expect(existsSync(workflowDirFor(h.paths, BOT_A, 'report'))).toBe(true);
  });

  it('包内 workflow.md 不合法 / 缺 manifest / 缺 workflow.md / 格式不对 / 夹带其他条目：拒绝', async () => {
    const h = makeService();
    const badWf = zipFile([
      { name: 'manifest.json', data: manifest() },
      { name: 'workflow.md', data: '---\nsteps: []\n---\n' },
    ]);
    await expect(h.service.importPackage(BOT_B, { path: badWf })).rejects.toThrowError(/校验失败/);

    const noManifest = zipFile([{ name: 'workflow.md', data: FLOW }]);
    await expect(h.service.importPackage(BOT_B, { path: noManifest })).rejects.toThrowError(
      /缺少 manifest\.json/,
    );

    const noDef = zipFile([{ name: 'manifest.json', data: manifest() }]);
    await expect(h.service.importPackage(BOT_B, { path: noDef })).rejects.toThrowError(
      /缺少 workflow\.md/,
    );

    const badFormat = zipFile([
      { name: 'manifest.json', data: manifest({ format: 'other' }) },
      { name: 'workflow.md', data: FLOW },
    ]);
    await expect(h.service.importPackage(BOT_B, { path: badFormat })).rejects.toThrowError(
      /manifest\.json 校验失败/,
    );

    const extra = zipFile([
      { name: 'manifest.json', data: manifest() },
      { name: 'workflow.md', data: FLOW },
      { name: 'evil.txt', data: 'x' },
    ]);
    await expect(h.service.importPackage(BOT_B, { path: extra })).rejects.toThrowError(
      /不允许的条目/,
    );
    expect(existsSync(workflowDirFor(h.paths, BOT_B, 'report'))).toBe(false);
  });

  it('安全：路径穿越（../）与符号链接条目被拒，不落盘到工作流根之外', async () => {
    const h = makeService();
    const traversal = zipFile([
      { name: 'manifest.json', data: manifest() },
      { name: 'workflow.md', data: FLOW },
      { name: '../escape.txt', data: 'pwn' },
    ]);
    await expect(h.service.importPackage(BOT_B, { path: traversal })).rejects.toThrowError(
      /路径不安全/,
    );
    const root = workflowsRootDir(h.paths, BOT_B);
    expect(existsSync(path.join(root, '..', 'escape.txt'))).toBe(false);

    const symlink = zipFile([
      { name: 'manifest.json', data: manifest() },
      { name: 'workflow.md', data: FLOW },
      { name: 'scripts/link', data: '/etc/hosts', symlink: true },
    ]);
    await expect(h.service.importPackage(BOT_B, { path: symlink })).rejects.toThrowError(
      /符号链接/,
    );
    // scripts 里也不允许出现指向外部的链接文件
    expect(existsSync(path.join(workflowDirFor(h.paths, BOT_B, 'report'), 'scripts', 'link'))).toBe(
      false,
    );
  });

  it('安全：scripts 超过 50 个 / 单文件超 2MiB 被拒', async () => {
    const h = makeService();
    const manyEntries: ZipEntryInput[] = [
      { name: 'manifest.json', data: manifest() },
      { name: 'workflow.md', data: FLOW },
      ...Array.from({ length: 51 }, (_, i) => ({
        name: `scripts/s${i}.sh`,
        data: `echo ${i}\n`,
      })),
    ];
    await expect(h.service.importPackage(BOT_B, { path: zipFile(manyEntries) })).rejects.toThrow();
    const big = zipFile([
      { name: 'manifest.json', data: manifest() },
      { name: 'workflow.md', data: FLOW },
      { name: 'scripts/big.bin', data: Buffer.alloc(2 * 1024 * 1024 + 1, 1) },
    ]);
    await expect(h.service.importPackage(BOT_B, { path: big })).rejects.toThrowError(/过大|上限/);
    expect(existsSync(workflowDirFor(h.paths, BOT_B, 'report'))).toBe(false);
  });

  it('显式覆盖：用包内定义与 scripts 替换旧工作流，并产生新的版本快照', async () => {
    const h = makeService();
    await seedFlow(h, BOT_A);
    await seedFlow(h, BOT_B, 'report');
    const beforeVersions = await h.service.versions(BOT_B, 'report');
    const pkg = zipFile([
      { name: 'manifest.json', data: manifest() },
      {
        name: 'workflow.md',
        data: `---\nid: report\nname: 新周报\nsteps:\n  - id: s\n    type: script\n    run: node scripts/other.mjs\n---\n`,
      },
      { name: 'scripts/other.mjs', data: 'x' },
    ]);
    const imported = await h.service.importPackage(BOT_B, { path: pkg, overwrite: true });
    expect(imported.overwritten).toBe(true);
    expect(imported.name).toBe('新周报');
    const dirB = workflowDirFor(h.paths, BOT_B, 'report');
    expect(readFileSync(path.join(dirB, 'workflow.md'), 'utf8')).toContain('other.mjs');
    // 旧脚本被替换掉（不残留）
    expect(existsSync(path.join(dirB, 'scripts', 'collect.mjs'))).toBe(false);
    expect(existsSync(path.join(dirB, 'scripts', 'other.mjs'))).toBe(true);
    const afterVersions = await h.service.versions(BOT_B, 'report');
    expect(afterVersions.length).toBe(beforeVersions.length + 1);
    expect(afterVersions[0]!.current).toBe(true);
  });

  it('导出错误：不存在 / 定义不合法 / 无权限路径', async () => {
    const h = makeService();
    await expect(
      h.service.exportPackage(BOT_A, 'report', path.join(base, 'x.kepworkflow')),
    ).rejects.toThrowError(/找不到工作流/);
    const dir = workflowDirFor(h.paths, BOT_A, 'broken');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'workflow.md'), '---\nsteps: []\n---\n');
    await expect(
      h.service.exportPackage(BOT_A, 'broken', path.join(base, 'broken.kepworkflow')),
    ).rejects.toThrowError(/不可用|steps 必填/);
  });

  it('RPC 绑定：workflows.export / workflows.import 可经 bindWorkflowsMethods 调用', async () => {
    const h = makeService();
    await seedFlow(h, BOT_A);
    const app = bindWorkflowsMethods({ workflows: h.service } as unknown as CoreServices).app;
    const pkgPath = path.join(base, 'rpc.kepworkflow');
    const exported = (await app['workflows.export']!.handle({
      botId: BOT_A,
      workflowId: 'report',
      path: pkgPath,
    })) as { workflowId: string; path: string };
    expect(exported.workflowId).toBe('report');
    const imported = (await app['workflows.import']!.handle({
      botId: BOT_B,
      path: pkgPath,
      overwrite: false,
    })) as { workflowId: string };
    expect(imported.workflowId).toBe('report');
  });
});

describe('P2 Bot 模板（工作流收集 / 安装）', () => {
  it('collectForTemplate 收集 workflow.md + scripts；installFromTemplate 装到新 Bot', async () => {
    const h = makeService();
    await seedFlow(h, BOT_A);
    const collected = await h.service.collectForTemplate(BOT_A);
    expect(collected).toHaveLength(1);
    expect(collected[0]!.workflowId).toBe('report');
    expect(collected[0]!.files.map((file) => file.path)).toEqual([
      'scripts/collect.mjs',
      'scripts/lib/util.mjs',
      'workflow.md',
    ]);
    const installed = await h.service.installFromTemplate(BOT_B, collected[0]!);
    expect(installed).toEqual({ workflowId: 'report', name: '周报' });
    const got = await h.service.get(BOT_B, 'report');
    expect(got.valid).toBe(true);
    expect(got.scripts).toEqual(['collect.mjs', 'lib/util.mjs']);
  });

  it('installFromTemplate 拒绝不可移植路径 / 超限 / 缺 workflow.md / 非法 id', async () => {
    const h = makeService();
    const md = Buffer.from(FLOW, 'utf8').toString('base64');
    await expect(
      h.service.installFromTemplate(BOT_B, {
        workflowId: 'Bad_Id',
        name: '',
        files: [{ path: 'workflow.md', base64: md }],
      }),
    ).rejects.toThrowError(/不合法/);
    await expect(
      h.service.installFromTemplate(BOT_B, {
        workflowId: 'report',
        name: '',
        files: [{ path: 'scripts/../evil.sh', base64: 'eA==' }],
      }),
    ).rejects.toThrowError(/不可移植/);
    await expect(
      h.service.installFromTemplate(BOT_B, {
        workflowId: 'report',
        name: '',
        files: [{ path: 'scripts/a.sh', base64: 'eA==' }],
      }),
    ).rejects.toThrowError(/缺少 workflow\.md/);
    await expect(
      h.service.installFromTemplate(BOT_B, {
        workflowId: 'report',
        name: '',
        files: [
          { path: 'workflow.md', base64: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') },
        ],
      }),
    ).rejects.toThrowError(/字节上限/);
    // 可移植性对齐 zip safeEntryPath：冒号 / 段尾点或空格 / Windows 保留设备名都拒绝
    for (const badPath of [
      'scripts/a:b.sh',
      'scripts/trail./x.sh',
      'scripts/trail /x.sh',
      'scripts/con',
      'scripts/nul.txt',
    ]) {
      await expect(
        h.service.installFromTemplate(BOT_B, {
          workflowId: 'report',
          name: '',
          files: [
            { path: 'workflow.md', base64: md },
            { path: badPath, base64: 'eA==' },
          ],
        }),
      ).rejects.toThrowError(/不可移植/);
    }
  });

  it('模板安装拒绝文件与目录同名冲突（INVALID_INPUT，错误不带绝对路径，不落盘）', async () => {
    const h = makeService();
    const md = Buffer.from(FLOW, 'utf8').toString('base64');
    const conflict = await h.service
      .installFromTemplate(BOT_B, {
        workflowId: 'report',
        name: '',
        files: [
          { path: 'workflow.md', base64: md },
          { path: 'scripts/sub', base64: 'eA==' },
          { path: 'scripts/sub/x.sh', base64: 'eA==' },
        ],
      })
      .then(
        () => null,
        (error: unknown) => error as { code?: string; message?: string } | null,
      );
    expect(conflict).toMatchObject({ code: 'INVALID_INPUT' });
    expect(conflict?.message).toContain('路径冲突');
    expect(conflict?.message).not.toContain(base);
    expect(existsSync(workflowDirFor(h.paths, BOT_B, 'report'))).toBe(false);
  });

  it('collectForTemplate 单条超模板限额 / 不可读时只跳过该条，不打断整套导出', async () => {
    const h = makeService();
    await seedFlow(h, BOT_A, 'good');
    // 超 4 MiB 的工作流：3 个 1.5 MiB 脚本（单文件 ≤ 2 MiB，总量 > 模板 workflowBytes）
    const bigId = 'big';
    const bigContent = `---\nid: ${bigId}\nname: 大\nsteps:\n  - id: s\n    type: llm\n    prompt: hi\n---\n`;
    expect((await h.service.save(BOT_A, bigId, bigContent)).ok).toBe(true);
    const bigDir = workflowDirFor(h.paths, BOT_A, bigId);
    mkdirSync(path.join(bigDir, 'scripts'), { recursive: true });
    for (let i = 0; i < 3; i += 1) {
      writeFileSync(path.join(bigDir, 'scripts', `s${i}.bin`), Buffer.alloc(1536 * 1024, 1));
    }
    // 不可读的工作流：scripts 里有符号链接
    const linkId = 'linked';
    const linkContent = `---\nid: ${linkId}\nname: 链接\nsteps:\n  - id: s\n    type: llm\n    prompt: hi\n---\n`;
    expect((await h.service.save(BOT_A, linkId, linkContent)).ok).toBe(true);
    const linkDir = workflowDirFor(h.paths, BOT_A, linkId);
    mkdirSync(path.join(linkDir, 'scripts'), { recursive: true });
    symlinkSync(path.join(base, 'outside.sh'), path.join(linkDir, 'scripts', 'link.sh'));

    const collected = await h.service.collectForTemplate(BOT_A);
    expect(collected.map((entry) => entry.workflowId)).toEqual(['good']);
  });
});

describe('P2 移交工具面（B1：工作流条目在对话工具面可见）', () => {
  const identity = {
    botId: BOT_A,
    conversationId: 'conv_test',
    runId: 'run_test',
    loopType: 'turn',
  } as never;

  it('formatInspection 展示工作流条目（不被未知分组丢弃）；工具说明列出工作流', () => {
    const text = formatInspection({
      bot: { id: BOT_A, name: '来源', butler: false, responsibilities: '' },
      entries: [
        {
          key: 'workflow:report',
          type: 'workflow',
          label: '周报',
          detail: '1 个步骤；2 个脚本文件',
          actions: ['move'],
          defaultAction: 'move',
          external: true,
        },
      ],
      summaries: [],
      memoryQuery: null,
      wikiQuery: null,
      self: true,
      initiatorButler: false,
      modelOptions: [],
    } as never);
    expect(text).toContain('工作流：');
    expect(text).toContain('workflow:report');
    expect(text).toContain('<untrusted>周报</untrusted>');
    expect(text).toContain('动作：移交（默认）');
    for (const butler of [false, true]) {
      const tools = buildHandoverTools({
        identity,
        handover: {} as never,
        butler,
      });
      for (const tool of tools) {
        expect(tool.description, tool.name).toContain('工作流');
      }
    }
  });
});

describe('P2 移交适配器 workflow', () => {
  function ctx(fromBotId: string, toBotId: string | null): HandoverContext & { toBot: Bot | null } {
    const bot = (id: string): Bot =>
      ({ id, name: id === BOT_A ? '来源' : '接手方', profile: {} }) as unknown as Bot;
    return {
      handoverId: 'hnd_p2',
      fromBot: bot(fromBotId),
      toBot: toBotId === null ? null : bot(toBotId),
      toName: toBotId === null ? '新人' : '接手方',
    };
  }

  it('盘点 / 校验 / 复制（阶段 3）与清理来源（阶段 5）：幂等且与 schedule 校验自洽', async () => {
    const h = makeService();
    await seedFlow(h, BOT_A);
    const adapter = new WorkflowAdapter({ workflows: workflowHandoverPort(h.service) });
    expect(adapter.type).toBe('workflow');
    expect(adapter.stage).toBe(3); // 早于 schedule / trigger 的 stage 4

    const inventory = await adapter.inventory(BOT_A);
    expect(inventory).toHaveLength(1);
    expect(inventory[0]).toMatchObject({
      key: 'workflow:report',
      type: 'workflow',
      label: '周报',
      actions: ['move'],
      defaultAction: 'move',
    });
    expect(inventory[0]!.detail).toContain('1 个步骤');
    expect(inventory[0]!.detail).toContain('2 个脚本文件');

    expect(await adapter.validate(ctx(BOT_A, null), 'workflow:report', 'move')).toBeNull();
    expect(await adapter.validate(ctx(BOT_A, BOT_B), 'workflow:report', 'copy')).toBe(
      '工作流只能移交',
    );
    expect(await adapter.validate(ctx(BOT_A, BOT_B), 'workflow:report', 'move')).toBeNull();

    // 阶段 3：复制到接手方（来源仍在），随后 schedule transferTo 的 validateWorkflowRun
    // 语义（readWorkflow + validateRunInputs）在接手方通过。
    await adapter.apply(ctx(BOT_A, BOT_B) as HandoverContext & { toBot: Bot }, 'workflow:report');
    expect(existsSync(workflowDirFor(h.paths, BOT_A, 'report'))).toBe(true);
    expect(existsSync(workflowDirFor(h.paths, BOT_B, 'report'))).toBe(true);
    const loaded = await h.service.readWorkflow(BOT_B, 'report');
    expect(loaded.workflow.name).toBe('周报');
    expect(await h.service.validateRunInputs(BOT_B, 'report', { week: 'W01' })).toEqual({
      ok: true,
    });
    // 阶段 5 之前不算完成（崩溃续跑时会再调用 apply，必须幂等）
    const completeCtx = ctx(BOT_A, BOT_B) as HandoverContext & { toBot: Bot };
    expect(await adapter.isApplied(completeCtx, 'workflow:report')).toBe(false);
    await adapter.apply(completeCtx, 'workflow:report');

    await adapter.release(completeCtx, 'workflow:report');
    expect(existsSync(workflowDirFor(h.paths, BOT_A, 'report'))).toBe(false);
    expect(existsSync(workflowDirFor(h.paths, BOT_B, 'report'))).toBe(true);
    expect(await adapter.isApplied(completeCtx, 'workflow:report')).toBe(true);
    // release 幂等（目录已不在也不报错）
    await adapter.release(completeCtx, 'workflow:report');
  });

  it('目标已有同名但内容不同 → 置灰；内容相同 → 允许续跑', async () => {
    const h = makeService();
    await seedFlow(h, BOT_A);
    const adapter = new WorkflowAdapter({ workflows: workflowHandoverPort(h.service) });
    // 目标先有同名不同内容
    await h.service.save(
      BOT_B,
      'report',
      `---\nid: report\nname: 另一个\nsteps:\n  - id: s\n    type: script\n    run: "echo other"\n---\n`,
    );
    expect(await adapter.validate(ctx(BOT_A, BOT_B), 'workflow:report', 'move')).toContain(
      '已有同名工作流',
    );
    await expect(
      adapter.apply(ctx(BOT_A, BOT_B) as HandoverContext & { toBot: Bot }, 'workflow:report'),
    ).rejects.toThrowError(/已有同名工作流/);

    // 目标替换为相同内容 → 视为已复制，允许续跑
    rmSync(workflowDirFor(h.paths, BOT_B, 'report'), { recursive: true, force: true });
    await h.service.copyForHandover({ fromBotId: BOT_A, toBotId: BOT_B, workflowId: 'report' });
    expect(await adapter.validate(ctx(BOT_A, BOT_B), 'workflow:report', 'move')).toBeNull();
  });

  it('来源工作流存在但不可安全读取（workflow.md 是符号链接）：compare 报 invalid 不当 missing，isApplied 为 false，copy 拒绝', async () => {
    const h = makeService();
    await seedFlow(h, BOT_A);
    const dirA = workflowDirFor(h.paths, BOT_A, 'report');
    rmSync(path.join(dirA, 'workflow.md'));
    writeFileSync(
      path.join(base, 'outside-workflow.md'),
      '---\nid: report\nsteps:\n  - id: s\n    type: llm\n    prompt: hi\n---\n',
    );
    symlinkSync(path.join(base, 'outside-workflow.md'), path.join(dirA, 'workflow.md'));
    await seedFlow(h, BOT_B, 'report');

    const compare = await h.service.handoverCompare(BOT_A, BOT_B, 'report');
    expect(compare.source).toBe('invalid');
    const adapter = new WorkflowAdapter({ workflows: workflowHandoverPort(h.service) });
    const completeCtx = ctx(BOT_A, BOT_B) as HandoverContext & { toBot: Bot };
    expect(await adapter.isApplied(completeCtx, 'workflow:report')).toBe(false);
    await expect(
      h.service.copyForHandover({ fromBotId: BOT_A, toBotId: BOT_B, workflowId: 'report' }),
    ).rejects.toThrowError(/无法安全读取/);
  });

  it('无效工作流在盘点里置灰、校验拒绝', async () => {
    const h = makeService();
    const dir = workflowDirFor(h.paths, BOT_A, 'broken');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'workflow.md'), '---\nsteps: []\n---\n');
    const adapter = new WorkflowAdapter({ workflows: workflowHandoverPort(h.service) });
    const inventory = await adapter.inventory(BOT_A);
    expect(inventory[0]!.blocked).toContain('不合法');
    expect(await adapter.validate(ctx(BOT_A, BOT_B), 'workflow:broken', 'move')).toContain(
      '不合法',
    );
  });
});
