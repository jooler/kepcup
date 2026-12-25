import { describe, expect, it } from 'vitest';
import { PrivilegedScriptError, type AsyncCommandRunner } from './helper-install.js';
import {
  POWER_POLKIT_RULE_PATH,
  buildPkexecArgs,
  buildPolkitInstallScript,
  buildPolkitRule,
  buildPolkitUninstallScript,
  isPkexecCancellation,
  runPkexecScript,
} from './linux-install.js';

describe('Linux polkit rule install helpers', () => {
  it('builds a rule limited to the target user, local sessions and fixed power actions', () => {
    const rule = buildPolkitRule('alice');
    expect(rule).toContain('subject.user !== "alice"');
    expect(rule).toContain('!subject.local');
    expect(rule).toContain('org.freedesktop.login1.power-off');
    expect(rule).toContain('org.freedesktop.login1.reboot');
    expect(rule).toContain('org.freedesktop.login1.suspend');
    expect(rule).toContain('org.freedesktop.login1.hybrid-sleep');
    expect(rule).toContain('polkit.Result.YES');
    expect(rule).not.toContain('return polkit.Result.NO');
    expect(rule).not.toContain('bob');
    for (const bad of ['', 'bad user', 'a;b', 'a"b', 'a\nb', '../root']) {
      expect(() => buildPolkitRule(bad)).toThrow();
    }
  });

  it('generates a fixed root script with heredoc rule, quoting and root ownership', () => {
    const rulePath = "/etc/polkit-1/rules.d/49-kepcup's-power.rules";
    const script = buildPolkitInstallScript({ username: 'alice', rulePath });
    expect(script.startsWith('#!/bin/sh\nset -eu\n')).toBe(true);
    expect(script).toContain("RULE_PATH='/etc/polkit-1/rules.d/49-kepcup'\\''s-power.rules'");
    expect(script).toContain("RULE_DIR='/etc/polkit-1/rules.d'");
    expect(script).toContain('/bin/mkdir -p "$RULE_DIR"');
    expect(script).toContain('/bin/cat > "$RULE_PATH" <<\'KEPCUP_POLKIT_RULE\'');
    expect(script).toContain('KEPCUP_POLKIT_RULE\n');
    expect(script).toContain('subject.user !== "alice"');
    expect(script).toContain('/bin/chown root:root "$RULE_PATH"');
    expect(script).toContain('/bin/chmod 0644 "$RULE_PATH"');
    expect(script).not.toContain('sudo');
    expect(script).not.toContain('osascript');

    const defaults = buildPolkitInstallScript({ username: 'alice' });
    expect(defaults).toContain(POWER_POLKIT_RULE_PATH);

    for (const bad of ['relative/path', '/etc/polkit-1/rules.d/../x', '/tmp/a\nb']) {
      expect(() => buildPolkitInstallScript({ username: 'alice', rulePath: bad })).toThrow();
      expect(() => buildPolkitUninstallScript({ rulePath: bad })).toThrow();
    }
  });

  it('generates an uninstall script that only removes the fixed rule path', () => {
    const script = buildPolkitUninstallScript();
    expect(script).toBe(`#!/bin/sh\nset -eu\n/bin/rm -f '${POWER_POLKIT_RULE_PATH}'\n`);
  });

  it('passes the script inline as argv to pkexec and maps cancel / failure', async () => {
    const script = '#!/bin/sh\necho hi\n';
    expect(buildPkexecArgs(script)).toEqual(['/bin/sh', '-c', script]);

    const calls: Array<{ command: string; args: string[] }> = [];
    const run: AsyncCommandRunner = async (command, args) => {
      calls.push({ command, args });
      return { status: 0, stdout: '', stderr: '' };
    };
    await runPkexecScript(script, { pkexecPath: '/usr/bin/pkexec', run });
    expect(calls).toEqual([{ command: '/usr/bin/pkexec', args: ['/bin/sh', '-c', script] }]);

    const cancelled = async (): Promise<{ status: number; stdout: string; stderr: string }> => ({
      status: 126,
      stdout: '',
      stderr: 'Error executing command as another user: Request dismissed',
    });
    await expect(
      runPkexecScript(script, { pkexecPath: '/usr/bin/pkexec', run: cancelled }),
    ).rejects.toMatchObject({ name: 'PrivilegedScriptError', kind: 'cancelled' });

    const denied = async (): Promise<{ status: number; stdout: string; stderr: string }> => ({
      status: 127,
      stdout: '',
      stderr: 'Error executing command as another user: Not authorized',
    });
    await expect(
      runPkexecScript(script, { pkexecPath: '/usr/bin/pkexec', run: denied }),
    ).rejects.toMatchObject({
      name: 'PrivilegedScriptError',
      kind: 'failed',
      message: expect.stringContaining('Not authorized'),
    });

    expect(isPkexecCancellation({ status: 126, stdout: '', stderr: '' })).toBe(true);
    expect(isPkexecCancellation({ status: 1, stdout: '', stderr: 'dismissed' })).toBe(true);
    expect(isPkexecCancellation({ status: 127, stdout: '', stderr: 'Not authorized' })).toBe(false);
    await expect(
      runPkexecScript(script, {
        pkexecPath: '/usr/bin/pkexec',
        run: async () => {
          throw new PrivilegedScriptError('failed', 'boom');
        },
      }),
    ).rejects.toBeInstanceOf(PrivilegedScriptError);
  });
});
