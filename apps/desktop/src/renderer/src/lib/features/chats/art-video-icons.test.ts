import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ART_VIDEO_BASE_OPTIONS,
  VIDEO_SPEED_ICON_PATHS,
  VIDEO_SPEED_ICON_SIZE_PX,
  VIDEO_SPEED_ICON_VIEWBOX,
  VIDEO_WINDOW_FULLSCREEN_ENTER_ICON_SIZE_PX,
  VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_HTML,
  VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_PATH,
  VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_SIZE_PX,
  VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
  VIDEO_WINDOW_FULLSCREEN_ICON_PATH,
  createVideoSpeedIcon,
} from './art-video-options';

/**
 * ArtPlayer 控制条两个自定义图标（1x 速表 / 窗口全屏对角箭头）的 DOM 结构与样式规则：
 * 没有真实 DOM / CSS 引擎，用记录节点结构与解析 <style> 规则做比源码字符串断言更实质的验证。
 */

class FakeSvgNode {
  readonly attrs = new Map<string, string>();
  readonly children: FakeSvgNode[] = [];
  constructor(
    readonly namespace: string,
    readonly tag: string,
  ) {}
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  append(child: FakeSvgNode): void {
    this.children.push(child);
  }
}

function createFakeDocument(): { doc: Document; nodes: FakeSvgNode[] } {
  const nodes: FakeSvgNode[] = [];
  const doc = {
    createElementNS: (namespace: string, tag: string): FakeSvgNode => {
      const node = new FakeSvgNode(namespace, tag);
      nodes.push(node);
      return node;
    },
  } as unknown as Document;
  return { doc, nodes };
}

function readPlayerSource(): string {
  return readFileSync(new URL('./ArtVideoPlayer.svelte', import.meta.url), 'utf8');
}

/** 解析 ArtVideoPlayer 的 <style>：去掉 :global(...) 包裹与注释，按选择器合并声明块。 */
function parseStyleRules(svelte: string): Map<string, string> {
  const style = svelte.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
  const css = style.replace(/:global\(([^)]*)\)/g, '$1').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = new Map<string, string>();
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1]!.split(',').map((selector) => selector.trim().replace(/\s+/g, ' '));
    for (const selector of selectors) {
      rules.set(selector, `${rules.get(selector) ?? ''}\n${match[2]!}`);
    }
  }
  return rules;
}

function rule(rules: Map<string, string>, selector: string): string {
  const body = rules.get(selector);
  if (body === undefined) throw new Error(`缺少样式规则：${selector}`);
  return body;
}

function declaration(body: string, property: string): string | null {
  const match = body.match(new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+)`));
  return match === null ? null : match[1]!.trim();
}

describe('控制条图标 DOM 结构（createVideoSpeedIcon）', () => {
  it('生成带 viewBox / class / aria-hidden 的内联 SVG，两条路径均用 currentColor 填充', () => {
    const { doc, nodes } = createFakeDocument();
    const svg = createVideoSpeedIcon(doc) as unknown as FakeSvgNode;

    expect(nodes).toHaveLength(3);
    expect(svg.tag).toBe('svg');
    expect(svg.namespace).toBe('http://www.w3.org/2000/svg');
    expect(svg.attrs.get('viewBox')).toBe(VIDEO_SPEED_ICON_VIEWBOX);
    expect(svg.attrs.get('class')).toBe('kepcup-art-speed-icon-svg');
    expect(svg.attrs.get('aria-hidden')).toBe('true');
    expect(svg.attrs.get('focusable')).toBe('false');
    expect(svg.children).toHaveLength(VIDEO_SPEED_ICON_PATHS.length);

    svg.children.forEach((path, index) => {
      expect(path.tag).toBe('path');
      expect(path.namespace).toBe('http://www.w3.org/2000/svg');
      expect(path.attrs.get('d')).toBe(VIDEO_SPEED_ICON_PATHS[index]);
      expect(path.attrs.get('fill')).toBe('currentColor');
    });
    // 不写死白色，避免在亮色控制条上失效。
    const serialized = [
      ...svg.attrs.values(),
      ...svg.children.flatMap((c) => [...c.attrs.values()]),
    ];
    expect(serialized.some((value) => /#fff/i.test(value))).toBe(false);
  });

  it('窗口全屏两态图标 HTML：分别用对角展开与四角收缩路径，都只带 currentColor 与 1024 viewBox', () => {
    for (const [html, path, modifier] of [
      [
        VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
        VIDEO_WINDOW_FULLSCREEN_ICON_PATH,
        'kepcup-art-fullscreen-icon-enter',
      ],
      [
        VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_HTML,
        VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_PATH,
        'kepcup-art-fullscreen-icon-exit',
      ],
    ] as const) {
      expect(html).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(html).toContain('viewBox="0 0 1024 1024"');
      expect(html).toContain(`class="kepcup-art-fullscreen-icon-svg ${modifier}"`);
      expect(html).toContain(`d="${path}"`);
      expect(html).toContain('fill="currentColor"');
      expect(html).not.toMatch(/#fff/i);
      expect(html).not.toContain('p-id');
      expect(html).not.toContain('class="icon"');
      expect(html).not.toContain('width="200"');
      expect(html).not.toContain('height="200"');
    }
    expect(VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_PATH).not.toBe(VIDEO_WINDOW_FULLSCREEN_ICON_PATH);
    expect(ART_VIDEO_BASE_OPTIONS.icons).toEqual({
      fullscreenWebOn: VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
      fullscreenWebOff: VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_HTML,
    });
  });
});

describe('控制条图标样式规则（ArtVideoPlayer <style>）', () => {
  const player = readPlayerSource();
  const rules = parseStyleRules(player);

  it('1x 图标态与非 1x 文字态由 .is-default-rate 互斥切换', () => {
    expect(declaration(rule(rules, '.kepcup-art-speed-icon'), 'display')).toBe('none');
    expect(
      declaration(
        rule(rules, '.kepcup-art-speed-content.is-default-rate .kepcup-art-speed-icon'),
        'display',
      ),
    ).toBe('inline-flex');
    expect(
      declaration(
        rule(rules, '.kepcup-art-speed-content.is-default-rate .kepcup-art-speed-label'),
        'display',
      ),
    ).toBe('none');
    // 非默认态下文字槽没有隐式隐藏，且单行不换行。
    expect(declaration(rule(rules, '.kepcup-art-speed-label'), 'display')).toBeNull();
    expect(declaration(rule(rules, '.kepcup-art-speed-label'), 'white-space')).toBe('nowrap');
  });

  it('图标尺寸：速表 24px、全屏进入 15.3px、全屏退出 18.1px，两态视觉尺寸一致且全屏小于速表', () => {
    const speedRule = rule(rules, '.kepcup-art-speed-icon .kepcup-art-speed-icon-svg');
    expect(declaration(speedRule, 'display')).toBe('block');
    expect(declaration(speedRule, 'width')).toBe(`${VIDEO_SPEED_ICON_SIZE_PX}px`);
    expect(declaration(speedRule, 'height')).toBe(`${VIDEO_SPEED_ICON_SIZE_PX}px`);
    expect(declaration(speedRule, 'fill')).toBe('currentColor');

    const fullscreenBaseRule = rule(rules, '.art-icon .kepcup-art-fullscreen-icon-svg');
    expect(declaration(fullscreenBaseRule, 'display')).toBe('block');
    expect(declaration(fullscreenBaseRule, 'fill')).toBe('currentColor');
    expect(declaration(fullscreenBaseRule, 'width')).toBeNull();

    for (const [selector, size] of [
      ['.art-icon .kepcup-art-fullscreen-icon-enter', VIDEO_WINDOW_FULLSCREEN_ENTER_ICON_SIZE_PX],
      ['.art-icon .kepcup-art-fullscreen-icon-exit', VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_SIZE_PX],
    ] as const) {
      const body = rule(rules, selector);
      expect(declaration(body, 'width')).toBe(`${size}px`);
      expect(declaration(body, 'height')).toBe(`${size}px`);
    }

    // 路径内容占 viewBox 的宽高占比：速表约 75%×60%，进入态对角箭头约 98.2%×99.4%，
    // 退出态四角箭头约 82.9%×82.9%。全屏进入态在初版 18px 基础上按用户目测要求
    // 缩小为 0.85 倍（15.3px）；退出态按同一视觉尺寸反推为约 18.1px，切换不跳动。
    expect(VIDEO_WINDOW_FULLSCREEN_ENTER_ICON_SIZE_PX).toBeCloseTo(18 * 0.85, 5);
    expect(VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_SIZE_PX).toBeCloseTo(
      (VIDEO_WINDOW_FULLSCREEN_ENTER_ICON_SIZE_PX * 0.982) / 0.829,
      1,
    );
    const speedVisualWidth = VIDEO_SPEED_ICON_SIZE_PX * 0.751;
    const enterVisualWidth = VIDEO_WINDOW_FULLSCREEN_ENTER_ICON_SIZE_PX * 0.982;
    const exitVisualWidth = VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_SIZE_PX * 0.829;
    expect(enterVisualWidth).toBeCloseTo(exitVisualWidth, 1);
    expect(Math.abs(enterVisualWidth - exitVisualWidth)).toBeLessThan(0.05);
    expect(enterVisualWidth).toBeLessThan(speedVisualWidth);
    expect(exitVisualWidth).toBeLessThan(speedVisualWidth);
    expect(VIDEO_WINDOW_FULLSCREEN_ENTER_ICON_SIZE_PX).toBeLessThan(VIDEO_SPEED_ICON_SIZE_PX);
    expect(VIDEO_WINDOW_FULLSCREEN_EXIT_ICON_SIZE_PX).toBeLessThan(VIDEO_SPEED_ICON_SIZE_PX);

    // 三个选择器都是两个类（压过 ArtPlayer 自带的 `.art-video-player svg`）且走 currentColor。
    for (const selector of [
      '.kepcup-art-speed-icon .kepcup-art-speed-icon-svg',
      '.art-icon .kepcup-art-fullscreen-icon-svg',
      '.art-icon .kepcup-art-fullscreen-icon-enter',
      '.art-icon .kepcup-art-fullscreen-icon-exit',
    ]) {
      expect(selector.split('.').filter(Boolean)).toHaveLength(2);
      expect(rule(rules, selector)).not.toMatch(/#fff/i);
    }
    expect(player).not.toContain('width: 20px');
  });

  it('倍速按钮内容宽度固定，1x 图标态与非 1x 文字态切换不抖动', () => {
    const contentRule = rule(rules, '.kepcup-art-speed-content');
    expect(declaration(contentRule, 'width')).toBe('34px');
    expect(declaration(contentRule, 'min-width')).toBeNull();
    const widthOverrides = [...rules.entries()].filter(
      ([selector, body]) =>
        selector.includes('.kepcup-art-speed-content') &&
        selector !== '.kepcup-art-speed-content' &&
        declaration(body, 'width') !== null,
    );
    expect(widthOverrides).toEqual([]);
  });
});
