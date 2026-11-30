/**
 * e2e 标记的渲染进程启动参数（主进程 → preload 的唯一契约）。
 *
 * 主进程只在真 e2e 运行里注入（见 main/e2e-run.ts 的 E2E_RUN），preload 按完整
 * 字符串精确匹配读取后经 `window.kepcup.isE2e` 交给渲染层。放在这层纯模块
 * （不 import electron、不读 process.env）是因为主进程与 preload 分别打包、两边
 * 都要引用，避免字面量各写一份而漂移；preload 引入它没有副作用。
 */
export const E2E_ARGV = '--kepcup-e2e=1';

/** argv 是否带 e2e 标记（精确匹配：不做前缀判断，避免误吃同名参数变体）。 */
export function hasE2eArgv(argv: readonly string[]): boolean {
  return argv.includes(E2E_ARGV);
}
