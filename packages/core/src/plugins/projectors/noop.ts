import type { PluginItemKind } from '@kepcup/shared';
import type { PluginProjector, ProjectedKind, ProjectorInspection } from './index.js';

/**
 * Leaf module (D152): the no-op projector and the ledger-kind helper live OUTSIDE the
 * projector barrel so `kinds.ts` can import them at runtime without creating a
 * kinds → barrel → kinds cycle (the barrel derives `PLUGIN_PROJECTOR_ORDER` from
 * `CAPABILITY_KINDS` at module evaluation). Imports from `./index.js` are type-only and
 * erased at build time.
 */

/**
 * A projector for kinds that carry NO ledger items (D152: `ssh-host`). SSH hosts live in
 * their own domain tables (`ssh_hosts`) and are owned by the instance materializer; the
 * registry still requires one projector per registered kind (projection order, inspect,
 * teardown), so this one answers "nothing to inspect / project / unproject / toggle".
 */
export class NoopProjector implements PluginProjector<never> {
  readonly kind: ProjectedKind;

  constructor(kind: ProjectedKind) {
    this.kind = kind;
  }

  async inspect(): Promise<ProjectorInspection<never>> {
    return { items: [], conflicts: [], blockers: [] };
  }

  async project(): Promise<void> {}

  async unproject(): Promise<void> {}

  async setEnabled(): Promise<void> {}

  async update(): Promise<void> {}
}

/**
 * The `plugin_items` kind behind a projector kind, or null when the kind has no ledger
 * rows (D152 `ssh-host`: hosts are instances in `ssh_hosts`, `plugin_items.kind` stays
 * unchanged). Ledger-driven loops (enable / disable, update resync, teardown) skip null.
 */
export function ledgerKindOf(kind: ProjectedKind): PluginItemKind | null {
  return kind === 'ssh-host' ? null : kind;
}
