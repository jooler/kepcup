/**
 * 通讯录字母索引（手机通讯录规则，纯函数，便于 node 单测）：
 * - 拉丁字母（不分大小写；带重音符号的按去变音符后的基础字母）→ 对应 A–Z；
 * - 汉字 → 拼音首字母（GB2312 一级汉字表按拼音排序，按区间取首字母；表外
 *   生僻字回退到 Intl.Collator 拼音序边界比较）；
 * - 数字、符号、emoji 等其余字符 → `#`，`#` 排最后；
 * - 只按名字的首个码点归类；空名字归 `#`。
 * 分组只保留有联系人的字母（无该字母时不显示空分组），排序 A–Z 后 `#`。
 */

export const CONTACT_ALPHABET = [
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'I',
  'J',
  'K',
  'L',
  'M',
  'N',
  'O',
  'P',
  'Q',
  'R',
  'S',
  'T',
  'U',
  'V',
  'W',
  'X',
  'Y',
  'Z',
] as const;

export const CONTACT_HASH = '#';

/** 字母序：A–Z 然后 #（# 排最后）。 */
export function contactLetterRank(letter: string): number {
  if (letter === CONTACT_HASH) return CONTACT_ALPHABET.length;
  const index = CONTACT_ALPHABET.indexOf(letter as (typeof CONTACT_ALPHABET)[number]);
  return index === -1 ? CONTACT_ALPHABET.length : index;
}

const collator = new Intl.Collator('zh-Hans-CN', { usage: 'sort' });

/** 汉字回退：按拼音序与各首字母边界字比较（GB2312 表外生僻字）。 */
const PINYIN_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ['A', '阿'],
  ['B', '八'],
  ['C', '嚓'],
  ['D', '哒'],
  ['E', '妸'],
  ['F', '发'],
  ['G', '旮'],
  ['H', '铪'],
  ['J', '讥'],
  ['K', '咔'],
  ['L', '垃'],
  ['M', '妈'],
  ['N', '拿'],
  ['O', '噢'],
  ['P', '趴'],
  ['Q', '七'],
  ['R', '然'],
  ['S', '撒'],
  ['T', '塌'],
  ['W', '挖'],
  ['X', '昔'],
  ['Y', '压'],
  ['Z', '匝'],
];

const HAN_RE = /\p{Script=Han}/u;

/**
 * GB2312 一级汉字（0xB0A1–0xD7FE，3755 字）按拼音排序，各首字母区间起始偏移。
 * 边界字与经典拼音边界表一致（塌「他」、昔「西」等），区间含起点不含终点。
 */
const GB2312_LEVEL1_LENGTH = 3755;
const GB2312_BOUNDARIES: ReadonlyArray<readonly [string, number]> = [
  ['A', 0],
  ['B', 36],
  ['C', 220],
  ['D', 453],
  ['E', 637],
  ['F', 659],
  ['G', 784],
  ['H', 939],
  ['J', 1120],
  ['K', 1415],
  ['L', 1515],
  ['M', 1763],
  ['N', 1914],
  ['O', 1995],
  ['P', 2003],
  ['Q', 2125],
  ['R', 2282],
  ['S', 2341],
  ['T', 2627],
  ['W', 2783],
  ['X', 2903],
  ['Y', 3126],
  ['Z', 3432],
];

let gb2312Letters: Map<string, string> | null | undefined;

/** 构建「一级汉字 → 拼音首字母」表（懒加载；运行环境不支持 GBK 解码时返回 null）。 */
function pinyinTable(): Map<string, string> | null {
  if (gb2312Letters !== undefined) return gb2312Letters;
  gb2312Letters = null;
  try {
    if (typeof TextDecoder !== 'function') return null;
    const bytes: number[] = [];
    for (let hi = 0xb0; hi <= 0xd7; hi += 1) {
      for (let lo = 0xa1; lo <= 0xfe; lo += 1) bytes.push(hi, lo);
    }
    const text = new TextDecoder('gbk').decode(Uint8Array.from(bytes));
    if (text.length < GB2312_LEVEL1_LENGTH) return null;
    const table = new Map<string, string>();
    for (let i = 0; i < GB2312_LEVEL1_LENGTH; i += 1) {
      let letter = 'A';
      for (const [key, start] of GB2312_BOUNDARIES) {
        if (i >= start) letter = key;
      }
      table.set(text[i]!, letter);
    }
    gb2312Letters = table;
  } catch {
    gb2312Letters = null;
  }
  return gb2312Letters;
}

function hanLetter(ch: string): string {
  const mapped = pinyinTable()?.get(ch);
  if (mapped !== undefined) return mapped;
  let letter = CONTACT_HASH;
  for (const [key, boundary] of PINYIN_BOUNDARIES) {
    if (collator.compare(ch, boundary) >= 0) letter = key;
  }
  // 生僻字排在「阿」之前（拼音序最前）：归 A。
  return letter === CONTACT_HASH ? 'A' : letter;
}

function latinLetter(ch: string): string | null {
  const base = ch
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  return /^[A-Z]$/.test(base) ? base : null;
}

/** 单个字符 → 字母索引（A–Z 或 #）。 */
export function contactCharLetter(ch: string): string {
  const letter = latinLetter(ch);
  if (letter !== null) return letter;
  if (HAN_RE.test(ch)) return hanLetter(ch);
  return CONTACT_HASH;
}

/** 名字（取 trim 后的首个码点）→ 字母索引。 */
export function contactLetter(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) return CONTACT_HASH;
  const first = Array.from(trimmed)[0]!;
  return contactCharLetter(first);
}

/** 名字排序（拼音序，与字母索引一致；同序由 groupContactsByLetter 的 idOf 兜底）。 */
export function compareContactNames(a: string, b: string): number {
  return collator.compare(a, b);
}

export interface ContactLetterGroup<T> {
  letter: string;
  items: T[];
}

/**
 * 按字母索引分组：组内按名字拼音序排序（同名时按 idOf 稳定兜底，缺省保持原顺序），
 * 组按 A–Z 后 # 排序；不产出空分组。
 */
export function groupContactsByLetter<T>(
  items: readonly T[],
  nameOf: (item: T) => string,
  idOf?: (item: T) => string,
): Array<ContactLetterGroup<T>> {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const letter = contactLetter(nameOf(item));
    const list = buckets.get(letter);
    if (list === undefined) buckets.set(letter, [item]);
    else list.push(item);
  }
  const letters = [...buckets.keys()].sort(
    (left, right) => contactLetterRank(left) - contactLetterRank(right),
  );
  return letters.map((letter) => ({
    letter,
    items: [...buckets.get(letter)!].sort((left, right) => {
      const byName = compareContactNames(nameOf(left), nameOf(right));
      if (byName !== 0 || idOf === undefined) return byName;
      const leftId = idOf(left);
      const rightId = idOf(right);
      return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    }),
  }));
}

/** 分组里出现过的字母（A–Z 顺序后 #），供字母导航高亮 / 禁用态使用。 */
export function presentContactLetters(groups: readonly ContactLetterGroup<unknown>[]): string[] {
  return groups.map((group) => group.letter);
}

export interface ContactLetterRailEntry {
  letter: string;
  /** 当前列表里没有该字母的分组（无分组时不跳转、置灰）。 */
  disabled: boolean;
}

/**
 * 右侧字母导航条目：A–Z 固定展示（列表里没有的字母置灰不可点），
 * 仅当存在 # 分组时追加 #（与手机通讯录一致：无该字母时不出现空分组）。
 */
export function contactLetterRail(present: readonly string[]): Array<ContactLetterRailEntry> {
  const presentSet = new Set(present);
  const entries: Array<ContactLetterRailEntry> = CONTACT_ALPHABET.map((letter) => ({
    letter,
    disabled: !presentSet.has(letter),
  }));
  if (presentSet.has(CONTACT_HASH)) entries.push({ letter: CONTACT_HASH, disabled: false });
  return entries;
}
