/**
 * 右栏工作目录的嵌套弹框导航（管理弹框 ⇄ 目录设置弹框）。
 *
 * 目录设置弹框有两个来源：
 * - 管理弹框的条目「设置」/「添加其它目录」（fromManager）：取消、左上角 `<`、
 *   X、Esc、遮罩、保存、移除等所有关闭路径都应回到管理弹框，而不是把整个
 *   流程关掉；`<` 按钮只在有上层管理弹框时显示。
 * - 深链（对话内设置卡「在设置中打开」）、项目组 / 单目录模式、未绑定目录的
 *   首次选择（standalone）：没有上层管理弹框，关闭即结束整个流程。
 *
 * 关闭动作统一走 `closeSettings()`：对话框内部主动关闭（取消 / 返回 / 保存 /
 * 移除）显式调用，bits-ui 的 X / Esc / 遮罩关闭经 `onOpenChange(false)` 调用；
 * 幂等，重复触发不会把管理弹框再次打开或改坏状态。
 */
export type WorkdirSettingsOrigin = 'standalone' | 'manager';

export class WorkdirDialogNav {
  managerOpen = $state(false);
  settingsOpen = $state(false);
  /** 目录设置弹框关闭后的去向；仅从管理弹框进入时为 'manager'。 */
  settingsOrigin = $state<WorkdirSettingsOrigin>('standalone');

  /** 目录设置弹框左上角 `<` 返回按钮是否显示（确实有上层管理弹框可回）。 */
  get canGoBack(): boolean {
    return this.settingsOpen && this.settingsOrigin === 'manager';
  }

  /** 打开管理弹框（配置行 / 触发按钮）；同时关闭可能残留的设置弹框。 */
  openManager(): void {
    this.managerOpen = true;
    this.settingsOpen = false;
    this.settingsOrigin = 'standalone';
  }

  /** 打开目录设置弹框；fromManager = 从管理弹框进入。 */
  openSettings(origin: WorkdirSettingsOrigin = 'standalone'): void {
    this.managerOpen = false;
    this.settingsOrigin = origin;
    this.settingsOpen = true;
  }

  /**
   * 目录设置弹框请求关闭（取消 / `<` 返回 / X / Esc / 遮罩 / 保存 / 移除）。
   * 从管理弹框进入的回到管理弹框；独立打开的关闭整个流程。
   */
  closeSettings(): void {
    this.settingsOpen = false;
    const returnToManager = this.settingsOrigin === 'manager';
    this.settingsOrigin = 'standalone';
    if (returnToManager) this.managerOpen = true;
  }
}
