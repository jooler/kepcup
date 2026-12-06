/**
 * Static facts of the core async data-access codemod: where the source lives,
 * which files are exempt from rewriting, and which P1 slice every DB-touching
 * file belongs to.
 */
import fs from 'node:fs';
import path from 'node:path';
import { canonPath, posixPath } from './program.mjs';

export const CORE_PACKAGE = 'packages/core';
export const CORE_SRC = 'packages/core/src';
export const CORE_TEST = 'packages/core/test';
export const CONTRACT_MODULE = 'packages/core/src/data/types.js';

/** Never rewritten (SQLite-only by decision), but they take part in call propagation. */
export const EXEMPT_FILES = [
  `${CORE_SRC}/infra/db.ts`,
  `${CORE_SRC}/infra/migrate.ts`,
  `${CORE_SRC}/infra/backup.ts`,
  `${CORE_SRC}/widgets/query-gate.ts`,
  `${CORE_SRC}/widgets/query-runner.ts`,
];
export const EXEMPT_DIRS = [`${CORE_SRC}/data/`];

/**
 * File -> P1 slice, copied from the P0 inventory appendix (81 files that touch
 * the DB in `packages/core/src`, tests excluded). Files outside this table get
 * their slice from {@link DIRECTORY_SLICES} and are reported as "propagation
 * only".
 */
export const SLICE_BY_FILE = {
  // P1A: interface + SQLite adapter.
  'infra/db.ts': 'P1A',
  'infra/migrate.ts': 'P1A',
  'infra/backup.ts': 'P1A',
  'start.ts': 'P1A',
  'memory/manager.ts': 'P1A',
  'wiki/index-manager.ts': 'P1A',
  // P1B: low-level domain.
  'domain/conversations.ts': 'P1B',
  'domain/messages.ts': 'P1B',
  'domain/runs.ts': 'P1B',
  'domain/bots.ts': 'P1B',
  'domain/projects.ts': 'P1B',
  'domain/jobs.ts': 'P1B',
  'domain/usage.ts': 'P1B',
  'domain/attachments.ts': 'P1B',
  'domain/sidebar.ts': 'P1B',
  'domain/delegations.ts': 'P1B',
  'domain/workdirs.ts': 'P1B',
  'domain/lifecycle.ts': 'P1B',
  'domain/agent-sessions.ts': 'P1B',
  'domain/audit.ts': 'P1B',
  'domain/conversation-notes.ts': 'P1B',
  'domain/reactions.ts': 'P1B',
  'domain/reports.ts': 'P1B',
  'domain/settings.ts': 'P1B',
  'domain/stickies.ts': 'P1B',
  'principal/ops.ts': 'P1B',
  // P1C: memory / wiki / workbench / schedule / watch / board / share / handover.
  'memory/store.ts': 'P1C',
  'memory/profile-store.ts': 'P1C',
  'memory/service.ts': 'P1C',
  'wiki/index-store.ts': 'P1C',
  'workbench/memo-store.ts': 'P1C',
  'workbench/todo-store.ts': 'P1C',
  'workbench/todo-service.ts': 'P1C',
  'schedule/store.ts': 'P1C',
  'schedule/service.ts': 'P1C',
  'watch/store.ts': 'P1C',
  'watch/service.ts': 'P1C',
  'board/board-store.ts': 'P1C',
  'board/board-service.ts': 'P1C',
  'share/service.ts': 'P1C',
  'handover/store.ts': 'P1C',
  'widgets/service.ts': 'P1C',
  'widgets/query-gate.ts': 'P1C',
  'widgets/query-runner.ts': 'P1C',
  'collab/drafts.ts': 'P1C',
  // P1D: plugins / apps / micro-apps / skills / mail / im / settings / secrets.
  'plugins/store.ts': 'P1D',
  'plugins/instances.ts': 'P1D',
  'plugins/runtime/storage.ts': 'P1D',
  'apps/connection-store.ts': 'P1D',
  'apps/taint.ts': 'P1D',
  'apps/tool-lock.ts': 'P1D',
  'apps/grants.ts': 'P1D',
  'apps/index.ts': 'P1D',
  'micro-apps/store.ts': 'P1D',
  'micro-apps/ai-gateway.ts': 'P1D',
  'skills/registry.ts': 'P1D',
  'skills/local.ts': 'P1D',
  'mail/store.ts': 'P1D',
  'mail/service.ts': 'P1D',
  'im/store.ts': 'P1D',
  'im/service.ts': 'P1D',
  'settings/host.ts': 'P1D',
  'domain/secrets.ts': 'P1D',
  'env/manager.ts': 'P1D',
  'remote/pairing.ts': 'P1D',
  'remote/hub.ts': 'P1D',
  // P1E: dispatch / agent / tools / rpc / permissions / trigger.
  'dispatch/orchestrator.ts': 'P1E',
  'dispatch/tasks.ts': 'P1E',
  'dispatch/episodes.ts': 'P1E',
  'dispatch/delegation.ts': 'P1E',
  'dispatch/handover.ts': 'P1E',
  'agent/effects/store.ts': 'P1E',
  'permissions/approvals.ts': 'P1E',
  'permissions/grants.ts': 'P1E',
  'permissions/allowlist.ts': 'P1E',
  'permissions/git-remote-grants.ts': 'P1E',
  'permissions/mode-store.ts': 'P1E',
  'trigger/store.ts': 'P1E',
  'trigger/service.ts': 'P1E',
  'rpc/micro-apps-bindings.ts': 'P1E',
  'workdir/service.ts': 'P1E',
};

/** First path segment under `packages/core/src` -> slice, for files outside the table. */
export const DIRECTORY_SLICES = [
  ['domain/', 'P1B'],
  ['principal/', 'P1B'],
  ['memory/', 'P1C'],
  ['wiki/', 'P1C'],
  ['workbench/', 'P1C'],
  ['schedule/', 'P1C'],
  ['watch/', 'P1C'],
  ['board/', 'P1C'],
  ['share/', 'P1C'],
  ['handover/', 'P1C'],
  ['widgets/', 'P1C'],
  ['collab/', 'P1C'],
  ['plugins/', 'P1D'],
  ['apps/', 'P1D'],
  ['micro-apps/', 'P1D'],
  ['skills/', 'P1D'],
  ['mail/', 'P1D'],
  ['im/', 'P1D'],
  ['settings/', 'P1D'],
  ['env/', 'P1D'],
  ['remote/', 'P1D'],
  ['dispatch/', 'P1E'],
  ['agent/', 'P1E'],
  ['tools/', 'P1E'],
  ['rpc/', 'P1E'],
  ['permissions/', 'P1E'],
  ['trigger/', 'P1E'],
  ['scheduler/', 'P1E'],
  ['workdir/', 'P1E'],
  ['infra/', 'P1A'],
];

/** Everything the codemod may touch on disk or report about a path. */
export class Scope {
  constructor({
    root,
    targets = [],
    propagateRoots = [],
    testRoots = [],
    noPropagate = false,
    extraExempt = [],
  }) {
    this.root = posixPath(root);
    this.coreSrc = `${this.root}/${CORE_SRC}`;
    this.coreTest = `${this.root}/${CORE_TEST}`;
    this.targets = new Set(targets.map((file) => posixPath(file)));
    this.propagateRoots = propagateRoots.map((dir) => `${posixPath(dir)}/`);
    this.testRoots = testRoots.map((dir) => `${posixPath(dir)}/`);
    this.noPropagate = noPropagate;
    this.extraExempt = extraExempt;
  }

  /** Path of `file` relative to the repository root, with forward slashes. */
  rel(file) {
    return path.relative(this.root, posixPath(file)).split(path.sep).join('/');
  }

  isExempt(file) {
    const rel = this.rel(file);
    return (
      EXEMPT_FILES.includes(rel) ||
      EXEMPT_DIRS.some((dir) => rel.startsWith(dir)) ||
      this.extraExempt.includes(rel)
    );
  }

  /** `packages/core/src`, declarations and tests excluded. */
  isCoreSrc(file) {
    const rel = this.rel(file);
    return rel.startsWith(`${CORE_SRC}/`) && !rel.endsWith('.d.ts') && !rel.endsWith('.test.ts');
  }

  isTest(file) {
    const normalized = posixPath(file);
    return (
      this.rel(file).startsWith(`${CORE_TEST}/`) ||
      this.testRoots.some((dir) => normalized === dir.slice(0, -1) || normalized.startsWith(dir))
    );
  }

  /** Files whose call sites may be rewritten: core source plus `--propagate-roots`. */
  inScope(file) {
    const normalized = posixPath(file);
    return (
      this.isCoreSrc(file) ||
      this.propagateRoots.some(
        (dir) => normalized === dir.slice(0, -1) || normalized.startsWith(dir),
      )
    );
  }

  /** Files the analysis walks: in scope, tests, exempt. */
  isWatched(file) {
    return this.inScope(file) || this.isTest(file) || this.isExempt(file);
  }

  /** Files the codemod may rewrite: never exempt; only the targets with `--no-propagate`. */
  canEdit(file) {
    if (this.isExempt(file)) return false;
    return this.noPropagate ? this.isTarget(file) : this.inScope(file);
  }

  isTarget(file) {
    return this.targets.has(posixPath(file)) && !this.isExempt(file);
  }

  sliceOf(file) {
    if (!this.isCoreSrc(file)) return 'ext';
    const rel = this.rel(file).slice(CORE_SRC.length + 1);
    const listed = SLICE_BY_FILE[rel];
    if (listed !== undefined) return listed;
    const hit = DIRECTORY_SLICES.find(([prefix]) => rel.startsWith(prefix));
    return hit === undefined ? 'other' : hit[1];
  }

  /** Whether the file is one of the DB-touching files listed in the slice table. */
  inInventory(file) {
    if (!this.isCoreSrc(file)) return false;
    return SLICE_BY_FILE[this.rel(file).slice(CORE_SRC.length + 1)] !== undefined;
  }
}

/** Slice of a file for readers: `*` marks a file outside the DB-touching table. */
export function sliceLabel(scope, file) {
  const slice = scope.sliceOf(file);
  return scope.isCoreSrc(file) && !scope.inInventory(file) ? `${slice}*` : slice;
}

/** Resolves a user-provided path (absolute, or relative to the repository root). */
export function resolvePath(root, target) {
  return path.isAbsolute(target) ? canonPath(target) : canonPath(path.join(root, target));
}

/**
 * Targets of the inventory table that exist on disk and are not exempt,
 * optionally restricted to one slice. `start.ts` belongs to the table once.
 */
export function inventoryTargets(root, slice) {
  return Object.entries(SLICE_BY_FILE)
    .filter(([, owner]) => slice === undefined || owner === slice)
    .map(([file]) => `${root}/${CORE_SRC}/${file}`)
    .filter((file) => !EXEMPT_FILES.some((exempt) => `${root}/${exempt}` === file))
    .filter((file) => fs.existsSync(file));
}

export const SLICE_ORDER = ['P1A', 'P1B', 'P1C', 'P1D', 'P1E'];

/** Higher-order functions whose callback must stay synchronous. */
export const SYNC_HOF_NAMES = new Set([
  'map',
  'filter',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'some',
  'every',
  'reduce',
  'reduceRight',
  'sort',
  'toSorted',
  'flatMap',
  'forEach',
  'from',
  'group',
  'replace',
  'replaceAll',
  'parse',
  'stringify',
]);
