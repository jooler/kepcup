import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ABOUT_LINKS,
  STAR_BANNER_LEGACY_STORAGE_KEY,
  clearLegacyStarBannerPreference,
  dismissStarBanner,
  isStarBannerDismissed,
  openAboutLink,
  resetStarBannerDismissal,
  type AboutLegacyStorage,
} from './about-links';

const aboutLinksSource = readFileSync(new URL('./about-links.ts', import.meta.url), 'utf8');

describe('关于页外链', () => {
  it('链接指向源码里的真实官网与 GitHub 仓库 / Releases', () => {
    expect(ABOUT_LINKS).toEqual({
      website: 'https://kepcup.app/',
      changelog: 'https://github.com/jooler/kepcup/releases',
      recentUpdates: 'https://github.com/jooler/kepcup/releases/latest',
      github: 'https://github.com/jooler/kepcup',
    });
    for (const url of Object.values(ABOUT_LINKS)) {
      expect(url.startsWith('https://')).toBe(true);
    }
  });

  it('桌面端经 openExternal 打开，web 端走 window.open', async () => {
    const opened: string[] = [];
    const windows: string[] = [];
    await openAboutLink('website', {
      desktop: true,
      openExternal: async (url) => {
        opened.push(url);
      },
    });
    expect(opened).toEqual([ABOUT_LINKS.website]);

    await openAboutLink('recentUpdates', {
      desktop: false,
      openWindow: (url) => {
        windows.push(url);
      },
    });
    expect(windows).toEqual([ABOUT_LINKS.recentUpdates]);
  });

  it('缺少对应打开能力时抛错（由组件提示，不静默失败）', async () => {
    await expect(openAboutLink('github', { desktop: true })).rejects.toThrow();
    await expect(openAboutLink('github', { desktop: false })).rejects.toThrow();
  });
});

describe('GitHub Star 横幅关闭状态（仅本应用实例内存态）', () => {
  beforeEach(() => {
    resetStarBannerDismissal();
  });

  it('默认显示；关闭后本实例内保持关闭；复位（模拟应用重启）后重新显示', () => {
    expect(isStarBannerDismissed()).toBe(false);
    dismissStarBanner();
    expect(isStarBannerDismissed()).toBe(true);
    resetStarBannerDismissal();
    expect(isStarBannerDismissed()).toBe(false);
  });

  it('关闭状态不落任何持久化存储（模块内无 getItem / setItem，dismiss 路径不碰存储）', () => {
    expect(aboutLinksSource).not.toMatch(/\.(getItem|setItem)\b/);
    expect(aboutLinksSource).not.toContain('localStorage.setItem');
    // 只做删除、不写值：整个模块里唯一的存储副作用是 removeItem 旧键。
    expect(aboutLinksSource.match(/\.removeItem\(/g)).toHaveLength(1);
    const dismissBody = /export function dismissStarBanner\(\)[^}]*}/.exec(aboutLinksSource)?.[0];
    expect(dismissBody, 'dismissStarBanner 应存在').toBeDefined();
    expect(dismissBody).not.toMatch(/storage|Storage|localStorage|removeItem|setItem/);
  });

  it('初始化时移除旧 localStorage 键，且不读取旧标记', () => {
    const removed: string[] = [];
    const storage: AboutLegacyStorage = {
      removeItem: (key) => {
        removed.push(key);
      },
    };
    clearLegacyStarBannerPreference(storage);
    expect(removed).toEqual([STAR_BANNER_LEGACY_STORAGE_KEY]);
    // 旧键即使用 '1' 残留也不影响本实例初始状态。
    expect(isStarBannerDismissed()).toBe(false);
  });

  it('存储不可用 / 抛错时不崩', () => {
    expect(() => clearLegacyStarBannerPreference(null)).not.toThrow();
    expect(() => clearLegacyStarBannerPreference(undefined)).not.toThrow();
    const broken: AboutLegacyStorage = {
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(() => clearLegacyStarBannerPreference(broken)).not.toThrow();
  });
});
