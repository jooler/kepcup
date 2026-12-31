import { describe, expect, test } from 'vitest';
import {
  detectReadmeMediaMime,
  isBlockedReadmeMediaAddress,
  isBlockedReadmeMediaHostname,
  isConvertibleReadmeImageUrl,
  normalizeReadmeMediaMime,
  replaceReadmeImageUrls,
  scanReadmeImages,
  toKepcupMediaUrl,
} from '@kepcup/shared';

describe('readme image scanning', () => {
  test('scans markdown images and html img tags (quotes, case, title)', () => {
    const markdown = [
      '![a](https://cdn.example.com/a.png)',
      '![b](http://cdn.example.com/b.jpg "title")',
      '![c](<https://cdn.example.com/c.webp>)',
      '<img src="https://cdn.example.com/d.gif" alt="d">',
      "<IMG ALT='e' SRC='https://cdn.example.com/e.png' />",
      '<img src=https://cdn.example.com/f.png>',
    ].join('\n');
    const scan = scanReadmeImages(markdown);
    expect(scan.urls).toEqual([
      'https://cdn.example.com/a.png',
      'http://cdn.example.com/b.jpg',
      'https://cdn.example.com/c.webp',
      'https://cdn.example.com/d.gif',
      'https://cdn.example.com/e.png',
      'https://cdn.example.com/f.png',
    ]);
    expect(scan.refs).toHaveLength(6);
  });

  test('skips data:, relative, kepcup-media:// and non-http(s) urls', () => {
    const markdown = [
      '![a](data:image/png;base64,AAAA)',
      '![b](./local.png)',
      '![c](/assets/c.png)',
      '![d](kepcup-media://abc123)',
      '![e](ftp://example.com/e.png)',
      '<img src="data:image/gif;base64,AAAA">',
      '![ok](https://cdn.example.com/ok.png)',
    ].join('\n');
    const scan = scanReadmeImages(markdown);
    expect(scan.urls).toEqual(['https://cdn.example.com/ok.png']);
    expect(isConvertibleReadmeImageUrl('kepcup-media://abc')).toBe(false);
    expect(isConvertibleReadmeImageUrl('data:image/png;base64,AA')).toBe(false);
    expect(isConvertibleReadmeImageUrl('//cdn.example.com/a.png')).toBe(false);
    expect(isConvertibleReadmeImageUrl('HTTPS://cdn.example.com/a.png')).toBe(true);
  });

  test('skips images inside fenced code blocks', () => {
    const markdown = [
      '![real](https://cdn.example.com/real.png)',
      '```md',
      '![example](https://cdn.example.com/example.png)',
      '```',
      'after ![tail](https://cdn.example.com/tail.png)',
    ].join('\n');
    expect(scanReadmeImages(markdown).urls).toEqual([
      'https://cdn.example.com/real.png',
      'https://cdn.example.com/tail.png',
    ]);
  });

  test('dedupes urls and caps at 20 with over-limit list', () => {
    const lines: string[] = [];
    for (let i = 0; i < 22; i += 1) {
      lines.push(`![img${i}](https://cdn.example.com/${i}.png)`);
    }
    lines.push('![dup](https://cdn.example.com/0.png)');
    const scan = scanReadmeImages(lines.join('\n'));
    expect(scan.urls).toHaveLength(20);
    expect(scan.urls[0]).toBe('https://cdn.example.com/0.png');
    expect(scan.urls[19]).toBe('https://cdn.example.com/19.png');
    expect(scan.overLimitUrls).toEqual([
      'https://cdn.example.com/20.png',
      'https://cdn.example.com/21.png',
    ]);
    expect(scan.refs).toHaveLength(23);
  });

  test('replaces only URLs, preserving markdown and html syntax, including duplicates', () => {
    const markdown = [
      '# Demo',
      '![logo](https://cdn.example.com/a.png "Logo")',
      '<img src="https://cdn.example.com/b.jpg" alt="b" width="120">',
      '![again](<https://cdn.example.com/a.png>)',
      '![fail](https://cdn.example.com/fail.png)',
    ].join('\n');
    const next = replaceReadmeImageUrls(
      markdown,
      new Map([
        ['https://cdn.example.com/a.png', 'key_a'],
        ['https://cdn.example.com/b.jpg', 'key_b'],
      ]),
    );
    expect(next).toContain('![logo](kepcup-media://key_a "Logo")');
    expect(next).toContain('<img src="kepcup-media://key_b" alt="b" width="120">');
    expect(next).toContain('![again](<kepcup-media://key_a>)');
    expect(next).toContain('![fail](https://cdn.example.com/fail.png)');
    expect(toKepcupMediaUrl('key_a')).toBe('kepcup-media://key_a');
  });

  test('urls without a mediaKey keep their original external link', () => {
    const markdown = [
      '![a](https://cdn.example.com/0.png)',
      '![b](https://cdn.example.com/1.png)',
    ].join('\n');
    const next = replaceReadmeImageUrls(
      markdown,
      new Map([['https://cdn.example.com/0.png', 'key0']]),
    );
    expect(next).toContain('kepcup-media://key0');
    expect(next).toContain('https://cdn.example.com/1.png');
  });
});

describe('readme media private address guard', () => {
  test('blocks loopback, private, link-local, ULA and metadata addresses', () => {
    for (const address of [
      '127.0.0.1',
      '127.9.9.9',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isBlockedReadmeMediaAddress(address), address).toBe(true);
    }
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
      expect(isBlockedReadmeMediaAddress(address), address).toBe(false);
    }
  });

  test('blocks localhost and private ip literals by hostname, lets public hostnames through to DNS check', () => {
    expect(isBlockedReadmeMediaHostname('localhost')).toBe(true);
    expect(isBlockedReadmeMediaHostname('a.localhost')).toBe(true);
    expect(isBlockedReadmeMediaHostname('127.0.0.1')).toBe(true);
    expect(isBlockedReadmeMediaHostname('[::1]')).toBe(true);
    expect(isBlockedReadmeMediaHostname('192.168.0.2')).toBe(true);
    expect(isBlockedReadmeMediaHostname('fd00::1')).toBe(true);
    expect(isBlockedReadmeMediaHostname('example.com')).toBe(false);
    expect(isBlockedReadmeMediaHostname('8.8.8.8')).toBe(false);
    expect(isBlockedReadmeMediaHostname('')).toBe(true);
  });
});

describe('readme media mime detection', () => {
  test('normalizes content-type and sniffs magic bytes', () => {
    expect(normalizeReadmeMediaMime('image/png; charset=binary')).toBe('image/png');
    expect(normalizeReadmeMediaMime('IMAGE/JPG')).toBe('image/jpeg');
    expect(normalizeReadmeMediaMime('image/svg+xml')).toBeNull();
    expect(normalizeReadmeMediaMime('text/html')).toBeNull();

    expect(
      detectReadmeMediaMime(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe('image/png');
    expect(detectReadmeMediaMime(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectReadmeMediaMime(new TextEncoder().encode('GIF89a...'))).toBe('image/gif');
    expect(detectReadmeMediaMime(new TextEncoder().encode('GIF87a...'))).toBe('image/gif');
    const webp = new Uint8Array(12);
    webp.set(new TextEncoder().encode('RIFF'), 0);
    webp.set(new TextEncoder().encode('WEBP'), 8);
    expect(detectReadmeMediaMime(webp)).toBe('image/webp');
    expect(detectReadmeMediaMime(new TextEncoder().encode('<svg></svg>'))).toBeNull();
    expect(detectReadmeMediaMime(new Uint8Array(0))).toBeNull();
  });
});
