import { describe, expect, it } from 'vitest';
import {
  CLOSED_PLUS_MENU,
  closePlusMenu,
  escapePlusMenu,
  pickEmojiFromPlusMenu,
  pickFileFromPlusMenu,
  pickScreenshotFromPlusMenu,
  shouldKeepPlusMenuOpen,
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

  it('选择本地文件 / 截图后整体收起', () => {
    expect(closePlusMenu()).toEqual(CLOSED_PLUS_MENU);
    expect(pickFileFromPlusMenu()).toEqual({ menuOpen: false, emojiPickerOpen: false });
    expect(pickScreenshotFromPlusMenu()).toEqual({ menuOpen: false, emojiPickerOpen: false });
  });

  it('点任一 emoji 后菜单与内嵌面板一起收起', () => {
    expect(pickEmojiFromPlusMenu()).toEqual(CLOSED_PLUS_MENU);
    const opened = togglePlusMenu(CLOSED_PLUS_MENU);
    const withPicker = toggleEmojiPicker(opened);
    expect(pickEmojiFromPlusMenu(withPicker)).toEqual(CLOSED_PLUS_MENU);
    // 收起后再点「+」回到初始形态（无残留 emoji 面板）。
    expect(togglePlusMenu(pickEmojiFromPlusMenu())).toEqual({
      menuOpen: true,
      emojiPickerOpen: false,
    });
  });

  it('按住 Cmd/Ctrl 点 emoji 时保持菜单与下级容器不变（可连续选多个）', () => {
    const withPicker = { menuOpen: true, emojiPickerOpen: true };
    expect(pickEmojiFromPlusMenu(withPicker, { keepOpen: true })).toEqual(withPicker);
    const quickOnly = { menuOpen: true, emojiPickerOpen: false };
    expect(pickEmojiFromPlusMenu(quickOnly, { keepOpen: true })).toEqual(quickOnly);
    // 菜单本来就没开时不会被 keepOpen 打开。
    expect(pickEmojiFromPlusMenu(CLOSED_PLUS_MENU, { keepOpen: true })).toEqual(CLOSED_PLUS_MENU);
    // 连选多个后再普通点击一次仍会收起。
    const kept = pickEmojiFromPlusMenu(withPicker, { keepOpen: true });
    expect(pickEmojiFromPlusMenu(kept)).toEqual(CLOSED_PLUS_MENU);
  });

  it('修饰键判定：metaKey 或 ctrlKey 为真时保持菜单打开', () => {
    expect(shouldKeepPlusMenuOpen({ metaKey: true, ctrlKey: false })).toBe(true);
    expect(shouldKeepPlusMenuOpen({ metaKey: false, ctrlKey: true })).toBe(true);
    expect(shouldKeepPlusMenuOpen({ metaKey: false, ctrlKey: false })).toBe(false);
    expect(shouldKeepPlusMenuOpen({})).toBe(false);
    expect(shouldKeepPlusMenuOpen(null)).toBe(false);
    expect(shouldKeepPlusMenuOpen(undefined)).toBe(false);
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
