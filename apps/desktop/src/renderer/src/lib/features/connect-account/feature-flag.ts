/**
 * 左栏 Connect IM 入口开关：开发环境显示，生产环境隐藏（设置 → 个人资料的
 * KepCup Connect 条目已不受此开关限制，始终可见）。
 *
 * 直接跟随 Vite 的 `import.meta.env.DEV`：本地 `dev` 运行时为 true，打包构建
 * （`electron-vite build` / `vite build`）为 false。生产构建不能通过 localStorage
 * 等方式打开。仅控制界面入口，无其它权限含义。
 */
export function connectEntryVisible(): boolean {
  return import.meta.env.DEV;
}
