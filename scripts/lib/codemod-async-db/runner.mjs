/**
 * The round driver of `apply` and the manual list.
 *
 * Round 1 starts from the DB calls of the target files (heuristic linking on
 * the unmodified tree). Every later round is built on the rewritten text:
 * there the converted functions are visible as async, so the remaining call
 * sites are found by type, together with the interface signatures that still
 * describe them as synchronous. Rounds stop when one makes no edit.
 */
import path from 'node:path';
import ts from 'typescript';
import { buildProgram, collectDiagnostics, formatDiagnostic } from './program.mjs';
import {
  Analyzer,
  ISLAND_ADVICE,
  declarationKind,
  fnName,
  isBodyFunction,
  isSignatureOnly,
  nameNodeOf,
  normFile,
  visibility,
} from './analysis.mjs';
import { addStats, newStats, planEdits } from './transform.mjs';

/** Reason of a manual item -> the heading it is listed under. */
export const MANUAL_HEADINGS = {
  'sync-island': 'Synchronous islands (functions that cannot turn async)',
  'sync-transaction-callback':
    'Synchronous transaction callback (the transaction is not converted, yet calls a function that turned async)',
  'external-call-site':
    'Call sites in files this apply does not rewrite (calling a function that turned async)',
  'external-signature':
    'Signatures in files this apply does not rewrite (to be changed to Promise by hand)',
  'async-callback': 'Callbacks that turned async (their caller does not wait)',
  'non-contract-api': 'API outside the contract',
  'named-params': 'Named parameter objects',
  'open-database': 'Opening, migrating or closing a database directly',
  'transaction-not-rewritten': 'Transactions not rewritten',
  'tx-other-handle': 'Another database handle used inside a transaction callback',
  'statement-prepared-outside-transaction':
    'Statements prepared outside the transaction and executed inside',
  'tx-plumbing':
    'Methods called inside a transaction callback still use their own handle (outside the transaction; tx has to be passed by hand)',
  'type-predicate-return': 'Return type is a type predicate, which cannot be async',
  'forced-async':
    'Declared to return a Promise without the async keyword, and now needs it (its synchronous prefix is gone)',
  'transform-failed': 'Rewrite failed (file left as it was)',
};

function countBy(target, key, amount = 1) {
  // Own property only: a category called `constructor` must not hit the prototype.
  target[key] = (Object.hasOwn(target, key) ? target[key] : 0) + amount;
}

function anchorOf(analyzer, node) {
  return analyzer.anchorOf(node);
}

export function addManual(target, item, analyzer, anchorNode) {
  // The AST node only locates the item; it is not part of the report.
  const { node, ...reported } = item;
  const key = `${item.reason}\t${item.category ?? ''}\t${item.file}\t${anchorOf(analyzer, anchorNode ?? node)}\t${item.detail}`;
  if (!target.has(key)) target.set(key, { ...reported, key });
  return target.get(key);
}

/**
 * Finds, in the text of `next`, the node that `node` was in an earlier
 * round. A named function-like is found again by declaration key; anything
 * else by its text inside the same enclosing named function (same ordinal
 * among equal texts). Returns null when it cannot be followed any more.
 *
 * Called round by round, so that only two programs are alive at a time (a
 * TypeScript program of the package takes gigabytes).
 */
function relocate(next, node, analyzer, functionIndexes) {
  const file = normFile(node.getSourceFile().fileName);
  const sf = next.fileOf(file)?.sf;
  if (sf === undefined) return null;
  const named = (isBodyFunction(node) || isSignatureOnly(node)) && nameNodeOf(node) !== null;
  let holder = node;
  if (!named) {
    while (
      holder.parent !== undefined &&
      !(isBodyFunction(holder) && nameNodeOf(holder) !== null)
    ) {
      holder = holder.parent;
    }
  }
  const text = node.getText();
  const kind = node.kind;
  const matches = (root) => {
    const list = [];
    const visit = (candidate) => {
      if (candidate !== root && candidate.kind === kind && candidate.getText() === text)
        list.push(candidate);
      ts.forEachChild(candidate, visit);
    };
    ts.forEachChild(root, visit);
    return list;
  };
  const wanted = named
    ? analyzer.keyOf(node)
    : isBodyFunction(holder)
      ? analyzer.keyOf(holder)
      : null;
  let nextHolder = sf;
  if (wanted !== null) {
    let index = functionIndexes.get(file);
    if (index === undefined) {
      index = new Map();
      const visit = (candidate) => {
        if (
          (isBodyFunction(candidate) || isSignatureOnly(candidate)) &&
          nameNodeOf(candidate) !== null
        ) {
          const key = next.keyOf(candidate);
          if (!index.has(key)) index.set(key, candidate);
        }
        ts.forEachChild(candidate, visit);
      };
      ts.forEachChild(sf, visit);
      functionIndexes.set(file, index);
    }
    nextHolder = index.get(wanted);
    if (nextHolder === undefined) return null;
  }
  if (named) return nextHolder;
  const ordinal = matches(holder).indexOf(node);
  return matches(nextHolder)[ordinal < 0 ? 0 : ordinal] ?? null;
}

/**
 * Islands, call sites outside the edit scope and async callbacks of one
 * round's closure. `located` receives the node each item was found at, so the
 * lines can be moved to the final text.
 */
export function collectClosureManual(analyzer, state, manual, located) {
  const lineOfNode = (node) => analyzer.lineOf(node.getSourceFile(), node);
  const sliceOf = (node) => analyzer.scope.sliceOf(normFile(node.getSourceFile().fileName));
  const add = (item, anchorNode, node = anchorNode ?? item.node) => {
    const stored = addManual(manual, item, analyzer, anchorNode);
    if (located !== undefined) located.set(stored.key, { node: node ?? null, analyzer });
    return stored;
  };
  for (const group of state.islandGroups) {
    const first = group.calls[0];
    const file = normFile(first.call.getSourceFile().fileName);
    const info = analyzer.fileOf(file);
    add(
      {
        reason: 'sync-island',
        category: group.category,
        file: info.rel,
        slice: info.slice,
        line: lineOfNode(first.call),
        function: group.fn === null ? '<module>' : fnName(group.fn),
        node: first.call,
        detail: `${group.detail}${group.calls.length > 1 ? ` (+${group.calls.length - 1} more calls)` : ''}`,
        calls: group.calls.map(
          (island) => `${lineOfNode(island.call)} ${island.call.expression.getText().slice(0, 80)}`,
        ),
        advice: ISLAND_ADVICE[group.category] ?? '',
      },
      group.fn ?? first.call,
      first.call,
    );
  }
  for (const external of state.externals) {
    add(
      {
        reason: 'external-call-site',
        file: scopeRel(analyzer, external.call),
        slice: sliceOf(external.call),
        line: lineOfNode(external.call),
        function: external.fn === null ? '<module>' : fnName(external.fn),
        detail: `${external.call.expression.getText().slice(0, 100)} calls a function that is now async`,
        advice:
          'await it once this file is converted (add it to --files), or pass --propagate-roots to rewrite call sites only',
      },
      external.call,
    );
  }
  for (const entry of state.review) {
    if (entry.kind === 'external-signature') {
      const declaration = entry.declaration;
      add(
        {
          reason: 'external-signature',
          file: scopeRel(analyzer, declaration),
          slice: sliceOf(declaration),
          line: lineOfNode(declaration),
          function: nameNodeOf(declaration)?.getText() ?? '<anon>',
          detail: 'declares a function that is now async',
          advice: 'wrap the declared return type in Promise (or add the file to --files)',
        },
        declaration,
      );
      continue;
    }
    if (entry.kind !== 'async-callback') continue;
    const call = entry.call;
    const callee = call.expression.getText();
    add(
      {
        reason: 'async-callback',
        file: scopeRel(analyzer, call),
        slice: sliceOf(call),
        line: lineOfNode(call),
        function: fnName(entry.fn),
        callee,
        detail: `async callback passed to ${callee}`,
        advice:
          'the caller does not await it: keep errors logged (`void (async () => { ... })().catch(log)` style)',
      },
      call,
    );
  }
}

function scopeRel(analyzer, node) {
  return analyzer.scope.rel(normFile(node.getSourceFile().fileName));
}

/** Categories of the diagnostics that remain after the rounds. */
export const DIAGNOSTIC_CATEGORIES = {
  syntax: 'Syntax error (the rewritten output does not parse)',
  assembly:
    'Assembly (start.ts / provider: a SqliteDatabase handle passed where a Database is required)',
  constructor: 'Constructor',
  getter: 'getter / setter',
  'sync-callback':
    'Synchronous callback (map / forEach / new Promise / value callback / synchronous transaction callback)',
  'sync-context':
    'Other synchronous context (class field initializer, module top level, parameter default)',
  'transaction-tx': 'Transaction that needs tx passed down (transaction wrapper not rewritten)',
  'non-contract': 'API outside the contract',
  signature: 'Interface signature to change (a type that is still synchronous)',
  other: 'Other',
};

const ISLAND_CATEGORY_OF = {
  constructor: 'constructor',
  getter: 'getter',
  setter: 'getter',
  'sync-hof': 'sync-callback',
  'sync-value-callback': 'sync-callback',
  'sync-transaction-callback': 'sync-callback',
  'promise-executor': 'sync-callback',
  'promise-union-return': 'sync-callback',
  generator: 'sync-context',
  'parameter-default': 'sync-context',
  'class-field-initializer': 'sync-context',
  'module-top-level': 'sync-context',
  'static-block': 'sync-context',
};

/** Labels a formatted diagnostic by why it could not be fixed mechanically. */
export function categorizeDiagnostic(diagnostic, analyzer, state) {
  if (diagnostic.code < 2000 || diagnostic.file === '') return 'syntax';
  const message = diagnostic.message;
  if (
    /Property '(dialect|inTransaction)' is missing/.test(message) ||
    /data\/types/.test(message)
  ) {
    return 'assembly';
  }
  if (
    /Property '(pragma|open|readonly|iterate|pluck|raw|columns|expand|bind)' does not exist/.test(
      message,
    )
  ) {
    return 'non-contract';
  }
  if (diagnostic.file.startsWith(analyzer.scope.coreTest) || diagnostic.file.endsWith('.d.ts'))
    return 'other';
  const info = [...analyzer.files.values()].find((candidate) => candidate.rel === diagnostic.file);
  const sf = info?.sf;
  if (sf !== undefined) {
    const start =
      diagnostic.line > 0
        ? sf.getPositionOfLineAndCharacter(diagnostic.line - 1, Math.max(0, diagnostic.column - 1))
        : 0;
    let node = ts.getTokenAtPosition(sf, start);
    // Climb to the innermost function and see whether the closure flagged it as an island.
    let current = node;
    while (current !== undefined && !isBodyFunction(current)) current = current.parent;
    if (current !== undefined) {
      const group = state.islandGroups.find((candidate) => candidate.fn === current);
      if (group !== undefined) return ISLAND_CATEGORY_OF[group.category] ?? 'sync-callback';
      // Inside a transaction that the codemod does not rewrite (identifier-passing wrappers).
      const inUnrewrittenTx = info.transactions.some(
        (entry) =>
          !entry.converted &&
          !analyzer.transactionIsRewritable(entry) &&
          entry.callback !== null &&
          node.getStart(sf) >= entry.callback.getStart(sf) &&
          node.getEnd() <= entry.callback.getEnd(),
      );
      if (inUnrewrittenTx) return 'transaction-tx';
    }
    // A signature still describing a converted function as synchronous.
    if (
      /The types returned by|same property in base type|must be the global Promise|has no call signatures|is not assignable to parameter of type '\(\) =>/.test(
        message,
      )
    ) {
      return 'signature';
    }
  }
  return 'other';
}

/**
 * Runs the rounds.
 *
 * @returns the final text per changed file, the manual list, per-round
 * counts, the declarations that turned async and the remaining diagnostics.
 */
export function runApply({
  scope,
  configPath,
  extraFiles = [],
  maxRounds = 12,
  log = () => {},
  virtual = new Map(), // in-memory sources (selftest fixtures)
  rootNames,
  diagnostics: wantDiagnostics = true,
}) {
  const overlays = new Map(virtual);
  const changedKeys = new Set();
  const manual = new Map();
  const located = new Map(); // manual key -> { node, analyzer } of the round that found it
  const rounds = [];
  const total = newStats();
  const signatures = new Map(); // declaration key -> the signature that turned async
  const fileCounts = new Map(); // file -> change counts over all rounds
  const changedFiles = new Map(); // file -> info of the round that first edited it
  const editedFiles = new Set(); // files a round actually rewrote (not the in-memory sources)
  let stoppedByLimit = true;
  let finalAnalyzer; // set when a round edited nothing: its text is the final one
  let finalState;
  // Moves every manual item found so far to the text of `next` and drops the
  // round it was found in (see `relocate`).
  let functionIndexes = new Map();
  const relocateAll = (next) => {
    functionIndexes = new Map();
    for (const [key, found] of located) {
      if (found.node === null || found.analyzer === next) continue;
      const moved = relocate(next, found.node, found.analyzer, functionIndexes);
      const item = manual.get(key);
      if (moved === null) {
        located.set(key, { node: null, analyzer: next });
        continue;
      }
      located.set(key, { node: moved, analyzer: next });
      if (item !== undefined) item.line = next.lineOf(moved.getSourceFile(), moved);
    }
  };
  const remember = (owner, node, how) => {
    const key = owner.keyOf(node);
    if (signatures.has(key)) return;
    const file = normFile(node.getSourceFile().fileName);
    signatures.set(key, {
      key,
      name: fnName(node),
      file: scope.rel(file),
      slice: scope.sliceOf(file),
      kind: how === 'signature' ? 'signature' : declarationKind(node),
      visibility: how === 'signature' ? 'signature' : visibility(node),
      line: 0,
    });
  };
  for (let round = 1; round <= maxRounds; round += 1) {
    const built = buildProgram({
      configPath,
      overlays: Object.fromEntries(overlays),
      extraFiles,
      rootNames,
    });
    const analyzer = new Analyzer(built.program, built.checker, scope);
    const state = analyzer.computeClosure(round === 1 ? {} : { changedKeys });
    if (round > 1) relocateAll(analyzer);
    const planned = planEdits(analyzer, state);
    for (const key of state.changedDecls.keys()) changedKeys.add(key);
    for (const record of state.asyncFns.values())
      if (record.changed) remember(analyzer, record.fn, 'async');
    for (const declaration of state.sigRewrites) remember(analyzer, declaration, 'signature');
    // Manual items are collected in every round: an island or an async
    // callback is only visible in the round that reaches it.
    for (const item of planned.manual) {
      const stored = addManual(manual, item, analyzer);
      located.set(stored.key, { node: item.node ?? null, analyzer });
    }
    collectClosureManual(analyzer, state, manual, located);
    addStats(total, planned.stats);
    for (const [file, set] of planned.perFile) {
      const counts = fileCounts.get(file) ?? {};
      for (const [key, value] of Object.entries(set.counts)) countBy(counts, key, value);
      fileCounts.set(file, counts);
      if (!changedFiles.has(file)) {
        changedFiles.set(file, {
          file: scope.rel(file),
          slice: scope.sliceOf(file),
          inInventory: scope.inInventory(file),
          target: scope.isTarget(file),
        });
      }
    }
    let edited = 0;
    let failed = 0;
    for (const [file, set] of planned.perFile) {
      let text;
      try {
        text = set.editSet.apply();
      } catch (error) {
        failed += 1;
        log(`  FAILED ${scope.rel(file)}: ${error.message}`);
        located.set(
          addManual(
            manual,
            {
              reason: 'transform-failed',
              file: scope.rel(file),
              slice: scope.sliceOf(file),
              line: 0,
              detail: error.message,
              advice: 'the file is left untouched; convert it by hand',
            },
            analyzer,
          ).key,
          { node: null, analyzer },
        );
        continue;
      }
      if (text === set.info.sf.text) continue;
      // Safety net: never hand out a file that does not parse.
      const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
      if (parsed.parseDiagnostics.length > 0) {
        failed += 1;
        const first = parsed.parseDiagnostics[0];
        log(`  FAILED ${scope.rel(file)}: syntax error after transform`);
        const position =
          first.start === undefined
            ? 0
            : parsed.getLineAndCharacterOfPosition(first.start).line + 1;
        located.set(
          addManual(
            manual,
            {
              reason: 'transform-failed',
              file: scope.rel(file),
              slice: scope.sliceOf(file),
              line: position,
              detail: `syntax error after transform: ${ts.flattenDiagnosticMessageText(first.messageText, ' ')}`,
              advice: 'the file is left untouched; convert it by hand',
            },
            analyzer,
          ).key,
          { node: null, analyzer },
        );
        continue;
      }
      overlays.set(file, text);
      editedFiles.add(file);
      edited += 1;
      if (process.env.CODEMOD_DEBUG === '1') {
        log(
          `  edit ${scope.rel(file)} ${JSON.stringify(set.counts)} ${set.info.sf.text.length}->${text.length}`,
        );
      }
    }
    const asyncCallbacks = state.review.filter((entry) => entry.kind === 'async-callback').length;
    rounds.push({
      round,
      edited,
      failed,
      asyncCallbacks,
      islands: state.islandGroups.length,
      ...planned.stats,
    });
    log(
      `round ${round}: ${edited} file(s) edited, ${planned.stats.awaits} await, ${planned.stats.asyncFns} async, ${planned.stats.transactions} transaction${failed > 0 ? `, ${failed} FAILED` : ''}`,
    );
    if (edited === 0) {
      stoppedByLimit = false;
      finalAnalyzer = analyzer;
      finalState = state;
      break;
    }
  }
  if (finalAnalyzer === undefined) {
    // Stopped at --max-rounds: the text of the last round was never analysed.
    const final = buildProgram({
      configPath,
      overlays: Object.fromEntries(overlays),
      extraFiles,
      rootNames,
    });
    finalAnalyzer = new Analyzer(final.program, final.checker, scope);
    finalState = finalAnalyzer.computeClosure(changedKeys.size === 0 ? {} : { changedKeys });
  }
  // The closure of the final text: islands and call sites outside the edit scope.
  // Line numbers of the changed signatures in the final text.
  for (const { sf } of finalAnalyzer.scopeSources()) {
    const visit = (node) => {
      if (isBodyFunction(node) || isSignatureOnly(node)) {
        const entry = signatures.get(finalAnalyzer.keyOf(node));
        if (entry !== undefined && entry.file === scope.rel(normFile(sf.fileName))) {
          entry.line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
  }
  const state = finalState;
  collectClosureManual(finalAnalyzer, state, manual, located);
  // Lines of the items found in an earlier round, in the final text.
  relocateAll(finalAnalyzer);
  const collected = wantDiagnostics ? collectDiagnostics(finalAnalyzer.program) : [];
  const diagnostics = collected
    .map((diagnostic) => formatDiagnostic(diagnostic, scope.root))
    .map((diagnostic) => ({
      ...diagnostic,
      file: diagnostic.file === '' ? '' : scope.rel(path.join(scope.root, diagnostic.file)),
      slice: scope.sliceOf(`${scope.root}/${diagnostic.file}`),
      category: categorizeDiagnostic(diagnostic, finalAnalyzer, state),
    }))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.code - b.code);
  return {
    overlays,
    editedFiles,
    changedKeys,
    manual: [...manual.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    rounds,
    total,
    diagnostics,
    analyzer: finalAnalyzer,
    state,
    stoppedByLimit,
    signatures: [...signatures.values()],
    changedFiles: [...changedFiles.values()].map((entry) => ({
      ...entry,
      counts: fileCounts.get(`${scope.root}/${entry.file}`) ?? {},
    })),
  };
}
