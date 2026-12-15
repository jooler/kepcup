import { describe, expect, it } from 'vitest';
import {
  APP_RPC_METHODS,
  GIT_DIFF_MAX_BYTES,
  GIT_STATUS_MAX_FILES,
  gitDiffInputSchema,
  gitDiffOutputSchema,
  gitStatusInputSchema,
  gitStatusOutputSchema,
  rpcMethodSchemas,
} from '../../src/index.js';

describe('git workspace RPC contracts', () => {
  it('registers git.status / git.diff with zod io schemas', () => {
    expect(rpcMethodSchemas['git.status']).toEqual({
      input: gitStatusInputSchema,
      output: gitStatusOutputSchema,
    });
    expect(rpcMethodSchemas['git.diff']).toEqual({
      input: gitDiffInputSchema,
      output: gitDiffOutputSchema,
    });
    expect(APP_RPC_METHODS).toContain('git.status');
    expect(APP_RPC_METHODS).toContain('git.diff');
  });

  it('parses status results for tracked and non-repo workdirs', () => {
    expect(gitStatusOutputSchema.parse({ isRepo: false })).toEqual({ isRepo: false });
    const parsed = gitStatusOutputSchema.parse({
      isRepo: true,
      branch: 'main',
      head: 'a'.repeat(40),
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [
        { path: 'a.ts', originalPath: null, status: 'modified', staged: false },
        { path: 'b.ts', originalPath: 'a.ts', status: 'renamed', staged: true },
      ],
      truncated: false,
    });
    expect(parsed.isRepo).toBe(true);
  });

  it('rejects invalid diff inputs and keeps tunable caps exported', () => {
    expect(() =>
      gitDiffInputSchema.parse({ conversationId: 'conv_1', path: '', staged: false }),
    ).toThrow();
    expect(() => gitDiffInputSchema.parse({ conversationId: 'conv_1', path: 'a.ts' })).toThrow();
    expect(GIT_DIFF_MAX_BYTES).toBeGreaterThan(0);
    expect(GIT_STATUS_MAX_FILES).toBeGreaterThan(0);
  });
});
