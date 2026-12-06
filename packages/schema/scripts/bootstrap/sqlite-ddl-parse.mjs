/**
 * Just-enough SQLite / PostgreSQL DDL parser used by the one-time bootstrap
 * extractor (`extract-core-model.mjs`) and by spike tooling.
 *
 * No dependencies: statement splitting (with dollar quoting), CREATE TABLE /
 * CREATE INDEX / CREATE TRIGGER extraction, and a canonicalizer for comparing
 * emitted SQL with a recorded baseline.
 */

// ---------------------------------------------------------------------------
// lexical helpers
// ---------------------------------------------------------------------------

/** End (exclusive) of a single-quoted literal starting at `start` (`''` escapes). */
export function skipSingle(sql, start) {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "'") {
      if (sql[i + 1] === "'") {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

/** End (exclusive) of a double-quoted identifier starting at `start`. */
export function skipDouble(sql, start) {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === '"') {
      if (sql[i + 1] === '"') {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

/** End (exclusive) of a backtick/bracket quoted identifier. */
function skipBacktick(sql, start) {
  const close = sql[start] === '[' ? ']' : '`';
  const end = sql.indexOf(close, start + 1);
  return end === -1 ? sql.length : end + 1;
}

/** Dollar-quote tag (`$$`, `$tag$`) at `start`, or null. */
export function dollarTag(sql, start) {
  if (sql[start] !== '$') return null;
  let i = start + 1;
  while (i < sql.length && /[A-Za-z0-9_]/.test(sql[i])) i += 1;
  if (sql[i] === '$') return sql.slice(start, i + 1);
  return null;
}

/** Removes `--` line comments and (nested) block comments outside strings. */
export function stripComments(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const n = sql[i + 1];
    if (c === "'") {
      const end = skipSingle(sql, i);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (c === '"') {
      const end = skipDouble(sql, i);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (c === '`' || c === '[') {
      const end = skipBacktick(sql, i);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (c === '-' && n === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && n === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += ' ';
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** Splits SQL into statements on `;` outside strings / dollar quotes / comments. */
export function splitStatements(sql) {
  const out = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'") {
      i = skipSingle(sql, i);
      continue;
    }
    if (c === '"') {
      i = skipDouble(sql, i);
      continue;
    }
    if (c === '`' || c === '[') {
      i = skipBacktick(sql, i);
      continue;
    }
    if (c === '$') {
      const tag = dollarTag(sql, i);
      if (tag !== null) {
        const close = sql.indexOf(tag, i + tag.length);
        i = close === -1 ? sql.length : close + tag.length;
        continue;
      }
    }
    if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else i += 1;
      }
      continue;
    }
    if (c === ';') {
      const stmt = sql.slice(start, i).trim();
      if (stmt) out.push(stmt);
      i += 1;
      start = i;
      continue;
    }
    i += 1;
  }
  const tail = sql.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** Index of the `)` matching the `(` at `open`; -1 when unbalanced. */
export function matchParen(sql, open) {
  let depth = 0;
  let i = open;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'") {
      i = skipSingle(sql, i);
      continue;
    }
    if (c === '"') {
      i = skipDouble(sql, i);
      continue;
    }
    if (c === '`' || c === '[') {
      i = skipBacktick(sql, i);
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/** Splits on a separator at paren depth 0, outside strings. */
export function splitTopLevel(text, separator = ',') {
  const parts = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "'") {
      i = skipSingle(text, i);
      continue;
    }
    if (c === '"') {
      i = skipDouble(text, i);
      continue;
    }
    if (c === '`' || c === '[') {
      i = skipBacktick(text, i);
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    else if (c === separator && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
    i += 1;
  }
  const last = text.slice(start).trim();
  if (last) parts.push(last);
  return parts;
}

/** Reads one identifier (quoted or bare, optionally dotted) at `pos`. */
export function readIdentifier(text, pos) {
  let i = pos;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  if (i >= text.length) return null;
  const c = text[i];
  if (c === '"' || c === '`' || c === '[') {
    const end = c === '[' ? text.indexOf(']', i + 1) + 1 : skipDouble(text, i);
    if (c === '`') {
      const close = text.indexOf('`', i + 1);
      const name = text.slice(i + 1, close === -1 ? text.length : close);
      return { name, start: i, end: close === -1 ? text.length : close + 1 };
    }
    const name = text
      .slice(i + 1, end - 1)
      .replace(c === '[' ? /\]\]/g : /""/g, c === '[' ? ']' : '"');
    return { name, start: i, end };
  }
  const match = /^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)*/.exec(text.slice(i));
  if (!match) return null;
  return { name: match[0], start: i, end: i + match[0].length };
}

// ---------------------------------------------------------------------------
// CREATE TABLE
// ---------------------------------------------------------------------------

const CONSTRAINT_WORDS = new Set([
  'PRIMARY',
  'NOT',
  'NULL',
  'DEFAULT',
  'UNIQUE',
  'CHECK',
  'REFERENCES',
  'COLLATE',
  'GENERATED',
  'AUTOINCREMENT',
  'CONSTRAINT',
]);

function nextWord(text, pos) {
  let i = pos;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(text.slice(i));
  if (!match) return null;
  return { word: match[0], start: i, end: i + match[0].length };
}

function skipWs(text, pos) {
  let i = pos;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  return i;
}

/** Parses a balanced-parenthesised argument list starting at `pos` (points at `(`). */
function readParenBody(text, pos) {
  const open = skipWs(text, pos);
  if (text[open] !== '(') return null;
  const close = matchParen(text, open);
  if (close === -1) return null;
  return { body: text.slice(open + 1, close), end: close + 1 };
}

/** Parses the `<type>` prefix of a column definition. */
function readColumnType(text, pos) {
  const words = [];
  let i = pos;
  for (;;) {
    const skipped = skipWs(text, i);
    const word = nextWord(text, skipped);
    if (!word) break;
    if (CONSTRAINT_WORDS.has(word.word.toUpperCase())) break;
    words.push(word.word);
    i = word.end;
    // type modifiers: VARCHAR(12), NUMERIC(10,2)
    const after = skipWs(text, i);
    if (text[after] === '(') {
      const paren = readParenBody(text, after);
      if (paren) {
        words[words.length - 1] += `(${paren.body})`;
        i = paren.end;
      }
    }
    // multi-word types: DOUBLE PRECISION, TIMESTAMP WITH TIME ZONE
    if (!CONSTRAINT_WORDS.has(word.word.toUpperCase())) continue;
  }
  return { type: words.join(' '), end: i };
}

/** Parses one column definition into { column, tableConstraint? }. */
function parseColumnDef(def) {
  const ident = readIdentifier(def, 0);
  if (!ident) throw new Error(`cannot parse column definition: ${def}`);
  const name = ident.name;
  const tail = def.slice(ident.end);
  const typePart = readColumnType(tail, 0);
  let i = typePart.end;
  const column = {
    name,
    declaredType: typePart.type,
    notNull: false,
    primaryKey: false,
    autoIncrement: false,
    unique: false,
    defaultSql: null,
    checks: [],
    references: null,
    collate: null,
    generated: null,
    rowidAlias: false,
  };

  for (;;) {
    i = skipWs(tail, i);
    if (i >= tail.length) break;
    const word = nextWord(tail, i);
    if (!word) {
      throw new Error(`stray text in column ${name}: ${tail.slice(i)}`);
    }
    const kw = word.word.toUpperCase();
    i = word.end;
    if (kw === 'PRIMARY') {
      const next = nextWord(tail, i);
      if (next && next.word.toUpperCase() === 'KEY') i = next.end;
      column.primaryKey = true;
      // AUTOINCREMENT follows: PRIMARY KEY AUTOINCREMENT
      const auto = nextWord(tail, i);
      if (auto && auto.word.toUpperCase() === 'AUTOINCREMENT') {
        column.autoIncrement = true;
        i = auto.end;
      }
      // ignore ON CONFLICT clauses (not used by the five tables)
      continue;
    }
    if (kw === 'AUTOINCREMENT') {
      column.autoIncrement = true;
      continue;
    }
    if (kw === 'NOT') {
      const next = nextWord(tail, i);
      if (next && next.word.toUpperCase() === 'NULL') {
        column.notNull = true;
        i = next.end;
      } else {
        // NOT DEFERRABLE etc. — keep scanning
      }
      continue;
    }
    if (kw === 'NULL') continue;
    if (kw === 'UNIQUE') {
      column.unique = true;
      continue;
    }
    if (kw === 'COLLATE') {
      const nameIdent = readIdentifier(tail, i);
      if (nameIdent) {
        column.collate = nameIdent.name;
        i = nameIdent.end;
      }
      continue;
    }
    if (kw === 'DEFAULT') {
      const start = skipWs(tail, i);
      let end;
      if (tail[start] === '(') {
        const paren = readParenBody(tail, start);
        end = paren.end;
      } else if (tail[start] === "'") {
        end = skipSingle(tail, start);
      } else if (/[+-]?\d/.test(tail.slice(start, start + 2))) {
        const number = /^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(tail.slice(start));
        end = start + number[0].length;
      } else {
        const word2 = nextWord(tail, start);
        if (!word2) throw new Error(`empty DEFAULT in ${name}`);
        end = word2.end;
        const after = skipWs(tail, end);
        if (tail[after] === '(') {
          const paren = readParenBody(tail, after);
          end = paren.end;
        }
        // PostgreSQL cast: DEFAULT 'x'::text
        while (tail.startsWith('::', skipWs(tail, end))) {
          const castStart = skipWs(tail, end) + 2;
          const castType = readColumnType(tail, castStart);
          end = castType.end;
        }
      }
      column.defaultSql = tail.slice(start, end).trim();
      i = end;
      continue;
    }
    if (kw === 'CHECK') {
      const paren = readParenBody(tail, i);
      if (!paren) throw new Error(`CHECK without parens in ${name}`);
      column.checks.push(paren.body.trim());
      i = paren.end;
      continue;
    }
    if (kw === 'REFERENCES') {
      const refTable = readIdentifier(tail, i);
      if (!refTable) throw new Error(`REFERENCES without table in ${name}`);
      i = refTable.end;
      let refColumns = [];
      const afterTable = skipWs(tail, i);
      if (tail[afterTable] === '(') {
        const paren = readParenBody(tail, afterTable);
        refColumns = splitTopLevel(paren.body).map((c) => readIdentifier(c, 0)?.name ?? c);
        i = paren.end;
      }
      const actions = [];
      for (;;) {
        const next = nextWord(tail, i);
        if (!next) break;
        const w = next.word.toUpperCase();
        if (w !== 'ON' && w !== 'MATCH' && w !== 'DEFERRABLE') break;
        if (w === 'ON') {
          const kind = nextWord(tail, next.end);
          if (!kind) break;
          const kindWord = kind.word.toUpperCase();
          let after = kind.end;
          const parts = [w, kindWord];
          const actionWord = nextWord(tail, after);
          if (actionWord) {
            const aw = actionWord.word.toUpperCase();
            if (aw === 'SET' || aw === 'NO') {
              parts.push(aw);
              after = actionWord.end;
              const third = nextWord(tail, after);
              if (third) {
                parts.push(third.word.toUpperCase());
                after = third.end;
              }
            } else if (['CASCADE', 'RESTRICT'].includes(aw)) {
              parts.push(aw);
              after = actionWord.end;
            }
          }
          actions.push(parts.join(' '));
          i = after;
          continue;
        }
        // MATCH / DEFERRABLE: consume the word and continue
        i = next.end;
      }
      column.references = {
        table: refTable.name,
        columns: refColumns,
        actions,
      };
      continue;
    }
    if (kw === 'GENERATED') {
      // GENERATED ALWAYS AS (expr) [STORED|VIRTUAL]
      // or GENERATED ALWAYS AS IDENTITY (PostgreSQL)
      const always = nextWord(tail, i);
      if (always && always.word.toUpperCase() === 'ALWAYS') i = always.end;
      const asWord = nextWord(tail, i);
      if (asWord && asWord.word.toUpperCase() === 'AS') i = asWord.end;
      const afterAs = skipWs(tail, i);
      if (tail[afterAs] === '(') {
        const paren = readParenBody(tail, afterAs);
        column.generated = { expression: paren.body.trim(), stored: null };
        i = paren.end;
        const storage = nextWord(tail, i);
        if (storage && /^(STORED|VIRTUAL)$/i.test(storage.word)) {
          column.generated.stored = storage.word.toUpperCase();
          i = storage.end;
        }
      } else {
        const identity = nextWord(tail, i);
        if (identity && identity.word.toUpperCase() === 'IDENTITY') {
          column.autoIncrement = true;
          i = identity.end;
        }
      }
      continue;
    }
    if (kw === 'CONSTRAINT') {
      const cname = readIdentifier(tail, i);
      if (cname) i = cname.end;
      continue;
    }
    throw new Error(`unhandled keyword ${kw} in column ${name}: ${tail.slice(i)}`);
  }
  return column;
}

function parseTableConstraint(def) {
  let rest = def.trim();
  let name = null;
  if (/^CONSTRAINT\b/i.test(rest)) {
    const named = readIdentifier(rest, 10);
    if (named) {
      name = named.name;
      rest = rest.slice(named.end).trim();
    }
  }
  if (/^PRIMARY\s+KEY/i.test(rest)) {
    const paren = readParenBody(rest, rest.toUpperCase().indexOf('KEY') + 3);
    return {
      kind: 'primaryKey',
      name,
      columns: splitTopLevel(paren.body).map((c) => readIdentifier(c, 0)?.name ?? c),
    };
  }
  if (/^UNIQUE/i.test(rest)) {
    const paren = readParenBody(rest, 6);
    return {
      kind: 'unique',
      name,
      columns: splitTopLevel(paren.body).map((c) => readIdentifier(c, 0)?.name ?? c),
    };
  }
  if (/^CHECK/i.test(rest)) {
    const paren = readParenBody(rest, 5);
    return { kind: 'check', name, expression: paren.body.trim() };
  }
  if (/^FOREIGN\s+KEY/i.test(rest)) {
    const paren = readParenBody(rest, 11);
    const columns = splitTopLevel(paren.body).map((c) => readIdentifier(c, 0)?.name ?? c);
    const refIdx = rest.toUpperCase().indexOf('REFERENCES', paren.end);
    if (refIdx === -1) throw new Error(`FOREIGN KEY without REFERENCES: ${def}`);
    const refTable = readIdentifier(rest, refIdx + 'REFERENCES'.length);
    const refParen = readParenBody(rest, refTable.end);
    const refColumns = refParen
      ? splitTopLevel(refParen.body).map((c) => readIdentifier(c, 0)?.name ?? c)
      : [];
    const actions = [];
    if (/ON\s+DELETE\s+([A-Z ]+)/i.test(rest)) {
      actions.push(
        `ON DELETE ${/ON\s+DELETE\s+((?:SET\s+)?(?:NULL|DEFAULT)|CASCADE|RESTRICT|NO\s+ACTION)/i.exec(rest)?.[1] ?? ''}`.trim(),
      );
    }
    if (/ON\s+UPDATE\s+([A-Z ]+)/i.test(rest)) {
      actions.push(
        `ON UPDATE ${/ON\s+UPDATE\s+((?:SET\s+)?(?:NULL|DEFAULT)|CASCADE|RESTRICT|NO\s+ACTION)/i.exec(rest)?.[1] ?? ''}`.trim(),
      );
    }
    return {
      kind: 'foreignKey',
      name,
      columns,
      references: { table: refTable.name, columns: refColumns, actions },
    };
  }
  throw new Error(`unhandled table constraint: ${def}`);
}

/**
 * Parses `CREATE TABLE ...` into
 * { name, columns, tableConstraints, withoutRowid, ifNotExists }.
 */
export function parseCreateTable(sql) {
  const text = stripComments(sql);
  const head = /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?/i.exec(text);
  if (!head) throw new Error(`not a CREATE TABLE: ${sql.slice(0, 60)}`);
  const ident = readIdentifier(text, head[0].length);
  if (!ident) throw new Error(`no table name: ${sql.slice(0, 60)}`);
  const open = skipWs(text, ident.end);
  if (text[open] !== '(') throw new Error(`no column list after ${ident.name}`);
  const close = matchParen(text, open);
  if (close === -1) throw new Error(`unbalanced column list for ${ident.name}`);
  const body = text.slice(open + 1, close);
  const tail = text.slice(close + 1).trim();
  const parts = splitTopLevel(body);
  const columns = [];
  const tableConstraints = [];
  for (const part of parts) {
    const stripped = normalizeColumnish(part);
    if (/^(PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY)\b/i.test(stripped)) {
      tableConstraints.push(parseTableConstraint(part));
    } else {
      columns.push(parseColumnDef(part));
    }
  }
  return {
    name: ident.name,
    columns,
    tableConstraints,
    withoutRowid: /WITHOUT\s+ROWID/i.test(tail),
    strict: /STRICT/i.test(tail),
    ifNotExists: Boolean(head[1]),
  };
}

function normalizeColumnish(text) {
  return text.trim().replace(/^CONSTRAINT\s+\S+\s+/i, '');
}

// ---------------------------------------------------------------------------
// CREATE INDEX
// ---------------------------------------------------------------------------

function parseIndexItem(item) {
  const ident = readIdentifier(item, 0);
  const rest = ident ? item.slice(ident.end).trim() : item.trim();
  const tokens = rest.length > 0 ? rest.split(/\s+/) : [];
  let desc = false;
  let asc = false;
  let opclass = null;
  let collate = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i].toUpperCase();
    if (t === 'DESC') desc = true;
    else if (t === 'ASC') asc = true;
    else if (t === 'COLLATE') collate = tokens[++i] ?? null;
    else if (/^[A-Z_][A-Z0-9_]*_(OPS|FAMILY)$/.test(t)) opclass = tokens[i];
  }
  return { name: ident ? ident.name : item.trim(), desc, asc, opclass, collate, raw: item.trim() };
}

/** Parses a CREATE [UNIQUE] INDEX statement. */
export function parseCreateIndex(sql) {
  const text = stripComments(sql).replace(/;\s*$/, '').trim();
  const head = /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(IF\s+NOT\s+EXISTS\s+)?/i.exec(
    text,
  );
  if (!head) throw new Error(`not a CREATE INDEX: ${sql.slice(0, 60)}`);
  const ident = readIdentifier(text, head[0].length);
  if (!ident) throw new Error('no index name');
  const onWord = nextWord(text, ident.end);
  if (!onWord || onWord.word.toUpperCase() !== 'ON') {
    throw new Error(`index ${ident.name}: no ON`);
  }
  const tableIdent = readIdentifier(text, onWord.end);
  if (!tableIdent) throw new Error(`index ${ident.name}: no table`);
  let i = tableIdent.end;
  let method = 'btree';
  const using = nextWord(text, i);
  if (using && using.word.toUpperCase() === 'USING') {
    const m = nextWord(text, using.end);
    method = m ? m.word.toLowerCase() : 'btree';
    i = m ? m.end : using.end;
  }
  const paren = readParenBody(text, i);
  if (!paren) throw new Error(`index ${ident.name}: no column list`);
  const items = splitTopLevel(paren.body).map(parseIndexItem);
  i = paren.end;
  const rest = text.slice(i).trim();
  const whereMatch = /^WHERE\s+([\s\S]+)$/i.exec(rest);
  return {
    name: ident.name,
    table: tableIdent.name,
    unique: Boolean(head[1]),
    ifNotExists: Boolean(head[2]),
    method,
    columns: items,
    where: whereMatch ? whereMatch[1].trim() : null,
  };
}

/** Parses a CREATE TRIGGER statement (body kept verbatim). */
export function parseCreateTrigger(sql) {
  const text = stripComments(sql).trim();
  const head = /^CREATE\s+(TEMP(?:ORARY)?\s+)?TRIGGER\s+(IF\s+NOT\s+EXISTS\s+)?/i.exec(text);
  if (!head) throw new Error('not a CREATE TRIGGER');
  const ident = readIdentifier(text, head[0].length);
  const onMatch = /\bON\s+([A-Za-z_][A-Za-z0-9_$]*)/i.exec(text.slice(ident.end));
  return {
    name: ident ? ident.name : null,
    table: onMatch ? onMatch[1] : null,
    timing: /BEFORE/i.test(text) ? 'BEFORE' : /INSTEAD\s+OF/i.test(text) ? 'INSTEAD OF' : 'AFTER',
    sql: text,
  };
}

// ---------------------------------------------------------------------------
// canonical form for comparing emitted SQL with the baseline
// ---------------------------------------------------------------------------

/**
 * Canonicalizes SQL for comparison: comments removed, identifiers unquoted,
 * whitespace collapsed, punctuation spacing normalized, keywords lowercased
 * outside string literals. String literal contents are preserved exactly.
 */
export function canonical(sql) {
  const text = stripComments(sql).replace(/;\s*$/, '');
  let out = '';
  let i = 0;
  let pendingSpace = false;
  const flushSpace = () => {
    if (pendingSpace && out.length > 0 && !/[(,]$/.test(out)) out += ' ';
    pendingSpace = false;
  };
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      pendingSpace = true;
      i += 1;
      continue;
    }
    if (c === "'") {
      flushSpace();
      const end = skipSingle(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (c === '"') {
      flushSpace();
      const end = skipDouble(text, i);
      out += text
        .slice(i + 1, end - 1)
        .replace(/""/g, '"')
        .toLowerCase();
      i = end;
      continue;
    }
    if (c === '`' || c === '[') {
      flushSpace();
      const end = skipBacktick(text, i);
      out += text.slice(i + 1, end - 1).toLowerCase();
      i = end;
      continue;
    }
    if (/[(),;]/.test(c)) {
      out = out.replace(/\s+$/, '');
      out += c;
      pendingSpace = false;
      i += 1;
      continue;
    }
    const token = /^[^\s(),;'"]+/.exec(text.slice(i))[0];
    flushSpace();
    out += token.toLowerCase();
    i += token.length;
  }
  return out
    .trim()
    .replace(/^create table if not exists /, 'create table ')
    .replace(/^create (unique )?index if not exists /, 'create $1index ');
}
