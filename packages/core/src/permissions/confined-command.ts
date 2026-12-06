import path from 'node:path';

import { canonicalPath } from '../infra/paths.js';
import { isInsidePath } from '../sandbox/sensitive-paths.js';
import { literalCommandSegments, optionValuePath } from './allowlist-match.js';
import {
  CHDIR_OPTION,
  CONTEXT_COMMANDS,
  DASH_C_COMMANDS,
  EXEC_WRAPPER_COMMANDS,
} from './command-shape.js';

/**
 * No-sandbox fallback policy (docs/design/13-permissions.md "沙箱不可用时"):
 * decides whether a command can run outside any sandbox without a confirmation
 * card because every statically visible path operand stays inside the run's
 * working roots. This is a policy, not a sandbox: file-based project code
 * (`npm test`, `node script.js`) is trusted to stay inside the project by
 * convention, while inline code and context-changing forms are refused.
 *
 * Anything this module cannot prove safe returns `confined: false` and the
 * caller keeps the per-command confirmation card.
 */

export interface ConfinedCommandOptions {
  command: string;
  /** The command's working directory (absolute; already resolved by the caller). */
  cwd: string;
  /** Absolute directories the command may read/write without a card. */
  roots: readonly string[];
  platform?: string;
}

export type ConfinedCommandVerdict =
  { confined: true; paths: string[]; programs: string[] } | { confined: false; reason: string };

/** Programs that reach the network / host services on their own. */
const NETWORK_PROGRAMS = new Set([
  'curl',
  'wget',
  'wget2',
  'xh',
  'httpstat',
  'curlie',
  'http',
  'https',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'nc',
  'ncat',
  'netcat',
  'telnet',
  'ftp',
  'aria2c',
  'gh',
  'hub',
  'docker',
  'podman',
  'kubectl',
  'helm',
  'terraform',
  'aws',
  'gcloud',
  'az',
  'heroku',
  'vercel',
  'netlify',
  'flyctl',
  'wrangler',
  'firebase',
  'supabase',
  'npx',
  'pnpx',
  'bunx',
  'uvx',
  'corepack',
]);

/**
 * Package managers: deny the verbs that install / download / execute code from
 * the network or write outside the project (caches, global prefixes). Project
 * scripts (`npm test`, `npm run build`, `pnpm build`) stay allowed — the
 * fallback policy trusts code that lives in the workdir.
 */
const PACKAGE_MANAGER_DENY: Record<string, ReadonlySet<string>> = {
  npm: new Set([
    'install',
    'i',
    'add',
    'remove',
    'rm',
    'uninstall',
    'update',
    'up',
    'upgrade',
    'ci',
    'exec',
    'x',
    'explore',
    'ping',
    'dlx',
    'create',
    'init',
    'link',
    'unlink',
    'pack',
    'publish',
    'view',
    'search',
    'audit',
    'outdated',
    'deprecate',
    'dist-tag',
    'owner',
    'access',
    'team',
    'token',
    'whoami',
    'login',
    'logout',
    'adduser',
    'add-user',
    'star',
    'unstar',
    'unpublish',
    'config',
    'cache',
    'doctor',
    'fund',
    'help',
  ]),
  pnpm: new Set([
    'install',
    'i',
    'add',
    'remove',
    'rm',
    'uninstall',
    'update',
    'up',
    'upgrade',
    'import',
    'link',
    'unlink',
    'dlx',
    'exec',
    'x',
    'create',
    'init',
    'publish',
    'pack',
    'deploy',
    'fetch',
    'store',
    'cache',
    'config',
    'audit',
    'outdated',
    'licenses',
  ]),
  yarn: new Set([
    'add',
    'remove',
    'upgrade',
    'install',
    'import',
    'dlx',
    'exec',
    'create',
    'init',
    'publish',
    'pack',
    'cache',
    'config',
    'link',
    'unlink',
    'global',
  ]),
  bun: new Set([
    'add',
    'remove',
    'install',
    'update',
    'x',
    'create',
    'link',
    'publish',
    'pm',
    'upgrade',
  ]),
  pip: new Set(['install', 'download', 'uninstall', 'wheel', 'cache', 'config', 'index']),
  uv: new Set([
    'add',
    'remove',
    'sync',
    'lock',
    'pip',
    'tool',
    'python',
    'cache',
    'self',
    'init',
    'build',
    'publish',
    'run',
  ]),
  poetry: new Set([
    'add',
    'remove',
    'install',
    'update',
    'lock',
    'publish',
    'config',
    'export',
    'run',
  ]),
  pipx: new Set(['install', 'uninstall', 'upgrade', 'reinstall', 'run', 'inject']),
  cargo: new Set([
    'install',
    'uninstall',
    'update',
    'fetch',
    'publish',
    'login',
    'logout',
    'owner',
    'yank',
    'search',
    'add',
    'remove',
    'vendor',
  ]),
  go: new Set(['get', 'install', 'mod', 'work', 'env']),
  gem: new Set(['install', 'update', 'uninstall', 'fetch', 'push', 'sources', 'signin', 'signout']),
  bundle: new Set(['install', 'update', 'add', 'remove', 'lock', 'exec', 'config', 'cache']),
  composer: new Set([
    'install',
    'require',
    'update',
    'remove',
    'global',
    'config',
    'create-project',
    'exec',
  ]),
  dotnet: new Set(['restore', 'add', 'remove', 'package', 'publish', 'nuget', 'tool', 'workload']),
  mvn: new Set(['deploy', 'install', 'release', 'dependency', 'wrapper']),
  gradle: new Set(['wrapper']),
};

/**
 * git subcommands the fallback may run. An allowlist (not a deny list) because
 * a repository can define `alias.<name> = !command`, so ANY unknown subcommand
 * may be a shell escape; the gateway's gitExemptionRisk still runs on top.
 */
const GIT_LOCAL_ALLOW = new Set([
  'add',
  'am',
  'apply',
  'blame',
  'branch',
  'cat-file',
  'checkout',
  'cherry-pick',
  'clean',
  'commit',
  'commit-tree',
  'describe',
  'diff',
  'fsck',
  'gc',
  'grep',
  'hash-object',
  'log',
  'ls-files',
  'ls-tree',
  'maintenance',
  'merge',
  'mv',
  'notes',
  'prune',
  'read-tree',
  'rebase',
  'reflog',
  'reset',
  'restore',
  'revert',
  'rm',
  'shortlog',
  'show',
  'stash',
  'status',
  'switch',
  'symbolic-ref',
  'tag',
  'update-index',
  'write-tree',
]);

/** Programs that run arbitrary code themselves (inline programs / script hosts). */
const BLOCKED_PROGRAMS = new Set([
  'osascript',
  'awk',
  'gawk',
  'mawk',
  'nawk',
  'busybox',
  'wscript',
  'cscript',
  'expect',
  'unbuffer',
  // Interactive editors / debuggers execute shell commands from their command line.
  'vi',
  'vim',
  'nvim',
  'emacs',
  'nano',
  'ed',
  'ex',
  'view',
  'gdb',
  'lldb',
  // Host control / network / app launchers reach outside the working path.
  'socat',
  'openssl',
  'svn',
  'hg',
  'ping',
  'dig',
  'nslookup',
  'host',
  'whois',
  'open',
  'xdg-open',
  'defaults',
  'launchctl',
  'systemctl',
  'crontab',
  'at',
  'schtasks',
  'sc',
  'kill',
  'pkill',
  'killall',
  'mount',
  'umount',
  'start',
]);

/** Options that run another program (and so escape all static path checks). */
const EXEC_OPTIONS: Record<string, RegExp> = {
  find: /^(-exec|-execdir|-ok|-okdir)$/,
  // GNU getopt_long accepts unambiguous abbreviations; match the prefixes.
  rg: /^--pre(=|$)|^--pre-g/,
  sort: /^--compress-pro/,
  tar: /^--(to-com|use-compress-prog|checkpoint-act)/,
};

/** Inline-code options: the code never appears as a path, so it cannot be checked. */
const INLINE_OPTIONS: Record<string, RegExp> = {
  node: /^(-e|--eval|-p|--print|-i|--interactive|-r|--require|--import|--loader|--experimental-loader)/,
  bun: /^(-e|--eval|-p|--print)/,
  deno: /^(-e|--eval)/,
  python: /^-[a-zA-Z]*[cm]/,
  ruby: /^-[a-zA-Z]*e/,
  perl: /^-[a-zA-Z]*[eE]/,
  php: /^-[a-z]*[rbes]/,
  lua: /^-[a-zA-Z]*e/,
  rscript: /-/,
  swift: /^(-e|--eval)/,
};

/** `python -` reads code from stdin. */
const STDIN_INTERPRETERS = new Set(['python', 'node', 'ruby', 'perl', 'php', 'lua']);

/**
 * Versioned / alternate interpreter names map to the family used by the
 * inline-code tables (`python3.11`, `nodejs`, `perl5.36`, `ruby3.2`, …).
 */
const PROGRAM_FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^python(?:3(?:\.\d+)*)?$/, 'python'],
  [/^pip(?:3(?:\.\d+)*)?$/, 'pip'],
  [/^perl(?:5(?:\.\d+)*)?$/, 'perl'],
  [/^ruby(?:\d+(?:\.\d+)*)?$/, 'ruby'],
  [/^lua(?:5(?:\.\d+)*)?$/, 'lua'],
  [/^php(?:\d+(?:\.\d+)*)?$/, 'php'],
  [/^nodejs$/, 'node'],
  [/^node(?:\d+(?:\.\d+)*)?$/, 'node'],
  [/^deno(?:\d+(?:\.\d+)*)?$/, 'deno'],
  [/^swift(?:\d+(?:\.\d+)*)?$/, 'swift'],
];

function programName(word: string): string {
  const unified = word.replaceAll('\\', '/');
  return path.posix
    .basename(unified)
    .toLowerCase()
    .replace(/\.exe$/, '');
}

function programFamily(name: string): string {
  for (const [pattern, family] of PROGRAM_FAMILIES) {
    if (pattern.test(name)) return family;
  }
  return name;
}

function unsafe(reason: string): ConfinedCommandVerdict {
  return { confined: false, reason };
}

function optionText(word: string): string {
  return word.toLowerCase();
}

function denyProgram(family: string): boolean {
  return NETWORK_PROGRAMS.has(family) || BLOCKED_PROGRAMS.has(family);
}

/** First word after the program; rejected when it is an option (conservative). */
function subcommandOf(words: string[]): string | null {
  const candidate = words[1];
  if (candidate === undefined || candidate.startsWith('-')) return null;
  return candidate.toLowerCase();
}

function checkProgram(words: string[]): string | null {
  const name = programName(words[0] ?? '');
  if (name.length === 0) return '命令为空';
  const family = programFamily(name);
  if (CONTEXT_COMMANDS.has(family) || EXEC_WRAPPER_COMMANDS.has(family)) {
    return `命令 ${name} 会切换目录或执行其他命令`;
  }
  if (denyProgram(family)) return `命令 ${name} 会执行内联代码或访问网络`;

  const inline = INLINE_OPTIONS[family];
  if (inline !== undefined) {
    for (const word of words.slice(1)) {
      if (inline.test(optionText(word)))
        return `命令 ${name} 使用了无法静态检查的内联代码选项 ${word}`;
    }
  }
  if (STDIN_INTERPRETERS.has(family) && words.slice(1).includes('-')) {
    return `命令 ${name} 从标准输入读取代码，无法静态检查`;
  }
  if (family === 'deno') {
    const verb = subcommandOf(words);
    if (verb === 'eval' || verb === 'repl') {
      return `命令 deno ${verb} 使用内联代码，无法静态检查`;
    }
    if (words.slice(1).some((word) => /^[a-z][a-z0-9+.-]*:\/\//i.test(word))) {
      return '命令 deno 从远端 URL 加载代码，无法静态检查';
    }
  }
  // sed without a script file carries its program on the command line, and the
  // sed `e` command (or `s///e`) runs a shell — inline code by another name.
  // `-f` alone is not enough: `sed -f file -e '1e cmd'` is still inline code.
  if (family === 'sed') {
    const hasScriptFile = words
      .slice(1)
      .some(
        (word) =>
          word === '-f' ||
          word.startsWith('--file=') ||
          word === '--file' ||
          (word.startsWith('-f') && word.length > 2),
      );
    if (!hasScriptFile) return '命令 sed 使用内联脚本，无法静态检查';
    if (words.slice(1).some((word) => /^--e/.test(word) || /^-[a-zA-Z]*e/.test(word))) {
      return '命令 sed 同时使用了内联表达式，无法静态检查';
    }
  }

  const execOptions = EXEC_OPTIONS[family];
  if (execOptions !== undefined) {
    for (const word of words.slice(1)) {
      if (execOptions.test(optionText(word))) return `命令 ${name} 的 ${word} 会执行其他程序`;
    }
  }

  const packageDeny = PACKAGE_MANAGER_DENY[family];
  if (packageDeny !== undefined) {
    const verb = subcommandOf(words);
    if (verb === null) return `命令 ${name} 缺少可判定的子命令`;
    if (packageDeny.has(verb)) return `命令 ${name} ${verb} 会安装/下载或写入工作路径之外`;
  }
  // `go run example.com/pkg[@latest]` downloads and executes a remote module;
  // `go run ./cmd` / `go run main.go` stay local and are allowed.
  if (family === 'go' && subcommandOf(words) === 'run') {
    const remote = words
      .slice(2)
      .some(
        (word) => /@/.test(word) || /^[a-z0-9.-]+\.[a-z]{2,}\//i.test(word) || word.includes('://'),
      );
    if (remote) return '命令 go run 从远端模块加载代码，无法静态检查';
  }

  if (family === 'git') {
    const verb = subcommandOf(words);
    if (verb === null) return '命令 git 缺少可判定的子命令';
    if (!GIT_LOCAL_ALLOW.has(verb)) {
      return `git ${verb} 不在本地工作区操作白名单内（可能访问网络、改写配置或执行外部程序）`;
    }
    for (const word of words.slice(1)) {
      if (
        /^(-c|-C|--git-dir|--work-tree|--ext-diff|--textconv|--exec-path|--config-env|--open-files-in-pager|--exec|--upload-pack|--receive-pack)(=|$)/i.test(
          word,
        ) ||
        /^-O/.test(word) ||
        /^-x/.test(word)
      ) {
        return `git 的 ${word} 会切换仓库或执行外部程序`;
      }
    }
  }

  return null;
}

/** Resolve one path token and require it to stay inside a root. */
function checkPathToken(word: string, cwd: string, roots: readonly string[]): string | null {
  if (word.startsWith('~')) return `参数 ${word} 使用了家目录（~）路径`;
  const resolved = canonicalPath(path.isAbsolute(word) ? word : path.resolve(cwd, word));
  if (!roots.some((root) => isInsidePath(resolved, root))) {
    return `参数 ${word} 指向工作路径之外`;
  }
  return null;
}

export function confinedCommandVerdict(options: ConfinedCommandOptions): ConfinedCommandVerdict {
  const platform = options.platform ?? process.platform;
  const roots = [...new Set(options.roots.map((root) => canonicalPath(root)))];
  if (roots.length === 0) return unsafe('没有可用的工作路径');
  const cwd = path.resolve(options.cwd);

  let segments: string[][];
  if (platform === 'win32') {
    if (/[`$%;|&<>(){}*?[\]\n^!]/.test(options.command)) {
      return unsafe('命令包含无法静态分析的结构');
    }
    const words = options.command
      .trim()
      .split(/\s+/)
      .filter((word) => word.length > 0)
      .map((word) => word.replace(/^"(.*)"$/, '$1'));
    if (words.length === 0 || words.some((word) => word.includes('"'))) {
      return unsafe('命令包含无法静态分析的引号');
    }
    // PowerShell binds `-Path:C:\…` / `-LiteralPath:…`; the value never looks
    // like a path to the whitespace split. Drive-relative `C:foo` and provider
    // paths (`Registry::…`) also resolve somewhere we did not check.
    if (words.some((word) => /^-[A-Za-z]+[:=]/.test(word))) {
      return unsafe('命令包含 PowerShell 参数绑定（-Name:value），无法静态检查');
    }
    if (
      words.some((word) => /^[A-Za-z][A-Za-z0-9+.-]*:/.test(word) && !/^[A-Za-z]:[\\/]/.test(word))
    ) {
      return unsafe('命令包含盘符相对路径或 PowerShell provider 路径，无法静态检查');
    }
    segments = [words];
  } else {
    const parsed = literalCommandSegments(options.command);
    if (parsed === null) {
      return unsafe('命令包含展开、通配、子 shell 等无法静态分析的结构');
    }
    segments = parsed.map((segment) => segment.words);
  }

  const paths = new Set<string>();
  const programs = new Set<string>();
  for (const words of segments) {
    const programError = checkProgram(words);
    if (programError !== null) return unsafe(programError);

    const family = programFamily(programName(words[0] ?? ''));
    programs.add(family);
    const segmentPaths: string[] = [];
    for (const word of words) {
      if (CHDIR_OPTION.test(word)) return unsafe(`参数 ${word} 会切换工作目录`);
      if (DASH_C_COMMANDS.has(family) && /^-C/.test(word)) {
        return unsafe(`参数 ${word} 会切换工作目录`);
      }
      const value = word.startsWith('-') ? optionValuePath(word) : null;
      const equals = word.indexOf('=');
      const candidates = word.startsWith('-')
        ? value === null
          ? []
          : [value]
        : equals > 0
          ? // A bare `name=value` operand is a path too (`cat ../out/x=1`);
            // check the whole word as well as the value.
            [word, word.slice(equals + 1)]
          : [word];
      for (const raw of candidates) {
        if (raw.length === 0) continue;
        const error = checkPathToken(raw, cwd, roots);
        if (error !== null) return unsafe(error);
        const resolved = canonicalPath(path.isAbsolute(raw) ? raw : path.resolve(cwd, raw));
        segmentPaths.push(resolved);
        paths.add(resolved);
      }
    }
    // Deleting the working root itself is destructive even inside the root.
    const recursive =
      family === 'rm' || family === 'rmdir'
        ? words.some((word) => /^-[a-zA-Z]*[rR]/.test(word) || word === '--recursive')
        : false;
    if (recursive && segmentPaths.some((candidate) => roots.includes(candidate))) {
      return unsafe('递归删除工作路径根目录');
    }
  }

  return { confined: true, paths: [...paths], programs: [...programs] };
}
