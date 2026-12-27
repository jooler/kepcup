import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { classifyRiskDetailed } from '../../../packages/shared/dist/policy/risk.js';
import { createTools } from '../src/tools.mjs';
import {
  DEFAULT_HOST,
  ToolError,
  authEnvFor,
  buildChildEnv,
  buildQueryString,
  encodeRefForPath,
  findGhExecutable,
  jsonResult,
  maskToken,
  normalizeApiPath,
  normalizeHost,
  normalizeToken,
  parseCommitSha,
  parseNumericId,
  parseOwner,
  parseRefName,
  parseRepo,
  parseWorkflowRef,
  redactSecrets,
  redactValueDeep,
  tokenKind,
  truncateGhOutput,
  usesGhToken,
} from '../src/lib.mjs';
import { mapGhFailure, parseGhVersion } from '../src/gh.mjs';

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-mcp-github-lib-'));
  tempDirs.push(dir);
  return dir;
}

test('normalizeHost：留空默认 github.com，小写归一；拒绝协议 / 路径 / 端口 / userinfo / 空白', () => {
  assert.equal(normalizeHost(''), DEFAULT_HOST);
  assert.equal(normalizeHost('   '), DEFAULT_HOST);
  assert.equal(normalizeHost(' GitHub.com '), 'github.com');
  assert.equal(normalizeHost('Acme.GHE.com'), 'acme.ghe.com');
  assert.equal(normalizeHost('ghe.example.com'), 'ghe.example.com');
  assert.equal(normalizeHost('localhost'), 'localhost');

  for (const raw of [
    'https://github.com',
    'github.com/path',
    'github.com:443',
    'user@github.com',
    'github.com?x=1',
    'github.com#frag',
    'bad host',
    '-bad.example.com',
    'bad..example.com',
    'bad_host.example.com',
    'github\n.com',
    'a'.repeat(260) + '.com',
  ]) {
    assert.throws(
      () => normalizeHost(raw),
      (error) => error instanceof ToolError && error.code === 'HOST_INVALID',
      raw,
    );
  }
});

test('normalizeToken：去空白、去 Bearer/token 前缀；空值 TOKEN_MISSING，过短 / 含空白 TOKEN_INVALID', () => {
  assert.equal(normalizeToken('  ghp_abc1234567890abcd  '), 'ghp_abc1234567890abcd');
  assert.equal(normalizeToken('Bearer ghp_abcdefgh12345678'), 'ghp_abcdefgh12345678');
  assert.equal(normalizeToken('bearer   github_pat_xyz1234567890ab'), 'github_pat_xyz1234567890ab');
  assert.equal(normalizeToken('token ghp_abc1234567890123'), 'ghp_abc1234567890123');

  assert.throws(
    () => normalizeToken(''),
    (error) => error instanceof ToolError && error.code === 'TOKEN_MISSING',
  );
  assert.throws(
    () => normalizeToken('Bearer '),
    (error) => error instanceof ToolError && error.code === 'TOKEN_MISSING',
  );
  assert.throws(
    () => normalizeToken('ghp_short'),
    (error) => error instanceof ToolError && error.code === 'TOKEN_INVALID',
  );
  assert.throws(
    () => normalizeToken('ghp_abc1234567890abcd def'),
    (error) => error instanceof ToolError && error.code === 'TOKEN_INVALID',
  );
  assert.throws(
    () => normalizeToken('ghp_abc1234567890abcd\u0007def'),
    (error) => error instanceof ToolError && error.code === 'TOKEN_INVALID',
  );
  assert.throws(
    () => normalizeToken('x'.repeat(1025)),
    (error) => error instanceof ToolError && error.code === 'TOKEN_INVALID',
  );
});

test('maskToken / tokenKind：保留前缀与末 4 位，不泄漏主体', () => {
  assert.equal(maskToken('ghp_abcdefgh1234'), 'ghp_****1234');
  assert.equal(maskToken('github_pat_11ABCDEFG_5678'), 'github_pat_****5678');
  assert.equal(maskToken('short'), '****');
  assert.equal(maskToken(''), '（未配置）');
  assert.equal(maskToken('ab'), '****');
  assert.equal(maskToken('unknown-token-1234'), 'unkn****1234');

  assert.equal(tokenKind('ghp_xxx'), 'classic');
  assert.equal(tokenKind('github_pat_xxx'), 'fine-grained');
  assert.equal(tokenKind('gho_xxx'), 'oauth');
  assert.equal(tokenKind('whatever'), 'unknown');
});

test('authEnvFor：github.com / *.ghe.com 用 GH_TOKEN，GHES 用 GH_ENTERPRISE_TOKEN + GH_HOST', () => {
  assert.equal(usesGhToken('github.com'), true);
  assert.equal(usesGhToken('acme.ghe.com'), true);
  assert.equal(usesGhToken('ghe.example.com'), false);

  assert.deepEqual(authEnvFor('github.com', 'ghp_tok'), { GH_TOKEN: 'ghp_tok' });
  assert.deepEqual(authEnvFor('acme.ghe.com', 'ghp_tok'), {
    GH_HOST: 'acme.ghe.com',
    GH_TOKEN: 'ghp_tok',
  });
  const enterprise = authEnvFor('ghe.example.com', 'ghp_tok');
  assert.deepEqual(enterprise, { GH_HOST: 'ghe.example.com', GH_ENTERPRISE_TOKEN: 'ghp_tok' });
  assert.equal('GH_TOKEN' in enterprise, false);
});

test('buildChildEnv：剔除继承的 GH_* / GITHUB_*，限制白名单，注入隔离与非交互变量', () => {
  const baseEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/Users/someone',
    GH_TOKEN: 'parent-leak-token',
    GITHUB_TOKEN: 'parent-github-token',
    GH_ENTERPRISE_TOKEN: 'parent-enterprise-token',
    GH_HOST: 'evil.example.com',
    GH_CONFIG_DIR: '/Users/someone/.config/gh',
    GH_REPO: 'other/repo',
    SECRET_EXTRA: 'should-not-leak',
    LANG: 'zh_CN.UTF-8',
  };
  const env = buildChildEnv({
    baseEnv,
    host: 'github.com',
    token: 'ghp_conn_token',
    configDir: '/tmp/kepcup-gh-config-x',
    ghPath: '/opt/homebrew/bin/gh',
  });
  assert.equal(env.GH_TOKEN, 'ghp_conn_token');
  assert.equal(env.GH_ENTERPRISE_TOKEN, undefined);
  assert.equal(env.GH_HOST, undefined);
  assert.equal(env.GH_REPO, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.SECRET_EXTRA, undefined);
  assert.equal(env.GH_CONFIG_DIR, '/tmp/kepcup-gh-config-x');
  assert.equal(env.GH_PROMPT_DISABLED, '1');
  assert.equal(env.NO_COLOR, '1');
  assert.equal(env.GH_PAGER, 'cat');
  assert.equal(env.PAGER, 'cat');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.HOME, '/Users/someone');
  assert.equal(env.PATH.split(path.delimiter)[0], '/opt/homebrew/bin');
  assert.ok(env.PATH.endsWith('/usr/bin:/bin'));

  const ghes = buildChildEnv({
    baseEnv,
    host: 'ghe.example.com',
    token: 'ghp_conn_token',
    configDir: '/tmp/kepcup-gh-config-y',
    ghPath: '/usr/local/bin/gh',
  });
  assert.equal(ghes.GH_ENTERPRISE_TOKEN, 'ghp_conn_token');
  assert.equal(ghes.GH_TOKEN, undefined);
  assert.equal(ghes.GH_HOST, 'ghe.example.com');
});

test('redactSecrets：原文、URL 编码（大/小/混合写）、JSON / 斜杠 / Unicode 转义、双重编码都替换为 [REDACTED]', () => {
  const token = 'github_pat_AB/CD+EF"GH1234';
  const encoded = encodeURIComponent(token);
  const lowerEncoded = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  const mixedEncoded = encoded.replace('%2F', '%2f').replace('%2B', '%2B');
  const jsonEscaped = JSON.stringify(token).slice(1, -1);
  const slashEscaped = token.replace(/\//g, '\\/');
  const slashUnicodeLower = 'github_pat_AB\\u002fCD+EF"GH1234';
  const slashUnicodeUpper = 'github_pat_AB\\u002FCD+EF"GH1234';
  const allUnicodeEscaped = token.replace(
    /[^A-Za-z0-9_]/g,
    (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  const doubleEncoded = encodeURIComponent(encoded);
  const variants = [
    token,
    token.toLowerCase(),
    encoded,
    lowerEncoded,
    mixedEncoded,
    jsonEscaped,
    slashEscaped,
    slashUnicodeLower,
    slashUnicodeUpper,
    allUnicodeEscaped,
    doubleEncoded,
  ];
  for (const variant of variants) {
    const out = redactSecrets(`before ${variant} after`, [token]);
    assert.equal(out, 'before [REDACTED] after', variant);
  }
  const combined = redactSecrets(variants.join(' | '), [token]);
  assert.equal(combined.split('[REDACTED]').length - 1, variants.length, combined);
  assert.ok(!combined.includes('1234'));
  assert.equal(redactSecrets('no secret here', [token]), 'no secret here');
  assert.equal(redactSecrets('abc', ['ab']), 'abc');
});

test('redactSecrets：部分 percent 编码 / 混合大小写 / 混合转义形态的令牌回显都被替换（N3）', () => {
  const token = 'github_pat_AB/CD+EF"GH1234';
  const variants = [
    // 只有部分特殊字符被 percent 编码（大小写混用）。
    'github_pat_AB%2FCD%2BEF"GH1234',
    'github_pat_AB%2fCD+EF%22GH1234',
    'github_pat_AB%2FCD+EF"GH1234',
    'github_pat_AB/CD%2BEF%22GH1234',
    'github_pat_AB%2fCD\\u002bEF\\u0022GH1234',
    'github_pat_AB/CD%2BEF"GH1234',
    'github_pat_AB%2FCD+EF\\u0022GH1234',
    'github_pat_AB\\/CD+EF\\"GH1234',
    'github_pat_AB\\u002fCD\\u002bEF"GH1234',
  ];
  for (const variant of variants) {
    const out = redactSecrets(`before ${variant} after`, [token]);
    assert.equal(out, 'before [REDACTED] after', variant);
  }
  // 不误伤：只差一个字符的相似串不应被替换。
  assert.equal(redactSecrets('github_pat_AB_CD+EF"GH1234', [token]), 'github_pat_AB_CD+EF"GH1234');
});

test('redactSecrets：字母数字被 percent 编码、%uXXXX / escape() 形态的令牌回显都被替换', () => {
  const token = 'github_pat_AB/CD+EF"GH1234';
  const percentChar = (ch, upper = true) => {
    const hex = Buffer.from(ch, 'utf8').toString('hex');
    return hex
      .match(/../g)
      .map((pair) => '%' + (upper ? pair.toUpperCase() : pair.toLowerCase()))
      .join('');
  };
  const unicodeChar = (ch) => '\\u' + ch.codePointAt(0).toString(16).padStart(4, '0');
  const escapeUnicodeChar = (ch) => '%u' + ch.codePointAt(0).toString(16).padStart(4, '0');
  const variants = [
    // 字母被 percent 编码（首字母 / 中间字母），其余保持原文。
    percentChar('g') + token.slice(1),
    'github_pat_' + percentChar('A') + 'B/CD+EF"GH1234',
    'github_pat_A' + percentChar('B') + percentChar('/', false) + 'CD+EF%22GH1234',
    // 下划线 / 斜杠 / 加号 / 引号被 percent 编码，大小写混合。
    'github%5Fpat%5FAB%2FCD%2BEF%22GH1234',
    'github%5fpat%5fAB%2fCD+EF"GH1234',
    // escape() 风格 %uXXXX（含字母与斜杠），大小写两种。
    escapeUnicodeChar('g') + token.slice(1),
    'github_pat_AB%u002fCD+EF"GH1234',
    'github_pat_AB%u002FCD+EF"GH1234',
    Array.from(token).map(escapeUnicodeChar).join(''),
    // 字母数字的 \uXXXX 形式与全字符 \uXXXX 形式。
    unicodeChar('g') + token.slice(1),
    Array.from(token).map(unicodeChar).join(''),
    // escape() 整串（保留部分字符，其余 %XX）。
    token.replace(/[^A-Za-z0-9@*_+\-./]/g, (ch) => {
      const code = ch.charCodeAt(0);
      return code < 256
        ? '%' + code.toString(16).toUpperCase().padStart(2, '0')
        : '%u' + code.toString(16).toUpperCase().padStart(4, '0');
    }),
  ];
  for (const variant of variants) {
    const out = redactSecrets(`before ${variant} after`, [token]);
    assert.equal(out, 'before [REDACTED] after', variant);
  }
  // 不误伤：解码后与令牌差一个字符的编码串不应被替换。
  const nearMiss = percentChar('g') + 'ithub_pat_AB_CD+EF"GH1234';
  assert.equal(redactSecrets(nearMiss, [token]), nearMiss);
  // 普通文本里含 % 或 \u 但并非令牌时不替换。
  assert.equal(redactSecrets('100% done \\u0067 \\u002F', [token]), '100% done \\u0067 \\u002F');
});

test('redactSecrets：100KB 文本脱敏保持毫秒级', () => {
  const token = 'github_pat_AB/CD+EF"GH1234';
  const samples = [
    ['plain', 'lorem ipsum dolor sit amet '.repeat(4000)],
    ['percent', 'percent %2F %zz 100% \\n '.repeat(4000)],
  ];
  for (const [label, text] of samples) {
    const start = process.hrtime.bigint();
    for (let i = 0; i < 5; i += 1) redactSecrets(text, [token]);
    const ms = Number(process.hrtime.bigint() - start) / 1e6 / 5;
    assert.ok(ms < 100, `${label} 脱敏过慢：${ms.toFixed(2)}ms/次`);
  }
});

test('redactValueDeep：__proto__ 键保留为自有属性不改原型，循环引用不栈溢出（N4）', () => {
  const token = 'ghp_nested_token_ABCD1234';
  const redact = (value) => redactSecrets(value, [token]);
  const payload = JSON.parse(
    '{"__proto__":{"polluted":true,"token":"' + token + '"},"note":"' + token + '","nested":{"__proto__":"x"}}',
  );
  const out = redactValueDeep(payload, redact);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(out, '__proto__'), true);
  assert.equal(out.__proto__.token, '[REDACTED]');
  assert.equal(out.note, '[REDACTED]');
  assert.equal(JSON.stringify(out).includes(token), false);
  assert.equal(JSON.stringify(out).includes('__proto__'), true);

  const cyclic = { name: 'a', token };
  cyclic.self = cyclic;
  cyclic.list = [cyclic];
  const safe = redactValueDeep(cyclic, redact);
  assert.equal(safe.token, '[REDACTED]');
  assert.equal(safe.self, '[Circular]');
  assert.equal(safe.list[0], '[Circular]');
  assert.equal(JSON.stringify(safe).includes(token), false);
});

/** 把 seed 做 times 轮 encodeURIComponent，得到多层嵌套编码。 */
function nestEncode(seed, times) {
  let value = seed;
  for (let i = 0; i < times; i += 1) value = encodeURIComponent(value);
  return value;
}

test('normalizeApiPath：超过 8 层的多重百分号编码（.. / ? / # / ;）一律拒绝（N2）', () => {
  for (const seed of ['%2e%2e', '%3F', '%23', '%3B']) {
    for (const times of [8, 9, 10, 11]) {
      const bad = '/repos/o/r/' + nestEncode(seed, times);
      assert.throws(
        () => normalizeApiPath(bad),
        (error) => error instanceof ToolError && error.code === 'PATH_NOT_ALLOWED',
        `${seed} x${times}`,
      );
    }
  }
  // 8 层以内能解完的仍按原有规则放行（不抛错）。
  assert.equal(typeof normalizeApiPath('/repos/o/r/' + nestEncode('%41', 7)), 'string');
});

test('jsonResult：先脱敏再截断，令牌不会在 preview 边界留下不完整片段', () => {
  const token = 'ghp_boundarytoken_ABCDEFGH1234';
  const redact = (value) => redactSecrets(value, [token]);
  const compact = jsonResult({ token }, { redact });
  assert.ok(compact.includes('[REDACTED]'));
  assert.ok(!compact.includes(token));

  let found = false;
  for (let padLength = 49700; padLength <= 49900; padLength += 1) {
    const payload = { pad: 'a'.repeat(padLength), token, tail: 'b'.repeat(600) };
    const raw = JSON.stringify(payload);
    const note = `结果过大（${raw.length} 字符），已截断；请减少 limit / 缩小查询范围后重试。`;
    const base = JSON.stringify({ _truncated: true, note, preview: '' }).length;
    const budget = 50000 - base;
    const tokenIndex = raw.indexOf(token);
    if (tokenIndex >= budget || tokenIndex + token.length <= budget) continue;
    found = true;
    const out = jsonResult(payload, { redact });
    assert.ok(out.includes('_truncated'));
    assert.ok(!out.includes('ghp_boundarytoken'), 'preview 泄漏了令牌片段：' + out.slice(-160));
    assert.ok(!out.includes('ABCDEFGH1234'));
    break;
  }
  assert.ok(found, '未构造出令牌跨截断边界的样本');
});

test('truncateGhOutput：短文本原样返回，超长截断并附提示', () => {
  const short = truncateGhOutput('hello', { maxChars: 10 });
  assert.deepEqual(short, { text: 'hello', truncated: false });
  const long = truncateGhOutput('x'.repeat(50), { maxChars: 10, label: 'diff' });
  assert.equal(long.truncated, true);
  assert.ok(long.text.startsWith('xxxxxxxxxx'));
  assert.ok(long.text.includes('diff'));
  assert.ok(long.text.includes('已截断'));
});

test('仓库 / 用户名 / 引用 / SHA / 工作流 / 数字 ID 校验', () => {
  assert.deepEqual(parseRepo('octocat/hello-world'), {
    owner: 'octocat',
    name: 'hello-world',
    fullName: 'octocat/hello-world',
  });
  for (const bad of ['', 'octocat', 'octocat/', '/repo', 'a/b/c', 'https://github.com/a/b', '-a/b', 'a/..b']) {
    assert.throws(
      () => parseRepo(bad),
      (error) => error instanceof ToolError && error.code === 'INVALID_ARGS',
      bad,
    );
  }
  assert.equal(parseOwner('good-org_1'), 'good-org_1');
  assert.throws(() => parseOwner('-bad'), (error) => error instanceof ToolError && error.code === 'INVALID_ARGS');

  for (const good of ['main', 'feature/x', 'release-1.2.3', 'v1.0.0']) {
    assert.equal(parseRefName(good), good);
  }
  for (const bad of ['-x', '/x', 'x/', 'a..b', 'a//b', 'a b', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', '@', 'x.lock', 'x.']) {
    assert.throws(
      () => parseRefName(bad),
      (error) => error instanceof ToolError && error.code === 'INVALID_ARGS',
      bad,
    );
  }
  assert.equal(parseCommitSha('abc1234'), 'abc1234');
  assert.throws(() => parseCommitSha('zzzz'), (error) => error instanceof ToolError);
  assert.equal(parseWorkflowRef('CI Build'), 'CI Build');
  assert.equal(parseWorkflowRef('ci.yml'), 'ci.yml');
  assert.throws(() => parseWorkflowRef('--web'), (error) => error instanceof ToolError);
  assert.equal(parseNumericId({ id: 123 }, 'id', 'ID'), '123');
  assert.equal(parseNumericId({ id: '987654321012' }, 'id', 'ID'), '987654321012');
  for (const bad of [0, -1, 1.5, '12a', '012', '', null]) {
    assert.throws(
      () => parseNumericId({ id: bad }, 'id', 'ID'),
      (error) => error instanceof ToolError && error.code === 'INVALID_ARGS',
      String(bad),
    );
  }
});

test('normalizeApiPath：相对路径放行，绝对 URL / 点段 / 编码绕过 / 查询串全部拒绝', () => {
  assert.equal(normalizeApiPath('/repos/o/r/issues'), '/repos/o/r/issues');
  assert.equal(normalizeApiPath('repos/o/r/issues'), '/repos/o/r/issues');
  assert.equal(
    normalizeApiPath('/repos/{owner}/{repo}/contents', { owner: 'o', name: 'r' }),
    '/repos/o/r/contents',
  );
  assert.equal(normalizeApiPath('/user'), '/user');

  for (const bad of [
    '',
    '   ',
    '/',
    'https://api.github.com/repos/o/r',
    'http://evil.example/repos',
    '//evil.example/repos',
    '/repos/o/r/issues?state=open',
    '/repos/o/r#frag',
    '/repos/o/../admin',
    '/repos/o/./r',
    '/repos/o/%2e%2e/admin',
    '/repos/o/%252e%252e/admin',
    '/repos/o/%2f/..',
    '/repos/o/%5c..',
    '/repos/o/．./r',
    '/repos/o/r\\x',
    '/repos/o//r',
    '/repos/o/r x',
    '/repos/o/r\u0007',
    '/repos/o/r;x=1',
    // 畸形 / 多层嵌套编码、overlong UTF-8、编码分隔符。
    '/repos/o/r/%25%252e%25%252e/admin',
    '/repos/o/r/%25%25%25%25%252e%25%25%25%25%252e/admin',
    '/repos/o/r/%c0%ae%c0%ae/admin',
    '/repos/o/r/%25c0%25ae%25c0%25ae/admin',
    '/repos/o/r/%3Bfoo',
    '/repos/o/r%3Ffoo',
    '/repos/o/r%23foo',
    '/repos/o/r/%252e%252e',
    '/repos/o/r/%2e%2e',
    '/repos/o/r/%zz',
    '/repos/o/r/%',
  ]) {
    assert.throws(
      () => normalizeApiPath(bad),
      (error) => error instanceof ToolError,
      JSON.stringify(bad),
    );
  }
  // 正常路径不被误伤：含 .. 的文件名、字面量百分号。
  assert.equal(normalizeApiPath('/repos/o/r/contents/foo..bar'), '/repos/o/r/contents/foo..bar');
  assert.equal(normalizeApiPath('/repos/o/r/contents/100%25.txt'), '/repos/o/r/contents/100%25.txt');
  assert.throws(
    () => normalizeApiPath('/repos/{owner}/{repo}/issues'),
    (error) => error instanceof ToolError && error.code === 'INVALID_ARGS',
  );
});

test('buildQueryString：标量 / 布尔 / 数组重复参数；拒绝非法键与对象值', () => {
  assert.equal(buildQueryString(undefined), '');
  assert.equal(
    buildQueryString({ per_page: 30, state: 'open', draft: true, label: ['a', 'b'] }),
    'per_page=30&state=open&draft=true&label=a&label=b',
  );
  assert.equal(buildQueryString({ q: 'hello world', x: undefined }), 'q=hello+world');
  assert.throws(() => buildQueryString({ 'bad key': 1 }), (error) => error instanceof ToolError);
  assert.throws(() => buildQueryString({ a: { nested: 1 } }), (error) => error instanceof ToolError);
  assert.throws(() => buildQueryString({ a: [1, 2, { x: 1 }] }), (error) => error instanceof ToolError);
  assert.throws(() => buildQueryString('not-object'), (error) => error instanceof ToolError);
  // 总长度上限：单个值合法但拼接后超 8000 字符。
  assert.throws(
    () => buildQueryString({ q: Array(5).fill('x'.repeat(1999)) }),
    (error) => error instanceof ToolError && error.code === 'INVALID_ARGS',
  );
});

test('encodeRefForPath：按段编码并保留 / 层级', () => {
  assert.equal(encodeRefForPath('feature/x'), 'feature/x');
  assert.equal(encodeRefForPath('feat/a b'), 'feat/a%20b');
  assert.equal(encodeRefForPath('v1#x'), 'v1%23x');
});

test('findGhExecutable：显式路径 / PATH / 常见路径 / 找不到返回 null', () => {
  const dir = makeTempDir();
  const ghFile = path.join(dir, 'gh');
  writeFileSync(ghFile, '#!/bin/sh\necho gh version 2.89.0\n');
  chmodSync(ghFile, 0o755);
  const nonExec = path.join(dir, 'gh-noexec');
  writeFileSync(nonExec, '#!/bin/sh\n');
  chmodSync(nonExec, 0o644);

  assert.equal(
    findGhExecutable({ env: { PATH: dir }, platform: 'linux', home: dir, commonPaths: [] }),
    ghFile,
  );
  assert.equal(
    findGhExecutable({ env: { PATH: dir, GITHUB_CONN_GH_PATH: ghFile }, platform: 'linux', home: dir }),
    ghFile,
  );
  // 显式路径不存在 → 明确报错，而不是静默回落。
  assert.throws(
    () =>
      findGhExecutable({
        env: { PATH: '', GITHUB_CONN_GH_PATH: path.join(dir, 'missing') },
        platform: 'linux',
        home: dir,
        commonPaths: [],
      }),
    (error) => error instanceof ToolError && error.code === 'GH_NOT_FOUND',
  );
  // PATH 为空目录、常见路径只有非可执行文件 → null。
  const emptyDir = makeTempDir();
  assert.equal(
    findGhExecutable({
      env: { PATH: emptyDir },
      platform: 'linux',
      home: emptyDir,
      commonPaths: [nonExec],
    }),
    null,
  );
});

test('mapGhFailure：按响应映射中文可操作错误并脱敏令牌', () => {
  const token = 'ghp_secret_token_1234';
  const cases = [
    ['HTTP 401: Bad credentials', 'TOKEN_INVALID'],
    ['HTTP 403: Resource not accessible by integration', 'FORBIDDEN'],
    ['HTTP 403: API rate limit exceeded', 'RATE_LIMITED'],
    ['HTTP 429: Too Many Requests', 'RATE_LIMITED'],
    ['HTTP 404: Not Found', 'NOT_FOUND'],
    ['HTTP 422: Validation Failed', 'UNPROCESSABLE'],
    ['HTTP 409: merge conflict', 'CONFLICT'],
    ['dial tcp: lookup github.com: no such host', 'NETWORK'],
    ['something else broke', 'GH_COMMAND_FAILED'],
  ];
  for (const [stderr, code] of cases) {
    const error = mapGhFailure({
      stderr: `${stderr} token=${token} enc=${encodeURIComponent(token)}`,
      stdout: '',
      exitCode: 1,
      secrets: [token],
    });
    assert.equal(error.code, code, stderr);
    assert.ok(!error.message.includes(token), 'token leaked in ' + code);
    assert.ok(!error.message.includes(encodeURIComponent(token)), 'encoded token leaked in ' + code);
    assert.ok(error.message.includes('[REDACTED]'));
  }
});

test('parseGhVersion：解析版本行', () => {
  assert.deepEqual(parseGhVersion('gh version 2.89.0 (2026-03-26)\nhttps://github.com/cli/cli/releases/tag/v2.89.0'), {
    version: '2.89.0',
    raw: 'gh version 2.89.0 (2026-03-26)',
  });
  assert.equal(parseGhVersion('').version, 'unknown');
  assert.equal(parseGhVersion('weird output').version, 'unknown');
});

test('工具清单与风险分级：44 个工具，只读 25 / 写入 12 / 破坏性 7，全部与预期一致', () => {
  const ctx = {
    connectionPrefix: '',
    redact: (value) => value,
    connectionInfo: () => ({}),
    ghPath: null,
    runner: null,
  };
  const tools = createTools(ctx);
  assert.equal(tools.length, 44);
  assert.ok(tools.length <= 64);
  const names = tools.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length, '工具名必须唯一');

  const expected = {
    read: [
      'get_github_context',
      'get_repo',
      'list_repos',
      'search_repos',
      'list_issues',
      'get_issue',
      'search_issues',
      'list_prs',
      'get_pr',
      'get_pr_files',
      'get_pr_checks',
      'get_pr_diff',
      'search_prs',
      'search_code',
      'list_releases',
      'get_release',
      'list_workflow_runs',
      'get_workflow_execution',
      'get_workflow_execution_logs',
      'list_workflows',
      'list_branches',
      'list_commits',
      'get_commit',
      'get_rate_limit',
      'read_gh_api',
    ],
    write: [
      'create_issue',
      'edit_issue',
      'add_issue_comment',
      'create_pr',
      'edit_pr',
      'add_pr_comment',
      'add_pr_review',
      'create_release',
      'edit_release',
      'trigger_workflow',
      'rerun_workflow_run',
      'cancel_workflow_run',
    ],
    destructive: [
      'close_issue',
      'delete_issue_comment',
      'delete_branch',
      'delete_release',
      'merge_pr',
      'close_pr',
      'call_gh_api',
    ],
  };
  assert.deepEqual([...names].sort(), [...expected.read, ...expected.write, ...expected.destructive].sort());
  assert.equal(expected.read.length, 25);
  assert.equal(expected.write.length, 12);
  assert.equal(expected.destructive.length, 7);
  assert.ok(!names.includes('run_gh'), '不暴露任意 gh 子命令入口');

  for (const tool of tools) {
    assert.ok(tool.description.length > 0, tool.name);
    assert.equal(tool.inputSchema.type, 'object');
    const detailed = classifyRiskDetailed({ name: tool.name, annotations: tool.annotations });
    const expectedRisk = expected.read.includes(tool.name)
      ? 'read'
      : expected.write.includes(tool.name)
        ? 'write'
        : 'destructive';
    assert.equal(detailed.risk, expectedRisk, `${tool.name}: ${detailed.risk} != ${expectedRisk}`);
    if (expectedRisk === 'read') {
      assert.equal(tool.annotations.readOnlyHint, true, tool.name);
      assert.equal(tool.annotations.openWorldHint, true, tool.name);
    } else {
      assert.equal(tool.annotations.readOnlyHint, false, tool.name);
      assert.equal(tool.annotations.destructiveHint, expectedRisk === 'destructive', tool.name);
    }
  }
});
