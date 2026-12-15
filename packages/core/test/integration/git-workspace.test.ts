import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestStack, makeBot, openDirect, type TestStack } from '@kepcup/testkit';

/**
 * Bot detail Git tab RPCs (`git.status` / `git.diff`): read-only probing of the
 * conversation's bound workdir, VS Code-like staged/unstaged status entries,
 * unified diffs for tracked, staged rename and untracked files, and rejection
 * of paths outside the workdir. Uses real temp git repositories.
 */

const stacks: TestStack[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', ...args],
    { encoding: 'utf8' },
  );
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeRepo(): string {
  const dir = makeTempDir('kepcup-git-tab-');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'fixture']);
  git(dir, ['config', 'user.email', 'fixture@localhost']);
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'a.txt'), 'one\n');
  writeFileSync(path.join(dir, 'both.txt'), 'base\n');
  writeFileSync(path.join(dir, 'deleted.txt'), 'gone\n');
  writeFileSync(path.join(dir, 'rename-me.txt'), 'renamed content\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

async function setup(workdirPath: string | null) {
  const stack = await createTestStack();
  stacks.push(stack);
  const bot = await makeBot(stack.core, 'Git 助手');
  const conv = await openDirect(stack.core, bot.id);
  if (workdirPath !== null) {
    await stack.core.rpc.call('workdirs.select', { conversationId: conv.id, path: workdirPath });
  }
  return { stack, conv };
}

describe('git.status / git.diff RPC', () => {
  it('reports not a repo without / for a non-git workdir, then full status and diffs for a repo', async () => {
    const noWorkdir = await setup(null);
    expect(
      await noWorkdir.stack.core.rpc.call('git.status', { conversationId: noWorkdir.conv.id }),
    ).toEqual({ isRepo: false });

    const plainDir = makeTempDir('kepcup-git-plain-');
    const plain = await setup(plainDir);
    expect(
      await plain.stack.core.rpc.call('git.status', { conversationId: plain.conv.id }),
    ).toEqual({ isRepo: false });
    await expect(
      plain.stack.core.rpc.call('git.diff', {
        conversationId: plain.conv.id,
        path: 'a.txt',
        staged: false,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const repo = makeRepo();
    const { stack, conv } = await setup(repo);
    const core = stack.core;
    writeFileSync(path.join(repo, 'src', 'a.txt'), 'one\ntwo\n');
    writeFileSync(path.join(repo, 'both.txt'), 'staged\n');
    git(repo, ['add', 'both.txt']);
    writeFileSync(path.join(repo, 'both.txt'), 'staged\nunstaged\n');
    rmSync(path.join(repo, 'deleted.txt'));
    git(repo, ['mv', 'rename-me.txt', 'renamed.txt']);
    writeFileSync(path.join(repo, 'added.txt'), 'staged content\n');
    git(repo, ['add', 'added.txt']);
    writeFileSync(path.join(repo, 'new file.txt'), 'hello untracked\n');
    writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 255]));

    const status = (await core.rpc.call('git.status', { conversationId: conv.id })) as {
      isRepo: true;
      branch: string | null;
      head: string | null;
      detached: boolean;
      files: Array<{
        path: string;
        originalPath: string | null;
        status: string;
        staged: boolean;
      }>;
      truncated: boolean;
    };
    expect(status.isRepo).toBe(true);
    expect(status.branch).toBe('main');
    expect(status.detached).toBe(false);
    expect(status.head).toMatch(/^[0-9a-f]{40}$/);
    expect(status.truncated).toBe(false);
    expect(status.files).toEqual(
      expect.arrayContaining([
        { path: 'src/a.txt', originalPath: null, status: 'modified', staged: false },
        { path: 'both.txt', originalPath: null, status: 'modified', staged: true },
        { path: 'both.txt', originalPath: null, status: 'modified', staged: false },
        { path: 'deleted.txt', originalPath: null, status: 'deleted', staged: false },
        { path: 'renamed.txt', originalPath: 'rename-me.txt', status: 'renamed', staged: true },
        { path: 'added.txt', originalPath: null, status: 'added', staged: true },
        { path: 'new file.txt', originalPath: null, status: 'untracked', staged: false },
        { path: 'bin.dat', originalPath: null, status: 'untracked', staged: false },
      ]),
    );
    expect(status.files).toHaveLength(8);

    const unstaged = (await core.rpc.call('git.diff', {
      conversationId: conv.id,
      path: 'src/a.txt',
      staged: false,
    })) as { diffText: string; binary: boolean; truncated: boolean; originalPath: string | null };
    expect(unstaged.binary).toBe(false);
    expect(unstaged.truncated).toBe(false);
    expect(unstaged.diffText).toContain(' one');
    expect(unstaged.diffText).toContain('+two');

    const stagedBoth = (await core.rpc.call('git.diff', {
      conversationId: conv.id,
      path: 'both.txt',
      staged: true,
    })) as { diffText: string };
    expect(stagedBoth.diffText).toContain('+staged');
    const unstagedBoth = (await core.rpc.call('git.diff', {
      conversationId: conv.id,
      path: 'both.txt',
      staged: false,
    })) as { diffText: string };
    expect(unstagedBoth.diffText).toContain('+unstaged');

    const renamed = (await core.rpc.call('git.diff', {
      conversationId: conv.id,
      path: 'renamed.txt',
      staged: true,
      originalPath: 'rename-me.txt',
    })) as { originalPath: string | null; diffText: string };
    expect(renamed.originalPath).toBe('rename-me.txt');
    expect(renamed.diffText).toContain('rename from rename-me.txt');
    expect(renamed.diffText).toContain('rename to renamed.txt');

    const untracked = (await core.rpc.call('git.diff', {
      conversationId: conv.id,
      path: 'new file.txt',
      staged: false,
    })) as { diffText: string; binary: boolean };
    expect(untracked.binary).toBe(false);
    expect(untracked.diffText).toContain('+hello untracked');

    const binary = (await core.rpc.call('git.diff', {
      conversationId: conv.id,
      path: 'bin.dat',
      staged: false,
    })) as { diffText: string; binary: boolean };
    expect(binary.binary).toBe(true);
    expect(binary.diffText).toBe('');

    await expect(
      core.rpc.call('git.diff', {
        conversationId: conv.id,
        path: '../outside.txt',
        staged: false,
      }),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' });
    await expect(
      core.rpc.call('git.diff', {
        conversationId: conv.id,
        path: 'renamed.txt',
        staged: true,
        originalPath: '../outside.txt',
      }),
    ).rejects.toMatchObject({ code: 'PATH_OUT_OF_SCOPE' });
  }, 60_000);

  it('scopes status and diffs to a workdir that is a subdirectory of a repo', async () => {
    const repo = makeRepo();
    const sub = path.join(repo, 'src');
    const { stack, conv } = await setup(sub);
    const core = stack.core;
    writeFileSync(path.join(sub, 'a.txt'), 'sub change\n');
    writeFileSync(path.join(repo, 'root-only.txt'), 'root change\n');
    writeFileSync(path.join(sub, 'new.txt'), 'new in sub\n');

    const status = (await core.rpc.call('git.status', { conversationId: conv.id })) as {
      isRepo: true;
      files: Array<{ path: string; status: string; staged: boolean }>;
    };
    expect(status.isRepo).toBe(true);
    expect(status.files).toEqual([
      { path: 'a.txt', originalPath: null, status: 'modified', staged: false },
      { path: 'new.txt', originalPath: null, status: 'untracked', staged: false },
    ]);

    const diff = (await core.rpc.call('git.diff', {
      conversationId: conv.id,
      path: 'a.txt',
      staged: false,
    })) as { diffText: string };
    expect(diff.diffText).toContain('+sub change');
  }, 60_000);

  it('reads commit graph, commit files and commit diffs across merges, tags and branches', async () => {
    const repo = makeRepo();
    git(repo, ['checkout', '-q', '-b', 'feature']);
    writeFileSync(path.join(repo, 'feature.txt'), 'feature\n');
    git(repo, ['add', 'feature.txt']);
    git(repo, ['commit', '-q', '-m', 'feature commit']);

    git(repo, ['checkout', '-q', 'main']);
    writeFileSync(path.join(repo, 'src', 'a.txt'), 'one\nmain\n');
    git(repo, ['add', 'src/a.txt']);
    git(repo, ['commit', '-q', '-m', 'main change']);
    git(repo, ['merge', '--no-ff', '-q', 'feature', '-m', 'merge feature']);
    git(repo, ['tag', 'v1.0']);
    git(repo, ['checkout', '-q', '-b', 'side']);
    writeFileSync(path.join(repo, 'side.txt'), 'side\n');
    git(repo, ['add', 'side.txt']);
    git(repo, ['commit', '-q', '-m', 'unmerged side commit']);
    git(repo, ['checkout', '-q', 'main']);

    const { stack, conv } = await setup(repo);
    const core = stack.core;
    const allLog = (await core.rpc.call('git.log', {
      conversationId: conv.id,
      filter: 'all',
      limit: 50,
      skip: 0,
    })) as {
      commits: Array<{
        hash: string;
        shortHash: string;
        parents: string[];
        subject: string;
        message: string;
        refs: Array<{ name: string; kind: string; isCurrent: boolean }>;
      }>;
      hasMore: boolean;
      head: string | null;
      currentRef: string | null;
      upstream: string | null;
      detached: boolean;
    };
    expect(allLog.currentRef).toBe('main');
    expect(allLog.detached).toBe(false);
    expect(allLog.head).toMatch(/^[0-9a-f]{40}$/);
    const mergeCommit = allLog.commits.find((commit) => commit.subject === 'merge feature');
    expect(mergeCommit).toBeDefined();
    expect(mergeCommit!.parents).toHaveLength(2);
    expect(mergeCommit!.refs).toEqual(
      expect.arrayContaining([
        { name: 'main', kind: 'local', isCurrent: true },
        { name: 'v1.0', kind: 'tag', isCurrent: false },
      ]),
    );
    expect(allLog.commits.some((commit) => commit.subject === 'unmerged side commit')).toBe(true);

    const autoLog = (await core.rpc.call('git.log', {
      conversationId: conv.id,
      filter: 'auto',
      limit: 50,
      skip: 0,
    })) as typeof allLog;
    expect(autoLog.commits.some((commit) => commit.subject === 'unmerged side commit')).toBe(false);
    expect(autoLog.commits.some((commit) => commit.subject === 'merge feature')).toBe(true);

    const page1 = (await core.rpc.call('git.log', {
      conversationId: conv.id,
      filter: 'all',
      limit: 2,
      skip: 0,
    })) as typeof allLog;
    expect(page1.commits).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    const page2 = (await core.rpc.call('git.log', {
      conversationId: conv.id,
      filter: 'all',
      limit: 2,
      skip: 2,
    })) as typeof allLog;
    expect(page2.commits).toHaveLength(2);
    expect(page2.commits[0]!.hash).not.toBe(page1.commits[0]!.hash);

    const mergeFiles = (await core.rpc.call('git.commitFiles', {
      conversationId: conv.id,
      commit: mergeCommit!.hash,
      parent: mergeCommit!.parents[0] ?? null,
    })) as {
      files: Array<{ path: string; originalPath: string | null; status: string }>;
      truncated: boolean;
    };
    expect(mergeFiles.files).toEqual([
      { path: 'feature.txt', originalPath: null, status: 'added' },
    ]);

    const mainChange = allLog.commits.find((commit) => commit.subject === 'main change')!;
    const mainFiles = (await core.rpc.call('git.commitFiles', {
      conversationId: conv.id,
      commit: mainChange.hash,
      parent: mainChange.parents[0] ?? null,
    })) as { files: Array<{ path: string; status: string }> };
    expect(mainFiles.files).toEqual([
      { path: 'src/a.txt', originalPath: null, status: 'modified' },
    ]);
    const commitDiff = (await core.rpc.call('git.commitDiff', {
      conversationId: conv.id,
      commit: mainChange.hash,
      parent: mainChange.parents[0] ?? null,
      path: 'src/a.txt',
    })) as { diffText: string; binary: boolean };
    expect(commitDiff.binary).toBe(false);
    expect(commitDiff.diffText).toContain('+main');

    const rootCommit = allLog.commits.find((commit) => commit.parents.length === 0)!;
    const rootFiles = (await core.rpc.call('git.commitFiles', {
      conversationId: conv.id,
      commit: rootCommit.hash,
      parent: null,
    })) as { files: Array<{ path: string; status: string }> };
    expect(rootFiles.files.map((file) => file.path)).toEqual(
      expect.arrayContaining(['both.txt', 'src/a.txt', 'rename-me.txt']),
    );
    const rootDiff = (await core.rpc.call('git.commitDiff', {
      conversationId: conv.id,
      commit: rootCommit.hash,
      parent: null,
      path: 'src/a.txt',
    })) as { diffText: string };
    expect(rootDiff.diffText).toContain('+one');
  }, 60_000);

  it('stages, unstages, discards tracked changes and commits local changes', async () => {
    const repo = makeRepo();
    const { stack, conv } = await setup(repo);
    const core = stack.core;

    writeFileSync(path.join(repo, 'src', 'a.txt'), 'one\ntwo\n');
    writeFileSync(path.join(repo, 'new.txt'), 'untracked\n');
    writeFileSync(path.join(repo, 'both.txt'), 'staged\n');
    git(repo, ['add', 'both.txt']);
    writeFileSync(path.join(repo, 'both.txt'), 'staged\nunstaged\n');

    await core.rpc.call('git.stage', { conversationId: conv.id, paths: ['src/a.txt', 'new.txt'] });
    let status = (await core.rpc.call('git.status', { conversationId: conv.id })) as {
      files: Array<{ path: string; status: string; staged: boolean }>;
    };
    expect(status.files).toEqual(
      expect.arrayContaining([
        { path: 'src/a.txt', originalPath: null, status: 'modified', staged: true },
        { path: 'new.txt', originalPath: null, status: 'added', staged: true },
        { path: 'both.txt', originalPath: null, status: 'modified', staged: true },
        { path: 'both.txt', originalPath: null, status: 'modified', staged: false },
      ]),
    );

    await core.rpc.call('git.unstage', {
      conversationId: conv.id,
      files: [{ path: 'new.txt' }],
    });
    status = (await core.rpc.call('git.status', { conversationId: conv.id })) as typeof status;
    expect(status.files).toEqual(
      expect.arrayContaining([
        { path: 'new.txt', originalPath: null, status: 'untracked', staged: false },
      ]),
    );

    // Discard restores the index version of both.txt while keeping its staged change.
    await core.rpc.call('git.discard', { conversationId: conv.id, paths: ['both.txt'] });
    expect(readFileSync(path.join(repo, 'both.txt'), 'utf8').replaceAll('\r\n', '\n')).toBe(
      'staged\n',
    );
    status = (await core.rpc.call('git.status', { conversationId: conv.id })) as typeof status;
    expect(status.files.filter((entry) => entry.path === 'both.txt')).toEqual([
      { path: 'both.txt', originalPath: null, status: 'modified', staged: true },
    ]);

    // Untracked paths are never deleted by discard.
    await expect(
      core.rpc.call('git.discard', { conversationId: conv.id, paths: ['new.txt'] }),
    ).rejects.toMatchObject({ code: 'GIT_WRITE_FAILED' });
    expect(existsSync(path.join(repo, 'new.txt'))).toBe(true);

    await expect(
      core.rpc.call('git.commit', { conversationId: conv.id, message: '   ', stageAll: false }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const committed = (await core.rpc.call('git.commit', {
      conversationId: conv.id,
      message: 'feat: staged commit\n\nbody',
      stageAll: false,
    })) as { hash: string; subject: string };
    expect(committed.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(committed.subject).toBe('feat: staged commit');
    status = (await core.rpc.call('git.status', { conversationId: conv.id })) as typeof status;
    expect(status.files).toEqual([
      { path: 'new.txt', originalPath: null, status: 'untracked', staged: false },
    ]);

    // Commit All stages remaining tracked + untracked paths before committing.
    const allCommitted = (await core.rpc.call('git.commit', {
      conversationId: conv.id,
      message: 'chore: commit all',
      stageAll: true,
    })) as { hash: string; subject: string };
    expect(allCommitted.subject).toBe('chore: commit all');
    status = (await core.rpc.call('git.status', { conversationId: conv.id })) as typeof status;
    expect(status.files).toEqual([]);

    const log = (await core.rpc.call('git.log', {
      conversationId: conv.id,
      filter: 'auto',
      limit: 5,
      skip: 0,
    })) as { commits: Array<{ hash: string; subject: string }> };
    expect(log.commits[0]).toMatchObject({
      hash: allCommitted.hash,
      subject: 'chore: commit all',
    });
  }, 60_000);

  it('handles unborn repositories and scopes log + writes to a workdir subdirectory', async () => {
    const repo = makeTempDir('kepcup-git-unborn-');
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.name', 'fixture']);
    git(repo, ['config', 'user.email', 'fixture@localhost']);
    const { stack, conv } = await setup(repo);
    const core = stack.core;

    const emptyLog = (await core.rpc.call('git.log', {
      conversationId: conv.id,
      filter: 'auto',
      limit: 50,
      skip: 0,
    })) as {
      commits: unknown[];
      hasMore: boolean;
      truncated: boolean;
      head: string | null;
      currentRef: string | null;
    };
    expect(emptyLog).toMatchObject({
      commits: [],
      hasMore: false,
      truncated: false,
      head: null,
      currentRef: 'main',
    });
    const emptyAllLog = (await core.rpc.call('git.log', {
      conversationId: conv.id,
      filter: 'all',
      limit: 50,
      skip: 0,
    })) as typeof emptyLog;
    expect(emptyAllLog).toMatchObject({ commits: [], hasMore: false, truncated: false });

    writeFileSync(path.join(repo, 'first.txt'), 'first\n');
    await core.rpc.call('git.stage', { conversationId: conv.id, paths: ['first.txt'] });
    await core.rpc.call('git.unstage', {
      conversationId: conv.id,
      files: [{ path: 'first.txt' }],
    });
    const status = (await core.rpc.call('git.status', { conversationId: conv.id })) as {
      files: Array<{ path: string; status: string; staged: boolean }>;
    };
    expect(status.files).toEqual([
      { path: 'first.txt', originalPath: null, status: 'untracked', staged: false },
    ]);
    await core.rpc.call('git.stage', { conversationId: conv.id, paths: ['first.txt'] });
    const first = (await core.rpc.call('git.commit', {
      conversationId: conv.id,
      message: 'initial commit',
      stageAll: false,
    })) as { hash: string; subject: string };
    expect(first.subject).toBe('initial commit');

    // Subdirectory workdir: log is filtered to commits touching that subtree,
    // and stage/unstage/commit stay scoped to the workdir pathspec.
    mkdirSync(path.join(repo, 'pkg'), { recursive: true });
    writeFileSync(path.join(repo, 'pkg', 'sub.txt'), 'sub\n');
    git(repo, ['add', 'pkg/sub.txt']);
    git(repo, ['commit', '-q', '-m', 'pkg commit']);
    writeFileSync(path.join(repo, 'root-only.txt'), 'root\n');
    git(repo, ['add', 'root-only.txt']);
    git(repo, ['commit', '-q', '-m', 'root only commit']);

    const subSetup = await setup(path.join(repo, 'pkg'));
    const subCore = subSetup.stack.core;
    const subLog = (await subCore.rpc.call('git.log', {
      conversationId: subSetup.conv.id,
      filter: 'auto',
      limit: 50,
      skip: 0,
    })) as { commits: Array<{ hash: string; subject: string; parents: string[] }> };
    expect(subLog.commits.map((commit) => commit.subject)).toEqual(['pkg commit']);
    const subCommit = subLog.commits[0]!;
    const subFiles = (await subCore.rpc.call('git.commitFiles', {
      conversationId: subSetup.conv.id,
      commit: subCommit.hash,
      parent: subCommit.parents[0] ?? null,
    })) as { files: Array<{ path: string; status: string }> };
    expect(subFiles.files).toEqual([{ path: 'sub.txt', originalPath: null, status: 'added' }]);
    writeFileSync(path.join(repo, 'pkg', 'sub.txt'), 'sub\nchange\n');
    writeFileSync(path.join(repo, 'root-only.txt'), 'root\nchange\n');
    await subCore.rpc.call('git.stage', { conversationId: subSetup.conv.id, paths: ['sub.txt'] });
    const subStatus = (await subCore.rpc.call('git.status', {
      conversationId: subSetup.conv.id,
    })) as { files: Array<{ path: string; status: string; staged: boolean }> };
    expect(subStatus.files).toEqual([
      { path: 'sub.txt', originalPath: null, status: 'modified', staged: true },
    ]);
  }, 60_000);

  it('disables textconv on untracked diffs and fsmonitor hooks during status', async () => {
    const repo = makeRepo();
    const { stack, conv } = await setup(repo);
    const core = stack.core;
    const markerDir = makeTempDir('kepcup-git-hook-');
    const script = path.join(markerDir, 'hook.cjs');
    const marker = path.join(markerDir, 'ran.txt');
    writeFileSync(script, "require('node:fs').writeFileSync(process.argv[2], 'ran');\n");
    const command = `"${process.execPath}" "${script}" "${marker}"`;
    writeFileSync(path.join(repo, '.gitattributes'), '*.evil diff=evil\n');
    writeFileSync(path.join(repo, 'evil.evil'), 'secret stuff\n');
    git(repo, ['config', 'diff.evil.textconv', command]);
    rmSync(marker, { force: true });
    const diff = (await core.rpc.call('git.diff', {
      conversationId: conv.id,
      path: 'evil.evil',
      staged: false,
    })) as { diffText: string; binary: boolean };
    expect(diff.binary).toBe(false);
    expect(diff.diffText).toContain('+secret stuff');
    expect(existsSync(marker)).toBe(false);

    git(repo, ['config', 'core.fsmonitor', command]);
    rmSync(marker, { force: true });
    const status = (await core.rpc.call('git.status', { conversationId: conv.id })) as {
      isRepo: boolean;
    };
    expect(status.isRepo).toBe(true);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  it('rejects committing staged paths outside a subdirectory workdir', async () => {
    const repo = makeRepo();
    const sub = path.join(repo, 'src');
    const { stack, conv } = await setup(sub);
    const core = stack.core;
    const headBefore = git(repo, ['rev-parse', 'HEAD']).trim();

    writeFileSync(path.join(repo, 'both.txt'), 'outside staged\n');
    git(repo, ['add', 'both.txt']);
    writeFileSync(path.join(sub, 'a.txt'), 'inside staged\n');
    await core.rpc.call('git.stage', { conversationId: conv.id, paths: ['a.txt'] });

    await expect(
      core.rpc.call('git.commit', {
        conversationId: conv.id,
        message: 'must reject outside staged',
        stageAll: false,
      }),
    ).rejects.toMatchObject({ code: 'GIT_WRITE_FAILED' });
    expect(git(repo, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);

    await expect(
      core.rpc.call('git.commit', {
        conversationId: conv.id,
        message: 'still rejects outside staged',
        stageAll: true,
      }),
    ).rejects.toMatchObject({ code: 'GIT_WRITE_FAILED' });
    expect(git(repo, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);

    git(repo, ['restore', '--staged', 'both.txt']);
    const committed = (await core.rpc.call('git.commit', {
      conversationId: conv.id,
      message: 'inside only',
      stageAll: false,
    })) as { subject: string };
    expect(committed.subject).toBe('inside only');
    const changed = git(repo, ['show', '--name-only', '--pretty=format:', 'HEAD'])
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(changed).toEqual(['src/a.txt']);
  }, 60_000);

  it('unstages staged renames with their source path and unborn modified/deleted files', async () => {
    const repo = makeRepo();
    git(repo, ['mv', 'rename-me.txt', 'moved.txt']);
    const { stack, conv } = await setup(repo);
    const core = stack.core;
    type StatusShape = {
      isRepo: true;
      files: Array<{
        path: string;
        originalPath: string | null;
        status: string;
        staged: boolean;
      }>;
    };
    let status = (await core.rpc.call('git.status', { conversationId: conv.id })) as StatusShape;
    expect(status.files).toEqual([
      { path: 'moved.txt', originalPath: 'rename-me.txt', status: 'renamed', staged: true },
    ]);
    await core.rpc.call('git.unstage', {
      conversationId: conv.id,
      files: [{ path: 'moved.txt', originalPath: 'rename-me.txt' }],
    });
    expect(git(repo, ['diff', '--cached', '--name-only']).trim()).toBe('');
    status = (await core.rpc.call('git.status', { conversationId: conv.id })) as StatusShape;
    expect(status.files.some((entry) => entry.staged)).toBe(false);
    expect(status.files).toEqual(
      expect.arrayContaining([
        { path: 'moved.txt', originalPath: null, status: 'untracked', staged: false },
        { path: 'rename-me.txt', originalPath: null, status: 'deleted', staged: false },
      ]),
    );

    const unbornRepo = makeTempDir('kepcup-git-unborn-modified-');
    git(unbornRepo, ['init', '-q', '-b', 'main']);
    git(unbornRepo, ['config', 'user.name', 'fixture']);
    git(unbornRepo, ['config', 'user.email', 'fixture@localhost']);
    const unborn = await setup(unbornRepo);
    writeFileSync(path.join(unbornRepo, 'a.txt'), 'one\n');
    await unborn.stack.core.rpc.call('git.stage', {
      conversationId: unborn.conv.id,
      paths: ['a.txt'],
    });
    writeFileSync(path.join(unbornRepo, 'a.txt'), 'two\n');
    await unborn.stack.core.rpc.call('git.unstage', {
      conversationId: unborn.conv.id,
      files: [{ path: 'a.txt' }],
    });
    expect(git(unbornRepo, ['ls-files']).trim()).toBe('');
    const untrackedStatus = (await unborn.stack.core.rpc.call('git.status', {
      conversationId: unborn.conv.id,
    })) as StatusShape;
    expect(untrackedStatus.files).toEqual([
      { path: 'a.txt', originalPath: null, status: 'untracked', staged: false },
    ]);

    await unborn.stack.core.rpc.call('git.stage', {
      conversationId: unborn.conv.id,
      paths: ['a.txt'],
    });
    rmSync(path.join(unbornRepo, 'a.txt'));
    await unborn.stack.core.rpc.call('git.unstage', {
      conversationId: unborn.conv.id,
      files: [{ path: 'a.txt' }],
    });
    expect(git(unbornRepo, ['ls-files']).trim()).toBe('');
  }, 60_000);

  it('keeps merge/empty commits at the repo root and limits all filter to branches/remotes/tags', async () => {
    const repo = makeRepo();
    git(repo, ['checkout', '-q', '-b', 'feature']);
    writeFileSync(path.join(repo, 'feature.txt'), 'feature\n');
    git(repo, ['add', 'feature.txt']);
    git(repo, ['commit', '-q', '-m', 'feature tip']);
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['merge', '--no-ff', '-q', 'feature', '-m', 'merge feature']);
    git(repo, ['commit', '--allow-empty', '-q', '-m', 'empty marker']);
    writeFileSync(path.join(repo, 'src', 'a.txt'), 'stash me\n');
    git(repo, ['stash', 'push', '-q', '-m', 'stash marker']);
    git(repo, ['notes', 'add', '-m', 'note marker', 'HEAD']);
    const stashHash = git(repo, ['rev-parse', 'refs/stash']).trim();
    const notesHash = git(repo, ['rev-parse', 'refs/notes/commits']).trim();
    const headHash = git(repo, ['rev-parse', 'HEAD']).trim();

    const { stack, conv } = await setup(repo);
    const core = stack.core;
    type LogShape = {
      commits: Array<{ hash: string; subject: string; parents: string[] }>;
      truncated: boolean;
      head: string | null;
      currentRef: string | null;
    };
    const autoLog = (await core.rpc.call('git.log', {
      conversationId: conv.id,
      filter: 'auto',
      limit: 50,
      skip: 0,
    })) as LogShape;
    expect(autoLog.truncated).toBe(false);
    expect(autoLog.head).toBe(headHash);
    expect(autoLog.commits[0]).toMatchObject({ hash: headHash, subject: 'empty marker' });
    const mergeCommit = autoLog.commits.find((commit) => commit.subject === 'merge feature');
    expect(mergeCommit?.parents).toHaveLength(2);
    const allLog = (await core.rpc.call('git.log', {
      conversationId: conv.id,
      filter: 'all',
      limit: 100,
      skip: 0,
    })) as LogShape;
    const allHashes = new Set(allLog.commits.map((commit) => commit.hash));
    expect(allHashes.has(headHash)).toBe(true);
    expect(allHashes.has(stashHash)).toBe(false);
    expect(allHashes.has(notesHash)).toBe(false);
    expect(allLog.commits.some((commit) => commit.subject.includes('stash marker'))).toBe(false);

    const orphanRepo = makeRepo();
    git(orphanRepo, ['checkout', '-q', '--orphan', 'fresh']);
    const orphan = await setup(orphanRepo);
    const orphanAuto = (await orphan.stack.core.rpc.call('git.log', {
      conversationId: orphan.conv.id,
      filter: 'auto',
      limit: 50,
      skip: 0,
    })) as LogShape;
    expect(orphanAuto.commits).toEqual([]);
    expect(orphanAuto.currentRef).toBe('fresh');
    expect(orphanAuto.head).toBeNull();
    const orphanAll = (await orphan.stack.core.rpc.call('git.log', {
      conversationId: orphan.conv.id,
      filter: 'all',
      limit: 50,
      skip: 0,
    })) as LogShape;
    expect(orphanAll.commits.length).toBeGreaterThan(0);
    expect(orphanAll.commits[0]?.hash).toBe(
      git(orphanRepo, ['rev-parse', 'refs/heads/main']).trim(),
    );
  }, 60_000);

  it('rejects git writes while a workdir lease is held or from a remote endpoint', async () => {
    const repo = makeRepo();
    const { stack, conv } = await setup(repo);
    const core = stack.core;
    writeFileSync(path.join(repo, 'src', 'a.txt'), 'lease\n');
    const runtime = core.services.workdirRuntime!;
    const holder = {
      runId: 'git_lease_holder',
      botId: null,
      conversationId: conv.id,
      loopType: 'host' as const,
    };
    const bound = await runtime.boundWorkdir(conv.id);
    await runtime.ensureWriteLease(holder, bound!.path);
    await expect(
      core.rpc.call('git.stage', { conversationId: conv.id, paths: ['src/a.txt'] }),
    ).rejects.toMatchObject({ code: 'LEASE_HELD' });
    await expect(
      core.rpc.call('git.commit', {
        conversationId: conv.id,
        message: 'blocked by lease',
        stageAll: false,
      }),
    ).rejects.toMatchObject({ code: 'LEASE_HELD' });
    await runtime.releaseRun(holder.runId);

    await core.rpc.call('git.stage', { conversationId: conv.id, paths: ['src/a.txt'] });
    const { withRemoteSource } = await import('../../src/remote/audit.js');
    const commitSpec = core.services.appMethods['git.commit']!;
    await expect(
      withRemoteSource('dev_test' as never, () =>
        commitSpec.handle({
          conversationId: conv.id,
          message: 'remote blocked',
          stageAll: false,
        }),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const committed = (await core.rpc.call('git.commit', {
      conversationId: conv.id,
      message: 'local ok',
      stageAll: false,
    })) as { subject: string };
    expect(committed.subject).toBe('local ok');
  }, 60_000);
});
