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
  gitBranchesInputSchema,
  gitBranchesOutputSchema,
  gitTagsInputSchema,
  gitTagsOutputSchema,
  gitRemotesInputSchema,
  gitRemotesOutputSchema,
  gitStashesInputSchema,
  gitStashesOutputSchema,
  gitCheckoutInputSchema,
  gitCheckoutOutputSchema,
  gitPullInputSchema,
  gitPullOutputSchema,
  gitPushInputSchema,
  gitPushOutputSchema,
  gitFetchInputSchema,
  gitFetchOutputSchema,
  gitBranchCreateInputSchema,
  gitBranchCreateOutputSchema,
  gitBranchDeleteInputSchema,
  gitBranchDeleteOutputSchema,
  gitBranchRenameInputSchema,
  gitBranchRenameOutputSchema,
  gitUndoCommitInputSchema,
  gitUndoCommitOutputSchema,
  gitRemoteAddInputSchema,
  gitRemoteAddOutputSchema,
  gitRemoteSetUrlInputSchema,
  gitRemoteSetUrlOutputSchema,
  gitRemoteRemoveInputSchema,
  gitRemoteRemoveOutputSchema,
  gitStashPushInputSchema,
  gitStashPushOutputSchema,
  gitStashApplyInputSchema,
  gitStashApplyOutputSchema,
  gitStashDropInputSchema,
  gitStashDropOutputSchema,
  gitTagCreateInputSchema,
  gitTagCreateOutputSchema,
  gitTagDeleteInputSchema,
  gitTagDeleteOutputSchema,
  gitStashDropAllInputSchema,
  gitStashDropAllOutputSchema,
  gitPushTagsInputSchema,
  gitPushTagsOutputSchema,
  gitMergeInputSchema,
  gitMergeOutputSchema,
  gitRebaseInputSchema,
  gitRebaseOutputSchema,
  gitRebaseAbortInputSchema,
  gitRebaseAbortOutputSchema,
  gitBranchDeleteRemoteInputSchema,
  gitBranchDeleteRemoteOutputSchema,
  gitTagDeleteRemoteInputSchema,
  gitTagDeleteRemoteOutputSchema,
  gitTagListRemoteInputSchema,
  gitTagListRemoteOutputSchema,
  gitWorktreeCreateInputSchema,
  gitWorktreeCreateOutputSchema,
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
        rebaseInProgress: false,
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
      rebaseInProgress: false,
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

  it('registers branch / tag / remote / stash / network RPCs and validates their inputs', () => {
    const contracts = [
      ['git.branches', gitBranchesInputSchema, gitBranchesOutputSchema],
      ['git.tags', gitTagsInputSchema, gitTagsOutputSchema],
      ['git.remotes', gitRemotesInputSchema, gitRemotesOutputSchema],
      ['git.stashes', gitStashesInputSchema, gitStashesOutputSchema],
      ['git.checkout', gitCheckoutInputSchema, gitCheckoutOutputSchema],
      ['git.pull', gitPullInputSchema, gitPullOutputSchema],
      ['git.push', gitPushInputSchema, gitPushOutputSchema],
      ['git.fetch', gitFetchInputSchema, gitFetchOutputSchema],
      ['git.branchCreate', gitBranchCreateInputSchema, gitBranchCreateOutputSchema],
      ['git.branchDelete', gitBranchDeleteInputSchema, gitBranchDeleteOutputSchema],
      ['git.branchRename', gitBranchRenameInputSchema, gitBranchRenameOutputSchema],
      ['git.undoCommit', gitUndoCommitInputSchema, gitUndoCommitOutputSchema],
      ['git.remoteAdd', gitRemoteAddInputSchema, gitRemoteAddOutputSchema],
      ['git.remoteSetUrl', gitRemoteSetUrlInputSchema, gitRemoteSetUrlOutputSchema],
      ['git.remoteRemove', gitRemoteRemoveInputSchema, gitRemoteRemoveOutputSchema],
      ['git.stashPush', gitStashPushInputSchema, gitStashPushOutputSchema],
      ['git.stashApply', gitStashApplyInputSchema, gitStashApplyOutputSchema],
      ['git.stashDrop', gitStashDropInputSchema, gitStashDropOutputSchema],
      ['git.tagCreate', gitTagCreateInputSchema, gitTagCreateOutputSchema],
      ['git.tagDelete', gitTagDeleteInputSchema, gitTagDeleteOutputSchema],
      ['git.stashDropAll', gitStashDropAllInputSchema, gitStashDropAllOutputSchema],
      ['git.pushTags', gitPushTagsInputSchema, gitPushTagsOutputSchema],
      ['git.merge', gitMergeInputSchema, gitMergeOutputSchema],
      ['git.rebase', gitRebaseInputSchema, gitRebaseOutputSchema],
      ['git.rebaseAbort', gitRebaseAbortInputSchema, gitRebaseAbortOutputSchema],
      [
        'git.branchDeleteRemote',
        gitBranchDeleteRemoteInputSchema,
        gitBranchDeleteRemoteOutputSchema,
      ],
      ['git.tagDeleteRemote', gitTagDeleteRemoteInputSchema, gitTagDeleteRemoteOutputSchema],
      ['git.tagListRemote', gitTagListRemoteInputSchema, gitTagListRemoteOutputSchema],
      ['git.worktreeCreate', gitWorktreeCreateInputSchema, gitWorktreeCreateOutputSchema],
    ] as const;
    for (const [name, input, output] of contracts) {
      expect(rpcMethodSchemas[name]).toEqual({ input, output });
      expect(APP_RPC_METHODS).toContain(name);
    }

    // Option-injection-looking ref names, whitespace and control characters are rejected.
    for (const badRef of ['--force', '-b', 'a b', 'a\nb', 'a..b', 'foo~1', 'foo^', 'foo:bar']) {
      expect(() => gitCheckoutInputSchema.parse({ conversationId: 'c1', ref: badRef })).toThrow();
      expect(() =>
        gitBranchCreateInputSchema.parse({ conversationId: 'c1', name: badRef }),
      ).toThrow();
      expect(() => gitTagCreateInputSchema.parse({ conversationId: 'c1', name: badRef })).toThrow();
    }
    expect(() =>
      gitCheckoutInputSchema.parse({ conversationId: 'c1', ref: 'feature/x' }),
    ).not.toThrow();
    expect(gitCheckoutInputSchema.parse({ conversationId: 'c1', ref: 'main' }).create).toBe(false);
    expect(gitPushInputSchema.parse({ conversationId: 'c1' }).setUpstream).toBe(false);
    expect(gitBranchDeleteInputSchema.parse({ conversationId: 'c1', name: 'old' }).force).toBe(
      false,
    );
    expect(() =>
      gitRemoteAddInputSchema.parse({
        conversationId: 'c1',
        name: '-x',
        url: 'https://example.com/r.git',
      }),
    ).toThrow();
    expect(() =>
      gitRemoteAddInputSchema.parse({
        conversationId: 'c1',
        name: 'origin',
        url: '--upload-pack=x',
      }),
    ).toThrow();
    expect(() =>
      gitRemoteAddInputSchema.parse({ conversationId: 'c1', name: 'origin', url: 'a\nb' }),
    ).toThrow();
    expect(() => gitStashApplyInputSchema.parse({ conversationId: 'c1', index: -1 })).toThrow();
    expect(gitStashApplyInputSchema.parse({ conversationId: 'c1', index: 0 }).pop).toBe(false);
    expect(gitStashPushInputSchema.parse({ conversationId: 'c1' }).includeUntracked).toBe(false);
    expect(
      gitCommitInputSchema.parse({ conversationId: 'c1', message: 'x', amend: true }).amend,
    ).toBe(true);
    expect(gitStashPushOutputSchema.parse({ ok: true, stashed: false }).stashed).toBe(false);
    // Commit amend validates message length through the shared schema.
    expect(() =>
      gitCommitInputSchema.parse({ conversationId: 'c1', message: 'x'.repeat(50000) }),
    ).toThrow();
    expect(gitCommitInputSchema.parse({ conversationId: 'c1', message: 'x' }).signoff).toBe(false);
    expect(gitPullInputSchema.parse({ conversationId: 'c1' }).rebase).toBe(false);
    expect(gitFetchInputSchema.parse({ conversationId: 'c1' })).toMatchObject({
      prune: false,
      all: false,
    });
    expect(gitStashPushInputSchema.parse({ conversationId: 'c1' }).staged).toBe(false);
    expect(() =>
      gitBranchDeleteRemoteInputSchema.parse({ conversationId: 'c1', remote: 'origin' }),
    ).toThrow();
    expect(() => gitMergeInputSchema.parse({ conversationId: 'c1', ref: '--no-ff' })).toThrow();
    expect(() => gitRebaseInputSchema.parse({ conversationId: 'c1', ref: 'a b' })).toThrow();
    expect(() =>
      gitTagListRemoteInputSchema.parse({ conversationId: 'c1', remote: '-x' }),
    ).toThrow();
    expect(() =>
      gitWorktreeCreateInputSchema.parse({ conversationId: 'c1', path: 'relative/dir' }),
    ).not.toThrow();
    expect(gitTagListRemoteOutputSchema.parse({ tags: ['v1.0.0'] }).tags).toEqual(['v1.0.0']);
  });
});
