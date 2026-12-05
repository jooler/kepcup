import type { PluginItemKind } from '@kepcup/shared';
import type { Database } from '../data/types.js';
import { sqlInsertIgnore } from '../domain/dialect.js';

/**
 * Ledger for the plugin system (D104, docs/design/51-plugin-system.md §7):
 * `plugins` rows (one per installed plugin) and `plugin_items` — the projection
 * ledger that uninstall / rollback / conflict checks read instead of reverse-
 * engineering ownership from the projected services. Row mapping is snake_case in
 * SQL, camelCase here (same shape as `board/board-store.ts`).
 */

export interface PluginRow {
  id: string;
  version: string;
  origin: 'marketplace' | 'local';
  tier: 'verified' | 'community' | 'developer';
  state: 'installing' | 'installed' | 'uninstalling';
  enabled: boolean;
  packageSha256: string;
  marketplace: string | null;
  /** Relative to `{home}/plugins`: `{ns}/{name}@{version}` (lower-cased). */
  dir: string;
  /**
   * Update journal (D104 P1-2): non-NULL = an update is in flight toward this version;
   * the row keeps describing the OLD version/dir until the commit update flips everything.
   */
  updateTo: string | null;
  /** JSON `{ [kind]: opaque string }` snapshots from `projector.beginUpdate()`, or null. */
  updateSnapshot: string | null;
  /** Non-sensitive plugin config values (D105; sensitive ones live in secrets). */
  configJson: string;
  installedAt: number;
  updatedAt: number;
}

export type PluginRowPatch = Partial<
  Pick<
    PluginRow,
    | 'version'
    | 'tier'
    | 'state'
    | 'enabled'
    | 'packageSha256'
    | 'marketplace'
    | 'dir'
    | 'updateTo'
    | 'updateSnapshot'
    | 'configJson'
    | 'updatedAt'
  >
>;

interface PluginDbRow {
  id: string;
  version: string;
  origin: string;
  tier: string;
  state: string;
  enabled: number;
  package_sha256: string;
  marketplace: string | null;
  dir: string;
  update_to: string | null;
  update_snapshot: string | null;
  config_json: string;
  installed_at: number;
  updated_at: number;
}

interface ItemDbRow {
  kind: string;
  ref: string;
}

function pluginFromRow(row: PluginDbRow): PluginRow {
  return {
    id: row.id,
    version: row.version,
    origin: row.origin as PluginRow['origin'],
    tier: row.tier as PluginRow['tier'],
    state: row.state as PluginRow['state'],
    enabled: row.enabled === 1,
    packageSha256: row.package_sha256,
    marketplace: row.marketplace,
    dir: row.dir,
    updateTo: row.update_to,
    updateSnapshot: row.update_snapshot,
    configJson: row.config_json,
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
  };
}

export class PluginStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  /** All plugins, oldest install first (stable for the UI list). */
  async list(): Promise<PluginRow[]> {
    const rows = (await this.#db
      .prepare('select * from plugins order by installed_at asc, id asc')
      .all()) as PluginDbRow[];
    return rows.map(pluginFromRow);
  }

  async get(id: string): Promise<PluginRow | null> {
    const row = (await this.#db.prepare('select * from plugins where id = ?').get(id)) as
      PluginDbRow | undefined;
    return row === undefined ? null : pluginFromRow(row);
  }

  /** Rows with an update in flight (`update_to IS NOT NULL`) — crash recovery reads these first. */
  async listUpdating(): Promise<PluginRow[]> {
    const rows = (await this.#db
      .prepare(
        'select * from plugins where update_to is not null order by installed_at asc, id asc',
      )
      .all()) as PluginDbRow[];
    return rows.map(pluginFromRow);
  }

  async insert(row: PluginRow): Promise<void> {
    await this.#db
      .prepare(
        `insert into plugins (id, version, origin, tier, state, enabled, package_sha256, marketplace, dir, update_to, update_snapshot, config_json, installed_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.version,
        row.origin,
        row.tier,
        row.state,
        row.enabled ? 1 : 0,
        row.packageSha256,
        row.marketplace,
        row.dir,
        row.updateTo,
        row.updateSnapshot,
        row.configJson,
        row.installedAt,
        row.updatedAt,
      );
  }

  async update(id: string, patch: PluginRowPatch): Promise<void> {
    const columns: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.version !== undefined) {
      columns.push('version = ?');
      values.push(patch.version);
    }
    if (patch.tier !== undefined) {
      columns.push('tier = ?');
      values.push(patch.tier);
    }
    if (patch.state !== undefined) {
      columns.push('state = ?');
      values.push(patch.state);
    }
    if (patch.enabled !== undefined) {
      columns.push('enabled = ?');
      values.push(patch.enabled ? 1 : 0);
    }
    if (patch.packageSha256 !== undefined) {
      columns.push('package_sha256 = ?');
      values.push(patch.packageSha256);
    }
    if (patch.marketplace !== undefined) {
      columns.push('marketplace = ?');
      values.push(patch.marketplace);
    }
    if (patch.dir !== undefined) {
      columns.push('dir = ?');
      values.push(patch.dir);
    }
    if (patch.updateTo !== undefined) {
      columns.push('update_to = ?');
      values.push(patch.updateTo);
    }
    if (patch.updateSnapshot !== undefined) {
      columns.push('update_snapshot = ?');
      values.push(patch.updateSnapshot);
    }
    if (patch.configJson !== undefined) {
      columns.push('config_json = ?');
      values.push(patch.configJson);
    }
    if (patch.updatedAt !== undefined) {
      columns.push('updated_at = ?');
      values.push(patch.updatedAt);
    }
    if (columns.length === 0) return;
    await this.#db
      .prepare(`update plugins set ${columns.join(', ')} where id = ?`)
      .run(...values, id);
  }

  /** Deletes the plugin row; `plugin_items` rows go with it (FK ON DELETE CASCADE). */
  async delete(id: string): Promise<void> {
    await this.#db.prepare('delete from plugins where id = ?').run(id);
  }

  /** Every ledger item of one plugin (all kinds, insertion order). */
  async items(pluginId: string): Promise<Array<{ kind: PluginItemKind; ref: string }>> {
    const rows = (await this.#db
      .prepare('select kind, ref from plugin_items where plugin_id = ? order by rowid asc')
      .all(pluginId)) as ItemDbRow[];
    return rows.map((row) => ({ kind: row.kind as PluginItemKind, ref: row.ref }));
  }

  /** Ledger refs of one kind, in insertion order (rowid). */
  async refs(pluginId: string, kind: PluginItemKind): Promise<string[]> {
    const rows = (await this.#db
      .prepare('select ref from plugin_items where plugin_id = ? and kind = ? order by rowid asc')
      .all(pluginId, kind)) as Array<{ ref: string }>;
    return rows.map((row) => row.ref);
  }

  /** Registers a projected item BEFORE it is written; idempotent. */
  async addItem(pluginId: string, kind: PluginItemKind, ref: string): Promise<void> {
    await this.#db
      .prepare(
        sqlInsertIgnore(
          this.#db.dialect,
          'insert into plugin_items (plugin_id, kind, ref) values (?, ?, ?)',
        ),
      )
      .run(pluginId, kind, ref);
  }

  async removeItem(pluginId: string, kind: PluginItemKind, ref: string): Promise<void> {
    await this.#db
      .prepare('delete from plugin_items where plugin_id = ? and kind = ? and ref = ?')
      .run(pluginId, kind, ref);
  }

  /** Which plugin owns a projected item (the `plugin_items_ref` index serves this lookup). */
  async ownerOf(kind: PluginItemKind, ref: string): Promise<string | null> {
    const row = (await this.#db
      .prepare('select plugin_id from plugin_items where kind = ? and ref = ? limit 1')
      .get(kind, ref)) as { plugin_id: string } | undefined;
    return row === undefined ? null : row.plugin_id;
  }
}
