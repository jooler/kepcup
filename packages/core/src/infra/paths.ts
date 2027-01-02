import { chmodSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, pluginIdSchema, type WikiOwner } from '@kepcup/shared';

/**
 * Single source of truth for every path inside the data directory.
 * No other module may join data-directory paths on its own (02-architecture.md).
 */
export interface AppPaths {
  /** Data directory root, `~/.kepcup/` by default. */
  home: string;
  logsDir: string;
  mainDbPath: string;
  runsDbPath: string;
  /** Pre-migration database backups (P13 任务 5): `{home}/backups/`. */
  backupsDir: string;
  /** Cache root for sandboxed toolchains: `{home}/cache/`. */
  cacheDir: string;
  cacheNpmDir: string;
  cachePipDir: string;
  cacheXdgDir: string;
  cacheCargoDir: string;
  /** PYTHONPYCACHEPREFIX target (macOS system Python pyc redirect). */
  cachePycacheDir: string;
  /** UV_CACHE_DIR target (P06). */
  cacheUvDir: string;
  /** Download staging for environment installs (P06): `{home}/cache/downloads/`. */
  cacheDownloadsDir: string;
  /** Shared toolchains installed on request (P06): `{home}/toolchains/`. */
  toolchainsDir: string;
  /** Installed plugin trees and the staging root (D104): `{home}/plugins/`. */
  pluginsDir: string;
  /**
   * Local plugin-submission drafts ("我的 → 待投稿"): `{home}/plugin-submission-drafts.json`.
   * Precheck runs in core in the background; the draft file survives UI unmount / restart.
   */
  pluginSubmissionDraftsPath: string;
  /**
   * Private writable data of execution-type plugins (D125 补丁):
   * `{home}/plugin-data/`. One version-independent directory per plugin;
   * never the install tree (which is replaced on every update).
   */
  pluginDataDir: string;
}

export function defaultHome(): string {
  return path.join(homedir(), '.kepcup');
}

export function expandTilde(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(homedir(), p.slice(2));
  }
  return p;
}

/**
 * True when `candidate` equals `root` or lives underneath it (segment-wise:
 * `/a/bc` is never inside `/a/b`). Pure string comparison — callers that need
 * symlink safety canonicalize first.
 */
export function isInsidePath(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Realpath of `target`, resolving the deepest existing ancestor when the
 * target itself does not exist yet. Canonicalizes away /var → /private/var
 * style symlinks so path comparisons are stable.
 */
export function canonicalPath(target: string): string {
  let current = path.resolve(target);
  let rest = '';
  for (;;) {
    try {
      return rest.length === 0 ? realpathSync(current) : path.join(realpathSync(current), rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      rest = path.join(path.basename(current), rest);
      current = parent;
    }
  }
}

export function resolvePaths(homeOverride?: string): AppPaths {
  const home = canonicalPath(homeOverride ? expandTilde(homeOverride) : defaultHome());
  const cacheDir = path.join(home, 'cache');
  return {
    home,
    logsDir: path.join(home, 'logs'),
    mainDbPath: path.join(home, 'main.db'),
    runsDbPath: path.join(home, 'runs.db'),
    backupsDir: path.join(home, 'backups'),
    cacheDir,
    cacheNpmDir: path.join(cacheDir, 'npm'),
    cachePipDir: path.join(cacheDir, 'pip'),
    cacheXdgDir: path.join(cacheDir, 'xdg'),
    cacheCargoDir: path.join(cacheDir, 'cargo'),
    cachePycacheDir: path.join(cacheDir, 'pycache'),
    cacheUvDir: path.join(cacheDir, 'uv'),
    cacheDownloadsDir: path.join(cacheDir, 'downloads'),
    toolchainsDir: path.join(home, 'toolchains'),
    pluginsDir: path.join(home, 'plugins'),
    pluginDataDir: path.join(home, 'plugin-data'),
    pluginSubmissionDraftsPath: path.join(home, 'plugin-submission-drafts.json'),
  };
}

/**
 * Private data directory of one execution-type plugin (D125 补丁):
 * `{pluginDataRoot}/{ns}/{name}/`, version-independent (an update replaces the
 * install tree, never this directory). The plugin id is lower-cased and must
 * pass `pluginIdSchema`; exactly two path segments must result, anything else
 * (traversal, absolute paths, extra segments) is `PLUGIN_INVALID`.
 */
export function pluginDataDirFor(pluginDataRoot: string, pluginId: string): string {
  if (!pluginIdSchema.safeParse(pluginId).success) {
    throw new AppError('PLUGIN_INVALID', `非法的插件 id：${pluginId}`);
  }
  const id = pluginId.toLowerCase();
  const root = path.resolve(pluginDataRoot);
  const dir = path.resolve(root, ...id.split('/'));
  const relative = path.relative(root, dir);
  const segments = relative.split(path.sep);
  if (
    relative.length === 0 ||
    path.isAbsolute(relative) ||
    segments.length !== 2 ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new AppError('PLUGIN_INVALID', `插件数据目录越界：${pluginId}`);
  }
  return dir;
}

/**
 * Default output directory of one execution-type plugin's generated media:
 * `.../artifacts/`. Created on demand by the writing tool.
 */
export function pluginArtifactDirFor(pluginDataRoot: string, pluginId: string): string {
  return path.join(pluginDataDirFor(pluginDataRoot, pluginId), 'artifacts');
}

/**
 * Creates (0700) and returns the private data directory of one plugin. Called
 * on install for execution-type plugins and before every plugin fork; a
 * builtin execution-type plugin (no store row) gets it on first use.
 */
export function ensurePluginDataDir(pluginDataRoot: string, pluginId: string): string {
  const dir = pluginDataDirFor(pluginDataRoot, pluginId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  return dir;
}

/** Install directory of one toolchain item version: `toolchains/{item}/{version}/`. */
export function toolchainPathFor(paths: AppPaths, item: string, version: string): string {
  return path.join(paths.toolchainsDir, item, version);
}

/**
 * Local media extracted from database JSON payloads (legacy run-step request
 * images, etc.): `{home}/media/run-steps/`. Content-addressed by the caller,
 * so repeated references share one file.
 */
export function runStepMediaDir(paths: AppPaths): string {
  return path.join(paths.home, 'media', 'run-steps');
}

/** Local request JSON payload files peeled out of runs.db `run_steps.request`. */
export function runStepRequestPayloadDir(paths: AppPaths): string {
  return path.join(runStepMediaDir(paths), 'requests');
}

/** Widget self-check poster PNGs (legacy widget_versions.poster_png base64 moved here). */
export function widgetPosterDir(paths: AppPaths): string {
  return path.join(paths.home, 'media', 'widget-posters');
}

/** Root of every bot directory: `{home}/bots/`. */
export function botsRootDir(paths: AppPaths): string {
  return path.join(paths.home, 'bots');
}

/** Root of conversation attachment folders: `{home}/conversations/`. */
export function conversationsRootDir(paths: AppPaths): string {
  return path.join(paths.home, 'conversations');
}

/** Root of project data: `{home}/projects/`. */
export function projectsRootDir(paths: AppPaths): string {
  return path.join(paths.home, 'projects');
}

/** Root of workdir records and checkpoints: `{home}/workdirs/`. */
export function workdirsRootDir(paths: AppPaths): string {
  return path.join(paths.home, 'workdirs');
}

/** Root of sandbox runtime data: `{home}/sandbox/`. */
export function sandboxRootDir(paths: AppPaths): string {
  return path.join(paths.home, 'sandbox');
}

/** Root of external agent state: `{home}/agents/`. */
export function agentsRootDir(paths: AppPaths): string {
  return path.join(paths.home, 'agents');
}

/** Built-in browser data directory (Chromium user data dir): `{home}/browser/`. */
export function browserDataDir(paths: AppPaths): string {
  return path.join(paths.home, 'browser');
}

/** Workspace of one bot in one conversation: `bots/{botId}/workspaces/{conversationId}/`. */
export function workspacePathFor(paths: AppPaths, botId: string, conversationId: string): string {
  return path.join(paths.home, 'bots', botId, 'workspaces', conversationId);
}

/**
 * Bot Home of one bot (D154): `bots/{botId}/home/`. The bot's own persistent
 * working directory, distinct from the per-conversation workspace and from a
 * user-bound workdir.
 *
 * This is the single source of truth for the Bot Home path: no other module
 * may join it on its own. The helper only resolves the path — it neither
 * creates the directory nor touches the filesystem (creation and the symlink /
 * realpath guard belong to `BotHomeService`).
 */
export function botHomePath(paths: AppPaths, botId: string): string {
  return path.join(paths.home, 'bots', botId, 'home');
}

/**
 * 分享中转目录（D94 §7.1）：`{home}/inbox/share/`。主进程把 App Group inbox
 * 里的批次目录移到这里，core 再消费。批次目录 `{intakeId}/` 里带
 * `manifest.json` 与 `files/`。
 */
export function shareInboxRoot(paths: AppPaths): string {
  return path.join(paths.home, 'inbox', 'share');
}

/** 一个分享批次的 core inbox 目录：`{home}/inbox/share/{intakeId}/`。 */
export function shareInboxDir(paths: AppPaths, intakeId: string): string {
  return path.join(shareInboxRoot(paths), intakeId);
}

/**
 * Private state of one external agent (D72 P5): `agents/{agentId}/` — e.g. the
 * relocated config home of an agent whose global config must not be shared
 * with the user's own installation (Antigravity `GEMINI_HOME`).
 */
export function agentStateDir(paths: AppPaths, agentId: string): string {
  return path.join(paths.home, 'agents', agentId);
}

/**
 * Working directory of an external agent's processes (D72 P5 审查 M1):
 * `agents/{agentId}/cwd`, private (0700). Never the shared temp directory —
 * agents resolve configuration relative to their process cwd (Cursor looks
 * for `.cursor/cli.json` from there, and a world-writable `/tmp/.cursor/`
 * would become its command allowlist). Created on demand.
 */
export function ensureAgentProcessCwd(paths: AppPaths, agentId: string): string {
  const dir = path.join(agentStateDir(paths, agentId), 'cwd');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  return dir;
}

/** Encrypted per-bot memory database: `bots/{botId}/memory.db` (P07). */
export function botMemoryDbPath(paths: AppPaths, botId: string): string {
  return path.join(paths.home, 'bots', botId, 'memory.db');
}

/** Shared read-only skill library root (P08): `{home}/skills-library/`. */
export function skillsLibraryDir(paths: AppPaths): string {
  return path.join(paths.home, 'skills-library');
}

/** Library directory of one skill version: `skills-library/{name}@{hash}/`. */
export function librarySkillDir(paths: AppPaths, name: string, contentHash: string): string {
  return path.join(skillsLibraryDir(paths), `${name}@${contentHash}`);
}

/** Root of a bot's authored skills (es-git versioned): `bots/{id}/skills/`. */
export function botSkillsRoot(paths: AppPaths, botId: string): string {
  return path.join(paths.home, 'bots', botId, 'skills');
}

/** Draft workspace of the skill generation loop: `bots/{id}/skills/_drafts/`. */
export function botSkillDraftsDir(paths: AppPaths, botId: string): string {
  return path.join(botSkillsRoot(paths, botId), '_drafts');
}

/** One draft's directory: `bots/{id}/skills/_drafts/{name}/`. */
export function botSkillDraftDir(paths: AppPaths, botId: string, name: string): string {
  return path.join(botSkillDraftsDir(paths, botId), name);
}

/** Installed authored skill: `bots/{id}/skills/{name}/`. */
export function botSkillDir(paths: AppPaths, botId: string, name: string): string {
  return path.join(botSkillsRoot(paths, botId), name);
}

// --- widget drafts (D87) -------------------------------------------------------

/** Drafts of the widget authoring loop: `bots/{id}/widget-drafts/` (design 32 §11.5). */
export function botWidgetDraftsDir(paths: AppPaths, botId: string): string {
  return path.join(paths.home, 'bots', botId, 'widget-drafts');
}

/** One craft's draft directory: `bots/{id}/widget-drafts/{craftId}/`. */
export function botWidgetDraftDir(paths: AppPaths, botId: string, craftId: string): string {
  return path.join(botWidgetDraftsDir(paths, botId), craftId);
}

// --- wiki (P09; owners generalized in D92 T1b WP9) ------------------------------

/** Data root of one project team (D92 §4.14): `projects/{projectId}/`. The project id is its root conversation id. */
export function projectRoot(paths: AppPaths, projectId: string): string {
  return path.join(paths.home, 'projects', projectId);
}

/** Root of a project's shared wiki (es-git versioned): `projects/{id}/wiki/`. */
export function projectWikiRoot(paths: AppPaths, projectId: string): string {
  return path.join(projectRoot(paths, projectId), 'wiki');
}

/** Out-of-git binary asset store of a project's wiki (D85): `projects/{id}/wiki-store/`. Reserved; unused this phase. */
export function projectWikiStoreRoot(paths: AppPaths, projectId: string): string {
  return path.join(projectRoot(paths, projectId), 'wiki-store');
}

/** Project-level encrypted FTS database of a project's wiki: `projects/{id}/wiki.db` (only `wiki_fts`). */
export function projectWikiDbPath(paths: AppPaths, projectId: string): string {
  return path.join(projectRoot(paths, projectId), 'wiki.db');
}

/** Root of one owner's wiki (es-git versioned): bots `bots/{id}/wiki/`, projects `projects/{id}/wiki/`. */
export function wikiRoot(paths: AppPaths, owner: WikiOwner): string {
  return owner.kind === 'bot' ? botWikiRoot(paths, owner.id) : projectWikiRoot(paths, owner.id);
}

/** Raw source material (append-only): `{wikiRoot}/raw/`. */
export function wikiRawDir(paths: AppPaths, owner: WikiOwner): string {
  return path.join(wikiRoot(paths, owner), 'raw');
}

/** LLM-maintained knowledge pages: `{wikiRoot}/pages/`. */
export function wikiPagesDir(paths: AppPaths, owner: WikiOwner): string {
  return path.join(wikiRoot(paths, owner), 'pages');
}

/** Out-of-git binary asset store of one owner's wiki (D85): bots `bots/{id}/wiki-store/`, projects `projects/{id}/wiki-store/`. */
export function wikiStoreRoot(paths: AppPaths, owner: WikiOwner): string {
  return owner.kind === 'bot'
    ? botWikiStoreRoot(paths, owner.id)
    : projectWikiStoreRoot(paths, owner.id);
}

/** Root of a bot's wiki (es-git versioned): `bots/{id}/wiki/`. */
export function botWikiRoot(paths: AppPaths, botId: string): string {
  return path.join(paths.home, 'bots', botId, 'wiki');
}

/** Raw source material (append-only): `bots/{id}/wiki/raw/`. */
export function botWikiRawDir(paths: AppPaths, botId: string): string {
  return path.join(botWikiRoot(paths, botId), 'raw');
}

/** LLM-maintained knowledge pages: `bots/{id}/wiki/pages/`. */
export function botWikiPagesDir(paths: AppPaths, botId: string): string {
  return path.join(botWikiRoot(paths, botId), 'pages');
}

/**
 * Out-of-git binary asset store of a bot's wiki (D85, design 36 §3.1):
 * `bots/{id}/wiki-store/{assetId}/`. Content-addressed (assetId from sha256); the wiki
 * repository only holds the `raw/_assets/{assetId}.json` pointers.
 */
export function botWikiStoreRoot(paths: AppPaths, botId: string): string {
  return path.join(paths.home, 'bots', botId, 'wiki-store');
}

/**
 * Checkpoint (shadow) repository of one workdir:
 * `workdirs/{workdirId}/checkpoints.git` (docs/dev/phases/P04-project.md).
 * Its `core.worktree` points at the workdir directory; nothing of the shadow
 * repo ever lives inside the workdir itself.
 */
export function workdirCheckpointsPath(paths: AppPaths, workdirId: string): string {
  return path.join(paths.home, 'workdirs', workdirId, 'checkpoints.git');
}

/**
 * PATH plus common user-install directories. macOS apps launched from Finder
 * inherit launchd's minimal PATH, so brew-installed tools (limactl) are
 * invisible to `command -v` / spawn even though they are installed. Appending
 * (never prepending) keeps the normal lookup order intact.
 */
export function hostPathWithCommonDirs(env: NodeJS.ProcessEnv = process.env): string {
  const parts = (env.PATH ?? '').split(path.delimiter).filter((entry) => entry.length > 0);
  const extra = process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [];
  for (const dir of extra) {
    if (!parts.includes(dir) && existsSync(dir)) parts.push(dir);
  }
  return parts.join(path.delimiter);
}

/** Every workspace directory of a bot (all conversations). */
export function botWorkspacesRoot(paths: AppPaths, botId: string): string {
  return path.join(paths.home, 'bots', botId, 'workspaces');
}

// --- Windows WSL2 private distro (P12) ---------------------------------------

/**
 * Base directory of the imported private WSL2 distro:
 * `wsl --import Kepcup <sandboxWslDir> rootfs.tar --version 2`
 * (docs/dev/phases/P12-windows-and-enhanced-sandbox.md 任务 3).
 */
export function sandboxWslDir(paths: AppPaths): string {
  return path.join(paths.home, 'sandbox', 'wsl');
}

/** Persisted state machine snapshot of the WSL setup (enable → reboot → import). */
export function wslSetupStatePath(paths: AppPaths): string {
  return path.join(sandboxWslDir(paths), 'setup-state.json');
}

// --- macOS Lima enhanced sandbox (P12 增强级) --------------------------------

/** App-owned Lima state: generated instance YAML + setup snapshot. */
export function sandboxLimaDir(paths: AppPaths): string {
  return path.join(paths.home, 'sandbox', 'lima');
}

/** Persisted snapshot of the Lima setup (create → start → provision). */
export function limaSetupStatePath(paths: AppPaths): string {
  return path.join(sandboxLimaDir(paths), 'setup-state.json');
}

/** Generated Lima instance YAML handed to `limactl create`. */
export function limaInstanceYamlPath(paths: AppPaths): string {
  return path.join(sandboxLimaDir(paths), 'kepcup.yaml');
}

/**
 * 沙箱 shim（kepcup-sandbox.cjs）的宿主路径。初始化 Lima VM 时需要把它的
 * 内容送进 guest。解析顺序：显式 env 覆盖（打包后由 core-host 注入
 * `Resources/sandbox/kepcup-sandbox.cjs`）→ repo checkout 布局（向上查找，
 * 与 resolveRootfsTarPath 同思路）。
 */
export function resolveSandboxShimPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.KEPCUP_SANDBOX_SHIM;
  if (override !== undefined && override.length > 0) {
    return existsSync(override) ? override : null;
  }
  let current = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const candidate = path.join(
      current,
      'apps',
      'desktop',
      'scripts',
      'build-wsl-rootfs',
      'kepcup-sandbox.cjs',
    );
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Binaries shipped with the app (rg, bwrap, socat) under
 * `apps/desktop/resources/bin/{platform}-{arch}/`. Resolution order: explicit
 * env override → nearest `apps/` ancestor of this package (repo checkout) →
 * null (callers fall back to system PATH).
 */
export function resolveBundledBinDir(env: NodeJS.ProcessEnv): string | null {
  const override = env.KEPCUP_BUNDLED_BIN;
  if (override !== undefined && override.length > 0) return path.resolve(override);

  const dir = `${process.platform}-${process.arch}`;
  let current = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(current, 'apps', 'desktop', 'resources', 'bin', dir);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

// Preset skills shipped with the app moved to the builtin plugin loader (D104 P0b):
// see plugins/builtin.ts (`resolveBuiltinPluginsDir`, env `KEPCUP_BUILTIN_PLUGINS`).
