/**
 * 把 Node 中转入口打成单文件产物（dist/main.cjs），部署时只带这一个文件即可；
 * `ws` 纯 JS 实现一并打入（可选原生加速依赖 bufferutil / utf-8-validate 保持 external，
 * 未安装时 ws 自动走纯 JS 路径）。输出 CJS：ws 是 CJS 包，避免 bundle 成 ESM 后的
 * 动态 require 兼容问题。
 */
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

await build({
  entryPoints: [path.join(packageRoot, 'src', 'main.ts')],
  outfile: path.join(packageRoot, 'dist', 'main.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: false,
  external: ['bufferutil', 'utf-8-validate'],
});
