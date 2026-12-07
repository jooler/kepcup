import { describe, expect, it } from 'vitest';

import { SSH_ROUTINE_MAX_COMMAND_CHARS, sshRoutineGate } from '../../src/ssh/routine-gate.js';

/**
 * D152 Phase 3A 例行门（65 号文档 §9.3）：root / 提权程序 / 破坏性命令 / 4 KiB 上限
 * 任一命中即不合格（grant 只提供「仅这一次」）；正常短命令 eligible。
 */

function gate(command: string, username = 'deploy') {
  return sshRoutineGate({ username, command });
}

describe('sshRoutineGate: routine commands', () => {
  it('accepts an ordinary short command for a non-root user', () => {
    expect(gate('uptime')).toEqual({ eligible: true, reasons: [] });
    expect(gate('systemctl status nginx | head -20')).toEqual({
      eligible: true,
      reasons: [],
    });
    expect(gate('docker ps -a')).toEqual({ eligible: true, reasons: [] });
  });

  it('accepts a short inspection command containing the word ssh as an argument', () => {
    // Program-position scanning, not substring matching: grep's pattern is not a
    // program invocation.
    expect(gate("grep -r 'sshd_config' /etc").eligible).toBe(true);
  });
});

describe('sshRoutineGate: root', () => {
  it('refuses the root user case-insensitively', () => {
    expect(gate('uptime', 'root')).toEqual({
      eligible: false,
      reasons: ['root user'],
    });
    expect(gate('uptime', 'ROOT').eligible).toBe(false);
    expect(gate('uptime', ' root ').eligible).toBe(false);
  });
});

describe('sshRoutineGate: privilege escalation', () => {
  it.each(['sudo', 'doas', 'su', 'pkexec'])('refuses %s as the program', (program) => {
    const verdict = gate(`${program} -n true`);
    expect(verdict.eligible).toBe(false);
    expect(verdict.reasons).toContain(`privilege escalation: ${program}`);
  });

  it('refuses an escalation program nested in a shell payload', () => {
    expect(gate("bash -c 'sudo systemctl restart nginx'").eligible).toBe(false);
    expect(gate('/usr/bin/sudo -u deploy true').eligible).toBe(false);
  });

  it('is conservative even when sudo is only a search term', () => {
    // Token-level scan: an ordinary `grep sudo` would otherwise be a grant target.
    expect(gate('grep sudo README.md').eligible).toBe(false);
  });
});

describe('sshRoutineGate: destructive commands', () => {
  it.each([
    ['rm -rf /', 'recursive delete'],
    ['rm -rf /* --no-preserve-root', 'recursive delete'],
    ['rm -rf "/"', 'recursive delete'],
    ["rm -rf '/'", 'recursive delete'],
    ['rm -rf "$HOME"', 'recursive delete'],
    ['rm -rf /.*', 'recursive delete'],
    ['"rm" -rf /', 'recursive delete'],
    ['rm --recursive --force /', 'recursive delete'],
    ['rm -rf -- /', 'recursive delete'],
    ['mkfs.ext4 /dev/sda1', 'mkfs'],
    ['dd if=/dev/zero of=/dev/sda bs=1M', 'dd to a device'],
    ['dd of="/dev/sda"', 'dd to a device'],
    ['wipefs -a /dev/sda', 'wipefs'],
    ['fdisk /dev/sda', 'fdisk'],
    ['parted /dev/sda mklabel gpt', 'parted'],
    ['shutdown -h now', 'power state change'],
    ['reboot', 'power state change'],
    ['poweroff', 'power state change'],
    ['nohup shutdown -h now', 'power state change'],
    ['timeout 5 shutdown -h now', 'power state change'],
    ['systemctl reboot', 'systemctl power state change'],
    [':(){ :|:& };:', 'fork bomb'],
    ['chmod -R 777 /', 'chmod 777 /'],
    ['chmod --recursive 777 /', 'chmod 777 /'],
    ['chown -R root /', 'chown on /'],
    ['chown -R root "/"', 'chown on /'],
    ['echo x > /dev/sda', 'raw block device path'],
    ['zpool destroy tank', 'zpool destroy'],
    ['docker system prune -a', 'docker system prune -a'],
  ])('refuses %s', (command) => {
    const verdict = gate(command);
    expect(verdict.eligible).toBe(false);
    expect(verdict.reasons.length).toBeGreaterThan(0);
  });
});

describe('sshRoutineGate: size', () => {
  it('refuses a command longer than 4 KiB', () => {
    const verdict = gate(`echo ${'a'.repeat(SSH_ROUTINE_MAX_COMMAND_CHARS)}`);
    expect(verdict.eligible).toBe(false);
    expect(verdict.reasons).toContain('command longer than 4 KiB');
  });

  it('measures the 4 KiB limit in UTF-8 bytes, not JS characters', () => {
    // 1400 × 3 UTF-8 bytes = 4200 bytes > 4096, although the string is short.
    const command = '好'.repeat(1400);
    expect(command.length).toBeLessThan(SSH_ROUTINE_MAX_COMMAND_CHARS);
    expect(Buffer.byteLength(command, 'utf8')).toBeGreaterThan(SSH_ROUTINE_MAX_COMMAND_CHARS);
    expect(gate(command).reasons).toContain('command longer than 4 KiB');

    const under = '好'.repeat(1000); // 3000 bytes
    expect(gate(under).eligible).toBe(true);
  });

  it('accepts a command exactly at the limit', () => {
    const command = 'true\n'.padEnd(SSH_ROUTINE_MAX_COMMAND_CHARS, '.');
    expect(command.length).toBe(SSH_ROUTINE_MAX_COMMAND_CHARS);
    expect(gate(command)).toEqual({ eligible: true, reasons: [] });
  });

  it('refuses an empty command', () => {
    expect(gate('   ').eligible).toBe(false);
  });
});
