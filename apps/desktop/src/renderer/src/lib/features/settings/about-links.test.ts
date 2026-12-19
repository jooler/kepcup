import { describe, expect, it } from 'vitest';
import {
  ABOUT_LINKS,
  STAR_BANNER_DISMISSED_KEY,
  dismissStarBanner,
  isStarBannerDismissed,
  openAboutLink,
  type AboutPreferenceStorage,
} from './about-links';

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

describe('GitHub Star 横幅关闭偏好', () => {
  function memoryStorage(): AboutPreferenceStorage {
    const map = new Map<string, string>();
    return {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
    };
  }

  it('关闭后持久化并读回；未关闭 / 空存储返回 false', () => {
    const storage = memoryStorage();
    expect(isStarBannerDismissed(storage)).toBe(false);
    dismissStarBanner(storage);
    expect(storage.getItem(STAR_BANNER_DISMISSED_KEY)).toBe('1');
    expect(isStarBannerDismissed(storage)).toBe(true);
    expect(isStarBannerDismissed(null)).toBe(false);
    expect(isStarBannerDismissed(undefined)).toBe(false);
  });

  it('localStorage 抛错（隐私模式 / 配额满）时不崩且按未关闭处理', () => {
    const broken: AboutPreferenceStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(isStarBannerDismissed(broken)).toBe(false);
    expect(() => dismissStarBanner(broken)).not.toThrow();
    expect(() => dismissStarBanner(null)).not.toThrow();
  });
});
