import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { AppError } from '@kepcup/shared';

import { resolvePaths } from '../../src/infra/paths.js';
import type { RunIdentity, ToolContext } from '../../src/agent/types.js';
import { ToolGateway, type GatewayDeps } from '../../src/gateway/index.js';
import { buildCodingTools } from '../../src/tools/coding-tools.js';
import { runGitRemote } from '../../src/workdir/git-remote.js';
import {
  gitSshTransportVerdict,
  isSshFenceActive,
  SSH_OPS_PLUGIN_ID,
  sshCommandFence,
  sshFenceContainsSshDir,
  sshFencePathVerdict,
} from '../../src/ssh/fence.js';

/**
 * D152 Phase 3A SSH 围栏（65 号文档 §10 / §16.1-2/3）：命令判定的纯函数行为 +
 * 网关集成（bypass / 无人值守同样拒绝、`~/.ssh` 硬拒绝不可授权、插件未启用不误杀、
 * 审计脱敏）。
 */

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;

/** Skip the positive ripgrep case where rg is not installed (CI images vary). */
const rgAvailable = spawnSync('rg', ['--version'], { stdio: 'ignore' }).error === undefined;

const identity: RunIdentity = {
  runId: 'run_1',
  botId: 'bot_1',
  conversationId: 'conv_1',
  loopType: 'task',
};

describe('isSshFenceActive', () => {
  it('activates only when the effective plugin set contains ssh-ops', () => {
    expect(isSshFenceActive(new Set([SSH_OPS_PLUGIN_ID]))).toBe(true);
    expect(isSshFenceActive(new Set(['io.kepcup/other']))).toBe(false);
    expect(isSshFenceActive(new Set())).toBe(false);
  });
});

describe('sshCommandFence: direct SSH programs', () => {
  it.each([
    ['ssh deploy@example.com', 'ssh'],
    ['/usr/bin/ssh -p 2222 host uptime', 'ssh'],
    ['scp ./file host:/tmp/file', 'scp'],
    ['sftp host', 'sftp'],
    ['SCP ./file host:/tmp/file', 'scp'],
    ['command ssh host', 'ssh'],
    ['exec ssh host', 'ssh'],
    ['env FOO=1 ssh host', 'ssh'],
    ['nohup nice -n 5 ssh host', 'ssh'],
    ['timeout 10s ssh host', 'ssh'],
    ['sudo -u deploy ssh host', 'ssh'],
    ['doas ssh host', 'ssh'],
    ['xargs -n 1 ssh', 'ssh'],
    ['busybox ssh host', 'ssh'],
    ['chroot /srv/jail ssh host', 'ssh'],
    ["env -S 'ssh host'", 'ssh'],
    ["su -c 'ssh host'", 'ssh'],
    ["runuser -u deploy -c 'ssh host'", 'ssh'],
    ['runuser -u deploy ssh host', 'ssh'],
    ['sudo --user=bob ssh host', 'ssh'],
    ['env --unset=FOO ssh host', 'ssh'],
    ['nice --adjustment=5 ssh host', 'ssh'],
    ['xargs --max-args=1 ssh', 'ssh'],
    ['systemd-run --unit=foo ssh host', 'ssh'],
    ['systemd-run --working-directory /tmp ssh host', 'ssh'],
    ['parallel --workdir /tmp ssh ::: host', 'ssh'],
    ['parallel --tagstring echo ssh ::: host', 'ssh'],
    ['parallel --recend X ssh ::: host', 'ssh'],
    ['parallel --recstart X ssh ::: host', 'ssh'],
    ['parallel --header H ssh ::: host', 'ssh'],
    ['parallel --resume-failed ssh ::: host', 'ssh'],
    ['xargs --process-slot-var VAR ssh host', 'ssh'],
    ['exec -a foo ssh host', 'ssh'],
    ['parallel --jobs=2 ssh', 'ssh'],
    // Unmodeled wrapper option: its value (`/tmp`) is not the program, so the
    // conservative fallback scans the remaining tokens.
    ['systemd-run --not-a-real-option /tmp ssh host', 'ssh'],
    ['sudo --not-a-real-option value ssh host', 'ssh'],
    ["find . -type f -exec ssh host '{}' \\;", 'ssh'],
  ])('blocks %s', (command, program) => {
    const verdict = sshCommandFence(command);
    expect(verdict.blocked).toBe(true);
    if (verdict.blocked) expect(verdict.program).toBe(program);
  });

  it('blocks an SSH program inside a nested shell payload', () => {
    expect(sshCommandFence("bash -c 'ssh host'").blocked).toBe(true);
    expect(sshCommandFence('sh -lc "scp ./a host:/b"').blocked).toBe(true);
    expect(sshCommandFence("sudo -u deploy sh -c 'sftp host'").blocked).toBe(true);
  });

  it('handles inline --opt=value values without losing the program', () => {
    for (const command of [
      'sudo --user=bob ssh host',
      'env --unset=FOO ssh host',
      'nice --adjustment=5 ssh host',
      'xargs --max-args=1 ssh',
      'systemd-run --unit=foo ssh host',
      'parallel --jobs=2 ssh',
    ]) {
      const verdict = sshCommandFence(command);
      expect(verdict.blocked, command).toBe(true);
      if (verdict.blocked) expect(verdict.program).toBe('ssh');
    }
  });

  it('follows nested command payloads behind wrappers and --command=', () => {
    for (const command of [
      "sudo su -c 'ssh host'",
      "env su -c 'ssh host'",
      "sudo runuser -u deploy -c 'ssh host'",
      "sudo env -S 'ssh host'",
      "nohup su -c 'ssh host'",
      "su --command='ssh host'",
    ]) {
      const verdict = sshCommandFence(command);
      expect(verdict.blocked, command).toBe(true);
      if (verdict.blocked) expect(verdict.program).toBe('ssh');
    }
  });

  it('treats pkexec / sshpass / autossh as SSH-family invocations', () => {
    expect(sshCommandFence('pkexec ssh host').blocked).toBe(true);
    expect(sshCommandFence('sshpass -p pw ssh host').blocked).toBe(true);
    expect(sshCommandFence('autossh -M 0 host').blocked).toBe(true);
    expect(sshCommandFence('ssh-copy-id user@host').blocked).toBe(true);
    expect(sshCommandFence('ssh-keyscan host').blocked).toBe(true);
  });

  it('blocks indirect SSH transports: git over SSH, assignment hooks and flock -c payloads', () => {
    for (const command of [
      'git clone git@host:repo.git',
      'git clone ssh://host/repo.git',
      'git -c core.sshCommand=ssh clone https://host/repo.git',
      'GIT_SSH_COMMAND=ssh git clone https://host/repo.git',
      'GIT_SSH_COMMAND="ssh -i key" git clone https://host/repo.git',
      'git push origin main',
      'git clone --recurse-submodules https://host/repo.git',
      'flock -c "ssh host" /tmp/lock',
      "flock --command='ssh host' /tmp/lock",
      'flock /tmp/lock -c "ssh host"',
    ]) {
      const verdict = sshCommandFence(command);
      expect(verdict.blocked, command).toBe(true);
    }
    // 显式 HTTPS / 本地路径的 git 传输仍允许；普通本地 git 命令不受影响。
    expect(sshCommandFence('git clone https://example.com/repo.git').blocked).toBe(false);
    expect(sshCommandFence('git clone ./local-repo').blocked).toBe(false);
    expect(sshCommandFence('git commit -m "document ssh"').blocked).toBe(false);
    expect(sshCommandFence('git show HEAD:file.txt').blocked).toBe(false);
  });

  it('allows github.com SSH transports (bash / script share the git_remote policy)', () => {
    for (const command of [
      'git clone git@github.com:jooler/kepcup.git',
      'git push git@github.com:jooler/kepcup.git main',
      'git push -u git@github.com:jooler/kepcup.git feat/x',
      'git fetch ssh://git@github.com:22/jooler/kepcup.git main',
      'git pull ssh://git@github.com/jooler/kepcup.git main',
      'git ls-remote git+ssh://git@github.com/jooler/kepcup.git',
      'git ls-remote ssh+git://github.com/jooler/kepcup.git',
    ]) {
      expect(sshCommandFence(command).blocked, command).toBe(false);
    }
    // 普通 SSH 命令、其它主机与仿冒 GitHub 的域名仍然拒绝。
    for (const command of [
      'ssh -V',
      'scp ./a host:/b',
      'git clone git@gitlab.com:jooler/kepcup.git',
      'git push git@gitlab.com:jooler/kepcup.git main',
      'git push ssh://git@example.com/jooler/kepcup.git main',
      'git clone git@github.com.evil.example:a/b.git',
      'git clone ssh://git@github.com.evil.example/a/b.git',
      'git push --receive-pack=ssh git@github.com:jooler/kepcup.git main',
      'git clone -u "ssh evil" git@github.com:jooler/kepcup.git',
      'git fetch --upload-pack ssh git@github.com:jooler/kepcup.git',
    ]) {
      expect(sshCommandFence(command).blocked, command).toBe(true);
    }
  });

  it('resolves configured git remote names (origin) through the caller resolver', () => {
    const urls = (map: Record<string, string[]>) => (remote: string | null, _direction: 'fetch' | 'push') =>
      remote === null ? null : (map[remote] ?? null);
    const github = urls({ origin: ['git@github.com:jooler/kepcup.git'] });
    for (const command of [
      'git push origin main',
      'git fetch origin',
      'git pull origin main',
      'git ls-remote origin',
      'git push -u origin feat/x',
      'git push -o ci.skip origin main',
      'git status && git push origin main',
      "bash -c 'git push origin main'",
      'git push -o ci.skip origin HEAD:main',
    ]) {
      expect(
        sshCommandFence(command, undefined, undefined, { resolveGitRemote: github }).blocked,
        command,
      ).toBe(false);
    }
    // 没给 remote 名时问该方向的默认远端（追踪分支 / origin），方向为 push / fetch。
    const calls: Array<[string | null, string]> = [];
    const recording = (remote: string | null, direction: 'fetch' | 'push') => {
      calls.push([remote, direction]);
      return ['git@github.com:jooler/kepcup.git'];
    };
    expect(
      sshCommandFence('git push', undefined, undefined, { resolveGitRemote: recording }).blocked,
    ).toBe(false);
    expect(
      sshCommandFence('git fetch', undefined, undefined, { resolveGitRemote: recording }).blocked,
    ).toBe(false);
    expect(calls).toEqual([
      [null, 'push'],
      [null, 'fetch'],
    ]);
  });

  it('keeps configured remotes fenced when they are non-GitHub SSH or cannot be resolved', () => {
    const urls = (map: Record<string, string[]>) => (remote: string | null, _direction: 'fetch' | 'push') =>
      remote === null ? null : (map[remote] ?? null);
    for (const command of [
      'git push origin main',
      'git fetch origin',
      'git pull origin main',
      'git ls-remote origin',
    ]) {
      // 非 GitHub SSH → 拒
      expect(
        sshCommandFence(command, undefined, undefined, {
          resolveGitRemote: urls({ origin: ['git@gitlab.com:jooler/kepcup.git'] }),
        }).blocked,
        command,
      ).toBe(true);
      // 一个安全 + 一个非 GitHub SSH（多 url：push 会推所有）→ 拒
      expect(
        sshCommandFence(command, undefined, undefined, {
          resolveGitRemote: urls({
            origin: ['https://github.com/jooler/kepcup.git', 'ssh://git@evil.example/x.git'],
          }),
        }).blocked,
        command,
      ).toBe(true);
      // 解析不出（remote 不存在 / resolver 返回 null）→ 拒
      expect(
        sshCommandFence(command, undefined, undefined, { resolveGitRemote: urls({}) }).blocked,
        command,
      ).toBe(true);
      // 没有 resolver → 维持原来的保守拒绝
      expect(sshCommandFence(command).blocked, command).toBe(true);
    }
    // 配置成 HTTPS / 本地路径的 remote 允许（本来就不走 SSH）。
    for (const url of ['https://github.com/jooler/kepcup.git', '/srv/git/kepcup.git']) {
      expect(
        sshCommandFence('git push origin main', undefined, undefined, {
          resolveGitRemote: urls({ origin: [url] }),
        }).blocked,
      ).toBe(false);
    }
  });

  it('does not use the resolver when the command changes directory or repo context', () => {
    const github = (remote: string | null, _direction: 'fetch' | 'push') =>
      remote === 'origin' ? ['git@github.com:jooler/kepcup.git'] : null;
    for (const command of [
      'cd /tmp/other && git push origin main',
      'git -C /tmp/other push origin main',
      'git --git-dir=/tmp/other/.git push origin main',
      "sh -c 'cd /tmp/other && git push origin main'",
    ]) {
      expect(
        sshCommandFence(command, undefined, undefined, { resolveGitRemote: github }).blocked,
        command,
      ).toBe(true);
    }
  });

  it('fences remote-contacting flags even with a GitHub remote', () => {
    const github = (remote: string | null, _direction: 'fetch' | 'push') =>
      remote === 'origin' ? ['git@github.com:jooler/kepcup.git'] : null;
    for (const command of [
      'git fetch --all',
      'git pull --all',
      'git fetch --multiple origin main',
      'git push --recurse-submodules=on-demand origin main',
      'git -c core.sshCommand=ssh push origin main',
      'git push --receive-pack=ssh origin main',
      'git fetch --upload-pack=ssh origin',
      'git push origin ext::sh',
      'git remote update',
      'git submodule update',
    ]) {
      expect(
        sshCommandFence(command, undefined, undefined, { resolveGitRemote: github }).blocked,
        command,
      ).toBe(true);
    }
  });

  it('finds SSH inside quoted wrapper programs and script positionals', () => {
    for (const command of [
      "watch 'ssh host'",
      "watch -n 5 'ssh host'",
      "parallel 'ssh {}'",
      'script /dev/null ssh host',
      'script -q /dev/null ssh host',
    ]) {
      const verdict = sshCommandFence(command);
      expect(verdict.blocked, command).toBe(true);
      if (verdict.blocked) expect(verdict.program).toBe('ssh');
    }
  });

  it('recognizes PowerShell command options only as -c / -Command', () => {
    for (const command of [
      "powershell -NonInteractive -Command 'ssh host'",
      "pwsh -ExecutionPolicy Bypass -c 'ssh host'",
      "powershell -ExecutionPolicy Bypass -NoProfile -Command 'scp ./a host:/b'",
    ]) {
      expect(sshCommandFence(command).blocked, command).toBe(true);
    }
    // -ExecutionPolicy alone is not a command payload (the ssh text check still
    // catches this one through the `ssh` token, so assert the parser path).
    expect(sshCommandFence("powershell -ExecutionPolicy Bypass 'whoami'").blocked).toBe(false);
  });
});

describe('sshCommandFence: rsync', () => {
  it.each([
    'rsync -av ./src host:/srv/app',
    'rsync -av host:/srv/app ./dst',
    'rsync -av deploy@host:/srv/app ./dst',
    'rsync -av [fe80::1]:/srv/app ./dst',
    'rsync -av rsync://host/module ./dst',
    'rsync -av -e ssh ./src ./dst',
    'rsync -av --rsh=ssh ./src ./dst',
    'rsync -av --rsh ssh ./src ./dst',
    'rsync -av -essh ./src ./dst',
  ])('blocks %s', (command) => {
    const verdict = sshCommandFence(command);
    expect(verdict.blocked).toBe(true);
    if (verdict.blocked) expect(verdict.program).toBe('rsync');
  });

  it('allows a purely local rsync', () => {
    expect(sshCommandFence('rsync -av ./src ./dst').blocked).toBe(false);
    expect(sshCommandFence('rsync -av ./x:y ./dst').blocked).toBe(false);
    expect(sshCommandFence('rsync -av /srv/app ./dst').blocked).toBe(false);
  });

  it('does not mistake a Windows drive letter for a remote target', () => {
    expect(sshCommandFence('rsync -av C:\\data D:\\backup', 'win32').blocked).toBe(false);
  });
});

describe('sshCommandFence: ~/.ssh text', () => {
  it.each([
    'cat ~/.ssh/id_rsa',
    'cat ~/.ssh',
    'cat ~/.ssh/config',
    'cat ~\\.ssh\\id_rsa',
    'cat $HOME/.ssh/id_rsa',
    'cat ${HOME}/.ssh/config',
    'cat %USERPROFILE%\\.ssh\\id_rsa',
    'cat %HOME%/.ssh/config',
    'ls -la "$HOME/.ssh"',
    'cat "$HOME"/.ssh/id_rsa',
    "cat '$HOME'/.ssh/id_rsa",
  ])('blocks %s', (command) => {
    const verdict = sshCommandFence(command);
    expect(verdict.blocked).toBe(true);
    if (verdict.blocked) {
      expect(verdict.program).toBe('path');
      expect(verdict.reason).toBe('~/.ssh');
    }
  });

  it('does not block a lookalike path', () => {
    expect(sshCommandFence('cat ~/.ssh_config').blocked).toBe(false);
    expect(sshCommandFence('cat ~/.ssh2/id_rsa').blocked).toBe(false);
    expect(sshCommandFence('cat ./docs/ssh.md').blocked).toBe(false);
    expect(sshCommandFence('cat my.ssh/file').blocked).toBe(false);
    expect(sshCommandFence('cat .ssh_config').blocked).toBe(false);
  });

  it('blocks a standalone .ssh path segment (relative to home / cwd)', () => {
    for (const command of [
      'cd ~ && cat .ssh/id_rsa',
      'tee .ssh/authorized_keys',
      'cd .ssh && ls',
      'cp config .ssh/config',
    ]) {
      const verdict = sshCommandFence(command);
      expect(verdict.blocked, command).toBe(true);
      if (verdict.blocked) expect(verdict.reason).toBe('~/.ssh');
    }
  });

  it('blocks the absolute home spelling when the home directory is supplied', () => {
    const verdict = sshCommandFence('cat /home/tester/.ssh/id_rsa', 'linux', '/home/tester');
    expect(verdict.blocked).toBe(true);
    if (verdict.blocked) expect(verdict.reason).toBe('~/.ssh');
    expect(sshCommandFence('cat /home/tester/.ssh2/id_rsa', 'linux', '/home/tester').blocked).toBe(
      false,
    );
  });
});

describe('sshCommandFence: non-program positions', () => {
  it('does not block ssh as a plain argument / search term', () => {
    expect(sshCommandFence('echo ssh').blocked).toBe(false);
    expect(sshCommandFence('echo "ssh host"').blocked).toBe(false);
    expect(sshCommandFence('grep -r ssh .').blocked).toBe(false);
    expect(sshCommandFence('git commit -m "document ssh"').blocked).toBe(false);
    expect(sshCommandFence('uptime').blocked).toBe(false);
    // Unknown wrapper option + a known non-SSH program stays harmless.
    expect(sshCommandFence('systemd-run --not-a-real-option echo ssh').blocked).toBe(false);
    expect(sshCommandFence('sudo --not-a-real-option echo ssh').blocked).toBe(false);
  });

  it('conservatively blocks an ssh token when the command cannot be parsed', () => {
    // Command substitution defeats the literal parser; the token scan still sees it.
    expect(sshCommandFence('echo ssh "$(date)"').blocked).toBe(true);
    expect(sshCommandFence('$SHELL -c "ssh host"').blocked).toBe(true);
  });

  it('stays linear-ish with many -exec tokens (no recursive explosion)', () => {
    const parts = ['find', '.'];
    for (let i = 0; i < 30; i += 1) parts.push('-exec', 'true');
    parts.push('-exec', 'ssh', 'host');
    const started = performance.now();
    const verdict = sshCommandFence(parts.join(' '));
    const elapsed = performance.now() - started;
    expect(verdict.blocked).toBe(true);
    if (verdict.blocked) expect(verdict.program).toBe('ssh');
    expect(elapsed).toBeLessThan(100);
  });
});

describe('sshFenceContainsSshDir (tree fence)', () => {
  const home = path.join(path.sep, 'home', 'tester');

  it('matches ancestors of ~/.ssh and the directory itself', () => {
    expect(sshFenceContainsSshDir(home, home)).toBe(true);
    expect(sshFenceContainsSshDir(path.sep, home)).toBe(true);
    expect(sshFenceContainsSshDir(path.dirname(home), home)).toBe(true);
    expect(sshFenceContainsSshDir(path.join(home, '.ssh'), home)).toBe(true);
    // A path *inside* ~/.ssh is the exact-path fence's job, not the tree fence.
    expect(sshFenceContainsSshDir(path.join(home, '.ssh', 'id_rsa'), home)).toBe(false);
  });

  it('refuses bare volume roots even when home is on another drive spelling', () => {
    // Windows CI often puts TEMP on C: while the repo cwd is on D:; a bare `\`
    // resolves to the cwd drive and would miss isInsidePath against home.
    expect(sshFenceContainsSshDir('\\', home)).toBe(true);
    expect(sshFenceContainsSshDir('C:\\', home)).toBe(true);
    expect(sshFenceContainsSshDir('D:', home)).toBe(true);
  });

  it('does not match siblings or unrelated narrow roots', () => {
    expect(sshFenceContainsSshDir(path.join(home, 'projects'), home)).toBe(false);
    expect(sshFenceContainsSshDir(path.join(home, '.ssh2'), home)).toBe(false);
    expect(sshFenceContainsSshDir(path.join(home, 'work', 'x'), home)).toBe(false);
  });
});

describe('sshFencePathVerdict', () => {
  const home = path.join(path.sep, 'home', 'tester');

  it('matches ~/.ssh itself and anything inside it', () => {
    expect(sshFencePathVerdict(path.join(home, '.ssh'), home)).toBe(true);
    expect(sshFencePathVerdict(path.join(home, '.ssh', 'id_rsa'), home)).toBe(true);
    expect(sshFencePathVerdict(path.join(home, '.ssh', 'nested', 'config'), home)).toBe(true);
  });

  it('expands home-variable spellings', () => {
    expect(sshFencePathVerdict('$HOME/.ssh/id_rsa', home)).toBe(true);
    expect(sshFencePathVerdict('${HOME}/.ssh/config', home)).toBe(true);
    expect(sshFencePathVerdict('%USERPROFILE%\\.ssh\\id_rsa', home)).toBe(true);
  });

  it('does not match siblings or lookalikes', () => {
    expect(sshFencePathVerdict(path.join(home, '.ssh2', 'id_rsa'), home)).toBe(false);
    expect(sshFencePathVerdict(path.join(home, '.ssh_config'), home)).toBe(false);
    expect(sshFencePathVerdict(path.join(home, 'work'), home)).toBe(false);
  });

  it('expands a real ~ against the supplied home', () => {
    expect(sshFencePathVerdict('~/.ssh/id_rsa', os.homedir())).toBe(true);
  });
});

interface Harness {
  gateway: ToolGateway;
  home: string;
  audits: Array<{ identity: RunIdentity; action: string; detail: Record<string, unknown> }>;
  requests: Array<{ kind: string; payload: Record<string, unknown> }>;
  sandboxExecs: string[];
  gitRemoteCalls: Array<{ operation: string; args: string[]; sshFenceActive?: boolean }>;
}

async function harness(options: {
  fenced: boolean;
  bypass?: boolean;
  /** Bound workdir path (git repository) used by git_remote's remote-name resolution. */
  boundWorkdir?: string;
}): Promise<Harness> {
  // User home (where ~/.ssh lives) is separate from the app data home, exactly as
  // in production: the data home is `~/.kepcup`, not `~`. Both are realpath'd so
  // the gateway's resolveStandingPath (which canonicalizes /var → /private/var on
  // macOS) compares against the same prefix.
  const userHome = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ssh-fence-home-')));
  const dataHome = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ssh-fence-data-')));
  tempDirs.push(userHome, dataHome);
  await mkdir(path.join(userHome, '.ssh'), { recursive: true });
  const audits: Harness['audits'] = [];
  const requests: Harness['requests'] = [];
  const sandboxExecs: string[] = [];
  const gitRemoteCalls: Harness['gitRemoteCalls'] = [];
  const deps = {
    paths: resolvePaths(dataHome),
    sandbox: {
      kind: 'srt',
      probe: async () => ({ backend: 'srt', available: true }),
      exec: async (req: { command: string }) => {
        sandboxExecs.push(req.command);
        return {
          stdout: '',
          stderr: '',
          exitCode: 0,
          timedOut: false,
          violations: [],
          policyApplied: true,
        };
      },
    },
    audit: {
      record: (auditIdentity: RunIdentity, action: string, detail: Record<string, unknown>) => {
        audits.push({ identity: auditIdentity, action, detail });
      },
    },
    secrets: {
      redact: (text: string) => text.replaceAll('TOKEN_VALUE', '[redacted]'),
    },
    logger,
    approvals: {
      request: async (_identity: unknown, kind: string, payload: Record<string, unknown>) => {
        requests.push({ kind, payload });
        return {
          approval: { id: 'apr_1', autoApproved: false, decision: { duration: 'once' } },
          decision: 'approved',
        };
      },
      noteGrantUsed() {},
    },
    grants: {
      listEffective: async () => [],
      noteOnceUse() {},
      hasEffectiveGrant: async () => null,
      noteGrantUsed() {},
    },
    allowlist: { match: async () => ({ exempt: false }) },
    permissionMode: { isBypass: async () => options.bypass === true },
    workdirs: {
      writeDenial: () => null,
      boundWorkdir: () =>
        options.boundWorkdir !== undefined
          ? { id: 'wd_1', path: options.boundWorkdir, status: 'available' }
          : null,
      taskWorktreePath: () => null,
      taskWorktree: () => null,
      policyInfo: () => null,
      writeDomain: () => null,
      writeOutOfDomain: () => null,
      holdsLease: () => false,
      isWorktreeTask: () => false,
      matchesProtectRule: () => false,
      ensureWriteLease: async () => {},
      gitRemote: async (
        _identity: unknown,
        input: { operation: string; args: string[] },
        gitOptions: {
          sshFenceActive?: boolean;
          requestApproval(payload: Record<string, unknown>): Promise<'approved' | 'denied'>;
        },
      ) => {
        gitRemoteCalls.push({
          operation: input.operation,
          args: [...input.args],
          ...(gitOptions.sshFenceActive === true ? { sshFenceActive: true } : {}),
        });
        const decision = await gitOptions.requestApproval({
          operation: input.operation,
          args: input.args,
          cwd: '/work',
          reason: '',
        });
        if (decision !== 'approved') {
          throw Object.assign(new Error('denied'), { code: 'APPROVAL_DENIED' });
        }
        return { exitCode: 0, output: '' };
      },
    },
    platform: 'linux',
    homeDir: userHome,
    readOnlyRootsOverride: [],
    sensitiveOverride: [],
    sshFence: { activeFor: async () => options.fenced },
  } as unknown as GatewayDeps;
  return {
    gateway: new ToolGateway(deps),
    home: userHome,
    audits,
    requests,
    sandboxExecs,
    gitRemoteCalls,
  };
}

describe('gateway SSH fence', () => {
  it('refuses ssh even in bypass mode, before the sandbox runs', async () => {
    const { gateway, audits, sandboxExecs } = await harness({ fenced: true, bypass: true });
    await expect(
      gateway.exec(identity, {
        command: 'ssh deploy@example.com',
        network: { mode: 'none', allowDomains: [] },
      }),
    ).rejects.toMatchObject({ code: 'SSH_FENCE' });
    expect(sandboxExecs).toEqual([]);
    const denied = audits.find((entry) => entry.action === 'ssh_fence_denied');
    expect(denied?.detail['program']).toBe('ssh');
    expect(denied?.identity.botId).toBe(identity.botId);
    expect(denied?.identity.conversationId).toBe(identity.conversationId);
  });

  it('refuses a nested-shell ssh in bypass mode as well', async () => {
    const { gateway } = await harness({ fenced: true, bypass: true });
    await expect(
      gateway.exec(identity, {
        command: "bash -c 'ssh host'",
        network: { mode: 'none', allowDomains: [] },
      }),
    ).rejects.toMatchObject({ code: 'SSH_FENCE' });
  });

  it('refuses scp / sftp / remote rsync in the same pre-branch check', async () => {
    for (const command of [
      'scp ./a host:/b',
      'sftp host',
      'rsync -av ./src host:/srv/app',
      'rsync -av -e ssh ./src ./dst',
    ]) {
      const { gateway, sandboxExecs } = await harness({ fenced: true, bypass: true });
      await expect(
        gateway.exec(identity, {
          command,
          network: { mode: 'none', allowDomains: [] },
        }),
      ).rejects.toMatchObject({ code: 'SSH_FENCE' });
      expect(sandboxExecs).toEqual([]);
    }
  });

  it('refuses request_unsandboxed before any approval card', async () => {
    const { gateway, requests } = await harness({ fenced: true });
    await expect(
      gateway.requestUnsandboxed(identity, 'scp ./a host:/b', 'copy'),
    ).rejects.toMatchObject({ code: 'SSH_FENCE' });
    expect(requests).toEqual([]);
  });

  it('does not fence the same command when the plugin is not in the effective set', async () => {
    const { gateway, sandboxExecs, audits } = await harness({ fenced: false });
    const result = await gateway.exec(identity, {
      command: 'ssh deploy@example.com',
      network: { mode: 'none', allowDomains: [] },
    });
    expect(result.exitCode).toBe(0);
    expect(sandboxExecs).toEqual(['ssh deploy@example.com']);
    expect(audits.some((entry) => entry.action === 'ssh_fence_denied')).toBe(false);
  });

  it('fences git_remote SSH transports before any card and passes the block to git transport', async () => {
    const { gateway, audits, requests, gitRemoteCalls } = await harness({
      fenced: true,
      bypass: true,
    });
    for (const args of [
      ['git@host:repo.git'],
      ['ssh://host/repo.git'],
      ['-c', 'core.sshCommand=ssh', 'https://host/repo.git'],
      ['ext::sh -c ssh'],
    ]) {
      await expect(
        gateway.gitRemote(identity, { operation: 'clone', args, reason: 'clone' }),
      ).rejects.toMatchObject({ code: 'SSH_FENCE' });
    }
    expect(requests).toEqual([]);
    expect(gitRemoteCalls).toEqual([]);
    const denied = audits.filter((entry) => entry.action === 'ssh_fence_denied');
    expect(denied).toHaveLength(4);
    expect(denied[0]?.detail['program']).toBe('git_remote');

    const result = await gateway.gitRemote(identity, {
      operation: 'push',
      args: ['https://example.com/repo.git', 'main'],
      reason: 'push over https',
    });
    expect(result.exitCode).toBe(0);
    expect(gitRemoteCalls).toEqual([
      {
        operation: 'push',
        args: ['https://example.com/repo.git', 'main'],
        sshFenceActive: true,
      },
    ]);
  });

  it('allows github.com SSH transports for git_remote (push / pull / fetch / clone) and keeps others fenced', async () => {
    for (const { operation, args } of [
      { operation: 'push', args: ['git@github.com:jooler/kepcup.git', 'main'] },
      { operation: 'pull', args: ['ssh://git@github.com/jooler/kepcup.git', 'main'] },
      { operation: 'fetch', args: ['ssh://git@github.com:22/jooler/kepcup.git'] },
      { operation: 'clone', args: ['git@github.com:jooler/kepcup.git'] },
    ] as const) {
      const { gateway, gitRemoteCalls, requests, audits } = await harness({ fenced: true });
      const result = await gateway.gitRemote(identity, {
        operation,
        args: [...args],
        reason: 'release',
      });
      expect(result.exitCode).toBe(0);
      expect(gitRemoteCalls).toHaveLength(1);
      // github SSH must keep SSH enabled (no block-ssh transport flag).
      expect(gitRemoteCalls[0]!.sshFenceActive).toBeUndefined();
      expect(requests).toHaveLength(1);
      expect(audits.some((entry) => entry.action === 'ssh_fence_denied')).toBe(false);
    }
    for (const { operation, args } of [
      { operation: 'push', args: ['git@gitlab.com:jooler/kepcup.git', 'main'] },
      { operation: 'push', args: ['ssh://git@example.com/jooler/kepcup.git', 'main'] },
      { operation: 'clone', args: ['git@github.com.evil.example:jooler/kepcup.git'] },
      {
        operation: 'push',
        args: ['-c', 'core.sshCommand=ssh', 'git@github.com:jooler/kepcup.git', 'main'],
      },
      {
        operation: 'push',
        args: ['--receive-pack=ssh', 'git@github.com:jooler/kepcup.git', 'main'],
      },
    ] as const) {
      const { gateway, gitRemoteCalls } = await harness({ fenced: true, bypass: true });
      await expect(
        gateway.gitRemote(identity, { operation, args: [...args], reason: 'release' }),
      ).rejects.toMatchObject({ code: 'SSH_FENCE' });
      expect(gitRemoteCalls).toEqual([]);
    }
    // The bash command fence shares the policy: an explicit github SSH push is allowed and
    // reaches the sandbox backend, while a non-GitHub SSH remote is still denied.
    const { gateway: bashGateway, sandboxExecs } = await harness({ fenced: true });
    const ok = await bashGateway.exec(identity, {
      command: 'git push git@github.com:jooler/kepcup.git main',
      network: { mode: 'none', allowDomains: [] },
    });
    expect(ok.exitCode).toBe(0);
    expect(sandboxExecs).toEqual(['git push git@github.com:jooler/kepcup.git main']);
    await expect(
      bashGateway.exec(identity, {
        command: 'git push git@gitlab.com:jooler/kepcup.git main',
        network: { mode: 'none', allowDomains: [] },
      }),
    ).rejects.toMatchObject({ code: 'SSH_FENCE' });
  });

  it('resolves a configured origin for git_remote and bash (github SSH allowed, others fenced)', async () => {
    const writeRepo = async (config: string): Promise<string> => {
      const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ssh-fence-repo-')));
      tempDirs.push(dir);
      await mkdir(path.join(dir, '.git'), { recursive: true });
      await writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      await writeFile(path.join(dir, '.git', 'config'), config);
      return dir;
    };
    const repoConfig = (url: string) => `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;

    // git_remote: `push origin main` on a repo whose origin is github SSH → SSH kept enabled.
    const githubRepo = await writeRepo(repoConfig('git@github.com:jooler/kepcup.git'));
    {
      const { gateway, gitRemoteCalls, audits } = await harness({
        fenced: true,
        boundWorkdir: githubRepo,
      });
      const result = await gateway.gitRemote(identity, {
        operation: 'push',
        args: ['origin', 'main'],
        reason: 'release',
      });
      expect(result.exitCode).toBe(0);
      expect(gitRemoteCalls).toHaveLength(1);
      expect(gitRemoteCalls[0]!.sshFenceActive).toBeUndefined();
      expect(audits.some((entry) => entry.action === 'ssh_fence_denied')).toBe(false);
    }
    // git_remote: https origin → allowed, but SSH stays disabled for the child process.
    const httpsRepo = await writeRepo(repoConfig('https://github.com/jooler/kepcup.git'));
    {
      const { gateway, gitRemoteCalls } = await harness({ fenced: true, boundWorkdir: httpsRepo });
      await gateway.gitRemote(identity, { operation: 'push', args: ['origin', 'main'], reason: 'r' });
      expect(gitRemoteCalls[0]!.sshFenceActive).toBe(true);
    }
    // git_remote: non-GitHub SSH origin → SSH_FENCE before any card.
    const gitlabRepo = await writeRepo(repoConfig('git@gitlab.com:jooler/kepcup.git'));
    {
      const { gateway, gitRemoteCalls } = await harness({ fenced: true, boundWorkdir: gitlabRepo });
      await expect(
        gateway.gitRemote(identity, { operation: 'push', args: ['origin', 'main'], reason: 'r' }),
      ).rejects.toMatchObject({ code: 'SSH_FENCE' });
      expect(gitRemoteCalls).toEqual([]);
    }
    // git_remote: no bound workdir → origin cannot be resolved → fail closed.
    {
      const { gateway, gitRemoteCalls } = await harness({ fenced: true });
      await expect(
        gateway.gitRemote(identity, { operation: 'fetch', args: ['origin'], reason: 'r' }),
      ).rejects.toMatchObject({ code: 'SSH_FENCE' });
      expect(gitRemoteCalls).toEqual([]);
    }

    // bash / script: the command cwd is the workspace; its repo config resolves origin.
    {
      const { gateway, sandboxExecs } = await harness({ fenced: true });
      const ws = gateway.workspacePath(identity)!;
      await mkdir(path.join(ws, '.git'), { recursive: true });
      await writeFile(path.join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      await writeFile(path.join(ws, '.git', 'config'), repoConfig('git@github.com:jooler/kepcup.git'));
      const result = await gateway.exec(identity, {
        command: 'git push origin main',
        network: { mode: 'none', allowDomains: [] },
      });
      expect(result.exitCode).toBe(0);
      expect(sandboxExecs).toContain('git push origin main');
    }
    {
      const { gateway, sandboxExecs } = await harness({ fenced: true });
      const ws = gateway.workspacePath(identity)!;
      await mkdir(path.join(ws, '.git'), { recursive: true });
      await writeFile(path.join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      await writeFile(path.join(ws, '.git', 'config'), repoConfig('git@gitlab.com:jooler/kepcup.git'));
      await expect(
        gateway.exec(identity, {
          command: 'git fetch origin',
          network: { mode: 'none', allowDomains: [] },
        }),
      ).rejects.toMatchObject({ code: 'SSH_FENCE' });
      expect(sandboxExecs).toEqual([]);
    }
  });

  it('gitSshTransportVerdict allows github.com only with allowGithub', () => {
    expect(gitSshTransportVerdict(['git@github.com:a/b.git'])).toMatchObject({ blocked: true });
    expect(gitSshTransportVerdict(['git@github.com:a/b.git'], { allowGithub: true })).toEqual({
      blocked: false,
      githubSsh: true,
    });
    expect(gitSshTransportVerdict(['ssh://git@github.com/a/b.git'], { allowGithub: true })).toEqual(
      { blocked: false, githubSsh: true },
    );
    for (const args of [
      ['git@gitlab.com:a/b.git'],
      ['ssh://git@github.com.evil.example/a/b.git'],
      ['git@github.com.evil.example:a/b.git'],
      ['ext::sh -c ssh'],
      ['-c', 'core.sshCommand=ssh', 'git@github.com:a/b.git'],
    ]) {
      expect(gitSshTransportVerdict(args, { allowGithub: true }), args.join(' ')).toMatchObject({
        blocked: true,
      });
    }
  });

  it('runGitRemote with blockSshTransport rejects a configured SSH remote before any SSH spawn', async () => {
    if (spawnSync('git', ['--version'], { stdio: 'ignore' }).error !== undefined) return;
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ssh-git-fence-'));
    tempDirs.push(dir);
    spawnSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    spawnSync('git', ['remote', 'add', 'origin', 'ssh://127.0.0.1:1/repo'], {
      cwd: dir,
      stdio: 'ignore',
    });
    const result = await runGitRemote({
      cwd: dir,
      operation: 'fetch',
      args: ['origin'],
      blockSshTransport: true,
      timeoutMs: 5_000,
    });
    expect(result.exitCode).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("transport 'ssh' not allowed");
  });

  it('audits the redacted, truncated command', async () => {
    const { gateway, audits } = await harness({ fenced: true });
    await expect(
      gateway.exec(identity, {
        command: `ssh TOKEN_VALUE ${'x'.repeat(4_000)}`,
        network: { mode: 'none', allowDomains: [] },
      }),
    ).rejects.toMatchObject({ code: 'SSH_FENCE' });
    const denied = audits.find((entry) => entry.action === 'ssh_fence_denied');
    const command = String(denied?.detail['command'] ?? '');
    expect(command).not.toContain('TOKEN_VALUE');
    expect(command).toContain('[redacted]');
    expect(command.length).toBeLessThan(2_100);
  });
});

describe('gateway ~/.ssh path fence', () => {
  it('returns a non-grantable SSH_FENCE denial for read and write', async () => {
    const { gateway, home, audits, requests } = await harness({ fenced: true });
    const idRsa = path.join(home, '.ssh', 'id_rsa');
    for (const mode of ['read', 'write'] as const) {
      const decision = await gateway.checkPath(identity, idRsa, mode);
      expect(decision.kind).toBe('forbidden');
      if (decision.kind === 'forbidden') expect(decision.sshFence).toBe(true);
      await expect(gateway.ensurePathAccess(identity, idRsa, mode, 'test')).rejects.toMatchObject({
        code: 'SSH_FENCE',
      });
    }
    // Never an access card, never a grant.
    expect(requests).toEqual([]);
    const denied = audits.filter((entry) => entry.action === 'ssh_fence_denied');
    // checkPath + ensurePathAccess each audit once per mode (read / write).
    expect(denied).toHaveLength(4);
    for (const entry of denied) {
      expect(entry.detail['program']).toBe('path');
      expect(entry.detail['reason']).toBe('~/.ssh');
    }
  });

  it('allows ~/.ssh when the plugin is not in the effective set', async () => {
    const { gateway, home } = await harness({ fenced: false });
    const idRsa = path.join(home, '.ssh', 'id_rsa');
    const decision = await gateway.checkPath(identity, idRsa, 'read');
    expect(decision.kind).toBe('allowed');
    expect(decision.kind === 'forbidden' ? decision.sshFence : undefined).toBeUndefined();
  });

  it('refuses a nested config path', async () => {
    const { gateway, home } = await harness({ fenced: true });
    const decision = await gateway.checkPath(identity, path.join(home, '.ssh', 'config'), 'read');
    expect(decision.kind).toBe('forbidden');
    if (decision.kind === 'forbidden') {
      expect(decision.sshFence).toBe(true);
      expect(new AppError('SSH_FENCE', decision.reason).code).toBe('SSH_FENCE');
    }
  });
});

const PRIVATE_NEEDLE = 'SSH_FENCE_PRIVATE_NEEDLE';
const SAFE_NEEDLE = 'SAFE_PROJECT_NEEDLE';

const toolCtx: ToolContext = {
  identity,
  signal: new AbortController().signal,
  terminate: () => {},
  progress: () => {},
};

async function toolHarness(fenced = true): Promise<{
  home: string;
  grep: ReturnType<typeof toolOf>;
  find: ReturnType<typeof toolOf>;
}> {
  const h = await harness({ fenced });
  await mkdir(path.join(h.home, 'projects'), { recursive: true });
  await writeFile(path.join(h.home, '.ssh', 'id_rsa'), `${PRIVATE_NEEDLE}\n`);
  await writeFile(path.join(h.home, 'projects', 'ok.txt'), `${SAFE_NEEDLE}\n`);
  const tools = buildCodingTools(identity, {
    gateway: h.gateway,
    workspacePath: path.join(h.home, 'workspace'),
    workdirPath: null,
    network: {} as never,
    secrets: { redact: (text: string) => text } as never,
    fsState: {} as never,
  });
  return { home: h.home, grep: toolOf(tools, 'grep'), find: toolOf(tools, 'find') };
}

function toolOf(tools: ReturnType<typeof buildCodingTools>, name: string) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool ${name} is not built`);
  return tool;
}

/**
 * pi expands `~` itself (os.homedir) before calling the operations; point the
 * process HOME at the harness home so the tool-level `grep ~` / `find ~` cases
 * exercise the real path. Restored immediately (these tests run sequentially).
 */
async function withProcessHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

describe('grep / find root tree fence (tool level)', () => {
  it('grep on ~ / / is refused before ripgrep sees the keys', async () => {
    const { home, grep } = await toolHarness();
    await withProcessHome(home, async () => {
      for (const root of ['~', home, path.sep, path.join(home, '.ssh', 'id_rsa')]) {
        const result = await grep.execute({ pattern: PRIVATE_NEEDLE, path: root }, toolCtx);
        expect(result.ok, root).toBe(false);
        expect(result.errorCode, root).toBe('SSH_FENCE');
        expect(result.content).not.toContain(PRIVATE_NEEDLE);
      }
    });
  });

  it('find on ~ / / is refused before the walker sees the keys', async () => {
    const { home, find } = await toolHarness();
    await withProcessHome(home, async () => {
      for (const root of ['~', home, path.sep, path.join(home, '.ssh')]) {
        const result = await find.execute({ pattern: '**/*', path: root }, toolCtx);
        expect(result.ok, root).toBe(false);
        expect(result.errorCode, root).toBe('SSH_FENCE');
        expect(result.content).not.toContain(PRIVATE_NEEDLE);
      }
    });
  });

  it('find refuses an explicit .ssh glob even under an otherwise allowed root', async () => {
    const { home, find } = await toolHarness();
    for (const pattern of ['.ssh/**', '**/.ssh/*', '.ssh']) {
      const result = await find.execute({ pattern, path: path.join(home, 'projects') }, toolCtx);
      expect(result.ok, pattern).toBe(false);
      expect(result.errorCode, pattern).toBe('SSH_FENCE');
    }
  });

  it.skipIf(!rgAvailable)('grep still works on a narrow non-home root', async () => {
    const { home, grep } = await toolHarness();
    const result = await grep.execute(
      { pattern: SAFE_NEEDLE, path: path.join(home, 'projects') },
      toolCtx,
    );
    expect(result.ok).toBe(true);
    expect(result.content).toContain(SAFE_NEEDLE);
    expect(result.content).not.toContain(PRIVATE_NEEDLE);
  });

  it('does not fence an explicit .ssh glob for a bot without ssh-ops', async () => {
    const { home, find } = await toolHarness(false);
    const result = await find.execute(
      { pattern: '.ssh/**', path: path.join(home, 'projects') },
      toolCtx,
    );
    expect(result.errorCode).not.toBe('SSH_FENCE');
  });
});
