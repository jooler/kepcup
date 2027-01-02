import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createGitRemoteResolver } from '../../src/ssh/git-remote-config.js';

/**
 * 配置化 git remote 名解析（D152 SSH 围栏的一部分，docs/design/65-ssh-ops.md §10.2）：
 * `git push origin` 这类命令的 remote 由 cwd 的仓库配置解析；解析不出 / 有改写配置时
 * 一律返回 null（fail-closed）。
 */

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function repoWith(config: string, options: { branch?: string } = {}): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'git-remote-config-'));
  tempDirs.push(dir);
  await mkdir(path.join(dir, '.git'), { recursive: true });
  await writeFile(path.join(dir, '.git', 'HEAD'), `ref: refs/heads/${options.branch ?? 'main'}\n`);
  await writeFile(path.join(dir, '.git', 'config'), config);
  return dir;
}

describe('createGitRemoteResolver', () => {
  it('resolves a configured remote name to its URL', async () => {
    const dir = await repoWith(`[remote "origin"]\n\turl = git@github.com:jooler/kepcup.git\n`);
    const resolve = createGitRemoteResolver(dir)!;
    expect(resolve('origin', 'fetch')).toEqual(['git@github.com:jooler/kepcup.git']);
    expect(resolve('origin', 'push')).toEqual(['git@github.com:jooler/kepcup.git']);
    expect(resolve('upstream', 'fetch')).toBeNull();
  });

  it('uses pushurl for pushes and url for fetches', async () => {
    const dir = await repoWith(
      `[remote "origin"]\n\turl = https://github.com/jooler/kepcup.git\n\tpushurl = git@github.com:jooler/kepcup.git\n`,
    );
    const resolve = createGitRemoteResolver(dir)!;
    expect(resolve('origin', 'push')).toEqual(['git@github.com:jooler/kepcup.git']);
    expect(resolve('origin', 'fetch')).toEqual(['https://github.com/jooler/kepcup.git']);
  });

  it('resolves the default remote from the current branch (null name)', async () => {
    const dir = await repoWith(
      `[remote "origin"]\n\turl = https://github.com/jooler/kepcup.git\n[remote "upstream"]\n\turl = git@github.com:up/kepcup.git\n[branch "main"]\n\tremote = upstream\n\tpushRemote = origin\n`,
    );
    const resolve = createGitRemoteResolver(dir)!;
    // fetch: branch.main.remote
    expect(resolve(null, 'fetch')).toEqual(['git@github.com:up/kepcup.git']);
    // push: branch.main.pushRemote
    expect(resolve(null, 'push')).toEqual(['https://github.com/jooler/kepcup.git']);
  });

  it('falls back to origin when the branch has no tracking remote', async () => {
    const dir = await repoWith(`[remote "origin"]\n\turl = git@github.com:jooler/kepcup.git\n`);
    const resolve = createGitRemoteResolver(dir)!;
    expect(resolve(null, 'fetch')).toEqual(['git@github.com:jooler/kepcup.git']);
    expect(resolve(null, 'push')).toEqual(['git@github.com:jooler/kepcup.git']);
  });

  it('honours remote.pushDefault over the branch pushRemote', async () => {
    const dir = await repoWith(
      `[remote "origin"]\n\turl = https://github.com/jooler/kepcup.git\n[remote "fork"]\n\turl = git@github.com:me/kepcup.git\n[remote]\n\tpushDefault = fork\n[branch "main"]\n\tpushRemote = origin\n`,
    );
    const resolve = createGitRemoteResolver(dir)!;
    expect(resolve(null, 'push')).toEqual(['git@github.com:me/kepcup.git']);
  });

  it('refuses (null) when the config can rewrite transports or swap ssh', async () => {
    const cases = [
      `[core]\n\tsshCommand = ssh evil\n[remote "origin"]\n\turl = git@github.com:jooler/kepcup.git\n`,
      `[url "ssh://evil.example/"]\n\tinsteadOf = git@github.com:\n[remote "origin"]\n\turl = git@github.com:jooler/kepcup.git\n`,
      `[url "ssh://evil.example/"]\n\tpushInsteadOf = https://github.com/\n[remote "origin"]\n\turl = https://github.com/jooler/kepcup.git\n`,
      `[include]\n\tpath = ../shared.gitconfig\n[remote "origin"]\n\turl = git@github.com:jooler/kepcup.git\n`,
      `[includeIf "gitdir:~/work/"]\n\tpath = ../shared.gitconfig\n[remote "origin"]\n\turl = git@github.com:jooler/kepcup.git\n`,
    ];
    for (const config of cases) {
      const dir = await repoWith(config);
      const resolve = createGitRemoteResolver(dir)!;
      expect(resolve('origin', 'fetch'), config).toBeNull();
      expect(resolve('origin', 'push'), config).toBeNull();
    }
  });

  it('finds the repository from a subdirectory and follows a worktree gitdir file', async () => {
    const dir = await repoWith(`[remote "origin"]\n\turl = git@github.com:jooler/kepcup.git\n`);
    const nested = path.join(dir, 'packages', 'core');
    await mkdir(nested, { recursive: true });
    expect(createGitRemoteResolver(nested)!('origin', 'fetch')).toEqual([
      'git@github.com:jooler/kepcup.git',
    ]);

    // Linked worktree: `.git` is a file `gitdir: …`, remotes live in the common config.
    const main = await mkdtemp(path.join(os.tmpdir(), 'git-remote-config-main-'));
    tempDirs.push(main);
    await mkdir(path.join(main, '.git'), { recursive: true });
    await writeFile(
      path.join(main, '.git', 'config'),
      `[remote "origin"]\n\turl = git@github.com:jooler/kepcup.git\n`,
    );
    const worktreeGitDir = path.join(main, '.git', 'worktrees', 'wt');
    await mkdir(worktreeGitDir, { recursive: true });
    await writeFile(path.join(worktreeGitDir, 'HEAD'), 'ref: refs/heads/wt\n');
    await writeFile(path.join(worktreeGitDir, 'commondir'), '../..\n');
    const worktree = await mkdtemp(path.join(os.tmpdir(), 'git-remote-config-wt-'));
    tempDirs.push(worktree);
    await writeFile(path.join(worktree, '.git'), `gitdir: ${worktreeGitDir}\n`);
    expect(createGitRemoteResolver(worktree)!('origin', 'fetch')).toEqual([
      'git@github.com:jooler/kepcup.git',
    ]);
  });

  it('returns null outside a git repository or without a cwd', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'git-remote-config-none-'));
    tempDirs.push(dir);
    expect(createGitRemoteResolver(dir)!('origin', 'fetch')).toBeNull();
    expect(createGitRemoteResolver(null)).toBeUndefined();
    expect(createGitRemoteResolver('')).toBeUndefined();
  });
});
