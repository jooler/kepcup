import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * D145 M2（P0-1 审查修正）：PI_BUNDLED_NODE 置位**时机**契约。
 *
 * pi 的 config.js 在模块体内捕获 `isBundledNode`（`getCodemodeWorkerSpecifier`
 * 读捕获值）——运行期置位无效，必须在 pi 任何模块体求值**之前**置位。置位点 =
 * apps/desktop core-entry 的第一条 import（`pi-bundled-node-flag.ts`），且在
 * dist.mjs 的 esbuild 里标 external 并原样拷到 bundle 同目录（stdio-proxy 先例）：
 * external 保留为 import 语句才能排在 external 的 pi 依赖之前——内联进 bundle 的
 * 模块体（再靠源码顺序）仍会晚于 external 的 pi 模块体求值。本文件锁两类契约：
 *
 * ① 时序（node 子进程，真实 pi dist）：import pi 之后置位 → specifier undefined
 *    （顺序敏感）；先置位再 import → data: URL。
 * ② 打包序（最小 esbuild bundle，同 dist.mjs 形态：flag external + 原样拷贝、
 *    pi external）：bundle 输出落在路径含 `app.asar` 的目录（flag 模块的打包态
 *    判定即 import.meta.url 含 app.asar——bundle 后全部模块共享 bundle URL），
 *    node 子进程断言 data: URL；flag 置后的同款 bundle 断言 undefined（防退化）。
 *    真机安装包冒烟保持手工项。
 */

const repoDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const piAgentDir = realpathSync(
  path.join(repoDir, 'packages/core/node_modules/@earendil-works/pi-coding-agent'),
);
const piConfigPath = path.join(piAgentDir, 'dist', 'config.js');
const codemodeWorkerChunk = path.join(piAgentDir, 'dist', 'bundle', 'chunks', 'codemode-worker.js');
const codemodeWorkerEntry = path.join(piAgentDir, 'dist', 'codemode-worker.js');
const flagModuleSource = path.join(repoDir, 'apps/desktop/src/core-entry/pi-bundled-node-flag.ts');

/**
 * pi 的 bundled-node worker 入口（npm dist 不发布；dist.mjs §3c 预拷）。测试把
 * 自带 bundle chunk 拷到 pi 读取的位置——幂等，与 dist.mjs 同源同内容。
 */
function ensureCodemodeWorkerEntry(): void {
  expect(existsSync(codemodeWorkerChunk)).toBe(true);
  if (!existsSync(codemodeWorkerEntry)) copyFileSync(codemodeWorkerChunk, codemodeWorkerEntry);
}

function runNode(scriptPath: string, env: Record<string, string> = {}): string {
  const result = spawnSync(process.execPath, [scriptPath], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
  if (result.status !== 0) {
    throw new Error(`subprocess failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

describe('PI_BUNDLED_NODE flag timing contract (D145 M2 P0-1)', () => {
  it('setting the flag after importing pi does NOT flip the worker specifier (order-sensitive)', () => {
    ensureCodemodeWorkerEntry();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-pi-flag-'));
    try {
      const script = path.join(dir, 'late.mjs');
      // 与「引擎 bootstrap 置位」等价的错误时序：pi 模块体已求值，捕获已完成。
      writeFileSync(
        script,
        [
          `const cfg = await import(${JSON.stringify(pathToFileURL(piConfigPath).href)})`,
          '  .then((module) => module);',
          'globalThis.PI_BUNDLED_NODE = true;',
          'const spec = cfg.getCodemodeWorkerSpecifier();',
          "console.log('SPEC:' + (spec === undefined ? 'undefined' : String(spec.protocol)));",
        ].join('\n'),
      );
      const out = runNode(script);
      expect(out.trim()).toBe('SPEC:undefined');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 60_000);

  it('setting the flag before importing pi yields the in-memory data: URL worker', () => {
    ensureCodemodeWorkerEntry();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-pi-flag-'));
    try {
      const script = path.join(dir, 'early.mjs');
      writeFileSync(
        script,
        [
          'globalThis.PI_BUNDLED_NODE = true;',
          `const cfg = await import(${JSON.stringify(pathToFileURL(piConfigPath).href)});`,
          'const spec = cfg.getCodemodeWorkerSpecifier();',
          "console.log('SPEC:' + (spec instanceof URL ? String(spec.protocol) : 'undefined'));",
        ].join('\n'),
      );
      const out = runNode(script);
      expect(out.trim()).toBe('SPEC:data:');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 60_000);

  it('minimal esbuild bundle (dist.mjs shape: flag external first, pi external after) yields the data: URL', () => {
    ensureCodemodeWorkerEntry();
    expect(existsSync(flagModuleSource)).toBe(true);
    // esbuild 是 apps/desktop 的依赖（core 不直接依赖）：经 createRequire 以
    // desktop 的解析上下文取用。
    const desktopRequire = createRequire(path.join(repoDir, 'apps/desktop/package.json'));
    const esbuild = desktopRequire('esbuild') as {
      buildSync(options: {
        entryPoints: string[];
        bundle: boolean;
        platform: string;
        format: string;
        target: string;
        outfile: string;
        external: string[];
        logLevel: string;
      }): { errors: unknown[]; warnings: unknown[] };
    };
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-pi-flag-bundle-'));
    try {
      // 打包态布局模拟：bundle 与 flag 副本落进路径含 app.asar 的目录（flag 模块
      // 的判定与 core-entry 相同——bundle 后 import.meta.url 即 bundle 自身 URL）。
      // 用 app.asar.unpacked（真实 Electron 解包目录名），避免 Windows 把
      // `*.asar` 路径段当成归档文件而导致 mkdir ENOTDIR。
      const asarOutDir = path.join(dir, 'resources', 'app.asar.unpacked', 'out', 'main', 'core-entry');
      mkdirSync(asarOutDir, { recursive: true });
      const flagCopy = path.join(asarOutDir, 'pi-bundled-node-flag.js');
      copyFileSync(flagModuleSource, flagCopy);
      const entry = path.join(dir, 'entry.ts');
      // Windows 上 Node ESM 不能 import 裸盘符路径（D:\... 会被当成协议 d:），
      // 与本文件前面两个时序用例一样改用 file:// URL。
      const piConfigHref = pathToFileURL(piConfigPath).href;
      // 与 apps/desktop/src/core-entry/index.ts 完全相同的 import 顺序：flag 第一条。
      writeFileSync(
        entry,
        [
          "import './pi-bundled-node-flag.js';",
          `import * as cfg from ${JSON.stringify(piConfigHref)};`,
          'const spec = cfg.getCodemodeWorkerSpecifier();',
          "console.log('SPEC:' + (spec instanceof URL ? String(spec.protocol) : 'undefined'));",
        ].join('\n'),
      );
      const outfile = path.join(asarOutDir, 'index.mjs');
      // dist.mjs 同款：flag 与 pi 一律 external（保 import 语句与顺序）。
      const external = ['./pi-bundled-node-flag.js', piConfigHref];
      const result = esbuild.buildSync({
        entryPoints: [entry],
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node22',
        outfile,
        external,
        logLevel: 'silent',
      });
      expect(result.errors).toHaveLength(0);
      const bundled = readFileSync(outfile, 'utf-8');
      // flag 的 import 语句必须排在 pi 之前（保序 = 契约本体；esbuild 产出双引号
      // 外部 import）。Windows 上外部路径可能是反斜杠或转义成 `\\`，按路径段匹配。
      const flagImport = bundled.indexOf('"./pi-bundled-node-flag.js"');
      const piImport = bundled.search(/pi-coding-agent[/\\]+dist[/\\]+config\.js/);
      expect(flagImport).toBeGreaterThan(-1);
      expect(piImport).toBeGreaterThan(-1);
      expect(flagImport).toBeLessThan(piImport);
      const out = runNode(outfile);
      expect(out.trim()).toBe('SPEC:data:');
      // 顺序敏感（防回归退化）：flag 置后的同款 bundle 必须失败。
      const badEntry = path.join(dir, 'bad-entry.ts');
      writeFileSync(
        badEntry,
        [
          `import * as cfg from ${JSON.stringify(piConfigHref)};`,
          "import './pi-bundled-node-flag.js';",
          'const spec = cfg.getCodemodeWorkerSpecifier();',
          "console.log('SPEC:' + (spec instanceof URL ? String(spec.protocol) : 'undefined'));",
        ].join('\n'),
      );
      const badOutfile = path.join(asarOutDir, 'bad.mjs');
      esbuild.buildSync({
        entryPoints: [badEntry],
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node22',
        outfile: badOutfile,
        external,
        logLevel: 'silent',
      });
      const badRun = runNode(badOutfile);
      expect(badRun.trim()).toBe('SPEC:undefined');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 60_000);
});

