import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ART_VIDEO_BASE_OPTIONS,
  VIDEO_SPEED_ICON_PATHS,
  VIDEO_SPEED_ICON_SIZE_PX,
  VIDEO_SPEED_ICON_VIEWBOX,
  VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
  VIDEO_WINDOW_FULLSCREEN_ICON_PATH,
  VIDEO_WINDOW_FULLSCREEN_ICON_SIZE_PX,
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

  it('窗口全屏图标 HTML 同样只带 currentColor 与 1024 viewBox，不带写死颜色 / 冗余属性', () => {
    expect(VIDEO_WINDOW_FULLSCREEN_ICON_HTML).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(VIDEO_WINDOW_FULLSCREEN_ICON_HTML).toContain('viewBox="0 0 1024 1024"');
    expect(VIDEO_WINDOW_FULLSCREEN_ICON_HTML).toContain(`d="${VIDEO_WINDOW_FULLSCREEN_ICON_PATH}"`);
    expect(VIDEO_WINDOW_FULLSCREEN_ICON_HTML).toContain('fill="currentColor"');
    expect(VIDEO_WINDOW_FULLSCREEN_ICON_HTML).not.toMatch(/#fff/i);
    expect(ART_VIDEO_BASE_OPTIONS.icons).toEqual({
      fullscreenWebOn: VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
      fullscreenWebOff: VIDEO_WINDOW_FULLSCREEN_ICON_HTML,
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

  it('图标尺寸：速表 24px、全屏 15.3px（18px 的 0.85 倍），全屏视觉宽小于速表', () => {
    const speedRule = rule(rules, '.kepcup-art-speed-icon .kepcup-art-speed-icon-svg');
    expect(declaration(speedRule, 'display')).toBe('block');
    expect(declaration(speedRule, 'width')).toBe(`${VIDEO_SPEED_ICON_SIZE_PX}px`);
    expect(declaration(speedRule, 'height')).toBe(`${VIDEO_SPEED_ICON_SIZE_PX}px`);
    expect(declaration(speedRule, 'fill')).toBe('currentColor');

    const fullscreenRule = rule(rules, '.art-icon .kepcup-art-fullscreen-icon-svg');
    expect(declaration(fullscreenRule, 'display')).toBe('block');
    expect(declaration(fullscreenRule, 'width')).toBe(`${VIDEO_WINDOW_FULLSCREEN_ICON_SIZE_PX}px`);
    expect(declaration(fullscreenRule, 'height')).toBe(`${VIDEO_WINDOW_FULLSCREEN_ICON_SIZE_PX}px`);
    expect(declaration(fullscreenRule, 'fill')).toBe('currentColor');

    // 速表路径内容约占 viewBox 75%×60%，全屏箭头约 98%×99%。
    // 全屏图标在初版 18px 基础上按用户目测要求缩小为 0.85 倍（15.3px），视觉宽约 15px，
    // 小于速表视觉宽约 18px。
    expect(VIDEO_WINDOW_FULLSCREEN_ICON_SIZE_PX).toBeCloseTo(18 * 0.85, 5);
    const speedVisualWidth = VIDEO_SPEED_ICON_SIZE_PX * 0.751;
    const fullscreenVisualWidth = VIDEO_WINDOW_FULLSCREEN_ICON_SIZE_PX * 0.982;
    expect(fullscreenVisualWidth).toBeLessThan(speedVisualWidth);
    expect(VIDEO_WINDOW_FULLSCREEN_ICON_SIZE_PX).toBeLessThan(VIDEO_SPEED_ICON_SIZE_PX);

    // 两个选择器都是两个类（压过 ArtPlayer 自带的 `.art-video-player svg`）且走 currentColor。
    for (const selector of [
      '.kepcup-art-speed-icon .kepcup-art-speed-icon-svg',
      '.art-icon .kepcup-art-fullscreen-icon-svg',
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
