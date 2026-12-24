import { describe, expect, it } from 'vitest';
import { syncThemeColorMeta, THEME_COLORS } from './theme-color';

function fakeDocument(initial: string | null): { doc: Document; content: () => string | null } {
  let content = initial;
  const meta = {
    getAttribute(name: string) {
      return name === 'content' ? content : null;
    },
    setAttribute(name: string, value: string) {
      if (name === 'content') content = value;
    },
  };
  const doc = {
    querySelector(selector: string) {
      return selector === 'meta[name="theme-color"]' ? meta : null;
    },
  } as unknown as Document;
  return { doc, content: () => content };
}

describe('syncThemeColorMeta', () => {
  it('按实际主题写入对应的背景色，避免固定黑色在亮色下渲染暗色状态栏', () => {
    const { doc, content } = fakeDocument('#000000');
    syncThemeColorMeta('light', doc);
    expect(content()).toBe(THEME_COLORS.light);
    syncThemeColorMeta('dark', doc);
    expect(content()).toBe(THEME_COLORS.dark);
  });

  it('没有 theme-color meta（桌面 index.html）时静默跳过', () => {
    const doc = {
      querySelector() {
        return null;
      },
    } as unknown as Document;
    expect(() => syncThemeColorMeta('light', doc)).not.toThrow();
    expect(() => syncThemeColorMeta('dark', doc)).not.toThrow();
  });
});
