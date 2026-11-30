#!/usr/bin/env node
/**
 * KepCup 阿里云运维 MCPB launcher.
 *
 * The bundle needs a Python 3.12 interpreter, but hard-coding
 * `UV_PYTHON_INSTALL_DIR` makes uv ignore its own managed Python installations and
 * the user's PATH. This launcher resolves the runtime first:
 *
 *   1. if KepCup's environment manager installed Python 3.12.11, point uv at it;
 *   2. otherwise let uv search its managed installations and PATH (its default);
 *   3. if no 3.12 exists, print an actionable error to stderr and exit 2.
 *
 * It then replaces itself with `uv run ...` using inherited stdio, so MCP's JSON-RPC
 * stream is untouched. No output is written to stdout by this script.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const bundleDir = path.dirname(here);
const exe = process.platform === 'win32' ? '.exe' : '';
const kepcupHome = path.join(os.homedir(), '.kepcup');
const kepcupPythonDir = path.join(kepcupHome, 'toolchains', 'python', '3.12.11');

function pathDirs() {
  const dirs = (process.env.PATH ?? process.env.Path ?? '')
    .split(path.delimiter)
    .filter((entry) => entry.trim().length > 0);
  const extra =
    process.platform === 'win32'
      ? [path.join(os.homedir(), '.local', 'bin')]
      : [
          '/opt/homebrew/bin',
          '/usr/local/bin',
          path.join(os.homedir(), '.local', 'bin'),
          path.join(os.homedir(), '.cargo', 'bin'),
        ];
  for (const dir of extra) {
    if (!dirs.includes(dir) && existsSync(dir)) dirs.push(dir);
  }
  return dirs;
}

function findUv() {
  const direct = process.env.KEPCUP_UV_PATH;
  if (direct !== undefined && direct.length > 0 && existsSync(direct)) return direct;
  const root = path.join(kepcupHome, 'toolchains', 'uv');
  if (existsSync(root)) {
    // Layouts seen in the wild: {root}/{version}/uv and {root}/{version}/bin/uv.
    for (const entry of readdirSync(root).sort().reverse()) {
      for (const candidate of [
        path.join(root, entry, `uv${exe}`),
        path.join(root, entry, 'bin', `uv${exe}`),
      ]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
      }
    }
  }
  for (const dir of pathDirs()) {
    const candidate = path.join(dir, `uv${exe}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function hasKepcupPython() {
  return existsSync(
    process.platform === 'win32'
      ? path.join(kepcupPythonDir, 'python.exe')
      : path.join(kepcupPythonDir, 'bin', 'python3.12'),
  );
}

function fail(message) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(2);
}

const uv = findUv();
if (uv === null) {
  fail(
    '缺少 uv。请先在 KepCup「设置 → 环境」安装 uv，或从 https://docs.astral.sh/uv/ 安装后重试。',
  );
}

const env = { ...process.env };
// Only pin the KepCup toolchain when it actually exists; otherwise leave uv free to
// find its own managed Python (the default install location) or PATH.
if (hasKepcupPython()) {
  env.UV_PYTHON_INSTALL_DIR = kepcupPythonDir;
} else {
  delete env.UV_PYTHON_INSTALL_DIR;
}
// Never silently download a Python runtime during an MCP handshake (the host gives
// the server 15 s to answer initialize). A missing interpreter is reported as an
// actionable error instead.
env.UV_PYTHON_DOWNLOADS = 'never';

const found = spawnSync(uv, ['python', 'find', '3.12'], {
  env,
  encoding: 'utf8',
  timeout: 10_000,
});
if (found.status !== 0) {
  fail(
    '需要 Python 3.12（插件依赖为 cp312 轮子）。请先在 KepCup「设置 → 环境」安装 Python 3.12，' +
      '或在终端执行 `uv python install 3.12` 后重试。',
  );
}

const args = [
  'run',
  '--no-project',
  '--offline',
  '--no-index',
  '--find-links',
  path.join(bundleDir, 'wheels'),
  '--python',
  '3.12',
  '--with-requirements',
  path.join(bundleDir, 'requirements.txt'),
  path.join(here, 'main.py'),
];

const child = spawn(uv, args, { stdio: 'inherit', env });
const forward = (signal) => {
  try {
    child.kill(signal);
  } catch {
    // The child may already be gone.
  }
};
process.on('SIGTERM', () => forward('SIGTERM'));
process.on('SIGINT', () => forward('SIGINT'));
child.on('error', (error) => fail(`无法启动 Python 服务：${error.message}`));
child.on('exit', (code, signal) => {
  process.exit(signal !== null ? 1 : (code ?? 1));
});
