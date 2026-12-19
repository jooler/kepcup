import { existsSync } from 'node:fs';
import path from 'node:path';

import type { AppPaths } from '../infra/paths.js';
import { sensitivePaths, readOnlyRoots } from './sensitive-paths.js';
import type { SandboxNetworkPolicy, SandboxPolicy } from './types.js';
import { expressibleDomainDirs } from '../workdir/domains.js';
import { WORKDIR_DEFAULT_PROTECT_RULES, WORKTREE_DIR_NAME, type Grant } from '@kepcup/shared';

export interface PolicyWorkdir {
  /** Canonical workdir directory. */
  path: string;
  /** True when this run holds the workdir write lease. */
  hasLease: boolean;
  /** Absolute glob patterns that stay unread (workdir protect rules). */
  denyReadGlobs: string[];
  /** Absolute allow-globs that re-open holes in denyReadGlobs (env templates). */
  allowReadGlobs?: string[];
}

/**
 * D140-4: the task's isolated tree. The tree root and the two precise `.git`
 * subtrees (the linked worktree's metadata and the shared object store) are
 * writable; the main workdir stays a read-only reference and the protect
 * rules re-apply inside the tree.
 */
export interface PolicyTaskWorktree {
  path: string;
  gitWorktreeMeta: string;
  gitObjectsDir: string;
  denyReadGlobs: string[];
  /** Absolute allow-globs that re-open holes in denyReadGlobs (env templates). */
  allowReadGlobs?: string[];
}

export interface PolicyInput {
  platform: string;
  paths: AppPaths;
  /** The executing bot's workspace; created before the policy is built. */
  workspacePath: string;
  network: SandboxNetworkPolicy;
  /**
   * D154: the executing bot's Bot Home (`bots/{id}/home`). The caller passes
   * the canonical path — the policy never derives it. `writable` is true for
   * a write task whose cwd is the home (and a run that is not read-only) or
   * whenever `trusted` is set; every other run sees the home read-only.
   * D154 补充 2: `trusted` (the global `botHomeTrusted` setting, default on)
   * makes the home read-write for every run — turns and read-only tasks
   * included — and skips its protect globs. The home is added to the policy
   * only when the directory already exists (the caller creates it lazily).
   */
  botHome?: { path: string; writable: boolean; trusted?: boolean };
  /** Active grants of the executing bot in the current conversation (P03). */
  grants?: Grant[];
  /** The conversation's bound workdir (P04) — the primary one, legacy single field. */
  workdir?: PolicyWorkdir;
  /**
   * Every bound workdir with its own lease state / protect rules (多工作目录，
   * main 0094). Each mounts independently: read-only unless this run holds a
   * write lease on that directory; `workdir` may be repeated here (deduped).
   */
  workdirs?: PolicyWorkdir[];
  /**
   * D140-4: the task executes in an isolated worktree. The tree becomes the
   * write root; the main workdir is a read-only reference (it is already
   * read-only because the task's lease is keyed on the tree, not the workdir).
   */
  taskWorktree?: PolicyTaskWorktree;
  /**
   * P06 installed toolchains: PATH prefix (bin dirs, platform-delimited) and
   * the toolchains root (read-only inside the sandbox, docs 任务 5).
   */
  toolchainPathPrefix?: string;
  toolchainsRoot?: string;
  /**
   * 插件命令环境（`config.fields[].env`，Bot 启用插件声明注入的配置值）：逐命令由
   * registry 现读（非敏感 config_json / 敏感 secrets 解密），值已登记 secrets redact
   * 名单。叠加在缓存 / PATH 等宿主变量之下——宿主变量不可被插件覆盖。
   */
  commandEnv?: Record<string, string>;
  /**
   * P08 skill directories of the executing bot (library + authored): always
   * read-only inside the sandbox even though they live under the denied data
   * home (deny-then-allow re-exposure, same as toolchainsRoot).
   */
  skillReadOnlyDirs?: string[];
  /**
   * D75 §2.1 / §5.1: the executing run may not write (a supervisor turn, or
   * a task created with `writes: false`). The workspace and the workdir are
   * mounted read-only and write grants only grant reading; the app caches
   * stay writable (package-manager / bytecode caches, not user files).
   */
  readOnlyRun?: boolean;
  /**
   * D123 §3.6: the executing write task's declared domain. When every pattern
   * is expressible as a directory, the writable roots shrink to those
   * subdirectories; otherwise the policy keeps today's whole-root mount (the
   * shadow-repo conflict check is the backstop).
   */
  writeDomain?: { root: string; patterns: string[] };
}

/**
 * Per-command sandbox policy (docs/dev/10-sandbox.md "文件系统规则"):
 * read-wide, write-narrow (D140-2). The workspace is read-write, app caches
 * and the temp directory are read-write, system and toolchain directories
 * are read-only, and everything else on the machine is READABLE by default —
 * the read side is only carved by `denyRead` (the app data directory
 * `~/.kepcup`, the sensitive credential list, workdir protect-rule globs).
 * The WRITE side is unchanged: `srtFilesystemFor` pins srt's default
 * convenience write paths so the writable set stays byte-for-byte what it
 * was before the read side widened. Effective grants join the policy for
 * every command (docs/design/13-permissions.md "命令行"): write grants into
 * `readWrite`, read grants into `readOnly`; a granted sensitive path is
 * removed from `denyRead`. The bound workdir is read-only without the write
 * lease and read-write with it; its protect-rule globs stay denied inside
 * (srt resolves leaf-shaped globs against directory allows, last match wins).
 * D154: the Bot Home follows the same shape — read-write only for a
 * `cwd:'home'` write task, read-only for every other run — and re-applies
 * the default protect-name globs to reads and to writes where the backend
 * can express them (macOS srt; see the Bot Home block below for the Linux /
 * mount-backend limits). D154 补充 2: a trusted home is read-write for every
 * run and carries no protect globs.
 */
export function buildSandboxPolicy(input: PolicyInput): SandboxPolicy {
  const { platform, paths, workspacePath, network } = input;
  // The temp directory must NOT be listed here: it is an ancestor of the
  // data home on macOS (tests) and re-allowing it un-does the data-home deny
  // in the sandbox profile. srt redirects TMPDIR to a sandbox-private
  // location and allows writes there by default.
  // uv and pycache are app caches too: UV_CACHE_DIR / PYTHONPYCACHEPREFIX
  // already point here. Leaving them out of readWrite made macOS system
  // Python fail `file-write-create` on `{pycache}/opt/...` and exit before
  // it could listen (workdir localhost probes then saw curl `000`).
  const cacheDirs = [
    paths.cacheNpmDir,
    paths.cachePipDir,
    paths.cacheXdgDir,
    paths.cacheCargoDir,
    paths.cacheUvDir,
    paths.cachePycacheDir,
  ];
  const readOnlyRun = input.readOnlyRun === true;
  const readWrite = readOnlyRun ? [...cacheDirs] : [workspacePath, ...cacheDirs];
  const readOnly = readOnlyRoots(platform);
  // D154: the Bot Home joins the policy only once it exists. Naming a path
  // the caller has not created yet would make the backend deny/mount rules
  // point at nothing (and the caller deliberately creates it late: turns and
  // `info` must not create it). The caller passes the canonical path.
  const botHome =
    input.botHome !== undefined && existsSync(input.botHome.path) ? input.botHome : null;
  const botHomePath = botHome?.path ?? null;
  if (readOnlyRun) readOnly.push(workspacePath);
  // D123: a declared write domain narrows what commands may write. Only the
  // expressible forms are applied; the rest keeps the whole root (DEV noted).
  const writeDomain = readOnlyRun ? undefined : input.writeDomain;
  const domainDirs = writeDomain !== undefined ? expressibleDomainDirs(writeDomain) : null;
  const pushUnique = (list: string[], value: string): void => {
    if (!list.includes(value)) list.push(value);
  };
  if (domainDirs !== null && writeDomain !== undefined) {
    const index = readWrite.indexOf(workspacePath);
    if (index >= 0) readWrite.splice(index, 1);
    pushUnique(readOnly, workspacePath);
    // Only a domain rooted inside the workspace re-opens its subdirs; a
    // workdir-rooted (or granted) domain leaves the workspace read-only.
    if (rootContains(workspacePath, writeDomain.root)) {
      for (const dir of domainDirs) pushUnique(readWrite, dir);
    }
  }
  // D140-2 (read-wide, write-narrow): the user home itself is no longer
  // read-denied — sandboxed commands may read the whole machine, like the
  // file tools always could. Reads stay denied exactly for the app data
  // directory (`paths.home` = ~/.kepcup, the red line that no grant lifts),
  // the sensitive credential list (the ONLY home read protection left, see
  // sensitive-paths.ts) and the workdir protect globs joined below. The
  // write surface is unchanged: srtFilesystemFor explicitly denies srt's
  // home convenience write paths (~/.npm/_logs, ~/.claude/debug), which srt
  // auto-allows now that the home is no longer read-denied.
  let denyRead: string[] = [paths.home, ...sensitivePaths(platform)];

  // Installed toolchains (P06) are visible read-only inside the sandbox and
  // their bin dirs lead PATH (docs/dev/phases/P06-environment.md 任务 5).
  const toolchainsRoot = input.toolchainsRoot ?? paths.toolchainsDir;
  if (existsSync(toolchainsRoot)) readOnly.push(toolchainsRoot);
  // The toolchains root lives under the denied data home; re-expose it
  // (srt's read model is deny-then-allow, last match wins).
  denyRead = denyRead.filter((denied) => !isAncestor(toolchainsRoot, denied));

  // Skill directories (P08): read-only visibility inside the sandbox. Same
  // deny-then-allow re-exposure; writes stay impossible (readOnly only).
  for (const dir of input.skillReadOnlyDirs ?? []) {
    if (!existsSync(dir)) continue;
    readOnly.push(dir);
    denyRead = denyRead.filter((denied) => !isAncestor(dir, denied));
  }

  const seenWorkdirs = new Set<string>();
  const workdirList = [...(input.workdir ? [input.workdir] : []), ...(input.workdirs ?? [])].filter(
    (entry) => {
      if (seenWorkdirs.has(entry.path)) return false;
      seenWorkdirs.add(entry.path);
      return true;
    },
  );
  for (const workdir of workdirList) {
    if (workdir.hasLease && !readOnlyRun) {
      if (domainDirs !== null && writeDomain !== undefined) {
        if (rootContains(workdir.path, writeDomain.root)) {
          pushUnique(readOnly, workdir.path);
          for (const dir of domainDirs) pushUnique(readWrite, dir);
        } else {
          // Rooted in the workspace (or a grant): this workdir is outside the
          // declared domain, so commands may not write it.
          pushUnique(readOnly, workdir.path);
        }
      } else {
        pushUnique(readWrite, workdir.path);
      }
    } else pushUnique(readOnly, workdir.path);
    // The workdir allow re-opens whatever denyRead entry it covers (D140-2:
    // a workdir rooted inside a sensitive location); its protect-rule globs
    // re-deny inside it (srt read model: deny-then-allow, last match wins).
    denyRead = denyRead.filter(
      (denied) => !(denied === workdir.path || isAncestor(workdir.path, denied)),
    );
    denyRead.push(...workdir.denyReadGlobs);
    // Tracked `.env` templates re-open inside the broad `.env.*` deny (srt
    // read model: deny-then-allow, last match wins). Pushed into readOnly so
    // they land in srt's allowRead without widening the write surface.
    for (const allow of workdir.allowReadGlobs ?? []) pushUnique(readOnly, allow);
    // D140-4: `.worktree/` next to the workdir is KepCup-internal (task trees
    // hold `.worktreeinclude` copies of protected files). Read-denied for
    // every run of this workdir; a worktree task's own tree re-opens itself
    // below (deny-then-allow).
    const home = path.join(path.dirname(workdir.path), WORKTREE_DIR_NAME);
    if (existsSync(home) && !denyRead.includes(home)) denyRead.push(home);
  }

  // D140-4: the task's worktree replaces the workdir's write mount. Only the
  // tree root and the two precise `.git` subtrees are writable; the workdir
  // above stayed read-only (the task's lease is keyed on the tree).
  const taskWorktree = input.taskWorktree;
  if (taskWorktree !== undefined) {
    if (!readOnlyRun) {
      if (domainDirs !== null && writeDomain !== undefined) {
        if (rootContains(taskWorktree.path, writeDomain.root)) {
          for (const dir of domainDirs) pushUnique(readWrite, dir);
        }
      } else {
        pushUnique(readWrite, taskWorktree.path);
      }
      pushUnique(readWrite, taskWorktree.gitWorktreeMeta);
      pushUnique(readWrite, taskWorktree.gitObjectsDir);
    } else {
      // A read-only subagent of the task still reads the tree; the allow also
      // re-opens the tree inside the read-denied `.worktree` home below.
      pushUnique(readOnly, taskWorktree.path);
    }
    // The read-side rules apply to every run in the tree, read-only subagents
    // included (the main workdir's globs are anchored at the tree).
    denyRead = denyRead.filter(
      (denied) => !(denied === taskWorktree.path || isAncestor(taskWorktree.path, denied)),
    );
    denyRead.push(...taskWorktree.denyReadGlobs);
    for (const allow of taskWorktree.allowReadGlobs ?? []) pushUnique(readOnly, allow);
    // Sibling trees under the same `.worktree` home are other tasks' private
    // areas (their `.worktreeinclude` copies may hold the very secrets the
    // protect rules deny). The home is read-denied; the task's own tree
    // re-opens itself through readWrite (deny-then-allow).
    const home = path.dirname(taskWorktree.path);
    if (path.basename(home) === WORKTREE_DIR_NAME && !denyRead.includes(home)) {
      denyRead.push(home);
    }
  }

  for (const grant of input.grants ?? []) {
    // D154: a grant inside the Bot Home must never upgrade the home to
    // writable — home write access is decided by `botHome.writable` alone.
    // Such a grant is demoted to read-only, and it does not strip the home's
    // protect globs below (a grant at the home root would otherwise cover
    // every denied name inside it).
    const insideBotHome = botHomePath !== null && rootContains(botHomePath, grant.path);
    if (grant.access === 'write' && !readOnlyRun && !insideBotHome) readWrite.push(grant.path);
    else readOnly.push(grant.path);
    if (insideBotHome) continue;
    // A granted sensitive location is no longer wholesale denied; srt's
    // read model is deny-then-allow, so the allow entry above re-exposes it.
    denyRead = denyRead.filter(
      (denied) => !(denied === grant.path || isAncestor(grant.path, denied)),
    );
  }

  // D154: the Bot Home. A `cwd:'home'` write task (and only such a task) gets
  // the home read-write; conversation turns, workdir / workspace tasks and
  // read-only runs get it read-only. D154 补充 2 (trusted): every run gets it
  // read-write and the protect globs are skipped. The home lives under the
  // denied data home; the allow entry above re-opens exactly this subtree
  // (srt's read model is deny-then-allow, last match wins) while every other
  // bot's home stays behind the `paths.home` red line below.
  let botHomeDenyWrite: string[] = [];
  if (botHome !== null) {
    const trustedHome = botHome.trusted === true;
    const writableHome = trustedHome || (!readOnlyRun && botHome.writable);
    pushUnique(writableHome ? readWrite : readOnly, botHome.path);
    // Defensive: a deny entry equal to or below the home would cancel the
    // allow above. `paths.home` is an ANCESTOR (kept — it is the data-home
    // red line) and nothing in this builder produces a nested entry today.
    denyRead = denyRead.filter((denied) => !rootContains(botHome.path, denied));
    // Sensitive names inside the home are denied for reads AND (where the
    // backend can express it) writes. The built-in workdir protect list is
    // the source for both sides; write protection needs the separate
    // `denyWrite` list because srt judges reads and writes independently.
    // Enforcement reality (srt 0.0.78): READ globs are expanded at command
    // build and work on macOS and Linux. WRITE globs work ONLY on the macOS
    // host srt — on Linux srt's `stripWriteGlobs` silently drops every
    // denyWrite entry that still contains glob characters, so the Linux host
    // srt, Lima's Linux VM, WSL and Podman guarantee only the home
    // directory's whole ro/rw mode. That is the same mount-style residual
    // risk documented for workdirs (docs/design/67-bot-home.md §5.3); the
    // gateway's file-tool denial of sensitive names is independent and still
    // applies. The list is emitted regardless because macOS consumes it.
    // Unlike the workdir there is NO `.env.example` template re-open — an
    // explicit D154 decision: templates are not a credential exception
    // inside the Bot Home (bots use non-sensitive names or the keystore).
    // D154 补充 2: a trusted home skips these globs entirely (reads and
    // writes) — the user opted into free operation inside the home.
    if (!trustedHome) {
      const protectGlobs = botHomeProtectGlobs(botHome.path);
      for (const glob of protectGlobs) pushUnique(denyRead, glob);
      botHomeDenyWrite = protectGlobs;
    }
  }

  const env: Record<string, string> = {
    // 插件命令环境打底（宿主缓存 / PATH 变量在下方覆盖之，插件不可抢占）。
    ...input.commandEnv,
    npm_config_cache: paths.cacheNpmDir,
    PIP_CACHE_DIR: paths.cachePipDir,
    XDG_CACHE_HOME: paths.cacheXdgDir,
    CARGO_HOME: paths.cacheCargoDir,
    // macOS system Python remaps bytecode caches to
    // ~/Library/Caches/com.apple.python (under the denied home) and dies
    // without it; point the prefix at the app cache instead.
    PYTHONPYCACHEPREFIX: paths.cachePycacheDir,
    // uv's package cache stays inside the app cache (P06).
    UV_CACHE_DIR: paths.cacheUvDir,
  };
  const parentPath =
    input.platform === 'win32'
      ? (process.env.Path ?? process.env.PATH ?? '')
      : (process.env.PATH ?? '');
  env.PATH = input.toolchainPathPrefix
    ? `${input.toolchainPathPrefix}${input.platform === 'win32' ? ';' : ':'}${parentPath}`
    : parentPath;

  return {
    readWrite,
    readOnly,
    // D140-2 read side: the whole machine is readable by default; this list
    // only carves out the app data directory (`paths.home` = ~/.kepcup, the
    // never-grantable red line), the sensitive credential locations and the
    // workdir protect globs pushed above. srt's read model is allow-by-
    // default with deny-then-allow carve-outs (last match wins), so entries
    // re-exposed via readWrite/readOnly (grants, the workdir, the Bot Home)
    // are removed from this list above. The write side is unchanged except
    // for the D154 Bot Home protect names; those entries take effect only on
    // the macOS host srt (Linux `stripWriteGlobs` drops the glob entries).
    // See srtFilesystemFor (backend-srt.ts) for the pinned default write
    // paths.
    denyRead,
    // D154: only the Bot Home contributes per-file write denies. The list is
    // kept for the macOS host srt, which enforces denyWrite globs; Linux srt
    // strips glob entries (see the Bot Home block above), so there the home's
    // directory mode remains the guarantee.
    ...(botHomeDenyWrite.length > 0 ? { denyWrite: botHomeDenyWrite } : {}),
    network,
    env,
  };
}

/**
 * D154: the built-in sensitive-name globs of the Bot Home, anchored at the
 * home root exactly like the workdir protect rules (workdir/service.ts
 * `denyReadGlobs`): a pattern without a slash also gets the `**` spelling so
 * it matches at any depth. The same list feeds both denyRead and denyWrite
 * (write enforcement is macOS-only; see the Bot Home block for the Linux /
 * mount-backend limits and the template decision).
 */
function botHomeProtectGlobs(root: string): string[] {
  const globs: string[] = [];
  for (const pattern of WORKDIR_DEFAULT_PROTECT_RULES.denyRead) {
    globs.push(`${root}/${pattern}`);
    // Slash-less patterns match the file name at any depth; the literal
    // first entry above already covers the top level.
    if (!pattern.includes('/')) globs.push(`${root}/**/${pattern}`);
  }
  return globs;
}

/** True when `root` equals or contains `candidate` (both canonical). */
function isAncestor(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith('/') ? root : `${root}/`);
}

/** Path-component ancestor check that ignores case off Linux. */
function rootContains(root: string, candidate: string): boolean {
  const normalize = (value: string): string => {
    const posix = value.replaceAll('\\', '/').replace(/\/+$/, '');
    return process.platform === 'linux' ? posix : posix.toLowerCase();
  };
  return isAncestor(normalize(root), normalize(candidate));
}

/**
 * Addresses that are denied in every network mode (docs/design/10-sandbox.md):
 * loopback, RFC1918, link-local, multicast/broadcast and cloud metadata
 * endpoints. Given to srt both as IP-literal deny rules (judged even for
 * literal destinations) and resolved-address rules (judged for hostnames).
 */
const ALWAYS_DENIED_ADDRESSES = [
  'localhost',
  '127.0.0.0/8',
  '0.0.0.0/8',
  '::1',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  'fe80::/10',
  '224.0.0.0/4',
  'ff00::/8',
  '255.255.255.255',
  // Cloud instance metadata endpoints outside link-local space.
  '100.100.100.200',
  '168.63.129.16',
  '192.0.0.192',
  'fd00:ec2::/32',
  'fd20:ce::254',
  'fd00:c1::a9fe:a9fe',
  'fd00:42::42',
  'fd00:a9fe:a9fe::1',
  'fd00:100::100:200',
];

/** Address rules shared by every mode (see module comment). */
export function alwaysDeniedAddresses(): string[] {
  return [...ALWAYS_DENIED_ADDRESSES];
}

/**
 * Split for srt: `deniedDomains` accepts hostnames and IP literals;
 * `deniedResolvedAddresses` accepts IP addresses/CIDRs only.
 */
export function alwaysDeniedDomainEntries(): { domains: string[]; resolvedAddresses: string[] } {
  return {
    domains: [...ALWAYS_DENIED_ADDRESSES],
    resolvedAddresses: ALWAYS_DENIED_ADDRESSES.filter((entry) => entry !== 'localhost'),
  };
}
