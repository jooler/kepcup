import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  collectDesktopEntries,
  execAcceptsFile,
  isAbsoluteFilePath,
  isAppBundlePath,
  linuxAppsForMimeIds,
  listFileApps,
  macAppListScript,
  openFileWithApp,
  openWithPicker,
  OpenWithAllowlist,
  parseDesktopEntry,
  parseGioMimeApps,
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
