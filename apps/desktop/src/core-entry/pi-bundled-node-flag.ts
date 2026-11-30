/**
 * D145 M2（P0-1 审查修正）：pi 的 bundled-node 开关必须在 pi-coding-agent 的
 * **模块体内**被读到——pi 的 config.js 以
 * `const isBundledNode = typeof PI_BUNDLED_NODE !== "undefined" && PI_BUNDLED_NODE`
 * 在模块加载时捕获（`getCodemodeWorkerSpecifier` 读捕获值），任何运行期置位无效。
 *
 * 本文件是 core-entry 的**第一条 import**，且在打包构建（dist.mjs）里被标为
 * **external** 并原样拷到 bundle 同目录（stdio-proxy.mjs 先例）：ES import 按
 * 声明序求值，external 保留为 import 语句才能排在 external 的 pi 依赖之前——
 * 内联进 bundle 的模块体（再靠源码顺序）仍会晚于 external 的 pi 模块体求值。
 *
 * 打包态判定：bundle 从 app.asar 内加载（bundle 后所有模块共享 bundle 自身的
 * import.meta.url，含 `app.asar`）；开发 / 非 asar 环境不置位——codemode worker
 * 从磁盘 node_modules 直读（pi 缺省路径，行为不变）。本文件必须是**可原样作为
 * JS 执行**的 TS（无类型标注语法）——dist.mjs 直接拷贝为 .js。
 *
 * 时序契约与打包序契约由
 * packages/core/test/unit/pi-codemode-worker-flag.test.ts 锁定（import 后置位 →
 * specifier undefined；先置位 → data: URL；最小 esbuild bundle 同 core-entry
 * import 顺序 → data: URL，flag 置后 → undefined）。pi 的
 * `dist/codemode-worker.js` 入口文件由 dist.mjs §3c 预拷（npm dist 不发布），
 * pack-hooks.cjs afterPack 硬校验随包。
 */
if (import.meta.url.includes('app.asar')) {
  Object.assign(globalThis, { PI_BUNDLED_NODE: true });
}
