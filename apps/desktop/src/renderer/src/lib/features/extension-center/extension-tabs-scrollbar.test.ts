import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

/**
 * 扩展中心顶部 tabs 在移动端的横向滚动条：全局自定义 ::-webkit-scrollbar
 * 高 8px，Android WebView 下会在 overflow-x-auto 的页签条下占出一条灰色滚动条。
 * 移动端隐藏滚动条、保留触摸横向拖动；桌面端保持原样。
 */
const CSS = readFileSync(new URL('../../../app.css', import.meta.url), 'utf8');
const BODY = readFileSync(new URL('./ExtensionCenterBody.svelte', import.meta.url), 'utf8');

function declarations(selector: string): string {
  const head = `${selector} {`;
  const start = CSS.indexOf(head);
  if (start === -1) throw new Error(`app.css 里找不到 ${selector}`);
  const end = CSS.indexOf('}', start);
  return CSS.slice(start + head.length, end);
}

describe('扩展中心顶部 tabs：移动端隐藏横向滚动条', () => {
  test('只在 html.kepcup-web 下隐藏滚动条（Chromium + 旧 WebView 双写）', () => {
    expect(declarations('html.kepcup-web .mobile-hide-scrollbar')).toContain(
      'scrollbar-width: none',
    );
    expect(declarations('html.kepcup-web .mobile-hide-scrollbar::-webkit-scrollbar')).toContain(
      'display: none',
    );
    // 裸写会误伤桌面 Electron。
    expect(CSS).not.toMatch(/(?<!html\.kepcup-web )\.mobile-hide-scrollbar\s*\{/);
  });

  test('页签条挂了 mobile-hide-scrollbar，且仍保留 overflow-x-auto 可横滑', () => {
    const start = BODY.indexOf('data-testid="extension-center-tabs"');
    expect(start).toBeGreaterThan(-1);
    const tagStart = BODY.lastIndexOf('<div', start);
    const tag = BODY.slice(tagStart, start);
    expect(tag).toContain('mobile-hide-scrollbar');
    expect(tag).toContain('overflow-x-auto');
  });
});
