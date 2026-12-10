import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  isAbsoluteFilePath,
  isAppBundlePath,
  listFileApps,
  macAppListScript,
  openFileWithApp,
  OpenWithAllowlist,
  parseMacAppList,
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

describe('listFileApps', () => {
  test('non-macOS returns no app list without running anything', async () => {
    let called = false;
    const apps = await listFileApps('/tmp/file.txt', {
      platform: 'linux',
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
    // Linux 不枚举 / 不启动任意可执行文件。
    expect(isAppBundlePath('/usr/bin/zed', 'linux')).toBe(false);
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

  test('Linux refuses to launch an arbitrary executable (no app enumeration there)', async () => {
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
