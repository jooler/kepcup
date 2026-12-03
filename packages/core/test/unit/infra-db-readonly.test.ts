import Database from 'better-sqlite3-multiple-ciphers';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';

/**
 * The readonly open used by the team.db migration exporter must never write to
 * the source database. SQLite persists the journal mode in the file header, so
 * `journal_mode = WAL` counts as a write; the exporter's connection has to skip
 * it while writable connections keep the historical WAL switch.
 */

const KEY = Buffer.alloc(32, 7);

function applyCipherKey(db: SqliteDatabase): void {
  db.pragma("cipher='chacha20'");
  db.pragma(`key="x'${KEY.toString('hex')}'"`);
}

describe('openDatabase readonly', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'kepcup-db-readonly-'));
    file = path.join(dir, 'team.db');
    const db = openDatabase({ path: file, key: KEY });
    db.exec('create table t (id integer primary key, v text not null)');
    db.prepare('insert into t (id, v) values (?, ?)').run(1, 'one');
    closeDatabase(db);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Simulates a legacy database whose file header is not in WAL mode. */
  function forceDeleteJournalMode(): void {
    const raw = new Database(file);
    try {
      applyCipherKey(raw);
      raw.pragma('journal_mode = DELETE');
    } finally {
      raw.close();
    }
  }

  it('still switches writable connections to WAL', () => {
    forceDeleteJournalMode();
    const db = openDatabase({ path: file, key: KEY });
    try {
      expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    } finally {
      closeDatabase(db);
    }
  });

  it('leaves the journal mode and contents untouched on a readonly open', () => {
    forceDeleteJournalMode();

    const db = openDatabase({ path: file, key: KEY, readonly: true });
    try {
      // Without the readonly branch this open would either fail (the WAL
      // pragma cannot write) or flip the file to WAL.
      expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
      expect(db.prepare('select v from t where id = 1').get()).toEqual({ v: 'one' });
      expect(() => db.prepare("insert into t (id, v) values (2, 'two')").run()).toThrow(
        /readonly/i,
      );
    } finally {
      closeDatabase(db);
    }

    const raw = new Database(file);
    try {
      applyCipherKey(raw);
      expect(raw.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
      expect(raw.prepare('select count(*) as n from t').get()).toEqual({ n: 1 });
    } finally {
      raw.close();
    }
  });
});
