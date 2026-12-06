#!/usr/bin/env node
/**
 * One-time bootstrap extractor: SQLite final schema -> candidate logical model.
 *
 * It replays `packages/core/migrations/{main,runs,memory}` exactly like
 * `runMigrations` (contiguous versions, transactions, the
 * `-- kepcup:foreign-keys=off` directive), parses the resulting
 * `sqlite_master` DDL and prints a `SchemaDef`-shaped TypeScript (or JSON)
 * skeleton.
 *
 * IMPORTANT: the result has no semantic overlay. SQLite DDL cannot tell
 * `json` text from plain text, millisecond timestamps from counters, or
 * 0/1 flags from integers; it also has no `scope`, per-dialect table names,
 * `rowidAlias`, PostgreSQL-only tables or FTS5/trigger raw blocks split by
 * dialect. Treat the output as a starting point for
 * `packages/core/schema/model.ts`, never as a replacement: add the overlay
 * (see that file's README) and keep the hand-written postgres-only sections.
 *
 * Usage:
 *   node packages/schema/scripts/bootstrap/extract-core-model.mjs [--out file] [--json]
 *
 * better-sqlite3-multiple-ciphers is resolved from packages/core (no install).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCreateIndex, parseCreateTable } from './sqlite-ddl-parse.mjs';

const STORES = ['main', 'runs', 'memory'];
const MIGRATION_FILE_PATTERN = /^(\d{4})_[a-z0-9_]+\.sql$/;
const FK_OFF_DIRECTIVE = '-- kepcup:foreign-keys=off';
const FTS_SHADOW = /_(data|idx|content|docsize|config|segments|segdir)$/;

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const options = parseArgs(process.argv.slice(2));
const requireFromCore = createRequire(path.join(repoRoot, 'packages/core/package.json'));
const Database = requireFromCore('better-sqlite3-multiple-ciphers');

const workDir = mkdtempSync(path.join(tmpdir(), 'kepcup-extract-core-schema-'));
try {
  const stores = {};
  for (const store of STORES) stores[store] = extractStore(store);
  const output = options.json ? `${JSON.stringify(stores, null, 2)}\n` : renderTypeScript(stores);
  if (options.out === undefined) process.stdout.write(output);
  else {
    writeFileSync(options.out, output);
    process.stderr.write(`wrote ${options.out}\n`);
  }
  process.stderr.write(
    'WARNING: candidate only. Add the json/timestampMs/bigint/bool01 overlay, ' +
      'scope/names/rowidAlias, PostgreSQL-only tables and per-dialect raw blocks ' +
      'before touching packages/core/schema/model.ts.\n',
  );
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

function parseArgs(args) {
  const parsed = { out: undefined, json: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--out') {
      parsed.out = args[i + 1];
      i += 1;
      if (parsed.out === undefined) throw new Error('--out needs a path');
    } else if (arg === '--json') parsed.json = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write('usage: node extract-core-model.mjs [--out file] [--json]\n');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return parsed;
}

function extractStore(store) {
  const db = new Database(path.join(workDir, `${store}.db`));
  db.pragma('foreign_keys = ON');
  try {
    applyMigrations(db, path.join(repoRoot, 'packages/core/migrations', store));
    const master = db
      .prepare(
        "select type, name, tbl_name, sql from sqlite_master where name not like 'sqlite_%' order by rowid",
      )
      .all();
    const tables = new Map();
    const indexes = new Map();
    const triggerSql = new Map();
    const fts = [];
    for (const row of master) {
      if (row.type === 'table' && row.sql !== null) {
        if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql)) {
          fts.push({ dialect: 'sqlite', sql: row.sql });
        } else if (!FTS_SHADOW.test(row.name)) {
          tables.set(row.name, tableFromSqlite(parseCreateTable(row.sql)));
        }
      } else if (row.type === 'index' && row.sql !== null && tables.has(row.tbl_name)) {
        indexes.set(row.name, { ...parseCreateIndex(row.sql), table: row.tbl_name });
      } else if (row.type === 'trigger' && row.sql !== null) {
        const table = / ON\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/i.exec(row.sql);
        triggerSql.set(table?.[1] ?? table?.[2] ?? '', {
          dialect: 'sqlite',
          sql: row.sql,
        });
      }
    }
    for (const [tableName, table] of tables) {
      const tableIndexes = [...indexes.values()].filter((index) => index.table === tableName);
      if (tableIndexes.length > 0) table.indexes = tableIndexes.map(indexToModel);
      const trigger = triggerSql.get(tableName);
      if (trigger !== undefined) table.raw = [trigger];
    }
    return {
      tables: orderTables([...tables.values()]),
      ...(fts.length > 0 ? { raw: fts } : {}),
    };
  } finally {
    db.close();
  }
}

function applyMigrations(db, dir) {
  const files = readdirSync(dir)
    .map((name) => {
      const match = MIGRATION_FILE_PATTERN.exec(name);
      return match === null ? null : { version: Number(match[1]), name };
    })
    .filter((file) => file !== null)
    .sort((a, b) => a.version - b.version);
  files.forEach((file, index) => {
    if (file.version !== index + 1) {
      throw new Error(`migration versions must be contiguous; got gap at ${file.name}`);
    }
  });
  for (const file of files) {
    const sql = readFileSync(path.join(dir, file.name), 'utf8');
    const fkOff = (sql.split('\n', 1)[0] ?? '').trim() === FK_OFF_DIRECTIVE;
    if (fkOff) db.pragma('foreign_keys = OFF');
    try {
      const run = db.transaction(() => {
        db.exec(sql);
        if (fkOff) {
          const violations = db.pragma('foreign_key_check');
          if (violations.length > 0) throw new Error(`foreign_key_check failed: ${file.name}`);
        }
        db.pragma(`user_version = ${file.version}`);
      });
      run.immediate();
    } finally {
      if (fkOff) db.pragma('foreign_keys = ON');
    }
  }
}

function tableFromSqlite(parsed) {
  const table = { name: parsed.name };
  const tableChecks = parsed.tableConstraints.filter((constraint) => constraint.kind === 'check');
  const columns = parsed.columns.map((column) => {
    const out = { name: column.name, type: logicalTypeFromDeclared(column.declaredType) };
    // TODO overlay: json / timestampMs / bigint / bool01 (see model.ts README).
    if (column.notNull) out.notNull = true;
    if (column.primaryKey) out.primaryKey = true;
    if (column.autoIncrement) out.autoIncrement = true;
    if (column.unique) out.unique = true;
    if (column.defaultSql !== null) out.default = parseDefault(column.defaultSql);
    if (column.checks.length === 1) out.check = column.checks[0];
    else if (column.checks.length > 1) out.checks = column.checks;
    if (column.references !== null) out.references = referenceToModel(column.references);
    if (column.generated !== null) {
      out.generated = { expression: column.generated.expression };
      if (column.generated.stored === 'VIRTUAL') out.generated.stored = false;
    }
    return out;
  });
  table.columns = columns;
  const primaryKey = parsed.tableConstraints.find((constraint) => constraint.kind === 'primaryKey');
  if (primaryKey !== undefined) table.primaryKey = primaryKey.columns;
  const uniques = parsed.tableConstraints.filter((constraint) => constraint.kind === 'unique');
  if (uniques.length > 0) table.unique = uniques.map((unique) => unique.columns);
  const foreignKeys = parsed.tableConstraints.filter(
    (constraint) => constraint.kind === 'foreignKey',
  );
  if (foreignKeys.length > 0) {
    table.foreignKeys = foreignKeys.map((foreignKey) => ({
      columns: foreignKey.columns,
      references: referenceToModel(foreignKey.references),
    }));
  }
  // Extra column CHECKs become table-level checks: SQLite treats both the same.
  const checks = tableChecks.map((check) => ({ expression: check.expression }));
  const columnChecks = columns.filter((column) => column.checks !== undefined);
  for (const column of columnChecks) {
    for (const expression of column.checks) checks.push({ expression });
    delete column.checks;
  }
  if (checks.length > 0) table.checks = checks;
  return table;
}

function logicalTypeFromDeclared(declared) {
  const upper = (declared ?? '').toUpperCase();
  if (upper.includes('INT')) return 'int';
  if (upper.includes('BLOB')) return 'blob';
  if (upper.includes('REAL') || upper.includes('FLOA') || upper.includes('DOUB')) return 'real';
  return 'text';
}

function parseDefault(sql) {
  const text = sql.trim();
  if (/^-?\d+(\.\d+)?$/.test(text)) return { kind: 'literal', value: Number(text) };
  if (text.startsWith("'")) {
    const body = text.slice(1, text.endsWith("'") ? -1 : undefined).replaceAll("''", "'");
    return { kind: 'literal', value: body };
  }
  if (/^NULL$/i.test(text)) return { kind: 'literal', value: null };
  return { kind: 'sql', sqlite: text, postgres: text };
}

function referenceToModel(reference) {
  const model = { table: reference.table, columns: reference.columns };
  for (const action of reference.actions) {
    const match = /^ON\s+(DELETE|UPDATE)\s+(.+)$/i.exec(action);
    if (match === null) continue;
    const name = match[2].toLowerCase();
    if (match[1].toUpperCase() === 'DELETE') model.onDelete = name;
    else model.onUpdate = name;
  }
  return model;
}

function indexToModel(index) {
  const model = { name: index.name };
  const plain = index.columns.every((column) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(column.raw));
  if (plain) model.columns = index.columns.map((column) => column.name);
  else model.expressions = index.columns.map((column) => column.raw);
  if (index.unique) model.unique = true;
  if (index.where !== null) model.where = index.where;
  return model;
}

/** Stable topological order: referenced tables first, otherwise creation order. */
function orderTables(tables) {
  const byName = new Map(tables.map((table) => [table.name, table]));
  const position = new Map(tables.map((table, index) => [table.name, index]));
  const dependencies = new Map(
    tables.map((table) => [table.name, referencedTables(table).filter((name) => byName.has(name))]),
  );
  const ordered = [];
  const placed = new Set();
  const pending = new Set(tables.map((table) => table.name));
  while (pending.size > 0) {
    const ready = [...pending]
      .filter((name) => dependencies.get(name).every((dependency) => placed.has(dependency)))
      .sort((a, b) => position.get(a) - position.get(b));
    if (ready.length === 0) {
      // Cycle: keep the remaining tables in creation order rather than failing.
      ordered.push(
        ...[...pending]
          .sort((a, b) => position.get(a) - position.get(b))
          .map((name) => byName.get(name)),
      );
      break;
    }
    const name = ready[0];
    pending.delete(name);
    placed.add(name);
    ordered.push(byName.get(name));
  }
  return ordered;
}

function referencedTables(table) {
  const references = [];
  for (const column of table.columns) {
    if (column.references !== undefined) references.push(column.references.table);
  }
  for (const foreignKey of table.foreignKeys ?? []) references.push(foreignKey.references.table);
  return references;
}

function renderTypeScript(stores) {
  const out = [];
  out.push('/**');
  out.push(' * GENERATED CANDIDATE — do not copy over packages/core/schema/model.ts.');
  out.push(' *');
  out.push(' * This skeleton only reflects SQLite declared types. It is missing the');
  out.push(' * semantic overlay (json / timestampMs / bigint / bool01), `scope`,');
  out.push(' * per-dialect `names`, `rowidAlias`, PostgreSQL-only tables and the');
  out.push(' * per-dialect trigger raw blocks. See packages/core/schema/README.md.');
  out.push(' */');
  out.push("import type { SchemaDef } from '@kepcup/schema';");
  out.push('');
  for (const store of STORES) {
    out.push(`const ${store}: SchemaDef = ${renderValue(stores[store])};`);
    out.push('');
  }
  out.push('export const CANDIDATE_SCHEMA = { main, runs, memory };');
  out.push('');
  return out.join('\n');
}

function renderValue(value, level = 0) {
  const pad = '  '.repeat(level);
  const inner = '  '.repeat(level + 1);
  if (typeof value === 'string') return tsString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const inline = `[${value.map((item) => renderValue(item, level + 1)).join(', ')}]`;
    if (inline.length + level * 2 <= 96) return inline;
    return `[\n${value.map((item) => `${inner}${renderValue(item, level + 1)}`).join(',\n')},\n${pad}]`;
  }
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  if (entries.length === 0) return '{}';
  const inline = `{ ${entries.map(([key, item]) => `${key}: ${renderValue(item, level + 1)}`).join(', ')} }`;
  if (inline.length + level * 2 <= 96) return inline;
  return `{\n${entries
    .map(([key, item]) => `${inner}${key}: ${renderValue(item, level + 1)}`)
    .join(',\n')},\n${pad}}`;
}

function tsString(value) {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n')}'`;
}
