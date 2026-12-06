/**
 * Built-in fixtures of the codemod: `input` -> `expected`, run through the
 * same rounds as `apply` on an in-memory program.
 *
 * The fixture files are virtual: they live under
 * `packages/core/src/__selftest__/` in the compiler host only, next to the
 * real contract (`data/types.ts`) and a stand-in for `infra/db.ts` that keeps
 * the real shape of `SqliteDatabase`. Every fixture is applied twice; the
 * second pass must change nothing (the rounds converge and are idempotent),
 * and the result must type-check unless the fixture says otherwise.
 */
import { REPO_ROOT, posixPath } from './program.mjs';
import { CORE_SRC, Scope } from './constants.mjs';
import { runApply } from './runner.mjs';

const SELFTEST_DIR = `${CORE_SRC}/__selftest__`;

/** Stand-in for `infra/db.ts`: the same type alias, without the shared package behind it. */
const DB_STAND_IN = `import Database from 'better-sqlite3-multiple-ciphers';

export type SqliteDatabase = InstanceType<typeof Database>;

export interface OpenDatabaseOptions {
  path: string;
  key: Uint8Array;
}

export function openDatabase(options: OpenDatabaseOptions): SqliteDatabase {
  return new Database(options.path);
}
`;

const file = (name, input, expected, options = {}) => ({ name, input, expected, ...options });

/** `expected` is the raw output (no prettier); omit it when the file must not change. */
export const FIXTURES = [
  {
    name: 'chained statement, parameter property, import retargeted in place',
    files: [
      file(
        '01-chained.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

interface Row {
  id: string;
}

export class Widgets {
  constructor(private readonly db: SqliteDatabase) {}

  get(id: string): Row | null {
    const row = this.db.prepare('select * from widgets where id = ?').get(id) as Row | undefined;
    return row ?? null;
  }

  count(): number {
    return (this.db.prepare('select count(*) as n from widgets').get() as { n: number }).n;
  }

  async total(): Promise<number> {
    const all = this.db.prepare('select n from widgets').all() as Array<{ n: number }>;
    return all.reduce((sum, row) => sum + row.n, 0);
  }
}
`,
        `import type { Database } from '../data/types.js';

interface Row {
  id: string;
}

export class Widgets {
  constructor(private readonly db: Database) {}

  async get(id: string): Promise<Row | null> {
    const row = await this.db.prepare('select * from widgets where id = ?').get(id) as Row | undefined;
    return row ?? null;
  }

  async count(): Promise<number> {
    return ((await this.db.prepare('select count(*) as n from widgets').get()) as { n: number }).n;
  }

  async total(): Promise<number> {
    const all = await this.db.prepare('select n from widgets').all() as Array<{ n: number }>;
    return all.reduce((sum, row) => sum + row.n, 0);
  }
}
`,
      ),
    ],
  },
  {
    name: 'statement bound to a variable',
    files: [
      file(
        '02-variable.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Tags {
  constructor(private readonly db: SqliteDatabase) {}

  set(widgetId: string, tags: string[]): void {
    const insert = this.db.prepare('insert into tags (widget_id, tag) values (?, ?)');
    for (const tag of tags) insert.run(widgetId, tag);
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Tags {
  constructor(private readonly db: Database) {}

  async set(widgetId: string, tags: string[]): Promise<void> {
    const insert = this.db.prepare('insert into tags (widget_id, tag) values (?, ?)');
    for (const tag of tags) await insert.run(widgetId, tag);
  }
}
`,
      ),
    ],
  },
  {
    name: 'exec, and await on a call that is the operand of .changes / [0] / ! / as',
    files: [
      file(
        '03-precedence.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

interface CountRow {
  n: number;
}

export class Store {
  constructor(private readonly db: SqliteDatabase) {}

  init(): void {
    this.db.exec('create table if not exists t (id text, name text, n integer)');
  }

  bump(): number {
    const changed = this.db.prepare('update t set id = ? where id = ?').run('b', 'a').changes;
    return changed;
  }

  firstCount(): number {
    return (this.db.prepare('select n from t').all() as CountRow[])[0]!.n;
  }

  row(): CountRow {
    return this.db.prepare('select n from t').get() as CountRow;
  }

  lookup(id: string): { name: string } | null {
    const row = this.db.prepare('select name from t where id = ?').get(id) as
      | { name: string }
      | undefined;
    return row ?? null;
  }

  label(): string {
    return this.lookup('a')!.name;
  }

  pairs(): Array<[string, number]> {
    const rows = (this.db.prepare('select id, n from t').all() as Array<{ id: string; n: number }>).map(
      (row) => [row.id, row.n] as [string, number],
    );
    return rows;
  }
}
`,
        `import type { Database } from '../data/types.js';

interface CountRow {
  n: number;
}

export class Store {
  constructor(private readonly db: Database) {}

  async init(): Promise<void> {
    await this.db.exec('create table if not exists t (id text, name text, n integer)');
  }

  async bump(): Promise<number> {
    const changed = (await this.db.prepare('update t set id = ? where id = ?').run('b', 'a')).changes;
    return changed;
  }

  async firstCount(): Promise<number> {
    return ((await this.db.prepare('select n from t').all()) as CountRow[])[0]!.n;
  }

  async row(): Promise<CountRow> {
    return await this.db.prepare('select n from t').get() as CountRow;
  }

  async lookup(id: string): Promise<{ name: string } | null> {
    const row = await this.db.prepare('select name from t where id = ?').get(id) as
      | { name: string }
      | undefined;
    return row ?? null;
  }

  async label(): Promise<string> {
    return (await this.lookup('a'))!.name;
  }

  async pairs(): Promise<Array<[string, number]>> {
    const rows = ((await this.db.prepare('select id, n from t').all()) as Array<{ id: string; n: number }>).map(
      (row) => [row.id, row.n] as [string, number],
    );
    return rows;
  }
}
`,
      ),
    ],
  },
  {
    name: 'IIFE transaction and chained .immediate()',
    files: [
      file(
        '04-iife.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Sections {
  constructor(private readonly db: SqliteDatabase) {}

  remove(id: string): void {
    this.db.transaction(() => {
      this.db.prepare('delete from sections where id = ?').run(id);
      const update = this.db.prepare('update sections set position = ? where id = ?');
      update.run(1, id);
    })();
  }

  move(id: string): void {
    this.db.transaction(() => {
      this.db.prepare('update sections set position = ? where id = ?').run(2, id);
    }).immediate();
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Sections {
  constructor(private readonly db: Database) {}

  async remove(id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.prepare('delete from sections where id = ?').run(id);
      const update = tx.prepare('update sections set position = ? where id = ?');
      await update.run(1, id);
    });
  }

  async move(id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.prepare('update sections set position = ? where id = ?').run(2, id);
    }, { mode: 'immediate' });
  }
}
`,
      ),
    ],
  },
  {
    name: 'transaction assigned to a local: inlined, .immediate(), call inside try/return, annotated return type',
    files: [
      file(
        '05-assigned.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Jobs {
  constructor(private readonly db: SqliteDatabase) {}

  claim(): string | null {
    let id: string | null = null;
    const run = this.db.transaction(() => {
      id = 'a';
    });
    run.immediate();
    return id;
  }

  settle(): boolean {
    const write = this.db.transaction((): boolean => {
      this.db.prepare('update jobs set status = ? where id = ?').run('done', 'j1');
      return true;
    });
    try {
      return write.immediate();
    } catch (error) {
      return false;
    }
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Jobs {
  constructor(private readonly db: Database) {}

  async claim(): Promise<string | null> {
    let id: string | null = null;
    await this.db.transaction(async (tx) => {
      id = 'a';
    }, { mode: 'immediate' });
    return id;
  }

  async settle(): Promise<boolean> {
    try {
      return await this.db.transaction(async (tx): Promise<boolean> => {
        await tx.prepare('update jobs set status = ? where id = ?').run('done', 'j1');
        return true;
      }, { mode: 'immediate' });
    } catch (error) {
      return false;
    }
  }
}
`,
      ),
    ],
  },
  {
    name: 'transaction bound to a local and called from a loop: becomes a thunk',
    files: [
      file(
        '06-thunk.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Tags {
  constructor(private readonly db: SqliteDatabase) {}

  clear(ids: string[]): void {
    const del = this.db.transaction(() => {
      this.db.prepare('delete from tags where id = ?').run(ids[0]);
    });
    for (const id of ids) del();
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Tags {
  constructor(private readonly db: Database) {}

  async clear(ids: string[]): Promise<void> {
    const del = () => this.db.transaction(async (tx) => {
      await tx.prepare('delete from tags where id = ?').run(ids[0]);
    });
    for (const id of ids) await del();
  }
}
`,
      ),
    ],
  },
  {
    name: 'this.deps.db inside the callback goes through tx; nested transaction gets its own handle',
    files: [
      file(
        '07-nested.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

interface Deps {
  db: SqliteDatabase;
}

export class Boards {
  constructor(private readonly deps: Deps) {}

  seed(titles: string[]): number {
    let seeded = 0;
    this.deps.db.transaction(() => {
      const count = this.deps.db.prepare('select count(*) as n from columns').get() as { n: number };
      if (count.n > 0) return;
      for (const title of titles) {
        this.deps.db.transaction(() => {
          this.deps.db.prepare('insert into columns (title) values (?)').run(title);
        })();
        seeded += 1;
      }
    })();
    return seeded;
  }
}
`,
        `import type { Database } from '../data/types.js';

interface Deps {
  db: Database;
}

export class Boards {
  constructor(private readonly deps: Deps) {}

  async seed(titles: string[]): Promise<number> {
    let seeded = 0;
    await this.deps.db.transaction(async (tx) => {
      const count = await tx.prepare('select count(*) as n from columns').get() as { n: number };
      if (count.n > 0) return;
      for (const title of titles) {
        await tx.transaction(async (tx2) => {
          await tx2.prepare('insert into columns (title) values (?)').run(title);
        });
        seeded += 1;
      }
    });
    return seeded;
  }
}
`,
      ),
    ],
  },
  {
    name: 'sync islands: getter, map callback, Promise executor, constructor (listed, not rewritten)',
    allowDiagnostics: true,
    expectManual: [
      { reason: 'sync-island', category: 'getter', count: 1 },
      { reason: 'sync-island', category: 'sync-hof', count: 1 },
      { reason: 'sync-island', category: 'promise-executor', count: 1 },
      { reason: 'sync-island', category: 'constructor', count: 1 },
    ],
    files: [
      file(
        '08-islands.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Warm {
  readonly first: string;

  constructor(db: SqliteDatabase) {
    this.first = db.prepare('select name from cache limit 1').get() as string;
  }
}

export class Cache {
  constructor(private readonly db: SqliteDatabase) {}

  get ready(): boolean {
    return this.db.prepare('select 1 as hit from cache limit 1').get() !== undefined;
  }

  names(ids: string[]): string[] {
    return ids.map((id) => this.db.prepare('select name from cache where id = ?').get(id) as string);
  }

  waitFor(id: string): Promise<string> {
    return new Promise((resolve) => {
      resolve(this.db.prepare('select name from cache where id = ?').get(id) as string);
    });
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Warm {
  readonly first: string;

  constructor(db: Database) {
    this.first = db.prepare('select name from cache limit 1').get() as string;
  }
}

export class Cache {
  constructor(private readonly db: Database) {}

  get ready(): boolean {
    return this.db.prepare('select 1 as hit from cache limit 1').get() !== undefined;
  }

  names(ids: string[]): string[] {
    return ids.map((id) => this.db.prepare('select name from cache where id = ?').get(id) as string);
  }

  waitFor(id: string): Promise<string> {
    return new Promise((resolve) => {
      resolve(this.db.prepare('select name from cache where id = ?').get(id) as string);
    });
  }
}
`,
      ),
    ],
  },
  {
    name: 'call propagation over two levels, through a narrow port type (interface signature follows)',
    files: [
      file(
        '09a-names.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Names {
  constructor(private readonly db: SqliteDatabase) {}

  of(id: string): string | null {
    const row = this.db.prepare('select name from widgets where id = ?').get(id) as
      | { name: string }
      | undefined;
    return row?.name ?? null;
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Names {
  constructor(private readonly db: Database) {}

  async of(id: string): Promise<string | null> {
    const row = await this.db.prepare('select name from widgets where id = ?').get(id) as
      | { name: string }
      | undefined;
    return row?.name ?? null;
  }
}
`,
      ),
      file(
        '09b-labels.ts',
        `interface Port {
  names: {
    of(id: string): string | null;
  };
}

export class Labels {
  constructor(private readonly deps: Port) {}

  private upper(id: string): string {
    return this.deps.names.of(id)?.toUpperCase() ?? '?';
  }

  label(id: string): string {
    return \`label:\${this.upper(id)}\`;
  }

  render(id: string): string {
    return this.label(id);
  }
}
`,
        `interface Port {
  names: {
    of(id: string): Promise<string | null>;
  };
}

export class Labels {
  constructor(private readonly deps: Port) {}

  private async upper(id: string): Promise<string> {
    return (await this.deps.names.of(id))?.toUpperCase() ?? '?';
  }

  async label(id: string): Promise<string> {
    return \`label:\${await this.upper(id)}\`;
  }

  async render(id: string): Promise<string> {
    return await this.label(id);
  }
}
`,
      ),
    ],
  },
  {
    name: 'exempt file is never rewritten (keeps SqliteDatabase and its sync statements)',
    files: [
      file(
        '10-gate.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Gate {
  constructor(private readonly stub: SqliteDatabase) {}

  check(sql: string): boolean {
    const statement = this.stub.prepare('explain ' + sql);
    return statement.readonly;
  }
}
`,
        undefined,
        { exempt: true },
      ),
      file(
        '10-runner.ts',
        `import { Gate } from './10-gate.js';

export class Runner {
  constructor(private readonly gate: Gate) {}

  run(sql: string): boolean {
    return this.gate.check(sql);
  }
}
`,
      ),
    ],
  },
  {
    name: 'sliced apply: an unconverted transaction callback calling a converted method is an island, not an await',
    allowDiagnostics: true,
    expectManual: [{ reason: 'sync-island', category: 'sync-transaction-callback', count: 1 }],
    files: [
      file(
        '11a-names.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Names {
  constructor(private readonly db: SqliteDatabase) {}

  of(id: string): string | null {
    const row = this.db.prepare('select name from widgets where id = ?').get(id) as
      | { name: string }
      | undefined;
    return row?.name ?? null;
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Names {
  constructor(private readonly db: Database) {}

  async of(id: string): Promise<string | null> {
    const row = await this.db.prepare('select name from widgets where id = ?').get(id) as
      | { name: string }
      | undefined;
    return row?.name ?? null;
  }
}
`,
      ),
      file(
        '11b-mail.ts',
        `import type { SqliteDatabase } from '../infra/db.js';
import { Names } from './11a-names.js';

export class Mail {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly names: Names,
  ) {}

  retarget(botId: string): string {
    let out = '';
    this.db.transaction(() => {
      out = this.names.of(botId) ?? '';
    })();
    return out;
  }
}
`,
        undefined,
        { target: false },
      ),
    ],
  },
  {
    name: 'import fixes: mixed import loses SqliteDatabase, a local Database binding forces an alias; openDatabase / new Database listed',
    allowDiagnostics: true,
    expectManual: [{ reason: 'open-database', count: 2 }],
    files: [
      file(
        '12-imports.ts',
        `import { openDatabase, type SqliteDatabase } from '../infra/db.js';
import Database from 'better-sqlite3-multiple-ciphers';

export class Handle {
  constructor(private readonly db: SqliteDatabase) {}

  get #db(): SqliteDatabase {
    return this.db;
  }

  touch(): void {
    this.#db.exec(' vacuum');
  }

  fresh(): Database {
    return new Database(':memory:');
  }

  open(path: string): SqliteDatabase {
    return openDatabase({ path, key: new Uint8Array(32) });
  }
}
`,
        `import { openDatabase } from '../infra/db.js';
import Database from 'better-sqlite3-multiple-ciphers';
import type { Database as CoreDatabase } from '../data/types.js';

export class Handle {
  constructor(private readonly db: CoreDatabase) {}

  get #db(): CoreDatabase {
    return this.db;
  }

  async touch(): Promise<void> {
    await this.#db.exec(' vacuum');
  }

  fresh(): Database {
    return new Database(':memory:');
  }

  open(path: string): CoreDatabase {
    return openDatabase({ path, key: new Uint8Array(32) });
  }
}
`,
      ),
    ],
  },
  {
    name: 'untyped receiver: the name heuristic finds the statement and flags it',
    files: [
      file(
        '13-heuristic.ts',
        `export async function read(services: unknown): Promise<number> {
  const db = (services as { mainDb?: unknown }).mainDb as any;
  return (db.prepare('select count(*) as n from t').get() as { n: number }).n;
}
`,
        `export async function read(services: unknown): Promise<number> {
  const db = (services as { mainDb?: unknown }).mainDb as any;
  return ((await db.prepare('select count(*) as n from t').get()) as { n: number }).n;
}
`,
      ),
    ],
  },
  {
    name: 'helper taking a value-returning callback: parameter widened to T | Promise<T>',
    files: [
      file(
        '14-widen.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Todos {
  constructor(private readonly db: SqliteDatabase) {}

  #guard<T>(fn: () => T): T {
    return fn();
  }

  count(): number {
    return this.#guard(() => this.db.prepare('select count(*) as n from todos').get() as { n: number }).n;
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Todos {
  constructor(private readonly db: Database) {}

  async #guard<T>(fn: () => T | Promise<T>): Promise<T> {
    return await fn();
  }

  async count(): Promise<number> {
    return (await this.#guard(async () => await this.db.prepare('select count(*) as n from todos').get() as { n: number })).n;
  }
}
`,
      ),
    ],
  },
  {
    name: 'promise already consumed: Promise.all element and a .then() chain stay as they are',
    files: [
      file(
        '15-consumed.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Snap {
  constructor(private readonly db: SqliteDatabase) {}

  async all(): Promise<number[]> {
    const counts = await Promise.all([
      this.db.prepare('select count(*) as n from a').get() as unknown as Promise<{ n: number }>,
    ]);
    return counts.map((row) => row.n);
  }

  async fire(): Promise<void> {
    (this.db.exec('select 1') as unknown as Promise<void>).then(() => {}, () => {});
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Snap {
  constructor(private readonly db: Database) {}

  async all(): Promise<number[]> {
    const counts = await Promise.all([
      this.db.prepare('select count(*) as n from a').get() as unknown as Promise<{ n: number }>,
    ]);
    return counts.map((row) => row.n);
  }

  async fire(): Promise<void> {
    (this.db.exec('select 1') as unknown as Promise<void>).then(() => {}, () => {});
  }
}
`,
      ),
    ],
  },
  {
    name: 'discarded call is awaited; a timer callback becomes async and is listed for review',
    expectManual: [{ reason: 'async-callback', callee: 'setTimeout', count: 1 }],
    files: [
      file(
        '16-fire.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Feed {
  constructor(private readonly db: SqliteDatabase) {}

  touch(): void {
    this.db.prepare('update feed set touched = 1').run();
  }

  sync(): void {
    this.touch();
  }

  syncLater(): void {
    setTimeout(() => this.touch(), 10);
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Feed {
  constructor(private readonly db: Database) {}

  async touch(): Promise<void> {
    await this.db.prepare('update feed set touched = 1').run();
  }

  async sync(): Promise<void> {
    await this.touch();
  }

  syncLater(): void {
    setTimeout(async () => this.touch(), 10);
  }
}
`,
      ),
    ],
  },
  {
    name: 'function declared Promise<T> without `async` gets the keyword (sync prefix gone) and is listed',
    expectManual: [{ reason: 'forced-async', count: 1 }],
    files: [
      file(
        '17-forced.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Q {
  constructor(private readonly db: SqliteDatabase) {}

  touch(): void {
    this.db.prepare('update q set n = n + 1').run();
  }

  later = (): Promise<void> => {
    this.touch();
    return Promise.resolve();
  };

  concise = (): Promise<void> => this.touch();
}
`,
        `import type { Database } from '../data/types.js';

export class Q {
  constructor(private readonly db: Database) {}

  async touch(): Promise<void> {
    await this.db.prepare('update q set n = n + 1').run();
  }

  later = async (): Promise<void> => {
    await this.touch();
    return Promise.resolve();
  };

  concise = (): Promise<void> => this.touch();
}
`,
      ),
    ],
  },
  {
    name: 'plain positions (binary operand, condition, template, array element) take a bare await; an argument gets (await …)',
    files: [
      file(
        '19-positions.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Mix {
  constructor(private readonly db: SqliteDatabase) {}

  sum(): number {
    const n = this.db.prepare('select 1 as n').get() as { n: number };
    return n.n + Number(this.db.prepare('select 2 as m').get() as { m: number });
  }

  flag(): string {
    return this.db.prepare('select 1 as hit').get() ? 'yes' : 'no';
  }

  label(): string {
    return \`n=\${this.db.prepare('select 1 as n').get() as { n: number }}\`;
  }

  both(): number[] {
    return [this.db.prepare('select 1 as n').get() as { n: number }].map((row) => row.n);
  }

  cond(id: string): number {
    return id.length > 0 ? this.count(id) : 0;
  }

  count(id: string): number {
    return this.db.prepare('select count(*) as n from t where id = ?').get(id) as number;
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Mix {
  constructor(private readonly db: Database) {}

  async sum(): Promise<number> {
    const n = await this.db.prepare('select 1 as n').get() as { n: number };
    return n.n + Number((await this.db.prepare('select 2 as m').get()) as { m: number });
  }

  async flag(): Promise<string> {
    return await this.db.prepare('select 1 as hit').get() ? 'yes' : 'no';
  }

  async label(): Promise<string> {
    return \`n=\${await this.db.prepare('select 1 as n').get() as { n: number }}\`;
  }

  async both(): Promise<number[]> {
    return [await this.db.prepare('select 1 as n').get() as { n: number }].map((row) => row.n);
  }

  async cond(id: string): Promise<number> {
    return id.length > 0 ? await this.count(id) : 0;
  }

  async count(id: string): Promise<number> {
    return await this.db.prepare('select count(*) as n from t where id = ?').get(id) as number;
  }
}
`,
      ),
    ],
  },
  {
    name: 'class field initializer reading the database is an island',
    allowDiagnostics: true,
    expectManual: [{ reason: 'sync-island', category: 'class-field-initializer', count: 1 }],
    files: [
      file(
        '18-field.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Repo {
  constructor(private readonly db: SqliteDatabase) {}

  readonly cached = this.db.prepare('select 1 as n').get();
}
`,
        `import type { Database } from '../data/types.js';

export class Repo {
  constructor(private readonly db: Database) {}

  readonly cached = this.db.prepare('select 1 as n').get();
}
`,
      ),
    ],
  },
  {
    name: '`unknown` and `any` return types become `Promise<…>` (async needs the global Promise)',
    files: [
      file(
        '20-unknown.ts',
        `import type { SqliteDatabase } from '../infra/db.js';

export class Peek {
  constructor(private readonly db: SqliteDatabase) {}

  raw(): unknown {
    return this.db.prepare('select 1 as n').get();
  }

  loose(): any {
    return this.db.prepare('select 2 as n').get();
  }
}
`,
        `import type { Database } from '../data/types.js';

export class Peek {
  constructor(private readonly db: Database) {}

  async raw(): Promise<unknown> {
    return await this.db.prepare('select 1 as n').get();
  }

  async loose(): Promise<any> {
    return await this.db.prepare('select 2 as n').get();
  }
}
`,
      ),
    ],
  },
];

function firstDiff(expected, actual) {
  const left = expected.split('\n');
  const right = actual.split('\n');
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    if (left[index] !== right[index]) {
      return { line: index + 1, expected: left[index] ?? '<eof>', actual: right[index] ?? '<eof>' };
    }
  }
  return null;
}

/**
 * Runs every fixture through `apply` twice.
 *
 * @returns the number of failed fixtures.
 */
export async function selftest({ repo = REPO_ROOT, verbose = false, log = console.log } = {}) {
  const root = posixPath(repo);
  const configPath = `${root}/packages/core/tsconfig.json`;
  const dir = `${root}/${SELFTEST_DIR}`;
  const targets = [];
  const extraExempt = [];
  const inputs = new Map();
  for (const fixture of FIXTURES) {
    for (const entry of fixture.files) {
      const path = `${dir}/${entry.name}`;
      inputs.set(path, entry.input);
      if (entry.target !== false) targets.push(path);
      if (entry.exempt === true) extraExempt.push(`${SELFTEST_DIR}/${entry.name}`);
    }
  }
  // The stand-in keeps the fixtures independent of the built shared package.
  inputs.set(`${root}/${CORE_SRC}/infra/db.ts`, DB_STAND_IN);
  const scope = new Scope({ root, targets, extraExempt });
  const rootNames = [`${root}/${CORE_SRC}/data/types.ts`, ...inputs.keys()];
  const started = Date.now();
  const first = runApply({ scope, configPath, rootNames, virtual: inputs, maxRounds: 12 });
  // Second pass on the output: nothing may change any more.
  const outputs = new Map(
    [...inputs.keys()].map((path) => [path, first.overlays.get(path) ?? inputs.get(path)]),
  );
  const second = runApply({
    scope,
    configPath,
    rootNames,
    virtual: outputs,
    maxRounds: 4,
    diagnostics: false,
  });
  const changedAgain = [...second.editedFiles].filter((path) => path.startsWith(dir));
  if (process.env.CODEMOD_SELFTEST_DUMP !== undefined) {
    // Writes every fixture output for inspection.
    const fs = await import('node:fs');
    const outDir = process.env.CODEMOD_SELFTEST_DUMP;
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    for (const [path, text] of outputs)
      if (path.startsWith(dir)) fs.writeFileSync(`${outDir}/${path.slice(dir.length + 1)}`, text);
    for (const path of second.editedFiles) {
      if (path.startsWith(dir))
        fs.writeFileSync(
          `${outDir}/second-${path.slice(dir.length + 1)}`,
          second.overlays.get(path),
        );
    }
    fs.writeFileSync(`${outDir}/_manual.json`, JSON.stringify(first.manual, null, 1));
  }

  let failed = 0;
  for (const fixture of FIXTURES) {
    const problems = [];
    const own = (path) =>
      path.startsWith(dir) && fixture.files.some((entry) => path === `${dir}/${entry.name}`);
    for (const entry of fixture.files) {
      const path = `${dir}/${entry.name}`;
      const actual = outputs.get(path);
      const expected = entry.expected ?? entry.input;
      if (actual !== expected) {
        const diff = firstDiff(expected, actual);
        problems.push(
          `${entry.name}: output differs at line ${diff.line}\n    expected: ${diff.expected}\n    actual:   ${diff.actual}`,
        );
      }
      if (second.editedFiles.has(path))
        problems.push(`${entry.name}: second apply changed it again (not idempotent)`);
      // One `await` per promise: never the keyword twice, never a parenthesised await of an await.
      if (
        /\bawait\s+await\b|\(await\s*\(await|await\s*\(await\s*\w[^()]*\)\s*\)/.test(actual ?? '')
      ) {
        problems.push(
          `${entry.name}: doubled await: ${(actual ?? '').split('\n').find((line) => /await\s+await|\(await\s*\(await|await\s*\(await/.test(line))}`,
        );
      }
      const diagnostics = first.diagnostics.filter(
        (diagnostic) => diagnostic.file === `${SELFTEST_DIR}/${entry.name}`,
      );
      if (!fixture.allowDiagnostics && diagnostics.length > 0) {
        problems.push(
          `${entry.name}: ${diagnostics.length} diagnostic(s), first: TS${diagnostics[0].code} line ${diagnostics[0].line}: ${diagnostics[0].message}`,
        );
      }
    }
    for (const expected of fixture.expectManual ?? []) {
      const found = first.manual.filter(
        (item) =>
          own(`${root}/${item.file}`) &&
          item.reason === expected.reason &&
          (expected.category === undefined || item.category === expected.category) &&
          (expected.callee === undefined || item.callee === expected.callee),
      );
      if (found.length !== expected.count) {
        problems.push(
          `manual ${expected.reason}${expected.category ? `/${expected.category}` : ''}: expected ${expected.count}, found ${found.length}`,
        );
      }
    }
    if (
      first.diagnostics.some(
        (diagnostic) => diagnostic.category === 'syntax' && own(`${root}/${diagnostic.file}`),
      )
    ) {
      problems.push('syntax error in the output');
    }
    if (problems.length > 0) failed += 1;
    if (problems.length > 0 || verbose) {
      log(`${problems.length === 0 ? 'ok  ' : 'FAIL'} ${fixture.name}`);
      for (const problem of problems) log(`     ${problem}`);
    }
  }
  if (changedAgain.length > 0) {
    failed += 1;
    log(
      `FAIL second apply changed ${changedAgain.length} fixture file(s): ${changedAgain.map((path) => path.slice(dir.length + 1)).join(', ')}`,
    );
  }
  const rounds = first.rounds.map((round) => round.edited).join(' → ');
  const passed = FIXTURES.length - failed;
  log(
    `selftest: ${passed < 0 ? 0 : passed}/${FIXTURES.length} fixtures pass, ${first.diagnostics.length} diagnostic(s) left (fixtures and stand-ins), rounds (files edited) ${rounds}, ${Date.now() - started} ms`,
  );
  return failed;
}
