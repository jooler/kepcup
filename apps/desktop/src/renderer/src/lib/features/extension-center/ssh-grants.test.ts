import { describe, expect, it } from 'vitest';
import type { SshGrantVerb } from '@kepcup/shared';
// 相对导入：desktop 测试项目没有 $lib 别名（只有 desktop-svelte 有）。
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';
import {
  SSH_GRANT_EMPTY_TIME,
  SSH_GRANT_VERB_LABEL_KEYS,
  shouldRefreshGrantsAfterRevoke,
  sshGrantScopeLabelKey,
  sshGrantTimeTexts,
  sshGrantVerbLabelKey,
} from './ssh-grants';

/** D152 Phase 3C 扩展中心「持续授权」列表的展示格式（design 65 §9.2）。 */

const grant = {
  createdAt: 1_700_000_000_000,
  expiresAt: 1_700_604_800_000,
  lastUsedAt: null as number | null,
};

describe('sshGrantVerbLabelKey', () => {
  it('maps the three verbs and falls back to exec for unknown values', () => {
    expect(sshGrantVerbLabelKey('exec')).toBe('ssh.grants.verb.exec');
    expect(sshGrantVerbLabelKey('sftp_read')).toBe('ssh.grants.verb.sftpRead');
    expect(sshGrantVerbLabelKey('sftp_write')).toBe('ssh.grants.verb.sftpWrite');
    expect(sshGrantVerbLabelKey('future_verb')).toBe('ssh.grants.verb.exec');
  });

  it('covers every shared verb and every label exists in both locales', () => {
    const verbs: SshGrantVerb[] = ['exec', 'sftp_read', 'sftp_write'];
    expect(Object.keys(SSH_GRANT_VERB_LABEL_KEYS).sort()).toEqual([...verbs].sort());
    for (const key of Object.values(SSH_GRANT_VERB_LABEL_KEYS)) {
      expect(zhCN[key]).toBeTruthy();
      expect(enUS[key]).toBeTruthy();
    }
  });
});

describe('sshGrantScopeLabelKey', () => {
  it('distinguishes the conversation scope from the bot-wide scope', () => {
    expect(sshGrantScopeLabelKey({ conversationId: 'conv_1' })).toBe(
      'ssh.approval.durations.conversation',
    );
    expect(sshGrantScopeLabelKey({ conversationId: null })).toBe('ssh.approval.durations.bot');
    for (const key of [
      'ssh.approval.durations.conversation',
      'ssh.approval.durations.bot',
    ] as const) {
      expect(zhCN[key]).toBeTruthy();
      expect(enUS[key]).toBeTruthy();
    }
  });
});

describe('sshGrantTimeTexts', () => {
  it('formats created / expires and uses a dash for a never-used grant', () => {
    const texts = sshGrantTimeTexts(grant, (at) => `t:${at}`);
    expect(texts).toEqual({
      createdAt: `t:${grant.createdAt}`,
      expiresAt: `t:${grant.expiresAt}`,
      lastUsedAt: SSH_GRANT_EMPTY_TIME,
    });
    expect(SSH_GRANT_EMPTY_TIME).toBe('—');
  });

  it('formats lastUsedAt once it is recorded', () => {
    const texts = sshGrantTimeTexts({ ...grant, lastUsedAt: 1_700_000_100_000 }, (at) => `t:${at}`);
    expect(texts.lastUsedAt).toBe('t:1700000100000');
  });
});

describe('shouldRefreshGrantsAfterRevoke', () => {
  it('只在页面仍停在被撤销授权的主机时才刷新', () => {
    expect(shouldRefreshGrantsAfterRevoke('ssh_a', 'ssh_a')).toBe(true);
  });

  it('切换主机 / 退出编辑页（null / undefined）时不覆盖当前页面', () => {
    expect(shouldRefreshGrantsAfterRevoke('ssh_b', 'ssh_a')).toBe(false);
    expect(shouldRefreshGrantsAfterRevoke(null, 'ssh_a')).toBe(false);
    expect(shouldRefreshGrantsAfterRevoke(undefined, 'ssh_a')).toBe(false);
  });
});
