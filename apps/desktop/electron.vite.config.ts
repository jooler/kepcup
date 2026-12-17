import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Plugin } from 'vite';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { buildComputerSidecar } from './scripts/build-computer-sidecar.mjs';

/**
 * Build-time switch for test-only code paths (see packages/core/src/infra/
 * test-hooks.ts): `true` for dev/e2e builds, `false` only for the packaged
 * artifact (scripts/dist.mjs sets KEPCUP_PACKAGE_BUILD=1) so the mock-LLM
 * seeding, the memory/file keystores and the WSL fixture runner are removed
 * from the bundle by dead-code elimination.
 */
const testHooksDefine = {
  __KEPCUP_TEST_HOOKS__: JSON.stringify(process.env.KEPCUP_PACKAGE_BUILD !== '1'),
};

/**
 * D105 computer-use sidecar：单独用 esbuild 打成**自包含单文件**
 * `out/main/computer-sidecar.js`（不放进主进程多入口 rollup，避免 code-split
 * 出 `./chunks/*` 并把 `@kepcup/shared` 留成 external）。打包后它被 asarUnpack
 * 单独解到 `app.asar.unpacked/out/main/`，Node 从该路径向上解析看不到
 * `app.asar` 里的 chunk 与 node_modules——必须内联所有非内置依赖。
 * 文件名固定为 computer-sidecar.js：helper 的 socket peer 校验按命令行路径
 * `/out/main/computer-sidecar.js` 识别，运行时由 forked-child-entry-path.ts
 * 解析（asar.unpacked 同 stdio-proxy 先例）。
 */
function computerSidecarPlugin(define: Record<string, string>): Plugin {
  let pending: { outfile: string; code: string } | null = null;
  return {
    name: 'kepcup-computer-sidecar',
    apply: 'build',
    async buildStart() {
      const built = await buildComputerSidecar({ define, write: false });
      pending = { outfile: built.outfile, code: built.code };
      // dev watch：sidecar 不在 rollup 输入图里，显式登记它的源码依赖触发重建。
      for (const file of built.inputs) this.addWatchFile(file);
    },
    writeBundle() {
      if (pending === null) return;
      const { outfile, code } = pending;
      pending = null;
      mkdirSync(dirname(outfile), { recursive: true });
      writeFileSync(outfile, code, 'utf8');
    },
  };
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), computerSidecarPlugin(testHooksDefine)],
    define: testHooksDefine,
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          'core-entry/index': resolve(__dirname, 'src/core-entry/index.ts'),
        },
        output: {
          entryFileNames: '[name].js',
        },
      },
    },
  },
  preload: {
    // Sandboxed preloads must be CommonJS; electron-vite would otherwise emit
    // ESM because the package is type:module.
    plugins: [externalizeDepsPlugin()],
    define: testHooksDefine,
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    root: 'src/renderer',
    resolve: {
      alias: {
        $lib: resolve(__dirname, 'src/renderer/src/lib'),
      },
    },
    plugins: [tailwindcss(), svelte({ configFile: resolve(__dirname, 'svelte.config.js') })],
    define: testHooksDefine,
    build: {
      rollupOptions: {
        input: resolve(__dirname, 'src/renderer/index.html'),
      },
    },
  },
});
