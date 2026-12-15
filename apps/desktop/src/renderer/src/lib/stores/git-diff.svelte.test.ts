import { beforeEach, describe, expect, it } from 'vitest';
import { gitDiff } from './git-diff.svelte';

describe('gitDiff store', () => {
  beforeEach(() => {
    gitDiff.target = null;
  });

  it('opens a target and closes it without restoring focus by default', () => {
    const target = {
      conversationId: 'conv_1',
      path: 'src/a.ts',
      originalPath: null,
      status: 'modified' as const,
      staged: false,
    };
    gitDiff.open(target);
    expect(gitDiff.target).toEqual(target);
    gitDiff.close();
    expect(gitDiff.target).toBeNull();
  });

  it('replaces the target when another file is opened', () => {
    gitDiff.open({
      conversationId: 'conv_1',
      path: 'a.ts',
      originalPath: null,
      status: 'modified',
      staged: false,
    });
    gitDiff.open({
      conversationId: 'conv_1',
      path: 'b.ts',
      originalPath: 'a.ts',
      status: 'renamed',
      staged: true,
    });
    expect(gitDiff.target?.path).toBe('b.ts');
    expect(gitDiff.target?.originalPath).toBe('a.ts');
    expect(gitDiff.target?.staged).toBe(true);
  });
});
