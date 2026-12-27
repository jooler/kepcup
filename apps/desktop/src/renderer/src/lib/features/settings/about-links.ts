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

/**
 * Star 横幅关闭状态：仅当前应用实例的内存态（模块级），不落任何持久化存储。
 * 实例内切换设置页仍保持已关闭；应用重启后横幅重新出现。
 */
let starBannerDismissed = false;

/** 旧版本曾把关闭状态写在 localStorage 的键；现在只在初始化时清掉残留，不再读取。 */
export const STAR_BANNER_LEGACY_STORAGE_KEY = 'kepcup.about.star-banner-dismissed';

export interface AboutLegacyStorage {
  removeItem(key: string): void;
}

/** 清理旧版本持久化的关闭标记（存储不可用 / 抛错时静默跳过）。 */
export function clearLegacyStarBannerPreference(
  storage: AboutLegacyStorage | null | undefined,
): void {
  if (storage === null || storage === undefined) return;
  try {
    storage.removeItem(STAR_BANNER_LEGACY_STORAGE_KEY);
  } catch {
    // 隐私模式 / 存储不可用：无残留可清。
  }
}

// 模块首次加载（渲染进程启动）时清一次旧键；之后不再碰任何存储。
try {
  clearLegacyStarBannerPreference(globalThis.localStorage);
} catch {
  // 非浏览器上下文 / 访问 localStorage 抛错：无残留可清。
}

/** 本应用实例内是否已关闭 Star 横幅（纯内存态，不读任何存储）。 */
export function isStarBannerDismissed(): boolean {
  return starBannerDismissed;
}

/** 关闭 Star 横幅：仅当前应用实例内生效，应用重启后恢复显示。 */
export function dismissStarBanner(): void {
  starBannerDismissed = true;
}

/** 复位内存态，仅供单测隔离用例（模拟应用重启）。 */
export function resetStarBannerDismissal(): void {
  starBannerDismissed = false;
}
