import { describe, expect, test } from 'vitest';
import { shellOpenExternalInputSchema } from '@kepcup/shared';
import { isOpenableExternalUrl, shellMethodSpecs } from './shell-methods';

describe('shell.openExternal (main process, port B)', () => {
  test('only https, or http to a loopback IP literal, may be opened', () => {
    for (const ok of [
      'https://auth.example.com/authorize?client_id=x&state=y',
      'http://127.0.0.1:47615/callback',
      'http://[::1]:8080/x',
    ]) {
      expect(isOpenableExternalUrl(ok), ok).toBe(true);
    }
    for (const bad of [
      'http://example.com/',
      'http://localhost:3000/',
      'http://127.0.0.1.evil.com/',
      'http://192.168.1.2/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'ms-msdt:/id PCWDiagnostic',
      'x-apple.systempreferences:com.apple.preference.security',
      'https://user:pw@example.com/',
      'not a url',
      '',
    ]) {
      expect(isOpenableExternalUrl(bad), bad).toBe(false);
    }
  });

  test('rejected URLs never reach the OS; accepted ones are normalised and opened', async () => {
    const opened: string[] = [];
    const specs = shellMethodSpecs(async (url) => {
      opened.push(url);
    });
    const spec = specs['shell.openExternal'];
    expect(await spec.handle({ url: 'file:///etc/passwd' })).toEqual({ ok: false });
    expect(await spec.handle({ url: 'http://example.com/' })).toEqual({ ok: false });
    expect(opened).toEqual([]);
    expect(await spec.handle({ url: 'https://auth.example.com/a b' })).toEqual({ ok: true });
    expect(opened).toEqual(['https://auth.example.com/a%20b']);
  });

  test('an OS failure is reported as ok:false instead of throwing', async () => {
    const specs = shellMethodSpecs(async () => {
      throw new Error('no handler');
    });
    expect(await specs['shell.openExternal'].handle({ url: 'https://example.com/' })).toEqual({
      ok: false,
    });
  });

  test('reconnect authorization URLs exceeding 8192 chars pass the input schema', () => {
    // 重新授权按设计全量回拼已授予 scope（D73：重新授权绝不能丢掉以前授予/追加过的
    // scope），授权 URL 随授权服务器支持的 scope 列表增长——Cloudflare 2026-12 实测
    // 500+ scope 时授权 URL 8540 字符，旧 8192 上限会把它拒成
    // 「Invalid input for shell.openExternal」。协议 / 主机 / 凭据校验才是真正防线。
    const scopes = Array.from(
      { length: 420 },
      (_, i) => `access-zone-${i}.read access-zone-${i}.write`,
    ).join(' ');
    const url = `https://mcp.example.com/authorize?response_type=code&client_id=x&redirect_uri=http%3A%2F%2F127.0.0.1%3A19999%2Foauth%2Fcallback&state=${'s'.repeat(43)}&scope=${encodeURIComponent(scopes)}`;
    expect(url.length).toBeGreaterThan(8192);
    expect(shellOpenExternalInputSchema.safeParse({ url }).success).toBe(true);
    // 形态防线不变：空串 / 非字符串仍拒。
    expect(shellOpenExternalInputSchema.safeParse({ url: '' }).success).toBe(false);
    expect(shellOpenExternalInputSchema.safeParse({}).success).toBe(false);
  });
});
