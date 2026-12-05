/**
 * Type- and AST-based analysis shared by `plan`, `apply` and `verify`.
 *
 * Everything is located through the type checker: a call is a DB call when
 * the receiver's type is the better-sqlite3 `Database` / core `Database` (or
 * one of their statements). When the receiver is `any` the name heuristics in
 * {@link HEURISTIC_DB_NAME} / {@link HEURISTIC_STMT_NAME} decide, and the
 * finding is flagged `heuristic`.
 *
 * {@link Analyzer.computeClosure} is the fixpoint behind `apply`: it starts
 * from the DB calls of the target files and pulls in every call site of a
 * function whose signature turned from sync to async. It runs per round on
 * the current text, so every edit is a text change (see `transform.mjs`).
 */
import ts from 'typescript';
import { SYNC_HOF_NAMES } from './constants.mjs';

/** Members of core `Database` that business code may use. */
export const CONTRACT_DB_MEMBERS = new Set([
  'prepare',
  'exec',
  'transaction',
  'close',
  'inTransaction',
  'dialect',
]);
/** Members of core `Statement`. */
export const STMT_MEMBERS = new Set(['get', 'all', 'run']);
const CHAIN_HOF_NAMES = new Set([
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
]);
const THEN_LIKE = new Set(['then', 'catch', 'finally']);
/** Positions in which a promise is already consumed (no `await` needed). */
const CONSUMED = new Set(['await', 'promise-all', 'then-arg', 'then-receiver', 'void']);
export { CONSUMED };
const PROMISE_COMBINATORS = new Set(['all', 'allSettled', 'race', 'any']);
const TRANSPARENT = new Set([
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.TypeAssertionExpression,
  ts.SyntaxKind.NonNullExpression,
  ts.SyntaxKind.SatisfiesExpression,
]);
const OPEN_FUNCTION_NAMES = new Set(['openDatabase', 'runMigrations', 'closeDatabase']);

export const HEURISTIC_DB_NAME = /(?:^|\.)(?:db|tx|mainDb|runsDb|#db|[A-Za-z_$][\w$]*Db)$/;
export const HEURISTIC_STMT_NAME =
  /^(?:stmt|statement|st|query|insert|update|upsert|select|del\w*|[a-z]\w*Stmt)$/;

export function normFile(fileName) {
  return ts.normalizePath(fileName);
}

/** `ConversationsService` -> `conversations`: the deps property a service class is usually declared under. */
export function serviceStem(name) {
  const stripped = name.replace(
    /(?:Service|Store|Registry|Manager|Adapter|Repository|Repo|Provider)$/,
    '',
  );
  return stripped.charAt(0).toLowerCase() + stripped.slice(1);
}

/** Function-likes that own a body (constructors and accessors included). */
export function isBodyFunction(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessor(node) ||
    ts.isSetAccessor(node)
  );
}

/** Declarations that only annotate a function (no body to make async). */
export function isSignatureOnly(node) {
  return (
    ts.isMethodSignature(node) ||
    (ts.isMethodDeclaration(node) && node.body === undefined) ||
    (ts.isFunctionDeclaration(node) && node.body === undefined) ||
    (ts.isPropertySignature(node) && node.type !== undefined && ts.isFunctionTypeNode(node.type)) ||
    ts.isFunctionTypeNode(node)
  );
}

/** Declarations indexed as signatures (interface members, abstract methods, function-typed properties). */
export function isSignatureDeclaration(node) {
  return (
    ts.isMethodSignature(node) ||
    ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.body === undefined) ||
    (ts.isPropertySignature(node) && node.type !== undefined && ts.isFunctionTypeNode(node.type))
  );
}

/** Strips the wrappers around an expression: `(x)!` / `x as T` -> `x`. */
export function unwrapTransparent(node) {
  let current = node;
  while (TRANSPARENT.has(current.kind) && current.expression !== undefined) {
    current = current.expression;
  }
  return current;
}

/** Climbs the transparent wrappers that wrap `node`. */
export function transparentOuter(node) {
  let current = node;
  while (
    current.parent !== undefined &&
    TRANSPARENT.has(current.parent.kind) &&
    current.parent.expression === current
  ) {
    current = current.parent;
  }
  return current;
}

export function hasAsyncModifier(node) {
  return (
    node.modifiers !== undefined &&
    node.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
  );
}

export function isPromiseType(checker, type) {
  if (type === undefined || type === null) return false;
  if (type.flags & ts.TypeFlags.UnionOrIntersection) {
    return type.types.some((member) => isPromiseType(checker, member));
  }
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return false;
  const name = type.symbol?.escapedName;
  return name === 'Promise' || name === 'PromiseLike';
}

/** Whether a callback may return a Promise where `type` is declared (`void` / `any` / `unknown`). */
export function isIgnoredReturn(type) {
  if (type === undefined) return true;
  if (type.flags & ts.TypeFlags.UnionOrIntersection)
    return type.types.some((t) => isIgnoredReturn(t));
  return (
    (type.flags &
      (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.VoidLike)) !==
    0
  );
}

/** Whether a function-like already returns a Promise by declaration (async keyword or annotation). */
export function isAsyncDeclared(checker, node) {
  return (
    hasAsyncModifier(node) ||
    (node.type !== undefined && isPromiseType(checker, checker.getTypeFromTypeNode(node.type)))
  );
}

/** A readable name for a function-like. */
export function fnName(fn) {
  if (fn === null || fn === undefined) return '<module>';
  if (ts.isConstructorDeclaration(fn)) return 'constructor';
  const named = nameNodeOf(fn);
  if (named !== null) return named.getText();
  const parent = fn.parent;
  if (parent === undefined) return '<anon>';
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
    return `<callback of ${calleeShortText(parent)}>`;
  }
  if (
    ts.isPropertyAccessExpression(parent) &&
    parent.parent !== undefined &&
    ts.isCallExpression(parent.parent)
  ) {
    return `<callback of ${calleeShortText(parent.parent)}>`;
  }
  if (ts.isReturnStatement(parent)) return '<returned function>';
  return '<anon>';
}

export function calleeShortText(call) {
  const text = call.expression.getText();
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

/** The name node of a function-like / signature declaration, when it has one. */
export function nameNodeOf(node) {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isMethodSignature(node)
  ) {
    return node.name ?? null;
  }
  if (ts.isFunctionTypeNode(node)) {
    const parent = node.parent;
    if (
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent)
    ) {
      return parent.name;
    }
    return null;
  }
  if (ts.isGetAccessor(node) || ts.isSetAccessor(node)) return node.name;
  if (ts.isPropertySignature(node)) return node.name;
  const parent = node.parent;
  if (parent === undefined) return null;
  if (
    ts.isVariableDeclaration(parent) ||
    ts.isPropertyAssignment(parent) ||
    ts.isPropertyDeclaration(parent)
  ) {
    return unwrapTransparent(parent.initializer ?? parent) === node ? parent.name : null;
  }
  if (ts.isParameter(parent)) return parent.name;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return ts.isIdentifier(parent.left) || ts.isPropertyAccessExpression(parent.left)
      ? parent.left
      : null;
  }
  return null;
}

/** `function` / `method` / `arrow` / `get` / `signature` (a declaration without body). */
export function declarationKind(node) {
  if (isSignatureOnly(node)) return 'signature';
  if (ts.isMethodDeclaration(node)) return 'method';
  if (ts.isGetAccessor(node) || ts.isSetAccessor(node)) return 'get';
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return 'arrow';
  return 'function';
}

/** `exported` / `public` (method of an exported class) / `internal`. */
export function visibility(node) {
  const isExported = (declaration) =>
    (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export) !== 0;
  if (ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node)) {
    const isPrivate =
      ts.isPrivateIdentifier(node.name) ||
      node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword);
    if (isPrivate) return 'internal';
    const cls = node.parent;
    const exportedClass =
      (ts.isClassDeclaration(cls) || ts.isClassExpression(cls)) && isExported(cls);
    return exportedClass ? 'public' : 'internal';
  }
  if (ts.isFunctionDeclaration(node)) return isExported(node) ? 'exported' : 'internal';
  for (let current = node.parent; current !== undefined; current = current.parent) {
    if (ts.isVariableStatement(current)) return isExported(current) ? 'exported' : 'internal';
    if (ts.isSourceFile(current) || isBodyFunction(current)) break;
  }
  return 'internal';
}

/** Suggestion attached to a sync island, by category. */
export const ISLAND_ADVICE = {
  constructor: 'move the read to `static async create()` / a factory, or to the first async method',
  getter: 'turn the getter into an async method, or precompute the value when the class is built',
  setter: 'turn the setter into an async method and await it at the call sites',
  generator:
    'make it `async function*` and consume with `for await`, or read the rows first and loop over them',
  'promise-executor': 'await in the enclosing async function instead of a `new Promise` executor',
  'sync-hof':
    'replace with `for...of` + `await` (writes), or `await Promise.all(items.map(async ...))` (read-only)',
  'sync-value-callback':
    'widen the callee: `fn: () => T | Promise<T>` returning `Promise<T>` (or pass `tx` and inline the transaction)',
  'sync-transaction-callback':
    'the enclosing transaction is still a synchronous better-sqlite3 one: convert that file in the same change, or pass `tx` explicitly',
  'promise-union-return':
    'a `Promise<T> | T` return type cannot take `async`: settle on one shape first',
  'parameter-default': 'move the read into the function body',
  'class-field-initializer':
    'move the read to an `init()` method or a `static async create()` factory',
  'module-top-level': 'move the read into an async init function',
  'static-block': 'move the read into an async method',
};

export class Analyzer {
  constructor(program, checker, scope) {
    this.program = program;
    this.checker = checker;
    this.scope = scope;
    this.files = new Map();
    this.sqliteDbSymbols = new Set();
    this.coreDbSymbols = new Set();
    this.stmtSymbols = new Set();
    this.dbCallNodes = new Set();
    this.callIndex = new Map();
    this.signatureIndex = undefined;
    this.derivedIndex = undefined;
    this.containers = undefined;
    this.associations = undefined;
    this.nameIndexes = new Map();
    this.built = false;
    this.worklist = [];
  }

  fileOf(file) {
    let info = this.files.get(file);
    if (info === undefined) {
      info = {
        file,
        sf: undefined,
        rel: this.scope.rel(file),
        slice: this.scope.sliceOf(file),
        inInventory: this.scope.inInventory(file),
        exempt: this.scope.isExempt(file),
        target: this.scope.isTarget(file),
        coreSrc: this.scope.isCoreSrc(file),
        test: this.scope.isTest(file),
        // Editable: a file the codemod may rewrite (never an exempt one).
        editable: this.scope.canEdit(file),
        dbCalls: [],
        prepares: 0,
        transactions: [],
        nonContract: [],
        namedParams: [],
        typeRefs: [],
        sqliteImports: [],
        openCalls: [],
      };
      this.files.set(file, info);
    }
    return info;
  }

  /** Source files the codemod looks at: core source, tests, propagation roots, exempt files. */
  scopeSources() {
    return this.program
      .getSourceFiles()
      .filter((sf) => !sf.isDeclarationFile)
      .map((sf) => ({ sf, file: normFile(sf.fileName) }))
      .filter(({ file }) => this.scope.isWatched(file));
  }

  lineOf(sf, node) {
    return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  }

  /**
   * Stable identity of a location across text edits (lines move, declarations
   * do not): the nearest enclosing named function-like. Needs no types.
   */
  anchorOf(node) {
    if (node === undefined || node === null) return '';
    for (let current = node; current !== undefined; current = current.parent) {
      if (
        isBodyFunction(current) &&
        (nameNodeOf(current) !== null || ts.isConstructorDeclaration(current))
      ) {
        return this.keyOf(current);
      }
    }
    return '<module>';
  }

  /** `packages/core/src/domain/x.ts:123` style location of a node. */
  location(node) {
    const sf = node.getSourceFile();
    return `${this.scope.rel(normFile(sf.fileName))}:${this.lineOf(sf, node)}`;
  }

  /**
   * Stable key of a function-like or signature declaration: file, name and
   * the ordinal among the same-named declarations of that file. It survives
   * text edits (the codemod adds no declarations), so later rounds can tell
   * which declarations already turned async.
   */
  keyOf(node) {
    const sf = node.getSourceFile();
    const file = normFile(sf.fileName);
    const named = nameNodeOf(node);
    const constructor = named === null && ts.isConstructorDeclaration(node);
    if (named === null && !constructor)
      return `${this.scope.rel(file)}#${ts.SyntaxKind[node.kind]}@${node.getStart(sf)}`;
    const text = named === null ? 'constructor' : named.getText(sf);
    let index = this.nameIndexes.get(file);
    if (index === undefined) {
      index = new Map();
      const add = (candidate) => {
        const name = nameNodeOf(candidate);
        if (name === null) return;
        const key = name.getText(sf);
        const list = index.get(key) ?? [];
        list.push(candidate);
        index.set(key, list);
      };
      const visit = (node2) => {
        if (isBodyFunction(node2) || isSignatureOnly(node2)) add(node2);
        ts.forEachChild(node2, visit);
      };
      ts.forEachChild(sf, visit);
      this.nameIndexes.set(file, index);
    }
    const ordinal = (index.get(text) ?? []).indexOf(node);
    return `${this.scope.rel(file)}#${text}#${ordinal}`;
  }

  // ----- types -------------------------------------------------------------------

  /** `'sqlite' | 'core' | 'structural' | 'any' | null`. */
  dbKind(type) {
    if (type === undefined || type === null) return null;
    if (type.flags & ts.TypeFlags.Any) return 'any';
    if (type.flags & ts.TypeFlags.UnionOrIntersection) {
      let kind = null;
      for (const member of type.types) {
        const found = this.dbKind(member);
        if (found !== null && found !== 'any') kind = found;
        else if (found === 'any' && kind === null) kind = 'any';
      }
      return kind;
    }
    const symbol = type.symbol;
    if (symbol !== undefined) {
      if (this.sqliteDbSymbols.has(symbol)) return 'sqlite';
      if (this.coreDbSymbols.has(symbol)) return 'core';
    }
    return this.looksLikeDb(type) ? 'structural' : null;
  }

  looksLikeDb(type) {
    if (type.getProperty === undefined) return false;
    const prepare = type.getProperty('prepare');
    if (prepare === undefined) return false;
    const prepared = this.checker.getTypeOfSymbol(prepare);
    const returnsStatement = prepared
      .getCallSignatures()
      .some((signature) => this.looksLikeStmt(this.checker.getReturnTypeOfSignature(signature)));
    return (
      returnsStatement &&
      type.getProperty('transaction') !== undefined &&
      type.getProperty('exec') !== undefined
    );
  }

  looksLikeStmt(type) {
    if (type.flags & ts.TypeFlags.Any) return true;
    if (type.flags & ts.TypeFlags.UnionOrIntersection)
      return type.types.some((t) => this.looksLikeStmt(t));
    if (type.symbol?.escapedName === 'Array' || type.symbol?.escapedName === 'ReadonlyArray')
      return false;
    if (type.getProperty === undefined) return false;
    return ['get', 'all', 'run'].every((member) => {
      const property = type.getProperty(member);
      return (
        property !== undefined &&
        this.checker.getTypeOfSymbol(property).getCallSignatures().length > 0
      );
    });
  }

  /** `'named' | 'structural' | 'any' | null`. */
  stmtKind(type) {
    if (type === undefined || type === null) return null;
    if (type.flags & ts.TypeFlags.Any) return 'any';
    if (type.flags & ts.TypeFlags.UnionOrIntersection) {
      for (const member of type.types) {
        const found = this.stmtKind(member);
        if (found !== null) return found;
      }
      return null;
    }
    if (type.symbol !== undefined && this.stmtSymbols.has(type.symbol)) return 'named';
    return this.looksLikeStmt(type) ? 'structural' : null;
  }

  typeAt(node) {
    return this.checker.getTypeAtLocation(node);
  }

  // ----- build -------------------------------------------------------------------

  build() {
    if (this.built) return;
    this.built = true;
    const sources = this.scopeSources();
    this.sources = sources;
    for (const { sf, file } of sources) this.fileOf(file).sf = sf;
    this.collectDbSymbols();
    for (const { sf, file } of sources) this.scanFile(sf, this.fileOf(file));
  }

  /** DB and statement type symbols, taken from the contract and the `SqliteDatabase` alias. */
  collectDbSymbols() {
    for (const { sf } of this.sources) {
      const visit = (node) => {
        if (ts.isTypeAliasDeclaration(node) && node.name.text === 'SqliteDatabase') {
          const symbol = this.checker.getSymbolAtLocation(node.name);
          if (symbol !== undefined) {
            const declared = this.checker.getDeclaredTypeOfSymbol(symbol);
            if (declared.symbol !== undefined) this.sqliteDbSymbols.add(declared.symbol);
          }
        }
        if (
          ts.isInterfaceDeclaration(node) &&
          (node.name.text === 'Database' || node.name.text === 'Statement') &&
          /\/data\/types\.ts$/.test(sf.fileName)
        ) {
          const symbol = this.checker.getSymbolAtLocation(node.name);
          if (symbol === undefined) return;
          if (node.name.text === 'Database') this.coreDbSymbols.add(symbol);
          else this.stmtSymbols.add(symbol);
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  }

  scanFile(sf, info) {
    const visit = (node) => {
      if (ts.isCallExpression(node)) this.visitCall(node, sf, info);
      else if (ts.isNewExpression(node)) this.visitNew(node, sf, info);
      else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        this.visitAccess(node, sf, info);
      } else if (ts.isTypeReferenceNode(node) && node.typeName.getText(sf) === 'SqliteDatabase') {
        info.typeRefs.push(node);
      } else if (ts.isImportDeclaration(node)) {
        this.visitImport(node, info);
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
  }

  memberName(access) {
    if (ts.isPropertyAccessExpression(access)) return access.name.text;
    if (
      access.argumentExpression !== undefined &&
      ts.isStringLiteralLike(access.argumentExpression)
    ) {
      return access.argumentExpression.text;
    }
    return null;
  }

  visitImport(node, info) {
    const specifier = node.moduleSpecifier;
    if (!ts.isStringLiteralLike(specifier)) return;
    if (
      !/\/infra\/db\.js$/.test(specifier.text) &&
      specifier.text !== 'better-sqlite3-multiple-ciphers'
    ) {
      return;
    }
    const clause = node.importClause;
    if (clause === undefined) return;
    info.sqliteImports.push({ node, clause, specifiers: clause.namedBindings ?? null });
  }

  visitNew(node, sf, info) {
    const target = unwrapTransparent(node.expression);
    if (ts.isIdentifier(target) && target.text === 'Database') {
      info.openCalls.push({ kind: 'new Database()', node, line: this.lineOf(sf, node) });
    }
  }

  /** A read of a DB / statement member outside the contract (`pragma`, `open`, `readonly`, ...). */
  visitAccess(node, sf, info) {
    const name = this.memberName(node);
    if (name === null) return;
    if (ts.isCallExpression(node.parent) && node.parent.expression === node) return; // a call: see visitCall
    if (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) return; // chain member
    const receiverType = this.typeAt(node.expression);
    const db = this.dbKind(receiverType);
    if (db !== null && db !== 'any' && !CONTRACT_DB_MEMBERS.has(name)) {
      info.nonContract.push({ member: name, node, line: this.lineOf(sf, node), kind: 'db' });
    }
  }

  /**
   * Classifies a call. Records DB calls, transactions, non-contract members,
   * named parameters and open-database calls on the file info.
   */
  visitCall(call, sf, info) {
    this.indexCall(call);
    const callee = call.expression;
    if (ts.isIdentifier(callee) && OPEN_FUNCTION_NAMES.has(callee.text)) {
      info.openCalls.push({ kind: `${callee.text}()`, node: call, line: this.lineOf(sf, call) });
    }
    if (!ts.isPropertyAccessExpression(callee)) return;
    const name = callee.name.text;
    const receiver = callee.expression;
    const receiverType = this.typeAt(receiver);
    const db = this.dbKind(receiverType);
    if (db === 'any') {
      // Untyped receiver: the name heuristic decides, also for a statement
      // chained on an untyped `x.prepare(...)`.
      if (!HEURISTIC_DB_NAME.test(receiver.getText(sf))) {
        const inner = unwrapTransparent(receiver);
        if (
          ts.isCallExpression(inner) &&
          this.isHeuristicPrepare(inner) &&
          STMT_MEMBERS.has(name)
        ) {
          this.recordStatementCall(call, sf, info, 'heuristic');
        }
        return;
      }
    } else if (db === null) {
      // Not a DB handle: maybe a statement bound to a variable.
      const stmt = this.stmtKind(receiverType);
      if (stmt === null) return;
      if (stmt === 'any' && !HEURISTIC_STMT_NAME.test(receiver.getText(sf))) return;
      if (!STMT_MEMBERS.has(name)) {
        if (!info.exempt) {
          info.nonContract.push({
            member: name,
            node: call,
            line: this.lineOf(sf, call),
            kind: 'statement',
          });
        }
        return;
      }
      this.recordStatementCall(call, sf, info, stmt === 'any' ? 'heuristic' : stmt);
      return;
    }
    const heuristic = db === 'any';
    if (name === 'prepare') {
      info.prepares += 1;
      if (!info.exempt) {
        const result = this.typeAt(call);
        if (result?.symbol !== undefined) this.stmtSymbols.add(result.symbol);
        info.dbCalls.push({
          kind: 'prepare',
          node: call,
          line: this.lineOf(sf, call),
          receiver,
          db,
          heuristic,
        });
      }
      return;
    }
    if (name === 'exec' || name === 'close') {
      if (!info.exempt) this.recordDbCall(call, sf, info, name, receiver, db, heuristic);
      return;
    }
    if (name === 'transaction') {
      this.recordTransaction(call, sf, info, receiver, db, heuristic);
      return;
    }
    if (CONTRACT_DB_MEMBERS.has(name)) return; // `inTransaction` / `dialect` are properties, not calls
    if (info.exempt) return;
    info.nonContract.push({
      member: name,
      node: call,
      line: this.lineOf(sf, call),
      kind: 'db-call',
    });
  }

  recordDbCall(call, sf, info, kind, receiver, db, heuristic) {
    const record = { kind, node: call, line: this.lineOf(sf, call), receiver, db, heuristic };
    info.dbCalls.push(record);
    this.dbCallNodes.add(call);
  }

  recordStatementCall(call, sf, info, via) {
    const callee = call.expression;
    const receiver = callee.expression;
    const chained =
      this.dbCallNodes.has(unwrapTransparent(receiver)) || this.isPrepareCall(receiver);
    const record = {
      kind: `stmt-${callee.name.text}`,
      node: call,
      line: this.lineOf(sf, call),
      receiver,
      via,
      chained,
    };
    const first = call.arguments[0];
    if (first !== undefined && ts.isObjectLiteralExpression(first)) {
      info.namedParams.push({ node: first, line: this.lineOf(sf, first) });
      record.namedParams = true;
    }
    info.dbCalls.push(record);
    this.dbCallNodes.add(call);
  }

  /** Whether `node` is `X.prepare(...)` on a DB receiver (typed, or untyped with a DB-like name). */
  isPrepareCall(node) {
    node = unwrapTransparent(node);
    if (!ts.isCallExpression(node)) return false;
    const callee = node.expression;
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'prepare') return false;
    const kind = this.dbKind(this.typeAt(callee.expression));
    return kind === 'any' ? HEURISTIC_DB_NAME.test(callee.expression.getText()) : kind !== null;
  }

  isHeuristicPrepare(node) {
    return (
      this.dbKind(this.typeAt(node.expression.expression)) === 'any' && this.isPrepareCall(node)
    );
  }

  recordTransaction(call, sf, info, receiver, db, heuristic) {
    const callback = call.arguments[0] ?? null;
    const entry = {
      kind: 'transaction',
      node: call,
      line: this.lineOf(sf, call),
      receiver,
      db,
      heuristic,
      callback,
      inline:
        callback !== null && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)),
      form: 'other',
      mode: 'deferred',
      invoked: null,
      varDecl: null,
      resultDecl: null,
      converted: false,
      refs: [],
      issues: [],
    };
    this.describeConsumption(call, entry, sf);
    if (!info.exempt) {
      info.transactions.push(entry);
      info.dbCalls.push(entry);
    }
  }

  /** How the transaction function produced by `call` is used. */
  describeConsumption(call, entry, sf) {
    const callback = entry.callback;
    if (callback === null) entry.issues.push('transaction-without-callback');
    // Already converted by an earlier round: `await db.transaction(async (tx) => { ... }, { mode })`.
    if (
      entry.inline &&
      hasAsyncModifier(callback) &&
      callback.parameters.length === 1 &&
      isPromiseType(this.checker, this.typeAt(call))
    ) {
      entry.form = 'converted';
      entry.invoked = call;
      entry.converted = true;
      const options = call.arguments[1];
      if (
        options !== undefined &&
        ts.isObjectLiteralExpression(options) &&
        /immediate/.test(options.getText(sf))
      ) {
        entry.mode = 'immediate';
      }
      return;
    }
    // `db.transaction(cb)()` or `db.transaction(cb).immediate()`.
    const first = call.parent;
    const chainMode = (callExpression) => {
      const link = callExpression.parent;
      if (
        ts.isPropertyAccessExpression(link) &&
        link.expression === callExpression &&
        ts.isCallExpression(link.parent) &&
        link.parent.expression === link &&
        link.parent.arguments.length === 0
      ) {
        if (link.name.text === 'immediate') {
          entry.mode = 'immediate';
          return link.parent;
        }
        entry.issues.push(`unsupported-mode-${link.name.text}`);
      }
      return callExpression;
    };
    if (
      ts.isPropertyAccessExpression(first) &&
      first.expression === call &&
      ts.isCallExpression(first.parent) &&
      first.parent.expression === first &&
      first.parent.arguments.length === 0
    ) {
      // Chained: `const x = db.transaction(cb).immediate();`
      if (first.name.text === 'immediate') entry.mode = 'immediate';
      else entry.issues.push(`unsupported-mode-${first.name.text}`);
      entry.invoked = first.parent;
    } else if (
      ts.isCallExpression(first) &&
      unwrapTransparent(first.expression) === call &&
      first.arguments.length === 0
    ) {
      entry.invoked = chainMode(first);
    }
    if (entry.invoked !== null) {
      entry.form = 'iife';
      const holder = entry.invoked.parent;
      entry.resultDecl =
        ts.isVariableDeclaration(holder) &&
        unwrapTransparent(holder.initializer ?? holder) === entry.invoked
          ? holder
          : null;
      return;
    }
    // `const run = db.transaction(cb); ... run();`
    const parent = call.parent;
    if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer !== undefined &&
      unwrapTransparent(parent.initializer) === call
    ) {
      if (!(parent.parent.flags & ts.NodeFlags.Const))
        entry.issues.push('transaction-variable-not-const');
      entry.form = 'assigned';
      entry.varDecl = parent;
      const symbol = this.checker.getSymbolAtLocation(parent.name);
      for (const reference of this.referencesOf(parent, symbol, sf)) entry.refs.push(reference);
      const modes = new Set(entry.refs.filter((ref) => ref.ok).map((ref) => ref.mode));
      if (modes.size > 1) entry.issues.push('mixed-modes');
      else if (modes.has('immediate')) entry.mode = 'immediate';
      if (entry.refs.length === 0) entry.issues.push('transaction-never-invoked');
      if (entry.refs.some((ref) => !ref.ok))
        entry.issues.push('transaction-variable-used-as-value');
      return;
    }
    entry.form = 'other';
    entry.issues.push('transaction-result-not-invoked');
  }

  /** Every use of the local `varDecl`, with how it invokes the transaction function. */
  referencesOf(varDecl, symbol, sf) {
    const refs = [];
    const name = varDecl.name.getText(sf);
    const visit = (node) => {
      if (ts.isIdentifier(node) && node.text === name && node !== varDecl.name) {
        if (symbol === undefined || this.checker.getSymbolAtLocation(node) === symbol) {
          refs.push(this.referenceUse(node, sf));
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
    return refs;
  }

  referenceUse(identifier, sf) {
    const parent = identifier.parent;
    const invoked = (call, mode) => ({
      ok: call.arguments.length === 0,
      call,
      mode,
      line: this.lineOf(sf, identifier),
      node: identifier,
    });
    if (ts.isCallExpression(parent) && unwrapTransparent(parent.expression) === identifier) {
      return invoked(parent, 'deferred');
    }
    if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === identifier &&
      ts.isCallExpression(parent.parent) &&
      parent.parent.expression === parent
    ) {
      const mode = parent.name.text;
      if (mode === 'immediate') return invoked(parent.parent, 'immediate');
      return {
        ok: false,
        call: parent.parent,
        mode,
        line: this.lineOf(sf, identifier),
        node: identifier,
      };
    }
    return {
      ok: false,
      call: null,
      mode: null,
      line: this.lineOf(sf, identifier),
      node: identifier,
    };
  }

  /** Calls that consume the transaction's result (the nodes that take `await`). */
  awaitTargets(entry) {
    if (entry.form === 'converted') return [entry.node];
    if (entry.form === 'iife' && entry.invoked !== null) return [entry.invoked];
    if (entry.form === 'assigned') return entry.refs.filter((ref) => ref.ok).map((ref) => ref.call);
    return [];
  }

  /** Whether the codemod rewrites this transaction into `await db.transaction(async (tx) => ...)`. */
  transactionIsRewritable(entry) {
    return (
      entry.inline &&
      entry.callback.parameters.length === 0 &&
      ['iife', 'assigned'].includes(entry.form) &&
      !entry.issues.some((issue) => issue.startsWith('unsupported-mode')) &&
      !entry.issues.includes('mixed-modes') &&
      !entry.issues.includes('transaction-variable-used-as-value')
    );
  }

  // ----- call index (for propagation) --------------------------------------------

  indexCall(call) {
    // Keyed by declaration node: a class method is reached under one symbol
    // from its declaration and under another from a call site.
    for (const { declaration, file } of this.calleeDeclarations(call)) {
      if (!this.scope.isWatched(file)) continue;
      let list = this.callIndex.get(declaration);
      if (list === undefined) {
        list = [];
        this.callIndex.set(declaration, list);
      }
      list.push(call);
    }
  }

  /**
   * Declarations the callee resolves to. Mapped types (`Pick`) hand back the
   * original member; unions hand back one symbol per constituent.
   */
  calleeSymbols(call) {
    const callee = unwrapTransparent(call.expression);
    let nameNode;
    if (ts.isIdentifier(callee)) nameNode = callee;
    else if (ts.isPropertyAccessExpression(callee)) nameNode = callee.name;
    else if (
      ts.isElementAccessExpression(callee) &&
      callee.argumentExpression !== undefined &&
      ts.isStringLiteralLike(callee.argumentExpression)
    ) {
      nameNode = callee.argumentExpression;
    } else return [];
    return this.symbolsAtName(nameNode);
  }

  symbolsAtName(nameNode) {
    let symbol = this.checker.getSymbolAtLocation(nameNode);
    if (symbol === undefined) return [];
    if (symbol.flags & ts.SymbolFlags.Alias) {
      try {
        symbol = this.checker.getAliasedSymbol(symbol);
      } catch {
        return [];
      }
    }
    if (symbol.declarations !== undefined && symbol.declarations.length > 0) return [symbol];
    // Synthetic symbol of a union property or a mapped type without declarations.
    const links = symbol.links;
    const out = [];
    if (links?.target !== undefined) out.push(links.target);
    if (out.length > 0) return out;
    const containing = links?.containingType;
    if (containing !== undefined && containing.types !== undefined) {
      for (const member of containing.types) {
        const property = member.getProperty?.(nameNode.text);
        if (property !== undefined) out.push(property);
      }
    }
    return out;
  }

  /** The declaration(s) behind a call's callee, each with its file info. */
  calleeDeclarations(call) {
    const out = [];
    for (const symbol of this.calleeSymbols(call)) {
      for (const declaration of symbol.declarations ?? []) {
        const file = normFile(declaration.getSourceFile().fileName);
        out.push({ declaration, file, info: this.fileOf(file) });
      }
    }
    return out;
  }

  // ----- structure ---------------------------------------------------------------

  /** Innermost function-like that directly contains `node` (null at module level). */
  enclosingFunction(node) {
    let current = node.parent;
    while (current !== undefined && !isBodyFunction(current)) current = current.parent;
    return current ?? null;
  }

  /**
   * Where a call's promise is consumed. `'return'` and `'arrow-body'` only
   * count when the enclosing function is (or becomes) async.
   */
  positionOf(call) {
    const top = transparentOuter(call);
    const parent = top.parent;
    if (parent === undefined) return 'other';
    if (parent.kind === ts.SyntaxKind.AwaitExpression) return 'await';
    if (ts.isReturnStatement(parent) && parent.expression === top) return 'return';
    if (ts.isArrowFunction(parent) && parent.body === top) return 'arrow-body';
    // `x().then(...)` / `(x as Promise<T>).then(...)`: the chain consumes the promise.
    const member = ts.isPropertyAccessExpression(parent)
      ? parent
      : ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)
        ? parent.expression
        : undefined;
    if (member !== undefined && member.expression === top && THEN_LIKE.has(member.name.text)) {
      return 'then-receiver';
    }
    if (ts.isArrayLiteralExpression(parent)) {
      const user = parent.parent;
      if (
        ts.isCallExpression(user) &&
        user.arguments.length > 0 &&
        user.arguments[0] === parent &&
        ts.isPropertyAccessExpression(user.expression) &&
        user.expression.expression.getText() === 'Promise' &&
        PROMISE_COMBINATORS.has(user.expression.name.text)
      ) {
        return 'promise-all';
      }
    }
    if (ts.isCallExpression(parent) && parent.arguments.includes(top)) {
      const callee = unwrapTransparent(parent.expression);
      if (ts.isPropertyAccessExpression(callee) && THEN_LIKE.has(callee.name.text))
        return 'then-arg';
    }
    if (parent.kind === ts.SyntaxKind.VoidExpression) {
      const operand = unwrapTransparent(parent.expression);
      if (
        ts.isCallExpression(operand) &&
        ts.isPropertyAccessExpression(operand.expression) &&
        operand.expression.name.text === 'catch' &&
        unwrapTransparent(operand.expression.expression) === top
      ) {
        return 'void';
      }
    }
    return 'other';
  }

  /** `{ call, index, new }` when `fn` is a call argument, else null. */
  callbackArgument(fn) {
    const top = transparentOuter(fn);
    const holder = top.parent;
    if (holder === undefined) return null;
    if (ts.isCallExpression(holder) || ts.isNewExpression(holder)) {
      const index = (holder.arguments ?? []).indexOf(top);
      return index >= 0 ? { call: holder, index, new: ts.isNewExpression(holder) } : null;
    }
    return null;
  }

  calleeName(call) {
    const callee = unwrapTransparent(call.expression);
    if (callee.kind === ts.SyntaxKind.Identifier) return callee.text;
    if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
    if (
      ts.isElementAccessExpression(callee) &&
      callee.argumentExpression !== undefined &&
      ts.isStringLiteralLike(callee.argumentExpression)
    ) {
      return callee.argumentExpression.text;
    }
    return '';
  }

  calleeText(call) {
    return call.expression.getText();
  }

  /** Whether the call is `new Promise(executor)`. */
  isPromiseExecutorCall(call) {
    return (
      ts.isNewExpression(call) &&
      ts.isIdentifier(unwrapTransparent(call.expression)) &&
      unwrapTransparent(call.expression).text === 'Promise'
    );
  }

  /** Whether the call is `X.transaction(...)` on a DB handle. */
  isDbTransactionCall(call) {
    if (!ts.isCallExpression(call)) return false;
    const callee = call.expression;
    return (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'transaction' &&
      this.dbKind(this.typeAt(callee.expression)) !== null
    );
  }

  /**
   * Why a function that is not a call argument cannot become async, or null
   * when it can (constructors, accessors, generators, parameter defaults).
   */
  nonCallbackIsland(fn, node) {
    if (ts.isConstructorDeclaration(fn)) return { category: 'constructor', detail: fnName(fn) };
    if (ts.isGetAccessor(fn)) return { category: 'getter', detail: fnName(fn) };
    if (ts.isSetAccessor(fn)) return { category: 'setter', detail: fnName(fn) };
    if (fn.asteriskToken !== undefined && !hasAsyncModifier(fn)) {
      return { category: 'generator', detail: fnName(fn) };
    }
    for (let current = node; current !== undefined && current !== fn; current = current.parent) {
      if (ts.isParameter(current)) return { category: 'parameter-default', detail: fnName(fn) };
    }
    return null;
  }

  /**
   * What to do with a callback that must await:
   *   `async`   the caller tolerates a Promise-returning callback;
   *   `widen`   the caller is a core function whose callback parameter is
   *             declared `(...) => T`; it becomes async itself and its
   *             parameter `(...) => T | Promise<T>`;
   *   `island`  the caller consumes the result synchronously.
   */
  callbackPolicy(fn, argument) {
    const { call, index, new: isNew } = argument;
    if (isNew && this.isPromiseExecutorCall(call)) {
      return { action: 'island', category: 'promise-executor', detail: 'new Promise(executor)' };
    }
    if (this.isDbTransactionCall(call)) {
      // Only a transaction this apply rewrites can host an async callback: a
      // better-sqlite3 transaction that stays synchronous would commit before
      // the callback's promises settle.
      const info = this.fileOf(normFile(call.getSourceFile().fileName));
      const entry = info.transactions.find((candidate) => candidate.node === call);
      if (
        info.target &&
        (entry === undefined || entry.converted || this.transactionIsRewritable(entry))
      ) {
        return { action: 'async' };
      }
      return {
        action: 'island',
        category: 'sync-transaction-callback',
        detail: `${this.calleeText(call)} is outside the files this apply converts`,
      };
    }
    const name = this.calleeName(call);
    if (this.isSyncHof(call, name, index)) {
      return { action: 'island', category: 'sync-hof', detail: this.calleeText(call) };
    }
    const declared = this.declaredCallbackReturnType(call, index);
    if (
      declared === undefined ||
      isIgnoredReturn(declared) ||
      isPromiseType(this.checker, declared)
    ) {
      return { action: 'async' };
    }
    const widen = this.widenTarget(call, index);
    if (widen !== null) return { action: 'widen', ...widen };
    return {
      action: 'island',
      category: 'sync-value-callback',
      detail: `${this.calleeText(call)} declares ${this.callbackParameterName(call, index)}: ${this.checker.typeToString(declared, undefined, ts.TypeFormatFlags.NoTruncation)}`,
    };
  }

  /** Whether `call.arguments[index]` is a callback whose result the caller consumes synchronously. */
  isSyncHof(call, name, index) {
    if (!SYNC_HOF_NAMES.has(name)) return false;
    const callee = unwrapTransparent(call.expression);
    const staticOwner = (owner) =>
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === name &&
      callee.expression.kind === ts.SyntaxKind.Identifier &&
      callee.expression.text === owner;
    if (CHAIN_HOF_NAMES.has(name)) {
      // Array / Map / Set iteration declared in the standard library. A core
      // function called `map` is judged by its declared parameter type instead.
      return index === 0 && this.declaredInLib(callee, name);
    }
    if (name === 'from') return index === 1 && staticOwner('Array');
    if (name === 'group') return index === 1 && staticOwner('Object');
    if (name === 'replace' || name === 'replaceAll') {
      return index === 1 && ts.isPropertyAccessExpression(callee) && callee.name.text === name;
    }
    return index === 1 && staticOwner('JSON'); // JSON.parse reviver / JSON.stringify replacer
  }

  /** Whether the member resolves to a declaration inside the TypeScript standard library. */
  declaredInLib(propertyAccess, name) {
    if (!ts.isPropertyAccessExpression(propertyAccess) || propertyAccess.name.text !== name)
      return false;
    const symbols = this.symbolsAtName(propertyAccess.name);
    const declarations = symbols.flatMap((symbol) => symbol.declarations ?? []);
    return (
      declarations.length > 0 &&
      declarations.every((declaration) => {
        const libName = declaration.getSourceFile().fileName;
        return (
          libName.includes('/typescript/lib/lib.') || /(^|\/)lib\.[a-z0-9.]+\.d\.ts$/.test(libName)
        );
      })
    );
  }

  /**
   * Return type the callee declares for the callback at `call.arguments[index]`.
   * Taken from the callee's declaration; undefined when the callee has no
   * single declaration (library or untyped functions are tolerated).
   */
  declaredCallbackReturnType(call, index) {
    const callee = unwrapTransparent(call.expression);
    const signatures = this.typeAt(callee).getCallSignatures();
    let signature;
    if (signatures.length === 1) {
      signature = signatures[0];
    } else {
      try {
        signature = this.checker.resolveSignature(
          ts.SignatureKind.Call,
          call,
          call,
          call.arguments.map((argument) => this.typeAt(argument)),
        );
      } catch {
        return undefined;
      }
      if (signature === undefined) return undefined;
    }
    const parameter = signature.getParameters()[index];
    if (parameter === undefined) return undefined;
    const parameterType = this.checker.getTypeOfSymbolAtLocation(parameter, call.arguments[index]);
    const callbackSignatures = parameterType.getCallSignatures();
    if (callbackSignatures.length !== 1) return undefined;
    return this.checker.getReturnTypeOfSignature(callbackSignatures[0]);
  }

  callbackParameterName(call, index) {
    const callee = unwrapTransparent(call.expression);
    const parameter = this.typeAt(callee).getCallSignatures()[0]?.getParameters()[index];
    return parameter === undefined ? `argument ${index}` : parameter.name;
  }

  /**
   * The core function behind `call` when its `index`-th parameter is a
   * callback declared `(...) => T` that the codemod may widen. Null for
   * library functions, overloads, files it may not edit and wrappers around
   * transactions passed by identifier (those are rewritten by hand).
   */
  widenTarget(call, index) {
    const candidates = this.calleeSymbols(call).filter(
      (symbol) => (symbol.declarations ?? []).length === 1,
    );
    if (candidates.length !== 1) return null;
    const declaration = candidates[0].declarations[0];
    if (
      !isBodyFunction(declaration) ||
      declaration.body === undefined ||
      ts.isConstructorDeclaration(declaration) ||
      ts.isGetAccessor(declaration) ||
      ts.isSetAccessor(declaration)
    ) {
      return null;
    }
    if (!this.fileOf(normFile(declaration.getSourceFile().fileName)).editable) return null;
    const parameter = declaration.parameters[index];
    if (
      parameter === undefined ||
      parameter.type === undefined ||
      !ts.isFunctionTypeNode(parameter.type)
    ) {
      return null;
    }
    const returnTypeNode = parameter.type.type;
    if (isIgnoredReturn(this.checker.getTypeFromTypeNode(returnTypeNode))) return null;
    const file = normFile(declaration.getSourceFile().fileName);
    const wrapsTransaction = this.fileOf(file).dbCalls.some(
      (entry) =>
        entry.kind === 'transaction' &&
        this.enclosingFunction(entry.node) === declaration &&
        !entry.converted &&
        !this.transactionIsRewritable(entry),
    );
    if (wrapsTransaction) return null;
    return { callee: declaration, index, returnTypeNode };
  }

  /** Context outside any function (class field, static block, module top level). */
  moduleLevelCategory(node) {
    for (let current = node.parent; current !== undefined; current = current.parent) {
      if (ts.isPropertyDeclaration(current)) {
        return { category: 'class-field-initializer', detail: current.name.getText() };
      }
      if (ts.isModuleBlock(current)) return { category: 'static-block', detail: '' };
    }
    return { category: 'module-top-level', detail: '' };
  }

  // ----- closure -----------------------------------------------------------------

  /**
   * Fixpoint over call sites. Seeds are the DB calls of the target files
   * (round 1) plus, in later rounds, every call of a function whose
   * declaration key is in `changedKeys`; each function whose signature turns
   * from sync to async pulls its own call sites in.
   *
   * @param changedKeys declaration keys that already turned async.
   */
  computeClosure({ changedKeys } = {}) {
    this.build();
    const state = {
      later: changedKeys !== undefined,
      asyncFns: new Map(), // function-like -> { fn, wasAsync, keyword, changed, why, file }
      awaits: new Map(), // call expression -> position
      islands: [],
      changed: new Set(),
      changedDecls: new Map(), // key -> declaration node
      sigRewrites: new Set(), // signature declarations whose annotation wraps in Promise
      contextual: new Map(), // inline function -> annotation node to wrap
      externals: [], // calls in files the codemod does not edit
      review: [], // async callbacks and signatures outside the edit scope
      seen: new Set(),
      linkLog: [],
      widens: new Map(), // callee -> { index, returnTypeNode }
      widenedCallbacks: new Set(), // callbacks whose parameter was widened
      forceAsync: new Set(),
      changedKeys: new Set(changedKeys ?? []),
      signaturePairs: [],
    };
    // Transaction callbacks become `async (tx)` even when they hold no direct DB call.
    for (const info of this.files.values()) {
      if (!info.target) continue;
      for (const entry of info.transactions) {
        if (entry.inline && this.transactionIsRewritable(entry)) {
          this.makeAsync(entry.callback, 'transaction-callback', state);
        }
      }
    }
    for (const info of this.files.values()) {
      if (!info.target) continue;
      for (const call of info.dbCalls) {
        if (call.kind === 'prepare') continue;
        if (call.kind === 'transaction') {
          // A converted transaction was awaited in the round that converted it.
          if (this.transactionIsRewritable(call) && !call.converted) {
            for (const target of this.awaitTargets(call)) {
              this.worklist.push({ type: 'call', call: target, why: call.kind });
            }
          }
          continue;
        }
        this.worklist.push({ type: 'call', call: call.node, why: call.kind });
      }
    }
    if (state.later) {
      this.enqueueChangedCalls(state);
      this.enqueueAsyncStatements();
    }
    this.drain(state);
    this.matchSignaturePairs(state);
    this.drain(state);
    this.finishClosure(state);
    return state;
  }

  /**
   * Statement and `exec` calls outside the target files whose handle is
   * already on the async contract (tests that reached into a converted
   * service): their promise floats, so they are awaited like any other.
   * A better-sqlite3 handle still returns plain rows and is left alone.
   */
  enqueueAsyncStatements() {
    for (const info of this.files.values()) {
      if (info.target || !info.editable) continue;
      for (const call of info.dbCalls) {
        if (call.kind === 'prepare' || call.kind === 'transaction') continue;
        if (isPromiseType(this.checker, this.typeAt(call.node))) {
          this.worklist.push({ type: 'call', call: call.node, why: 'async-statement' });
        }
      }
    }
  }

  /** Every call of an already-converted function that does not await its promise. */
  enqueueChangedCalls(state) {
    for (const { sf, file } of this.sources) {
      if (!this.fileOf(file).editable) continue;
      const visit = (node) => {
        if (ts.isCallExpression(node)) {
          const position = this.positionOf(node);
          if (!CONSUMED.has(position) && this.calleeChanged(node, state)) {
            this.worklist.push({ type: 'call', call: node, why: 'changed-signature' });
          }
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  }

  calleeChanged(call, state) {
    for (const { declaration } of this.calleeDeclarations(call)) {
      if (state.changedKeys.has(this.keyOf(declaration))) return true;
    }
    return false;
  }

  seed(call, why, state) {
    if (state.seen.has(call)) return;
    state.seen.add(call);
    const position = this.positionOf(call);
    if (CONSUMED.has(position)) return;
    const file = normFile(call.getSourceFile().fileName);
    const info = this.fileOf(file);
    const fn = this.enclosingFunction(call);
    const island = (category, detail) =>
      state.islands.push({ fn, call, why, position, category, detail, file });
    if (fn === null) {
      const level = this.moduleLevelCategory(call);
      island(level.category, level.detail);
      return;
    }
    if (!info.editable) {
      state.externals.push({ call, why, fn, position, file });
      return;
    }
    const own = this.nonCallbackIsland(fn, call);
    if (own !== null) {
      island(own.category, own.detail);
      return;
    }
    const argument = this.callbackArgument(fn);
    if (argument !== null) {
      const policy = this.callbackPolicy(fn, argument);
      if (policy.action === 'island') {
        island(policy.category, policy.detail);
        return;
      }
      if (policy.action === 'widen') this.widenCallee(policy, fn, state);
    }
    // An arrow body that is the call hands the promise back once the arrow is
    // async; a cast on the call (`() => x() as T`) would cast the promise, so
    // there the call is awaited as well.
    const cast =
      call.parent !== undefined &&
      (call.parent.kind === ts.SyntaxKind.AsExpression ||
        call.parent.kind === ts.SyntaxKind.TypeAssertionExpression) &&
      call.parent.expression === call;
    if (position === 'arrow-body' && isAsyncDeclared(this.checker, fn) && !cast) return;
    if (position === 'return' && isAsyncDeclared(this.checker, fn)) return;
    const record = this.makeAsync(fn, why, state);
    if (position === 'arrow-body' && !cast) return; // the arrow became async: it hands the promise back
    if (!record.keyword && record.wasAsync) {
      // Declared `Promise<T>` without the keyword: the sync prefix now ends at the first await.
      if (this.cannotTakeAsyncKeyword(fn)) {
        island('promise-union-return', fn.type.getText());
        return;
      }
      state.forceAsync.add(fn);
    }
    state.awaits.set(call, position);
  }

  /** `async` needs a `Promise<T>` return type: `Promise<T> | T` cannot take the keyword. */
  cannotTakeAsyncKeyword(fn) {
    if (fn.type === undefined) return false;
    const type = this.checker.getTypeFromTypeNode(fn.type);
    if (!(type.flags & ts.TypeFlags.Union) || !isPromiseType(this.checker, type)) return false;
    return type.types.some(
      (member) =>
        !isPromiseType(this.checker, member) &&
        (member.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never | ts.TypeFlags.Unknown)) === 0,
    );
  }

  drain(state) {
    let guard = 0;
    while (this.worklist.length > 0) {
      if (++guard > 2_000_000) throw new Error('propagation did not converge');
      const task = this.worklist.pop();
      if (task.type === 'call') this.seed(task.call, task.why, state);
      else this.markChanged(task.symbol, state);
    }
  }

  /** Marks `fn` async and returns its record (`changed` = signature turned from sync to async). */
  makeAsync(fn, why, state) {
    let record = state.asyncFns.get(fn);
    if (record === undefined) {
      const wasAsync = isAsyncDeclared(this.checker, fn);
      const file = normFile(fn.getSourceFile().fileName);
      record = {
        fn,
        wasAsync,
        keyword: hasAsyncModifier(fn),
        changed: !wasAsync,
        why,
        file,
        info: this.fileOf(file),
      };
      state.asyncFns.set(fn, record);
      if (!wasAsync) {
        for (const symbol of this.declaredSymbols(fn))
          this.worklist.push({ type: 'symbol', symbol });
        // A widened callback parameter already accepts a Promise: its declared
        // signature must not be wrapped a second time.
        if (!state.widenedCallbacks.has(fn)) this.rewriteContextual(fn, state);
      }
      const argument = this.callbackArgument(fn);
      // `async` callbacks the caller does wait for need no review: a Promise
      // executor is one, so are a transaction this apply rewrites (it awaits
      // its callback) and a callee whose parameter was widened to `T | Promise<T>`.
      const waited =
        argument !== null &&
        (this.isPromiseExecutorCall(argument.call) ||
          this.isDbTransactionCall(argument.call) ||
          this.calleeDeclarations(argument.call).some(({ declaration }) =>
            state.widens.has(declaration),
          ));
      if (argument !== null && !waited) {
        const callee = unwrapTransparent(argument.call.expression);
        const tolerated = ts.isPropertyAccessExpression(callee) && THEN_LIKE.has(callee.name.text);
        if (!tolerated) state.review.push({ kind: 'async-callback', fn, call: argument.call });
      }
    }
    return record;
  }

  /** A core function whose callback became async: it becomes async too and its parameter accepts `T | Promise<T>`. */
  widenCallee(policy, callback, state) {
    const callee = policy.callee;
    if (state.widens.has(callee)) return;
    state.widens.set(callee, { index: policy.index, returnTypeNode: policy.returnTypeNode });
    state.widenedCallbacks.add(callback);
    this.makeAsync(callee, 'widened-callback-parameter', state);
    const parameter = callee.parameters[policy.index];
    for (const call of this.callIndex.get(parameter) ?? []) {
      if (this.enclosingFunction(call) === callee) {
        this.worklist.push({ type: 'call', call, why: 'callback-parameter' });
      }
    }
  }

  /** Symbols under which callers reach `fn` (named declarations, variables, object members). */
  declaredSymbols(fn) {
    const out = [];
    const named = nameNodeOf(fn);
    if (named !== null) {
      const symbol = this.checker.getSymbolAtLocation(named);
      if (symbol !== undefined) out.push(symbol);
    }
    const parent = fn.parent;
    if (
      parent !== undefined &&
      ts.isVariableDeclaration(parent) &&
      unwrapTransparent(parent.initializer ?? parent) === fn
    ) {
      const symbol = this.checker.getSymbolAtLocation(parent.name);
      if (symbol !== undefined && !out.includes(symbol)) out.push(symbol);
    }
    return out;
  }

  /** The contextual signature an inline function implements (deps callback, object member). */
  rewriteContextual(fn, state) {
    const contextual = this.checker.getContextualType(fn, ts.ContextFlags.None);
    if (contextual === undefined) return;
    const signatures = contextual.getCallSignatures();
    if (signatures.length !== 1) return;
    const declaration = signatures[0].getDeclaration();
    if (declaration === undefined) return;
    const returnType = declaration.type;
    if (returnType === undefined) return;
    const type = this.checker.getTypeFromTypeNode(returnType);
    if (
      isPromiseType(this.checker, type) ||
      isIgnoredReturn(type) ||
      (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0
    ) {
      return;
    }
    const file = normFile(declaration.getSourceFile().fileName);
    const info = this.fileOf(file);
    if (!info.editable) {
      state.review.push({ kind: 'external-signature', fn, declaration });
      return;
    }
    state.contextual.set(fn, declaration);
    state.sigRewrites.add(declaration);
  }

  /** A signature turned async: rewrite linked annotations and await every call site. */
  markChanged(symbol, state) {
    if (symbol === undefined || state.changed.has(symbol)) return;
    state.changed.add(symbol);
    for (const declaration of symbol.declarations ?? []) {
      const file = normFile(declaration.getSourceFile().fileName);
      const info = this.fileOf(file);
      if (isSignatureOnly(declaration)) {
        if (info.editable) state.sigRewrites.add(declaration);
        else state.review.push({ kind: 'external-signature', fn: null, declaration });
        continue;
      }
      if (isBodyFunction(declaration) && declaration.body !== undefined) {
        if (info.editable) this.makeAsync(declaration, 'linked-signature', state);
        else state.review.push({ kind: 'external-signature', fn: declaration, declaration });
      }
    }
    for (const declaration of symbol.declarations ?? []) {
      for (const call of this.callIndex.get(declaration) ?? []) {
        this.worklist.push({ type: 'call', call, why: 'propagation' });
      }
      for (const linked of this.linkedSymbols(declaration, state)) {
        this.worklist.push({ type: 'symbol', symbol: linked });
      }
    }
    if ((symbol.declarations ?? []).length === 0) {
      for (const call of this.callIndex.get(symbol) ?? []) {
        this.worklist.push({ type: 'call', call, why: 'propagation' });
      }
    }
  }

  /** Type of a function-typed symbol, or undefined when it is not callable. */
  symbolType(symbol) {
    let type;
    try {
      type = this.checker.getTypeOfSymbol(symbol);
    } catch {
      return undefined;
    }
    if (type.flags & ts.TypeFlags.UnionOrIntersection) {
      // `(() => T) | undefined` optional callbacks: judge by the function constituents.
      const callable = type.types.filter((member) => member.getCallSignatures().length > 0);
      return callable.length === 1 ? callable[0] : undefined;
    }
    return type.getCallSignatures().length > 0 ? type : undefined;
  }

  /** Signature declarations grouped by name, over every editable file (interface members included when nested). */
  buildSignatureIndex() {
    this.signatureIndex = new Map();
    this.derivedIndex = new Map();
    const add = (node) => {
      const symbol = this.declarationSymbol(node);
      if (symbol === undefined || this.symbolType(symbol) === undefined) return;
      const bucket = this.signatureIndex.get(node.name.getText()) ?? [];
      if (!bucket.includes(node)) bucket.push(node);
      this.signatureIndex.set(node.name.getText(), bucket);
    };
    for (const { sf, file } of this.sources) {
      if (!this.fileOf(file).editable) continue;
      const visit = (node) => {
        if (
          (ts.isClassDeclaration(node) ||
            ts.isInterfaceDeclaration(node) ||
            ts.isClassExpression(node)) &&
          node.name !== undefined
        ) {
          const symbol = this.checker.getSymbolAtLocation(node.name);
          if (symbol !== undefined) {
            const declared = this.checker.getDeclaredTypeOfSymbol(symbol);
            for (const base of this.checker.getBaseTypes(declared)) {
              const list = this.derivedIndex.get(base.symbol) ?? [];
              if (!list.includes(symbol)) list.push(symbol);
              this.derivedIndex.set(base.symbol, list);
            }
          }
        }
        if (isSignatureDeclaration(node) && ts.isIdentifier(node.name)) add(node);
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  }

  /** The symbol a function-like or signature declaration is declared under. */
  declarationSymbol(node) {
    const named = nameNodeOf(node);
    if (named === null) return undefined;
    return this.checker.getSymbolAtLocation(named);
  }

  /**
   * Other declarations that describe the same function as `node` (a function
   * with a body, or a signature): same name and an identical signature (deps
   * interface member <-> class method), or the same member of a base /
   * derived type.
   *
   * @returns the symbols of the linked declarations.
   */
  linkedSymbols(node, state) {
    if (this.signatureIndex === undefined) this.buildSignatureIndex();
    const out = [];
    const symbol = this.declarationSymbol(node);
    if (symbol === undefined) return out;
    const type = this.symbolType(symbol);
    const declarations = symbol.declarations ?? [];
    if (type !== undefined) {
      for (const other of this.signatureIndex.get(node.name.getText()) ?? []) {
        if (other === node || declarations.includes(other)) continue; // one symbol (merged / overloads)
        const otherSymbol = this.declarationSymbol(other);
        const otherType = otherSymbol === undefined ? undefined : this.symbolType(otherSymbol);
        if (otherType === undefined) continue;
        const verdict = this.identicalSignatures(otherType, type);
        if (!verdict.identical) continue;
        if (verdict.trivial) {
          // `void` / primitive returns cannot tell same-named members apart:
          // link only when the two containers describe the same service.
          const here = this.containerOf(node);
          const there = this.containerOf(other);
          if (
            here === null ||
            there === null ||
            here.symbol === there.symbol ||
            !this.containersAssociated(here, there)
          ) {
            state.linkLog.push({ from: node, to: other, kind: 'unlinked-trivial' });
            continue;
          }
        }
        if (otherSymbol !== undefined && !out.includes(otherSymbol)) {
          out.push(otherSymbol);
          state.linkLog.push({
            from: node,
            to: other,
            kind: verdict.trivial ? 'type-container' : 'type',
          });
        }
      }
    }
    const container = this.containerClassOf(node);
    if (container !== undefined) {
      const declared = this.checker.getDeclaredTypeOfSymbol(container);
      const name = node.name.getText();
      const relatives = [];
      for (const base of this.checker.getBaseTypes(declared)) {
        const member = this.checker.getDeclaredTypeOfSymbol(base.symbol).getProperty(name);
        if (member !== undefined) relatives.push(member);
      }
      for (const derived of this.derivedIndex.get(container) ?? []) {
        const member = this.checker.getDeclaredTypeOfSymbol(derived).getProperty(name);
        if (member !== undefined) relatives.push(member);
      }
      for (const member of relatives) {
        if (!declarations.includes(...(member.declarations ?? [])) && !out.includes(member)) {
          out.push(member);
          state.linkLog.push({ from: node, to: member.declarations?.[0], kind: 'hierarchy' });
        }
      }
    }
    return out;
  }

  /** Same call signatures (parameter and return types compared by identity). */
  identicalSignatures(a, b) {
    const signatures = a.getCallSignatures();
    if (signatures.length === 0 || signatures.length !== b.getCallSignatures().length) {
      return { identical: false, trivial: false };
    }
    const other = b.getCallSignatures();
    let trivial = true;
    for (let index = 0; index < signatures.length; index += 1) {
      const left = signatures[index];
      const right = other[index];
      const parameters = left.getParameters();
      if (parameters.length !== right.getParameters().length)
        return { identical: false, trivial: false };
      const returnType = this.checker.getReturnTypeOfSignature(left);
      if (returnType.id !== this.checker.getReturnTypeOfSignature(right).id) {
        return { identical: false, trivial: false };
      }
      if (!isIgnoredReturn(returnType)) trivial = trivial && this.isTrivialType(returnType);
      for (let p = 0; p < parameters.length; p += 1) {
        const leftType = this.checker.getTypeOfSymbol(parameters[p]);
        const rightType = this.checker.getTypeOfSymbol(right.getParameters()[p]);
        if (leftType.id !== rightType.id) return { identical: false, trivial: false };
      }
    }
    return { identical: true, trivial };
  }

  /** Primitive, literal, `void` or `any` type: carries no clue about who declares it. */
  isTrivialType(type) {
    if (type.flags & ts.TypeFlags.UnionOrIntersection)
      return type.types.every((member) => this.isTrivialType(member));
    return (
      (type.flags &
        (ts.TypeFlags.Primitive |
          ts.TypeFlags.VoidLike |
          ts.TypeFlags.Any |
          ts.TypeFlags.Unknown |
          ts.TypeFlags.Never |
          ts.TypeFlags.BooleanLike |
          ts.TypeFlags.EnumLike |
          ts.TypeFlags.NonPrimitive)) !==
      0
    );
  }

  /** The class / interface a declaration belongs to, with the property names it is declared under. */
  containerOf(node) {
    if (this.containers === undefined) this.containers = new Map();
    const cached = this.containers.get(node);
    if (cached !== undefined) return cached;
    let result = null;
    const names = new Set();
    for (let current = node.parent; current !== undefined; current = current.parent) {
      if (ts.isPropertySignature(current) || ts.isPropertyDeclaration(current)) {
        if (ts.isIdentifier(current.name) || ts.isStringLiteralLike(current.name)) {
          names.add(current.name.getText().replace(/^['"]|['"]$/g, ''));
        }
      }
      if (
        ((ts.isClassDeclaration(current) ||
          ts.isInterfaceDeclaration(current) ||
          ts.isClassExpression(current)) &&
          current.name !== undefined) ||
        ts.isTypeAliasDeclaration(current)
      ) {
        const container = this.checker.getSymbolAtLocation(current.name);
        if (container !== undefined) result = { symbol: container, names };
        break;
      }
      if (ts.isSourceFile(current) || isBodyFunction(current)) break;
    }
    this.containers.set(node, result);
    return result;
  }

  containerClassOf(node) {
    const container = this.containerOf(node)?.symbol;
    return container !== undefined && (container.flags & ts.SymbolFlags.Class) !== 0
      ? container
      : undefined;
  }

  /**
   * Whether two containers (a deps interface / type literal and a service
   * class, or two services) describe the same service: one is declared under
   * the other's name (`conversations` <-> `ConversationsService`), or they
   * share a member whose signature is identical or Promise-wrapped.
   */
  containersAssociated(here, there) {
    const key = `${here.symbol.id}:${there.symbol.id}`;
    if (this.associations === undefined) this.associations = new Map();
    const cached = this.associations.get(key);
    if (cached !== undefined) return cached;
    const namesOf = (container) => [
      ...container.names,
      container.symbol.name.toLowerCase(),
      serviceStem(container.symbol.name),
    ];
    const hereNames = namesOf(here);
    const thereNames = namesOf(there);
    let associated = hereNames.some((name) => name.length > 0 && thereNames.includes(name));
    if (!associated) {
      try {
        const thereType = this.checker.getDeclaredTypeOfSymbol(there.symbol);
        for (const member of this.checker.getDeclaredTypeOfSymbol(here.symbol).getProperties()) {
          const other = thereType.getProperty(member.name);
          if (other === undefined || other === member) continue;
          if (this.promiseRelatedMembers(member, other) === 'wrapped-non-trivial') {
            associated = true;
            break;
          }
        }
      } catch {
        associated = false;
      }
    }
    this.associations.set(key, associated);
    return associated;
  }

  /** Relation between two same-named function members: identical, or one is the other wrapped in a Promise. */
  promiseRelatedMembers(a, b) {
    const left = this.symbolType(a);
    const right = this.symbolType(b);
    if (left === undefined || right === undefined || left.id === right.id) return null;
    const leftSignature = left.getCallSignatures()[0];
    const rightSignature = right.getCallSignatures()[0];
    if (leftSignature === undefined || rightSignature === undefined) return null;
    if (left.getCallSignatures().length !== 1 || right.getCallSignatures().length !== 1)
      return null;
    if (!this.sameParameters(leftSignature, rightSignature)) return null;
    const leftReturn = this.checker.getReturnTypeOfSignature(leftSignature);
    const rightReturn = this.checker.getReturnTypeOfSignature(rightSignature);
    if (this.sameType(leftReturn, rightReturn)) {
      return isIgnoredReturn(leftReturn) || this.isTrivialType(leftReturn)
        ? 'identical-trivial'
        : 'identical';
    }
    for (const [wrapped, plain] of [
      [leftReturn, rightReturn],
      [rightReturn, leftReturn],
    ]) {
      const inner = this.promiseInner(wrapped);
      if (inner !== undefined && this.sameType(inner, plain)) {
        return isIgnoredReturn(plain) || this.isTrivialType(plain)
          ? 'wrapped-trivial'
          : 'wrapped-non-trivial';
      }
    }
    return null;
  }

  /** `Promise<T>` -> `T`. */
  promiseInner(type) {
    if (!isPromiseType(this.checker, type) || type.flags & ts.TypeFlags.UnionOrIntersection)
      return undefined;
    return this.checker.getTypeArguments(type)[0];
  }

  /** Same type by identity or mutual assignability. */
  sameType(a, b) {
    if (a === undefined || b === undefined) return false;
    return (
      a.id === b.id ||
      (this.checker.isTypeAssignableTo(a, b) && this.checker.isTypeAssignableTo(b, a))
    );
  }

  sameParameters(a, b) {
    const left = a.getParameters();
    const right = b.getParameters();
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (
        !this.sameType(
          this.checker.getTypeOfSymbol(left[index]),
          this.checker.getTypeOfSymbol(right[index]),
        )
      ) {
        return false;
      }
    }
    return true;
  }

  /**
   * Signatures (interface members, function types, abstract methods) that
   * still describe a converted function as synchronous. A signature matches a
   * converted implementation when name, parameters and (Promise-wrapped)
   * return type agree, and either the return type is specific or the two
   * containers describe the same service.
   */
  matchSignaturePairs(state) {
    const impls = new Map(); // name -> [declaration]
    for (const record of state.asyncFns.values()) {
      const node = record.fn;
      const named = nameNodeOf(node);
      if (!record.changed || named === null || node.body === undefined) continue;
      const list = impls.get(named.getText()) ?? [];
      if (!list.includes(node)) list.push(node);
      impls.set(named.getText(), list);
    }
    if (impls.size === 0) return;
    for (const { sf } of this.sources) {
      const visit = (node) => {
        const named = ts.isMethodSignature(node)
          ? node.name
          : ts.isPropertySignature(node) &&
              node.type !== undefined &&
              ts.isFunctionTypeNode(node.type)
            ? node.name
            : null;
        if (named !== null && ts.isIdentifier(named)) {
          const candidates = impls.get(named.text);
          if (candidates !== undefined) {
            const symbol = this.checker.getSymbolAtLocation(named);
            if (symbol !== undefined && !state.sigRewrites.has(node)) {
              for (const impl of candidates) {
                if (this.signatureDescribesImpl(symbol, node, impl, state)) {
                  state.sigRewrites.add(node);
                  state.signaturePairs.push({ signature: node, impl });
                  this.markChanged(symbol, state);
                  break;
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  }

  /** Whether the signature of `symbol` still describes the converted `impl` as synchronous. */
  signatureDescribesImpl(symbol, node, impl, state) {
    const implSymbol = this.checker.getSymbolAtLocation(nameNodeOf(impl));
    if (implSymbol === undefined) return false;
    const relation = this.promiseRelatedMembers(symbol, implSymbol);
    if (relation !== 'wrapped-non-trivial' && relation !== 'wrapped-trivial') return false;
    if (relation === 'wrapped-trivial') {
      const here = this.containerOf(node);
      const there = this.containerOf(impl);
      if (
        here === null ||
        there === null ||
        here.symbol === there.symbol ||
        !this.containersAssociated(here, there)
      ) {
        return false;
      }
    }
    // The implementation must be the one that turned async in this apply.
    return (
      state.changedKeys.has(this.keyOf(impl)) ||
      [...state.asyncFns.values()].some((record) => record.fn === impl && record.changed)
    );
  }

  /** The function-like behind a call-index key (a declaration, or the function assigned to it). */
  bodyFunctionOf(declaration) {
    if (isBodyFunction(declaration)) return declaration.body === undefined ? null : declaration;
    if (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) {
      const initializer = unwrapTransparent(declaration.initializer ?? declaration);
      return isBodyFunction(initializer) ? initializer : null;
    }
    return null;
  }

  /**
   * Function-likes that run database work, directly or through what they
   * call. A call to one of them inside a transaction callback runs on the
   * callee's own handle: outside the transaction, unless it is given `tx`.
   */
  dbReachingSet() {
    if (this.reaching !== undefined) return this.reaching;
    const reaching = new Set();
    const callersOf = new Map();
    for (const info of this.files.values()) {
      if (info.exempt) continue;
      for (const call of info.dbCalls) {
        if (call.kind === 'prepare') continue;
        const fn = this.enclosingFunction(call.node);
        if (fn !== null) reaching.add(fn);
      }
    }
    for (const [declaration, calls] of this.callIndex) {
      const callee = this.bodyFunctionOf(declaration);
      if (callee === null) continue;
      const callers = callersOf.get(callee) ?? [];
      for (const call of calls) {
        const caller = this.enclosingFunction(call);
        if (caller !== null && caller !== callee && !callers.includes(caller)) callers.push(caller);
      }
      callersOf.set(callee, callers);
    }
    for (let changed = true; changed;) {
      changed = false;
      for (const [callee, callers] of callersOf) {
        if (!reaching.has(callee)) continue;
        for (const caller of callers) {
          if (!reaching.has(caller)) {
            reaching.add(caller);
            changed = true;
          }
        }
      }
    }
    this.reaching = reaching;
    return reaching;
  }

  /** Whether a call reaches a function that runs database work. */
  reachesDb(call) {
    const reaching = this.dbReachingSet();
    if (reaching.size === 0) return false;
    return this.calleeDeclarations(call).some(({ declaration }) => {
      const fn = this.bodyFunctionOf(declaration);
      return fn !== null && reaching.has(fn);
    });
  }

  /** Post-passes: islands grouped by function, changed keys, transaction callback call surface. */
  finishClosure(state) {
    const byFn = new Map();
    for (const island of state.islands) {
      const key = island.fn ?? island.call;
      const group = byFn.get(key) ?? {
        fn: island.fn,
        category: island.category,
        detail: island.detail,
        calls: [],
        file: island.file,
      };
      group.calls.push(island);
      byFn.set(key, group);
    }
    state.islandGroups = [...byFn.values()];
    for (const record of state.asyncFns.values()) {
      if (record.changed) state.changedDecls.set(this.keyOf(record.fn), record.fn);
    }
    for (const declaration of state.sigRewrites) {
      state.changedDecls.set(this.keyOf(declaration), declaration);
    }
    // Calls inside the rewritten transaction callbacks: the surface that must pass `tx`.
    state.txCallbackCalls = [];
    for (const info of this.files.values()) {
      if (!info.target) continue;
      for (const entry of info.transactions) {
        if (!entry.inline || (!this.transactionIsRewritable(entry) && !entry.converted)) continue;
        const start = entry.callback.getStart();
        const end = entry.callback.getEnd();
        const calls = [];
        const visit = (node) => {
          if (
            ts.isCallExpression(node) &&
            node.getStart() >= start &&
            node.getEnd() <= end &&
            !this.dbCallNodes.has(node) &&
            !this.isPrepareCall(node)
          ) {
            calls.push(this.describeCall(node, state, info.file));
          }
          ts.forEachChild(node, visit);
        };
        ts.forEachChild(entry.callback, visit);
        state.txCallbackCalls.push({
          entry,
          file: info.file,
          slice: info.slice,
          method: fnName(this.enclosingFunction(entry.node)),
          calls,
        });
      }
    }
  }

  /** What a call inside a transaction callback reaches, and whether the closure awaits it. */
  describeCall(node, state, inFile) {
    const declarations = this.calleeDeclarations(node);
    const first = declarations[0];
    return {
      call: node,
      line: this.lineOf(node.getSourceFile(), node),
      text: calleeShortText(node),
      dbReaching: this.reachesDb(node),
      // `own`: a method of the transaction's own file; `service`: a method of another core service.
      affinity:
        first !== undefined && first.info.coreSrc
          ? first.file === inFile
            ? 'own'
            : 'service'
          : null,
      awaited: state.awaits.has(node),
      calleeFile: first === undefined ? null : this.scope.rel(first.file),
      // A call into core code (as opposed to `JSON.parse`, array methods, callbacks).
      coreCallee: first !== undefined && first.info.coreSrc,
      // Only DB-touching files count for the slice coupling: a call to
      // `this.clock.now` (directory slice P1A) is not one.
      calleeSlice: first === undefined || !first.info.inInventory ? null : first.info.slice,
      converted: declarations.some(({ declaration }) =>
        state.changedDecls.has(this.keyOf(declaration)),
      ),
    };
  }
}
