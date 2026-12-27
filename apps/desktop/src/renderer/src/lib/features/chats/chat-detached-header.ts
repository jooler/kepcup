/**
 * 对话独立窗口自绘标题栏（ChatView detached 头部）的布局纯逻辑：
 *
 * - Bot 药丸按钮的点击行为移除（不再开合右栏 / Bot 详情），只是展示 + 拖拽区；
 * - macOS：药丸保持水平居中（红绿灯在左、权限按钮绝对定位在右，不挤占居中）；
 * - Windows / Linux：药丸移到左侧，权限按钮移到右侧，并给原生 caption 三键让位
 *   （wco-inset-end：html.wco 时把右内边距换成 --wco-inset-end）；
 * - 权限按钮（PermissionModeMenu）一律在右侧，保留原有样式与 no-drag（可点击）。
 */
export interface DetachedChatHeaderLayout {
  /** 药丸水平位置：mac 居中，Windows / Linux 靠左。 */
  pillPlacement: 'center' | 'start';
  /** 药丸不再可点（独立窗口没有右栏 / Bot 详情覆盖层）。 */
  pillInteractive: false;
  /** 权限按钮在右侧。 */
  permissionPlacement: 'end';
  /** Windows / Linux 标题栏需要给原生 caption 三键留出右端内边距。 */
  reserveCaptionButtons: boolean;
}

export function detachedChatHeaderLayout(input: { isMac: boolean }): DetachedChatHeaderLayout {
  return {
    pillPlacement: input.isMac ? 'center' : 'start',
    pillInteractive: false,
    permissionPlacement: 'end',
    reserveCaptionButtons: !input.isMac,
  };
}

export interface DetachedChatHeaderClasses {
  header: string;
  permissionWrap: string;
}

/** ChatView detached 头部的 class 拼接（纯函数，单测锁平台分支的布局类）。 */
export function detachedChatHeaderClasses(
  layout: DetachedChatHeaderLayout,
): DetachedChatHeaderClasses {
  const header =
    layout.pillPlacement === 'center'
      ? 'app-drag absolute inset-x-0 top-0 z-30 flex h-16 items-center justify-center gap-2 bg-gradient-to-b from-background to-background/0 px-3'
      : 'app-drag wco-inset-end absolute inset-x-0 top-0 z-30 flex h-16 items-center justify-between gap-2 bg-gradient-to-b from-background to-background/0 pr-3 pl-3';
  const permissionWrap =
    layout.permissionPlacement === 'end'
      ? layout.pillPlacement === 'center'
        ? 'absolute top-1/2 right-3 flex -translate-y-1/2 items-center'
        : 'flex shrink-0 items-center'
      : 'flex shrink-0 items-center';
  return { header, permissionWrap };
}
