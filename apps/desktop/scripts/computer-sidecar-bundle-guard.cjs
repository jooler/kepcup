'use strict';

/**
 * computer sidecar 打包形态的静态守卫（D105 / P-B2）。
 *
 * `out/main/computer-sidecar.js` 以 `ELECTRON_RUN_AS_NODE=1` 从
 * `app.asar.unpacked/out/main/` 直接加载，Node 的 ESM 解析只从该目录向上找
 * `node_modules`——既看不到 `app.asar/out/main/chunks/` 里的 code-split chunk，
 * 也看不到 `app.asar/node_modules/` 里的裸包。它必须是自包含单文件 bundle：
 * 只允许 Node 内置模块（`node:*` 或裸名，如 `node:fs` / `fs/promises`）和
 * `electron`（主进程依赖，sidecar 当前不用，留给统一外部化口径）。
 *
 * 守卫同时被构建脚本（生成时断言）与 afterPack（产物里断言）调用，并配一条
 * 真实加载冒烟（`smokeComputerSidecarImport`）。
 */

const { builtinModules } = require('node:module');

/** asarUnpack 落点里的 sidecar 入口相对路径。 */
const COMPUTER_SIDECAR_OUTFILE = 'out/main/computer-sidecar.js';

/** 允许保留在外部 import 里的 specifier：Node 内置模块或 electron。 */
function isAllowedSidecarExternal(specifier) {
  if (specifier === 'electron') return true;
  if (specifier.startsWith('node:')) return builtinModules.includes(specifier.slice(5));
  const base = specifier.split('/')[0];
  return builtinModules.includes(specifier) || builtinModules.includes(base);
}

// 静态扫描所有能触发模块解析的 import 形态：
//   import X from '…' / import '…' / import * as X from '…' / import {…} from '…'
//   export … from '…'
//   import('…')（字面量动态 import）
//   require('…')
// 覆盖 ESM bundle 的常见输出；非字面量动态 import 无法静态防（构建/加载冒烟兜底）。
const SPECIFIER_PATTERNS = [
  /(?:^|[;\n\r])\s*import\s+(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
  /(?:^|[;\n\r])\s*export\s+[^;'"]*?\s+from\s+['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

/**
 * 找出 bundle 里所有不允许的静态/字面量模块引用（相对路径、未内联的裸包）。
 * 返回 [{ specifier, reason }]；空数组 = 自包含。
 */
function findSidecarUnresolvedImports(code) {
  const seen = new Set();
  const findings = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(code)) !== null) {
      const specifier = match[1];
      if (typeof specifier !== 'string' || specifier.length === 0) continue;
      if (isAllowedSidecarExternal(specifier)) continue;
      if (seen.has(specifier)) continue;
      seen.add(specifier);
      const relative =
        specifier.startsWith('./') ||
        specifier.startsWith('../') ||
        specifier.startsWith('/') ||
        /^[A-Za-z]:[\\/]/.test(specifier);
      findings.push({
        specifier,
        reason: relative
          ? '相对路径引用（app.asar.unpacked 下没有解出的 chunk/文件）'
          : '未内联的包依赖（app.asar.unpacked 下没有 node_modules）',
      });
    }
  }
  return findings;
}

/**
 * 断言 sidecar bundle 是自包含单文件；不满足直接抛错（构建/打包失败）。
 * 返回扫描通过的原始 code，便于调用方继续使用。
 */
function assertSelfContainedSidecarCode(code, label = COMPUTER_SIDECAR_OUTFILE) {
  if (typeof code !== 'string' || code.length === 0) {
    throw new Error(`[pack] ${label} 为空，无法校验 computer sidecar bundle。`);
  }
  const findings = findSidecarUnresolvedImports(code);
  if (findings.length > 0) {
    const detail = findings
      .map((finding) => `${finding.specifier}（${finding.reason}）`)
      .join('、');
    throw new Error(
      `[pack] ${label} 不是自包含单文件 bundle：发现未内联的依赖 ${detail}。` +
        'computer sidecar 以 ELECTRON_RUN_AS_NODE 从 app.asar.unpacked/out/main/ 加载，' +
        '只能引用 Node 内置模块；请检查 scripts/build-computer-sidecar.mjs 的内联配置。',
    );
  }
  return code;
}

module.exports = {
  COMPUTER_SIDECAR_OUTFILE,
  isAllowedSidecarExternal,
  findSidecarUnresolvedImports,
  assertSelfContainedSidecarCode,
};
