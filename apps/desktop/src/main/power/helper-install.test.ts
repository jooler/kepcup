import { describe, expect, it } from 'vitest';
import {
  PrivilegedScriptError,
  buildInstallScript,
  buildInstallerPlist,
  buildOsascriptArgs,
  buildUninstallScript,
  checkHelperSignature,
  isUserCancellation,
  runPrivilegedScript,
  shellQuote,
  type AsyncCommandRunner,
  type SyncCommandRunner,
} from './helper-install.js';
import {
  POWER_HELPER_CODE_IDENTIFIER,
  POWER_HELPER_INSTALL_PATH,
  POWER_HELPER_LABEL,
  POWER_HELPER_PLIST_PATH,
  POWER_HELPER_SOCKET_PATH,
} from './protocol.js';

const HASH = '0123456789abcdef'.repeat(4);

describe('power helper install scripts and signing', () => {
  it('quotes shell arguments safely', () => {
    expect(shellQuote('/tmp/plain')).toBe("'/tmp/plain'");
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
    expect(shellQuote("x'; rm -rf / #")).toBe("'x'\\''; rm -rf / #'");
  });

  it('builds a root LaunchDaemon plist with fixed program arguments', () => {
    const plist = buildInstallerPlist({ allowedUid: 501 });
    expect(plist).toContain('<key>Label</key>');
    expect(plist).toContain(`<string>${POWER_HELPER_LABEL}</string>`);
    expect(plist).toContain(`<string>${POWER_HELPER_INSTALL_PATH}</string>`);
    expect(plist).toContain('<string>--allowed-uid</string>');
    expect(plist).toContain('<string>501</string>');
    expect(plist).toContain('<string>--socket</string>');
    expect(plist).toContain(`<string>${POWER_HELPER_SOCKET_PATH}</string>`);
    expect(plist).toContain('<key>RunAtLoad</key>');
    expect(plist).toContain('<key>KeepAlive</key>');
    expect(plist).not.toContain('UserName');
  });

  it('rejects invalid uids, labels and control characters in paths', () => {
    for (const uid of [-1, 1.5, Number.NaN]) {
      expect(() => buildInstallerPlist({ allowedUid: uid })).toThrow();
      expect(() =>
        buildInstallScript({ sourcePath: '/tmp/x', allowedUid: uid, expectedSha256: HASH }),
      ).toThrow();
    }
    expect(() =>
      buildInstallerPlist({ allowedUid: 501, paths: { label: 'bad label; rm' } }),
    ).toThrow();
    expect(() =>
      buildInstallScript({ sourcePath: '/tmp/a\nrm -rf /', allowedUid: 501, expectedSha256: HASH }),
    ).toThrow();
    expect(() =>
      buildInstallScript({
        sourcePath: 'relative/to/helper',
        allowedUid: 501,
        expectedSha256: HASH,
      }),
    ).toThrow();
  });

  it('generates an install script with fixed paths, quoting and root ownership', () => {
    const sourcePath = "/tmp/build dir/kepcup'power-helper";
    const script = buildInstallScript({ sourcePath, allowedUid: 501, expectedSha256: HASH });
    expect(script.startsWith('#!/bin/sh\nset -eu\n')).toBe(true);
    expect(script).toContain(`LABEL='${POWER_HELPER_LABEL}'`);
    expect(script).toContain('/bin/launchctl bootout "system/$LABEL"');
    expect(script).toContain('/bin/rm -f');
    expect(script).toContain('/bin/mkdir -p');
    expect(script).toContain(`'/tmp/build dir/kepcup'\\''power-helper'`);
    expect(script).toContain(
      `/bin/cp -f '/tmp/build dir/kepcup'\\''power-helper' '${POWER_HELPER_INSTALL_PATH}'`,
    );
    expect(script).toContain('/usr/sbin/chown root:wheel');
    expect(script).toContain('/bin/chmod 0755');
    expect(script).toContain('/bin/chmod 0644');
    expect(script).toContain(`EXPECTED_SHA256='${HASH}'`);
    expect(script).toContain('/usr/bin/shasum -a 256');
    expect(script).toContain('if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]');
    expect(script).toContain(`/bin/launchctl bootstrap system '${POWER_HELPER_PLIST_PATH}'`);
    expect(script).toContain('KEPCUP_POWER_HELPER_PLIST');
    expect(script).toContain('<string>501</string>');
    // 只出现我们生成的两条开机/保活键与固定命令；没有 shell 拼接外部输入。
    expect(script).not.toContain('sudo');
    expect(script).not.toContain('osascript');
  });

  it('generates an uninstall script that boots out and removes installed files', () => {
    const script = buildUninstallScript();
    expect(script).toContain('#!/bin/sh\nset -eu\n');
    expect(script).toContain('/bin/launchctl bootout "system/$LABEL"');
    expect(script).toContain(
      `/bin/rm -f '${POWER_HELPER_PLIST_PATH}' '${POWER_HELPER_INSTALL_PATH}' '${POWER_HELPER_SOCKET_PATH}'`,
    );
  });

  it('builds an osascript argv that passes the script text inline (no temp file path)', () => {
    const script = "#!/bin/sh\necho 'it\\'s inline'\n";
    const args = buildOsascriptArgs(script);
    expect(args[0]).toBe('-e');
    expect(args[args.length - 1]).toBe(script);
    expect(args.slice(0, -1).join(' ')).not.toContain(script);
    expect(args).toContain('do shell script (item 1 of argv) with administrator privileges');
    expect(args).toContain('on run argv');
    expect(args).toContain('end run');
  });

  it('detects user cancellation from osascript stderr', () => {
    expect(isUserCancellation('execution error: User canceled. (-128)')).toBe(true);
    expect(isUserCancellation('execution error: (-128)')).toBe(true);
    expect(isUserCancellation('permission denied')).toBe(false);
  });

  it('passes the script inline via osascript argv and maps cancel / failure cleanly', async () => {
    let seenCommand = '';
    let seenArgs: string[] = [];
    const run: AsyncCommandRunner = async (command, args) => {
      seenCommand = command;
      seenArgs = args;
      return { status: 0, stdout: '', stderr: '' };
    };
    const script = '#!/bin/sh\necho hi\n';
    await runPrivilegedScript(script, run);
    expect(seenCommand).toBe('/usr/bin/osascript');
    expect(seenArgs[seenArgs.length - 1]).toBe(script);
    expect(seenArgs.join(' ')).not.toContain('kepcup-power-install-');

    const failing: AsyncCommandRunner = async () => ({
      status: 1,
      stdout: '',
      stderr: 'execution error: User canceled. (-128)',
    });
    await expect(runPrivilegedScript(script, failing)).rejects.toMatchObject({
      name: 'PrivilegedScriptError',
      kind: 'cancelled',
    });

    const otherFailure: AsyncCommandRunner = async () => ({
      status: 1,
      stdout: '',
      stderr: 'something exploded',
    });
    await expect(runPrivilegedScript(script, otherFailure)).rejects.toMatchObject({
      kind: 'failed',
      message: 'something exploded',
    });
    await expect(runPrivilegedScript(script, otherFailure)).rejects.toBeInstanceOf(
      PrivilegedScriptError,
    );
  });

  it('requires matching TeamIdentifier and fixed identifier when packaged', () => {
    const helperPath = '/app/Contents/Resources/power-helper/kepcup-power-helper';
    const outputs = (
      app: { status: number; stdout?: string; stderr?: string },
      verify: { status: number; stdout?: string; stderr?: string },
      helper: { status: number; stdout?: string; stderr?: string },
    ): SyncCommandRunner => {
      let call = 0;
      return (command) => {
        expect(command).toBe('/usr/bin/codesign');
        call += 1;
        if (call === 1)
          return {
            status: app.status,
            stdout: app.stdout ?? '',
            stderr: app.stderr ?? '',
            signal: null,
            output: [],
            pid: 1,
          };
        if (call === 2)
          return {
            status: verify.status,
            stdout: verify.stdout ?? '',
            stderr: verify.stderr ?? '',
            signal: null,
            output: [],
            pid: 1,
          };
        return {
          status: helper.status,
          stdout: helper.stdout ?? '',
          stderr: helper.stderr ?? '',
          signal: null,
          output: [],
          pid: 1,
        };
      };
    };

    expect(
      checkHelperSignature(helperPath, {
        isPackaged: false,
        appExecutablePath: '/Applications/KepCup.app/Contents/MacOS/KepCup',
        run: () => {
          throw new Error('should not run codesign for unpackaged dev builds');
        },
      }),
    ).toEqual({ ok: true, enforced: false });

    const ok = checkHelperSignature(helperPath, {
      isPackaged: true,
      appExecutablePath: '/Applications/KepCup.app/Contents/MacOS/KepCup',
      run: outputs(
        { status: 0, stderr: 'TeamIdentifier=TEAM123456\n' },
        { status: 0 },
        {
          status: 0,
          stderr: `Identifier=${POWER_HELPER_CODE_IDENTIFIER}\nTeamIdentifier=TEAM123456\n`,
        },
      ),
    });
    expect(ok).toEqual({ ok: true, enforced: true });

    const unsignedApp = checkHelperSignature(helperPath, {
      isPackaged: true,
      appExecutablePath: '/Applications/KepCup.app/Contents/MacOS/KepCup',
      run: outputs({ status: 1, stderr: 'not signed' }, { status: 0 }, { status: 0 }),
    });
    expect(unsignedApp.ok).toBe(false);
    if (!unsignedApp.ok) expect(unsignedApp.reason).toContain('TeamIdentifier');

    const badVerify = checkHelperSignature(helperPath, {
      isPackaged: true,
      appExecutablePath: '/Applications/KepCup.app/Contents/MacOS/KepCup',
      run: outputs(
        { status: 0, stderr: 'TeamIdentifier=TEAM123456\n' },
        { status: 1, stderr: 'invalid signature' },
        { status: 0 },
      ),
    });
    expect(badVerify.ok).toBe(false);
    if (!badVerify.ok) expect(badVerify.reason).toContain('签名校验失败');

    const wrongIdentifier = checkHelperSignature(helperPath, {
      isPackaged: true,
      appExecutablePath: '/Applications/KepCup.app/Contents/MacOS/KepCup',
      run: outputs(
        { status: 0, stderr: 'TeamIdentifier=TEAM123456\n' },
        { status: 0 },
        { status: 0, stderr: 'Identifier=other.helper\nTeamIdentifier=TEAM123456\n' },
      ),
    });
    expect(wrongIdentifier.ok).toBe(false);
    if (!wrongIdentifier.ok) expect(wrongIdentifier.reason).toContain('签名标识不符');

    const wrongTeam = checkHelperSignature(helperPath, {
      isPackaged: true,
      appExecutablePath: '/Applications/KepCup.app/Contents/MacOS/KepCup',
      run: outputs(
        { status: 0, stderr: 'TeamIdentifier=TEAM123456\n' },
        { status: 0 },
        {
          status: 0,
          stderr: `Identifier=${POWER_HELPER_CODE_IDENTIFIER}\nTeamIdentifier=OTHERTEAM\n`,
        },
      ),
    });
    expect(wrongTeam.ok).toBe(false);
    if (!wrongTeam.ok) expect(wrongTeam.reason).toContain('TeamIdentifier 与应用不一致');
  });
});
