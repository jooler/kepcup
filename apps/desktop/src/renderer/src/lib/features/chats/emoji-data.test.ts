import { describe, expect, it } from 'vitest';
import { EMOJI_CATEGORIES, QUICK_EMOJIS, searchEmojis } from './emoji-data';

describe('emoji-data', () => {
  const allEntries = EMOJI_CATEGORIES.flatMap((category) => category.emojis);

  it('分类与条目完整：id 不重复、每条都有字符与关键词、全量 emoji 不重复', () => {
    expect(EMOJI_CATEGORIES.length).toBeGreaterThanOrEqual(6);
    expect(new Set(EMOJI_CATEGORIES.map((category) => category.id)).size).toBe(
      EMOJI_CATEGORIES.length,
    );
    for (const category of EMOJI_CATEGORIES) {
      expect(category.labelKey).toMatch(/^composer\.emojiCategory\./);
      expect(category.icon.length).toBeGreaterThan(0);
      expect(category.emojis.length).toBeGreaterThan(10);
      for (const entry of category.emojis) {
        expect(entry.char.length).toBeGreaterThan(0);
        expect(entry.keywords.trim().length).toBeGreaterThan(0);
      }
    }
    expect(new Set(allEntries.map((entry) => entry.char)).size).toBe(allEntries.length);
    expect(allEntries.length).toBeGreaterThan(200);
  });

  it('常用 emoji 都来自内置数据且去重', () => {
    expect(QUICK_EMOJIS.length).toBeGreaterThanOrEqual(6);
    expect(new Set(QUICK_EMOJIS).size).toBe(QUICK_EMOJIS.length);
    const allChars = new Set(allEntries.map((entry) => entry.char));
    for (const emoji of QUICK_EMOJIS) {
      expect(allChars.has(emoji), emoji).toBe(true);
    }
  });

  it('搜索按关键词命中（中英文、大小写无关、多词与交集）', () => {
    const laugh = searchEmojis('笑').map((entry) => entry.char);
    expect(laugh).toContain('😂');
    expect(laugh).toContain('😄');

    const heart = searchEmojis('HEART').map((entry) => entry.char);
    expect(heart).toContain('❤️');
    expect(heart).toContain('💔');
    expect(heart).toContain('🖤');

    const multi = searchEmojis('smile 笑').map((entry) => entry.char);
    expect(multi).toContain('😊');
    expect(multi).not.toContain('😂');

    expect(searchEmojis('   ')).toEqual([]);
    expect(searchEmojis('不存在的关键词xyz')).toEqual([]);
  });
});
