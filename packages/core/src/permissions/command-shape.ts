/**
 * Shell-command shape tables shared by the unattended floor and the
 * no-sandbox fallback policy. Both need the same answer to "does this command
 * change directory or run another command line?", so the tables live here and
 * are imported by `approvals.ts` and `confined-command.ts`.
 */

/** Commands that change the directory or run another command line (round 2). */
export const CONTEXT_COMMANDS: ReadonlySet<string> = new Set([
  'cd',
  'pushd',
  'popd',
  'chdir',
  'env',
  'eval',
  'source',
  '.',
  'exec',
  'xargs',
  'sudo',
  'su',
  'doas',
  'chroot',
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'pwsh',
  'powershell',
  'cmd',
  'set-location',
  'push-location',
  'invoke-expression',
  'iex',
  'start-process',
]);

/**
 * Extra wrappers the no-sandbox fallback refuses because they run the rest of
 * the line as a program. Kept separate from CONTEXT_COMMANDS so the existing
 * unattended / ACP floor does not start rejecting `timeout 300 npm test`.
 */
export const EXEC_WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  'command',
  'builtin',
  'timeout',
  'time',
  'nice',
  'nohup',
  'setsid',
  'stdbuf',
  'chrt',
  'ionice',
  'taskset',
  'watch',
  'parallel',
  'script',
  'xcrun',
  'caffeinate',
  'arch',
  'flock',
  'unshare',
  'nsenter',
  'runuser',
  'systemd-run',
]);

/** Commands whose `-C <dir>` switches the working directory. */
export const DASH_C_COMMANDS: ReadonlySet<string> = new Set([
  'git',
  'make',
  'gmake',
  'tar',
  'gtar',
  'ninja',
  'pnpm',
  'cargo',
  'cmake',
]);

export const CHDIR_OPTION =
  /^-{1,2}(chdir|directory|cwd|dir|work-tree|git-dir|prefix|manifest-path|exec-path)(=|$)/i;
