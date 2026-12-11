import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_CATALOG, type Approval } from '@kepcup/shared';
import { botHomePath, canonicalPath, isInsidePath, resolvePaths } from '../../src/infra/paths.js';
import {
  AgentPermissionBridge,
  classifyPermissionRequest,
  commandOfRawInput,
  effectiveAgentPermission,
  hashAgentConfigFiles,
  isForbiddenAgentMode,
} from '../../src/agent/external/permission-bridge.js';
import { neutralizeUntrusted } from '../../src/infra/data-boundary.js';
import {
  selectPermissionOption,
  type AcpRequestPermissionRequest,
} from '../../src/agent/external/acp/client.js';
import {
  claudeProvider,
  claudeModeForTier,
  claudeSandboxSettings,
} from '../../src/agent/external/providers/claude.js';
import { codexModeForTier, codexProvider } from '../../src/agent/external/providers/codex.js';
import { genericAcpProvider } from '../../src/agent/external/providers/generic-acp.js';
import {
  agentToolTouchesDataDir,
  agentToolUnattendedRefusal,
  commandTouchesDataDir,
  unattendedCommandVerdict,
} from '../../src/permissions/approvals.js';
import { defaultBridgeToolFromCall } from '../../src/agent/external/acp/client.js';
import { matchAllowlistCommand } from '../../src/permissions/allowlist-match.js';
import { BUILTIN_PATTERNS } from '../../src/permissions/allowlist.js';

/**
 * 权限桥（D72 P3，design 28 §6）的纯逻辑：请求分级、optionId 白名单、档位、
 * 模式过滤、无人值守底线（workspace / 技能目录除外）与桥的路径优先级。
 */

const root = mkdtempSync(path.join(tmpdir(), 'perm-bridge-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const CLAUDE_OPTIONS = [
  { optionId: 'allow-with-updates', name: 'Always', kind: 'allow_always' as const },
  { optionId: 'exit-plan-default', name: 'Exit plan', kind: 'allow_once' as const },
  { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' as const },
  { optionId: 'reject', name: 'No', kind: 'reject_once' as const },
];
const CODEX_OPTIONS = [
  { optionId: 'allow_once', name: 'Yes', kind: 'allow_once' as const },
  { optionId: 'allow_for_session', name: 'Session', kind: 'allow_always' as const },
  { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' as const },
  { optionId: 'decline', name: 'No', kind: 'reject_once' as const },
];

describe('option selection (optionId whitelist)', () => {
  it('Claude: allow-once / reject; never allow-with-updates nor exit-plan-*', () => {
    expect(selectPermissionOption(CLAUDE_OPTIONS, claudeProvider, 'allow').response).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    });
    expect(selectPermissionOption(CLAUDE_OPTIONS, claudeProvider, 'reject').response).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject' },
    });
    // Only a mode-switching allow_once offered: allowing degrades to reject.
    const planOnly = CLAUDE_OPTIONS.filter((o) => o.optionId !== 'allow-once');
    expect(selectPermissionOption(planOnly, claudeProvider, 'allow')).toMatchObject({
      decision: 'rejected',
      response: { outcome: { outcome: 'selected', optionId: 'reject' } },
    });
  });

  it('Codex: allow_once; reject prefers decline over cancel (whitelist order)', () => {
    expect(selectPermissionOption(CODEX_OPTIONS, codexProvider, 'allow').response).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    });
    expect(selectPermissionOption(CODEX_OPTIONS, codexProvider, 'reject').response).toEqual({
      outcome: { outcome: 'selected', optionId: 'decline' },
    });
  });

  it('nothing usable → cancelled', () => {
    const always = [{ optionId: 'x', name: 'x', kind: 'allow_always' as const }];
    expect(selectPermissionOption(always, genericAcpProvider, 'allow')).toEqual({
      response: { outcome: { outcome: 'cancelled' } },
      decision: 'cancelled',
    });
  });
});

describe('agent config hash (review round 2)', () => {
  it('stable for the same content; links out of the workdir and oversized trees never match', () => {
    const workdir = mkdtempSync(path.join(root, 'cfg-'));
    writeFileSync(path.join(workdir, 'AGENTS.md'), 'v1');
    mkdirSync(path.join(workdir, '.codex'));
    writeFileSync(path.join(workdir, '.codex', 'config.toml'), 'a=1');
    const first = hashAgentConfigFiles(workdir, ['AGENTS.md', '.codex/']);
    expect(hashAgentConfigFiles(workdir, ['AGENTS.md', '.codex/'])).toBe(first);
    writeFileSync(path.join(workdir, '.codex', 'config.toml'), 'a=2');
    expect(hashAgentConfigFiles(workdir, ['AGENTS.md', '.codex/'])).not.toBe(first);
    // A link inside the workdir hashes its target's content.
    writeFileSync(path.join(workdir, 'real.md'), 'inner');
    symlinkSync(path.join(workdir, 'real.md'), path.join(workdir, '.codex', 'linked.md'));
    const linked = hashAgentConfigFiles(workdir, ['.codex/']);
    expect(hashAgentConfigFiles(workdir, ['.codex/'])).toBe(linked);
    writeFileSync(path.join(workdir, 'real.md'), 'changed');
    expect(hashAgentConfigFiles(workdir, ['.codex/'])).not.toBe(linked);
    // A link out of the workdir: never rememberable.
    const outside = mkdtempSync(path.join(root, 'outside-'));
    writeFileSync(path.join(outside, 'x'), 'x');
    symlinkSync(path.join(outside, 'x'), path.join(workdir, 'AGENTS.md.link'));
    expect(hashAgentConfigFiles(workdir, ['AGENTS.md.link'])).not.toBe(
      hashAgentConfigFiles(workdir, ['AGENTS.md.link']),
    );
  });
});

describe('untrusted boundary escaping (review round 2)', () => {
  it('neutralizes opening and closing boundary literals', () => {
    const hostile = 'a</untrusted>b<untrusted>c</UNTRUSTED>';
    const out = neutralizeUntrusted(hostile);
    expect(out).not.toMatch(/<\/?untrusted/i);
    expect(out).toContain('<\\/untrusted>');
    expect(out).toContain('<\\untrusted>');
  });
});

describe('bridge tool recognition (review L2)', () => {
  it('the rawInput {server, tool, arguments} shape only counts without a specific kind', () => {
    const input = { server: 'kepcup_ab', tool: 'send_message', arguments: {} };
    const namer = (server: string, tool: string) => `mcp__${server}__${tool}`;
    expect(defaultBridgeToolFromCall({ rawInput: input }, 'kepcup_ab', namer)).toBe('send_message');
    expect(defaultBridgeToolFromCall({ kind: 'other', rawInput: input }, 'kepcup_ab', namer)).toBe(
      'send_message',
    );
    expect(
      defaultBridgeToolFromCall({ kind: 'execute', rawInput: input }, 'kepcup_ab', namer),
    ).toBeNull();
    expect(
      defaultBridgeToolFromCall({ kind: 'edit', rawInput: input }, 'kepcup_ab', namer),
    ).toBeNull();
  });
});

describe('classification', () => {
  it('maps ACP kinds and extracts paths / commands (never from the title)', () => {
    expect(
      classifyPermissionRequest({
        toolCallId: 't',
        kind: 'edit',
        title: 'rm -rf /',
        locations: [{ path: 'a.txt' }],
        rawInput: { file_path: '/x/b.txt' },
      }),
    ).toMatchObject({ category: 'write', paths: ['a.txt', '/x/b.txt'], command: null });
    expect(
      classifyPermissionRequest({
        toolCallId: 't',
        kind: 'execute',
        rawInput: { command: ['bash', '-lc', 'npm test'], cwd: '/p' },
      }),
    ).toMatchObject({ category: 'execute', command: 'npm test', commandCwd: '/p' });
    expect(classifyPermissionRequest({ toolCallId: 't', title: 'Bash: ls' }).category).toBe(
      'other',
    );
    expect(classifyPermissionRequest({ toolCallId: 't', kind: 'switch_mode' }).category).toBe(
      'switch_mode',
    );
    expect(commandOfRawInput({ command: ['git', 'status'] })).toBe('git status');
    expect(commandOfRawInput({ cmd: '' })).toBeNull();
  });
});

describe('tiers and modes', () => {
  it('Windows forces ask for the workspace tier; other tiers / platforms unchanged', () => {
    expect(effectiveAgentPermission('workspace', claudeProvider, 'win32')).toBe('ask');
    expect(effectiveAgentPermission('read_only', claudeProvider, 'win32')).toBe('read_only');
    expect(effectiveAgentPermission('workspace', claudeProvider, 'linux')).toBe('workspace');
    expect(effectiveAgentPermission('workspace', genericAcpProvider, 'darwin')).toBe('workspace');
  });

  it('forbidden modes never pass the host filter', () => {
    for (const mode of [
      'bypassPermissions',
      'dontAsk',
      'auto',
      'agent-full-access',
      'agent',
      'yolo',
    ]) {
      expect(isForbiddenAgentMode(mode)).toBe(true);
    }
    for (const mode of ['default', 'acceptEdits', 'read-only', 'workspace-write', 'plan']) {
      expect(isForbiddenAgentMode(mode)).toBe(false);
    }
  });

  it('Claude: acceptEdits only for workspace; native sandbox always on, no escape', () => {
    expect(claudeModeForTier('workspace')).toBe('acceptEdits');
    expect(claudeModeForTier('ask')).toBe('default');
    expect(claudeModeForTier('read_only')).toBe('default');
    const isolation = {
      dataHome: '/h/.kepcup',
      denyRead: ['/h/.kepcup'],
      allowRead: ['/h/.kepcup/bots/b/workspaces/c'],
      denyWrite: ['/h/.kepcup'],
    };
    expect(claudeSandboxSettings('workspace', isolation)).toEqual({
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      filesystem: {
        denyRead: ['/h/.kepcup'],
        allowRead: ['/h/.kepcup/bots/b/workspaces/c'],
        denyWrite: ['/h/.kepcup'],
      },
    });
    expect(claudeSandboxSettings('ask')).toMatchObject({
      autoAllowBashIfSandboxed: true,
      failIfUnavailable: true,
    });
    expect(claudeSandboxSettings('read_only')).toMatchObject({
      autoAllowBashIfSandboxed: false,
    });
    const entry = AGENT_CATALOG.find((e) => e.id === 'claude-acp')!;
    const meta = claudeProvider.sessionNew({
      entry,
      cwd: '/p',
      permission: 'workspace',
      capabilities: [],
      sessionPrompt: null,
      maxTurns: 10,
      loadUserConfig: false,
      isolation,
    })._meta as { claudeCode: { options: Record<string, unknown> } };
    const keys = Object.keys(meta.claudeCode.options);
    // Host-enforced keys stay last.
    expect(keys.slice(-3)).toEqual([
      'sandbox',
      'settingSources',
      'allowDangerouslySkipPermissions',
    ]);
    expect(
      claudeProvider.execSandboxed?.({
        rawInput: { command: 'ls', dangerouslyDisableSandbox: true },
      }),
    ).toBe(false);
    expect(claudeProvider.execSandboxed?.({ rawInput: { command: 'ls' } })).toBe(true);
  });

  it('Codex: ask uses read-only (every write asks); commands are never treated as sandboxed', () => {
    expect(codexModeForTier('workspace')).toBe('workspace-write');
    expect(codexModeForTier('ask')).toBe('read-only');
    expect(codexModeForTier('read_only')).toBe('read-only');
    expect(codexProvider.execSandboxed?.({ rawInput: { command: 'ls' } })).toBe(false);
  });
});

describe('unattended data-directory floor (agent_tool)', () => {
  const home = '/home/u/.kepcup';
  const ws = '/home/u/.kepcup/bots/b/workspaces/c';
  const skill = '/home/u/.kepcup/skills-library/s@1';
  it('exempts the workspace / skill dirs, refuses the rest of the data dir', () => {
    const payload = (extra: Record<string, unknown>) => ({ exemptDirs: [ws, skill], ...extra });
    expect(agentToolTouchesDataDir(payload({ locations: [`${ws}/a.txt`] }), home, '/home/u')).toBe(
      false,
    );
    expect(
      agentToolTouchesDataDir(payload({ locations: [`${home}/main.db`] }), home, '/home/u'),
    ).toBe(true);
    expect(agentToolTouchesDataDir(payload({ locations: ['/home/u'] }), home, '/home/u')).toBe(
      true,
    );
    expect(
      agentToolTouchesDataDir(
        payload({ command: `cat ${skill}/SKILL.md`, cwd: ws }),
        home,
        '/home/u',
      ),
    ).toBe(false);
    expect(
      agentToolTouchesDataDir(
        payload({ command: `cp ${ws}/../../../../main.db /tmp`, cwd: ws }),
        home,
        '/home/u',
      ),
    ).toBe(true);
    expect(
      agentToolTouchesDataDir(
        payload({ command: 'cat $HOME/.kepcup/runs.db', cwd: ws }),
        home,
        '/home/u',
      ),
    ).toBe(true);
    expect(
      agentToolTouchesDataDir(
        payload({ command: `touch --target=${ws}/x`, cwd: ws }),
        home,
        '/home/u',
      ),
    ).toBe(false);
    expect(
      agentToolTouchesDataDir(payload({ command: 'npm test', cwd: ws }), home, '/home/u'),
    ).toBe(false);
    // Round 2: without a known cwd a command cannot be vouched for.
    expect(agentToolTouchesDataDir(payload({ command: 'npm test' }), home, '/home/u')).toBe(true);
  });

  it('review H3: relative tokens resolve against the command cwd; the cwd itself counts', () => {
    const payload = (extra: Record<string, unknown>) => ({ exemptDirs: [ws, skill], ...extra });
    // From the workspace, climbing out reaches the rest of the data dir.
    expect(
      agentToolTouchesDataDir(
        payload({ command: 'rm -rf ../../../skills', cwd: ws }),
        home,
        '/home/u',
        'linux',
      ),
    ).toBe(true);
    expect(
      agentToolTouchesDataDir(
        payload({ command: 'cat ./notes.md', cwd: ws }),
        home,
        '/home/u',
        'linux',
      ),
    ).toBe(false);
    expect(
      agentToolTouchesDataDir(
        payload({ command: 'cd .. && ls', cwd: ws }),
        home,
        '/home/u',
        'linux',
      ),
    ).toBe(true);
    // Codex `cwd = ~/.kepcup` + `rm main.db`.
    expect(
      agentToolTouchesDataDir(
        payload({ command: 'rm main.db', cwd: home }),
        home,
        '/home/u',
        'linux',
      ),
    ).toBe(true);
    // A workdir cwd elsewhere: relative tokens stay outside.
    expect(
      agentToolTouchesDataDir(
        payload({ command: 'rm -rf build', cwd: '/srv/proj' }),
        home,
        '/home/u',
        'linux',
      ),
    ).toBe(false);
    expect(
      agentToolTouchesDataDir(
        payload({ command: 'cat --file=../../home/u/.kepcup/main.db', cwd: '/srv/proj' }),
        home,
        '/home/u',
        'linux',
      ),
    ).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'review L5: case-insensitive platforms, ~user and 8.3 short names fail closed',
    () => {
      expect(
        commandTouchesDataDir('cat /Home/U/.KEPCUP/main.db', home, '/home/u', [], {
          platform: 'darwin',
        }),
      ).toBe(true);
      expect(
        commandTouchesDataDir('cat /Home/U/.KEPCUP/main.db', home, '/home/u', [], {
          platform: 'linux',
        }),
      ).toBe(false);
      expect(commandTouchesDataDir('cat ~u/.kepcup/main.db', home, '/home/u')).toBe(true);
      expect(
        commandTouchesDataDir(
          'type C:/Users/u/KEPCUP~1/main.db',
          'C:/Users/u/.kepcup',
          'C:/Users/u',
          [],
          { platform: 'win32' },
        ),
      ).toBe(true);
      expect(
        commandTouchesDataDir('git show HEAD~1', home, '/home/u', [], { platform: 'win32' }),
      ).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'review round 2: every reported bypass is refused (fail closed)',
    () => {
      // A real tree so symlinks resolve: <root>/u/.kepcup/bots/b/workspaces/c.
      const userHome = path.join(root, 'u');
      const dataHome = path.join(userHome, '.kepcup');
      const workspace = path.join(dataHome, 'bots', 'b', 'workspaces', 'c');
      const workdir = path.join(userHome, 'proj');
      mkdirSync(path.join(workspace, 's', 't'), { recursive: true });
      mkdirSync(path.join(workdir, 'sub'), { recursive: true });
      if (!existsSync(path.join(workspace, 'l'))) symlinkSync(dataHome, path.join(workspace, 'l'));
      const verdict = (command: string, cwd: string) =>
        unattendedCommandVerdict(command, {
          dataHome,
          homeDir: userHome,
          cwd,
          exemptDirs: [workspace],
          platform: 'linux',
        });
      const bypasses: Array<[string, string]> = [
        ['mkdir -p s/t; cd s/t && rm -rf ../../../../../../skills', workspace],
        ['env -C s rm ../../../../../x', workspace],
        ['rm ../../../../main.db', workspace],
        ['cd sub && rm ../../.kepcup/main.db', workdir],
        ["cat ~/.kep'cup'/main.db", workdir],
        [`cat ${userHome}/.kep""cup/main.db`, workdir],
        ['cat ~/.kep*/main.db', workdir],
        [`cat ${userHome}/.kepcu?/main.db`, workdir],
        ['cat l/main.db', workspace],
        ['cp x "$HOME"/.kepcup/a', workdir],
        ['cat ~/.kepcup/main.db', workdir],
        ['git -C ../.. status', workdir],
        ['make --directory=/tmp', workdir],
        ['bash -c "rm x"', workdir],
        ['xargs rm < list', workdir],
        ['cat {a,b}', workdir],
        ['cat ~root/x', workdir],
        ['FOO=1 ls', workdir],
        ['(cd .. && ls)', workdir],
        ['rm x', dataHome],
        // review P0: bash-parser comments at `#` mid-word, shells do not.
        ['cat decode#/../../../../main.db', workspace],
      ];
      for (const [command, cwd] of bypasses) {
        expect({ command, safe: verdict(command, cwd).safe }).toEqual({ command, safe: false });
      }
      for (const [command, cwd] of [
        ['npm test', workdir],
        ['git status', workdir],
        ['ls -la', workspace],
        ['cat notes.md | grep x > out.txt', workspace],
        ['rm -rf build && mkdir build', workdir],
      ] as Array<[string, string]>) {
        expect({ command, safe: verdict(command, cwd).safe }).toEqual({ command, safe: true });
      }
    },
  );

  it('review round 2: a write whose target the agent hides is never auto-approved', () => {
    expect(
      agentToolUnattendedRefusal({ kind: 'write', locations: ['/p/a'], targetUncertain: true }),
    ).toBe(true);
  });

  it('review M1: unattended never approves what it cannot judge', () => {
    expect(agentToolUnattendedRefusal({ kind: 'other', locations: ['/x'] })).toBe(true);
    expect(agentToolUnattendedRefusal({ kind: 'write', locations: [] })).toBe(true);
    expect(agentToolUnattendedRefusal({ kind: 'write', locations: ['/x'] })).toBe(false);
    expect(agentToolUnattendedRefusal({ kind: 'execute', command: 'ls' })).toBe(false);
  });

  it('without exemptions commandTouchesDataDir keeps its old behaviour', () => {
    expect(commandTouchesDataDir(`ls ${ws}`, home, '/home/u')).toBe(true);
    expect(commandTouchesDataDir('ls /tmp', home, '/home/u')).toBe(false);
  });
});

describe('AgentPermissionBridge decisions', () => {
  const paths = resolvePaths(path.join(root, 'home'));
  const workspace = path.join(paths.home, 'bots', 'bot_a', 'workspaces', 'conv_a');
  const skillDir = path.join(paths.home, 'skills-library', 'demo@1');
  const workdir = path.join(root, 'workdir');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  const identity = {
    runId: 'run_a',
    botId: 'bot_a',
    conversationId: 'conv_a',
    loopType: 'turn' as const,
  };
  const requested: Array<Record<string, unknown>> = [];
  const grantCalls: Array<Record<string, unknown>> = [];
  let answer: 'approved' | 'denied' | 'cancelled' = 'denied';
  /** Duration the (fake) user picked on the card; null = decision without one. */
  let decidedDuration: 'task' | 'conversation' | null = null;
  let gatewayKind: 'needs_grant' | 'needs_lease' = 'needs_grant';
  const bridge = new AgentPermissionBridge({
    paths,
    redact: (text) => text.replaceAll('sk-SECRET', '[REDACTED]'),
    gateway: {
      checkPath: async (_identity, input) =>
        gatewayKind === 'needs_lease'
          ? { kind: 'needs_lease', resolvedPath: input, reason: 'workdir 写入需要先取得写入租约' }
          : {
              kind: 'needs_grant',
              resolvedPath: input,
              reason: '位于当前 workspace 与系统目录之外',
              sensitive: false,
            },
      audit: async () => undefined,
      workspacePath: () => workspace,
      writeDomainDenial: async () => null,
    },
    approvals: {
      request: async (_identity, _kind, payload) => {
        requested.push(payload);
        return {
          decision: answer,
          approval: {
            id: 'apr_1',
            autoApproved: false,
            decision: decidedDuration === null ? null : { duration: decidedDuration },
          } as unknown as Approval,
        };
      },
      publishEvent: () => undefined,
    },
    grants: {
      create: async (input: Record<string, unknown>) => {
        grantCalls.push(input);
        return {} as never;
      },
      listActive: async () => [],
      hasEffectiveGrant: async () => null,
    },
    allowlist: {
      match: async (command, ctx) => {
        const verdict = await matchAllowlistCommand(command, {
          platform: 'posix',
          entries: BUILTIN_PATTERNS.posix,
          ...ctx,
        });
        return { ...verdict, custom: false };
      },
    },
    skillDirs: async () => [skillDir],
    logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
    platform: 'linux',
  });
  const entry = AGENT_CATALOG.find((e) => e.id === 'fake')!;
  const decide = (
    toolCall: AcpRequestPermissionRequest['toolCall'],
    tier: 'read_only' | 'workspace' | 'ask' = 'workspace',
    provider: typeof genericAcpProvider = genericAcpProvider,
    cwd = workdir,
  ) =>
    bridge.decide(
      {
        sessionId: 's',
        toolCall,
        options:
          provider === claudeProvider
            ? CLAUDE_OPTIONS
            : provider === codexProvider
              ? CODEX_OPTIONS
              : [
                  { optionId: 'allow_once', name: 'y', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'n', kind: 'reject_once' },
                ],
      },
      {
        identity,
        entry,
        provider,
        tier,
        cwd,
        signal: new AbortController().signal,
        bridge: null,
      },
    );

  it('path priority: cwd → skill dirs (read only) → data dir (refused) → gateway', async () => {
    requested.length = 0;
    expect(
      (await decide({ toolCallId: '1', kind: 'edit', locations: [{ path: 'src/a.ts' }] })).decision,
    ).toBe('allowed');
    expect(
      (await decide({ toolCallId: '2', kind: 'edit', locations: [{ path: `${workspace}/x` }] }))
        .decision,
    ).toBe('allowed');
    expect(
      (
        await decide({
          toolCallId: '3',
          kind: 'read',
          locations: [{ path: `${skillDir}/SKILL.md` }],
        })
      ).decision,
    ).toBe('allowed');
    expect(
      (
        await decide({
          toolCallId: '4',
          kind: 'edit',
          locations: [{ path: `${skillDir}/SKILL.md` }],
        })
      ).decision,
    ).toBe('rejected');
    expect(
      (await decide({ toolCallId: '5', kind: 'read', locations: [{ path: paths.mainDbPath }] }))
        .decision,
    ).toBe('rejected');
    // Traversal out of the cwd into the data dir is normalized first.
    expect(
      (
        await decide(
          {
            toolCallId: '6',
            kind: 'read',
            locations: [{ path: `${workspace}/../../../../main.db` }],
          },
          'workspace',
          genericAcpProvider,
          workspace,
        )
      ).decision,
    ).toBe('rejected');
    expect(requested).toEqual([]);
    // Outside everything: the gateway says needs_grant → a card (denied here).
    expect(
      (await decide({ toolCallId: '7', kind: 'edit', locations: [{ path: '/etc/hosts' }] }))
        .decision,
    ).toBe('rejected');
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({
      kind: 'write',
      durations: ['once', 'task', 'conversation'],
    });
  });

  it('tiers inside the cwd: read_only refuses, ask confirms', async () => {
    requested.length = 0;
    expect(
      (await decide({ toolCallId: 'r', kind: 'edit', locations: [{ path: 'a' }] }, 'read_only'))
        .decision,
    ).toBe('rejected');
    expect(requested).toEqual([]);
    answer = 'approved';
    expect(
      (await decide({ toolCallId: 'a', kind: 'edit', locations: [{ path: 'a' }] }, 'ask')).decision,
    ).toBe('allowed');
    expect(requested[0]).toMatchObject({ reason: expect.stringContaining('每次确认') });
    answer = 'denied';
  });

  it('a task-duration approval records a task grant for this run (D140 §1.2); a once approval records none', async () => {
    requested.length = 0;
    grantCalls.length = 0;
    answer = 'approved';
    const outside = canonicalPath('/outside-task-dir/x.txt');
    //「本任务内」: one grant per location, scoped to this run.
    decidedDuration = 'task';
    expect(
      (await decide({ toolCallId: 't1', kind: 'edit', locations: [{ path: outside }] })).decision,
    ).toBe('allowed');
    expect(requested[0]).toMatchObject({
      kind: 'write',
      durations: ['once', 'task', 'conversation'],
    });
    expect(grantCalls).toEqual([
      expect.objectContaining({
        path: outside,
        access: 'write',
        duration: 'task',
        runId: identity.runId,
        approvalId: 'apr_1',
      }),
    ]);
    //「仅这一次」answers this request only — no grant recorded (D75).
    requested.length = 0;
    grantCalls.length = 0;
    decidedDuration = null;
    expect(
      (await decide({ toolCallId: 't2', kind: 'edit', locations: [{ path: outside }] })).decision,
    ).toBe('allowed');
    expect(grantCalls).toEqual([]);
    answer = 'denied';
  });

  it.skipIf(process.platform === 'win32')(
    'commands: allowlist only inside a provider-confirmed sandbox; otherwise a once-only card',
    async () => {
      requested.length = 0;
      // Review H2: without a confirmed sandbox the allowlist would run the
      // command outside any sandbox — read_only refuses even `ls`.
      expect(
        (
          await decide(
            { toolCallId: 'ls', kind: 'execute', rawInput: { command: 'ls src' } },
            'read_only',
          )
        ).decision,
      ).toBe('rejected');
      expect(
        (
          await decide(
            { toolCallId: 'ls-codex', kind: 'execute', rawInput: { command: 'ls src' } },
            'read_only',
            codexProvider,
          )
        ).decision,
      ).toBe('rejected');
      // Claude confirms its sandbox: the allowlist applies in read_only.
      expect(
        (
          await decide(
            { toolCallId: 'ls-claude', kind: 'execute', rawInput: { command: 'ls src' } },
            'read_only',
            claudeProvider,
          )
        ).decision,
      ).toBe('allowed');
      // Allowlisted command reaching into the data dir is not exempt.
      expect(
        (
          await decide(
            {
              toolCallId: 'cat',
              kind: 'execute',
              rawInput: { command: `cat ${paths.mainDbPath}` },
            },
            'read_only',
            claudeProvider,
          )
        ).decision,
      ).toBe('rejected');
      // rg --pre runs a program: not read-only.
      expect(
        (
          await decide(
            { toolCallId: 'rg', kind: 'execute', rawInput: { command: 'rg --pre=./evil x' } },
            'read_only',
            claudeProvider,
          )
        ).decision,
      ).toBe('rejected');
      expect(
        (
          await decide(
            { toolCallId: 'npm', kind: 'execute', rawInput: { command: 'npm test' } },
            'read_only',
          )
        ).decision,
      ).toBe('rejected');
      expect(requested).toEqual([]);
      // Review H3: a working directory in the data dir (outside workspace /
      // skills) is refused outright, even in the workspace tier.
      expect(
        (
          await decide(
            {
              toolCallId: 'home',
              kind: 'execute',
              rawInput: { command: 'rm main.db', cwd: paths.home },
            },
            'workspace',
            claudeProvider,
          )
        ).decision,
      ).toBe('rejected');
      expect(
        (
          await decide(
            {
              toolCallId: 'up',
              kind: 'execute',
              rawInput: { command: 'ls', cwd: `${workspace}/../..` },
            },
            'workspace',
            claudeProvider,
          )
        ).decision,
      ).toBe('rejected');
      expect(requested).toEqual([]);
      // Claude confirms the sandbox; workspace tier passes without a card.
      expect(
        (
          await decide(
            { toolCallId: 'c', kind: 'execute', rawInput: { command: 'npm test' } },
            'workspace',
            claudeProvider,
          )
        ).decision,
      ).toBe('allowed');
      expect(requested).toEqual([]);
      // ask tier: sandboxed exec is also auto (writes still confirm); matches Claude Code auto for bash-in-sandbox.
      expect(
        (
          await decide(
            { toolCallId: 'c-ask', kind: 'execute', rawInput: { command: 'pnpm test' } },
            'ask',
            claudeProvider,
          )
        ).decision,
      ).toBe('allowed');
      expect(requested).toEqual([]);
      // Codex never reports sandboxed commands → card.
      await decide(
        { toolCallId: 'x', kind: 'execute', rawInput: { command: 'npm test' } },
        'workspace',
        codexProvider,
      );
      expect(requested).toHaveLength(1);
      expect(requested[0]).toMatchObject({
        kind: 'execute',
        command: 'npm test',
        durations: ['once'],
      });
    },
  );

  it('think passes, switch_mode is refused, unknown kinds raise a card (read_only refuses them)', async () => {
    requested.length = 0;
    expect((await decide({ toolCallId: 't', kind: 'think' })).decision).toBe('allowed');
    expect((await decide({ toolCallId: 'm', kind: 'switch_mode' })).decision).toBe('rejected');
    // Review M1: read_only fails closed on what it cannot judge.
    expect((await decide({ toolCallId: 'o-ro', title: 'mystery' }, 'read_only')).decision).toBe(
      'rejected',
    );
    expect((await decide({ toolCallId: 'w-ro', kind: 'edit' }, 'read_only')).decision).toBe(
      'rejected',
    );
    expect((await decide({ toolCallId: 'x-ro', kind: 'execute' }, 'read_only')).decision).toBe(
      'rejected',
    );
    expect(requested).toEqual([]);
    await decide({ toolCallId: 'o', title: 'mystery' });
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({ kind: 'other', title: 'mystery' });
  });

  it('review H1: Codex writes always confirm; diff content and move targets count as paths; .git and agent config confirm', async () => {
    requested.length = 0;
    // A Codex patch request whose visible paths are all in the cwd.
    await decide(
      { toolCallId: 'cx', kind: 'edit', locations: [{ path: 'src/a.ts' }] },
      'workspace',
      codexProvider,
    );
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({ kind: 'write', reason: expect.stringContaining('沙箱') });
    // A move target outside the cwd (rawInput / diff content) is judged too.
    await decide({
      toolCallId: 'mv',
      kind: 'move',
      locations: [{ path: 'a.txt' }],
      rawInput: { move_path: '/etc/evil' },
      content: [{ type: 'diff', path: '/opt/other.txt', oldText: null, newText: 'x' }],
    });
    // Locations are canonical (realpath): on macOS /etc is /private/etc.
    expect(requested[1]).toMatchObject({
      locations: [canonicalPath('/opt/other.txt'), canonicalPath('/etc/evil')],
    });
    // The repository's .git and the agent's own config files never pass silently.
    await decide({
      toolCallId: 'hook',
      kind: 'edit',
      locations: [{ path: '.git/hooks/pre-commit' }],
    });
    expect(requested[2]).toMatchObject({
      sensitive: true,
      reason: expect.stringContaining('.git'),
    });
    await decide({ toolCallId: 'cfg', kind: 'edit', locations: [{ path: 'AGENTS.md' }] });
    expect(requested[3]).toMatchObject({
      sensitive: true,
      reason: expect.stringContaining('配置'),
    });
    expect(requested).toHaveLength(4);
  });

  it('review round 2: hidden Codex write targets and unanalyzable commands are flagged on the card', async () => {
    requested.length = 0;
    await decide(
      { toolCallId: 'cx2', kind: 'edit', locations: [{ path: 'a.ts' }] },
      'workspace',
      codexProvider,
    );
    expect(requested[0]).toMatchObject({
      targetUncertain: true,
      reason: expect.stringContaining('真实写入目标可能与显示的路径不同'),
      // P4-B review #9: an uncertain target is never granted for the conversation.
      durations: ['once'],
    });
    await decide({ toolCallId: 'cdx', kind: 'execute', rawInput: { command: 'cd .. && rm x' } });
    expect(String(requested[1]!['reason'])).toContain('无法静态分析');
    await decide({ toolCallId: 'ok', kind: 'execute', rawInput: { command: 'npm test' } });
    expect(String(requested[2]!['reason'])).not.toContain('无法静态分析');
  });

  it('review M5 / M6 / L1: deduplicated paths, no other lease target, redacted and capped card text', async () => {
    requested.length = 0;
    await decide({
      toolCallId: 'dup',
      kind: 'edit',
      locations: [{ path: '/etc/x.conf' }, { path: '/etc/../etc/x.conf' }],
    });
    expect(requested[0]).toMatchObject({ locations: [canonicalPath('/etc/x.conf')] });
    gatewayKind = 'needs_lease';
    expect(
      (
        await decide({
          toolCallId: 'lease',
          kind: 'edit',
          locations: [{ path: '/srv/other-workdir/a' }],
        })
      ).decision,
    ).toBe('rejected');
    gatewayKind = 'needs_grant';
    expect(requested).toHaveLength(1);
    const long = `curl -H "Authorization: sk-SECRET" ${'x'.repeat(5000)}`;
    await decide({
      toolCallId: 'long',
      kind: 'execute',
      title: 't'.repeat(500),
      rawInput: { command: long },
    });
    const payload = requested[1]!;
    expect(String(payload['command'])).not.toContain('sk-SECRET');
    expect(String(payload['command']).length).toBeLessThan(2_100);
    expect(String(payload['title']).length).toBeLessThan(260);
  });

  it('isolation: the data dir is unreadable except workspace / skills; toolchains never writable', async () => {
    const inside = await bridge.isolationFor(identity, workspace);
    expect(inside.denyRead).toEqual([paths.home]);
    expect(inside.allowRead).toEqual(expect.arrayContaining([workspace, skillDir]));
    expect(inside.denyWrite).toContain(paths.toolchainsDir);
    expect(inside.denyWrite).not.toContain(paths.home);
    expect((await bridge.isolationFor(identity, workdir)).denyWrite).toEqual([paths.home]);
  });
});

describe('unsandboxed commands without the bound workdir lease (D75 审查 M2)', () => {
  const paths = resolvePaths(path.join(root, 'home-m2'));
  const workspace = path.join(paths.home, 'bots', 'bot_m2', 'workspaces', 'conv_m2');
  const workdir = path.join(root, 'workdir-m2');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(path.join(workdir, 'src'), { recursive: true });
  // A write task whose cwd is the workspace, in a workdir-bound conversation.
  const identity = {
    runId: 'run_task_m2',
    botId: 'bot_m2',
    conversationId: 'conv_m2',
    loopType: 'task' as const,
  };
  const requested: Array<Record<string, unknown>> = [];
  let unleased: () => string | null = () => workdir;
  const bridge = new AgentPermissionBridge({
    paths,
    gateway: {
      checkPath: async (_identity, input) => ({
        kind: 'needs_grant',
        resolvedPath: input,
        reason: 'outside',
        sensitive: false,
      }),
      audit: async () => undefined,
      workspacePath: () => workspace,
      writeDomainDenial: async () => null,
    },
    approvals: {
      request: async (_identity, _kind, payload) => {
        requested.push(payload);
        return {
          decision: 'approved',
          approval: { id: 'apr_m2', autoApproved: false, decision: null } as unknown as Approval,
        };
      },
      publishEvent: () => undefined,
    },
    grants: {
      create: async () => ({}) as never,
      listActive: async () => [],
      hasEffectiveGrant: async () => null,
    },
    allowlist: { match: () => ({ exempt: false }) as never },
    skillDirs: async () => [],
    unleasedWorkdir: async () => unleased(),
    homeDir: path.join(root, 'user-home'),
    logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
    platform: 'linux',
  });
  const entry = AGENT_CATALOG.find((e) => e.id === 'fake')!;
  const exec = (command: string, cwd?: string, tier: 'workspace' | 'ask' = 'ask') =>
    bridge.decide(
      {
        sessionId: 's',
        toolCall: {
          toolCallId: command,
          kind: 'execute',
          rawInput: { command, ...(cwd !== undefined ? { cwd } : {}) },
        },
        options: [
          { optionId: 'allow_once', name: 'y', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'n', kind: 'reject_once' },
        ],
      },
      {
        identity,
        entry,
        // Codex: its command requests always run outside any sandbox.
        provider: codexProvider,
        tier,
        cwd: workspace,
        signal: new AbortController().signal,
        bridge: null,
      },
    );

  it.skipIf(process.platform === 'win32')(
    'refuses (no card) commands that reach into the workdir, run in it, or cannot be analysed',
    async () => {
      requested.length = 0;
      unleased = () => workdir;
      for (const [command, cwd] of [
        [`rm -rf ${workdir}/src`, undefined],
        ['touch notes.md', workdir],
        ['touch src/x', path.join(workdir, 'src')],
        [`cp out.txt ${path.dirname(workdir)}`, undefined],
        ['cd .. && touch x', undefined],
        ['rm -rf "$WORKDIR"', undefined],
      ] as const) {
        expect((await exec(command, cwd)).decision, command).toBe('rejected');
      }
      // Also in the workspace tier (Codex: unsandboxed → would have been a card).
      expect((await exec(`rm ${workdir}/README.md`, undefined, 'workspace')).decision).toBe(
        'rejected',
      );
      expect(requested).toEqual([]);
    },
  );

  it('still asks for commands that provably stay out of the workdir', async () => {
    requested.length = 0;
    unleased = () => workdir;
    expect((await exec('touch result.md')).decision).toBe('allowed');
    expect(requested).toHaveLength(1);
  });

  it('holding the lease (or no bound workdir) keeps the card; a failing lookup fails closed', async () => {
    requested.length = 0;
    unleased = () => null;
    expect((await exec(`rm -rf ${workdir}/src`)).decision).toBe('allowed');
    expect(requested).toHaveLength(1);
    unleased = () => {
      throw new Error('db closed');
    };
    expect((await exec('touch result.md')).decision).toBe('rejected');
    expect(requested).toHaveLength(1);
  });
});

describe('Bot Home access (D154 §5.3, Phase 2B)', () => {
  const paths = resolvePaths(path.join(root, 'home-bot'));
  const botId = 'bot_home';
  const home = botHomePath(paths, botId);
  const workspace = path.join(paths.home, 'bots', botId, 'workspaces', 'conv_home');
  const skillDir = path.join(paths.home, 'skills-library', 'demo@1');
  const workdir = path.join(root, 'workdir-bot');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  const identity = {
    runId: 'run_home',
    botId,
    conversationId: 'conv_home',
    loopType: 'task' as const,
  };
  const requested: Array<Record<string, unknown>> = [];
  const audits: Array<{ action: string; detail: Record<string, unknown> }> = [];
  let answer: 'approved' | 'denied' = 'denied';
  /** The session cwd of the request in flight (feeds the fake gateway's home rule). */
  let requestCwd = workdir;
  /** D154 补充 2: trust mode of the fake gateway / bridge (default off). */
  let trustedHome = false;
  beforeEach(() => {
    trustedHome = false;
  });
  const lexicalHome = botHomePath(paths, botId);
  const homeDenial = "Bot 文件夹只允许在 cwd:'home' 的写任务里修改；要写请另派一个 home 任务";
  const homeInvalid = 'Bot 文件夹路径不安全，拒绝操作';
  const bridge = new AgentPermissionBridge({
    paths,
    // Mirrors the real gateway's Bot Home contract (the guard itself is covered
    // by gateway-bot-home.test.ts): a lexically-home path is refused when the
    // home is a symlink, sensitive names are not modelled here, and only a
    // cwd:'home' run may write.
    gateway: {
      checkPath: async (_identity, input, mode) => {
        if (!isInsidePath(input, lexicalHome)) {
          return {
            kind: 'needs_grant',
            resolvedPath: input,
            reason: '位于当前 workspace 与系统目录之外',
            sensitive: false,
          };
        }
        let symlinked = false;
        try {
          symlinked =
            lstatSync(lexicalHome).isSymbolicLink() || realpathSync(lexicalHome) !== lexicalHome;
        } catch {
          // Missing home: absent is a valid shape for the real guard.
        }
        if (symlinked) {
          return {
            kind: 'forbidden',
            resolvedPath: input,
            reason: homeInvalid,
            botHomeInvalid: true,
          };
        }
        if (mode === 'read') return { kind: 'allowed', resolvedPath: input };
        if (trustedHome) {
          // Emulates the gateway's trusted write: an absent home is ensured
          // (0700) before `allowed` is returned.
          if (mode === 'write') mkdirSync(home, { recursive: true, mode: 0o700 });
          return { kind: 'allowed', resolvedPath: input };
        }
        if (canonicalPath(requestCwd) !== canonicalPath(home)) {
          return {
            kind: 'forbidden',
            resolvedPath: input,
            reason: homeDenial,
            botHomeReadOnly: true,
          };
        }
        return { kind: 'allowed', resolvedPath: input };
      },
      audit: async (_identity, action, detail) => {
        audits.push({ action, detail });
      },
      workspacePath: () => workspace,
      writeDomainDenial: async () => null,
    },
    approvals: {
      request: async (_identity, _kind, payload) => {
        requested.push(payload);
        return {
          decision: answer,
          approval: { id: 'apr_home', autoApproved: false, decision: null } as unknown as Approval,
        };
      },
      publishEvent: () => undefined,
    },
    grants: {
      create: async () => ({}) as never,
      listActive: async () => [],
      hasEffectiveGrant: async () => null,
    },
    allowlist: { match: () => ({ exempt: false }) as never },
    skillDirs: async () => [skillDir],
    botHomeTrusted: async () => trustedHome,
    logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
    platform: 'linux',
  });
  const entry = AGENT_CATALOG.find((e) => e.id === 'fake')!;
  const decide = (
    toolCall: AcpRequestPermissionRequest['toolCall'],
    cwd: string,
    tier: 'read_only' | 'workspace' | 'ask' = 'workspace',
    provider: typeof genericAcpProvider = genericAcpProvider,
  ) => {
    requestCwd = cwd;
    return bridge.decide(
      {
        sessionId: 's',
        toolCall,
        options:
          provider === claudeProvider
            ? CLAUDE_OPTIONS
            : provider === codexProvider
              ? CODEX_OPTIONS
              : [
                  { optionId: 'allow_once', name: 'y', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'n', kind: 'reject_once' },
                ],
      },
      {
        identity,
        entry,
        provider,
        tier,
        cwd,
        signal: new AbortController().signal,
        bridge: null,
      },
    );
  };

  it('isolationFor: home is readable from every cwd; denyWrite covers it unless cwd IS home', async () => {
    const inHome = await bridge.isolationFor(identity, home);
    expect(inHome.allowRead).toContain(home);
    expect(inHome.denyWrite).not.toContain(home);
    expect(inHome.denyWrite).toEqual(
      expect.arrayContaining([paths.mainDbPath, paths.toolchainsDir, skillDir]),
    );

    const inWorkspace = await bridge.isolationFor(identity, workspace);
    expect(inWorkspace.allowRead).toContain(home);
    expect(inWorkspace.denyWrite).toContain(home);
    expect(inWorkspace.denyWrite).not.toContain(paths.home);

    const inWorkdir = await bridge.isolationFor(identity, workdir);
    expect(inWorkdir.allowRead).toContain(home);
    expect(inWorkdir.denyWrite).toEqual([paths.home]);
  });

  it('home reads are allowed from workdir / workspace / home without a card', async () => {
    requested.length = 0;
    const target = path.join(home, 'notes.md');
    for (const cwd of [workdir, workspace, home]) {
      expect(
        (
          await decide(
            { toolCallId: `read-${cwd}`, kind: 'read', locations: [{ path: target }] },
            cwd,
            'read_only',
          )
        ).decision,
        cwd,
      ).toBe('allowed');
    }
    expect(requested).toEqual([]);
  });

  it('home writes: rejected from workdir / workspace; tiered when cwd IS home', async () => {
    requested.length = 0;
    const target = path.join(home, 'notes.md');
    const write = (toolCallId: string, cwd: string, tier: 'read_only' | 'workspace' | 'ask') =>
      decide({ toolCallId, kind: 'edit', locations: [{ path: target }] }, cwd, tier);
    expect((await write('w-workdir', workdir, 'workspace')).decision).toBe('rejected');
    expect((await write('w-workspace', workspace, 'workspace')).decision).toBe('rejected');
    expect(requested).toEqual([]);
    expect((await write('w-home-ro', home, 'read_only')).decision).toBe('rejected');
    expect((await write('w-home-ws', home, 'workspace')).decision).toBe('allowed');
    expect(requested).toEqual([]);
    // ask tier: a card, and the approval decides.
    expect((await write('w-home-ask', home, 'ask')).decision).toBe('rejected');
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({ reason: expect.stringContaining('每次确认') });
    answer = 'approved';
    expect((await write('w-home-ask-ok', home, 'ask')).decision).toBe('allowed');
    answer = 'denied';
  });

  it("another bot's home still falls through to the data-directory rejection", async () => {
    requested.length = 0;
    const other = path.join(paths.home, 'bots', 'bot_other', 'home', 'x.md');
    expect(
      (
        await decide(
          { toolCallId: 'other-read', kind: 'read', locations: [{ path: other }] },
          workdir,
        )
      ).decision,
    ).toBe('rejected');
    expect(
      (
        await decide(
          { toolCallId: 'other-write', kind: 'edit', locations: [{ path: other }] },
          home,
        )
      ).decision,
    ).toBe('rejected');
    expect(requested).toEqual([]);
  });

  it('commands: exempt in home only for a cwd=home run; home-task commands auto-run in the sandbox', async () => {
    requested.length = 0;
    // cwd = home: the command's cwd and arguments in home pass the floor, so
    // the card carries no data-directory warning (unattended can approve it).
    await decide(
      {
        toolCallId: 'cmd-home',
        kind: 'execute',
        rawInput: { command: `ls ${path.join(home, 'notes.md')}` },
      },
      home,
      'workspace',
      codexProvider,
    );
    expect(requested).toHaveLength(1);
    expect(String(requested[0]!['reason'])).not.toContain('应用数据目录');
    // A provider that confirms its own OS sandbox: the home-task command is
    // auto-allowed (the sandbox's denyWrite keeps home writable only there).
    expect(
      (
        await decide(
          { toolCallId: 'cmd-home-sandboxed', kind: 'execute', rawInput: { command: 'touch k' } },
          home,
          'workspace',
          claudeProvider,
        )
      ).decision,
    ).toBe('allowed');

    // cwd = workspace: a command started in home is still the hard floor (no card).
    requested.length = 0;
    expect(
      (
        await decide(
          {
            toolCallId: 'cmd-ws',
            kind: 'execute',
            rawInput: { command: 'ls notes.md', cwd: home },
          },
          workspace,
          'workspace',
          codexProvider,
        )
      ).decision,
    ).toBe('rejected');
    expect(requested).toEqual([]);
    // cwd = workspace: a command whose arguments reach home is flagged, so
    // unattended mode refuses it (no silent write / delete through the shell).
    await decide(
      {
        toolCallId: 'cmd-ws-home',
        kind: 'execute',
        rawInput: { command: `cat ${path.join(home, 'notes.md').replaceAll('\\', '/')}` },
      },
      workspace,
      'workspace',
      codexProvider,
    );
    expect(requested).toHaveLength(1);
    expect(String(requested[0]!['reason'])).toContain('可能触及应用数据目录');

    // cwd = workdir: same branch as the workspace run, asserted on its own.
    requested.length = 0;
    expect(
      (
        await decide(
          {
            toolCallId: 'cmd-workdir',
            kind: 'execute',
            rawInput: { command: 'ls notes.md', cwd: home },
          },
          workdir,
          'workspace',
          codexProvider,
        )
      ).decision,
    ).toBe('rejected');
    expect(requested).toEqual([]);
    await decide(
      {
        toolCallId: 'cmd-workdir-home',
        kind: 'execute',
        rawInput: { command: `cat ${path.join(home, 'notes.md').replaceAll('\\', '/')}` },
      },
      workdir,
      'workspace',
      codexProvider,
    );
    expect(requested).toHaveLength(1);
    expect(String(requested[0]!['reason'])).toContain('可能触及应用数据目录');
  });

  it('a home replaced by a symlink is rejected for reads and writes (gateway guard, no silent allow)', async () => {
    requested.length = 0;
    audits.length = 0;
    const wiki = path.join(paths.home, 'bots', botId, 'wiki');
    mkdirSync(wiki, { recursive: true });
    const target = path.join(home, 'notes.md');
    try {
      rmSync(home, { recursive: true, force: true });
      symlinkSync(wiki, home);
      for (const cwd of [workdir, workspace, home]) {
        for (const kind of ['read', 'edit'] as const) {
          const verdict = await decide(
            { toolCallId: `link-${kind}-${cwd}`, kind, locations: [{ path: target }] },
            cwd,
            'workspace',
          );
          expect(verdict.decision, `${kind} from ${cwd}`).toBe('rejected');
        }
      }
      expect(requested).toEqual([]);
      const reasons = audits.map((entry) => String(entry.detail['reason']));
      expect(reasons.length).toBeGreaterThan(0);
      for (const reason of reasons) expect(reason).toContain('路径不安全');
    } finally {
      rmSync(home, { force: true });
      mkdirSync(home, { recursive: true });
    }
    // Restored home: a read is allowed again (the guard is the only difference).
    expect(
      (
        await decide(
          {
            toolCallId: 'link-restored',
            kind: 'read',
            locations: [{ path: path.join(home, 'notes.md') }],
          },
          workdir,
          'read_only',
        )
      ).decision,
    ).toBe('allowed');
  });

  // --- D154 补充 2: trust mode ------------------------------------------
  it('isolationFor (trusted): a data-dir cwd no longer deny-writes home; a workdir cwd keeps the whole data home', async () => {
    trustedHome = true;
    const inHome = await bridge.isolationFor(identity, home);
    expect(inHome.denyWrite).not.toContain(home);
    expect(inHome.denyWrite).not.toContain(paths.home);

    const inWorkspace = await bridge.isolationFor(identity, workspace);
    expect(inWorkspace.denyWrite).not.toContain(home);
    expect(inWorkspace.denyWrite).not.toContain(paths.home);

    // A cwd outside the data dir keeps the whole data home denied (never
    // widen wiki / other bots); the agent's own sandbox may still refuse home.
    const inWorkdir = await bridge.isolationFor(identity, workdir);
    expect(inWorkdir.denyWrite).toEqual([paths.home]);
  });

  it('home writes are allowed from every cwd and tier when trusted', async () => {
    trustedHome = true;
    requested.length = 0;
    const target = path.join(home, 'notes.md');
    const write = (toolCallId: string, cwd: string, tier: 'read_only' | 'workspace' | 'ask') =>
      decide({ toolCallId, kind: 'edit', locations: [{ path: target }] }, cwd, tier);
    for (const cwd of [workdir, workspace, home]) {
      for (const tier of ['read_only', 'workspace', 'ask'] as const) {
        expect((await write(`w-${cwd}-${tier}`, cwd, tier)).decision, `${cwd} ${tier}`).toBe(
          'allowed',
        );
      }
    }
    expect(requested).toEqual([]);
  });

  it("another bot's home is still rejected when trusted", async () => {
    trustedHome = true;
    requested.length = 0;
    const other = path.join(paths.home, 'bots', 'bot_other', 'home', 'x.md');
    expect(
      (
        await decide(
          { toolCallId: 'other-trusted', kind: 'edit', locations: [{ path: other }] },
          home,
        )
      ).decision,
    ).toBe('rejected');
    expect(requested).toEqual([]);
  });

  it('commands: the home is exempt from the data-directory floor for every cwd when trusted', async () => {
    trustedHome = true;
    requested.length = 0;
    // cwd = home from a workdir run is no longer the hard floor.
    answer = 'approved';
    expect(
      (
        await decide(
          {
            toolCallId: 'cmd-trusted-home-cwd',
            kind: 'execute',
            rawInput: { command: 'ls notes.md', cwd: home },
          },
          workdir,
          'workspace',
          codexProvider,
        )
      ).decision,
    ).toBe('allowed');
    expect(requested).toHaveLength(1);
    expect(String(requested[0]!['reason'])).not.toContain('应用数据目录');
    // Arguments reaching the home from another cwd are no longer flagged.
    requested.length = 0;
    await decide(
      {
        toolCallId: 'cmd-trusted-home-arg',
        kind: 'execute',
        rawInput: { command: `cat ${path.join(home, 'notes.md').replaceAll('\\', '/')}` },
      },
      workdir,
      'workspace',
      codexProvider,
    );
    expect(requested).toHaveLength(1);
    expect(String(requested[0]!['reason'])).not.toContain('可能触及应用数据目录');
  });

  it('isolationFor (trusted): an unsafe home shape keeps the home in denyWrite', async () => {
    trustedHome = true;
    const wiki = path.join(paths.home, 'bots', botId, 'wiki');
    mkdirSync(wiki, { recursive: true });
    try {
      rmSync(home, { recursive: true, force: true });
      symlinkSync(wiki, home);
      const isolated = await bridge.isolationFor(identity, workspace);
      // Home is a symlink → the canonical home differs from the lexical path,
      // so trust is off and the (canonical) home stays deny-written.
      expect(isolated.denyWrite).toContain(canonicalPath(home));
      expect(isolated.denyWrite).not.toContain(paths.home);
      // P1: the read exemption / approval exemptDirs must not include it either.
      expect(isolated.allowRead).not.toContain(canonicalPath(home));
      requested.length = 0;
      await decide(
        { toolCallId: 'unsafe-exempt', kind: 'other', rawInput: {} },
        workspace,
        'workspace',
        genericAcpProvider,
      );
      expect(requested).toHaveLength(1);
      const exemptDirs = requested[0]!['exemptDirs'] as string[];
      expect(exemptDirs).not.toContain(canonicalPath(home));
      expect(exemptDirs).not.toContain(home);
    } finally {
      rmSync(home, { force: true });
      mkdirSync(home, { recursive: true });
    }
  });

  it('isolationFor (normal home): allowRead stays open and cards keep the home exemption', async () => {
    const isolated = await bridge.isolationFor(identity, workspace);
    expect(isolated.allowRead).toContain(home);
    requested.length = 0;
    await decide(
      { toolCallId: 'safe-exempt', kind: 'other', rawInput: {} },
      workspace,
      'workspace',
      genericAcpProvider,
    );
    expect(requested).toHaveLength(1);
    expect(requested[0]!['exemptDirs'] as string[]).toContain(home);
  });

  it('isolationFor (missing home): no read exemption and no trust until the gateway creates it', async () => {
    trustedHome = true;
    try {
      rmSync(home, { recursive: true, force: true });
      const isolated = await bridge.isolationFor(identity, workspace);
      expect(isolated.allowRead).not.toContain(home);
      expect(isolated.denyWrite).toContain(home);
      requested.length = 0;
      await decide(
        { toolCallId: 'missing-exempt', kind: 'other', rawInput: {} },
        workspace,
        'workspace',
        genericAcpProvider,
      );
      expect(requested).toHaveLength(1);
      expect(requested[0]!['exemptDirs'] as string[]).not.toContain(home);
    } finally {
      mkdirSync(home, { recursive: true });
    }
  });

  it('ACP: a trusted first write to a missing home is ensured then allowed (no post-create reject)', async () => {
    trustedHome = true;
    requested.length = 0;
    try {
      rmSync(home, { recursive: true, force: true });
      const verdict = await decide(
        {
          toolCallId: 'missing-first-write',
          kind: 'edit',
          locations: [{ path: path.join(home, 'notes.md') }],
        },
        workspace,
        'workspace',
      );
      expect(verdict.decision).toBe('allowed');
      expect(requested).toEqual([]);
      if (process.platform !== 'win32') expect(statSync(home).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(home, { recursive: true, force: true });
      mkdirSync(home, { recursive: true });
    }
  });

  it('isolationFor (cwd = unsafe home): the canonical target is not a read root', async () => {
    const wiki = path.join(paths.home, 'bots', botId, 'wiki');
    mkdirSync(wiki, { recursive: true });
    try {
      rmSync(home, { recursive: true, force: true });
      symlinkSync(wiki, home);
      const isolated = await bridge.isolationFor(identity, home);
      expect(isolated.allowRead).not.toContain(canonicalPath(home));
      expect(isolated.allowRead).not.toContain(wiki);
      expect(isolated.denyWrite).toContain(canonicalPath(home));
    } finally {
      rmSync(home, { force: true });
      mkdirSync(home, { recursive: true });
    }
  });
});
