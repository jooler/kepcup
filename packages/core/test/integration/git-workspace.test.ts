import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
});
