import { describe, expect, it } from 'vitest';
import { SSH_CONFIG_MAX_CANDIDATES } from '@kepcup/shared';
import { parseSshConfig } from '../../src/ssh/import.js';

/**
 * D152 Phase 5C ssh_config 只读解析（65 号文档 §15 P1）：
 * - 只取 HostName / Port / User / IdentityFile 提示；
 * - IdentityFile 不展开 `~`、不读文件；
 * - ProxyCommand / ProxyJump / StrictHostKeyChecking / UserKnownHostsFile / Include /
 *   LocalCommand / PermitLocalCommand / RemoteCommand 使整个 Host 块不被导入；
 * - 通配 / 多别名 / Match 块跳过；大小写不敏感；输出上限 100。
 */

describe('parseSshConfig: candidates', () => {
  it('parses concrete Host blocks with case-insensitive keywords and keeps values', () => {
    const result = parseSshConfig(
      [
        '# global comment',
        '',
        'Host web1',
        '  HostName 10.0.0.5',
        '  Port 2222',
        '  User Deploy',
        '',
        'host db-primary',
        '  HOSTNAME db.example.com',
        '  USER root',
      ].join('\n'),
    );
    expect(result.candidates).toEqual([
      {
        alias: 'web1',
        label: 'web1',
        host: '10.0.0.5',
        port: 2222,
        username: 'Deploy',
      },
      {
        alias: 'db-primary',
        label: 'db-primary',
        host: 'db.example.com',
        port: 22,
        username: 'root',
      },
    ]);
    expect(result.ignoredHosts).toEqual([]);
  });

  it('accepts keyword=value and quoted values, and keeps the first value per keyword', () => {
    const result = parseSshConfig(
      [
        'Host=quoted',
        'HostName="quoted.example.com"',
        'Port=2200',
        'User=alice',
        'Port=2201',
        'User=bob',
      ].join('\n'),
    );
    expect(result.candidates).toEqual([
      {
        alias: 'quoted',
        label: 'quoted',
        host: 'quoted.example.com',
        port: 2200,
        username: 'alice',
      },
    ]);
  });

  it('returns IdentityFile only as an unexpanded, unread hint', () => {
    const result = parseSshConfig(
      [
        'Host prod',
        'HostName prod.example.com',
        'User deploy',
        'IdentityFile "~/.ssh/prod key"',
        'IdentityFile ~/.ssh/second',
      ].join('\n'),
    );
    expect(result.candidates).toEqual([
      {
        alias: 'prod',
        label: 'prod',
        host: 'prod.example.com',
        port: 22,
        username: 'deploy',
        identityFileHint: '~/.ssh/prod key',
      },
    ]);
  });

  it('skips blocks without HostName / User and falls back to port 22 for bad ports', () => {
    const result = parseSshConfig(
      [
        'Host only-user',
        'User deploy',
        'Host only-host',
        'HostName a.example.com',
        'Host bad-port',
        'HostName b.example.com',
        'User deploy',
        'Port not-a-port',
        'Host big-port',
        'HostName c.example.com',
        'User deploy',
        'Port 70000',
      ].join('\n'),
    );
    expect(result.candidates.map((candidate) => candidate.alias)).toEqual(['bad-port', 'big-port']);
    expect(result.candidates[0]?.port).toBe(22);
    expect(result.candidates[1]?.port).toBe(22);
    expect(result.ignoredHosts).toEqual(['only-user', 'only-host']);
  });

  it('merges repeated concrete aliases and keeps a dangerous directive sticky', () => {
    const merged = parseSshConfig(
      [
        'Host split',
        'HostName split.example.com',
        'Host split',
        'User deploy',
        'Port 2022',
      ].join('\n'),
    );
    expect(merged.candidates).toEqual([
      {
        alias: 'split',
        label: 'split',
        host: 'split.example.com',
        port: 2022,
        username: 'deploy',
      },
    ]);

    const blocked = parseSshConfig(
      [
        'Host split',
        'HostName split.example.com',
        'Host split',
        'User deploy',
        'ProxyJump bastion',
      ].join('\n'),
    );
    expect(blocked.candidates).toEqual([]);
    expect(blocked.ignoredHosts).toEqual(['split']);
  });

  it('caps the candidate list at SSH_CONFIG_MAX_CANDIDATES', () => {
    const blocks: string[] = [];
    for (let index = 0; index < SSH_CONFIG_MAX_CANDIDATES + 5; index += 1) {
      blocks.push(`Host host-${index}`, `HostName 10.0.0.${index}`, 'User deploy');
    }
    const result = parseSshConfig(blocks.join('\n'));
    expect(result.candidates).toHaveLength(SSH_CONFIG_MAX_CANDIDATES);
    expect(result.candidates[0]?.alias).toBe('host-0');
    expect(result.candidates.at(-1)?.alias).toBe(`host-${SSH_CONFIG_MAX_CANDIDATES - 1}`);
  });
});

describe('parseSshConfig: unsafe / ambiguous blocks', () => {
  const dangerous = [
    'ProxyCommand ssh -W %h:%p bastion',
    'ProxyJump bastion',
    'StrictHostKeyChecking no',
    'UserKnownHostsFile /dev/null',
    'Include ~/.ssh/extra.conf',
    'LocalCommand echo pwned',
    'PermitLocalCommand yes',
    'RemoteCommand bash',
  ];
  for (const directive of dangerous) {
    it(`never imports a block containing "${directive.split(' ')[0]}"`, () => {
      const result = parseSshConfig(
        [
          'Host unsafe',
          'HostName unsafe.example.com',
          'User deploy',
          directive,
          'Host safe',
          'HostName safe.example.com',
          'User deploy',
        ].join('\n'),
      );
      expect(result.candidates.map((candidate) => candidate.alias)).toEqual(['safe']);
      expect(result.ignoredHosts).toEqual(['unsafe']);
    });
  }

  it('skips wildcards, negations, multiple aliases and Match blocks until the next Host', () => {
    const result = parseSshConfig(
      [
        'Host *',
        'HostName wildcard.example.com',
        'User deploy',
        'Host web?',
        'HostName question.example.com',
        'User deploy',
        'Host !prod',
        'HostName negation.example.com',
        'User deploy',
        'Host a b',
        'HostName multi.example.com',
        'User deploy',
        'Match host *.example.com',
        'HostName matched.example.com',
        'User deploy',
        'Host concrete',
        'HostName concrete.example.com',
        'User deploy',
      ].join('\n'),
    );
    expect(result.candidates).toEqual([
      {
        alias: 'concrete',
        label: 'concrete',
        host: 'concrete.example.com',
        port: 22,
        username: 'deploy',
      },
    ]);
    expect(result.ignoredHosts).toEqual([]);
  });

  it('ignores global directives and trailing # content (OpenSSH has no inline comments)', () => {
    const result = parseSshConfig(
      [
        'Include ~/.ssh/config.d/*',
        'ServerAliveInterval 30',
        'Host trailing',
        'HostName trailing.example.com # note',
        'User deploy',
      ].join('\n'),
    );
    // A line-end "# note" stays part of the value; the hostname now contains
    // whitespace, so the block is skipped instead of importing a wrong target.
    expect(result.candidates).toEqual([]);
    expect(result.ignoredHosts).toEqual(['trailing']);
  });

  it('rejects C1 control and bidi formatting characters in alias / host / user / hint', () => {
    const result = parseSshConfig(
      [
        'Host bidi\u202ealias',
        'HostName ok.example.com',
        'User deploy',
        'Host bidi-host',
        'HostName exa\u202emple.com',
        'User deploy',
        'Host c1-host',
        'HostName ok.example.com',
        'User dep\u0085loy',
        'Host clean',
        'HostName clean.example.com',
        'User deploy',
        'IdentityFile ~/.ssh/\u202eid_rsa',
      ].join('\n'),
    );
    expect(result.candidates).toEqual([
      {
        alias: 'clean',
        label: 'clean',
        host: 'clean.example.com',
        port: 22,
        username: 'deploy',
      },
    ]);
    expect(result.candidates[0]).not.toHaveProperty('identityFileHint');
    expect(result.ignoredHosts).toEqual(['bidi-host', 'c1-host']);
  });

  it('rejects aliases / hosts / usernames outside the inventory field limits', () => {
    const result = parseSshConfig(
      [
        `Host ${'a'.repeat(101)}`,
        'HostName long-alias.example.com',
        'User deploy',
        'Host long-host',
        `HostName ${'h'.repeat(256)}`,
        'User deploy',
        'Host long-user',
        'HostName ok.example.com',
        `User ${'u'.repeat(65)}`,
        'Host at-user',
        'HostName ok2.example.com',
        'User deploy@example.com',
      ].join('\n'),
    );
    expect(result.candidates).toEqual([]);
    expect(result.ignoredHosts).toEqual(['long-host', 'long-user', 'at-user']);
  });
});
