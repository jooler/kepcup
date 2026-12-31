import { describe, expect, it } from 'vitest';
import {
  connectOAuthProviderLabel,
  connectOAuthSupported,
  getConnectAccountApi,
  parseConnectAccountError,
  type ConnectAccountApi,
} from './platform-connect-account';

describe('platform.connectAccount 访问口', () => {
  it('解析主进程 JSON 错误载荷（code / message / retryAfterSec）', () => {
    const error = new Error(
      JSON.stringify({
        code: 'SMS_RESEND_TOO_SOON',
        message: 'resend too soon',
        details: { retryAfterSec: 42 },
        retryAfterSec: 42,
      }),
    );
    expect(parseConnectAccountError(error)).toEqual({
      code: 'SMS_RESEND_TOO_SOON',
      message: 'resend too soon',
      retryAfterSec: 42,
    });
  });

  it('retryAfterSec 仅存在于 details 时也能取出；非法 JSON 透出原文', () => {
    const fromDetails = new Error(
      JSON.stringify({
        code: 'SMS_RATE_LIMITED',
        message: 'rate limited',
        details: { retryAfterSec: 7 },
      }),
    );
    expect(parseConnectAccountError(fromDetails).retryAfterSec).toBe(7);

    expect(parseConnectAccountError(new Error('plain failure'))).toEqual({
      code: null,
      message: 'plain failure',
      retryAfterSec: null,
    });
  });

  it('平台方法齐全才返回 API，否则为 null', () => {
    const scope = globalThis as { window?: unknown };
    const previous = scope.window;
    try {
      scope.window = { kepcup: { platform: {} } };
      expect(getConnectAccountApi()).toBeNull();

      const user = {
        userId: 'u',
        displayName: 'U',
        avatarUrl: null,
        bio: null,
        phoneMasked: null,
      };
      const api: ConnectAccountApi = {
        status: async () => ({ authenticated: false, user: null }),
        sendCode: async () => ({ requestId: 'r', expiresInSec: 300, resendAfterSec: 60 }),
        login: async () => ({
          authenticated: true,
          user,
          isNewUser: false,
        }),
        logout: async () => ({ ok: true }),
        getProfile: async () => user,
        updateProfile: async () => user,
        uploadAvatar: async () => user,
        listOAuthProviders: async () => ({
          providers: [{ provider: 'github', enabled: true, displayName: null, reason: null }],
          smsEnabled: true,
        }),
        oauthLogin: async () => ({
          authenticated: true,
          user,
          isNewUser: false,
        }),
        cancelOAuth: async () => ({ cancelled: false }),
      };
      scope.window = { kepcup: { platform: { connectAccount: api } } };
      expect(getConnectAccountApi()).toBe(api);

      scope.window = { kepcup: { platform: { connectAccount: { status: api.status } } } };
      expect(getConnectAccountApi()).toBeNull();

      scope.window = {
        kepcup: {
          platform: {
            connectAccount: {
              status: api.status,
              sendCode: api.sendCode,
              login: api.login,
              logout: api.logout,
              getProfile: api.getProfile,
              updateProfile: api.updateProfile,
            },
          },
        },
      };
      expect(getConnectAccountApi()).toBeNull();

      // 旧 preload（未带 OAuth 三方法）仍视为可用：入口不能因 OAuth 能力缺失而消失。
      scope.window = {
        kepcup: {
          platform: {
            connectAccount: {
              status: api.status,
              sendCode: api.sendCode,
              login: api.login,
              logout: api.logout,
              getProfile: api.getProfile,
              updateProfile: api.updateProfile,
              uploadAvatar: api.uploadAvatar,
            },
          },
        },
      };
      const legacy = getConnectAccountApi();
      expect(legacy).not.toBeNull();
      expect(connectOAuthSupported(legacy)).toBe(false);
      expect(connectOAuthSupported(api)).toBe(true);
      expect(connectOAuthSupported(null)).toBe(false);
    } finally {
      if (previous === undefined) {
        delete scope.window;
      } else {
        scope.window = previous;
      }
    }
  });

  it('第三方登录按钮展示名优先用服务端 displayName，缺省用各 provider 标准名', () => {
    expect(connectOAuthProviderLabel({ provider: 'github', displayName: null })).toBe('GitHub');
    expect(connectOAuthProviderLabel({ provider: 'microsoft', displayName: 'Microsoft' })).toBe(
      'Microsoft',
    );
    expect(connectOAuthProviderLabel({ provider: 'google' })).toBe('Google');
    expect(connectOAuthProviderLabel({ provider: 'apple', displayName: '  ' })).toBe('Apple');
    expect(connectOAuthProviderLabel({ provider: 'wechat' })).toBe('微信');
    expect(connectOAuthProviderLabel({ provider: 'github', displayName: 'GitHub 登录' })).toBe(
      'GitHub 登录',
    );
  });
});
