import type { EscapeLayer } from '../shell/escape-layers';
import {
  formatPlaybackRate,
  formatPlaybackRateLabel,
  isDefaultPlaybackRate,
  VIDEO_SPEED_MENU_ESCAPE_PRIORITY,
  type ArtVideoCopy,
} from './art-video-options';

/**
 * 对话内联视频（ArtPlayer）控制条「直达倍速按钮 + 常用档位菜单」的交互控制器。
 *
 * 为什么抽成独立类：ArtVideoPlayer.svelte 只负责创建 ArtPlayer 与 DOM 节点，
 * 打开/关闭、键盘操作（Enter/Space 开合、上下/Home/End 移动、Enter/Space 选中、
 * Tab 关闭）、点击外部关闭、指针移出播放器关闭、Esc 层级注册与销毁清理都在这里，
 * 以最小 DOM 接口注入，便于在 node 环境的定向单测里验证真实行为（不依赖 jsdom）。
 *
 * 约定：
 * - 菜单打开时注册 Esc 层级（优先级高于窗口全屏），Esc 只关弹层并把焦点还给按钮；
 * - 点击外部、Tab、销毁关闭时不抢焦点；选中档位 / Esc / 指针移出播放器 / 再次点按钮关闭时焦点回到按钮；
 * - Tab 不拦截默认焦点导航，先让浏览器把焦点移出菜单，再延迟收起弹层（避免同步隐藏焦点所在菜单）；
 * - 菜单显隐由 `.is-open`（display:none ↔ flex）控制，不额外设置 aria-hidden：
 *   关闭态已从无障碍树移除，避免在焦点仍位于菜单内时设置 aria-hidden 触发浏览器告警；
 * - 菜单挂在播放器容器内，`mouseleave` 监听挂在播放器根节点，菜单内交互不会触发；
 * - 销毁时注销全部事件监听与 Esc 层级（幂等）。
 */

/** 键盘事件最小面（单测用替身）。 */
export interface SpeedMenuKeyEventLike {
  key: string;
  preventDefault(): void;
}

/** 指针按下事件最小面。 */
export interface SpeedMenuPointerEventLike {
  target: unknown;
}

export interface SpeedMenuClassListLike {
  toggle(token: string, force?: boolean): void;
}

export interface SpeedMenuLabelLike {
  textContent: string | null;
}

export interface SpeedMenuControlLike {
  setAttribute(name: string, value: string): void;
  addEventListener(type: 'keydown', listener: (event: SpeedMenuKeyEventLike) => void): void;
  removeEventListener(type: 'keydown', listener: (event: SpeedMenuKeyEventLike) => void): void;
  contains(node: unknown): boolean;
  focus(): void;
}

export interface SpeedMenuItemElementLike {
  classList: SpeedMenuClassListLike;
  setAttribute(name: string, value: string): void;
  addEventListener(type: 'click', listener: () => void): void;
  addEventListener(type: 'keydown', listener: (event: SpeedMenuKeyEventLike) => void): void;
  removeEventListener(type: 'click', listener: () => void): void;
  removeEventListener(type: 'keydown', listener: (event: SpeedMenuKeyEventLike) => void): void;
  focus(): void;
}

export interface SpeedMenuMenuLike {
  classList: SpeedMenuClassListLike;
  setAttribute(name: string, value: string): void;
  contains(node: unknown): boolean;
}

export interface SpeedMenuPlayerLike {
  addEventListener(type: 'mouseleave', listener: () => void): void;
  removeEventListener(type: 'mouseleave', listener: () => void): void;
}

export interface SpeedMenuDocumentLike {
  addEventListener(
    type: 'pointerdown',
    listener: (event: SpeedMenuPointerEventLike) => void,
    capture?: boolean,
  ): void;
  removeEventListener(
    type: 'pointerdown',
    listener: (event: SpeedMenuPointerEventLike) => void,
    capture?: boolean,
  ): void;
}

export interface SpeedMenuItemHandle {
  rate: number;
  el: SpeedMenuItemElementLike;
}

export interface VideoSpeedMenuControllerOptions {
  menu: SpeedMenuMenuLike;
  label: SpeedMenuLabelLike;
  /** 按钮内容容器：默认 1x 档切换 is-default-rate 类（显示图标、隐藏文字槽）。 */
  content: SpeedMenuClassListLike;
  items: readonly SpeedMenuItemHandle[];
  player: SpeedMenuPlayerLike;
  doc: SpeedMenuDocumentLike;
  getRate: () => number;
  setRate: (rate: number) => void;
  registerEscape: (layer: EscapeLayer) => () => void;
  copy: Pick<ArtVideoCopy, 'playSpeed'>;
  /** 默认 VIDEO_SPEED_MENU_ESCAPE_PRIORITY（高于窗口全屏）。 */
  escapePriority?: number;
  /** 延迟执行回调并返回取消函数；默认 setTimeout 0（Tab 关闭菜单用）。 */
  scheduleClose?: (run: () => void) => () => void;
}

function defaultScheduleClose(run: () => void): () => void {
  const handle = setTimeout(run, 0);
  return () => clearTimeout(handle);
}

/** 仅把具有数字 nodeType 的对象当作 DOM 节点，避免对 null / 合成事件目标调用 contains 抛 TypeError。 */
function isDomNode(value: unknown): value is Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { nodeType?: unknown }).nodeType === 'number'
  );
}

interface ItemBinding {
  rate: number;
  el: SpeedMenuItemElementLike;
  onClick: () => void;
  onKeyDown: (event: SpeedMenuKeyEventLike) => void;
}

function isActivationKey(key: string): boolean {
  return key === 'Enter' || key === ' ' || key === 'Spacebar';
}

export class VideoSpeedMenuController {
  #menu: SpeedMenuMenuLike;
  #label: SpeedMenuLabelLike;
  #content: SpeedMenuClassListLike;
  #items: ItemBinding[];
  #player: SpeedMenuPlayerLike;
  #doc: SpeedMenuDocumentLike;
  #getRate: () => number;
  #setRate: (rate: number) => void;
  #registerEscape: (layer: EscapeLayer) => () => void;
  #escapePriority: number;
  #playSpeedLabel: string;
  #scheduleClose: (run: () => void) => () => void;
  #control: SpeedMenuControlLike | null = null;
  #open = false;
  #destroyed = false;
  #removeEscape: (() => void) | null = null;
  #cancelPendingTabClose: (() => void) | null = null;

  constructor(options: VideoSpeedMenuControllerOptions) {
    this.#menu = options.menu;
    this.#label = options.label;
    this.#content = options.content;
    this.#player = options.player;
    this.#doc = options.doc;
    this.#getRate = options.getRate;
    this.#setRate = options.setRate;
    this.#registerEscape = options.registerEscape;
    this.#escapePriority = options.escapePriority ?? VIDEO_SPEED_MENU_ESCAPE_PRIORITY;
    this.#playSpeedLabel = options.copy.playSpeed;
    this.#scheduleClose = options.scheduleClose ?? defaultScheduleClose;

    this.#menu.setAttribute('role', 'menu');
    this.#menu.setAttribute('aria-label', this.#playSpeedLabel);

    this.#items = options.items.map((handle, index) => {
      const el = handle.el;
      el.setAttribute('role', 'menuitemradio');
      el.setAttribute('aria-checked', 'false');
      const onClick = (): void => {
        this.#selectRate(handle.rate);
      };
      const onKeyDown = (event: SpeedMenuKeyEventLike): void => {
        this.#onItemKeyDown(index, event);
      };
      el.addEventListener('click', onClick);
      el.addEventListener('keydown', onKeyDown);
      return { rate: handle.rate, el, onClick, onKeyDown };
    });

    this.#player.addEventListener('mouseleave', this.#onPlayerMouseLeave);
  }

  get isOpen(): boolean {
    return this.#open;
  }

  /** 绑定 ArtPlayer 创建出的控制条元素（设置可访问性属性与键盘开合）。 */
  attachControl(control: SpeedMenuControlLike): void {
    if (this.#destroyed) return;
    if (this.#control !== null) {
      this.#control.removeEventListener('keydown', this.#onControlKeyDown);
    }
    this.#control = control;
    control.setAttribute('role', 'button');
    control.setAttribute('aria-haspopup', 'menu');
    control.setAttribute('aria-expanded', this.#open ? 'true' : 'false');
    control.setAttribute('tabindex', '0');
    this.#syncControlAccessibility(this.#getRate());
    control.addEventListener('keydown', this.#onControlKeyDown);
  }

  /**
   * 按当前播放速率刷新按钮展示（1x 图标态 / 非 1x 文字态）、可访问名与各档位选中态。
   * 菜单条目始终显示文字倍速（如 1x / 1.25x），不随按钮切换为图标。
   */
  sync(): void {
    const current = this.#getRate();
    const isDefault = isDefaultPlaybackRate(current);
    this.#content.toggle('is-default-rate', isDefault);
    this.#label.textContent = isDefault ? '' : formatPlaybackRate(current);
    this.#syncControlAccessibility(current);
    for (const item of this.#items) {
      const active = Math.abs(item.rate - current) < 0.001;
      item.el.classList.toggle('is-active', active);
      item.el.setAttribute('aria-checked', active ? 'true' : 'false');
    }
  }

  toggle(): void {
    if (this.#destroyed) return;
    if (this.#open) this.close(true);
    else this.open();
  }

  open(): void {
    if (this.#destroyed || this.#open) return;
    this.#cancelTabClose();
    this.#open = true;
    this.sync();
    this.#menu.classList.toggle('is-open', true);
    this.#control?.setAttribute('aria-expanded', 'true');
    this.#doc.addEventListener('pointerdown', this.#onDocPointerDown, true);
    if (this.#removeEscape === null) {
      this.#removeEscape = this.#registerEscape({
        priority: this.#escapePriority,
        onEscape: () => {
          if (!this.#open) return false;
          this.close(true);
          return true;
        },
      });
    }
    this.#focusCurrentItem();
  }

  /** 关闭菜单；restoreFocus=true 时把焦点还给控制条按钮（点击外部 / 销毁传 false）。 */
  close(restoreFocus = true): void {
    this.#cancelTabClose();
    if (!this.#open) return;
    this.#open = false;
    this.#menu.classList.toggle('is-open', false);
    this.#control?.setAttribute('aria-expanded', 'false');
    this.#doc.removeEventListener('pointerdown', this.#onDocPointerDown, true);
    if (this.#removeEscape !== null) {
      this.#removeEscape();
      this.#removeEscape = null;
    }
    if (restoreFocus) this.#control?.focus();
  }

  /** 销毁控制器：关闭菜单、注销全部监听与 Esc 层级（可重复调用）。 */
  destroy(): void {
    if (this.#destroyed) return;
    this.#cancelTabClose();
    this.close(false);
    this.#destroyed = true;
    this.#player.removeEventListener('mouseleave', this.#onPlayerMouseLeave);
    for (const item of this.#items) {
      item.el.removeEventListener('click', item.onClick);
      item.el.removeEventListener('keydown', item.onKeyDown);
    }
    if (this.#control !== null) {
      this.#control.removeEventListener('keydown', this.#onControlKeyDown);
      this.#control = null;
    }
  }

  #syncControlAccessibility(rate: number): void {
    if (this.#control === null) return;
    const accessibleName = formatPlaybackRateLabel({ playSpeed: this.#playSpeedLabel }, rate);
    this.#control.setAttribute('aria-label', accessibleName);
    this.#control.setAttribute('title', accessibleName);
  }

  #selectRate(rate: number): void {
    if (this.#destroyed) return;
    this.#setRate(rate);
    this.sync();
    this.close(true);
  }

  #focusItem(index: number): void {
    const item = this.#items[index];
    if (item === undefined) return;
    item.el.focus();
  }

  #focusCurrentItem(): void {
    const rate = this.#getRate();
    const index = this.#items.findIndex((item) => Math.abs(item.rate - rate) < 0.001);
    this.#focusItem(index >= 0 ? index : 0);
  }

  #onControlKeyDown = (event: SpeedMenuKeyEventLike): void => {
    if (isActivationKey(event.key)) {
      event.preventDefault();
      this.toggle();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!this.#open) this.open();
      else this.#focusCurrentItem();
    }
  };

  #onItemKeyDown(index: number, event: SpeedMenuKeyEventLike): void {
    const count = this.#items.length;
    if (count === 0) return;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        this.#focusItem((index + 1) % count);
        break;
      case 'ArrowUp':
        event.preventDefault();
        this.#focusItem((index - 1 + count) % count);
        break;
      case 'Home':
        event.preventDefault();
        this.#focusItem(0);
        break;
      case 'End':
        event.preventDefault();
        this.#focusItem(count - 1);
        break;
      case 'Enter':
      case ' ':
      case 'Spacebar': {
        event.preventDefault();
        const item = this.#items[index];
        if (item !== undefined) this.#selectRate(item.rate);
        break;
      }
      case 'Tab':
        // 不阻止默认 Tab 导航：先让浏览器把焦点移出菜单，再收起弹层（不把焦点拉回按钮）。
        this.#queueTabClose();
        break;
      default:
        // Escape 交给全局 Esc 层级仲裁（优先级高于窗口全屏）。
        break;
    }
  }

  #queueTabClose(): void {
    this.#cancelTabClose();
    let canceled = false;
    const cancel = this.#scheduleClose(() => {
      if (canceled) return;
      this.#cancelPendingTabClose = null;
      this.close(false);
    });
    this.#cancelPendingTabClose = () => {
      canceled = true;
      cancel();
    };
  }

  #cancelTabClose(): void {
    if (this.#cancelPendingTabClose === null) return;
    const cancel = this.#cancelPendingTabClose;
    this.#cancelPendingTabClose = null;
    cancel();
  }

  #onDocPointerDown = (event: SpeedMenuPointerEventLike): void => {
    const target = event.target;
    if (isDomNode(target)) {
      if (this.#menu.contains(target)) return;
      if (this.#control !== null && this.#control.contains(target)) return;
    }
    this.close(false);
  };

  #onPlayerMouseLeave = (): void => {
    if (this.#open) this.close(true);
  };
}
