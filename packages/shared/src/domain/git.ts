import { z } from 'zod';

/**
 * Read-only git workspace view for the Bot detail Git tab (VS Code-like source
 * control): the conversation's bound workdir is probed for a repository, its
 * working-tree/index status is grouped by the caller, and one changed path's
 * unified diff is fetched on demand.
 */

export const gitFileStatusSchema = z.enum([
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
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
