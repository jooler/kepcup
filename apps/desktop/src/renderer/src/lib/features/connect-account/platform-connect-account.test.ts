import { describe, expect, it } from 'vitest';
import {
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

      const api: ConnectAccountApi = {
        status: async () => ({ authenticated: false, user: null }),
        sendCode: async () => ({ requestId: 'r', expiresInSec: 300, resendAfterSec: 60 }),
        login: async () => ({
          authenticated: true,
          user: { userId: 'u', displayName: 'U', avatarUrl: null, phoneMasked: null },
          isNewUser: false,
        }),
        logout: async () => ({ ok: true }),
      };
      scope.window = { kepcup: { platform: { connectAccount: api } } };
      expect(getConnectAccountApi()).toBe(api);

      scope.window = { kepcup: { platform: { connectAccount: { status: api.status } } } };
      expect(getConnectAccountApi()).toBeNull();
    } finally {
      if (previous === undefined) {
        delete scope.window;
      } else {
        scope.window = previous;
      }
    }
  });
});
