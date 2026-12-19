import { openExternalLink, type OpenExternalLinkDeps } from '../chats/external-link';

/**
 * 设置 → 关于 页的外链与横幅偏好（纯数据 / 纯逻辑，node 单测直接覆盖）。
 *
 * 链接都是源码里已存在的真实地址：官网取 `apps/website/astro.config.mjs` 的
 * `site`；GitHub 仓库与 Releases 取 `apps/website/src/i18n/links.ts` 与主进程
 * `update-sources.ts`（jooler/kepcup）。最近更新指向 GitHub Releases 的
 * `latest`（发布正文由 `docs/releases/v*.md` 上传，见 release 工作流）。
 * 打开动作复用对话外链同一条链路（桌面 IPC `shell:openExternal`，web 用
 * `window.open`），不新开网络请求。
 */
export const ABOUT_LINKS = {
  website: 'https://kepcup.app/',
  changelog: 'https://github.com/jooler/kepcup/releases',
  recentUpdates: 'https://github.com/jooler/kepcup/releases/latest',
  github: 'https://github.com/jooler/kepcup',
} as const;

export type AboutLinkKey = keyof typeof ABOUT_LINKS;

/** 按目录键打开外链；依赖可注入便于单测。 */
export async function openAboutLink(key: AboutLinkKey, deps: OpenExternalLinkDeps): Promise<void> {
  await openExternalLink(ABOUT_LINKS[key], deps);
}

/** GitHub Star 横幅关闭状态（设备级 UI 偏好，与其它一次性关闭提示同存 localStorage）。 */
export const STAR_BANNER_DISMISSED_KEY = 'kepcup.about.star-banner-dismissed';

export interface AboutPreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** 关闭过 Star 横幅则隐藏；localStorage 不可用 / 抛错时按未关闭处理。 */
export function isStarBannerDismissed(storage: AboutPreferenceStorage | null | undefined): boolean {
  if (storage === null || storage === undefined) return false;
  try {
    return storage.getItem(STAR_BANNER_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

/** 关闭 Star 横幅并持久化；持久化失败不影响本次隐藏。 */
export function dismissStarBanner(storage: AboutPreferenceStorage | null | undefined): void {
  if (storage === null || storage === undefined) return;
  try {
    storage.setItem(STAR_BANNER_DISMISSED_KEY, '1');
  } catch {
    // 配额满 / 隐私模式：只在本会话隐藏，不阻塞关闭。
  }
}
