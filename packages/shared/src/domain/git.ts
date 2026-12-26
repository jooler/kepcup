import { z } from 'zod';

/**
 * Git workspace view for the Bot detail Git tab (VS Code-like source control):
 * the conversation's bound workdir is probed for a repository; status, history,
 * commit diffs and (local-only) write operations are scoped to that workdir.
 */

export const gitFileStatusSchema = z.enum([
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
  'typeChanged',
  'untracked',
  'conflicted',
]);
export type GitFileStatus = z.infer<typeof gitFileStatusSchema>;

export const gitChangedFileSchema = z.object({
  /** Path relative to the workdir root, using `/` separators. */
  path: z.string(),
  /** Previous path of a rename/copy, else null. */
  originalPath: z.string().nullable(),
  status: gitFileStatusSchema,
  /** True = index (staged) change, false = working tree change / untracked. */
  staged: z.boolean(),
});
export type GitChangedFile = z.infer<typeof gitChangedFileSchema>;

export const gitStatusResultSchema = z.discriminatedUnion('isRepo', [
  z.object({ isRepo: z.literal(false) }),
  z.object({
    isRepo: z.literal(true),
    /** Current branch name; null when HEAD is detached or unborn. */
    branch: z.string().nullable(),
    /** Full HEAD commit oid; null for an unborn branch. */
    head: z.string().nullable(),
    detached: z.boolean(),
    upstream: z.string().nullable(),
    ahead: z.number().int().nonnegative(),
    behind: z.number().int().nonnegative(),
    /** A rebase is in progress (`.git/rebase-merge` or `.git/rebase-apply` exists). */
    rebaseInProgress: z.boolean(),
    files: z.array(gitChangedFileSchema),
    /** More changed entries exist than `GIT_STATUS_MAX_FILES`. */
    truncated: z.boolean(),
  }),
]);
export type GitStatusResult = z.infer<typeof gitStatusResultSchema>;

export const gitDiffResultSchema = z.object({
  path: z.string(),
  originalPath: z.string().nullable(),
  /** Unified patch consumed by `@pierre/diffs`; empty for binary / empty diffs. */
  diffText: z.string(),
  binary: z.boolean(),
  truncated: z.boolean(),
});
export type GitDiffResult = z.infer<typeof gitDiffResultSchema>;

// --- Graph / history view ----------------------------------------------------

export const gitLogFilterSchema = z.enum(['auto', 'all']);
export type GitLogFilter = z.infer<typeof gitLogFilterSchema>;

export const gitCommitRefKindSchema = z.enum(['local', 'remote', 'tag']);
export type GitCommitRefKind = z.infer<typeof gitCommitRefKindSchema>;

export const gitCommitRefSchema = z.object({
  /** Display name: `main`, `origin/main`, `v1.0` (no `refs/...` prefix). */
  name: z.string(),
  kind: gitCommitRefKindSchema,
  /** True when the ref points at the current branch / detached HEAD. */
  isCurrent: z.boolean(),
});
export type GitCommitRef = z.infer<typeof gitCommitRefSchema>;

export const gitCommitSchema = z.object({
  hash: z.string(),
  shortHash: z.string(),
  parents: z.array(z.string()),
  authorName: z.string(),
  authorEmail: z.string(),
  /** Author timestamp in epoch milliseconds. */
  authoredAt: z.number().int().nonnegative(),
  subject: z.string(),
  /** Full commit message (capped by core); shown in hover/details. */
  message: z.string(),
  refs: z.array(gitCommitRefSchema),
});
export type GitCommit = z.infer<typeof gitCommitSchema>;

export const gitLogResultSchema = z.object({
  /** Empty array for an unborn branch / repository without commits. */
  commits: z.array(gitCommitSchema),
  hasMore: z.boolean(),
  /** The log output hit the core output cap; `commits` holds complete records only. */
  truncated: z.boolean(),
  /** Full HEAD oid when a commit exists, else null. */
  head: z.string().nullable(),
  /** Current branch name; null when detached or unborn. */
  currentRef: z.string().nullable(),
  upstream: z.string().nullable(),
  detached: z.boolean(),
});
export type GitLogResult = z.infer<typeof gitLogResultSchema>;

export const gitCommitFileSchema = z.object({
  path: z.string(),
  originalPath: z.string().nullable(),
  status: gitFileStatusSchema,
});
export type GitCommitFile = z.infer<typeof gitCommitFileSchema>;

export const gitCommitFilesResultSchema = z.object({
  files: z.array(gitCommitFileSchema),
  truncated: z.boolean(),
});
export type GitCommitFilesResult = z.infer<typeof gitCommitFilesResultSchema>;

export const gitCommitResultSchema = z.object({
  hash: z.string(),
  subject: z.string(),
});
export type GitCommitResult = z.infer<typeof gitCommitResultSchema>;

export const gitMutationResultSchema = z.object({
  ok: z.literal(true),
});
export type GitMutationResult = z.infer<typeof gitMutationResultSchema>;

// --- branches / tags / remotes / stashes --------------------------------------

export const gitBranchSchema = z.object({
  /** Local branch name (`main`) or remote-tracking short name (`origin/main`). */
  name: z.string(),
  isRemote: z.boolean(),
  isCurrent: z.boolean(),
  /** Upstream short name for local branches, else null. */
  upstream: z.string().nullable(),
  hash: z.string(),
});
export type GitBranch = z.infer<typeof gitBranchSchema>;

export const gitBranchesResultSchema = z.object({
  branches: z.array(gitBranchSchema),
  detached: z.boolean(),
  currentRef: z.string().nullable(),
});
export type GitBranchesResult = z.infer<typeof gitBranchesResultSchema>;

export const gitTagSchema = z.object({
  name: z.string(),
  hash: z.string(),
});
export type GitTag = z.infer<typeof gitTagSchema>;

export const gitTagsResultSchema = z.object({
  tags: z.array(gitTagSchema),
});
export type GitTagsResult = z.infer<typeof gitTagsResultSchema>;

/** Tag names reported by a remote (`git ls-remote --tags --refs <remote>`). */
export const gitRemoteTagsResultSchema = z.object({
  tags: z.array(z.string()),
});
export type GitRemoteTagsResult = z.infer<typeof gitRemoteTagsResultSchema>;

export const gitRemoteSchema = z.object({
  name: z.string(),
  fetchUrl: z.string(),
  pushUrl: z.string(),
});
export type GitRemote = z.infer<typeof gitRemoteSchema>;

export const gitRemotesResultSchema = z.object({
  remotes: z.array(gitRemoteSchema),
});
export type GitRemotesResult = z.infer<typeof gitRemotesResultSchema>;

export const gitStashSchema = z.object({
  /** Position in the stash stack (`stash@{index}`). */
  index: z.number().int().nonnegative(),
  ref: z.string(),
  hash: z.string(),
  /** First parent commit (base the stash was created from), else null. */
  parent: z.string().nullable(),
  /** Third parent commit holding untracked files (`--include-untracked`), else null. */
  untracked: z.string().nullable().default(null),
  message: z.string(),
  /** Stash creation time in epoch milliseconds. */
  createdAt: z.number().int().nonnegative(),
});
export type GitStash = z.infer<typeof gitStashSchema>;

export const gitStashesResultSchema = z.object({
  stashes: z.array(gitStashSchema),
});
export type GitStashesResult = z.infer<typeof gitStashesResultSchema>;

export const gitStashPushResultSchema = z.object({
  ok: z.literal(true),
  /** False when git reported there was nothing to stash. */
  stashed: z.boolean(),
});
export type GitStashPushResult = z.infer<typeof gitStashPushResultSchema>;
