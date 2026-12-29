import { describe, expect, test } from 'vitest';
import { EscapeLayerStack, type EscapeEventLike } from '$lib/features/shell/escape-layers';
import {
  registerConnectGroupPanelEscape,
  registerConnectLightboxEscape,
  registerConnectOverlayEscape,
} from './connect-im-escape';

function escapeEvent(): EscapeEventLike & { prevented: boolean } {
  const event = {
    key: 'Escape',
    defaultPrevented: false,
    isComposing: false,
    repeat: false,
    prevented: false,
    preventDefault() {
      event.prevented = true;
    },
  };
  return event;
}

describe('Connect 覆盖层 Esc 行为（真实 Esc 仲裁栈）', () => {
  test('灯箱与群管理面板同时打开：一次 Esc 只关灯箱，再按一次才关面板', () => {
    const stack = new EscapeLayerStack();
    const register: Parameters<typeof registerConnectLightboxEscape>[1] = (layer) =>
      stack.register(layer);
    let lightboxOpen = true;
    let panelOpen = true;

    const unregisterLightbox = registerConnectLightboxEscape(() => {
      lightboxOpen = false;
      unregisterLightbox();
    }, register);
    const unregisterPanel = registerConnectGroupPanelEscape(
      {
        hasConfirm: () => false,
        cancelConfirm: () => {
          throw new Error('没有确认条时不应取消确认');
        },
        close: () => {
          panelOpen = false;
          unregisterPanel();
        },
      },
      register,
    );

    const first = escapeEvent();
    expect(stack.dispatch(first)).toBe(true);
    expect(first.prevented).toBe(true);
    expect(lightboxOpen).toBe(false);
    expect(panelOpen).toBe(true);

    const second = escapeEvent();
    expect(stack.dispatch(second)).toBe(true);
    expect(second.prevented).toBe(true);
    expect(panelOpen).toBe(false);
    expect(stack.size).toBe(0);
  });

  test('群管理面板有确认条时 Esc 先取消确认条，不关闭面板；再按一次才关闭', () => {
    const stack = new EscapeLayerStack();
    const register: Parameters<typeof registerConnectGroupPanelEscape>[1] = (layer) =>
      stack.register(layer);
    let confirming = true;
    let cancelled = 0;
    let closed = 0;

    registerConnectGroupPanelEscape(
      {
        hasConfirm: () => confirming,
        cancelConfirm: () => {
          cancelled += 1;
          confirming = false;
        },
        close: () => {
          closed += 1;
        },
      },
      register,
    );

    expect(stack.dispatch(escapeEvent())).toBe(true);
    expect(cancelled).toBe(1);
    expect(closed).toBe(0);

    expect(stack.dispatch(escapeEvent())).toBe(true);
    expect(cancelled).toBe(1);
    expect(closed).toBe(1);
  });

  test('灯箱关闭后注销自己的层：后续 Esc 交给下方群管理面板处理', () => {
    const stack = new EscapeLayerStack();
    const register: Parameters<typeof registerConnectLightboxEscape>[1] = (layer) =>
      stack.register(layer);
    let closed = 0;
    registerConnectGroupPanelEscape(
      {
        hasConfirm: () => false,
        cancelConfirm: () => {},
        close: () => {
          closed += 1;
        },
      },
      register,
    );
    const unregisterLightbox = registerConnectLightboxEscape(() => {}, register);
    expect(stack.size).toBe(2);
    unregisterLightbox();
    expect(stack.size).toBe(1);
    expect(stack.dispatch(escapeEvent())).toBe(true);
    expect(closed).toBe(1);
  });

  test('通用覆盖层（添加成员对话框）Esc 关闭并消费事件', () => {
    const stack = new EscapeLayerStack();
    const register: Parameters<typeof registerConnectOverlayEscape>[1] = (layer) =>
      stack.register(layer);
    let closed = 0;
    registerConnectOverlayEscape(() => {
      closed += 1;
    }, register);
    const event = escapeEvent();
    expect(stack.dispatch(event)).toBe(true);
    expect(event.prevented).toBe(true);
    expect(closed).toBe(1);
  });
});
