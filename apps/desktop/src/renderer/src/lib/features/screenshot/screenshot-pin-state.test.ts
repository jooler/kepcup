import { describe, expect, it } from 'vitest';
import { applyPinClose, applyPinConfig, isPinDismissKey } from './screenshot-pin-state';

const CONFIG = { dataUrl: 'data:image/png;base64,AAAA', width: 100, height: 50, scaleFactor: 1 };

describe('钉图窗口状态逻辑', () => {
  it('只接受非空配置：null / undefined 保持原值，新配置替换', () => {
    expect(applyPinConfig(null, CONFIG)).toEqual(CONFIG);
    expect(applyPinConfig(CONFIG, null)).toEqual(CONFIG);
    expect(applyPinConfig(CONFIG, undefined)).toEqual(CONFIG);
    const next = { ...CONFIG, width: 200 };
    expect(applyPinConfig(CONFIG, next)).toEqual(next);
  });

  it('关闭幂等：重复关闭只发出一次 close 请求', () => {
    expect(applyPinClose(false)).toEqual({ closing: true, shouldClose: true });
    expect(applyPinClose(true)).toEqual({ closing: true, shouldClose: false });
  });

  it('Esc 关闭，其它键不触发', () => {
    expect(isPinDismissKey('Escape')).toBe(true);
    expect(isPinDismissKey('Enter')).toBe(false);
    expect(isPinDismissKey('a')).toBe(false);
  });
});
