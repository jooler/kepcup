import { describe, expect, it } from 'vitest';
import {
  CONTACT_ALPHABET,
  contactLetter,
  contactLetterRail,
  groupContactsByLetter,
  presentContactLetters,
} from './contacts-index';

describe('contacts-index：字母索引规则（手机通讯录）', () => {
  it('拉丁字母按首字母归组（不分大小写，带重音去变音符）', () => {
    expect(contactLetter('Alice')).toBe('A');
    expect(contactLetter('bob')).toBe('B');
    expect(contactLetter('  zhang')).toBe('Z');
    expect(contactLetter('Élodie')).toBe('E');
  });

  it('中文按拼音首字母归组', () => {
    expect(contactLetter('张三')).toBe('Z');
    expect(contactLetter('王五')).toBe('W');
    expect(contactLetter('李四')).toBe('L');
    expect(contactLetter('安妮')).toBe('A');
    expect(contactLetter('欧阳')).toBe('O');
    expect(contactLetter('赵六')).toBe('Z');
    expect(contactLetter('钱七')).toBe('Q');
    expect(contactLetter('孙悟空')).toBe('S');
    expect(contactLetter('周八')).toBe('Z');
    expect(contactLetter('郑九')).toBe('Z');
    expect(contactLetter('陈一')).toBe('C');
    expect(contactLetter('黄二')).toBe('H');
    expect(contactLetter('吴三')).toBe('W');
    expect(contactLetter('徐四')).toBe('X');
    expect(contactLetter('孙五')).toBe('S');
    expect(contactLetter('马六')).toBe('M');
    expect(contactLetter('朱七')).toBe('Z');
    expect(contactLetter('胡八')).toBe('H');
    expect(contactLetter('郭九')).toBe('G');
    expect(contactLetter('何十')).toBe('H');
    expect(contactLetter('高十一')).toBe('G');
    expect(contactLetter('林十二')).toBe('L');
    expect(contactLetter('罗十三')).toBe('L');
  });

  it('数字、符号、emoji 与空名字归 #', () => {
    expect(contactLetter('123')).toBe('#');
    expect(contactLetter('#tag')).toBe('#');
    expect(contactLetter('🤖 Bot')).toBe('#');
    expect(contactLetter('😀')).toBe('#');
    expect(contactLetter('')).toBe('#');
    expect(contactLetter('   ')).toBe('#');
  });

  it('分组：按 A–Z 后 # 排序，组内按名字拼音序，不产出空分组', () => {
    const items = [
      { id: '1', name: '张三' },
      { id: '2', name: 'Alice' },
      { id: '3', name: '123' },
      { id: '4', name: '李四' },
      { id: '5', name: '😀' },
      { id: '6', name: '艾米' },
    ];
    const groups = groupContactsByLetter(items, (item) => item.name);
    expect(groups.map((group) => group.letter)).toEqual(['A', 'L', 'Z', '#']);
    expect(groups[0]!.items.map((item) => item.name)).toEqual(['艾米', 'Alice']);
    expect(groups[1]!.items.map((item) => item.name)).toEqual(['李四']);
    expect(presentContactLetters(groups)).toEqual(['A', 'L', 'Z', '#']);
    // 没有任何空分组：每个分组的 items 都非空。
    for (const group of groups) expect(group.items.length).toBeGreaterThan(0);
  });

  it('字母导航：A–Z 固定展示、无分组的字母禁用；# 仅在有 # 分组时出现并在最后', () => {
    const rail = contactLetterRail(['A', 'Z']);
    expect(rail.map((entry) => entry.letter)).toEqual([...CONTACT_ALPHABET]);
    expect(rail.find((entry) => entry.letter === 'A')?.disabled).toBe(false);
    expect(rail.find((entry) => entry.letter === 'B')?.disabled).toBe(true);
    expect(rail.some((entry) => entry.letter === '#')).toBe(false);

    const withHash = contactLetterRail(['#', 'M']);
    const last = withHash[withHash.length - 1]!;
    expect(last).toEqual({ letter: '#', disabled: false });
    expect(withHash.slice(0, 26).map((entry) => entry.letter)).toEqual([...CONTACT_ALPHABET]);
    expect(withHash.find((entry) => entry.letter === 'M')?.disabled).toBe(false);
  });

  it('分组内同名条目按 idOf 兜底排序（无 idOf 时保持原顺序）', () => {
    const items = [
      { id: 'c', name: '张三' },
      { id: 'a', name: '张三' },
      { id: 'b', name: '张三' },
    ];
    const withId = groupContactsByLetter(
      items,
      (item) => item.name,
      (item) => item.id,
    );
    expect(withId[0]!.items.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    const withoutId = groupContactsByLetter(items, (item) => item.name);
    expect(withoutId[0]!.items.map((item) => item.id)).toEqual(['c', 'a', 'b']);
  });

  it('空列表：分组为空、导航字母全部禁用', () => {
    const groups = groupContactsByLetter([], (item: { name: string }) => item.name);
    expect(groups).toEqual([]);
    const rail = contactLetterRail(presentContactLetters(groups));
    expect(rail.length).toBe(26);
    expect(rail.every((entry) => entry.disabled)).toBe(true);
  });
});
