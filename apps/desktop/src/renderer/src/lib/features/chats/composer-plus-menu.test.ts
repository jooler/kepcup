import { describe, expect, it } from 'vitest';
import {
  CLOSED_PLUS_MENU,
  closePlusMenu,
  escapePlusMenu,
  pickFileFromPlusMenu,
  toggleEmojiPicker,
  togglePlusMenu,
} from './composer-plus-menu';

describe('composer-plus-menu 状态机', () => {
  it('点「+」打开菜单；再点收起（含下级 emoji 容器）', () => {
    const opened = togglePlusMenu(CLOSED_PLUS_MENU);
    expect(opened).toEqual({ menuOpen: true, emojiPickerOpen: false });

    const withPicker = toggleEmojiPicker(opened);
    expect(withPicker).toEqual({ menuOpen: true, emojiPickerOpen: true });

    expect(togglePlusMenu(withPicker)).toEqual({ menuOpen: false, emojiPickerOpen: false });
  });

  it('「>」切换 emoji 下级容器；菜单未开时一并打开菜单', () => {
    expect(toggleEmojiPicker(CLOSED_PLUS_MENU)).toEqual({
      menuOpen: true,
      emojiPickerOpen: true,
    });
    const opened = togglePlusMenu(CLOSED_PLUS_MENU);
    const once = toggleEmojiPicker(opened);
    expect(once.emojiPickerOpen).toBe(true);
    expect(toggleEmojiPicker(once)).toEqual({ menuOpen: true, emojiPickerOpen: false });
  });

  it('选择本地文件后整体收起', () => {
    expect(closePlusMenu()).toEqual(CLOSED_PLUS_MENU);
    expect(pickFileFromPlusMenu()).toEqual({ menuOpen: false, emojiPickerOpen: false });
  });

  it('Esc 分层：先关 emoji 容器（回「>」），再关菜单（回「+」），都关返回 null', () => {
    const withPicker = { menuOpen: true, emojiPickerOpen: true };
    const first = escapePlusMenu(withPicker);
    expect(first.state).toEqual({ menuOpen: true, emojiPickerOpen: false });
    expect(first.focus).toBe('emoji-more');

    const second = escapePlusMenu(first.state);
    expect(second.state).toEqual(CLOSED_PLUS_MENU);
    expect(second.focus).toBe('trigger');

    const third = escapePlusMenu(second.state);
    expect(third.state).toEqual(CLOSED_PLUS_MENU);
    expect(third.focus).toBeNull();
  });
});
