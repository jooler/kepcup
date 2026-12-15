import { describe, expect, it } from 'vitest';
import { formatBytes, withApproxPrefix } from './bot-home';

describe('bot home formatting', () => {
  it('formats bytes in B / KB / MB / GB with one decimal', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1.0 GB');
    expect(formatBytes(3.5 * 1024 * 1024 * 1024)).toBe('3.5 GB');
  });

  it('degrades negative / non-finite input to 0 B', () => {
    expect(formatBytes(-1)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
  });

  it('prefixes approximate values only when the scan was truncated', () => {
    expect(withApproxPrefix('12.0 KB', false, '约 ')).toBe('12.0 KB');
    expect(withApproxPrefix('12.0 KB', true, '约 ')).toBe('约 12.0 KB');
    expect(withApproxPrefix('7', true, '~')).toBe('~7');
  });
});
