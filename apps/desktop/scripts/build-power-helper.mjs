#!/usr/bin/env node

/**
 * 构建 macOS 电源特权 helper（docs/design/70-macos-power-helper.md）。
 *
 *   node scripts/build-power-helper.mjs [--arch arm64|x64 ...] [--force] [--out <dir>] [--no-sign]
 *
 * 源码：macos/PowerHelper/main.swift（Swift，无第三方依赖，固定白名单动作）。
 * 产物：resources/power-helper/darwin-<arch>/kepcup-power-helper
 *       （electron-builder mac.extraResources → Contents/Resources/power-helper/）。
 *
 * 签名：钥匙串里有 Developer ID Application 身份时立即用 hardened runtime 签名
 * （identifier 固定为 app.kepcup.power-helper，与安装时主进程的 Team ID 校验对齐）；
 * 没有身份（本地未签名构建）时只警告，产物仅本机开发验证可用——electron-builder.yml
 * 的 mac.signIgnore 跳过对它的重签，最终由 pack-hooks.cjs 的 afterSign 校验签名与
 * TeamID（正式签名包缺签名直接失败）。
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.dirname(scriptDir);
const sourcePath = path.join(appDir, 'macos', 'PowerHelper', 'main.swift');
const defaultOutRoot = path.join(appDir, 'resources', 'power-helper');

export const POWER_HELPER_BINARY_NAME = 'kepcup-power-helper';
export const POWER_HELPER_CODE_IDENTIFIER = 'app.kepcup.power-helper';
export const POWER_HELPER_MIN_MACOS = '12.0';

function log(message) {
  console.log(`[power-helper] ${message}`);
}

function warn(message) {
  console.warn(`[power-helper] ${message}`);
}

function parseArgs(argv) {
  const options = { arches: [], force: false, out: null, sign: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') {
      options.force = true;
    } else if (arg === '--no-sign') {
      options.sign = false;
    } else if (arg === '--arch') {
      const value = argv[i + 1];
      if (value !== 'arm64' && value !== 'x64') {
        throw new Error('--arch 只支持 arm64 或 x64');
      }
      options.arches.push(value);
      i += 1;
    } else if (arg === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value.length === 0) throw new Error('--out 需要目录路径');
      options.out = path.resolve(value);
      i += 1;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (options.arches.length === 0) options.arches.push(process.arch === 'x64' ? 'x64' : 'arm64');
  return options;
}

/** 钥匙串里的 Developer ID Application 身份（全名）。与 build-share-extension.mjs 同一规则。 */
function developerIdIdentities() {
  const result = spawnSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
    encoding: 'utf8',
  });
  if (result.status !== 0) return [];
  const names = [];
  for (const line of (result.stdout ?? '').split('\n')) {
    if (!line.includes('Developer ID Application')) continue;
    const match = /"([^"]+)"/.exec(line);
    if (match) names.push(match[1]);
  }
  return names;
}

function signingIdentity() {
  const explicit = (process.env.KEPCUP_POWER_HELPER_SIGN_IDENTITY ?? '').trim();
  if (explicit.length > 0) return explicit;
  const identities = developerIdIdentities();
  const teamFilter = (
    process.env.KEPCUP_POWER_HELPER_TEAM_ID ??
    process.env.KEPCUP_APPLE_TEAM_ID ??
    ''
  ).trim();
  if (teamFilter.length > 0) {
    const matched = identities.filter((name) => name.includes(`(${teamFilter})`));
    if (matched.length === 0) {
      warn(`钥匙串里没有 TeamID ${teamFilter} 的 Developer ID 身份——helper 不签名。`);
      return null;
    }
    return matched[0];
  }
  const cscName = (process.env.CSC_NAME ?? '').trim();
  if (cscName.length > 0) {
    const match = identities.find((name) => name.includes(cscName));
    return match ?? cscName;
  }
  return identities[0] ?? null;
}

function signHelper(binaryPath) {
  const identity = signingIdentity();
  if (identity === null) {
    warn('钥匙串里没有 Developer ID Application 身份——helper 未签名（仅本地验证可用）。');
    return;
  }
  log(`codesign ${identity}`);
  execFileSync(
    '/usr/bin/codesign',
    [
      '--force',
      '--sign',
      identity,
      '--identifier',
      POWER_HELPER_CODE_IDENTIFIER,
      '--options',
      'runtime',
      '--timestamp',
      binaryPath,
    ],
    { stdio: 'inherit' },
  );
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', binaryPath], { stdio: 'inherit' });
}

function outputPathFor(options, arch) {
  if (options.out === null) {
    return path.join(defaultOutRoot, `darwin-${arch}`, POWER_HELPER_BINARY_NAME);
  }
  return options.arches.length === 1
    ? path.join(options.out, POWER_HELPER_BINARY_NAME)
    : path.join(options.out, `darwin-${arch}`, POWER_HELPER_BINARY_NAME);
}

function isUpToDate(sourceMtimeMs, targetPath) {
  try {
    const targetStat = fs.statSync(targetPath);
    return targetStat.size > 0 && targetStat.mtimeMs >= sourceMtimeMs;
  } catch {
    return false;
  }
}

function buildArch(arch, options, sourceMtimeMs) {
  const target = outputPathFor(options, arch);
  if (!options.force && isUpToDate(sourceMtimeMs, target)) {
    log(`已是最新：${path.relative(appDir, target)}`);
    return target;
  }
  const swiftArch = arch === 'x64' ? 'x86_64' : 'arm64';
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `kepcup-power-helper-${arch}-`));
  const compiled = path.join(tempDir, POWER_HELPER_BINARY_NAME);
  try {
    log(`swiftc ${swiftArch} → ${path.relative(appDir, target)}`);
    const result = spawnSync(
      '/usr/bin/swiftc',
      [
        '-O',
        '-swift-version',
        '5',
        '-target',
        `${swiftArch}-apple-macos${POWER_HELPER_MIN_MACOS}`,
        '-o',
        compiled,
        sourcePath,
      ],
      { encoding: 'utf8' },
    );
    if (result.error) {
      throw new Error(`swiftc 启动失败：${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(`swiftc 编译失败：${(result.stderr || result.stdout || '').trim()}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(compiled, target);
    fs.chmodSync(target, 0o755);
    if (options.sign) {
      signHelper(target);
    } else {
      warn('--no-sign：跳过 helper 签名（仅测试 / 本地临时产物）。');
    }
    log(`产出 ${path.relative(appDir, target)}`);
    return target;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function main() {
  if (process.platform !== 'darwin') {
    throw new Error('电源 helper 只能在 macOS 上构建（需要 swiftc 与 macOS SDK）');
  }
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`缺少源码：${sourcePath}`);
  }
  const options = parseArgs(process.argv.slice(2));
  const sourceMtimeMs = fs.statSync(sourcePath).mtimeMs;
  const outputs = [];
  for (const arch of options.arches) {
    outputs.push(buildArch(arch, options, sourceMtimeMs));
  }
  console.log(JSON.stringify({ outputs }, null, 2));
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
