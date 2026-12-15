import { describe, expect, it } from 'vitest';
import { GIT_STATUS_MAX_FILES } from '@kepcup/shared';
import {
  parseCommitFilesOutput,
  parseGitLogOutput,
  parsePorcelainV2Status,
} from '../../src/workdir/git-workspace.js';

function record(line: string): string {
  return `${line}\0`;
}

describe('parsePorcelainV2Status', () => {
  it('parses branch headers, staged / unstaged pairs, renames, conflicts and untracked files', () => {
    const raw =
      record('# branch.oid 0123456789abcdef0123456789abcdef01234567') +
      record('# branch.head feature/git-tab') +
      record('# branch.upstream origin/feature/git-tab') +
      record('# branch.ab +2 -1') +
      record('1 .M N... 100644 100644 100644 aaaa bbbb src/a.ts') +
      record('1 A. N... 000000 100644 100644 0000 aaaa staged.ts') +
      record('1 AM N... 100644 100644 100644 aaaa bbbb both.ts') +
      record('2 R. N... 100644 100644 100644 aaaa aaaa R100 new name.ts') +
      record('old name.ts') +
      record('u UU N... 100644 100644 100644 100644 aaaa bbbb cccc conflict.ts') +
      record('? untracked file.txt');
    const parsed = parsePorcelainV2Status(raw);
    expect(parsed).toMatchObject({
      branch: 'feature/git-tab',
      head: '0123456789abcdef0123456789abcdef01234567',
      detached: false,
      upstream: 'origin/feature/git-tab',
      ahead: 2,
      behind: 1,
      truncated: false,
    });
    expect(parsed.files).toEqual([
      { path: 'both.ts', originalPath: null, status: 'added', staged: true },
      { path: 'both.ts', originalPath: null, status: 'modified', staged: false },
      { path: 'conflict.ts', originalPath: null, status: 'conflicted', staged: false },
      { path: 'new name.ts', originalPath: 'old name.ts', status: 'renamed', staged: true },
      { path: 'src/a.ts', originalPath: null, status: 'modified', staged: false },
      { path: 'staged.ts', originalPath: null, status: 'added', staged: true },
      { path: 'untracked file.txt', originalPath: null, status: 'untracked', staged: false },
    ]);
  });

  it('strips the repo prefix for a subdirectory workdir and skips paths outside it', () => {
    const raw =
      record('# branch.oid aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') +
      record('# branch.head main') +
      record('1 .M N... 100644 100644 100644 aaaa bbbb sub/src/a.ts') +
      record('2 R. N... 100644 100644 100644 aaaa aaaa R100 sub/new.ts') +
      record('sub/old.ts') +
      record('? outside.txt');
    const parsed = parsePorcelainV2Status(raw, 'sub/');
    expect(parsed.files).toEqual([
      { path: 'new.ts', originalPath: 'old.ts', status: 'renamed', staged: true },
      { path: 'src/a.ts', originalPath: null, status: 'modified', staged: false },
    ]);
  });

  it('handles detached and unborn HEAD', () => {
    const detached = parsePorcelainV2Status(
      record('# branch.oid abcdefabcdefabcdefabcdefabcdefabcdefabcd') +
        record('# branch.head (detached)'),
    );
    expect(detached.detached).toBe(true);
    expect(detached.branch).toBeNull();
    expect(detached.head).toBe('abcdefabcdefabcdefabcdefabcdefabcdefabcd');

    const unborn = parsePorcelainV2Status(
      record('# branch.oid (initial)') + record('# branch.head main'),
    );
    expect(unborn.detached).toBe(false);
    expect(unborn.branch).toBe('main');
    expect(unborn.head).toBeNull();
  });

  it('caps the file list and marks it truncated', () => {
    const raw = Array.from({ length: GIT_STATUS_MAX_FILES + 3 }, (_, index) =>
      record(`1 .M N... 100644 100644 100644 aaaa bbbb f${String(index).padStart(4, '0')}.ts`),
    ).join('');
    const parsed = parsePorcelainV2Status(raw);
    expect(parsed.files).toHaveLength(GIT_STATUS_MAX_FILES);
    expect(parsed.truncated).toBe(true);
  });

  it('maps type changes to typeChanged and ignores malformed records', () => {
    const parsed = parsePorcelainV2Status(
      record('1 .T N... 100644 100644 100644 aaaa bbbb type.ts') +
        record('1 .M N... truncated-record') +
        record('! ignored.ts'),
    );
    expect(parsed.files).toEqual([
      { path: 'type.ts', originalPath: null, status: 'typeChanged', staged: false },
    ]);
  });
});

describe('parseGitLogOutput', () => {
  it('parses commit fields, parents, messages and sorted decorations', () => {
    const sep = '\x1f';
    const raw =
      [
        'a'.repeat(40),
        'aaaaaaa',
        `${'b'.repeat(40)} ${'c'.repeat(40)}`,
        'Alice',
        'alice@example.com',
        '1700000000',
        'HEAD -> refs/heads/main, refs/remotes/origin/main, refs/remotes/origin/HEAD -> refs/remotes/origin/main, tag: refs/tags/v1.0',
        'Merge feature\n\nBody line',
      ].join(sep) + '\0';
    const parsed = parseGitLogOutput(raw, 50, 'main');
    expect(parsed.hasMore).toBe(false);
    expect(parsed.commits).toEqual([
      {
        hash: 'a'.repeat(40),
        shortHash: 'aaaaaaa',
        parents: ['b'.repeat(40), 'c'.repeat(40)],
        authorName: 'Alice',
        authorEmail: 'alice@example.com',
        authoredAt: 1_700_000_000_000,
        subject: 'Merge feature',
        message: 'Merge feature\n\nBody line',
        refs: [
          { name: 'main', kind: 'local', isCurrent: true },
          { name: 'origin/main', kind: 'remote', isCurrent: false },
          { name: 'v1.0', kind: 'tag', isCurrent: false },
        ],
      },
    ]);
  });

  it('reports hasMore when more records than limit were returned', () => {
    const sep = '\x1f';
    const make = (hash: string): string =>
      [hash, hash.slice(0, 7), '', 'A', 'a@b', '1700000000', '', 'msg'].join(sep) + '\0';
    const parsed = parseGitLogOutput(make('a'.repeat(40)) + make('b'.repeat(40)), 1);
    expect(parsed.commits).toHaveLength(1);
    expect(parsed.hasMore).toBe(true);
  });
});

describe('parseCommitFilesOutput', () => {
  it('parses A/M/D/R/C/T statuses, filters prefix scope and sorts by path', () => {
    const raw = [
      'M',
      'sub/a.txt',
      'A',
      'sub/new.txt',
      'D',
      'sub/gone.txt',
      'R100',
      'sub/old.txt',
      'sub/renamed.txt',
      'C90',
      'sub/copy-from.txt',
      'sub/copy-to.txt',
      'T',
      'sub/type.txt',
      'M',
      'outside.txt',
    ]
      .map((token) => `${token}\0`)
      .join('');
    const parsed = parseCommitFilesOutput(raw, 'sub/');
    expect(parsed.truncated).toBe(false);
    expect(parsed.files).toEqual([
      { path: 'a.txt', originalPath: null, status: 'modified' },
      { path: 'copy-to.txt', originalPath: 'copy-from.txt', status: 'copied' },
      { path: 'gone.txt', originalPath: null, status: 'deleted' },
      { path: 'new.txt', originalPath: null, status: 'added' },
      { path: 'renamed.txt', originalPath: 'old.txt', status: 'renamed' },
      { path: 'type.txt', originalPath: null, status: 'typeChanged' },
    ]);
  });
});
