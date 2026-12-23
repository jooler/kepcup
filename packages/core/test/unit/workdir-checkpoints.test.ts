import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initRepository } from 'es-git';

import type { Workdir } from '@kepcup/shared';
import type { CoreLogger } from '../../src/infra/logger.js';
import { resolvePaths, type AppPaths } from '../../src/infra/paths.js';
import { CheckpointService } from '../../src/workdir/checkpoints.js';

/**
 * 回归：工作目录里存在嵌套 git 仓库（如公开仓挂载的私有子仓 apps/cloud）时，
 * libgit2 的 addAll 会把目录以带尾斜杠的路径（`apps/cloud/`）当 gitlink 候选
 * 校验而报 `invalid path`，导致每次 before/after 快照都失败、run_changes 丢失。
 * 快照应跳过嵌套仓库目录，其余文件照常记录。
 */
describe('CheckpointService.snapshot with nested git repositories', () => {
  let base: string;
  let paths: AppPaths;
  let workdir: Workdir;
  let debugLogs: Array<Record<string, unknown>>;
  let service: CheckpointService;

  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), 'kepcup-checkpoints-'));
    paths = resolvePaths(path.join(base, 'data'));
    const work = path.join(base, 'work');
    mkdirSync(work, { recursive: true });
    workdir = { id: 'wkd_nested_repo', path: work } as Workdir;
    debugLogs = [];
    const logger = {
      info() {},
      warn() {},
      error() {},
      debug(fields: Record<string, unknown>) {
        debugLogs.push(fields);
      },
    } as unknown as CoreLogger;
    service = new CheckpointService({ paths, logger });
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('skips a nested git repository directory instead of failing the snapshot', async () => {
    const work = workdir.path;
    writeFileSync(path.join(work, '.gitignore'), 'node_modules/\n*.log\n');
    mkdirSync(path.join(work, 'src'));
    writeFileSync(path.join(work, 'src', 'a.ts'), 'export const v = 1;\n');
    writeFileSync(path.join(work, 'debug.log'), 'ignored\n');
    // 嵌套 git 仓库（真实场景 apps/cloud 的子仓形态），即使有提交也会触发报错。
    const nested = path.join(work, 'apps', 'cloud');
    mkdirSync(nested, { recursive: true });
    await initRepository(nested);
    writeFileSync(path.join(nested, 'README.md'), 'readme\n');
    writeFileSync(path.join(nested, 'inner.ts'), 'inner\n');

    const before = await service.snapshot(workdir);
    expect(before.oid).toMatch(/^[0-9a-f]{40}$/);

    // 普通文件纳入快照，忽略文件与嵌套仓库内容不纳入。
    expect(await service.readFileAt(workdir.id, before.oid, 'src/a.ts')).not.toBeNull();
    expect(await service.readFileAt(workdir.id, before.oid, 'debug.log')).toBeNull();
    expect(await service.readFileAt(workdir.id, before.oid, 'apps/cloud/README.md')).toBeNull();
    expect(
      debugLogs.some(
        (entry) =>
          entry.workdirId === workdir.id && JSON.stringify(entry.skipped).includes('apps/cloud/'),
      ),
    ).toBe(true);

    // 后续快照与差异仍正常：只报告普通文件的改动。
    writeFileSync(path.join(work, 'src', 'a.ts'), 'export const v = 2;\n');
    writeFileSync(path.join(nested, 'README.md'), 'readme changed\n');
    const after = await service.snapshot(workdir);
    expect(await service.diffFiles(workdir.id, before.oid, after.oid)).toEqual([
      { path: 'src/a.ts', change: 'modified' },
    ]);
  });

  it('skips deeply nested repositories and .git-file worktree-style submodules', async () => {
    const work = workdir.path;
    mkdirSync(path.join(work, 'a', 'b'), { recursive: true });
    writeFileSync(path.join(work, 'a', 'b', 'top.ts'), 'export {};\n');
    await initRepository(path.join(work, 'a', 'b', 'inner'));
    writeFileSync(path.join(work, 'a', 'b', 'inner', 'x.ts'), 'x\n');

    // 以 `.git` 文件指向外部 gitdir 的嵌套仓库（git worktree 形态）。
    const nestedWorktree = path.join(work, 'sub');
    mkdirSync(nestedWorktree);
    const externalGitDir = path.join(base, 'sub-gitdir');
    await initRepository(externalGitDir);
    writeFileSync(path.join(nestedWorktree, '.git'), `gitdir: ${externalGitDir}\n`);
    writeFileSync(path.join(nestedWorktree, 'notes.md'), 'notes\n');

    const snap = await service.snapshot(workdir);
    expect(await service.readFileAt(workdir.id, snap.oid, 'a/b/top.ts')).not.toBeNull();
    expect(await service.readFileAt(workdir.id, snap.oid, 'a/b/inner/x.ts')).toBeNull();
    expect(await service.readFileAt(workdir.id, snap.oid, 'sub/notes.md')).toBeNull();
  });
});
