/**
 * 界面测试缝是否真正生效（e2e 专用）。
 *
 * dev 与 e2e 跑的是同一份构建：`__KEPCUP_TEST_HOOKS__` 在两者里都折叠为 true，
 * 只有打包产物是 false。但界面上的测试缝不能在 dev 里接管——e2e 需要钉死窗口
 * 尺寸、强制打开对话信息展示的各类目才能断言气泡；开发时同样的覆盖会污染真实
 * 使用：
 * - `win.on('ready-to-show')` 每次渲染层刷新都会重发（实测），若照样
 *   `setContentSize(1600, 900)`，用户调好的窗口高度每次刷新都被重置并写进
 *   window-state.json；
 * - 对话信息展示的勾选每次加载都被强行改为全开并落 localStorage，用户的
 *   选择永远保存不下来。
 *
 * 所以界面测试缝只在 e2e 运行里生效：Playwright 启动 Electron 时统一设
 * `NODE_ENV=test`（见 test/e2e/*.spec.ts），`pnpm dev` 不是 test（electron-vite
 * dev 固定为 development）。渲染层拿到的是同一判定，经主窗口/组件窗口的
 * `additionalArguments` 注入 `E2E_ARGV`（见 ../e2e-argv.ts）→ preload →
 * `window.kepcup.isE2e`。
 */
export function isE2eRun(env: NodeJS.ProcessEnv, testHooks: boolean): boolean {
  return testHooks && env['NODE_ENV'] === 'test';
}

/** 本次进程是否为 e2e 运行（env 在进程生命周期内不变，加载时判定一次）。 */
export const E2E_RUN = isE2eRun(process.env, __KEPCUP_TEST_HOOKS__);
