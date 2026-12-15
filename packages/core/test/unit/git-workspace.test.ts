import { describe, expect, it } from 'vitest';
import { GIT_STATUS_MAX_FILES } from '@kepcup/shared';
import { parsePorcelainV2Status } from '../../src/workdir/git-workspace.js';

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

  it('maps type changes to modified and ignores malformed records', () => {
    const parsed = parsePorcelainV2Status(
      record('1 .T N... 100644 100644 100644 aaaa bbbb type.ts') +
        record('1 .M N... truncated-record') +
        record('! ignored.ts'),
    );
    expect(parsed.files).toEqual([
      { path: 'type.ts', originalPath: null, status: 'modified', staged: false },
    ]);
  });
});
