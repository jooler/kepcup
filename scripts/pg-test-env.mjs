#!/usr/bin/env node
/**
 * PostgreSQL test-environment self-check (core dual-database P0). Prints the
 * effective test-database connection string, whether psql is available, the
 * server version (`select version()`) and the versions of the vector / pg_trgm
 * extensions. Exit code 1 with hints when the server cannot be reached, psql is
 * missing, or either extension is absent.
 *
 * The logic lives in packages/testkit/src/pg-test-db.ts (DSN resolution, psql
 * executor): that file only depends on Node built-ins and loads directly through
 * Node's built-in type stripping (Node >= 22.18, same as
 * packages/testkit/bin/fake-acp-agent.mjs), so no build step or npm dependency
 * is needed.
 *
 * Usage: node scripts/pg-test-env.mjs [--json]
 *   --json  stdout carries exactly one line, the JSON report (also on failure,
 *           exit code 1)
 * The password of the connection string is masked in both modes.
 */
const TAG = '[pg-test-env]';
const HELPER = '../packages/testkit/src/pg-test-db.ts';
const EXTENSIONS = ['vector', 'pg_trgm'];
const HINTS = [
  '需要一个 PostgreSQL 16+ 实例，并预装 pgvector 与 pg_trgm；用 KEPCUP_TEST_PG_DSN 指向它（未设置时用默认的本地测试库）。',
  '在该库里执行一次：CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm;',
  '确认 psql 客户端在 PATH 上（/opt/homebrew/bin、/usr/local/bin、/usr/bin 也会自动查找）。',
];

const args = process.argv.slice(2);
const json = args.includes('--json');
const unknown = args.filter((arg) => arg !== '--json');
if (unknown.length > 0) {
  console.error(
    `${TAG} 未知参数：${unknown.join(' ')}\n用法：node scripts/pg-test-env.mjs [--json]`,
  );
  process.exitCode = 2;
} else {
  const report = await main();
  if (json) {
    console.log(JSON.stringify(report));
  } else {
    // Success goes to stdout, failure to stderr, so a caller can tell them
    // apart with `2>/dev/null`.
    (report.ok ? console.log : console.error)(formatText(report));
  }
  if (!report.ok) process.exitCode = 1;
}

async function main() {
  let pg;
  try {
    pg = await import(HELPER);
  } catch (error) {
    return failure(
      { dsn: null, dsnSource: null, psql: null },
      null,
      {},
      `无法加载 PG 测试 helper（需要 Node ≥ 22.18）：${error.message}`,
      [],
    );
  }
  const env = await pg.checkPgTestEnv();
  const base = {
    dsn: pg.redactPgDsn(env.dsn),
    dsnSource: env.required ? 'env' : 'default',
    psql: pg.findPsql() ?? null,
  };
  if (!env.available) return failure(base, null, {}, env.reason, []);

  const exec = pg.createPsqlExecutor(env.dsn);
  try {
    const [{ rows: serverRows }, { rows: extensionRows }] = await Promise.all([
      exec.query('select version() as version'),
      exec.query(
        `select extname, extversion from pg_extension where extname in ('vector', 'pg_trgm') order by extname`,
      ),
    ]);
    const serverVersion = serverRows[0]?.version ?? null;
    const extensions = Object.fromEntries(
      extensionRows.map((row) => [String(row.extname), String(row.extversion)]),
    );
    const missing = EXTENSIONS.filter((name) => !(name in extensions));
    if (missing.length > 0) {
      return failure(
        base,
        serverVersion,
        extensions,
        `测试库缺少扩展：${missing.join(', ')}`,
        missing,
      );
    }
    return { ok: true, ...base, serverVersion, extensions };
  } catch (error) {
    return failure(base, null, {}, error.message, []);
  }
}

function failure(base, serverVersion, extensions, error, missingExtensions) {
  return { ok: false, ...base, serverVersion, extensions, error, missingExtensions, hints: HINTS };
}

function formatText(report) {
  const source =
    report.dsnSource === 'env'
      ? '环境变量 KEPCUP_TEST_PG_DSN'
      : report.dsnSource === 'default'
        ? '默认值'
        : '（未知）';
  const lines = [
    `PG 测试环境自检：${report.ok ? '通过' : '未通过'}`,
    `  连接串   ${report.dsn ?? '（未知）'}（来源：${source}，密码已打码）`,
    `  psql     ${report.psql ?? '未找到'}`,
  ];
  if (report.serverVersion !== null) lines.push(`  服务器   ${report.serverVersion}`);
  const installed = Object.entries(report.extensions).map(
    ([name, version]) => `${name} ${version}`,
  );
  lines.push(`  扩展     ${installed.length > 0 ? installed.join(', ') : '无'}`);
  if (!report.ok) {
    lines.push(
      `  原因     ${report.error}`,
      '修复提示：',
      ...report.hints.map((hint) => `  - ${hint}`),
    );
  }
  return lines.join('\n');
}
