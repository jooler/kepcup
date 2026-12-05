/**
 * `verify`: the gate of the migration. Run on a migrated checkout it reports
 * what still has to be done by hand; with a baseline (`--dump-baseline` on
 * the pristine tree, `--baseline` afterwards) only new findings count and
 * the exit code is non-zero.
 *
 * Source files are judged through the type checker (a DB call is a call on a
 * handle typed as core `Database` / `Statement`); test directories get a
 * purely syntactic check, because tests are not part of the core program.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { CONTRACT_MODULE, CORE_SRC, Scope } from './constants.mjs';
import { buildProgram } from './program.mjs';
import {
  Analyzer,
  CONSUMED,
  HEURISTIC_DB_NAME,
  HEURISTIC_STMT_NAME,
  hasAsyncModifier,
  isBodyFunction,
  isPromiseType,
  normFile,
} from './analysis.mjs';

/** Kinds of findings and what they mean. */
export const VERIFY_KINDS = {
  'floating-db-promise':
    'The Promise of an async contract member is not consumed (discarded, used as a condition or as a value)',
  'discarded-promise': 'An expression statement discards a Promise',
  'transaction-outer-handle':
    'A database handle from outside the transaction is used inside its callback (it should go through tx)',
  'sync-transaction-callback':
    'A synchronous transaction callback calls an async function without await (the transaction commits first)',
  'leftover-sqlitedatabase': 'Leftover SqliteDatabase type reference',
  'leftover-open-database': 'A database opened, migrated or closed directly, or new Database',
  'test-sync-statement-call':
    'A statement or transaction called synchronously in a test (without await)',
};

const CONTRACT_ASYNC_MEMBERS = new Set(['get', 'all', 'run', 'exec', 'transaction', 'close']);
const OPEN_FUNCTIONS = new Set(['openDatabase', 'runMigrations', 'closeDatabase']);
const TRANSPARENT_KINDS = new Set([
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.TypeAssertionExpression,
  ts.SyntaxKind.NonNullExpression,
]);

function listSources(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true })
    .map((entry) => path.join(dir, entry))
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts') && fs.statSync(file).isFile())
    .map((file) => normFile(path.resolve(file)));
}

function unwrap(node) {
  while (node !== undefined && TRANSPARENT_KINDS.has(node.kind) && node.expression !== undefined) {
    node = node.expression;
  }
  return node;
}

function memberName(call) {
  return ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : null;
}

/** Whether `expression` (inside a transaction callback) is the handle the transaction was opened on. */
function sameHandle(checker, receiver, expression) {
  if (receiver.getText().replace(/\s+/g, '') === expression.getText().replace(/\s+/g, ''))
    return true;
  return (
    ts.isIdentifier(receiver) &&
    ts.isIdentifier(expression) &&
    checker.getSymbolAtLocation(receiver) === checker.getSymbolAtLocation(expression)
  );
}

/** The nearest function-like around `node` and whether it is async by syntax alone. */
function syntacticAsyncContext(node) {
  for (let current = node.parent; current !== undefined; current = current.parent) {
    if (
      isBodyFunction(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current)
    ) {
      const annotated =
        current.type !== undefined && /^Promise\b/.test(current.type.getText().replace(/\s+/g, ''));
      return { fn: current, async: hasAsyncModifier(current) || annotated };
    }
  }
  return { fn: undefined, async: false };
}

/** Whether a statement / transaction call in a test file already has its promise consumed. */
function consumedSyntactically(call) {
  let current = call;
  for (;;) {
    const parent = current.parent;
    if (parent === undefined) return { consumed: false, position: 'module' };
    if (TRANSPARENT_KINDS.has(parent.kind) && parent.expression === current) {
      current = parent;
      continue;
    }
    if (parent.kind === ts.SyntaxKind.AwaitExpression) return { consumed: true, position: 'await' };
    if (parent.kind === ts.SyntaxKind.VoidExpression) return { consumed: true, position: 'void' };
    if (
      (ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) &&
      parent.body === current
    ) {
      const context = syntacticAsyncContext(current);
      return { consumed: context.async, position: 'arrow-body' };
    }
    if (ts.isReturnStatement(parent)) {
      const context = syntacticAsyncContext(parent);
      return { consumed: context.async, position: 'return' };
    }
    if (ts.isArrayLiteralExpression(parent)) {
      const user = parent.parent;
      const combinator =
        ts.isCallExpression(user) &&
        user.arguments[0] === parent &&
        ts.isPropertyAccessExpression(user.expression) &&
        user.expression.expression.getText() === 'Promise';
      return { consumed: combinator, position: combinator ? 'promise-all' : 'array' };
    }
    if (ts.isCallExpression(parent) && (parent.arguments ?? []).includes(current)) {
      const then =
        ts.isPropertyAccessExpression(parent.expression) &&
        /^(?:then|catch|finally)$/.test(parent.expression.name.text);
      return { consumed: then, position: 'argument' };
    }
    if (ts.isVariableDeclaration(parent) && parent.initializer === current) {
      return { consumed: false, position: 'variable' };
    }
    if (ts.isExpressionStatement(parent)) return { consumed: false, position: 'discarded' };
    return { consumed: false, position: ts.SyntaxKind[parent.kind] };
  }
}

/** A statement or transaction call, by syntax only: `x.prepare(…).get()`, `stmt.run()`, `db.exec()`, `db.transaction()`. */
function statementCallKind(call) {
  const name = memberName(call);
  if (name === null) return null;
  const callee = call.expression;
  const receiver = unwrap(callee.expression);
  if (['get', 'all', 'run'].includes(name)) {
    if (ts.isCallExpression(receiver)) {
      const inner = memberName(receiver);
      if (inner === 'prepare') return 'statement';
    }
    if (ts.isIdentifier(receiver) && HEURISTIC_STMT_NAME.test(receiver.text))
      return 'statement (untyped)';
    return null;
  }
  if (name === 'exec' || name === 'transaction') {
    if (HEURISTIC_DB_NAME.test(receiver.getText())) return name === 'exec' ? 'exec' : 'transaction';
  }
  return null;
}

/**
 * Runs the checks.
 *
 * @returns `{ total, new, findings, byKind, elapsedMs }`: `findings` are the
 * ones not covered by the baseline.
 */
export function verifyCommand({
  repo,
  root = CORE_SRC,
  tests,
  baseline,
  dumpBaseline,
  out,
  log = () => {},
  limit = 60,
}) {
  const started = Date.now();
  const scope = new Scope({
    root: repo,
    targets: [],
    testRoots: tests === undefined ? [] : [tests],
  });
  const rootDir = path.isAbsolute(root) ? root : path.join(repo, root);
  const findings = [];
  const ordinals = new Map();
  const push = (kind, file, sf, node, message, anchorOf) => {
    const rel = scope.rel(file);
    const text = node.getText(sf);
    const base = `${kind}\t${rel}\t${anchorOf(node)}\t${text}`;
    const ordinal = (ordinals.get(base) ?? 0) + 1;
    ordinals.set(base, ordinal);
    const position = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    findings.push({
      kind,
      file: rel,
      slice: sliceLabelFor(scope, file),
      line: position.line + 1,
      column: position.character + 1,
      message,
      text: text.length > 160 ? `${text.slice(0, 157)}...` : text,
      key: `${base}#${ordinal}`,
    });
  };
  const sliceLabelFor = (scope2, file) =>
    scope2.isCoreSrc(file) ? scope2.sliceOf(file) : scope2.isTest(file) ? 'test' : 'ext';

  // ---- 1. leftovers: a syntax walk over every non-exempt file under --root.
  const keys = new Analyzer(null, null, scope); // declaration keys need no types
  const anchorOf = (node) => keys.anchorOf(node);
  for (const file of listSources(rootDir)) {
    if (scope.isExempt(file)) continue;
    const sf = ts.createSourceFile(
      file,
      fs.readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node) => {
      if (ts.isTypeReferenceNode(node) && node.typeName.getText(sf) === 'SqliteDatabase') {
        push(
          'leftover-sqlitedatabase',
          file,
          sf,
          node,
          'still typed as the better-sqlite3 handle',
          anchorOf,
        );
      } else if (ts.isImportSpecifier(node) && node.name.text === 'SqliteDatabase') {
        push('leftover-sqlitedatabase', file, sf, node, 'still imports SqliteDatabase', anchorOf);
      } else if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        OPEN_FUNCTIONS.has(node.expression.text)
      ) {
        push(
          'leftover-open-database',
          file,
          sf,
          node,
          `${node.expression.text}() called directly: obtain the handle from the DatabaseProvider`,
          anchorOf,
        );
      } else if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(unwrap(node.expression)) &&
        unwrap(node.expression).text === 'Database'
      ) {
        push(
          'leftover-open-database',
          file,
          sf,
          node,
          'new Database(): the adapter owns the connection',
          anchorOf,
        );
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
  }

  // ---- 2. typed checks over the core program.
  const contractFile = normFile(path.join(repo, CONTRACT_MODULE.replace(/\.js$/, '.ts')));
  const built = buildProgram({ configPath: path.join(repo, 'packages/core/tsconfig.json') });
  const analyzer = new Analyzer(built.program, built.checker, scope);
  analyzer.build();
  const { checker } = built;
  const isContractAsync = (call) => {
    const name = memberName(call);
    if (name === null || !CONTRACT_ASYNC_MEMBERS.has(name)) return false;
    return analyzer
      .calleeDeclarations(call)
      .some(({ file }) => file === contractFile || /\/data\/types\.ts$/.test(file));
  };
  const calleeIsAsync = (call) =>
    analyzer.calleeDeclarations(call).some(({ declaration, file }) => {
      if (file === contractFile) return true;
      if (!isBodyFunction(declaration)) return false;
      return (
        hasAsyncModifier(declaration) ||
        (declaration.type !== undefined &&
          isPromiseType(checker, checker.getTypeFromTypeNode(declaration.type)))
      );
    });
  for (const { sf, file } of analyzer.sources) {
    if (scope.isExempt(file)) continue;
    const anchor = (node) => analyzer.anchorOf(node);
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        // A contract member whose promise is not consumed.
        if (isContractAsync(node)) {
          const position = analyzer.positionOf(node);
          const top = unwrap(node);
          const parent = top.parent;
          const unconsumed =
            !CONSUMED.has(position) && position !== 'return' && position !== 'arrow-body';
          if (unconsumed && position !== 'other') {
            push(
              'floating-db-promise',
              file,
              sf,
              node,
              `promise of ${memberName(node)} is handed to a ${position} position`,
              anchor,
            );
          } else if (unconsumed) {
            const kind = parent === undefined ? '' : ts.SyntaxKind[parent.kind];
            const discarded = ts.isExpressionStatement(parent);
            const condition =
              ts.isIfStatement(parent) ||
              ts.isWhileStatement(parent) ||
              parent.kind === ts.SyntaxKind.DoStatement ||
              ts.isForStatement(parent) ||
              (ts.isConditionalExpression(parent) && parent.condition === top) ||
              (ts.isPrefixUnaryExpression(parent) &&
                parent.operator === ts.SyntaxKind.ExclamationToken) ||
              (ts.isBinaryExpression(parent) &&
                [
                  ts.SyntaxKind.AmpersandAmpersandToken,
                  ts.SyntaxKind.BarBarToken,
                  ts.SyntaxKind.QuestionQuestionToken,
                ].includes(parent.operatorToken.kind));
            const valueUse =
              ts.isPropertyAccessExpression(parent) ||
              ts.isElementAccessExpression(parent) ||
              (ts.isCallExpression(parent) && parent.expression === top);
            if (discarded || condition || valueUse) {
              push(
                'floating-db-promise',
                file,
                sf,
                node,
                `promise of ${memberName(node)} is ${discarded ? 'discarded' : condition ? 'used as a condition' : `used as a value (${kind})`}`,
                anchor,
              );
            }
          }
        } else if (
          ts.isExpressionStatement(unwrap(node).parent) &&
          !CONSUMED.has(analyzer.positionOf(node))
        ) {
          // A discarded call returning a Promise (any callee). A chain that
          // attaches a handler (`.then` / `.catch` / `.finally`) is handled.
          const type = checker.getTypeAtLocation(node);
          if (
            isPromiseType(checker, type) &&
            !/^(?:then|catch|finally)$/.test(memberName(node) ?? '')
          ) {
            push(
              'discarded-promise',
              file,
              sf,
              node,
              `discarded promise of ${node.expression.getText().slice(0, 100)}`,
              anchor,
            );
          }
        }
        // Transactions: the callback must use `tx` and must not call async methods without `await`.
        if (analyzer.isDbTransactionCall(node)) {
          const callback = node.arguments[0];
          const receiver = node.expression.expression;
          if (
            callback !== undefined &&
            (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
          ) {
            const sync = !hasAsyncModifier(callback);
            const inner = (current) => {
              if (ts.isCallExpression(current)) {
                const callee = current.expression;
                if (
                  ts.isPropertyAccessExpression(callee) &&
                  ['prepare', 'exec'].includes(callee.name.text)
                ) {
                  if (
                    sameHandle(checker, callee.expression, receiver) &&
                    callee.expression.getText() !== 'tx'
                  ) {
                    push(
                      'transaction-outer-handle',
                      file,
                      sf,
                      current,
                      `${callee.expression.getText()} used inside a transaction opened on the same handle: use \`tx\``,
                      anchor,
                    );
                  }
                }
                if (
                  sync &&
                  calleeIsAsync(current) &&
                  !CONSUMED.has(analyzer.positionOf(current)) &&
                  !analyzer.isDbTransactionCall(current)
                ) {
                  push(
                    'sync-transaction-callback',
                    file,
                    sf,
                    current,
                    `${current.expression.getText().slice(0, 100)} is async but the transaction callback is synchronous: COMMIT happens before it finishes`,
                    anchor,
                  );
                }
              }
              ts.forEachChild(current, inner);
            };
            ts.forEachChild(callback, inner);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
  }

  // ---- 3. tests: statement calls by syntax only.
  if (tests !== undefined) {
    const testDir = path.isAbsolute(tests) ? tests : path.join(repo, tests);
    for (const file of listSources(testDir)) {
      const sf = ts.createSourceFile(
        file,
        fs.readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
      );
      const visit = (node) => {
        if (ts.isCallExpression(node)) {
          const kind = statementCallKind(node);
          if (kind !== null) {
            const { consumed, position } = consumedSyntactically(node);
            if (!consumed) {
              push(
                'test-sync-statement-call',
                file,
                sf,
                node,
                `${kind} call without await (${position})`,
                anchorOf,
              );
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  }

  findings.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.kind.localeCompare(b.kind),
  );
  const known = new Set();
  if (baseline !== undefined) {
    const parsed = JSON.parse(fs.readFileSync(baseline, 'utf8'));
    for (const key of Object.keys(parsed.keys ?? parsed)) known.add(key);
  }
  const fresh = findings.filter((finding) => !known.has(finding.key));
  const byKind = {};
  for (const finding of findings) {
    byKind[finding.kind] ??= { total: 0, new: 0 };
    byKind[finding.kind].total += 1;
  }
  for (const finding of fresh) byKind[finding.kind].new += 1;
  if (dumpBaseline !== undefined) {
    fs.mkdirSync(path.dirname(dumpBaseline), { recursive: true });
    const keysOut = {};
    for (const finding of findings)
      keysOut[finding.key] = { file: finding.file, kind: finding.kind, message: finding.message };
    fs.writeFileSync(
      dumpBaseline,
      `${JSON.stringify({ repo, root, tests, count: findings.length, keys: keysOut }, null, 1)}\n`,
    );
  }
  if (out !== undefined) {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(
      path.join(out, 'verify.json'),
      `${JSON.stringify({ total: findings.length, new: fresh.length, byKind, findings }, null, 1)}\n`,
    );
  }
  const elapsedMs = Date.now() - started;
  for (const [kind, counts] of Object.entries(byKind)) {
    log(`  ${kind}: ${counts.new} new (${counts.total} total)`);
  }
  for (const finding of fresh.slice(0, limit)) {
    log(`  ${finding.file}:${finding.line} ${finding.kind}: ${finding.message}`);
  }
  if (fresh.length > limit) log(`  … ${fresh.length - limit} more`);
  return { total: findings.length, new: fresh.length, findings: fresh, byKind, elapsedMs };
}
