import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const { assertSelfContainedSidecarCode } = require('./computer-sidecar-bundle-guard.cjs');

const appDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** sidecar 的 TS 入口（相对 apps/desktop）。 */
export const COMPUTER_SIDECAR_ENTRY = path.join('src', 'main', 'computer', 'computer-sidecar.ts');
/** 产物固定在 out/main/computer-sidecar.js（helper 的 socket peer 校验与 asarUnpack 都锚定它）。 */
export const COMPUTER_SIDECAR_OUTFILE = path.join('out', 'main', 'computer-sidecar.js');

const SIDECAR_BANNER =
  "import { createRequire as __kepcupCreateRequire } from 'node:module';" +
  'const require = __kepcupCreateRequire(import.meta.url);';

/**
 * 构建 computer-use sidecar 为**自包含单文件 ESM**（D105 / P-B2）。
 *
 * 为什么不走 electron-vite 的主进程多入口 rollup：main 有三个入口
 * （index / core-entry/index / computer-sidecar），rollup 会把共享模块拆成
 * `out/main/chunks/*` 并把 dependencies（`@kepcup/shared`）当 external。开发时
 * 从 `out/main/` 加载没问题，但打包后 sidecar 被 `asarUnpack` 单独解到
 * `app.asar.unpacked/out/main/`，Node 的 ESM 解析从该目录向上找：
 *   - `./chunks/...` 只在 `app.asar/out/main/chunks` 里，unpacked 下不存在；
 *   - `@kepcup/shared` 只在 `app.asar/node_modules` 里，不会回退到 asar。
 * 于是打包版 sidecar 启动即 `ERR_MODULE_NOT_FOUND`、`exit code 1`。
 *
 * 这里用 esbuild 单入口 bundle（不 code-split）把 `@kepcup/shared` 及其传递依赖
 * 全部内联，只保留 Node 内置模块（`platform: 'node'` 自动外部化）和 `electron`
 * 外部引用；输出仍落在 `out/main/computer-sidecar.js`，模块内 `import.meta.url`
 * 相对定位（CuaDriver 的 `../../` 回溯）语义不变。生成后立刻跑静态守卫
 * （computer-sidecar-bundle-guard.cjs），不允许再出现相对 chunk 或裸包 import。
 *
 * 集成：electron.vite.config.ts 的 main 插件在每次 main 构建（含 `electron-vite
 * dev` 的 watch 重建）里调用它；`scripts/dist.mjs` 的 `KEPCUP_PACKAGE_BUILD=1`
 * 环境经 `process.env` 影响 `__KEPCUP_TEST_HOOKS__` define。
 */
export async function buildComputerSidecar(options = {}) {
  const root = options.appDir ?? appDir;
  const outfile = options.outfile ?? path.join(root, COMPUTER_SIDECAR_OUTFILE);
  const entry = path.join(root, COMPUTER_SIDECAR_ENTRY);
  if (!existsSync(entry)) {
    throw new Error(`[sidecar] 找不到入口 ${entry}`);
  }
  const define = {
    __KEPCUP_TEST_HOOKS__: JSON.stringify(process.env.KEPCUP_PACKAGE_BUILD !== '1'),
    ...(options.define ?? {}),
  };
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: [COMPUTER_SIDECAR_ENTRY],
    outfile,
    bundle: true,
    // 单入口、不拆 chunk：输出即唯一可独立运行的 ESM 文件。
    splitting: false,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // node 内置模块由 platform: 'node' 自动外部化；electron 只可能出现在主进程代码里。
    external: ['electron'],
    define,
    // bundled CJS 依赖若含 require('node:*')，需要真实 require（同 core-entry 的 banner）。
    banner: { js: SIDECAR_BANNER },
    sourcemap: false,
    metafile: true,
    write: false,
    logLevel: 'warning',
  });

  const outputEntries = Object.entries(result.metafile.outputs);
  if (outputEntries.length !== 1 || outputEntries[0][0].endsWith('.map')) {
    throw new Error(
      `[sidecar] 期望唯一输出 ${outfile}，实际得到 ${outputEntries.map(([file]) => file).join(', ')}`,
    );
  }
  const code = result.outputFiles[0].text;
  assertSelfContainedSidecarCode(code, outfile);

  if (options.write !== false) {
    mkdirSync(path.dirname(outfile), { recursive: true });
    writeFileSync(outfile, code, 'utf8');
  }

  const inputs = Object.keys(result.metafile.inputs)
    .map((input) => path.resolve(root, input))
    .filter((file) => existsSync(file));

  return { code, outfile, inputs };
}

if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  const { outfile, code } = await buildComputerSidecar();
  console.log(
    `[sidecar] built ${outfile} (${Buffer.byteLength(code, 'utf8')} bytes, self-contained)`,
  );
}
