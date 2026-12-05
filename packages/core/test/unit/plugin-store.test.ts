import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createSqliteDatabase } from '../../src/data/sqlite.js';
import type { Database } from '../../src/data/types.js';
import { openDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { resolvePaths } from '../../src/infra/paths.js';
import { PluginStore, type PluginRow } from '../../src/plugins/store.js';

/**
 * PluginStore（D104 P0a-2 步骤 1）：`plugins` 行的增删改查往返、`plugin_items`
 * 账本的插入顺序 / 幂等 / 级联删除 / ownerOf 查询、enabled 的布尔 ↔ 整数转换。
 */

const root = mkdtempSync(path.join(tmpdir(), 'plugin-store-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeRig(): {
  store: PluginStore;
  db: Database;
  paths: ReturnType<typeof resolvePaths>;
} {
  const home = path.join(root, `home-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(home, { recursive: true });
  const paths = resolvePaths(home);
  const raw = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(raw, migrationsUrl('main'));
  const db = createSqliteDatabase(raw);
  return { store: new PluginStore(db), db, paths };
}

function row(id: string, patch: Partial<PluginRow> = {}): PluginRow {
  return {
    id,
    version: '1.0.0',
    origin: 'local',
    tier: 'developer',
    state: 'installing',
    enabled: true,
    packageSha256: 'a'.repeat(64),
    marketplace: null,
    dir: `${id.split('/')[0]}/${id.split('/')[1]}@1.0.0`.toLowerCase(),
    updateTo: null,
    updateSnapshot: null,
    configJson: '{}',
    installedAt: 1000,
    updatedAt: 1000,
    ...patch,
  };
}

describe('PluginStore', () => {
  it('round-trips rows (list / get / insert / update / delete)', async () => {
    const { store } = makeRig();
    expect(await store.list()).toEqual([]);
    expect(await store.get('io.github.tester/one')).toBeNull();

    await store.insert(row('io.github.tester/one'));
    await store.insert(row('io.github.tester/two', { installedAt: 500 }));
    // order by installed_at, id
    expect((await store.list()).map((entry) => entry.id)).toEqual([
      'io.github.tester/two',
      'io.github.tester/one',
    ]);

    const got = await store.get('io.github.tester/one');
    expect(got).toMatchObject({
      id: 'io.github.tester/one',
      version: '1.0.0',
      origin: 'local',
      tier: 'developer',
      state: 'installing',
      enabled: true,
      dir: 'io.github.tester/one@1.0.0',
    });

    await store.update('io.github.tester/one', { state: 'installed', updatedAt: 2000 });
    expect(await store.get('io.github.tester/one')).toMatchObject({
      state: 'installed',
      updatedAt: 2000,
    });
    // An empty patch is a no-op (no SQL).
    await store.update('io.github.tester/one', {});
    expect((await store.get('io.github.tester/one'))?.updatedAt).toBe(2000);

    await store.delete('io.github.tester/one');
    expect(await store.get('io.github.tester/one')).toBeNull();
  });

  it('converts the enabled boolean to the integer column and back', async () => {
    const { store } = makeRig();
    await store.insert(row('io.github.tester/on', { enabled: true }));
    await store.insert(row('io.github.tester/off', { enabled: false }));
    expect((await store.get('io.github.tester/on'))?.enabled).toBe(true);
    expect((await store.get('io.github.tester/off'))?.enabled).toBe(false);
    await store.update('io.github.tester/on', { enabled: false });
    await store.update('io.github.tester/off', { enabled: true });
    expect((await store.get('io.github.tester/on'))?.enabled).toBe(false);
    expect((await store.get('io.github.tester/off'))?.enabled).toBe(true);
  });

  it('round-trips the update journal columns and lists updating rows', async () => {
    const { store } = makeRig();
    await store.insert(row('io.github.tester/still'));
    await store.insert(row('io.github.tester/updating'));
    expect((await store.listUpdating()).map((entry) => entry.id)).toEqual([]);

    const snapshot = JSON.stringify({ mcp: '{"servers":[]}' });
    await store.update('io.github.tester/updating', {
      updateTo: '2.0.0',
      updateSnapshot: snapshot,
      updatedAt: 3000,
    });
    const got = await store.get('io.github.tester/updating');
    expect(got).toMatchObject({ updateTo: '2.0.0', updateSnapshot: snapshot });
    expect((await store.listUpdating()).map((entry) => entry.id)).toEqual([
      'io.github.tester/updating',
    ]);
    expect(await store.get('io.github.tester/still')).toMatchObject({
      updateTo: null,
      updateSnapshot: null,
    });

    // The commit / rollback path clears both columns again.
    await store.update('io.github.tester/updating', { updateTo: null, updateSnapshot: null });
    expect(await store.listUpdating()).toEqual([]);
    expect(await store.get('io.github.tester/updating')).toMatchObject({
      updateTo: null,
      updateSnapshot: null,
      updatedAt: 3000,
    });
  });

  it('keeps ledger insertion order, is idempotent on addItem, and cascades on delete', async () => {
    const { store } = makeRig();
    await store.insert(row('io.github.tester/one'));
    await store.addItem('io.github.tester/one', 'skill', 'alpha');
    await store.addItem('io.github.tester/one', 'mcp', 'plg_abc');
    await store.addItem('io.github.tester/one', 'skill', 'beta');
    await store.addItem('io.github.tester/one', 'skill', 'alpha'); // idempotent
    expect(await store.items('io.github.tester/one')).toEqual([
      { kind: 'skill', ref: 'alpha' },
      { kind: 'mcp', ref: 'plg_abc' },
      { kind: 'skill', ref: 'beta' },
    ]);
    expect(await store.refs('io.github.tester/one', 'skill')).toEqual(['alpha', 'beta']);
    expect(await store.refs('io.github.tester/one', 'mail')).toEqual([]);

    await store.removeItem('io.github.tester/one', 'skill', 'alpha');
    expect(await store.refs('io.github.tester/one', 'skill')).toEqual(['beta']);
    // Removing again is a no-op.
    await store.removeItem('io.github.tester/one', 'skill', 'alpha');

    await store.delete('io.github.tester/one');
    expect(await store.items('io.github.tester/one')).toEqual([]);
  });

  it('ownerOf hits only what the ledger registered', async () => {
    const { store } = makeRig();
    await store.insert(row('io.github.tester/one'));
    await store.insert(row('io.github.tester/two'));
    await store.addItem('io.github.tester/one', 'skill', 'shared-name');
    await store.addItem('io.github.tester/two', 'connector', 'slug-a');
    expect(await store.ownerOf('skill', 'shared-name')).toBe('io.github.tester/one');
    expect(await store.ownerOf('connector', 'slug-a')).toBe('io.github.tester/two');
    expect(await store.ownerOf('mail', 'nope')).toBeNull();
    expect(await store.ownerOf('skill', 'slug-a')).toBeNull();
    await store.removeItem('io.github.tester/one', 'skill', 'shared-name');
    expect(await store.ownerOf('skill', 'shared-name')).toBeNull();
  });
});
