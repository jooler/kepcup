import type { CoreServices } from '../../src/start.js';
import { sqliteRaw } from '../../src/data/index.js';
import type { SqliteDatabase } from '../../src/infra/db.js';

/**
 * The raw SQLite connection behind the async `mainDb` handle, for tests that
 * still assert synchronously (`rawMain(core).prepare(...).get()`). Business
 * code and src helpers go through `Database`.
 *
 * Throws when the core is locked / errored / closed (`mainDb` is null there).
 */
export function rawMain(core: Pick<CoreServices, 'mainDb'>): SqliteDatabase {
  const db = core.mainDb;
  if (db === null) {
    throw new Error('rawMain(): core.mainDb is null (locked, errored or closed core)');
  }
  return sqliteRaw(db);
}

/** Same as `rawMain`, for the runs database (`runsDb`). */
export function rawRuns(core: Pick<CoreServices, 'runsDb'>): SqliteDatabase {
  const db = core.runsDb;
  if (db === null) {
    throw new Error('rawRuns(): core.runsDb is null (locked, errored or closed core)');
  }
  return sqliteRaw(db);
}
