import { describe, expect, it } from 'vitest';
import { EscapeLayerStack, type EscapeEventLike } from '../shell/escape-layers';
import {
  ART_VIDEO_COPY,
  formatPlaybackRate,
  formatPlaybackRateLabel,
  isDefaultPlaybackRate,
  VIDEO_FULLSCREEN_ESCAPE_PRIORITY,
  VIDEO_PLAYBACK_RATES,
  VIDEO_SPEED_ICON_PATHS,
  VIDEO_SPEED_ICON_VIEWBOX,
  VIDEO_SPEED_MENU_ESCAPE_PRIORITY,
} from './art-video-options';
import {
  VideoSpeedMenuController,
  type SpeedMenuClassListLike,
  type SpeedMenuControlLike,
  type SpeedMenuDocumentLike,
  type SpeedMenuKeyEventLike,
  type SpeedMenuLabelLike,
  type SpeedMenuMenuLike,
  type SpeedMenuPlayerLike,
  type SpeedMenuPointerEventLike,
} from './art-video-speed-menu';

/**
 * 控制条直达倍速按钮 + 菜单交互控制器（VideoSpeedMenuController）的行为单测：
 * 覆盖打开/选中/关闭、键盘可达与焦点管理、点击外部关闭、指针移出播放器关闭、
 * Esc 层级优先级（只关弹层不退出窗口全屏）以及销毁清理。
 */

type StoredListener = (event: unknown) => void;

class FocusTracker {
  current: FakeElement | null = null;
}

class FakeElement {
  readonly nodeType = 1;
  readonly attrs = new Map<string, string>();
  readonly classes = new Set<string>();
  readonly listeners = new Map<string, Set<StoredListener>>();
  readonly children: FakeElement[] = [];
  textContent: string | null = null;
  focusCount = 0;
  readonly classList = {
    toggle: (token: string, force?: boolean): boolean => {
      const next = force ?? !this.classes.has(token);
      if (next) this.classes.add(token);
      else this.classes.delete(token);
      return next;
    },
  };

  constructor(private readonly tracker?: FocusTracker) {}

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  addEventListener(type: 'click', listener: () => void): void;
  addEventListener(type: 'keydown', listener: (event: SpeedMenuKeyEventLike) => void): void;
  addEventListener(type: string, listener: (event: never) => void): void {
    const set = this.listeners.get(type) ?? new Set<StoredListener>();
    set.add(listener as unknown as StoredListener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: 'click', listener: () => void): void;
  removeEventListener(type: 'keydown', listener: (event: SpeedMenuKeyEventLike) => void): void;
  removeEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.get(type)?.delete(listener as unknown as StoredListener);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  focus(): void {
    this.focusCount += 1;
    if (this.tracker !== undefined) this.tracker.current = this;
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  keydown(key: string): { event: SpeedMenuKeyEventLike; prevented: boolean } {
    let prevented = false;
    const event: SpeedMenuKeyEventLike = {
      key,
      preventDefault: () => {
        prevented = true;
      },
    };
    this.emit('keydown', event);
    return { event, prevented };
  }
}

class FakeDocument {
  readonly listeners = new Map<string, StoredListener[]>();
  readonly captureFlags: boolean[] = [];

  addEventListener(type: 'pointerdown', listener: StoredListener, capture?: boolean): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
    this.captureFlags.push(capture === true);
  }

  removeEventListener(type: string, listener: StoredListener): void {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((entry) => entry !== listener),
    );
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.length ?? 0;
  }

  pointerDown(target: unknown): void {
    const event: SpeedMenuPointerEventLike = { target };
    for (const listener of [...(this.listeners.get('pointerdown') ?? [])]) listener(event);
  }
}

class FakePlayer {
  readonly listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  mouseLeave(): void {
    for (const listener of [...(this.listeners.get('mouseleave') ?? [])]) listener();
  }
}

function escapeEvent(): EscapeEventLike & { defaultPrevented: boolean } {
  const event = {
    key: 'Escape',
    defaultPrevented: false,
    isComposing: false,
    repeat: false,
    preventDefault(): void {
      event.defaultPrevented = true;
    },
  };
  return event;
}

function setup(initialRate = 1) {
  let rate = initialRate;
  const pendingClose: Array<{ run: () => void; canceled: boolean }> = [];
  const scheduleClose = (run: () => void): (() => void) => {
    const entry = { run, canceled: false };
    pendingClose.push(entry);
    return () => {
      entry.canceled = true;
    };
  };
  const tracker = new FocusTracker();
  const stack = new EscapeLayerStack();
  let fullscreenEscapes = 0;
  stack.register({
    priority: VIDEO_FULLSCREEN_ESCAPE_PRIORITY,
    onEscape: () => {
      fullscreenEscapes += 1;
      return true;
    },
  });
  const doc = new FakeDocument();
  const player = new FakePlayer();
  const menu = new FakeElement(tracker);
  const items = VIDEO_PLAYBACK_RATES.map((itemRate) => {
    const el = new FakeElement(tracker);
    // 菜单条目始终是文字倍速，与 ArtVideoPlayer 的实际构造一致。
    el.textContent = formatPlaybackRate(itemRate);
    menu.children.push(el);
    return { rate: itemRate, el };
  });
  const label = new FakeElement(tracker);
  const content = new FakeElement(tracker);
  const control = new FakeElement(tracker);
  const controller = new VideoSpeedMenuController({
    menu: menu as unknown as SpeedMenuMenuLike,
    label: label as unknown as SpeedMenuLabelLike,
    content: content.classList as unknown as SpeedMenuClassListLike,
    items,
    player: player as unknown as SpeedMenuPlayerLike,
    doc: doc as unknown as SpeedMenuDocumentLike,
    getRate: () => rate,
    setRate: (next) => {
      rate = next;
    },
    registerEscape: (layer) => stack.register(layer),
    copy: ART_VIDEO_COPY['zh-cn'],
    scheduleClose,
  });
  controller.attachControl(control as unknown as SpeedMenuControlLike);
  controller.sync();
  return {
    controller,
    stack,
    doc,
    player,
    menu,
    items,
    item: (index: number) => {
      const found = items[index];
      if (found === undefined) throw new Error(`missing item ${index}`);
      return found;
    },
    label,
    content,
    control,
    tracker,
    getRate: () => rate,
    setRate: (next: number) => {
      rate = next;
    },
    fullscreenEscapes: () => fullscreenEscapes,
    pendingCloseCount: () => pendingClose.filter((entry) => !entry.canceled).length,
    flushClose: () => {
      for (const entry of pendingClose.splice(0)) {
        if (!entry.canceled) entry.run();
      }
    },
  };
}

describe('formatPlaybackRate', () => {
  it('常用档位不带多余小数，小数按两位四舍五入，非法值兜底 1x', () => {
    expect(formatPlaybackRate(0.5)).toBe('0.5x');
    expect(formatPlaybackRate(0.75)).toBe('0.75x');
    expect(formatPlaybackRate(1)).toBe('1x');
    expect(formatPlaybackRate(1.25)).toBe('1.25x');
    expect(formatPlaybackRate(1.5)).toBe('1.5x');
    expect(formatPlaybackRate(2)).toBe('2x');
    expect(formatPlaybackRate(1.333)).toBe('1.33x');
    expect(formatPlaybackRate(0.666)).toBe('0.67x');
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(formatPlaybackRate(invalid)).toBe('1x');
    }
  });

  it('默认 1x 判定按实际速率值比较：1x 与兜底非法值走图标态，四舍五入成 1x 的非默认速率不是默认态', () => {
    expect(isDefaultPlaybackRate(1)).toBe(true);
    expect(isDefaultPlaybackRate(Number.NaN)).toBe(true);
    expect(isDefaultPlaybackRate(0)).toBe(true);
    expect(isDefaultPlaybackRate(0.5)).toBe(false);
    expect(isDefaultPlaybackRate(0.75)).toBe(false);
    expect(isDefaultPlaybackRate(1.25)).toBe(false);
    expect(isDefaultPlaybackRate(2)).toBe(false);
    // 按展示文案判定会误把 1.004 当成默认；按速率值判定它是非默认文字态（显示 1x 文字）。
    expect(formatPlaybackRate(1.004)).toBe('1x');
    expect(isDefaultPlaybackRate(1.004)).toBe(false);
    expect(isDefaultPlaybackRate(0.999)).toBe(false);
    expect(formatPlaybackRateLabel(ART_VIDEO_COPY['zh-cn'], 1)).toBe('播放速度 1x');
    expect(formatPlaybackRateLabel(ART_VIDEO_COPY.en, 1.25)).toBe('Play speed 1.25x');
  });

  it('1x 速表图标使用内联 SVG 路径数据（viewBox 1024，供 currentColor 着色）', () => {
    expect(VIDEO_SPEED_ICON_VIEWBOX).toBe('0 0 1024 1024');
    expect(VIDEO_SPEED_ICON_PATHS).toHaveLength(2);
    expect(VIDEO_SPEED_ICON_PATHS.every((d) => d.startsWith('M') && d.length > 50)).toBe(true);
  });
});

describe('VideoSpeedMenuController', () => {
  it('初始化同步：按钮可聚焦与 aria 状态、菜单/档位可访问性、当前倍速高亮', () => {
    const h = setup(1.25);
    expect(h.label.textContent).toBe('1.25x');
    expect(h.control.getAttribute('role')).toBe('button');
    expect(h.control.getAttribute('tabindex')).toBe('0');
    expect(h.control.getAttribute('aria-haspopup')).toBe('menu');
    expect(h.control.getAttribute('aria-expanded')).toBe('false');
    expect(h.control.getAttribute('aria-label')).toBe('播放速度 1.25x');
    expect(h.control.getAttribute('title')).toBe('播放速度 1.25x');
    expect(h.content.classes.has('is-default-rate')).toBe(false);
    expect(h.menu.getAttribute('role')).toBe('menu');
    expect(h.menu.getAttribute('aria-label')).toBe('播放速度');
    // 关闭态由 display:none（无 is-open 类）隐藏，不再设置 aria-hidden。
    expect(h.menu.getAttribute('aria-hidden')).toBeNull();
    expect(h.menu.classes.has('is-open')).toBe(false);
    expect(h.items.map((item) => item.el.getAttribute('role'))).toEqual(
      Array(VIDEO_PLAYBACK_RATES.length).fill('menuitemradio'),
    );
    expect(
      h.items.filter((item) => item.el.classes.has('is-active')).map((item) => item.rate),
    ).toEqual([1.25]);
    expect(h.item(3).el.getAttribute('aria-checked')).toBe('true');
    expect(h.items.filter((item) => item.el.getAttribute('aria-checked') === 'false')).toHaveLength(
      5,
    );
  });

  it('默认 1x 档按钮为图标态（不含 1x 文字），菜单条目仍为文字；切换档位来回切换', () => {
    const h = setup(1);
    expect(h.content.classes.has('is-default-rate')).toBe(true);
    expect(h.label.textContent).toBe('');
    expect(h.control.getAttribute('aria-label')).toBe('播放速度 1x');
    expect(h.control.getAttribute('title')).toBe('播放速度 1x');
    expect(h.items.map((item) => item.el.textContent)).toEqual([
      '0.5x',
      '0.75x',
      '1x',
      '1.25x',
      '1.5x',
      '2x',
    ]);

    h.controller.open();
    h.item(1).el.emit('click', {});
    expect(h.getRate()).toBe(0.75);
    expect(h.content.classes.has('is-default-rate')).toBe(false);
    expect(h.label.textContent).toBe('0.75x');
    expect(h.control.getAttribute('aria-label')).toBe('播放速度 0.75x');
    expect(h.control.getAttribute('title')).toBe('播放速度 0.75x');

    h.controller.open();
    h.item(2).el.emit('click', {});
    expect(h.getRate()).toBe(1);
    expect(h.content.classes.has('is-default-rate')).toBe(true);
    expect(h.label.textContent).toBe('');
    expect(h.control.getAttribute('aria-label')).toBe('播放速度 1x');
    expect(h.control.getAttribute('title')).toBe('播放速度 1x');
    expect(h.item(2).el.classes.has('is-active')).toBe(true);
    // 菜单条目始终是文字倍速，不随按钮切换为图标。
    expect(h.items.map((item) => item.el.textContent)).toEqual([
      '0.5x',
      '0.75x',
      '1x',
      '1.25x',
      '1.5x',
      '2x',
    ]);
  });

  it('1.004 这类四舍五入后显示 1x 的速率走文字态，与真实 1x 图标态往返切换', () => {
    const h = setup(1.004);
    expect(h.content.classes.has('is-default-rate')).toBe(false);
    expect(h.label.textContent).toBe('1x');
    expect(h.control.getAttribute('aria-label')).toBe('播放速度 1x');
    expect(h.control.getAttribute('title')).toBe('播放速度 1x');

    h.setRate(1);
    h.controller.sync();
    expect(h.content.classes.has('is-default-rate')).toBe(true);
    expect(h.label.textContent).toBe('');
    expect(h.control.getAttribute('aria-label')).toBe('播放速度 1x');

    h.setRate(1.004);
    h.controller.sync();
    expect(h.content.classes.has('is-default-rate')).toBe(false);
    expect(h.label.textContent).toBe('1x');
    expect(h.control.getAttribute('aria-label')).toBe('播放速度 1x');
    expect(h.item(2).el.classes.has('is-active')).toBe(false);
  });

  it('键盘 Enter / Space 开合菜单：打开聚焦当前档位，Esc 只关弹层不退出窗口全屏', () => {
    const h = setup(1.5);
    const enter = h.control.keydown('Enter');
    expect(enter.prevented).toBe(true);
    expect(h.controller.isOpen).toBe(true);
    expect(h.menu.classes.has('is-open')).toBe(true);
    expect(h.menu.getAttribute('aria-hidden')).toBeNull();
    expect(h.control.getAttribute('aria-expanded')).toBe('true');
    expect(h.doc.captureFlags).toEqual([true]);
    expect(h.stack.size).toBe(2);
    expect(h.tracker.current).toBe(h.item(4).el); // 1.5 位于索引 4

    const first = escapeEvent();
    expect(h.stack.dispatch(first)).toBe(true);
    expect(first.defaultPrevented).toBe(true);
    expect(h.controller.isOpen).toBe(false);
    expect(h.fullscreenEscapes()).toBe(0);
    expect(h.tracker.current).toBe(h.control);
    expect(h.menu.classes.has('is-open')).toBe(false);
    expect(h.control.getAttribute('aria-expanded')).toBe('false');
    expect(h.doc.listenerCount('pointerdown')).toBe(0);
    expect(h.stack.size).toBe(1);

    expect(h.stack.dispatch(escapeEvent())).toBe(true);
    expect(h.fullscreenEscapes()).toBe(1);

    const space = h.control.keydown(' ');
    expect(space.prevented).toBe(true);
    expect(h.controller.isOpen).toBe(true);
    expect(h.tracker.current).toBe(h.item(4).el);
  });

  it('控制条 ArrowDown / ArrowUp 打开菜单并聚焦当前档位', () => {
    const h = setup(0.75);
    const down = h.control.keydown('ArrowDown');
    expect(down.prevented).toBe(true);
    expect(h.controller.isOpen).toBe(true);
    expect(h.tracker.current).toBe(h.item(1).el);
    h.controller.close(true);
    h.control.keydown('ArrowUp');
    expect(h.controller.isOpen).toBe(true);
    expect(h.tracker.current).toBe(h.item(1).el);
  });

  it('菜单内方向键循环聚焦、Home/End 跳转，Enter / Space / 点击选中档位并关闭回焦按钮', () => {
    const h = setup(1);
    h.control.keydown('Enter');
    expect(h.tracker.current).toBe(h.item(2).el);

    h.item(2).el.keydown('ArrowDown');
    expect(h.tracker.current).toBe(h.item(3).el);
    h.item(5).el.keydown('ArrowDown'); // 末尾回到首项
    expect(h.tracker.current).toBe(h.item(0).el);
    h.item(0).el.keydown('ArrowUp'); // 首项回到末项
    expect(h.tracker.current).toBe(h.item(5).el);
    h.item(5).el.keydown('Home');
    expect(h.tracker.current).toBe(h.item(0).el);
    h.item(0).el.keydown('End');
    expect(h.tracker.current).toBe(h.item(5).el);

    h.item(5).el.keydown('ArrowUp');
    expect(h.tracker.current).toBe(h.item(4).el);
    const select = h.item(4).el.keydown('Enter');
    expect(select.prevented).toBe(true);
    expect(h.getRate()).toBe(1.5);
    expect(h.label.textContent).toBe('1.5x');
    expect(h.controller.isOpen).toBe(false);
    expect(h.menu.classes.has('is-open')).toBe(false);
    expect(h.control.getAttribute('aria-expanded')).toBe('false');
    expect(h.item(4).el.classes.has('is-active')).toBe(true);
    expect(h.item(4).el.getAttribute('aria-checked')).toBe('true');
    expect(h.item(2).el.getAttribute('aria-checked')).toBe('false');
    expect(h.tracker.current).toBe(h.control);
    expect(h.stack.size).toBe(1);
    expect(h.doc.listenerCount('pointerdown')).toBe(0);

    h.controller.open();
    h.item(0).el.emit('click', {});
    expect(h.getRate()).toBe(0.5);
    expect(h.label.textContent).toBe('0.5x');
    expect(h.controller.isOpen).toBe(false);
    expect(h.tracker.current).toBe(h.control);

    h.controller.open();
    h.item(5).el.keydown(' ');
    expect(h.getRate()).toBe(2);
    expect(h.item(5).el.getAttribute('aria-checked')).toBe('true');
  });

  it('点击外部关闭且不抢焦点；点击菜单内部或控制条不关闭', () => {
    const h = setup(1);
    const outside = new FakeElement(h.tracker);
    h.control.keydown('Enter');
    expect(h.tracker.current).toBe(h.item(2).el);

    h.doc.pointerDown(h.item(3).el);
    expect(h.controller.isOpen).toBe(true);
    h.doc.pointerDown(h.control);
    expect(h.controller.isOpen).toBe(true);

    h.tracker.current = outside;
    h.doc.pointerDown(outside);
    expect(h.controller.isOpen).toBe(false);
    expect(h.menu.classes.has('is-open')).toBe(false);
    expect(h.control.getAttribute('aria-expanded')).toBe('false');
    expect(h.tracker.current).toBe(outside);
    expect(h.stack.size).toBe(1);
    expect(h.doc.listenerCount('pointerdown')).toBe(0);
  });

  it('Tab 不拦截默认导航，先让焦点离开再延迟关闭菜单且不回焦按钮', () => {
    const h = setup(1);
    const outside = new FakeElement(h.tracker);
    h.control.keydown('Enter');
    h.tracker.current = outside;
    const tab = h.item(2).el.keydown('Tab');
    expect(tab.prevented).toBe(false);
    // 浏览器完成默认 Tab 焦点移动前菜单仍保持打开。
    expect(h.controller.isOpen).toBe(true);
    expect(h.pendingCloseCount()).toBe(1);
    h.tracker.current = outside;
    h.flushClose();
    expect(h.controller.isOpen).toBe(false);
    expect(h.menu.classes.has('is-open')).toBe(false);
    expect(h.tracker.current).toBe(outside);
    expect(h.stack.size).toBe(1);
    expect(h.doc.listenerCount('pointerdown')).toBe(0);
  });

  it('Tab 后关闭、重开或销毁会取消延迟关闭', () => {
    const h = setup(1);
    h.control.keydown('Enter');
    h.item(2).el.keydown('Tab');
    expect(h.pendingCloseCount()).toBe(1);
    h.controller.close(false);
    expect(h.pendingCloseCount()).toBe(0);
    h.controller.open();
    expect(h.controller.isOpen).toBe(true);
    h.flushClose();
    expect(h.controller.isOpen).toBe(true);

    h.item(2).el.keydown('Tab');
    expect(h.pendingCloseCount()).toBe(1);
    h.controller.destroy();
    expect(h.pendingCloseCount()).toBe(0);
    h.flushClose();
    expect(h.controller.isOpen).toBe(false);
  });

  it('点击外部时对非 DOM 节点目标做守卫，不抛错并关闭菜单', () => {
    const h = setup(1);
    h.control.keydown('Enter');
    expect(() => h.doc.pointerDown(null)).not.toThrow();
    expect(h.controller.isOpen).toBe(false);
    h.control.keydown('Enter');
    expect(() => h.doc.pointerDown({ synthetic: true })).not.toThrow();
    expect(h.controller.isOpen).toBe(false);
  });

  it('指针移出播放器关闭菜单并回焦控制条；监听挂在播放器根节点', () => {
    const h = setup(1);
    h.player.mouseLeave(); // 未打开时无副作用
    expect(h.tracker.current).toBeNull();
    expect(h.controller.isOpen).toBe(false);

    h.control.keydown('Enter');
    expect(h.player.listenerCount('mouseleave')).toBe(1);
    h.player.mouseLeave();
    expect(h.controller.isOpen).toBe(false);
    expect(h.menu.classes.has('is-open')).toBe(false);
    expect(h.tracker.current).toBe(h.control);
    expect(h.stack.size).toBe(1);
    expect(h.doc.listenerCount('pointerdown')).toBe(0);
  });

  it('重复 open 不重复注册监听/层级；sync 跟随外部倍速变化', () => {
    const h = setup(1);
    h.controller.open();
    h.controller.open();
    expect(h.stack.size).toBe(2);
    expect(h.doc.listenerCount('pointerdown')).toBe(1);
    h.setRate(2);
    h.controller.sync();
    expect(h.label.textContent).toBe('2x');
    expect(h.item(5).el.getAttribute('aria-checked')).toBe('true');
    expect(h.item(2).el.getAttribute('aria-checked')).toBe('false');
    expect(VIDEO_SPEED_MENU_ESCAPE_PRIORITY).toBeGreaterThan(VIDEO_FULLSCREEN_ESCAPE_PRIORITY);
  });

  it('销毁清理：关闭菜单、注销全部事件监听与 Esc 层级，重复销毁安全', () => {
    const h = setup(1);
    const outside = new FakeElement(h.tracker);
    h.control.keydown('Enter');
    expect(h.controller.isOpen).toBe(true);
    h.tracker.current = outside;

    h.controller.destroy();
    expect(h.controller.isOpen).toBe(false);
    expect(h.menu.classes.has('is-open')).toBe(false);
    expect(h.menu.getAttribute('aria-hidden')).toBeNull();
    expect(h.doc.listenerCount('pointerdown')).toBe(0);
    expect(h.player.listenerCount('mouseleave')).toBe(0);
    expect(h.control.listenerCount('keydown')).toBe(0);
    expect(
      h.items.every(
        (item) => item.el.listenerCount('click') === 0 && item.el.listenerCount('keydown') === 0,
      ),
    ).toBe(true);
    expect(h.stack.size).toBe(1);
    expect(h.tracker.current).toBe(outside); // 销毁不抢焦点

    // 销毁后 Esc 落到窗口全屏；销毁后的交互不再产生效果
    expect(h.stack.dispatch(escapeEvent())).toBe(true);
    expect(h.fullscreenEscapes()).toBe(1);
    h.controller.toggle();
    expect(h.controller.isOpen).toBe(false);
    h.controller.destroy();
    expect(h.stack.size).toBe(1);

    const later = new FakeElement(h.tracker);
    h.controller.attachControl(later as unknown as SpeedMenuControlLike);
    expect(later.listenerCount('keydown')).toBe(0);
    expect(later.getAttribute('tabindex')).toBeNull();
  });
});
