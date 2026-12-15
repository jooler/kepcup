import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, test, vi } from 'vitest';
import {
  collectDesktopEntries,
  execAcceptsFile,
  isAbsoluteFilePath,
  isAppBundlePath,
  linuxAppsForMimeIds,
  listFileApps,
  listMacAppIcons,
  macAppIconsScript,
  macAppListScript,
  MacAppIconCache,
  openFileWithApp,
  openWithPicker,
  OpenWithAllowlist,
  parseDesktopEntry,
  parseGioMimeApps,
  parseMacAppIconLookup,
  parseMacAppIcons,
  parseMacAppList,
  prettifyDesktopId,
  xdgApplicationDirs,
} from './open-with.js';

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'kepcup-open-with-'));
}

describe('parseMacAppList', () => {
  test('keeps absolute .app bundles and dedupes them', () => {
    const apps = parseMacAppList(
      JSON.stringify([
        { path: '/Applications/Zed.app', name: 'Zed' },
        { path: '/Applications/Zed.app', name: 'Zed again' },
        { path: '/System/Applications/TextEdit.app', name: 'TextEdit' },
      ]),
    );
    expect(apps).toEqual([
      { path: '/Applications/Zed.app', name: 'Zed' },
      { path: '/System/Applications/TextEdit.app', name: 'TextEdit' },
    ]);
  });

  test('drops relative / non-bundle / malformed entries', () => {
    expect(
      parseMacAppList(
        JSON.stringify([
          { path: 'Applications/Zed.app', name: 'Zed' },
          { path: '/Applications/readme.txt', name: 'nope' },
          { name: 'missing path' },
          null,
          'garbage',
        ]),
      ),
    ).toEqual([]);
    expect(parseMacAppList('not json')).toEqual([]);
    expect(parseMacAppList('{}')).toEqual([]);
  });

  test('keeps the first app when two bundles share a display name', () => {
    const apps = parseMacAppList(
      JSON.stringify([
        { path: '/Users/me/Qt/6.10.1/macos/bin/Linguist.app', name: 'Linguist' },
        { path: '/Users/me/Qt/6.11.1/macos/bin/Linguist.app', name: 'Linguist' },
        { path: '/Applications/Zed.app', name: 'Zed' },
      ]),
    );
    expect(apps).toEqual([
      { path: '/Users/me/Qt/6.10.1/macos/bin/Linguist.app', name: 'Linguist' },
      { path: '/Applications/Zed.app', name: 'Zed' },
    ]);
  });

  test('falls back to the bundle basename when the name is missing or blank', () => {
    expect(parseMacAppList(JSON.stringify([{ path: '/Applications/Preview.app' }]))).toEqual([
      { path: '/Applications/Preview.app', name: 'Preview' },
    ]);
    expect(
      parseMacAppList(JSON.stringify([{ path: '/Applications/Preview.app', name: '  ' }])),
    ).toEqual([{ path: '/Applications/Preview.app', name: 'Preview' }]);
  });
});

describe('macAppListScript', () => {
  test('embeds the path as a JSON string literal (quotes cannot break the script)', () => {
    const script = macAppListScript('/tmp/a"b\\c.app');
    expect(script).toContain('"/tmp/a\\"b\\\\c.app"');
    expect(script).toContain('URLsForApplicationsToOpenURL');
  });
});

const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4ISf3HwAEugIEPlcfxwAAAABJRU5ErkJggg==';

/** Extracts the JSON path array embedded in macAppIconsScript output. */
function scriptPaths(script: string): string[] {
  const match = /const paths = (\[.*?\]);/.exec(script);
  return JSON.parse(match?.[1] ?? '[]') as string[];
}

interface DecodedPng {
  width: number;
  height: number;
  bpp: number;
  pixels: Buffer;
}

/** Minimal 8-bit PNG decoder (filters 0-4) used by the macOS smoke test. */
function decodePng(png: Buffer): DecodedPng {
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9] ?? 0;
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    offset += 12 + length;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const pixels = Buffer.alloc(stride * height);
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    return pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const row = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? (pixels[y * stride + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (pixels[(y - 1) * stride + x] ?? 0) : 0;
      const c = x >= bpp && y > 0 ? (pixels[(y - 1) * stride + x - bpp] ?? 0) : 0;
      let value = row[x] ?? 0;
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += Math.floor((a + b) / 2);
      else if (filter === 4) value += paeth(a, b, c);
      pixels[y * stride + x] = value & 255;
    }
  }
  return { width, height, bpp, pixels };
}

describe('macAppIconsScript', () => {
  test('embeds paths as JSON and asks NSWorkspace for the real app icon', () => {
    const script = macAppIconsScript(['/Applications/a"b.app']);
    expect(script).toContain('"/Applications/a\\"b.app"');
    expect(script).toContain('iconForFile');
    expect(script).toContain('NSBitmapImageFileTypePNG');
  });
});

describe('parseMacAppIcons', () => {
  test('keeps .app keys with valid PNG payloads and wraps them as data URLs', () => {
    const icons = parseMacAppIcons(
      JSON.stringify({
        icons: {
          '/Applications/Zed.app': VALID_PNG_BASE64,
          '/Applications/Cursor.app': VALID_PNG_BASE64,
        },
        errors: {},
      }),
    );
    expect(icons.get('/Applications/Zed.app')).toBe(`data:image/png;base64,${VALID_PNG_BASE64}`);
    expect(icons.size).toBe(2);
  });

  test('drops non-bundle keys, bad payloads and oversized or malformed output', () => {
    const signatureOnly = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString(
      'base64',
    );
    const truncated = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
    ]).toString('base64');
    const icons = parseMacAppIcons(
      JSON.stringify({
        icons: {
          '/Applications/Zed.app/Contents/MacOS/Zed': VALID_PNG_BASE64,
          '/Applications/Note.app': 'not-base64!',
          '/Applications/Text.app': Buffer.from('hello world!').toString('base64'),
          '/Applications/Sig.app': signatureOnly,
          '/Applications/Trunc.app': truncated,
          '/Applications/Huge.app': 'A'.repeat(300_000),
          '/Applications/Empty.app': '',
          '/Applications/Number.app': 123,
        },
        errors: {},
      }),
    );
    expect(icons.size).toBe(0);
    expect(parseMacAppIcons('not json').size).toBe(0);
    expect(parseMacAppIcons('[]').size).toBe(0);
    expect(parseMacAppIcons('null').size).toBe(0);
    // Legacy flat map (without { icons }) is not accepted.
    expect(
      parseMacAppIcons(JSON.stringify({ '/Applications/Zed.app': VALID_PNG_BASE64 })).size,
    ).toBe(0);
  });

  test('exposes per-app failure messages for valid bundle paths', () => {
    const lookup = parseMacAppIconLookup(
      JSON.stringify({
        icons: {},
        errors: {
          '/Applications/Bad.app': 'boom',
          '/tmp/not-an-app': 'ignored',
          '/Applications/Num.app': 42,
        },
      }),
    );
    expect([...lookup.errors.entries()]).toEqual([['/Applications/Bad.app', 'boom']]);
    // Diagnostics still parse when the icons field is malformed.
    const malformedIcons = parseMacAppIconLookup(
      JSON.stringify({
        icons: 'broken',
        errors: { '/Applications/Bad.app': 'still here' },
      }),
    );
    expect(malformedIcons.icons.size).toBe(0);
    expect(malformedIcons.errors.get('/Applications/Bad.app')).toBe('still here');
  });
});

describe('listMacAppIcons', () => {
  test('filters non-app paths, dedupes and returns parsed icons', async () => {
    const scripts: string[] = [];
    const icons = await listMacAppIcons(
      ['/Applications/Zed.app', '/Applications/Zed.app', '/tmp/not-an-app', 'relative.app'],
      {
        runMac: async (script) => {
          scripts.push(script);
          return JSON.stringify({
            icons: { '/Applications/Zed.app': VALID_PNG_BASE64 },
            errors: {},
          });
        },
      },
    );
    expect(icons.size).toBe(1);
    expect(icons.get('/Applications/Zed.app')).toBe(`data:image/png;base64,${VALID_PNG_BASE64}`);
    expect(scripts).toHaveLength(1);
    expect(scriptPaths(scripts[0] ?? '')).toEqual(['/Applications/Zed.app']);
  });

  test('splits large batches so one script call never embeds unbounded paths', async () => {
    const batches: string[][] = [];
    const apps = Array.from({ length: 70 }, (_, i) => `/Applications/App ${i}.app`);
    const icons = await listMacAppIcons(apps, {
      runMac: async (script) => {
        const paths = scriptPaths(script);
        batches.push(paths);
        return JSON.stringify({
          icons: Object.fromEntries(paths.map((p) => [p, VALID_PNG_BASE64])),
          errors: {},
        });
      },
    });
    expect(batches.map((batch) => batch.length)).toEqual([64, 6]);
    expect(icons.size).toBe(70);
  });

  test('preserves unusual paths (quotes, backslash, newline, spaces, CJK)', async () => {
    const weird = '/Applications/My "App" \\ Test\n中文.app';
    const icons = await listMacAppIcons([weird], {
      runMac: async (script) => {
        expect(scriptPaths(script)).toEqual([weird]);
        return JSON.stringify({
          icons: { [weird]: VALID_PNG_BASE64 },
          errors: {},
        });
      },
    });
    expect(icons.get(weird)).toBe(`data:image/png;base64,${VALID_PNG_BASE64}`);
  });

  test('skips the runner when there is nothing to fetch and degrades on failure', async () => {
    let called = false;
    const empty = await listMacAppIcons(['/tmp/not-an-app'], {
      runMac: async () => {
        called = true;
        return '{}';
      },
    });
    expect(empty.size).toBe(0);
    expect(called).toBe(false);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const failed = await listMacAppIcons(['/Applications/Zed.app'], {
        runMac: async () => {
          throw new Error('osascript missing');
        },
      });
      expect(failed.size).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('osascript missing'));
      expect(
        (await listMacAppIcons(['/Applications/Zed.app'], { runMac: async () => 'not json' })).size,
      ).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  test('logs per-app JXA errors and still returns the successful icons', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const icons = await listMacAppIcons(['/Applications/Good.app', '/Applications/Bad.app'], {
        runMac: async () =>
          JSON.stringify({
            icons: { '/Applications/Good.app': VALID_PNG_BASE64 },
            errors: { '/Applications/Bad.app': 'iconForFile returned nil' },
          }),
      });
      expect(icons.size).toBe(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('/Applications/Bad.app'));
    } finally {
      warn.mockRestore();
    }
  });

  test.skipIf(process.platform !== 'darwin')(
    'returns a real 32x32 non-uniform PNG icon via NSWorkspace on macOS',
    async () => {
      const preview = '/System/Applications/Preview.app';
      expect(existsSync(preview)).toBe(true);
      const icons = await listMacAppIcons([preview]);
      const dataUrl = icons.get(preview);
      expect(dataUrl).toMatch(/^data:image\/png;base64,/);
      const bytes = Buffer.from(dataUrl!.slice('data:image/png;base64,'.length), 'base64');
      const decoded = decodePng(bytes);
      expect(decoded.width).toBe(32);
      expect(decoded.height).toBe(32);
      const colors = new Set<string>();
      let opaque = 0;
      for (let i = 0; i < decoded.pixels.length; i += decoded.bpp) {
        const pixel = decoded.pixels.subarray(i, i + decoded.bpp);
        colors.add(pixel.toString('hex'));
        if (decoded.bpp < 4 || (pixel[3] ?? 0) > 0) opaque += 1;
      }
      expect(opaque).toBeGreaterThan(0);
      expect(colors.size).toBeGreaterThan(1);
    },
  );
});

describe('MacAppIconCache', () => {
  const fetchAll =
    (calls: string[][]) =>
    async (script: string): Promise<string> => {
      const paths = scriptPaths(script);
      calls.push(paths);
      return JSON.stringify({
        icons: Object.fromEntries(paths.map((p) => [p, VALID_PNG_BASE64])),
        errors: {},
      });
    };

  test('caches successful icons and only asks for missing paths', async () => {
    const calls: string[][] = [];
    const cache = new MacAppIconCache();
    const apps = [
      { path: '/Applications/Zed.app', name: 'Zed' },
      { path: '/Applications/Cursor.app', name: 'Cursor' },
    ];
    const first = await cache.attach(apps, { runMac: fetchAll(calls) });
    expect(first.map((app) => app.icon)).toEqual([
      `data:image/png;base64,${VALID_PNG_BASE64}`,
      `data:image/png;base64,${VALID_PNG_BASE64}`,
    ]);
    expect(calls).toEqual([['/Applications/Zed.app', '/Applications/Cursor.app']]);

    calls.length = 0;
    const second = await cache.attach(
      [
        { path: '/Applications/Zed.app', name: 'Zed' },
        { path: '/Applications/Warp.app', name: 'Warp' },
      ],
      { runMac: fetchAll(calls) },
    );
    expect(calls).toEqual([['/Applications/Warp.app']]);
    expect(second[1]?.icon).toBe(`data:image/png;base64,${VALID_PNG_BASE64}`);
  });

  test('keeps just-fetched icons in the returned batch even when cache max is exceeded', async () => {
    const calls: string[][] = [];
    const cache = new MacAppIconCache({ max: 1 });
    const result = await cache.attach(
      [{ path: '/Applications/Zed.app' }, { path: '/Applications/Cursor.app' }],
      { runMac: fetchAll(calls) },
    );
    expect(result.map((app) => app.icon)).toEqual([
      `data:image/png;base64,${VALID_PNG_BASE64}`,
      `data:image/png;base64,${VALID_PNG_BASE64}`,
    ]);
    // max=1 keeps only the most recently inserted entry (Cursor), so Zed is refetched.
    calls.length = 0;
    await cache.attach([{ path: '/Applications/Cursor.app' }], { runMac: fetchAll(calls) });
    expect(calls).toEqual([]);
    await cache.attach([{ path: '/Applications/Zed.app' }], { runMac: fetchAll(calls) });
    expect(calls).toEqual([['/Applications/Zed.app']]);
  });

  test('keeps a cache-hit icon when the same batch evicts it from the cache', async () => {
    const calls: string[][] = [];
    const cache = new MacAppIconCache({ max: 1 });
    await cache.attach([{ path: '/Applications/Zed.app' }], { runMac: fetchAll(calls) });
    calls.length = 0;
    const result = await cache.attach(
      [{ path: '/Applications/Zed.app' }, { path: '/Applications/Cursor.app' }],
      { runMac: fetchAll(calls) },
    );
    expect(calls).toEqual([['/Applications/Cursor.app']]);
    expect(result.map((app) => app.icon)).toEqual([
      `data:image/png;base64,${VALID_PNG_BASE64}`,
      `data:image/png;base64,${VALID_PNG_BASE64}`,
    ]);
  });

  test('cools down failed lookups, then retries after the TTL', async () => {
    let now = 1_000;
    const calls: string[][] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const cache = new MacAppIconCache({ now: () => now, failureTtlMs: 60_000 });
      const failing = async (script: string): Promise<string> => {
        calls.push(scriptPaths(script));
        return JSON.stringify({ icons: {}, errors: {} });
      };
      expect(
        (await cache.attach([{ path: '/Applications/Zed.app' }], { runMac: failing }))[0]?.icon,
      ).toBeNull();
      expect(calls).toEqual([['/Applications/Zed.app']]);

      now += 30_000;
      expect(
        (await cache.attach([{ path: '/Applications/Zed.app' }], { runMac: failing }))[0]?.icon,
      ).toBeNull();
      expect(calls).toHaveLength(1);

      now += 30_000;
      const success = await cache.attach([{ path: '/Applications/Zed.app' }], {
        runMac: fetchAll(calls),
      });
      expect(calls).toHaveLength(2);
      expect(success[0]?.icon).toBe(`data:image/png;base64,${VALID_PNG_BASE64}`);
    } finally {
      warn.mockRestore();
    }
  });

  test('serializes concurrent lookups for the same app path', async () => {
    const calls: string[][] = [];
    const cache = new MacAppIconCache();
    const slowFetch = async (script: string): Promise<string> => {
      const paths = scriptPaths(script);
      calls.push(paths);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return JSON.stringify({
        icons: Object.fromEntries(paths.map((p) => [p, VALID_PNG_BASE64])),
        errors: {},
      });
    };
    const [a, b] = await Promise.all([
      cache.attach([{ path: '/Applications/Zed.app' }], { runMac: slowFetch }),
      cache.attach([{ path: '/Applications/Zed.app' }], { runMac: slowFetch }),
    ]);
    expect(calls).toEqual([['/Applications/Zed.app']]);
    expect(a[0]?.icon).not.toBeNull();
    expect(b[0]?.icon).not.toBeNull();
  });
});

describe('listFileApps', () => {
  test('platforms without enumeration return no app list without running anything', async () => {
    let called = false;
    const apps = await listFileApps('/tmp/file.txt', {
      platform: 'freebsd',
      runMac: async () => {
        called = true;
        return '[]';
      },
    });
    expect(apps).toEqual([]);
    expect(called).toBe(false);
  });

  test('macOS parses the injected stdout; failures degrade to an empty list', async () => {
    const apps = await listFileApps('/tmp/file.txt', {
      platform: 'darwin',
      runMac: async () => JSON.stringify([{ path: '/Applications/Zed.app', name: 'Zed' }]),
    });
    expect(apps).toEqual([{ path: '/Applications/Zed.app', name: 'Zed' }]);

    const failed = await listFileApps('/tmp/file.txt', {
      platform: 'darwin',
      runMac: async () => {
        throw new Error('osascript missing');
      },
    });
    expect(failed).toEqual([]);
  });
});

describe('parseDesktopEntry', () => {
  const desktop = (lines: string[]): string => ['[Desktop Entry]', ...lines].join('\n');

  test('reads the base keys and ignores localized variants', () => {
    const entry = parseDesktopEntry(
      desktop([
        'Type=Application',
        'Name=Zed',
        'Name[zh_CN]=泽德',
        'Exec=zed %F',
        'MimeType=text/plain;text/markdown;',
        'Icon=zed',
      ]),
      '/apps/zed.desktop',
    );
    expect(entry).toMatchObject({
      path: '/apps/zed.desktop',
      name: 'Zed',
      exec: 'zed %F',
      mimeTypes: ['text/plain', 'text/markdown'],
      hidden: false,
      noDisplay: false,
      terminal: false,
      tryExec: null,
    });
    expect(entry?.name).not.toContain('泽德');
  });

  test('unescapes desktop-entry strings', () => {
    const entry = parseDesktopEntry(
      desktop(['Name=A\\sB\\nC', 'Exec=app %f', 'MimeType=text/plain;']),
      '/apps/a.desktop',
    );
    expect(entry?.name).toBe('A B\nC');
  });

  test('drops non-application, exec-less and link entries; falls back to the file name', () => {
    expect(parseDesktopEntry(desktop(['Type=Link', 'Name=x', 'URL=https://x']), '/a.desktop')).toBe(
      null,
    );
    expect(parseDesktopEntry(desktop(['Type=Application', 'Name=x']), '/a.desktop')).toBe(null);
    expect(
      parseDesktopEntry(desktop(['Type=Application', 'Exec=app %f']), '/apps/edited.desktop')?.name,
    ).toBe('edited');
  });

  test('ignores desktop-action sections', () => {
    const text = `${desktop(['Type=Application', 'Name=App', 'Exec=app %f'])}\n[Desktop Action new]\nName=New\nExec=app --new %f\n`;
    expect(parseDesktopEntry(text, '/apps/app.desktop')?.exec).toBe('app %f');
  });
});

describe('execAcceptsFile', () => {
  test('requires a file/URL field code and ignores literal percents', () => {
    expect(execAcceptsFile('app %f')).toBe(true);
    expect(execAcceptsFile('app %U')).toBe(true);
    expect(execAcceptsFile('app 100%% %F')).toBe(true);
    expect(execAcceptsFile('app 100%%')).toBe(false);
    expect(execAcceptsFile('app --flag')).toBe(false);
  });
});

describe('collectDesktopEntries', () => {
  function writeDesktop(dir: string, id: string, lines: string[]): string {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.desktop`);
    writeFileSync(file, ['[Desktop Entry]', ...lines].join('\n'));
    return file;
  }

  test('keys entries by desktop id; earlier directories shadow later ones', () => {
    const user = tempDir();
    const system = tempDir();
    writeDesktop(user, 'org.example.Zed', [
      'Type=Application',
      'Name=Zed',
      'Exec=zed %F',
      'MimeType=text/plain;',
    ]);
    writeDesktop(user, 'org.example.Dup', [
      'Type=Application',
      'Name=Hidden User',
      'Exec=x %f',
      'Hidden=true',
    ]);
    writeDesktop(system, 'org.example.Dup', ['Type=Application', 'Name=System Dup', 'Exec=x %f']);
    const entries = collectDesktopEntries([user, system]);
    expect([...entries.keys()].sort()).toEqual([
      'org.example.Dup.desktop',
      'org.example.Zed.desktop',
    ]);
    expect(entries.get('org.example.Zed.desktop')).toMatchObject({
      path: path.posix.join(user, 'org.example.Zed.desktop'),
      name: 'Zed',
    });
    // The hidden user entry wins over the system duplicate.
    expect(entries.get('org.example.Dup.desktop')?.name).toBe('Hidden User');
  });

  test('walks application subdirectories (desktop ids use a dash separator)', () => {
    const dir = tempDir();
    const nested = path.join(dir, 'vendor');
    mkdirSync(nested, { recursive: true });
    const file = path.join(nested, 'tool.desktop');
    writeFileSync(
      file,
      '[Desktop Entry]\nType=Application\nName=Tool\nExec=tool %f\nMimeType=text/plain;',
    );
    const entries = collectDesktopEntries([dir]);
    expect(entries.get('vendor-tool.desktop')).toMatchObject({
      // collectDesktopEntries builds paths with path.posix.join from the root dir,
      // so on Windows the subdir separator is '/' (nested itself uses '\\').
      path: path.posix.join(dir, 'vendor', 'tool.desktop'),
      name: 'Tool',
    });
  });
});

describe('parseGioMimeApps', () => {
  test('takes the trailing ids in order (default first), deduped, headers ignored', () => {
    const stdout = [
      'Default application for \u201ctext/plain\u201d: org.gnome.TextEditor.desktop',
      'Registered applications:',
      '\torg.gnome.TextEditor.desktop',
      '\torg.example.Zed.desktop',
      'Recommended applications:',
      '\torg.example.Zed.desktop',
    ].join('\n');
    expect(parseGioMimeApps(stdout)).toEqual([
      'org.gnome.TextEditor.desktop',
      'org.example.Zed.desktop',
    ]);
    expect(parseGioMimeApps('nothing registered')).toEqual([]);
  });
});

describe('prettifyDesktopId', () => {
  test('uses the last id segment', () => {
    expect(prettifyDesktopId('org.gnome.TextEditor.desktop')).toBe('TextEditor');
    expect(prettifyDesktopId('org.kde.kate.desktop')).toBe('Kate');
  });
});

describe('linuxAppsForMimeIds', () => {
  function writeDesktop(dir: string, id: string, lines: string[]): string {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.desktop`);
    writeFileSync(file, ['[Desktop Entry]', ...lines].join('\n'));
    return file;
  }

  test('checks visible entries, drops unresolved ids and uses host paths for host-only ids', () => {
    const dir = tempDir();
    writeDesktop(dir, 'org.example.Zed', [
      'Type=Application',
      'Name=Zed',
      'Exec=zed %F',
      'MimeType=text/plain;',
    ]);
    writeDesktop(dir, 'org.example.Hidden', [
      'Name=H',
      'Exec=h %f',
      'MimeType=text/plain;',
      'Hidden=true',
    ]);
    writeDesktop(dir, 'org.example.Terminal', [
      'Name=T',
      'Exec=t %f',
      'MimeType=text/plain;',
      'Terminal=true',
    ]);
    writeDesktop(dir, 'org.example.NoDisplay', [
      'Name=N',
      'Exec=n %f',
      'MimeType=text/plain;',
      'NoDisplay=true',
    ]);
    writeDesktop(dir, 'org.example.NoFieldCode', [
      'Name=F',
      'Exec=f --open',
      'MimeType=text/plain;',
    ]);
    writeDesktop(dir, 'org.example.MissingTryExec', [
      'Name=M',
      'Exec=m %f',
      'MimeType=text/plain;',
      'TryExec=/nonexistent/kepcup-app',
    ]);
    const entries = collectDesktopEntries([dir]);
    const ids = [
      'org.example.Hidden.desktop',
      'org.example.Zed.desktop',
      'org.gnome.TextEditor.desktop',
      'org.example.Terminal.desktop',
      'org.example.NoDisplay.desktop',
      'org.example.NoFieldCode.desktop',
      'org.example.MissingTryExec.desktop',
    ];
    // An id whose file is not visible is dropped: gio launch takes a filename.
    const zedStored = path.posix.join(dir, 'org.example.Zed.desktop');
    expect(linuxAppsForMimeIds(ids, entries, { PATH: '' })).toEqual([
      { path: zedStored, name: 'Zed' },
    ]);
    // Flatpak: the host-resolved absolute .desktop path fills the host-only id,
    // and TryExec is left to the host GIO's association result.
    const hostPath = '/usr/share/applications/org.gnome.TextEditor.desktop';
    expect(
      linuxAppsForMimeIds(ids, entries, { PATH: '' }, undefined, {
        skipTryExec: true,
        hostPaths: new Map([['org.gnome.TextEditor.desktop', hostPath]]),
      }),
    ).toEqual([
      { path: zedStored, name: 'Zed' },
      { path: hostPath, name: 'TextEditor' },
      { path: path.posix.join(dir, 'org.example.MissingTryExec.desktop'), name: 'M' },
    ]);
  });

  test('keeps one entry per display name (the default app comes first)', () => {
    const dir = tempDir();
    const first = writeDesktop(dir, 'org.example.Foo', ['Name=Foo', 'Exec=foo %f']);
    const second = writeDesktop(dir, 'com.example.Foo', ['Name=Foo', 'Exec=foo2 %f']);
    const entries = collectDesktopEntries([dir]);
    const apps = linuxAppsForMimeIds(
      ['com.example.Foo.desktop', 'org.example.Foo.desktop'],
      entries,
      { PATH: '' },
    );
    expect(apps).toEqual([{ path: path.posix.join(dir, 'com.example.Foo.desktop'), name: 'Foo' }]);
    expect(first).not.toBe(second);
  });
});

describe('xdgApplicationDirs', () => {
  test('follows XDG lookup order and adds Flatpak / Snap export dirs', () => {
    expect(
      xdgApplicationDirs({
        HOME: '/home/u',
        XDG_DATA_HOME: '/data/home',
        XDG_DATA_DIRS: '/data/a:/data/b',
      }),
    ).toEqual([
      '/data/home/applications',
      '/data/a/applications',
      '/data/b/applications',
      '/home/u/.local/share/flatpak/exports/share/applications',
      '/var/lib/flatpak/exports/share/applications',
      '/var/lib/snapd/desktop/applications',
    ]);
  });

  test('treats an empty XDG_DATA_DIRS as the default (XDG spec)', () => {
    expect(xdgApplicationDirs({ HOME: '/home/u', XDG_DATA_DIRS: '' })).toEqual([
      '/home/u/.local/share/applications',
      '/usr/local/share/applications',
      '/usr/share/applications',
      '/home/u/.local/share/flatpak/exports/share/applications',
      '/var/lib/flatpak/exports/share/applications',
      '/var/lib/snapd/desktop/applications',
    ]);
  });

  test('defaults to ~/.local/share and /usr/local/share:/usr/share', () => {
    expect(xdgApplicationDirs({ HOME: '/home/u' })).toEqual([
      '/home/u/.local/share/applications',
      '/usr/local/share/applications',
      '/usr/share/applications',
      '/home/u/.local/share/flatpak/exports/share/applications',
      '/var/lib/flatpak/exports/share/applications',
      '/var/lib/snapd/desktop/applications',
    ]);
  });
});

describe('listFileApps (linux)', () => {
  test('queries the MIME type and registered apps through gio', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'report.txt');
    writeFileSync(file, 'hello');
    const appsDir = path.join(dir, 'applications');
    mkdirSync(appsDir, { recursive: true });
    const launcher = path.join(appsDir, 'org.example.Zed.desktop');
    writeFileSync(
      launcher,
      '[Desktop Entry]\nType=Application\nName=Zed\nExec=zed %F\nMimeType=text/plain;',
    );
    const calls: Array<{ program: string; args: string[] }> = [];
    const apps = await listFileApps(file, {
      platform: 'linux',
      gioPath: '/usr/bin/gio',
      desktopDirs: [appsDir],
      runLinux: async (program, args) => {
        calls.push({ program, args });
        if (args[0] === 'info') return 'standard::content-type: text/plain\n';
        if (args[0] === 'mime') {
          return 'Default application for \u201ctext/plain\u201d: org.example.Zed.desktop\nRegistered applications:\n\torg.example.Zed.desktop\n';
        }
        return null;
      },
    });
    expect(calls).toEqual([
      { program: '/usr/bin/gio', args: ['info', '-a', 'standard::content-type', file] },
      { program: '/usr/bin/gio', args: ['mime', 'text/plain'] },
    ]);
    expect(apps).toEqual([
      { path: path.posix.join(appsDir, 'org.example.Zed.desktop'), name: 'Zed' },
    ]);
  });

  test('resolves host apps to absolute .desktop paths through flatpak-spawn --host', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'report.txt');
    writeFileSync(file, 'hello');
    const calls: Array<{ program: string; args: string[] }> = [];
    const apps = await listFileApps(file, {
      platform: 'linux',
      env: { FLATPAK_ID: 'com.example.KepCup', PATH: '' },
      flatpakSpawnPath: '/usr/bin/flatpak-spawn',
      desktopDirs: [],
      runLinux: async (program, args) => {
        calls.push({ program, args });
        if (args[0] !== '--host') return null;
        if (args[1] === 'printenv') return args[2] === 'HOME' ? '/home/u\n' : '/usr/share\n';
        if (args[1] === 'ls') {
          return args[3] === '/usr/share/applications' ? 'org.gnome.TextEditor.desktop\n' : null;
        }
        if (args[1] === 'gio' && args[2] === 'info') {
          return 'standard::content-type: text/plain\n';
        }
        if (args[1] === 'gio' && args[2] === 'mime') {
          return 'Default application for \u201ctext/plain\u201d: org.gnome.TextEditor.desktop\n';
        }
        return null;
      },
    });
    expect(apps).toEqual([
      {
        path: '/usr/share/applications/org.gnome.TextEditor.desktop',
        name: 'TextEditor',
      },
    ]);
    expect(calls[0]).toEqual({
      program: '/usr/bin/flatpak-spawn',
      args: ['--host', 'gio', 'info', '-a', 'standard::content-type', file],
    });
    expect(calls[1]).toEqual({
      program: '/usr/bin/flatpak-spawn',
      args: ['--host', 'gio', 'mime', 'text/plain'],
    });
    // The host .desktop path comes from `ls` over the host's XDG dirs.
    expect(
      calls.some(
        (call) =>
          call.args[0] === '--host' &&
          call.args[1] === 'ls' &&
          call.args[3] === '/usr/share/applications',
      ),
    ).toBe(true);
  });

  test('degrades to an empty list without gio or without a usable MIME type', async () => {
    expect(await listFileApps('/tmp/file.txt', { platform: 'linux', env: { PATH: '' } })).toEqual(
      [],
    );
    const octet = await listFileApps('/tmp/file.txt', {
      platform: 'linux',
      gioPath: '/usr/bin/gio',
      desktopDirs: [],
      runLinux: async () => 'standard::content-type: application/octet-stream\n',
    });
    expect(octet).toEqual([]);
  });
});

describe('openFileWithApp (linux)', () => {
  function linuxApp(root: string): string {
    const launcher = path.join(root, 'zed.desktop');
    writeFileSync(
      launcher,
      '[Desktop Entry]\nType=Application\nName=Zed\nExec=zed %F\nMimeType=text/plain;',
    );
    return launcher;
  }

  test('launches the .desktop through gio (GIO expands its Exec field codes)', async () => {
    const root = tempDir();
    const file = path.join(root, 'report.txt');
    writeFileSync(file, 'hello');
    const launcher = linuxApp(root);
    const calls: Array<{ program: string; args: string[] }> = [];
    await openFileWithApp(file, launcher, {
      platform: 'linux',
      gioPath: '/usr/bin/gio',
      run: async (program, args) => {
        calls.push({ program, args });
      },
    });
    expect(calls).toEqual([{ program: '/usr/bin/gio', args: ['launch', launcher, file] }]);
  });

  test('routes through flatpak-spawn --host with the host .desktop path', async () => {
    const root = tempDir();
    const file = path.join(root, 'report.txt');
    writeFileSync(file, 'hello');
    const launcher = linuxApp(root);
    const calls: Array<{ program: string; args: string[] }> = [];
    await openFileWithApp(file, launcher, {
      platform: 'linux',
      env: { FLATPAK_ID: 'com.example.KepCup', PATH: '' },
      flatpakSpawnPath: '/usr/bin/flatpak-spawn',
      run: async (program, args) => {
        calls.push({ program, args });
      },
    });
    expect(calls).toEqual([
      {
        program: '/usr/bin/flatpak-spawn',
        args: ['--host', 'gio', 'launch', launcher, file],
      },
    ]);
  });

  test('refuses non-.desktop apps, desktop ids and a missing gio', async () => {
    const root = tempDir();
    const file = path.join(root, 'report.txt');
    writeFileSync(file, 'hello');
    const script = path.join(root, 'viewer.sh');
    writeFileSync(script, '#!/bin/sh\n');
    await expect(
      openFileWithApp(file, script, { platform: 'linux', run: async () => {} }),
    ).rejects.toThrow('invalid path');
    await expect(
      openFileWithApp(file, '../evil.desktop', { platform: 'linux', run: async () => {} }),
    ).rejects.toThrow('invalid path');
    // `gio launch` cannot take a desktop id; only absolute .desktop paths pass.
    await expect(
      openFileWithApp(file, 'org.gnome.TextEditor.desktop', {
        platform: 'linux',
        run: async () => {},
      }),
    ).rejects.toThrow('invalid path');
    const launcher = linuxApp(root);
    await expect(
      openFileWithApp(file, launcher, {
        platform: 'linux',
        env: { PATH: '' },
        run: async () => {},
      }),
    ).rejects.toThrow('gio is not available');
  });
});

describe('path guards', () => {
  test('isAbsoluteFilePath rejects relative and empty paths', () => {
    expect(isAbsoluteFilePath('/tmp/a.txt')).toBe(true);
    expect(isAbsoluteFilePath('a.txt')).toBe(false);
    expect(isAbsoluteFilePath('')).toBe(false);
    expect(isAbsoluteFilePath(null)).toBe(false);
  });

  test('isAppBundlePath keeps the platform-specific shape', () => {
    expect(isAppBundlePath('/Applications/Zed.app', 'darwin')).toBe(true);
    expect(isAppBundlePath('/Applications/launch.sh', 'darwin')).toBe(false);
    expect(isAppBundlePath('C:\\Apps\\Zed.exe', 'win32')).toBe(true);
    expect(isAppBundlePath('C:\\Apps\\Zed.bat', 'win32')).toBe(false);
    expect(isAppBundlePath('C:\\Apps\\Zed.app', 'win32')).toBe(false);
    // Linux 只接受 .desktop 启动器，不开放任意可执行文件路径。
    expect(isAppBundlePath('/usr/bin/zed', 'linux')).toBe(false);
    expect(isAppBundlePath('/usr/share/applications/zed.desktop', 'linux')).toBe(true);
    // `gio launch` takes a filename, never a desktop id.
    expect(isAppBundlePath('org.gnome.TextEditor.desktop', 'linux')).toBe(false);
    expect(isAppBundlePath('../evil.desktop', 'linux')).toBe(false);
  });
});

describe('OpenWithAllowlist', () => {
  test('only allows apps just enumerated for the same target', () => {
    const allow = new OpenWithAllowlist({ now: () => 1_000, ttlMs: 100 });
    allow.remember('/tmp/report.pdf', [
      { path: '/Applications/Preview.app', name: 'Preview' },
      { path: '/Applications/Skim.app', name: 'Skim' },
    ]);
    expect(allow.allows('/tmp/report.pdf', '/Applications/Preview.app')).toBe(true);
    expect(allow.allows('/tmp/report.pdf', '/Applications/Skim.app')).toBe(true);
    // 未枚举的应用 / 别的目标都不放行。
    expect(allow.allows('/tmp/report.pdf', '/Applications/Calculator.app')).toBe(false);
    expect(allow.allows('/tmp/other.pdf', '/Applications/Preview.app')).toBe(false);
  });

  test('expires entries and replaces the previous list for the same target', () => {
    const allow = new OpenWithAllowlist({ now: () => 1_000, ttlMs: 100 });
    allow.remember('/tmp/report.pdf', [{ path: '/Applications/Preview.app', name: 'Preview' }]);
    allow.remember('/tmp/report.pdf', [{ path: '/Applications/Skim.app', name: 'Skim' }]);
    expect(allow.allows('/tmp/report.pdf', '/Applications/Skim.app')).toBe(true);
    expect(allow.allows('/tmp/report.pdf', '/Applications/Preview.app')).toBe(false);
    expect(allow.allows('/tmp/report.pdf', '/Applications/Skim.app', 1_101)).toBe(false);
  });
});

describe('openWithPicker', () => {
  test('only Windows has the system picker; other platforms refuse without running', async () => {
    let called = false;
    await expect(
      openWithPicker('/tmp/report.pdf', {
        platform: 'darwin',
        run: async () => {
          called = true;
        },
      }),
    ).rejects.toThrow('unsupported platform');
    expect(called).toBe(false);
  });

  test('Windows runs the System32 OpenAs_RunDLL helper on an existing file', async () => {
    const root = tempDir();
    const file = path.join(root, 'report.pdf');
    writeFileSync(file, 'pdf');
    const calls: Array<{ program: string; args: string[] }> = [];
    await openWithPicker(file, {
      platform: 'win32',
      run: async (program, args) => {
        calls.push({ program, args });
      },
    });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    // The helper must come from the system directory, not a PATH lookup.
    expect(call.program).toMatch(/rundll32\.exe$/i);
    expect(path.win32.basename(path.win32.dirname(call.program))).toBe('System32');
    expect(call.args).toEqual(['shell32.dll,OpenAs_RunDLL', file]);
  });

  test('rejects missing files and relative targets', async () => {
    const root = tempDir();
    let called = false;
    const run = async (): Promise<void> => {
      called = true;
    };
    await expect(
      openWithPicker(path.join(root, 'missing.pdf'), { platform: 'win32', run }),
    ).rejects.toThrow('file does not exist');
    await expect(openWithPicker('report.pdf', { platform: 'win32', run })).rejects.toThrow(
      'invalid path',
    );
    expect(called).toBe(false);
  });
});

describe('openFileWithApp', () => {
  test('macOS launches the bundle through open -a', async () => {
    const root = tempDir();
    const file = path.join(root, 'report.pdf');
    writeFileSync(file, 'pdf');
    const app = path.join(root, 'Preview.app');
    mkdirSync(app);
    const calls: Array<{ program: string; args: string[] }> = [];
    await openFileWithApp(file, app, {
      platform: 'darwin',
      run: async (program, args) => {
        calls.push({ program, args });
      },
    });
    expect(calls).toEqual([{ program: '/usr/bin/open', args: ['-a', app, '--', file] }]);
  });

  test('Linux still refuses to launch an arbitrary executable path', async () => {
    const root = tempDir();
    const file = path.join(root, 'report.pdf');
    writeFileSync(file, 'pdf');
    const app = path.join(root, 'viewer');
    writeFileSync(app, '');
    const calls: Array<{ program: string; args: string[] }> = [];
    await expect(
      openFileWithApp(file, app, {
        platform: 'linux',
        run: async (program, args) => {
          calls.push({ program, args });
        },
      }),
    ).rejects.toThrow('invalid path');
    expect(calls).toEqual([]);
  });

  test('rejects missing files, malformed apps and missing app bundles', async () => {
    const root = tempDir();
    const file = path.join(root, 'report.pdf');
    writeFileSync(file, 'pdf');
    const app = path.join(root, 'Preview.app');
    mkdirSync(app);
    await expect(
      openFileWithApp(path.join(root, 'missing.pdf'), app, {
        platform: 'darwin',
        run: async () => {},
      }),
    ).rejects.toThrow('file does not exist');
    await expect(
      openFileWithApp(file, path.join(root, 'Preview.txt'), {
        platform: 'darwin',
        run: async () => {},
      }),
    ).rejects.toThrow('invalid path');
    await expect(
      openFileWithApp(file, path.join(root, 'Missing.app'), {
        platform: 'darwin',
        run: async () => {},
      }),
    ).rejects.toThrow('app does not exist');
  });
});
