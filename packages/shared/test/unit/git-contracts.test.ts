import { describe, expect, it } from 'vitest';
import {
  APP_RPC_METHODS,
  GIT_DIFF_MAX_BYTES,
  GIT_LOG_MAX_LIMIT,
  GIT_MUTATION_MAX_PATHS,
  GIT_STATUS_MAX_FILES,
  gitCommitDiffInputSchema,
  gitCommitDiffOutputSchema,
  gitCommitFilesInputSchema,
  gitCommitFilesOutputSchema,
  gitCommitInputSchema,
  gitCommitOutputSchema,
  gitDiffInputSchema,
  gitDiffOutputSchema,
  gitDiscardInputSchema,
  gitDiscardOutputSchema,
  gitLogInputSchema,
  gitLogOutputSchema,
  gitStageInputSchema,
  gitStageOutputSchema,
  gitStatusInputSchema,
  gitStatusOutputSchema,
  gitUnstageInputSchema,
  gitUnstageOutputSchema,
  rpcMethodSchemas,
} from '../../src/index.js';

describe('git workspace RPC contracts', () => {
  it('registers git write / graph RPCs with zod io schemas', () => {
    expect(rpcMethodSchemas['git.status']).toEqual({
      input: gitStatusInputSchema,
      output: gitStatusOutputSchema,
    });
    expect(rpcMethodSchemas['git.diff']).toEqual({
      input: gitDiffInputSchema,
      output: gitDiffOutputSchema,
    });
    for (const [name, schema] of [
      ['git.log', { input: gitLogInputSchema, output: gitLogOutputSchema }],
      ['git.commitFiles', { input: gitCommitFilesInputSchema, output: gitCommitFilesOutputSchema }],
      ['git.commitDiff', { input: gitCommitDiffInputSchema, output: gitCommitDiffOutputSchema }],
      ['git.stage', { input: gitStageInputSchema, output: gitStageOutputSchema }],
      ['git.unstage', { input: gitUnstageInputSchema, output: gitUnstageOutputSchema }],
      ['git.discard', { input: gitDiscardInputSchema, output: gitDiscardOutputSchema }],
      ['git.commit', { input: gitCommitInputSchema, output: gitCommitOutputSchema }],
    ] as const) {
      expect(rpcMethodSchemas[name]).toEqual(schema);
      expect(APP_RPC_METHODS).toContain(name);
    }
  });

  it('validates git log / commit / write inputs at the boundaries', () => {
    expect(gitLogInputSchema.parse({ conversationId: 'c1' })).toEqual({
      conversationId: 'c1',
      limit: 50,
      skip: 0,
      filter: 'auto',
    });
    expect(() =>
      gitLogInputSchema.parse({ conversationId: 'c1', limit: GIT_LOG_MAX_LIMIT + 1 }),
    ).toThrow();
    expect(() => gitLogInputSchema.parse({ conversationId: 'c1', filter: 'bogus' })).toThrow();
    expect(() =>
      gitCommitInputSchema.parse({ conversationId: 'c1', message: 'x', stageAll: false }),
    ).not.toThrow();
    expect(gitCommitInputSchema.parse({ conversationId: 'c1', message: 'x' }).stageAll).toBe(false);
    expect(() => gitStageInputSchema.parse({ conversationId: 'c1', paths: [] })).toThrow();
    expect(() =>
      gitStageInputSchema.parse({
        conversationId: 'c1',
        paths: Array.from(
          { length: GIT_MUTATION_MAX_PATHS + 1 },
          (_, index) => `f${String(index)}`,
        ),
      }),
    ).toThrow();
    expect(
      gitUnstageInputSchema.parse({
        conversationId: 'c1',
        files: [{ path: 'new.ts', originalPath: 'old.ts' }, { path: 'plain.ts' }],
      }).files,
    ).toEqual([{ path: 'new.ts', originalPath: 'old.ts' }, { path: 'plain.ts' }]);
    expect(() => gitUnstageInputSchema.parse({ conversationId: 'c1', files: [] })).toThrow();
    expect(() =>
      gitUnstageInputSchema.parse({
        conversationId: 'c1',
        paths: ['old-shape.ts'],
      }),
    ).toThrow();
    expect(() =>
      gitCommitFilesInputSchema.parse({ conversationId: 'c1', commit: 'not-a-hash' }),
    ).toThrow();
    expect(() =>
      gitCommitDiffInputSchema.parse({
        conversationId: 'c1',
        commit: 'a'.repeat(40),
        parent: null,
        path: 'a.txt',
      }),
    ).not.toThrow();
    expect(
      gitLogOutputSchema.parse({
        commits: [],
        hasMore: false,
        truncated: true,
        head: null,
        currentRef: 'main',
        upstream: null,
        detached: false,
      }).truncated,
    ).toBe(true);
    // typeChanged is part of the shared status enum now.
    expect(
      gitStatusOutputSchema.parse({
        isRepo: true,
        branch: 'main',
        head: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [{ path: 'x', originalPath: null, status: 'typeChanged', staged: false }],
        truncated: false,
      }).isRepo,
    ).toBe(true);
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
