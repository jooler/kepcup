import {
  ESCAPE_PRIORITY,
  registerEscapeLayer,
  type EscapeLayer,
} from '$lib/features/shell/escape-layers';

/**
 * Connect IM 覆盖层（图片灯箱 / 群管理面板）的 Esc 层接线。
 *
 * 抽成独立模块是为了在 node 环境用真实的 Esc 仲裁栈（`EscapeLayerStack`）验证行为：
 * - 灯箱（lightbox）优先级高于群管理面板（overlay）：两层同时打开时一次 Esc 只关灯箱；
 * - 群管理面板有确认条时 Esc 先取消确认条，再按一次才关闭面板；
 * - 组件负责把关闭动作绑定到自己的状态，这里只定义层级与动作顺序。
 */

export type ConnectEscapeRegister = (layer: EscapeLayer) => () => void;

/** 图片灯箱的 Esc 层：Esc 只关闭灯箱，不穿透到下层覆盖层。 */
export function registerConnectLightboxEscape(
  close: () => void,
  register: ConnectEscapeRegister = registerEscapeLayer,
): () => void {
  return register({
    priority: ESCAPE_PRIORITY.lightbox,
    onEscape: () => close(),
  });
}

/** 通用覆盖层（如添加成员对话框）的 Esc 层：Esc 关闭覆盖层。 */
export function registerConnectOverlayEscape(
  close: () => void,
  register: ConnectEscapeRegister = registerEscapeLayer,
): () => void {
  return register({
    priority: ESCAPE_PRIORITY.overlay,
    onEscape: () => close(),
  });
}

export interface ConnectGroupPanelEscapeHandlers {
  /** 当前是否处于二次确认条（移除 / 转让 / 退群）。 */
  hasConfirm: () => boolean;
  cancelConfirm: () => void;
  close: () => void;
}

/** 群管理面板的 Esc 层：先取消确认条，没有确认条时关闭面板。 */
export function registerConnectGroupPanelEscape(
  handlers: ConnectGroupPanelEscapeHandlers,
  register: ConnectEscapeRegister = registerEscapeLayer,
): () => void {
  return register({
    priority: ESCAPE_PRIORITY.overlay,
    onEscape: () => {
      if (handlers.hasConfirm()) handlers.cancelConfirm();
      else handlers.close();
    },
  });
}
