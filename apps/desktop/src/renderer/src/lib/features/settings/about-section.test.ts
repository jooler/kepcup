import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const about = readFileSync(new URL('./AboutSection.svelte', import.meta.url), 'utf8');
const general = readFileSync(new URL('./GeneralSection.svelte', import.meta.url), 'utf8');
const settingsPage = readFileSync(new URL('./SettingsPage.svelte', import.meta.url), 'utf8');

describe('关于页结构（静态守卫）', () => {
  it('包含版本、更新状态与外链 / Star 横幅的挂载点', () => {
    for (const testId of [
      'settings-about',
      'about-version',
      'settings-update-row',
      'about-link-website',
      'about-link-changelog',
      'about-link-recent',
      'about-star-banner',
      'about-star-action',
      'about-star-dismiss',
    ]) {
      expect(about, testId).toContain(`data-testid="${testId}"`);
    }
    // 三个外链分别经 openLink 打开对应键；近期更新与 Star 引导都在。
    expect(about).toContain("openLink('website')");
    expect(about).toContain("openLink('changelog')");
    expect(about).toContain("openLink('recentUpdates')");
    expect(about).toContain("openLink('github')");
    expect(about).toContain('dismissStarBanner');
    // Star 横幅关闭仅本应用实例内存态：组件不碰任何持久化存储（旧键清理在 about-links 模块初始化）。
    expect(about).not.toContain('localStorage');
    expect(about).not.toContain('.setItem');
    expect(about).not.toContain('.getItem');
    expect(about).toContain('isStarBannerDismissed()');
    expect(about).toContain('dismissStarBanner()');
    // 暂无使用教程：不放使用教程入口按钮。
    expect(about).not.toMatch(/about\.(tutorial|guide)/i);
    expect(about).not.toContain('data-testid="about-link-tutorial"');
  });

  it('保留更新相位的既有交互钩子与二次确认', () => {
    for (const testId of [
      'settings-update-downloading',
      'settings-update-waiting',
      'settings-update-apply',
      'settings-update-confirm-box',
      'settings-update-keep-waiting',
      'settings-update-install-anyway',
      'settings-update-skipped',
      'settings-update-download-skipped',
      'settings-check-update',
      'settings-update-managed',
    ]) {
      expect(about, testId).toContain(`data-testid="${testId}"`);
    }
    expect(about).toContain('updateStore.applyWithFeedback()');
    expect(about).toContain('updateStore.downloadSkippedInteractive()');
    expect(about).toContain('updateStore.checkInteractive()');
    expect(about).toContain('updateStore.keepWaiting()');
  });

  it('下载完成后右上角按钮是重启按钮（不再显示「更新到 vX」）', () => {
    const start = about.indexOf("{#if updateView.action === 'restart'}");
    const end = about.indexOf("{:else if updateView.action === 'interrupt'}");
    expect(start, 'restart 分支应存在').toBeGreaterThan(0);
    expect(end, 'restart 分支应在 interrupt 之前').toBeGreaterThan(start);
    const restartBlock = about.slice(start, end);
    expect(restartBlock, '复用重启 / 安装更新逻辑').toContain(
      'onclick={() => void updateStore.applyWithFeedback()}',
    );
    expect(restartBlock, '改为重启图标').toContain('<RefreshCw');
    expect(restartBlock, '重启按钮不再用下载图标').not.toContain('<Download');
    expect(restartBlock, '文案由 aboutUpdateView 的 labelKey 映射').toContain('{actionLabel}');
    // 「更新到 vX」是下载前语义：关于页不再引用该文案键。
    expect(about).not.toContain("'about.updateTo'");
  });

  it('更新设置已从「通用」迁出，不再保留旧入口与更新逻辑', () => {
    for (const stale of [
      'settings-update-row',
      'settings-check-update',
      'updateStore',
      'resolveUpdateAvailability',
    ]) {
      expect(general, stale).not.toContain(stale);
    }
  });

  it('页面头部在关于分区带信息图标', () => {
    expect(settingsPage).toContain("activeSection === 'about'");
  });
});
