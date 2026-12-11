import { describe, expect, it } from 'vitest';
import {
  botHomeErrorKey,
  formatBytes,
  formatEntryKind,
  summaryLabel,
  withApproxPrefix,
} from './bot-home';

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

  it('maps entry kinds to label keys', () => {
    expect(formatEntryKind('file')).toBe('botHome.kindFile');
    expect(formatEntryKind('dir')).toBe('botHome.kindDir');
    expect(formatEntryKind('link')).toBe('botHome.kindLink');
    expect(formatEntryKind('other')).toBe('botHome.kindOther');
  });

  it('prefixes approximate values only when the scan was truncated', () => {
    expect(withApproxPrefix('12.0 KB', false, '约 ')).toBe('12.0 KB');
    expect(withApproxPrefix('12.0 KB', true, '约 ')).toBe('约 12.0 KB');
    expect(withApproxPrefix('7', true, '~')).toBe('~7');
  });

  it('builds the summary label with the approximate prefix on both facts', () => {
    expect(summaryLabel({ bytes: 2048, files: 3, truncated: false }, '约 ')).toEqual({
      bytesText: '2.0 KB',
      filesText: '3',
    });
    expect(summaryLabel({ bytes: 2048, files: 300, truncated: true }, '约 ')).toEqual({
      bytesText: '约 2.0 KB',
      filesText: '约 300',
    });
  });

  it('maps only the bot home error codes to their text keys', () => {
    expect(botHomeErrorKey('BOT_HOME_BUSY')).toBe('chats.errorCode.BOT_HOME_BUSY');
    expect(botHomeErrorKey('BOT_HOME_INVALID')).toBe('chats.errorCode.BOT_HOME_INVALID');
    expect(botHomeErrorKey('BOT_HOME_READ_ONLY')).toBe('chats.errorCode.BOT_HOME_READ_ONLY');
    expect(botHomeErrorKey('NOT_FOUND')).toBeNull();
    expect(botHomeErrorKey(undefined)).toBeNull();
  });
});
