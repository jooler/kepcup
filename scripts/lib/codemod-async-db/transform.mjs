/**
 * Text edits of `apply`, computed per round on the current text.
 *
 * `planEdits` turns the closure into one `EditSet` per file:
 *   1. `SqliteDatabase` type references -> `Database`, with the import fixed;
 *   2. transactions -> `await db.transaction(async (tx) => { ... }, { mode })`,
 *      the callback's DB receivers routed through the innermost `tx`;
 *   3. `await` on every call the closure marked;
 *   4. `async` + `Promise<T>` on every function whose signature turned async,
 *      and `Promise<T>` on the signatures that describe it.
 *
 * A `region` edit re-assembles a moved block (inlining a transaction) and
 * renders its inner edits through `ctx.render`, so every edit stays a text
 * change on the round's source.
 */
import path from 'node:path';
import ts from 'typescript';
import { CONTRACT_MODULE } from './constants.mjs';
import { isPromiseType, normFile, transparentOuter } from './analysis.mjs';

const PAREN_PARENTS = new Set([
  ts.SyntaxKind.PropertyAccessExpression,
  ts.SyntaxKind.ElementAccessExpression,
  ts.SyntaxKind.CallExpression,
  ts.SyntaxKind.NewExpression,
  ts.SyntaxKind.TaggedTemplateExpression,
  ts.SyntaxKind.SpreadElement,
]);
const HANDLE_MEMBERS = ['prepare', 'exec', 'transaction', 'close'];

export class EditSet {
  constructor(text, label) {
    this.text = text;
    this.label = label;
    this.edits = [];
    this.wrappedTypes = new Set();
  }

  insert(position, text) {
    if (text !== '') this.edits.push({ start: position, end: position, text });
  }

  replace(start, end, text) {
    this.edits.push({ start, end, text });
  }

  /** Re-assembles `[start, end)`: `render(ctx)` returns the replacement, `ctx.render(from, to)` gives original text with inner edits applied. */
  region(start, end, render) {
    this.edits.push({ start, end, render });
  }

  /** Whether any plain edit touches `[start, end)`. Regions do not count: they re-assemble a block and keep the edits inside it. */
  touches(start, end) {
    return this.edits.some(
      (edit) => edit.render === undefined && edit.start < end && edit.end > start,
    );
  }

  apply() {
    if (this.applied !== undefined) return this.applied;
    const regions = this.edits.filter((edit) => edit.render !== undefined);
    const consumed = new Set();
    for (const region of regions) {
      for (const edit of this.edits) {
        if (edit !== region && edit.start >= region.start && edit.end <= region.end)
          consumed.add(edit);
      }
    }
    const top = this.edits
      .filter((edit) => !consumed.has(edit))
      .sort((a, b) => a.start - b.start || a.end - b.end);
    this.applied = this.render(0, this.text.length, top);
    return this.applied;
  }

  render(from, to, edits = this.edits.filter((edit) => edit.start >= from && edit.end <= to)) {
    const sorted = edits
      .filter((edit) => edit.start >= from && edit.end <= to)
      .sort((a, b) => a.start - b.start || a.end - b.end);
    let out = '';
    let position = from;
    for (const edit of sorted) {
      if (edit.start < position) {
        const previousStart = sorted[sorted.indexOf(edit) - 1]?.start ?? position;
        const show = (item) =>
          `${item.start}-${item.end} ${item.render === undefined ? JSON.stringify(item.text) : '<region>'} :: ${JSON.stringify(this.text.slice(Math.max(0, item.start - 60), item.start))}`;
        const here = show({ start: edit.start, end: edit.end, text: edit.text });
        const before = show({
          start: previousStart,
          end: position,
          text: this.text.slice(previousStart, position),
        });
        throw new Error(`overlapping edits in ${this.label}: ${here} overlaps ${before}`);
      }
      out += this.text.slice(position, edit.start);
      // A region renders the edits inside its range itself (also the ones
      // `apply` consumed), but never itself again.
      const inner = this.edits.filter((candidate) => candidate !== edit);
      out +=
        edit.render === undefined
          ? edit.text
          : edit.render({ render: (a, b) => this.render(a, b, inner) });
      position = edit.end;
    }
    return out + this.text.slice(position, to);
  }
}

/** Module specifier of a `.ts` file: relative, with the `.js` extension ESM requires. */
export function relativeSpecifier(fromFile, targetFile) {
  const relative = path.relative(path.dirname(fromFile), targetFile).split(path.sep).join('/');
  const withJs = relative.replace(/\.ts$/, '.js');
  return withJs.startsWith('.') ? withJs : `./${withJs}`;
}

function stripWhitespace(text) {
  return text.replace(/\s+/g, '');
}

/** Whether `expression` (inside a transaction callback) is the handle the transaction was opened on. */
function sameHandle(analyzer, receiver, expression) {
  if (stripWhitespace(receiver.getText()) === stripWhitespace(expression.getText())) return true;
  if (ts.isIdentifier(receiver) && ts.isIdentifier(expression)) {
    return (
      analyzer.checker.getSymbolAtLocation(receiver) ===
      analyzer.checker.getSymbolAtLocation(expression)
    );
  }
  return false;
}

function unwrap(node) {
  while (
    node !== undefined &&
    (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
  ) {
    node = node.expression;
  }
  return node;
}

/** The statement that directly owns `node` inside a block. */
function statementInBlock(node) {
  let current = node;
  while (current.parent !== undefined && !ts.isBlock(current.parent)) current = current.parent;
  return current;
}

/**
 * Where a transaction bound to a local can be inlined: its single call is the
 * statement right after the declaration (optionally the first statement of a
 * `try` that follows it).
 */
function inlinePlan(entry, sf) {
  if (entry.form !== 'assigned' || entry.refs.length !== 1 || !entry.refs[0].ok) return null;
  const declarationStatement = entry.varDecl.parent.parent;
  const block = declarationStatement.parent;
  if (!ts.isBlock(block)) return null;
  const next = block.statements[block.statements.indexOf(declarationStatement) + 1];
  if (next === undefined) return null;
  const reference = entry.refs[0].call;
  const callStatement = statementInBlock(reference);
  let viaTry = false;
  if (callStatement !== next) {
    if (
      ts.isTryStatement(next) &&
      next.tryBlock.statements[0] === callStatement &&
      callStatement.parent === next.tryBlock
    ) {
      viaTry = true;
    } else {
      return null;
    }
  }
  if (
    !ts.isExpressionStatement(callStatement) &&
    !ts.isReturnStatement(callStatement) &&
    !ts.isVariableStatement(callStatement)
  ) {
    return null;
  }
  if (
    ts.isVariableStatement(callStatement) &&
    callStatement.declarationList.declarations.length !== 1
  )
    return null;
  const statementExpression = ts.isVariableStatement(callStatement)
    ? callStatement.declarationList.declarations[0].initializer
    : callStatement.expression;
  if (statementExpression === undefined || unwrap(statementExpression) !== reference) return null;
  const declarationStart = declarationStatement.getStart(sf);
  const lineStart = sf.text.lastIndexOf('\n', declarationStart - 1) + 1;
  return {
    // Into a `try` the whole line goes; otherwise the statement keeps its indentation.
    start: viaTry ? lineStart : declarationStart,
    declarationEnd: declarationStatement.getEnd(),
    end: callStatement.getEnd(),
    callStart: callStatement.getStart(sf),
    reference,
    viaTry,
    indent: sf.text.slice(lineStart, declarationStart),
  };
}

/** Shifts every line after the first by `delta` spaces (a block moved one level deeper or back). */
function indentBlock(text, delta) {
  if (delta === 0 || !text.includes('\n')) return text;
  const lines = text.split('\n');
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '') continue;
    lines[index] =
      delta > 0 ? `${' '.repeat(delta)}${lines[index]}` : lines[index].replace(/^ {1,2}/, '');
  }
  return lines.join('\n');
}

/** Picks the callback parameter name, avoiding an outer `tx` the callback reads. */
function txParameterName(analyzer, callback) {
  const start = callback.getStart();
  const end = callback.getEnd();
  let conflict = false;
  const visit = (node) => {
    if (conflict) return;
    const isPropertyName = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
    if (ts.isIdentifier(node) && node.text === 'tx' && !isPropertyName) {
      const symbol = analyzer.checker.getSymbolAtLocation(node);
      const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      if (declaration === undefined || declaration.getStart() < start || declaration.getEnd() > end)
        conflict = true;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(callback, visit);
  return conflict ? 'txn' : 'tx';
}

function variableDeclarationOf(analyzer, node) {
  if (!ts.isIdentifier(node)) return null;
  const symbol = analyzer.checker.getSymbolAtLocation(node);
  return symbol?.valueDeclaration ?? null;
}

function isFunctionLikeDeclaration(declaration) {
  return (
    ts.isFunctionDeclaration(declaration) ||
    ts.isMethodDeclaration(declaration) ||
    ts.isMethodSignature(declaration) ||
    ts.isArrowFunction(declaration) ||
    ts.isFunctionExpression(declaration) ||
    ts.isGetAccessor(declaration)
  );
}

/** The return type node of a function-like, of a function type, or of a property holding a function type. */
function returnTypeNodeOf(declaration) {
  if (ts.isFunctionTypeNode(declaration)) return declaration.type;
  if (ts.isPropertySignature(declaration) || ts.isPropertyDeclaration(declaration)) {
    return declaration.type !== undefined && ts.isFunctionTypeNode(declaration.type)
      ? declaration.type.type
      : undefined;
  }
  return isFunctionLikeDeclaration(declaration) ? declaration.type : undefined;
}

/** Replaces a declared return type with `Promise<T>`; false when there is nothing to wrap. */
export function wrapReturnType(checker, set, declaration, sf) {
  const typeNode = returnTypeNodeOf(declaration);
  if (typeNode === undefined) return false;
  const type = checker.getTypeFromTypeNode(typeNode);
  // `void`, `any` and `unknown` are all wrapped: `async` needs the global
  // `Promise<T>` (TS1064), whatever the declared type was.
  if (isPromiseType(checker, type)) return false;
  if (set.wrappedTypes === undefined) set.wrappedTypes = new Set();
  if (set.wrappedTypes.has(typeNode)) return false;
  set.wrappedTypes.add(typeNode);
  const start = typeNode.getStart(sf);
  const end = typeNode.getEnd();
  // A region, so a signature nested in the wrapped type keeps its own edit.
  set.region(start, end, (ctx) => `Promise<${ctx.render(start, end)}>`);
  return true;
}

/** Whether the file declares or imports a top-level binding with this name. */
function hasTopLevelBinding(sf, name) {
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause !== undefined) {
      if (statement.importClause.name !== undefined && statement.importClause.name.text === name)
        return true;
      if (statement.importClause.namedBindings !== undefined) {
        if (ts.isNamedImports(statement.importClause.namedBindings)) {
          if (
            statement.importClause.namedBindings.elements.some(
              (element) => element.name.text === name,
            )
          )
            return true;
        } else if (statement.importClause.namedBindings.name.text === name) return true;
      }
    }
    if (ts.isImportEqualsDeclaration(statement) && statement.name.text === name) return true;
    if (
      (ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isFunctionDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isModuleDeclaration(statement)) &&
      statement.name !== undefined &&
      statement.name.getText(sf) === name
    ) {
      return true;
    }
    if (ts.isVariableStatement(statement)) {
      const declared = (id) => ts.isIdentifier(id) && id.text === name;
      for (const declaration of statement.declarationList.declarations) {
        const pattern = declaration.name;
        if (declared(pattern)) return true;
        if (ts.isObjectBindingPattern(pattern) || ts.isArrayBindingPattern(pattern)) {
          const visit = (node) => {
            if (ts.isBindingElement(node) && declared(node.name)) return true;
            return ts.forEachChild(node, visit);
          };
          if (visit(pattern)) return true;
        }
      }
    }
  }
  return false;
}

/** Removes one element of a named imports list together with its separating comma. */
function removeImportElement(set, namedImports, element, sf) {
  const index = namedImports.elements.indexOf(element);
  const next = namedImports.elements[index + 1];
  if (next !== undefined) {
    set.replace(element.getStart(sf), next.getStart(sf), '');
    return;
  }
  const previous = namedImports.elements[index - 1];
  if (previous === undefined) set.replace(element.getStart(sf), element.getEnd(), '');
  else set.replace(previous.getEnd(), element.getEnd(), '');
}

function transactionAdvice(entry) {
  if (!entry.inline)
    return 'pass an inline `async (tx) => { ... }` callback and `await` the transaction';
  if (entry.issues.includes('transaction-variable-used-as-value'))
    return 'call the transaction where it is declared and `await` it';
  if (entry.issues.includes('mixed-modes')) return 'split into one transaction per mode';
  return 'rewrite as `await db.transaction(async (tx) => { ... })`';
}

export function newStats() {
  return {
    files: 0,
    filesBySlice: {},
    propagationOnlyFiles: 0,
    propagationOnlyFilesBySlice: {},
    awaits: 0,
    awaitsBySlice: {},
    asyncFns: 0,
    asyncFnsBySlice: {},
    transactions: 0,
    transactionsBySlice: {},
    typeRefs: 0,
    imports: 0,
    linkedSignatures: 0,
    widens: 0,
  };
}

/** Adds the counts of one round into running totals. */
export function addStats(total, stats) {
  for (const key of Object.keys(stats)) {
    const value = stats[key];
    if (typeof value === 'number') total[key] = (total[key] ?? 0) + value;
    else {
      total[key] ??= {};
      for (const [slice, count] of Object.entries(value))
        total[key][slice] = (total[key][slice] ?? 0) + count;
    }
  }
  return total;
}

/**
 * Computes the edits of one round.
 *
 * @returns `{ perFile, manual, stats }`: per file an `EditSet` with change
 * counts, manual items found on the way, and totals by slice.
 */
export function planEdits(analyzer, state) {
  const checker = analyzer.checker;
  const perFile = new Map();
  const manual = [];
  const stats = newStats();
  const bump = (map, key) => {
    map[key] = (map[key] ?? 0) + 1;
  };
  const setFor = (file) => {
    let set = perFile.get(file);
    if (set === undefined) {
      const info = analyzer.fileOf(file);
      set = { info, editSet: new EditSet(info.sf.text, info.rel), counts: {} };
      perFile.set(file, set);
    }
    return set;
  };
  const count = (set, key) => {
    set.counts[key] = (set.counts[key] ?? 0) + 1;
  };
  const note = (reason, file, node, detail, advice) => {
    const info = analyzer.fileOf(file);
    manual.push({
      reason,
      file: info.rel,
      slice: info.slice,
      line: node === null ? 0 : analyzer.lineOf(info.sf, node),
      detail,
      advice,
    });
  };
  const contractFile = `${analyzer.scope.root}/${CONTRACT_MODULE.replace(/\.js$/, '.ts')}`;

  // 1. Type references and imports (target files only).
  for (const info of analyzer.files.values()) {
    if (!info.target || info.sf === undefined) continue;
    const set = setFor(info.file);
    const sf = info.sf;
    // A local binding called `Database` forces the contract type under an alias.
    const alias = hasTopLevelBinding(sf, 'Database') ? 'CoreDatabase' : 'Database';
    let needsImport = info.typeRefs.length > 0;
    for (const reference of info.typeRefs) {
      set.editSet.replace(reference.getStart(sf), reference.getEnd(), alias);
      count(set, 'typeRefs');
      stats.typeRefs += 1;
    }
    for (const imp of info.sqliteImports) {
      const clause = imp.clause;
      const named = clause?.namedBindings;
      if (named === undefined || !ts.isNamedImports(named)) continue;
      const databaseElements = named.elements.filter(
        (element) => element.name.text === 'SqliteDatabase',
      );
      if (databaseElements.length === 0) continue;
      const others = named.elements.filter((element) => element.name.text !== 'SqliteDatabase');
      if (others.length === 0 && clause.name === undefined) {
        // The import only brought `SqliteDatabase`: retarget it in place.
        const specifier = imp.node.moduleSpecifier;
        const specifierText = `'${relativeSpecifier(info.file, contractFile)}'`;
        set.editSet.replace(
          databaseElements[0].name.getStart(sf),
          databaseElements[0].name.getEnd(),
          alias,
        );
        set.editSet.replace(specifier.getStart(sf), specifier.getEnd(), specifierText);
        // The contract is types only: a value-only import must become `import type`.
        if (!clause.isTypeOnly && !databaseElements[0].isTypeOnly) {
          set.editSet.replace(clause.getStart(sf), databaseElements[0].getStart(sf), 'type { ');
        }
        if (alias !== 'Database') {
          set.editSet.insert(databaseElements[0].name.getStart(sf), 'Database as ');
        }
        needsImport = false;
      } else {
        for (const element of databaseElements)
          removeImportElement(set.editSet, named, element, sf);
      }
      count(set, 'imports');
      stats.imports += 1;
    }
    if (needsImport) {
      let lastImport = null;
      for (const statement of sf.statements)
        if (ts.isImportDeclaration(statement)) lastImport = statement;
      const imported = alias === 'Database' ? 'Database' : `Database as ${alias}`;
      const line = `import type { ${imported} } from '${relativeSpecifier(info.file, contractFile)}';`;
      if (lastImport === null) set.editSet.insert(0, `${line}\n`);
      else set.editSet.insert(lastImport.getEnd(), `\n${line}`);
      count(set, 'imports');
      stats.imports += 1;
    }
    for (const member of info.nonContract) {
      note(
        'non-contract-api',
        info.file,
        member.node,
        `${member.member} on a ${member.kind === 'statement' ? 'statement' : 'database'} handle`,
        'SQLite-only: keep it on the adapter / native handle, or guard differently',
      );
    }
    for (const named of info.namedParams) {
      note(
        'named-params',
        info.file,
        named.node,
        'object argument binds named parameters',
        'rewrite the SQL with `?` and pass positional arguments',
      );
    }
    for (const open of info.openCalls) {
      note(
        'open-database',
        info.file,
        open.node,
        open.kind,
        'obtain the handle from the `DatabaseProvider` instead',
      );
    }
  }

  // 2. Transactions (target files only).
  for (const info of analyzer.files.values()) {
    if (!info.target || info.sf === undefined) continue;
    const sf = info.sf;
    const rewritable = [];
    for (const entry of info.transactions) {
      if (entry.converted) continue;
      if (!analyzer.transactionIsRewritable(entry)) {
        note(
          'transaction-not-rewritten',
          info.file,
          entry.node,
          `${entry.form} transaction${entry.issues.length > 0 ? ` (${entry.issues.join(', ')})` : ''}`,
          transactionAdvice(entry),
        );
        continue;
      }
      const set = setFor(info.file);
      const callback = entry.callback;
      entry.range = [callback.getStart(sf), callback.getEnd()];
      // `tx`, then `tx2`, `tx3`, ... so a nested callback never shadows the
      // handle of a transaction it is nested in.
      const base = txParameterName(analyzer, callback);
      let txName = base;
      const enclosing = rewritable.filter(
        (outer) => outer.range[0] <= entry.range[0] && outer.range[1] >= entry.range[1],
      );
      for (let suffix = 2; enclosing.some((outer) => outer.txName === txName); suffix += 1) {
        txName = `${base}${suffix}`;
      }
      entry.txName = txName;
      rewritable.push(entry);
      // Methods called inside the callback keep using their own handle: the
      // contract binds only `tx` to the transaction, so `tx` must be passed by hand.
      const group = state.txCallbackCalls.find((candidate) => candidate.entry === entry);
      for (const call of group?.calls ?? []) {
        if (!call.dbReaching) continue;
        note(
          'tx-plumbing',
          info.file,
          call.call,
          `${call.text} runs database work on its own handle, outside this transaction`,
          call.affinity === 'own'
            ? 'give the method an optional handle parameter and pass `tx`'
            : 'hand `tx` across to the other service, or move the call out of the transaction',
        );
      }
      const callbackStart = callback.getStart(sf);
      const callbackEnd = callback.getEnd();
      const openParen = callback
        .getChildren(sf)
        .find((child) => child.kind === ts.SyntaxKind.OpenParenToken);
      if (openParen !== undefined) set.editSet.insert(openParen.getEnd(), txName);
      const modeOption = entry.mode === 'immediate' ? ", { mode: 'immediate' }" : '';
      if (entry.form === 'iife') {
        const link = entry.invoked.expression;
        if (ts.isPropertyAccessExpression(link) && link.expression === entry.node) {
          // `db.transaction(cb).immediate()` -> `db.transaction(cb, { mode })`.
          set.editSet.region(
            entry.node.getEnd() - 1,
            entry.invoked.getEnd(),
            () => `${modeOption})`,
          );
        } else {
          // Plain IIFE: the trailing `()` goes, the promise is awaited instead.
          set.editSet.region(entry.node.getEnd(), entry.invoked.getEnd(), () => '');
          if (modeOption !== '') set.editSet.insert(entry.node.getEnd() - 1, modeOption);
        }
        count(set, 'transactions');
      } else {
        const plan = inlinePlan(entry, sf);
        if (plan !== null) {
          const callStart = entry.node.getStart(sf);
          const awaited = state.awaits.has(plan.reference);
          const callLineStart = sf.text.lastIndexOf('\n', plan.callStart - 1) + 1;
          // The callback moves to the call's indentation (into a `try`: one level deeper).
          const shift = sf.text.slice(callLineStart, plan.callStart).length - plan.indent.length;
          set.editSet.region(plan.start, plan.end, (ctx) => {
            // A comment between the declaration and its call is kept.
            const raw = sf.text.slice(plan.declarationEnd, plan.callStart);
            // Into a `try` the region starts at the declaration's line start, so
            // the line keeps the declaration's indentation.
            const between = !/\S/.test(raw)
              ? ''
              : plan.viaTry
                ? `${plan.indent}${raw.trimStart()}`
                : `${raw.trimEnd()}\n${plan.indent}`;
            // Raw text up to the call: the call's own `await` is added below, not here.
            const prefix = sf.text.slice(plan.callStart, plan.reference.getStart(sf));
            const callback = indentBlock(ctx.render(callbackStart, callbackEnd), shift);
            return `${between}${prefix}${awaited ? 'await ' : ''}${sf.text.slice(callStart, callbackStart)}${callback}${modeOption})${sf.text.slice(plan.reference.getEnd(), plan.end)}`;
          });
          count(set, 'transactions');
          count(set, 'transactionsInlined');
        } else {
          // Thunk: `const run = (): Promise<T> => db.transaction(async (tx) => { ... }, { mode });`
          const annotation =
            callback.type !== undefined &&
            !isPromiseType(checker, checker.getTypeFromTypeNode(callback.type))
              ? `(): Promise<${callback.type.getText(sf)}> => `
              : '() => ';
          set.editSet.insert(entry.node.getStart(sf), annotation);
          if (modeOption !== '') set.editSet.insert(entry.node.getEnd() - 1, modeOption);
          for (const reference of entry.refs) {
            const callee = reference.call.expression;
            if (
              reference.ok &&
              ts.isPropertyAccessExpression(callee) &&
              callee.name.text === 'immediate'
            ) {
              set.editSet.replace(callee.expression.getEnd(), callee.name.getEnd(), '');
            }
          }
          count(set, 'transactions');
          count(set, 'transactionThunks');
        }
      }
      stats.transactions += 1;
      bump(stats.transactionsBySlice, info.slice);
    }
    // DB receivers inside a rewritten callback go through that callback's `tx` (innermost wins).
    const ownerOf = (node) => {
      let owner = null;
      for (const entry of rewritable) {
        if (node.getStart(sf) >= entry.range[0] && node.getEnd() <= entry.range[1]) {
          if (owner === null || entry.range[0] >= owner.range[0]) owner = entry;
        }
      }
      return owner;
    };
    const routeThroughTx = (node) => {
      const entry = ownerOf(node);
      if (entry === null) return;
      const receiver = node.expression.expression;
      if (sameHandle(analyzer, entry.receiver, receiver)) {
        if (!setFor(info.file).editSet.touches(receiver.getStart(sf), receiver.getEnd())) {
          setFor(info.file).editSet.replace(receiver.getStart(sf), receiver.getEnd(), entry.txName);
          count(setFor(info.file), 'txReceivers');
        }
      } else if (analyzer.dbKind(analyzer.typeAt(receiver)) !== null) {
        note(
          'tx-other-handle',
          info.file,
          node,
          `${receiver.getText(sf)} used inside a transaction opened on ${entry.receiver.getText(sf)}`,
          'route the statement through `tx`',
        );
      }
    };
    for (const call of info.dbCalls) {
      if (HANDLE_MEMBERS.includes(call.kind)) {
        if (ownerOf(call.node) !== null) routeThroughTx(call.node);
      } else if (call.kind.startsWith('stmt-') && !call.chained) {
        const entry = ownerOf(call.node);
        const declaration = variableDeclarationOf(analyzer, call.receiver);
        if (entry !== null && declaration !== null && declaration.getStart(sf) < entry.range[0]) {
          note(
            'statement-prepared-outside-transaction',
            info.file,
            call.node,
            `${call.receiver.getText(sf)} was prepared before the transaction`,
            'prepare the statement inside the callback with `tx.prepare(...)`',
          );
        }
      }
    }
    for (const member of info.nonContract) {
      if (
        member.kind !== 'statement' &&
        ts.isPropertyAccessExpression(member.node) &&
        ownerOf(member.node) !== null
      ) {
        routeThroughTx(member.node);
      }
    }
  }

  // 3. `await` on every marked call.
  for (const call of state.awaits.keys()) {
    const file = normFile(call.getSourceFile().fileName);
    const info = analyzer.fileOf(file);
    if (!info.editable || info.sf === undefined) continue;
    const sf = info.sf;
    const set = setFor(file);
    // `await f() as T` is `(await f()) as T` and `await (f() as T)` awaits the
    // cast, so in plain positions the keyword goes before the whole wrapped
    // expression. Member access, indexing, `!` and a call bind tighter than
    // `await`: there the call itself is wrapped, `(await f()).changes`.
    const outer = transparentOuter(call);
    const memberPosition =
      (ts.isCallExpression(outer.parent) || ts.isNewExpression(outer.parent)) &&
      outer.parent.expression === outer;
    if (memberPosition || PAREN_PARENTS.has(outer.parent.kind)) {
      set.editSet.insert(call.getStart(sf), '(await ');
      set.editSet.insert(call.getEnd(), ')');
    } else {
      set.editSet.insert(outer.getStart(sf), 'await ');
    }
    count(set, 'awaits');
    stats.awaits += 1;
    bump(stats.awaitsBySlice, info.slice);
  }

  // 4. `async` + return type on every function that needs the keyword.
  for (const record of state.asyncFns.values()) {
    const { fn, info } = record;
    if (record.keyword || !info.editable || info.sf === undefined) continue;
    const sf = info.sf;
    const set = setFor(info.file);
    if (ts.isMethodDeclaration(fn) && fn.name !== undefined)
      set.editSet.insert(fn.name.getStart(sf), 'async ');
    else if (ts.isFunctionDeclaration(fn)) {
      const keyword = fn
        .getChildren(sf)
        .find((child) => child.kind === ts.SyntaxKind.FunctionKeyword);
      set.editSet.insert(keyword.getStart(sf), 'async ');
    } else {
      set.editSet.insert(fn.getStart(sf), 'async ');
    }
    if (record.changed) {
      if (fn.type !== undefined && fn.type.kind === ts.SyntaxKind.TypePredicateNode) {
        note(
          'type-predicate-return',
          info.file,
          fn,
          'a type predicate cannot be async',
          'restructure without a type predicate',
        );
      } else {
        wrapReturnType(checker, set.editSet, fn, sf);
      }
    }
    count(set, 'asyncFns');
    stats.asyncFns += 1;
    bump(stats.asyncFnsBySlice, info.slice);
  }
  for (const fn of state.forceAsync) {
    const info = analyzer.fileOf(normFile(fn.getSourceFile().fileName));
    note(
      'forced-async',
      info.file,
      fn,
      'function declared `Promise<T>` without `async` now awaits inside',
      'check that nothing relied on its synchronous prefix (waiter registration, guards, event ordering)',
    );
  }

  // 4b. Callback parameters widened to `T | Promise<T>` on helpers whose callback became async.
  for (const [callee, widen] of state.widens) {
    const info = analyzer.fileOf(normFile(callee.getSourceFile().fileName));
    if (!info.editable || info.sf === undefined) continue;
    const sf = info.sf;
    const node = widen.returnTypeNode;
    const text = node.getText(sf);
    setFor(info.file).editSet.replace(
      node.getStart(sf),
      node.getEnd(),
      ts.isUnionTypeNode(node) ? `(${text}) | Promise<${text}>` : `${text} | Promise<${text}>`,
    );
    count(setFor(info.file), 'widenedParameters');
    stats.widens += 1;
  }

  // 5. Signatures that describe a converted function (interfaces, abstract members, function types).
  for (const declaration of state.sigRewrites) {
    const info = analyzer.fileOf(normFile(declaration.getSourceFile().fileName));
    if (!info.editable || info.sf === undefined) continue;
    if (wrapReturnType(checker, setFor(info.file).editSet, declaration, info.sf)) {
      count(setFor(info.file), 'linkedSignatures');
      stats.linkedSignatures += 1;
    }
  }

  for (const [file, set] of perFile) {
    if (set.editSet.edits.length === 0) {
      perFile.delete(file);
      continue;
    }
    stats.files += 1;
    bump(stats.filesBySlice, set.info.slice);
    if (!set.info.inInventory && set.info.coreSrc) {
      stats.propagationOnlyFiles += 1;
      bump(stats.propagationOnlyFilesBySlice, set.info.slice);
    }
  }
  return { perFile, manual, stats };
}
