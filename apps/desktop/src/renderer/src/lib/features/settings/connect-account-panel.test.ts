import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

const panel = readFileSync(new URL('./ConnectAccountPanel.svelte', import.meta.url), 'utf8');
const profile = readFileSync(new URL('./ProfileSection.svelte', import.meta.url), 'utf8');

describe('个人资料 → KepCup Connect（静态守卫）', () => {
  it('入口在桌面端点且 platform.connectAccount 可用时始终出现（不限开发环境），点进二级视图有返回', () => {
    expect(profile).toContain("ENDPOINT_KIND === 'desktop' && getConnectAccountApi() !== null");
    expect(profile).not.toContain('connectEntryVisible');
    expect(profile).toContain("t('settings.profileMenuConnect')");
    expect(profile).toContain("view: 'connect'");
    expect(profile).toContain('<ConnectAccountPanel />');
    expect(profile).toContain('data-testid="profile-back"');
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
    // 资料更新成功后同步到常驻 Connect 状态（左栏 / 对话 / 本地成员快照立即刷新）。
    expect(panel).toContain('connectIm.applyAccountProfile');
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
