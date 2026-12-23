import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(repoRoot, 'scripts/check-large-files.mjs');
const STAGED_LIMIT = '4096';
const PUSH_LIMIT = '8192';
const tempDirs = [];

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} 失败：${result.stderr}`);
  return result.stdout.trim();
}

function makeTempRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-large-files-'));
  tempDirs.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  return dir;
}

function writeFile(dir, filePath, content) {
  const abs = path.join(dir, filePath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function commitAdded(dir, filePath, content, message) {
  writeFile(dir, filePath, content);
  git(dir, 'add', filePath);
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

function runScript(dir, args, options = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: dir,
    encoding: 'utf8',
    input: options.input,
    env: { ...process.env, ...options.env },
  });
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test('--staged：暂存区的超限普通 blob 被拒绝，且支持绕过', () => {
  const dir = makeTempRepo();
  commitAdded(dir, 'README.md', 'base\n', 'base');
  writeFile(dir, 'assets/big.bin', Buffer.alloc(10_000, 1));
  git(dir, 'add', 'assets/big.bin');

  const blocked = runScript(dir, ['--staged'], {
    env: { CHECK_LARGE_FILES_STAGED_LIMIT_BYTES: STAGED_LIMIT },
  });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /assets\/big\.bin/);
  assert.match(blocked.stderr, /git lfs track/);

  const skipped = runScript(dir, ['--staged'], {
    env: {
      CHECK_LARGE_FILES_STAGED_LIMIT_BYTES: STAGED_LIMIT,
      SKIP_LARGE_FILE_CHECK: '1',
    },
  });
  assert.equal(skipped.status, 0);

  git(dir, 'reset', '-q', 'HEAD');
  writeFile(dir, 'small.txt', 'ok\n');
  git(dir, 'add', 'small.txt');
  const passed = runScript(dir, ['--staged'], {
    env: { CHECK_LARGE_FILES_STAGED_LIMIT_BYTES: STAGED_LIMIT },
  });
  assert.equal(passed.status, 0);
  assert.match(passed.stdout, /未发现/);
});

test('--push：扫描待推范围历史（含已删除的中间提交）并支持基线排除', () => {
  const dir = makeTempRepo();
  const base = commitAdded(dir, 'base.txt', 'base\n', 'base');
  const mid = commitAdded(dir, 'gen/big.bin', Buffer.alloc(10_000, 2), 'add big');
  git(dir, 'rm', '-q', 'gen/big.bin');
  git(dir, 'commit', '-q', '-m', 'remove big');
  const head = git(dir, 'rev-parse', 'HEAD');
  assert.notEqual(mid, head);

  const blocked = runScript(dir, ['--push'], {
    input: `refs/heads/main ${head} refs/heads/main ${base}\n`,
    env: { CHECK_LARGE_FILES_PUSH_LIMIT_BYTES: PUSH_LIMIT },
  });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /gen\/big\.bin/);
  assert.match(blocked.stderr, /100 MB/);

  const alreadyPushed = runScript(dir, ['--push'], {
    input: `refs/heads/main ${head} refs/heads/main ${head}\n`,
    env: { CHECK_LARGE_FILES_PUSH_LIMIT_BYTES: PUSH_LIMIT },
  });
  assert.equal(alreadyPushed.status, 0);

  const deletion = runScript(dir, ['--push'], {
    input: `(delete) ${'0'.repeat(40)} refs/heads/old ${base}\n`,
    env: { CHECK_LARGE_FILES_PUSH_LIMIT_BYTES: PUSH_LIMIT },
  });
  assert.equal(deletion.status, 0);

  const skipped = runScript(dir, ['--push'], {
    input: `refs/heads/main ${head} refs/heads/main ${base}\n`,
    env: {
      CHECK_LARGE_FILES_PUSH_LIMIT_BYTES: PUSH_LIMIT,
      SKIP_LARGE_FILE_CHECK: '1',
    },
  });
  assert.equal(skipped.status, 0);
});

test('--ci：按基准范围检查，基准缺失或为零时退化为全历史', () => {
  const dir = makeTempRepo();
  const base = commitAdded(dir, 'base.txt', 'base\n', 'base');
  commitAdded(dir, 'gen/big.bin', Buffer.alloc(10_000, 3), 'add big');
  git(dir, 'rm', '-q', 'gen/big.bin');
  git(dir, 'commit', '-q', '-m', 'remove big');

  const env = { CHECK_LARGE_FILES_PUSH_LIMIT_BYTES: PUSH_LIMIT };
  const blocked = runScript(dir, ['--ci', '--base', base], { env });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /gen\/big\.bin/);

  const envBase = runScript(dir, ['--ci'], {
    env: { ...env, CHECK_LARGE_FILES_CI_BASE: base },
  });
  assert.equal(envBase.status, 1);

  const zeroBase = runScript(dir, ['--ci'], {
    env: { ...env, CHECK_LARGE_FILES_CI_BASE: '0'.repeat(40) },
  });
  assert.equal(zeroBase.status, 1);

  // 基准就在 HEAD 时范围为空；绕过环境变量在 CI 模式不生效
  const empty = runScript(dir, ['--ci', '--base', 'HEAD'], { env });
  assert.equal(empty.status, 0);
  const noBypass = runScript(dir, ['--ci', '--base', base], {
    env: { ...env, SKIP_LARGE_FILE_CHECK: '1' },
  });
  assert.equal(noBypass.status, 1);
});

test(
  'hooks：在临时仓库中实际执行 .githooks/pre-commit 与 pre-push',
  { skip: process.platform === 'win32' ? 'Windows 下 Node 进程默认无 POSIX sh' : false },
  () => {
    const dir = makeTempRepo();
    mkdirSync(path.join(dir, '.githooks'), { recursive: true });
    mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    for (const hook of ['pre-commit', 'pre-push']) {
      const dest = path.join(dir, '.githooks', hook);
      copyFileSync(path.join(repoRoot, '.githooks', hook), dest);
      chmodSync(dest, 0o755);
    }
    copyFileSync(scriptPath, path.join(dir, 'scripts/check-large-files.mjs'));

    const base = commitAdded(dir, 'base.txt', 'base\n', 'base');
    writeFile(dir, 'assets/big.bin', Buffer.alloc(10_000, 4));
    git(dir, 'add', 'assets/big.bin');
    const commitBlocked = spawnSync('sh', ['.githooks/pre-commit'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, CHECK_LARGE_FILES_STAGED_LIMIT_BYTES: STAGED_LIMIT },
    });
    assert.equal(commitBlocked.status, 1);
    assert.match(commitBlocked.stderr, /assets\/big\.bin/);

    const commitSkipped = spawnSync('sh', ['.githooks/pre-commit'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        CHECK_LARGE_FILES_STAGED_LIMIT_BYTES: STAGED_LIMIT,
        SKIP_LARGE_FILE_CHECK: '1',
      },
    });
    assert.equal(commitSkipped.status, 0);

    git(dir, 'reset', '-q', 'HEAD');
    rmSync(path.join(dir, 'assets/big.bin'));
    const mid = commitAdded(dir, 'gen/big.bin', Buffer.alloc(10_000, 5), 'add big');
    const head = mid;
    const remote = path.join(dir, 'remote.git');
    git(dir, 'init', '-q', '--bare', remote);
    git(dir, 'remote', 'add', 'origin', remote);
    const pushBlocked = spawnSync('sh', ['.githooks/pre-push', 'origin', remote], {
      cwd: dir,
      encoding: 'utf8',
      input: `refs/heads/main ${head} refs/heads/main ${base}\n`,
      env: { ...process.env, CHECK_LARGE_FILES_PUSH_LIMIT_BYTES: PUSH_LIMIT },
    });
    assert.equal(pushBlocked.status, 1);
    assert.match(pushBlocked.stderr, /gen\/big\.bin/);

    const pushSkipped = spawnSync('sh', ['.githooks/pre-push', 'origin', remote], {
      cwd: dir,
      encoding: 'utf8',
      input: `refs/heads/main ${head} refs/heads/main ${base}\n`,
      env: {
        ...process.env,
        CHECK_LARGE_FILES_PUSH_LIMIT_BYTES: PUSH_LIMIT,
        SKIP_LARGE_FILE_CHECK: '1',
      },
    });
    assert.equal(pushSkipped.status, 0);
  },
);
