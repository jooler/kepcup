import { describe, expect, test } from 'vitest';
import {
  CARD_KEYS,
  blockReasonText,
  decideBrowserRequest,
  getSettingItem,
  matchesAllowedOrigins,
  parseAllowedOrigins,
  requestHostOf,
} from '@kepcup/shared';

describe('browser.real-driver settings catalog item', () => {
  test('is registered with user-only toggle, allowed origins field, card and deep link', () => {
    const item = getSettingItem('browser.real-driver');
    expect(item).toMatchObject({
      group: 'browser',
      scope: 'global',
      card: 'browser-real',
      write: { maxMode: 'user-only', via: 'catalog' },
      deepLink: { surface: 'settings', section: 'browser', anchor: 'browser-real' },
      store: {
        kind: 'settings',
        paths: ['browserRealEnabled', 'browserRealAllowedOrigins'],
        generic: true,
      },
    });
    expect(item?.fields.map((field) => [field.name, field.type, field.path])).toEqual([
      ['enabled', 'toggle', 'browserRealEnabled'],
      ['allowedOrigins', 'text', 'browserRealAllowedOrigins'],
    ]);
    expect(CARD_KEYS).toContain('browser-real');
  });
});

describe('parseAllowedOrigins', () => {
  test('splits by comma/newline, normalizes scheme/port/path/wildcard and lowercases', () => {
    expect(
      parseAllowedOrigins('Example.COM, https://docs.example.org:8443/path\n*.foo.test，bar.test'),
    ).toEqual(['example.com', 'docs.example.org', 'foo.test', 'bar.test']);
  });

  test('drops invalid entries and dedupes', () => {
    expect(parseAllowedOrigins(' ,, bad domain!, ..x, a..b, example.com, example.com ')).toEqual([
      'example.com',
    ]);
  });

  test('caps the list at 50 entries', () => {
    const raw = Array.from({ length: 60 }, (_, i) => `d${i}.test`).join('\n');
    expect(parseAllowedOrigins(raw)).toHaveLength(50);
  });

  test('empty input means no whitelist', () => {
    expect(parseAllowedOrigins('')).toEqual([]);
  });
});

describe('matchesAllowedOrigins', () => {
  test('empty list allows everything (network rules still apply)', () => {
    expect(matchesAllowedOrigins('anything.test', [])).toBe(true);
  });

  test('matches exact host and subdomains only (not suffix confusion)', () => {
    const allowed = ['example.com', 'sub.test'];
    expect(matchesAllowedOrigins('example.com', allowed)).toBe(true);
    expect(matchesAllowedOrigins('a.b.example.com', allowed)).toBe(true);
    expect(matchesAllowedOrigins('evil-example.com', allowed)).toBe(false);
    expect(matchesAllowedOrigins('example.com.evil.test', allowed)).toBe(false);
    expect(matchesAllowedOrigins('test', allowed)).toBe(false);
    expect(matchesAllowedOrigins('sub.test', allowed)).toBe(true);
  });
});

describe('requestHostOf', () => {
  test('extracts lowercase host or null for invalid URL', () => {
    expect(requestHostOf('https://Example.COM/x')).toBe('example.com');
    expect(requestHostOf('not a url')).toBeNull();
  });
});

describe('origin-not-allowed reason text', () => {
  test('has a human readable message', () => {
    expect(blockReasonText('origin-not-allowed')).toContain('允许域名');
  });
});

describe('decideBrowserRequest remains the shared baseline', () => {
  test('public allowed, private/metadata fail closed', () => {
    const context = { allowLoopback: false };
    expect(
      decideBrowserRequest({
        host: 'example.com',
        addresses: ['93.184.216.34'],
        scheme: 'https:',
        context,
      }).action,
    ).toBe('allow');
    expect(
      decideBrowserRequest({
        host: 'internal.test',
        addresses: ['10.0.0.1'],
        scheme: 'http:',
        context,
      }),
    ).toEqual({ action: 'cancel', reason: 'private-address' });
    expect(
      decideBrowserRequest({
        host: 'metadata.test',
        addresses: ['169.254.169.254'],
        scheme: 'http:',
        context,
      }),
    ).toEqual({ action: 'cancel', reason: 'metadata-address' });
  });
});
