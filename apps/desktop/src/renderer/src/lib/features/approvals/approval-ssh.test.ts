import { describe, expect, it } from 'vitest';
// 相对导入：desktop 测试项目没有 $lib 别名（只有 desktop-svelte 有）。
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';
import {
  SSH_APPROVAL_COMMAND_MAX_CHARS,
  SSH_APPROVAL_DURATION_LABEL_KEYS,
  SSH_EXEC_APPROVAL_TITLE_KEY,
  SSH_SFTP_APPROVAL_TITLE_KEY,
  formatSshFileSize,
  sshApprovalAddress,
  sshApprovalChoosesDuration,
  sshApprovalCommandView,
  sshApprovalDurationLabelKey,
  sshApprovalDurations,
  sshApprovalTitleKey,
  sshSftpOperationLabelKey,
  sshSftpOperationShortKey,
  sshSftpOverwriteLabelKey,
} from './approval-ssh';

/** D152 Phase 3C `ssh_exec` 审批卡的纯展示逻辑（design 65 §9.1）。 */

describe('sshApprovalDurations', () => {
  it('always offers once first, dedupes, and keeps the payload order', () => {
    expect(sshApprovalDurations(undefined)).toEqual(['once']);
    expect(sshApprovalDurations([])).toEqual(['once']);
    expect(sshApprovalDurations(['once'])).toEqual(['once']);
    expect(sshApprovalDurations(['once', 'conversation', 'bot'])).toEqual([
      'once',
      'conversation',
      'bot',
    ]);
    expect(sshApprovalDurations(['conversation', 'once', 'conversation', 'bot'])).toEqual([
      'once',
      'conversation',
      'bot',
    ]);
  });

  it('drops durations ssh cards never offer (task / command) instead of mislabelling them', () => {
    expect(sshApprovalDurations(['task', 'command'])).toEqual(['once']);
    expect(sshApprovalDurations(['task', 'bot'])).toEqual(['once', 'bot']);
  });

  it('only shows a duration picker when there is more than one option', () => {
    expect(sshApprovalChoosesDuration(['once'])).toBe(false);
    expect(sshApprovalChoosesDuration(undefined)).toBe(false);
    expect(sshApprovalChoosesDuration(['once', 'conversation'])).toBe(true);
  });

  it('maps every option to a distinct, existing i18n key in both locales', () => {
    const keys = [
      sshApprovalDurationLabelKey('once'),
      sshApprovalDurationLabelKey('conversation'),
      sshApprovalDurationLabelKey('bot'),
    ];
    expect(new Set(keys).size).toBe(3);
    expect(keys).toEqual(Object.values(SSH_APPROVAL_DURATION_LABEL_KEYS));
    for (const key of keys) {
      expect(zhCN[key]).toBeTruthy();
      expect(enUS[key]).toBeTruthy();
    }
  });
});

describe('sshApprovalTitleKey', () => {
  it('separates the reserved ssh_sftp kind from ssh_exec', () => {
    expect(sshApprovalTitleKey('ssh_exec')).toBe(SSH_EXEC_APPROVAL_TITLE_KEY);
    expect(sshApprovalTitleKey('ssh_sftp')).toBe(SSH_SFTP_APPROVAL_TITLE_KEY);
    expect(SSH_EXEC_APPROVAL_TITLE_KEY).not.toBe(SSH_SFTP_APPROVAL_TITLE_KEY);
    for (const key of [SSH_EXEC_APPROVAL_TITLE_KEY, SSH_SFTP_APPROVAL_TITLE_KEY]) {
      expect(zhCN[key]).toBeTruthy();
      expect(enUS[key]).toBeTruthy();
    }
  });
});

describe('ssh_sftp operation / size helpers', () => {
  it('maps each operation to a distinct existing i18n key in both locales', () => {
    const longKeys = [sshSftpOperationLabelKey('read'), sshSftpOperationLabelKey('write')];
    const shortKeys = [sshSftpOperationShortKey('read'), sshSftpOperationShortKey('write')];
    expect(new Set([...longKeys, ...shortKeys]).size).toBe(4);
    for (const key of [...longKeys, ...shortKeys]) {
      expect(zhCN[key]).toBeTruthy();
      expect(enUS[key]).toBeTruthy();
    }
  });

  it('distinguishes create-only from overwrite with existing i18n keys', () => {
    const createKey = sshSftpOverwriteLabelKey(false);
    const replaceKey = sshSftpOverwriteLabelKey(true);
    expect(createKey).not.toBe(replaceKey);
    for (const key of [createKey, replaceKey]) {
      expect(zhCN[key]).toBeTruthy();
      expect(enUS[key]).toBeTruthy();
    }
    expect(zhCN[createKey]).toContain('仅新建');
    expect(zhCN[replaceKey]).toContain('覆盖');
    expect(zhCN['ssh.approval.sftpOverwriteRisk']).toContain('原内容会丢失');
    expect(enUS['ssh.approval.sftpOverwriteRisk']).toContain('contents are lost');
  });

  it('formats bytes without negative / nonsense values leaking into the card', () => {
    expect(formatSshFileSize(0)).toBe('0 B');
    expect(formatSshFileSize(17)).toBe('17 B');
    expect(formatSshFileSize(1024)).toBe('1 KB');
    expect(formatSshFileSize(1536)).toBe('2 KB');
    expect(formatSshFileSize(32 * 1024 * 1024)).toBe('32 MB');
    expect(formatSshFileSize(undefined)).toBe('');
    expect(formatSshFileSize(Number.NaN)).toBe('');
    expect(formatSshFileSize(-1)).toBe('');
  });
});

describe('sshApprovalCommandView', () => {
  it('keeps short commands verbatim (no escaping / rewriting)', () => {
    const command = 'printf "%s\\n" "$HOME" && ls -la';
    expect(sshApprovalCommandView(command)).toEqual({
      text: command,
      truncated: false,
      shownChars: command.length,
      totalChars: command.length,
    });
  });

  it('truncates long commands at the display cap and reports both lengths', () => {
    const command = 'a'.repeat(SSH_APPROVAL_COMMAND_MAX_CHARS + 123);
    const view = sshApprovalCommandView(command);
    expect(view.truncated).toBe(true);
    expect(view.text).toHaveLength(SSH_APPROVAL_COMMAND_MAX_CHARS);
    expect(view.text).toBe(command.slice(0, SSH_APPROVAL_COMMAND_MAX_CHARS));
    expect(view.shownChars).toBe(SSH_APPROVAL_COMMAND_MAX_CHARS);
    expect(view.totalChars).toBe(command.length);
  });

  it('is exact at the boundary and clamps nonsense caps', () => {
    const exact = 'b'.repeat(10);
    expect(sshApprovalCommandView(exact, 10).truncated).toBe(false);
    const view = sshApprovalCommandView('c'.repeat(12), 10);
    expect(view.truncated).toBe(true);
    expect(view.shownChars).toBe(10);
    expect(sshApprovalCommandView('abc', 0).shownChars).toBe(1);
  });
});

describe('sshApprovalAddress', () => {
  it('formats user@host:port for IPv4 / host names', () => {
    expect(sshApprovalAddress({ username: 'ops', host: '10.0.0.5', port: 2222 })).toBe(
      'ops@10.0.0.5:2222',
    );
    expect(sshApprovalAddress({ username: 'me', host: 'nas.local', port: 22 })).toBe(
      'me@nas.local:22',
    );
  });

  it('brackets bare IPv6 literals and never double-brackets', () => {
    expect(sshApprovalAddress({ username: 'root', host: '::1', port: 22 })).toBe('root@[::1]:22');
    expect(sshApprovalAddress({ username: 'root', host: '2001:db8::10', port: 2200 })).toBe(
      'root@[2001:db8::10]:2200',
    );
    expect(sshApprovalAddress({ username: 'root', host: '[::1]', port: 22 })).toBe('root@[::1]:22');
  });
});
