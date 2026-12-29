import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EARLIER_AUTO_LOAD_THRESHOLD_PX,
  anchoredScrollTop,
  firstVisibleRowIndex,
  shouldAutoLoadEarlier,
} from './earlier-autoload';

function input(patch: Partial<Parameters<typeof shouldAutoLoadEarlier>[0]> = {}) {
  return {
    scrollTop: 120,
    hasEarlier: true,
    loadingEarlier: false,
    failed: false,
    loadingThisView: false,
    ...patch,
  };
}

describe('shouldAutoLoadEarlier', () => {
  it('只在距离顶部不超过阈值时触发', () => {
    expect(EARLIER_AUTO_LOAD_THRESHOLD_PX).toBe(200);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 0 }))).toBe(true);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 200 }))).toBe(true);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 201 }))).toBe(false);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 120, threshold: 100 }))).toBe(false);
    expect(shouldAutoLoadEarlier(input({ scrollTop: Number.NaN }))).toBe(false);
  });

  it('没有更早消息时停在顶部也不触发（hasEarlier=false）', () => {
    expect(shouldAutoLoadEarlier(input({ scrollTop: 0, hasEarlier: false }))).toBe(false);
  });

  it('同一视图在途 / store 正在加载 / 另一调用已在途时均去重', () => {
    expect(shouldAutoLoadEarlier(input({ loadingEarlier: true }))).toBe(false);
    expect(shouldAutoLoadEarlier(input({ loadingThisView: true }))).toBe(false);
  });

  it('失败后不再自动触发（避免无限重试循环），需显式重试', () => {
    expect(shouldAutoLoadEarlier(input({ scrollTop: 0, failed: true }))).toBe(false);
  });

  it('阈值边界含小数与负滚动位置', () => {
    expect(shouldAutoLoadEarlier(input({ scrollTop: -4 }))).toBe(true);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 199.5 }))).toBe(true);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 200.5 }))).toBe(false);
  });
});

describe('firstVisibleRowIndex', () => {
  it('跳过完全在视口上方的行，取第一条与视口相交的行', () => {
    const rows = [
      { top: -80, bottom: -10 },
      { top: -5, bottom: 40 },
      { top: 44, bottom: 100 },
    ];
    expect(firstVisibleRowIndex(rows, 0)).toBe(1);
  });

  it('没有与视口相交的行时返回 null', () => {
    expect(firstVisibleRowIndex([{ top: -60, bottom: -1 }], 0)).toBeNull();
    expect(firstVisibleRowIndex([], 0)).toBeNull();
  });

  it('刚好贴着视口顶边（bottom === viewportTop）的行不算可见', () => {
    expect(
      firstVisibleRowIndex(
        [
          { top: -30, bottom: 0 },
          { top: 4, bottom: 30 },
        ],
        0,
      ),
    ).toBe(1);
  });
});

describe('anchoredScrollTop', () => {
  it('前插使锚点下移时补偿同样的 scrollTop', () => {
    expect(anchoredScrollTop(0, 1200)).toBe(1200);
    expect(anchoredScrollTop(150, 640)).toBe(790);
  });

  it('浏览器原生滚动锚定已补偿（shift=0）时保持当前 scrollTop 不动', () => {
    expect(anchoredScrollTop(1350, 0)).toBe(1350);
  });

  it('负向位移夹到 0，非法数值安全兜底', () => {
    expect(anchoredScrollTop(20, -100)).toBe(0);
    expect(anchoredScrollTop(Number.NaN, 10)).toBe(0);
    expect(anchoredScrollTop(50, Number.NaN)).toBe(50);
  });
});

describe('MessageList 接线', () => {
  const source = readFileSync(new URL('./MessageList.svelte', import.meta.url), 'utf8');

  it('滚动与贴底后都会尝试自动加载，不再渲染正常态的加载按钮', () => {
    expect(source).toContain('maybeAutoLoadEarlier();');
    expect(source).toContain('shouldAutoLoadEarlier({');
    expect(source).not.toContain('onclick={() => void session.loadEarlier()}');
    expect(source).toContain('onclick={retryLoadEarlier}');
    expect(source).toContain('failedEarlierView === view');
  });

  it('前插后按锚点位移补偿 scrollTop，且顶部槽位固定高度', () => {
    expect(source).toContain('captureScrollAnchor(el)');
    expect(source).toContain('anchoredScrollTop(el.scrollTop, shift)');
    expect(source).toContain('await tick();');
    expect(source).toContain('class="mx-auto flex h-8 shrink-0 items-center justify-center"');
    expect(source).toContain('firstVisibleRowIndex(rows, el.getBoundingClientRect().top)');
  });

  it('前插更早消息不按尾部新消息处理（不贴底、不弹新消息提示）', () => {
    expect(source).toContain('previous.tailId === tailId');
    expect(source).toContain('previous.headId !== headId');
  });

  it('加载中文案在两个语言包均有定义', () => {
    const zh = readFileSync(new URL('../../i18n/locales/zh-CN.ts', import.meta.url), 'utf8');
    const en = readFileSync(new URL('../../i18n/locales/en-US.ts', import.meta.url), 'utf8');
    expect(zh).toContain("'chats.loadingEarlier':");
    expect(en).toContain("'chats.loadingEarlier':");
  });
});
