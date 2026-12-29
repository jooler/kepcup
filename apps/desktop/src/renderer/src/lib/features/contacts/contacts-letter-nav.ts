import type { ContactLetterRailEntry } from './contacts-index';

/**
 * 通讯录字母导航的交互状态机（纯逻辑，便于 node 单测；组件只做 DOM 接线）。
 *
 * 为什么 pointerdown 直接选中：父容器 `setPointerCapture` 之后，Chromium 会把
 * `pointerup` / `click` 重定向给父容器，按钮上的 `onclick` 不再触发（按压单个
 * 字母不跳转，只有拖到别的字母才被 pointermove 命中）。所以：
 * - `pointerDown`：主键按下即选中（按钮字母优先，空白处按坐标命中），并进入拖动；
 * - `pointerMove`：仅拖动中按坐标连续选中（同字母去重，不重复回调）；
 * - `pointerUp`：结束拖动并清掉去重记忆，下次按下同一字母仍能选中；
 * - `click`：只处理键盘 / 辅助技术触发的 click（`detail === 0`），指针点击已由
 *   pointerdown 处理，忽略以免重复跳转。
 */

export interface LetterNavRect {
  top: number;
  height: number;
}

export interface ContactsLetterNavHost {
  entries(): readonly ContactLetterRailEntry[];
  /** 导航条当前几何（`getBoundingClientRect` 的 top/height）；未挂载时为 null。 */
  rect(): LetterNavRect | null;
  onpick(letter: string): void;
}

/** 按纵坐标命中导航条上第几个字母（禁用字母 / 空条返回 null）。 */
export function letterAtPoint(
  clientY: number,
  rect: LetterNavRect | null,
  entries: readonly ContactLetterRailEntry[],
): string | null {
  if (rect === null || rect.height <= 0 || entries.length === 0) return null;
  const ratio = (clientY - rect.top) / rect.height;
  const index = Math.min(entries.length - 1, Math.max(0, Math.floor(ratio * entries.length)));
  const entry = entries[index];
  return entry === undefined || entry.disabled ? null : entry.letter;
}

/** 指针按下点对应的字母：按钮 `data-letter` 优先（禁用 → null），空白处按坐标命中。 */
function letterAtPointerDown(
  targetLetter: string | null,
  clientY: number,
  entries: readonly ContactLetterRailEntry[],
  rect: LetterNavRect | null,
): string | null {
  if (targetLetter !== null) {
    const entry = entries.find((item) => item.letter === targetLetter);
    if (entry === undefined || entry.disabled) return null;
    return entry.letter;
  }
  return letterAtPoint(clientY, rect, entries);
}

export class ContactsLetterNavModel {
  dragging = false;
  lastPicked: string | null = null;

  readonly #host: ContactsLetterNavHost;

  constructor(host: ContactsLetterNavHost) {
    this.#host = host;
  }

  /** 返回是否需要调用方 `setPointerCapture`（主键按下即接管拖动）。 */
  pointerDown(input: { button: number; targetLetter: string | null; clientY: number }): boolean {
    if (input.button !== 0) return false;
    const entries = this.#host.entries();
    const letter = letterAtPointerDown(
      input.targetLetter,
      input.clientY,
      entries,
      this.#host.rect(),
    );
    this.dragging = true;
    this.lastPicked = letter;
    if (letter !== null) this.#host.onpick(letter);
    return true;
  }

  pointerMove(clientY: number): void {
    if (!this.dragging) return;
    const letter = letterAtPoint(clientY, this.#host.rect(), this.#host.entries());
    if (letter === null || letter === this.lastPicked) return;
    this.lastPicked = letter;
    this.#host.onpick(letter);
  }

  pointerUp(): void {
    if (!this.dragging && this.lastPicked === null) return;
    this.dragging = false;
    this.lastPicked = null;
  }

  /**
   * 按钮 click 只认键盘 / 辅助技术触发（`detail === 0`）；鼠标 / 触摸产生的 click
   * 已由 pointerdown 选中，忽略。
   */
  click(detail: number, letter: string): void {
    if (detail !== 0) return;
    const entry = this.#host.entries().find((item) => item.letter === letter);
    if (entry === undefined || entry.disabled) return;
    this.#host.onpick(entry.letter);
  }
}
