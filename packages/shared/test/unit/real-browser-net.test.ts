import { describe, expect, test } from 'vitest';
import {
  CARD_KEYS,
  blockReasonText,
  decideBrowserRequest,
  getSettingItem,
  requestHostOf,
} from '@kepcup/shared';

describe('browser.real-driver settings catalog item', () => {
  test('is registered with user-only toggle, card and deep link (no domain allowlist)', () => {
    const item = getSettingItem('browser.real-driver');
    expect(item).toMatchObject({
      group: 'browser',
      scope: 'global',
      card: 'browser-real',
      write: { maxMode: 'user-only', via: 'catalog' },
      deepLink: { surface: 'settings', section: 'browser', anchor: 'browser-real' },
      store: {
        kind: 'settings',
        paths: ['browserRealEnabled'],
        generic: true,
      },
    });
    expect(item?.fields.map((field) => [field.name, field.type, field.path])).toEqual([
      ['enabled', 'toggle', 'browserRealEnabled'],
    ]);
    expect(CARD_KEYS).toContain('browser-real');
  });
});

describe('requestHostOf', () => {
  test('extracts lowercase host or null for invalid URL', () => {
    expect(requestHostOf('https://Example.COM/x')).toBe('example.com');
    expect(requestHostOf('not a url')).toBeNull();
  });
});

describe('page-unavailable reason text', () => {
  test('has a human readable message', () => {
    expect(blockReasonText('page-unavailable')).toContain('受控页面');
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
