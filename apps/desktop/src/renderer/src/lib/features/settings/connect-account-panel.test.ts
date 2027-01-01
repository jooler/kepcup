import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

const panel = readFileSync(new URL('./ConnectAccountPanel.svelte', import.meta.url), 'utf8');
const profile = readFileSync(new URL('./ProfileSection.svelte', import.meta.url), 'utf8');
const section = readFileSync(new URL('./ConnectSection.svelte', import.meta.url), 'utf8');

describe('KepCup Connect 独立设置分区（静态守卫）', () => {
  it('ConnectSection 左右两栏：左侧条目导航，右侧对应内容', () => {
    expect(section).toContain('data-testid="connect-two-pane"');
    expect(section).toContain('data-testid="connect-settings-nav"');
    expect(section).toContain('data-testid="connect-settings-detail"');
    // 左栏条目由注册表驱动（可扩展），顺序固定为账户 → 我的插件。
    expect(section).toContain('CONNECT_SETTINGS_ENTRIES');
    expect(section).toContain('connect-settings-nav-');
    expect(section).toContain('aria-current=');
  });

  it('「账户」第一位置渲染 ConnectAccountPanel，「我的插件」第二位置复用 ExtensionMine', () => {
    expect(section).toContain("import ConnectAccountPanel from './ConnectAccountPanel.svelte'");
    expect(section).toContain(
      "import ExtensionMine from '$lib/features/extension-center/ExtensionMine.svelte'",
    );
    expect(section).toContain('<ConnectAccountPanel />');
    expect(section).toContain('<ExtensionMine />');
    expect(section).toContain('data-testid="connect-settings-account"');
    expect(section).toContain('data-testid="connect-settings-my-plugins"');
    // 默认选中第一项（账户）：注册表第一项为 account。
    expect(section).toContain('CONNECT_SETTINGS_DEFAULT_ENTRY');
  });

  it('「我的插件」外框不给 padding：ExtensionMine 滚动容器铺满右栏，滚动条贴卡片右边框', () => {
    const start = section.indexOf('data-testid="connect-settings-my-plugins"');
    expect(start).toBeGreaterThan(-1);
    const tag = section.slice(section.lastIndexOf('<div', start), start);
    expect(tag).toContain('overflow-hidden');
    expect(tag).not.toMatch(/\b(px|p|pr|pl)-/);
  });

  it('Connect 已从「个人资料」移出：ProfileSection 不再承载登录入口', () => {
    expect(profile).not.toContain('ConnectAccountPanel');
    expect(profile).not.toContain('profile-connect-group');
    expect(profile).not.toContain("view: 'connect'");
    expect(profile).not.toContain('settings.profileMenuConnect');
    expect(profile).not.toContain('data-settings-anchor="profile-connect"');
  });

  it('面板提供手机号 / 验证码 / 倒计时 / 登录 / 退出交互', () => {
    for (const testId of [
      'profile-connect-loading',
      'profile-connect-load-error',
      'profile-connect-retry',
      'profile-connect-account',
      'profile-connect-display-name',
      'profile-connect-phone-masked',
      'profile-connect-user-id',
      'profile-connect-logout',
      'profile-connect-login-form',
      'profile-connect-phone',
      'profile-connect-phone-error',
      'profile-connect-code',
      'profile-connect-code-error',
      'profile-connect-send-code',
      'profile-connect-submit',
      'profile-connect-avatar',
      'profile-connect-avatar-pick',
      'profile-connect-avatar-input',
      'profile-connect-bio',
      'profile-connect-profile-form',
      'profile-connect-profile-save',
      'profile-connect-profile-error',
    ]) {
      expect(panel, testId).toContain(`data-testid="${testId}"`);
    }
    expect(panel).toContain('normalizePhoneInput');
    expect(panel).toContain('isValidE164Phone');
    expect(panel).toContain('startCountdown(result.resendAfterSec)');
    expect(panel).toContain('info.retryAfterSec');
    expect(panel).toContain('result.isNewUser');
    expect(panel).toContain('requestId');
  });

  it('面板不直接联网、不接触令牌（走主进程 platform.connectAccount）', () => {
    expect(panel).not.toContain('fetch(');
    expect(panel).not.toContain('accessToken');
    expect(panel).not.toContain('refreshToken');
    expect(panel).toContain('getConnectAccountApi');
    expect(panel).toContain('api.sendCode');
    expect(panel).toContain('api.login');
    expect(panel).toContain('api.status');
    expect(panel).toContain('api.logout');
    expect(panel).toContain('api.updateProfile');
    expect(panel).toContain('api.uploadAvatar');
    expect(panel).toContain('api.listOAuthProviders');
    expect(panel).toContain('api.oauthLogin');
    expect(panel).toContain('api.cancelOAuth');
    // 资料更新成功后同步到常驻 Connect 状态（左栏 / 对话 / 本地成员快照立即刷新）。
    expect(panel).toContain('connectIm.applyAccountProfile');
  });

  it('第三方登录：只在 enabled=true 时渲染按钮，region_restricted 按服务端字段提示，不改手机验证码入口', () => {
    expect(panel).toContain('oauthEnabledProviders');
    expect(panel).toContain('provider.enabled');
    expect(panel).toContain("provider.reason === 'region_restricted'");
    expect(panel).toContain('connectOAuthProviderLabel');
    expect(panel).toContain('profile-connect-oauth');
    expect(panel).toContain('profile-connect-oauth-cancel');
    expect(panel).toContain('profile-connect-oauth-region-hint');
    expect(panel).toContain('profile-connect-oauth-divider');
    // 第三方登录失败 / 边界错误码映射到本地化文案
    for (const code of [
      'PROVIDER_NOT_AVAILABLE',
      'OAUTH_RATE_LIMITED',
      'OAUTH_EXCHANGE_FAILED',
      'INVALID_STATE',
      'OAUTH_STATE_MISMATCH',
      'OAUTH_TIMEOUT',
      'OAUTH_CANCELLED',
      'OAUTH_PORT_IN_USE',
      'OAUTH_IN_PROGRESS',
      'INVALID_EXCHANGE_CODE',
      'EXCHANGE_CODE_EXPIRED',
      'PKCE_VERIFICATION_FAILED',
    ]) {
      expect(panel, code).toContain(`case '${code}'`);
    }
    // 登录面板位于「设置 → KepCup Connect」分区的「账户」条目内
    expect(section).toContain('<ConnectAccountPanel />');
    // 新 i18n key 双向都有
    for (const key of [
      'settings.profileConnectOrPhone',
      'settings.profileConnectOAuthButton',
      'settings.profileConnectOAuthWaiting',
      'settings.profileConnectOAuthCancel',
      'settings.profileConnectOAuthRegionRestricted',
      'settings.profileConnectErrorProviderUnavailable',
      'settings.profileConnectErrorOAuthRateLimited',
      'settings.profileConnectErrorOAuthExchangeFailed',
      'settings.profileConnectErrorOAuthState',
      'settings.profileConnectErrorOAuthTimeout',
      'settings.profileConnectErrorOAuthCancelled',
      'settings.profileConnectErrorOAuthPortInUse',
      'settings.profileConnectErrorOAuthInProgress',
      'settings.profileConnectErrorOAuthExchangeExpired',
    ]) {
      expect(Object.keys(zhCN), `zh-CN missing ${key}`).toContain(key);
      expect(Object.keys(enUS), `en-US missing ${key}`).toContain(key);
    }
  });

  it('登录后复用 AvatarCropper 裁切头像再上传，展示头像 / 昵称 / 简介编辑', () => {
    expect(panel).toContain("import AvatarCropper from '$lib/avatars/AvatarCropper.svelte'");
    expect(panel).toContain('<AvatarCropper');
    expect(panel).toContain('onCropConfirm');
    expect(panel).toContain('api.uploadAvatar');
    expect(panel).toContain('api.updateProfile');
    expect(panel).toContain('profile-connect-avatar-image');
    expect(panel).toContain('profile-connect-avatar-placeholder');
    expect(panel).toContain('MAX_DISPLAY_NAME_LENGTH = 60');
    expect(panel).toContain('MAX_BIO_LENGTH = 500');
  });

  it('头像：无头像用 User icon 占位，hover / 聚焦显示编辑 icon 按钮，移除右侧「更换头像」按钮', () => {
    // 占位符：不再用昵称首字母，改用图标（与左栏 Connect 条目无头像 icon 占位一致）
    expect(panel).not.toContain('avatarInitial');
    expect(panel).toContain('<User');
    expect(panel).toContain('data-testid="profile-connect-avatar-placeholder"');
    // 图片加载失败回退占位（不出现破图）
    expect(panel).toContain('onerror=');
    expect(panel).toContain('failedAvatarUrl');
    // hover / 键盘聚焦 / 无 hover 触屏环境都显示编辑入口
    expect(panel).toContain('group-hover:opacity-100');
    expect(panel).toContain('group-focus-within:opacity-100');
    expect(panel).toContain('focus-visible:opacity-100');
    expect(panel).toContain('[@media(hover:none)]:opacity-100');
    expect(panel).toContain('<Pencil');
    expect(panel).toContain('<LoaderCircle');
    expect(panel).toContain('aria-label={avatarUploading');
    expect(panel).toContain('title={avatarUploading');
    // 旧右侧「更换头像」按钮已移除：pickAvatar 只挂在头像上叠加的原生 button（编辑 icon 按钮）
    expect(panel.match(/onclick=\{pickAvatar\}/g) ?? []).toHaveLength(1);
    expect(panel).toMatch(
      /<button[\s\S]{0,800}?onclick=\{pickAvatar\}[\s\S]{0,400}?data-testid="profile-connect-avatar-pick"/,
    );
    expect(panel).toContain('disabled={avatarUploading}');
  });

  it('头像区不加说明文案：移除头像上方「已登录账号」与右侧提示，并删除对应 i18n key', () => {
    expect(panel).not.toContain('profileConnectAccountTitle');
    expect(panel).not.toContain('profileConnectAvatarHint');
    expect(panel).not.toContain('已登录账号');
    expect(panel).not.toContain('裁成正方形后上传');
    // 头像区是账号卡片的第一个内容，上方不再有标题行
    expect(panel).toMatch(
      /data-testid="profile-connect-account">\s*<div class="flex items-center gap-3">\s*<div class="group relative size-16/,
    );
    for (const key of [
      'settings.profileConnectAccountTitle',
      'settings.profileConnectAvatarHint',
    ]) {
      expect(Object.keys(zhCN), `zh-CN still has ${key}`).not.toContain(key);
      expect(Object.keys(enUS), `en-US still has ${key}`).not.toContain(key);
    }
  });

  it('面板用到的文案 key 在 zh-CN / en-US 都存在', () => {
    const keys = new Set<string>();
    for (const match of panel.matchAll(/\bt\('([^']+)'/g)) {
      if (match[1] !== undefined) keys.add(match[1]);
    }
    expect(keys.size).toBeGreaterThan(0);
    for (const key of keys) {
      expect(zhCN, `zh-CN missing ${key}`).toHaveProperty(key);
      expect(enUS, `en-US missing ${key}`).toHaveProperty(key);
    }
  });
});
