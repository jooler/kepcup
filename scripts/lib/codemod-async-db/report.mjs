/**
 * Reports of the codemod: the read-only `plan`, the `manifest.json` /
 * `manual.md` of `apply`, and the coarse count of call sites outside
 * `packages/core/src`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CORE_SRC, SLICE_ORDER, sliceLabel } from './constants.mjs';
import {
  ISLAND_ADVICE,
  Analyzer,
  declarationKind,
  fnName,
  nameNodeOf,
  normFile,
  visibility,
} from './analysis.mjs';
import { buildProgram } from './program.mjs';
import {
  DIAGNOSTIC_CATEGORIES,
  MANUAL_HEADINGS,
  addManual,
  collectClosureManual,
} from './runner.mjs';
import { planEdits } from './transform.mjs';

/** Directories whose call sites are counted for the public signature surface. */
export const EXTERNAL_ROOTS = [
  'packages/core/test',
  'apps/server/src',
  'apps/desktop/src',
  'packages/testkit/src',
];

export function countBy(target, key, amount = 1) {
  // Own property only: a category called `constructor` must not hit the prototype.
  target[key] = (Object.hasOwn(target, key) ? target[key] : 0) + amount;
  return target;
}

const table = (cells) =>
  cells.map((cell) => String(cell).replace(/\|/g, '\\|').replace(/\n/g, ' '));

export function markdownTable(headers, rows) {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${table(row).join(' | ')} |`),
  ].join('\n');
}

/** DB usage of one file, by API and shape. */
export function dbSummary(info, scope) {
  const out = {
    file: info.rel,
    slice: sliceLabel(scope, info.file),
    inInventory: info.inInventory,
    prepare: info.prepares,
    chained: { get: 0, all: 0, run: 0 },
    variable: { get: 0, all: 0, run: 0 },
    exec: 0,
    close: 0,
    transaction: {
      iife: 0,
      iifeImmediate: 0,
      assigned: 0,
      assignedImmediate: 0,
      identifier: 0,
      other: 0,
    },
    immediate: 0,
    nonContract: info.nonContract.map((member) => ({
      line: member.line,
      member: member.member,
      kind: member.kind,
    })),
    namedParams: info.namedParams.map((named) => named.line),
    openCalls: info.openCalls.map((open) => ({ line: open.line, kind: open.kind })),
    typeRefs: info.typeRefs.map(
      (reference) =>
        reference.getSourceFile().getLineAndCharacterOfPosition(reference.getStart()).line + 1,
    ),
    heuristic: 0,
  };
  for (const call of info.dbCalls) {
    if (call.kind.startsWith('stmt-')) {
      const member = call.kind.slice('stmt-'.length);
      countBy(call.chained ? out.chained : out.variable, member);
    } else if (call.kind === 'exec' || call.kind === 'close') out[call.kind] += 1;
    else if (call.kind === 'transaction') {
      if (!call.inline) countBy(out.transaction, 'identifier');
      else if (call.form === 'iife')
        countBy(out.transaction, call.mode === 'immediate' ? 'iifeImmediate' : 'iife');
      else if (call.form === 'assigned')
        countBy(out.transaction, call.mode === 'immediate' ? 'assignedImmediate' : 'assigned');
      else countBy(out.transaction, 'other');
      if (call.mode === 'immediate') out.immediate += 1;
    }
    if (call.heuristic === true || call.via === 'heuristic') out.heuristic += 1;
  }
  out.chainedTotal = out.chained.get + out.chained.all + out.chained.run;
  out.variableTotal = out.variable.get + out.variable.all + out.variable.run;
  out.transactionTotal = Object.values(out.transaction).reduce((sum, value) => sum + value, 0);
  return out;
}

/** Whether a file touches the database at all (as opposed to merely importing the handle type). */
function dbTouching(summary, info) {
  return (
    summary.prepare +
      summary.exec +
      summary.close +
      summary.transactionTotal +
      summary.nonContract.length >
      0 ||
    summary.chainedTotal + summary.variableTotal > 0 ||
    info.namedParams.length + info.openCalls.length > 0
  );
}

function lineOf(analyzer, node) {
  const sf = node.getSourceFile();
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/** Coarse count (rg, by name) of call sites of `names` under each external root. */
export function countExternalCalls(names, repo, roots = EXTERNAL_ROOTS) {
  const sorted = [...names].sort();
  const counts = new Map(sorted.map((name) => [name, {}]));
  if (sorted.length === 0) return { counts, dirs: roots, method: 'none' };
  const pattern = `\\b(${sorted.join('|')})\\s*\\(`;
  let method = 'rg';
  for (const dir of roots) {
    const absolute = path.join(repo, dir);
    if (!fs.existsSync(absolute)) continue;
    const result = spawnSync(
      'rg',
      [
        '-o',
        '--no-filename',
        '--no-line-number',
        '-r',
        '$1',
        '-g',
        '*.ts',
        '-g',
        '!**/node_modules/**',
        '-e',
        pattern,
        absolute,
      ],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    );
    if (result.error !== undefined || result.status > 1) {
      method = 'unavailable';
      continue;
    }
    for (const line of result.stdout.split('\n')) {
      const hit = counts.get(line.trim());
      if (hit !== undefined) countBy(hit, dir);
    }
  }
  return { counts, dirs: roots, method };
}

/**
 * The read-only plan: DB usage per file and slice, transactions with the
 * calls their callbacks make, sync islands and the public signatures that
 * turn async.
 */
export function buildPlanReport(analyzer, state, scope, { targets = [] } = {}) {
  const files = [];
  const transactions = [];
  const bySlice = {};
  const sliceOf = (file) => sliceLabel(scope, file);
  const bumpSlice = (slice, key, amount = 1) => countBy((bySlice[slice] ??= {}), key, amount);
  for (const info of analyzer.files.values()) {
    if (!info.coreSrc || info.exempt || info.sf === undefined) continue;
    const summary = dbSummary(info, scope);
    summary.target = info.target;
    files.push(summary);
    const slice = sliceOf(info.file);
    if (!dbTouching(summary, info)) continue;
    bumpSlice(slice, 'files');
    bumpSlice(slice, 'prepare', summary.prepare);
    bumpSlice(slice, 'chained', summary.chainedTotal);
    bumpSlice(slice, 'variable', summary.variableTotal);
    bumpSlice(slice, 'exec', summary.exec);
    bumpSlice(slice, 'transaction', summary.transactionTotal);
    bumpSlice(slice, 'immediate', summary.immediate);
    bumpSlice(slice, 'nonContract', summary.nonContract.length);
    bumpSlice(slice, 'namedParams', summary.namedParams.length);
    bumpSlice(slice, 'openCalls', summary.openCalls.length);
    bumpSlice(slice, 'heuristic', summary.heuristic);
    for (const entry of info.transactions) {
      transactions.push({
        file: info.rel,
        slice,
        line: entry.line,
        method: fnName(analyzer.enclosingFunction(entry.node)),
        receiver: entry.receiver.getText(info.sf),
        form: entry.converted ? 'converted' : entry.form,
        inline: entry.inline,
        mode: entry.mode,
        rewritable: analyzer.transactionIsRewritable(entry),
        issues: entry.issues,
      });
    }
  }
  const txByName = new Map(transactions.map((entry) => [`${entry.file}:${entry.line}`, entry]));
  // Non-DB calls inside each transaction callback, with the slice they reach.
  let crossSliceTransactions = 0;
  const crossSliceEdges = {};
  // What the transaction callbacks call: database work of their own class, or of another service.
  const callbackCoupling = { transactions: 0, ownMethodsOnly: 0, anotherService: 0 };
  for (const group of state.txCallbackCalls) {
    const entry = txByName.get(`${scope.rel(group.file)}:${group.entry.line}`);
    if (entry === undefined) continue;
    entry.method = group.method;
    entry.callbackCalls = group.calls.map((call) => ({
      line: call.line,
      text: call.text,
      calleeFile: call.calleeFile,
      calleeSlice: call.calleeSlice,
      affinity: call.affinity,
      dbReaching: call.dbReaching,
      crossSlice: call.calleeSlice !== null && call.calleeSlice !== entry.slice,
      converted: call.converted,
      awaitedByCodemod: call.awaited,
    }));
    // Calls that run database work on the callee's own handle: the callback
    // must hand `tx` to them (the contract binds only `tx` to the transaction).
    entry.dbCalls = entry.callbackCalls.filter((call) => call.dbReaching);
    entry.crossSlice =
      entry.crossSlice ||
      entry.dbCalls.some((call) => call.calleeSlice !== null && call.calleeSlice !== entry.slice);
    if (entry.dbCalls.length > 0) {
      callbackCoupling.transactions += 1;
      if (entry.dbCalls.some((call) => call.affinity === 'service'))
        callbackCoupling.anotherService += 1;
      else callbackCoupling.ownMethodsOnly += 1;
    }
    entry.crossSlice = entry.callbackCalls.some((call) => call.crossSlice);
    if (entry.crossSlice) {
      crossSliceTransactions += 1;
      for (const call of entry.callbackCalls) {
        if (call.crossSlice) countBy(crossSliceEdges, `${entry.slice} → ${call.calleeSlice}`);
      }
    }
  }
  // Sync islands.
  const islands = state.islandGroups.map((group) => {
    const first = group.calls[0];
    const info = analyzer.fileOf(normFile(first.call.getSourceFile().fileName));
    return {
      file: info.rel,
      slice: sliceOf(info.file),
      line: analyzer.lineOf(info.sf, first.call),
      function: fnName(group.fn),
      category: group.category,
      detail: group.detail,
      advice: ISLAND_ADVICE[group.category] ?? '',
      calls: group.calls.map((island) => ({
        line: analyzer.lineOf(info.sf, island.call),
        text: island.call.expression.getText().slice(0, 100),
        via: island.why,
      })),
    };
  });
  // Signatures that turn async, and their public surface.
  const signatures = [];
  const seen = new Set();
  const push = (node, how) => {
    const info = analyzer.fileOf(normFile(node.getSourceFile().fileName));
    const named = nameNodeOf(node);
    const key = `${info.rel}:${named?.getText() ?? ''}:${how}`;
    if (seen.has(key)) return;
    seen.add(key);
    signatures.push({
      file: info.rel,
      slice: sliceOf(info.file),
      line: lineOf(analyzer, node),
      name: named?.getText() ?? '<anon>',
      kind: declarationKind(node),
      how,
      visibility: how === 'signature' ? 'signature' : visibility(node),
    });
  };
  for (const record of state.asyncFns.values()) if (record.changed) push(record.fn, 'async');
  for (const declaration of state.sigRewrites) push(declaration, 'signature');
  const publicNames = new Set(
    signatures
      .filter((entry) => entry.visibility === 'exported' || entry.visibility === 'public')
      .map((entry) => entry.name),
  );
  const external = countExternalCalls(publicNames, scope.root);
  for (const entry of signatures) entry.external = external.counts.get(entry.name) ?? {};
  // Per directory, every public name counted once (signatures sharing a name share their call sites).
  const externalTotal = {};
  const externalNames = {};
  for (const [name, counts] of external.counts) {
    for (const [dir, count] of Object.entries(counts)) {
      countBy(externalTotal, dir, count);
      externalNames[dir] ??= new Set();
      externalNames[dir].add(name);
    }
  }
  return {
    files,
    bySlice,
    transactions,
    crossSlice: { transactions: crossSliceTransactions, edges: crossSliceEdges },
    callbackCoupling: {
      ...callbackCoupling,
      crossSlice: crossSliceTransactions,
      bySlice: transactions
        .filter((entry) => entry.dbCalls !== undefined && entry.dbCalls.length > 0)
        .reduce((acc, entry) => countBy(acc, entry.slice), {}),
    },
    islands,
    signatures,
    externalCallCount: { method: external.method, roots: external.dirs },
    // Coarse upper bound: counts every `name(` under a directory, whatever object it is called on.
    externalCallSites: {
      byDir: externalTotal,
      namesByDir: Object.fromEntries(
        Object.entries(externalNames).map(([dir, names]) => [dir, names.size]),
      ),
    },
    totals: {
      files: Object.values(bySlice).reduce((sum, row) => sum + (row.files ?? 0), 0),
      coreFiles: files.length,
      prepare: files.reduce((sum, file) => sum + file.prepare, 0),
      chained: files.reduce((sum, file) => sum + file.chainedTotal, 0),
      variable: files.reduce((sum, file) => sum + file.variableTotal, 0),
      exec: files.reduce((sum, file) => sum + file.exec, 0),
      transactions: transactions.length,
      immediate: transactions.filter((entry) => entry.mode === 'immediate').length,
      islands: islands.length,
      signatures: signatures.length,
      publicSignatures: [...publicNames].length,
      heuristic: files.reduce((sum, file) => sum + file.heuristic, 0),
    },
    targets,
  };
}

export function renderPlanMarkdown(report) {
  const lines = [];
  lines.push('# Async DB codemod · plan', '');
  const t = report.totals;
  lines.push(
    `Read-only analysis of \`${CORE_SRC}\` (exempt files excluded). DB calls are located by type; "heuristic" marks an untyped receiver matched by name.`,
    '',
  );
  lines.push('## Totals by slice', '');
  lines.push(
    markdownTable(
      [
        'slice',
        'DB files',
        'prepare',
        'chained get/all/run',
        'variable statements',
        'exec',
        'transaction',
        '.immediate()',
        'non-contract',
        'named params',
        'open db',
        'heuristic',
      ],
      SLICE_ORDER.map((slice) => {
        const row = report.bySlice[slice] ?? {};
        return [
          slice,
          row.files ?? 0,
          row.prepare ?? 0,
          row.chained ?? 0,
          row.variable ?? 0,
          row.exec ?? 0,
          row.transaction ?? 0,
          row.immediate ?? 0,
          row.nonContract ?? 0,
          row.namedParams ?? 0,
          row.openCalls ?? 0,
          row.heuristic ?? 0,
        ];
      }).concat([
        [
          'all',
          t.files,
          t.prepare,
          t.chained,
          t.variable,
          t.exec,
          t.transactions,
          t.immediate,
          report.files.reduce((s, f) => s + f.nonContract.length, 0),
          report.files.reduce((s, f) => s + f.namedParams.length, 0),
          report.files.reduce((s, f) => s + f.openCalls.length, 0),
          t.heuristic,
        ],
      ]),
    ),
    '',
  );
  const forms = {
    iife: 0,
    iifeImmediate: 0,
    assigned: 0,
    assignedImmediate: 0,
    identifier: 0,
    other: 0,
  };
  for (const file of report.files)
    for (const [form, count] of Object.entries(file.transaction)) forms[form] += count;
  lines.push(
    `Transactions: ${t.transactions} in total — IIFE ${forms.iife}, chained \`.immediate()\` ${forms.iifeImmediate}, assigned to a local ${forms.assigned + forms.assignedImmediate} (of which \`.immediate()\` ${forms.assignedImmediate}), callback passed by identifier ${forms.identifier}, other ${forms.other}.`,
    '',
  );
  lines.push(
    `Signatures that turn async: ${t.signatures} (${t.publicSignatures} public names). Outside call sites, counted by name with \`${report.externalCallCount.method}\` (an upper bound: every \`name(\` matches, whatever object it is called on): ${Object.entries(
      report.externalCallSites.byDir,
    )
      .map(
        ([dir, count]) => `\`${dir}\` ${count} (${report.externalCallSites.namesByDir[dir]} names)`,
      )
      .join(', ')}.`,
    '',
  );
  const coupling = report.callbackCoupling;
  lines.push(`Sync islands: ${t.islands} functions.`, '');
  lines.push(
    `Transaction callbacks that call a method doing database work (not just their handle): ${coupling.transactions} of ${t.transactions} transactions; ${coupling.anotherService} call a method of another service, ${coupling.ownMethodsOnly} only their own class's methods. Each needs \`tx\` handed to those methods by hand: on the contract only \`tx\` is bound to the transaction. ${coupling.crossSlice} reach another slice (\`->\`): such a callback can become async only once the callee is converted too, and the other way round a still-synchronous better-sqlite3 callback COMMITs before a converted callee finishes.`,
    '',
  );
  lines.push('## Transactions and the calls their callbacks make', '');
  lines.push(
    '`->` marks a call into another slice: with directory slices that callee has to be converted before the transaction can be.',
    '',
  );
  lines.push(
    markdownTable(
      ['file:line', 'method', 'slice', 'form', 'mode', 'rewritable', 'callback calls'],
      report.transactions.map((entry) => [
        `${entry.file.replace(`${CORE_SRC}/`, '')}:${entry.line}`,
        entry.method ?? '<module>',
        entry.slice,
        entry.form,
        entry.mode,
        entry.rewritable
          ? 'yes'
          : `no (${(entry.issues ?? []).join(', ') || 'identifier callback'})`,
        (entry.dbCalls ?? [])
          .map(
            (call) =>
              `${call.line}${call.crossSlice ? ' ->' : ''} ${call.text}${call.affinity === 'service' ? ` @${(call.calleeFile ?? '').replace(`${CORE_SRC}/`, '')}` : ''}`,
          )
          .join('<br>') || '—',
      ]),
    ),
    '',
  );
  if (Object.keys(report.crossSlice.edges).length > 0) {
    lines.push('Cross-slice edges (transaction slice → callee slice):', '');
    lines.push(
      markdownTable(
        ['edge', 'calls'],
        Object.entries(report.crossSlice.edges)
          .sort((a, b) => b[1] - a[1])
          .map(([edge, count]) => [edge, count]),
      ),
      '',
    );
  }
  lines.push('## Sync islands', '');
  const byCategory = new Map();
  for (const island of report.islands) {
    const list = byCategory.get(island.category) ?? [];
    list.push(island);
    byCategory.set(island.category, list);
  }
  for (const [category, list] of [...byCategory.entries()].sort(
    (a, b) => b[1].length - a[1].length,
  )) {
    lines.push(`### ${category} (${list.length})`, '');
    if (list[0].advice) lines.push(`Suggested fix: ${list[0].advice}`, '');
    lines.push(
      markdownTable(
        ['file:line', 'function', 'slice', 'detail', 'calls'],
        list.map((island) => [
          `${island.file.replace(`${CORE_SRC}/`, '')}:${island.line}`,
          island.function,
          island.slice,
          island.detail.slice(0, 110),
          island.calls.map((call) => `${call.line} ${call.text}`).join('<br>'),
        ]),
      ),
      '',
    );
  }
  lines.push('## Per-file DB usage', '');
  lines.push(
    markdownTable(
      [
        'file',
        'slice',
        'prepare',
        'chained',
        'variable',
        'exec',
        'tx',
        'imm',
        'non-contract',
        'named',
        'open',
      ],
      report.files
        .filter(
          (file) =>
            file.prepare +
              file.exec +
              file.transactionTotal +
              file.nonContract.length +
              file.openCalls.length +
              file.namedParams.length >
            0,
        )
        .map((file) => [
          file.file.replace(`${CORE_SRC}/`, ''),
          file.slice,
          file.prepare,
          file.chainedTotal,
          file.variableTotal,
          file.exec,
          file.transactionTotal,
          file.immediate,
          file.nonContract.map((member) => `${member.line} ${member.member}`).join('<br>') || '',
          file.namedParams.join(',') || '',
          file.openCalls.map((open) => `${open.line} ${open.kind}`).join('<br>') || '',
        ]),
    ),
    '',
  );
  lines.push('## Public signatures that turn async', '');
  const publicSignatures = report.signatures.filter(
    (entry) => entry.visibility === 'exported' || entry.visibility === 'public',
  );
  const top = [...publicSignatures]
    .map((entry) => ({
      ...entry,
      outside: Object.values(entry.external).reduce((sum, count) => sum + count, 0),
    }))
    .sort((a, b) => b.outside - a.outside);
  lines.push(
    `${publicSignatures.length} public names; full list with per-directory counts in \`plan.json\`. Top by outside call sites:`,
    '',
  );
  lines.push(
    markdownTable(
      ['name', 'file', 'kind', ...EXTERNAL_ROOTS],
      top
        .slice(0, 60)
        .map((entry) => [
          entry.name,
          `${entry.file.replace(`${CORE_SRC}/`, '')}:${entry.line}`,
          entry.kind,
          ...EXTERNAL_ROOTS.map((dir) => entry.external[dir] ?? 0),
        ]),
    ),
    '',
  );
  return `${lines.join('\n')}\n`;
}

/** Writes the plan (JSON + Markdown) and returns the report. */
export function planCommand({ scope, configPath, outDir, extraFiles = [], targets = [] }) {
  const built = buildProgram({ configPath, extraFiles });
  const analyzer = new Analyzer(built.program, built.checker, scope);
  const state = analyzer.computeClosure();
  const report = buildPlanReport(analyzer, state, scope, { targets });
  const planned = planEdits(analyzer, state);
  const manual = new Map();
  for (const item of planned.manual) addManual(manual, item, analyzer);
  collectClosureManual(analyzer, state, manual);
  report.manual = [...manual.values()];
  report.round1Estimate = planned.stats;
  if (outDir !== undefined) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'plan.json'), `${JSON.stringify(report, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, 'plan.md'), renderPlanMarkdown(report));
  }
  return { report, analyzer };
}

/** `manual.md`: items grouped by reason, then file. */
export function renderManualMarkdown(manual, { title = 'Manual work' } = {}) {
  const lines = [`# ${title}`, ''];
  const byReason = new Map();
  for (const item of manual) {
    const list = byReason.get(item.reason) ?? [];
    list.push(item);
    byReason.set(item.reason, list);
  }
  const order = Object.keys(MANUAL_HEADINGS);
  const reasons = [...byReason.keys()].sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
  lines.push(`${manual.length} items in ${reasons.length} categories.`, '');
  for (const reason of reasons) {
    const items = byReason
      .get(reason)
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    lines.push(`## ${MANUAL_HEADINGS[reason] ?? reason} (${items.length})`, '');
    if (reason === 'sync-island') {
      const categories = new Map();
      for (const item of items) countBy(categories, item.category);
      lines.push(
        `By category: ${[...categories.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([category, count]) => `${category} ${count}`)
          .join(', ')}.`,
        '',
      );
    }
    let currentFile = null;
    for (const item of items) {
      if (item.file !== currentFile) {
        currentFile = item.file;
        lines.push(`### ${currentFile} (${item.slice})`, '');
      }
      const where = item.line > 0 ? `${currentFile}:${item.line}` : currentFile;
      const who = item.function !== undefined ? ` **${item.function}**` : '';
      lines.push(`- \`${where}\`${who} — ${item.detail}`);
      if (item.advice) lines.push(`  - Advice: ${item.advice}`);
      if (item.calls !== undefined && item.calls.length > 1) {
        lines.push(`  - calls: ${item.calls.map((call) => `\`${call}\``).join(', ')}`);
      }
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

/** Remaining diagnostics of `apply`, counted by slice and category. */
export function summarizeDiagnostics(diagnostics) {
  const byCategory = {};
  const bySlice = {};
  const byFile = {};
  const byCode = {};
  const files = new Set();
  for (const diagnostic of diagnostics) {
    countBy(byCategory, diagnostic.category);
    countBy(bySlice, diagnostic.slice);
    countBy(byFile, diagnostic.file);
    countBy(byCode, `TS${diagnostic.code}`);
    files.add(diagnostic.file);
  }
  return {
    total: diagnostics.length,
    files: files.size,
    byCategory,
    bySlice,
    byCode,
    topFiles: Object.entries(byFile)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 25)
      .map(([file, count]) => ({ file, count })),
    bySliceCategory: Object.fromEntries(
      Object.keys(bySlice).map((slice) => [
        slice,
        Object.fromEntries(
          Object.entries(
            diagnostics
              .filter((diagnostic) => diagnostic.slice === slice)
              .reduce((acc, diagnostic) => countBy(acc, diagnostic.category), {}),
          ).sort((a, b) => b[1] - a[1]),
        ),
      ]),
    ),
  };
}

export function renderDiagnosticsMarkdown(diagnostics, summary, { limit = 3 } = {}) {
  const lines = [
    '# Remaining diagnostics after apply',
    '',
    `${summary.total} errors in ${summary.files} files.`,
    '',
  ];
  lines.push('## By category', '');
  lines.push(
    markdownTable(
      ['category', 'count', ...SLICE_ORDER, 'ext/other'],
      Object.entries(summary.byCategory)
        .sort((a, b) => b[1] - a[1])
        .map(([category, count]) => [
          category,
          count,
          ...SLICE_ORDER.map((slice) => summary.bySliceCategory[slice]?.[category] ?? 0),
          count -
            SLICE_ORDER.reduce(
              (sum, slice) => sum + (summary.bySliceCategory[slice]?.[category] ?? 0),
              0,
            ),
        ]),
    ),
    '',
  );
  for (const [category, label] of Object.entries(DIAGNOSTIC_CATEGORIES)) {
    const items = diagnostics.filter((diagnostic) => diagnostic.category === category);
    if (items.length === 0) continue;
    lines.push(`## ${category} — ${label} (${items.length})`, '');
    const byFile = new Map();
    for (const item of items) {
      const list = byFile.get(item.file) ?? [];
      list.push(item);
      byFile.set(item.file, list);
    }
    for (const [file, list] of [...byFile.entries()].sort((a, b) => b[1].length - a[1].length)) {
      lines.push(`### ${file} (${list.length})`, '');
      for (const item of list.slice(0, limit)) {
        lines.push(`- \`${file}:${item.line}\` TS${item.code}: ${item.message.slice(0, 260)}`);
      }
      if (list.length > limit) lines.push(`- … ${list.length - limit} more`);
      lines.push('');
    }
  }
  return `${lines.join('\n')}\n`;
}
