import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

/**
 * 通讯录卡片在移动端 WebView 的合成层规避（Android WebView 长滚动层里 Bot 卡片
 * 会出现瓦片错位、卡片/按钮重复叠加）：给卡片单独一个合成层。这里守住 CSS 规则
 * 只在 html.kepcup-web 下生效，以及各类卡片 li 都挂了 contacts-card。
 */
const CSS = readFileSync(new URL('../../../app.css', import.meta.url), 'utf8');
const SECTION = readFileSync(new URL('./ContactsSection.svelte', import.meta.url), 'utf8');

function declarations(selector: string): string {
  const head = `${selector} {`;
  const start = CSS.indexOf(head);
  if (start === -1) throw new Error(`app.css 里找不到 ${selector}`);
  const end = CSS.indexOf('}', start);
  return CSS.slice(start + head.length, end);
}

describe('通讯录卡片：移动端合成层', () => {
  test('只在 html.kepcup-web 下给 contacts-card 独立合成层', () => {
    const rule = declarations('html.kepcup-web .contacts-card');
    expect(rule).toContain('backface-visibility: hidden');
    // 不能裸写 .contacts-card：桌面 Electron 不应命中分层规则。
    expect(CSS).not.toMatch(/(?<!html\.kepcup-web )\.contacts-card\s*\{/);
  });

  test('Bot / 真人联系人 / 项目 / 团队 / 好友列表行 li 都挂了 contacts-card', () => {
    const testids = [
      'friend-card-',
      'bot-card-',
      'contact-card-',
      'team-bot-card-',
      'team-project-card-',
      'project-card-',
    ];
    for (const prefix of testids) {
      const idx = SECTION.indexOf(`data-testid={\`${prefix}`);
      expect(idx, `${prefix} 应存在`).toBeGreaterThan(-1);
      // 同一标签里的类名在 data-testid 之前。
      const tagStart = SECTION.lastIndexOf('<li', idx);
      const tag = SECTION.slice(tagStart, idx);
      expect(tag, `${prefix} 列表行 li 应带 contacts-card`).toContain('contacts-card');
    }
    // 项目组统一走同一个列表行模板（在用 / 已归档由行内条件区分）。
    expect(SECTION.match(/project-card-\$\{project\.id\}/g)?.length).toBe(1);
    // 通讯录列表共 6 类行 li（好友 / Bot / 真人联系人 / 团队 Bot / 团队项目 / 项目组），
    // 新增卡片或列表行时同步补 contacts-card（否则长列表仍可能触发 Android WebView 瓦片错位）。
    expect(SECTION.match(/contacts-card/g)?.length).toBe(6);
  });
});
