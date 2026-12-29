import { describe, expect, it, vi } from 'vitest';
import { contactLetterRail, type ContactLetterRailEntry } from './contacts-index';
import { ContactsLetterNavModel, letterAtPoint, type LetterNavRect } from './contacts-letter-nav';

const ENTRIES: ContactLetterRailEntry[] = contactLetterRail(['A', 'B', 'C', 'M', 'Z']);

/** 26 个 A–Z 条目，每个高 16px（总高 416px），top=100。 */
const RECT: LetterNavRect = { top: 100, height: 26 * 16 };

function nthRowY(letter: string): number {
  const index = ENTRIES.findIndex((entry) => entry.letter === letter);
  return RECT.top + index * 16 + 8;
}

function makeNav(entries: ContactLetterRailEntry[] = ENTRIES) {
  const picks: string[] = [];
  const nav = new ContactsLetterNavModel({
    entries: () => entries,
    rect: () => RECT,
    onpick: (letter) => picks.push(letter),
  });
  return { nav, picks };
}

describe('contacts-letter-nav：按下即选中 / 拖动选中 / 键盘触发', () => {
  it('pointerdown 命中按钮字母即选中（不再依赖被 pointer capture 吞掉的 click）', () => {
    const { nav, picks } = makeNav();
    const capture = nav.pointerDown({ button: 0, targetLetter: 'B', clientY: nthRowY('B') });
    expect(capture).toBe(true);
    expect(picks).toEqual(['B']);
    expect(nav.dragging).toBe(true);
  });

  it('pointerdown 落在空白处按坐标选中最近字母', () => {
    const { nav, picks } = makeNav();
    nav.pointerDown({ button: 0, targetLetter: null, clientY: nthRowY('M') });
    expect(picks).toEqual(['M']);
  });

  it('拖动时连续选中经过的字母，同字母不重复回调；抬起后重新按下同一字母可再次选中', () => {
    const { nav, picks } = makeNav();
    nav.pointerDown({ button: 0, targetLetter: 'A', clientY: nthRowY('A') });
    nav.pointerMove(nthRowY('A'));
    nav.pointerMove(nthRowY('B'));
    nav.pointerMove(nthRowY('B'));
    nav.pointerMove(nthRowY('C'));
    expect(picks).toEqual(['A', 'B', 'C']);
    nav.pointerUp();
    expect(nav.dragging).toBe(false);
    expect(nav.lastPicked).toBeNull();
    nav.pointerDown({ button: 0, targetLetter: 'A', clientY: nthRowY('A') });
    expect(picks).toEqual(['A', 'B', 'C', 'A']);
  });

  it('未按下时 pointermove 不选中（不抢悬停）', () => {
    const { nav, picks } = makeNav();
    nav.pointerMove(nthRowY('B'));
    expect(picks).toEqual([]);
  });

  it('禁用字母（无该分组）不选中，也不打断从它开始的拖动', () => {
    const { nav, picks } = makeNav();
    nav.pointerDown({ button: 0, targetLetter: 'D', clientY: nthRowY('D') });
    expect(picks).toEqual([]);
    expect(nav.dragging).toBe(true);
    // 拖过的禁用字母同样跳过，拖到可用字母才选中。
    nav.pointerMove(nthRowY('E'));
    nav.pointerMove(nthRowY('B'));
    expect(picks).toEqual(['B']);
    // 空白处按下恰好落在禁用字母上：不选中。
    const { nav: nav2, picks: picks2 } = makeNav();
    nav2.pointerDown({ button: 0, targetLetter: null, clientY: nthRowY('D') });
    expect(picks2).toEqual([]);
  });

  it('非主键（右键）不接管拖动、不选中', () => {
    const { nav, picks } = makeNav();
    const capture = nav.pointerDown({ button: 2, targetLetter: 'B', clientY: nthRowY('B') });
    expect(capture).toBe(false);
    expect(picks).toEqual([]);
    nav.pointerMove(nthRowY('C'));
    expect(picks).toEqual([]);
  });

  it('键盘 / 辅助技术触发的 click（detail=0）选中；指针 click（detail>=1）忽略避免重复跳转', () => {
    const { nav, picks } = makeNav();
    nav.click(0, 'C');
    expect(picks).toEqual(['C']);
    nav.click(1, 'B');
    nav.click(2, 'B');
    expect(picks).toEqual(['C']);
    // 禁用字母的键盘 click 也不跳转。
    nav.click(0, 'D');
    expect(picks).toEqual(['C']);
  });

  it('letterAtPoint：空条 / 未挂载 / 高度 0 返回 null', () => {
    expect(letterAtPoint(nthRowY('A'), null, ENTRIES)).toBeNull();
    expect(letterAtPoint(nthRowY('A'), { top: 100, height: 0 }, ENTRIES)).toBeNull();
    expect(letterAtPoint(nthRowY('A'), RECT, [])).toBeNull();
  });

  it('host 回调：onpick 传回被选中的字母，rect 每次调用时取最新几何', () => {
    const onpick = vi.fn();
    let rect: LetterNavRect = RECT;
    const nav = new ContactsLetterNavModel({
      entries: () => ENTRIES,
      rect: () => rect,
      onpick,
    });
    nav.pointerDown({ button: 0, targetLetter: null, clientY: RECT.top + 8 });
    expect(onpick).toHaveBeenLastCalledWith('A');
    rect = { top: 0, height: 26 * 16 };
    nav.pointerMove(8);
    expect(onpick).toHaveBeenLastCalledWith('A');
    nav.pointerMove(rect.top + 2 * 16 + 8);
    expect(onpick).toHaveBeenLastCalledWith('C');
  });
});
